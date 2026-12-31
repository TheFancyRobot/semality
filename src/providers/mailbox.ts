import { previewTree } from "./preview-format.ts";
import { providerOriginal } from "../review/original.js";
import { validHistoryDate } from "../mail-history.ts";
import { createHash } from "node:crypto";
import { Clock, Context, Data, Effect, Schema, Semaphore } from "effect";
import {
  folderList,
  folderListUrl,
  graphCursor,
  graphFolderRef,
  graphInbox,
  newRound,
  maxGraphFolders,
  maxInventoryPages,
  type GraphState,
} from "./graph-folders.ts";
import { addressParser, decodeWords } from "postal-mime";
import { MailHtmlLimit, mailHtmlMaxBytes, visibleMailText } from "./visible-mail-text.ts";
import {
  decodeGmailHistory,
  decodeGraphHistory,
  gmailHistoryRequest,
  graphHistoryRequest,
} from "./history-pages.ts";
import type { Provider } from "./oauth.ts";

export type MailboxChange =
  | { kind: "delete"; id: string }
  | {
      kind: "unavailable";
      id: string;
      reason: "message_too_large" | "unsupported_message";
    }
  | {
      kind: "upsert";
      id: string;
      thread: string;
      webLink?: string;
      receivedAt: string;
      isRead?: boolean | null;
      subject: string;
      body: string;
      names: readonly string[];
      sender?: readonly string[];
      recipient?: readonly string[];
      folderIds?: readonly string[];
      providerPromotion?: true;
    };
export interface MailboxPage {
  changes: readonly MailboxChange[];
  cursor: string;
  complete: boolean;
}
type ErrorCode =
  | "reset_required"
  | "reauthorize"
  | "rate_limited"
  | "provider_unavailable"
  | "invalid_since"
  | "invalid_page"
  | "message_too_large"
  | "folder_limit"
  | "not_found";
export class MailboxError extends Data.TaggedError("MailboxError")<{
  code: ErrorCode;
  retryAfterSeconds?: number;
}> {}
const issue = (code: ErrorCode) => new MailboxError({ code });
const invalid = () => issue("invalid_page");
const gmailBase = "https://gmail.googleapis.com/gmail/v1/users/me";
const graphBase = "https://graph.microsoft.com/v1.0/me";
const maxJson = 8 * 1024 * 1024;
const maxBody = 1024 * 1024;
const pageSize = 20;
const identifier = Schema.String.check(Schema.isBetweenLength(1, 2048));
const opaque = Schema.String.check(Schema.isBetweenLength(1, 16384));
const historyId = Schema.String.check(Schema.isPattern(/^\d{1,30}$/));
const gmailCursor = Schema.Struct({
  provider: Schema.Literal("gmail"),
  stage: Schema.Literals(["list", "delta"]),
  history: historyId,
  page: Schema.NullOr(opaque),
  labels: Schema.optionalKey(Schema.Array(identifier)),
  index: Schema.optionalKey(Schema.Int),
});
function decode<S extends Schema.ConstraintDecoder<unknown>>(
  schema: S,
  value: unknown,
) {
  return Schema.decodeUnknownEffect(schema)(value).pipe(
    Effect.mapError(invalid),
  );
}
function restore<S extends Schema.ConstraintDecoder<unknown>>(
  schema: S,
  cursor: string,
  maxLength = 32768,
) {
  return Effect.try({
    try: () => {
      if (cursor.length > maxLength) throw issue("reset_required");
      return JSON.parse(cursor) as unknown;
    },
    catch: () => issue("reset_required"),
  }).pipe(
    Effect.flatMap((value) => decode(schema, value)),
    Effect.mapError(() => issue("reset_required")),
  );
}

// Bounded even when Content-Length is absent or refers to compressed bytes.
async function readJson(response: Response, limit: number): Promise<unknown> {
  if (!response.body) throw invalid();
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > limit) {
        await reader.cancel();
        throw issue("message_too_large");
      }
      chunks.push(value);
    }
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } finally {
    reader.releaseLock();
  }
}
type WaitForRequest = (url: string) => Effect.Effect<void>;
export const GmailImportPace = Context.Reference<WaitForRequest>("semality/GmailImportPace", {
  defaultValue: () => () => Effect.void,
});

// Share one start-time schedule across every page and concurrent reader in
// this sync. Only admission is serialized. Network I/O can still overlap.
export function gmailImportPacer(unitsPerMinute: number): WaitForRequest {
  const gate = Semaphore.makeUnsafe(1);
  let nextStart = 0;
  return url => gate.withPermit(Effect.gen(function* () {
    const { pathname, searchParams } = new URL(url);
    const format = searchParams.get("format");
    let units = 1; // profile and label list
    if (pathname.endsWith("/history")) units = 2;
    else if (pathname.endsWith("/messages")) units = 5;
    else if (pathname.includes("/attachments/")) units = 20;
    else if (pathname.includes("/messages/"))
      units = format === "metadata" || format === "minimal" ? 20 : 60;
    const clock = yield* Clock.Clock;
    const now = () => Number(clock.monotonicTimeNanosUnsafe() / 1_000_000n);
    const delay = nextStart - now();
    if (delay > 0) yield* Effect.sleep(delay);
    nextStart = now() + Math.ceil(60_000 * units / unitsPerMinute);
  }));
}

// Both delta-seconds and an HTTP date are valid Retry-After values.
function retryDelay(header: string | null) {
  if (!header) return undefined;
  if (/^\d+$/.test(header)) {
    const seconds = Number(header);
    return Number.isSafeInteger(seconds) ? seconds : undefined;
  }
  const timestamp = Date.parse(header);
  return Number.isFinite(timestamp) ? Math.max(0, Math.ceil((timestamp - Date.now()) / 1000)) : undefined;
}

const get = (
  url: string,
  token: string,
  prefer?: string,
  cursorRequest = false,
  emptyListOn204 = false,
) => {
  const request = Effect.tryPromise({
    try: async (signal) => {
      const res = await fetch(url, {
        method: "GET",
        redirect: "error",
        signal: AbortSignal.any([signal, AbortSignal.timeout(30000)]),
        headers: {
          Authorization: "Bearer " + token,
          Accept: "application/json",
          ...(prefer ? { Prefer: prefer } : {}),
        },
      });
      if (emptyListOn204 && res.status === 204) return {};
      if (res.ok) return readJson(res, maxJson);
      // Examine only provider error codes. Bodies, tokens and cursor URLs never become error messages.
      if (cursorRequest && [400, 404, 410].includes(res.status)) {
        if (res.status === 404 || res.status === 410) {
          await res.body?.cancel();
          throw issue("reset_required");
        }
        const errorSchema = Schema.Struct({
          error: Schema.Struct({
            code: Schema.optionalKey(Schema.Unknown),
            status: Schema.optionalKey(Schema.String),
            errors: Schema.optionalKey(
              Schema.Array(Schema.Struct({ reason: Schema.String })),
            ),
          }),
        });
        const err = Schema.decodeUnknownOption(errorSchema)(
          await readJson(res, 16384).catch(() => null),
        );
        if (err._tag === "Some") {
          const raw = err.value.error;
          if (
            String(raw.code).toLowerCase() === "syncstatenotfound" ||
            String(raw.code).toLowerCase() === "resyncrequired" ||
            raw.status === "INVALID_ARGUMENT" ||
            raw.errors?.some((e) =>
              ["invalidArgument", "invalid"].includes(e.reason),
            )
          )
            throw issue("reset_required");
        }
        throw invalid();
      }
      if (res.status === 403) {
        const schema = Schema.Struct({
          error: Schema.Struct({
            errors: Schema.optionalKey(
              Schema.Array(Schema.Struct({ reason: Schema.String })),
            ),
          }),
        });
        const details = Schema.decodeUnknownOption(schema)(
          await readJson(res, 16384).catch(() => null),
        );
        if (
          details._tag === "Some" &&
          details.value.error.errors?.some((e) =>
            [
              "rateLimitExceeded",
              "userRateLimitExceeded",
              "dailyLimitExceeded",
            ].includes(e.reason),
          )
        )
          throw new MailboxError({
            code: "rate_limited",
            retryAfterSeconds: retryDelay(res.headers.get("retry-after")) ??
              (details.value.error.errors?.some(e => e.reason === "dailyLimitExceeded") ? 3600 : undefined),
          });
        throw issue("reauthorize");
      }
      await res.body?.cancel();
      if (res.status === 404) throw issue("not_found");
      if (res.status === 401) throw issue("reauthorize");
      if (res.status === 429 || res.status === 503) {
        throw new MailboxError({
          code: "rate_limited",
          retryAfterSeconds: retryDelay(res.headers.get("retry-after")),
        });
      }
      throw issue("provider_unavailable");
    },
    catch: (e) =>
      e instanceof MailboxError ? e : issue("provider_unavailable"),
  });
  return Effect.flatMap(GmailImportPace, wait => wait(url)).pipe(Effect.andThen(request));
};
const pathId = (id: string) => {
  if (id === "." || id === ".." || id.includes("\0")) throw invalid();
  return encodeURIComponent(id);
};

function plainHtml(html: string): string {
  try {
    return visibleMailText(html);
  } catch (error) {
    if (error instanceof MailHtmlLimit) throw issue("message_too_large");
    throw error;
  }
}
const textHeader = Schema.Struct({ name: Schema.String, value: Schema.String });
const part = Schema.Struct({
  mimeType: Schema.String,
  filename: Schema.optionalKey(Schema.String),
  headers: Schema.optionalKey(Schema.Array(textHeader)),
  body: Schema.optionalKey(
    Schema.Struct({
      size: Schema.optionalKey(Schema.Int),
      data: Schema.optionalKey(Schema.String),
      attachmentId: Schema.optionalKey(identifier),
    }),
  ),
  parts: Schema.optionalKey(
    Schema.Array(Schema.Unknown).check(Schema.isMaxLength(1000)),
  ),
});
type Part = typeof part.Type;
const messageSchema = Schema.Struct({
  id: identifier,
  threadId: identifier,
  internalDate: historyId,
  labelIds: Schema.optionalKey(Schema.Array(Schema.String)),
  payload: part,
});
const header = (p: Part, key: string) =>
  p.headers?.find((h) => h.name.toLowerCase() === key)?.value ?? "";
function textParts(p: Part, depth = 0, preferHtml = false): Part[] {
  if (depth > 40) throw issue("message_too_large");
  if (
    p.filename ||
    /^(?:\s*attachment\b)|(?:;\s*filename\*?=)/i.test(
      header(p, "content-disposition"),
    )
  )
    return [];
  const type = p.mimeType.toLowerCase();
  if (type === "text/plain" || type === "text/html") return [p];
  if (!type.startsWith("multipart/")) return [];
  const choices = (p.parts ?? [])
    .map((c) => textParts(Schema.decodeUnknownSync(part)(c), depth + 1, preferHtml))
    .filter((c) => c.length);
  if (type === "multipart/alternative") {
    // Some clients send an empty text/plain alternative next to the real HTML body.
    const populated = choices.filter((group) =>
      group.some((p) => p.body?.data || p.body?.attachmentId),
    );
    return (
      (preferHtml ? populated.find((group) => group.some((p) =>
        p.mimeType.toLowerCase() === "text/html" &&
        (p.body?.size ?? Math.floor((p.body?.data?.length ?? 0) * 3 / 4)) <= mailHtmlMaxBytes,
      )) : undefined) ??
      populated.find((group) => group.some((p) => p.mimeType.toLowerCase() === "text/plain")) ??
      populated[0] ??
      choices[0] ??
      []
    );
  }
  if (type === "multipart/related") return choices[0] ?? [];
  return choices.flat();
}
const normalize = <A>(f: () => A) =>
  Effect.try({
    try: f,
    catch: (e) => (e instanceof MailboxError ? e : invalid()),
  });
function bytes(value: string) {
  if (!/^[a-zA-Z0-9_\-+/]*={0,2}$/.test(value)) throw invalid();
  const raw = Buffer.from(value, "base64url");
  if (raw.length > maxBody) throw issue("message_too_large");
  return raw;
}
function printable(value: string) {
  return value.replaceAll("\0", "");
}
function date(value: string | number) {
  return new Date(value).toISOString();
}
const gmailExcluded = (id: string) => id === "TRASH" || id === "SPAM";
function gmailInScope(
  labels: readonly string[],
  selection: readonly string[] | null,
) {
  return (
    !labels.some(gmailExcluded) &&
    (selection === null || labels.some((id) => selection.includes(id)))
  );
}
function gmailMessage(
  id: string,
  token: string,
  selection: readonly string[] | null,
  cutoff: number | null,
  preview = false,
) {
  return Effect.gen(function* () {
    const path = yield* normalize(() => gmailBase + "/messages/" + pathId(id));
    const fields = cutoff === null ? "id,labelIds" : "id,labelIds,internalDate";
    const readMetadata = (format: "minimal" | "metadata" | "full") =>
      get(path + "?format=" + format + "&fields=" + fields, token).pipe(
        Effect.flatMap((x) =>
          decode(
            Schema.Struct({
              id: identifier,
              internalDate: Schema.optionalKey(historyId),
              labelIds: Schema.optionalKey(Schema.Array(identifier)),
            }),
            x,
          ),
        ),
        Effect.catchIf(
          (e) => e.code === "not_found",
          () => Effect.succeed(null),
        ),
      );
    let metadata = yield* readMetadata(cutoff === null ? "minimal" : "metadata");
    // Keep the field mask on a missing-date fallback until the message's
    // eligibility for a body read has been established.
    if (
      cutoff !== null &&
      metadata?.id === id &&
      metadata.internalDate === undefined &&
      gmailInScope(metadata.labelIds ?? [], selection)
    ) {
      metadata = yield* readMetadata("full");
    }
    if (metadata === null) return { kind: "delete", id } as const;
    if (metadata.id !== id) return yield* invalid();
    if (!gmailInScope(metadata.labelIds ?? [], selection))
      return { kind: "delete", id } as const;
    if (cutoff !== null && metadata.internalDate === undefined)
      return yield* invalid();
    if (cutoff !== null && Number(metadata.internalDate) < cutoff)
      return { kind: "delete", id } as const;
    const m = yield* get(path + "?format=full", token).pipe(
      Effect.flatMap((x) => decode(messageSchema, x)),
      Effect.catchIf(
        (e) => e.code === "not_found",
        () => Effect.succeed(null),
      ),
    );
    if (m === null) return { kind: "delete", id } as const;
    if (m.id !== id) return yield* invalid();
    if (
      (cutoff !== null && Number(m.internalDate) < cutoff) ||
      !gmailInScope(m.labelIds ?? [], selection)
    )
      return { kind: "delete", id } as const;
    const parts = yield* normalize(() => textParts(m.payload, 0, preview));
    if (
      !parts.length &&
      /^(multipart\/encrypted|application\/(?:x-)?pkcs7-mime)$/i.test(
        m.payload.mimeType,
      )
    )
      return yield* invalid();
    if (parts.length > 64) return yield* issue("message_too_large");
    let total = 0;
    let htmlBytes = 0;
    const chunks: string[] = [];
    const formatted: string[] = [];
    for (const p of parts) {
      if ((p.body?.size ?? 0) > maxBody - total)
        return yield* issue("message_too_large");
      let data = p.body?.data ?? "";
      if (!data && p.body?.attachmentId) {
        // Gmail can externalize the selected unnamed message body. Named attachments
        // and Content-Disposition: attachment parts never reach this branch.
        const bodyId = p.body.attachmentId;
        const external = yield* normalize(
          () => path + "/attachments/" + pathId(bodyId),
        );
        data = (yield* get(external, token).pipe(
          Effect.flatMap((x) =>
            decode(Schema.Struct({ data: Schema.String }), x),
          ),
        )).data;
      }
      if (!data && (p.body?.size ?? 0) > 0) return yield* invalid();
      const chunk = yield* normalize(() => {
        const buffer = bytes(data);
        total += buffer.length;
        if (total > maxBody) throw issue("message_too_large");
        const charset =
          /charset\s*=\s*["']?([^;"'\s]+)/i.exec(
            header(p, "content-type"),
          )?.[1] ?? "utf-8";
        const value = new TextDecoder(charset).decode(buffer);
        const html = p.mimeType.toLowerCase() === "text/html";
        if (html && (htmlBytes += Buffer.byteLength(value)) > mailHtmlMaxBytes)
          throw issue("message_too_large");
        if (preview) formatted.push(html ? value :
          "<pre>" + value.replaceAll("&","&amp;").replaceAll("<","&lt;") + "</pre>");
        return html ? plainHtml(value) : value;
      });
      chunks.push(chunk);
    }
    const { subject, names, sender, recipient } = yield* normalize(() => {
      const subject = header(m.payload, "subject");
      const participantHeaders = (m.payload.headers ?? []).filter((h) =>
        ["from", "to", "cc", "bcc", "reply-to"].includes(h.name.toLowerCase()),
      );
      if (
        subject.length > 65536 ||
        participantHeaders.reduce((n, h) => n + h.value.length, 0) > 65536
      )
        throw issue("message_too_large");
      const participants = participantHeaders.flatMap((h) =>
        addressParser(h.value, { flatten: true }).map((a) => ({
          field: h.name.toLowerCase(),
          name: a.name,
          address: a.address,
        })),
      );
      return {
        subject: printable(decodeWords(subject)),
        names: participants.map((a) => a.name).filter(Boolean),
        sender: participants.flatMap((a) =>
          a.field === "from" && a.address ? [a.address] : [],
        ),
        recipient: participants.flatMap((a) =>
          ["to", "cc", "bcc"].includes(a.field) && a.address ? [a.address] : [],
        ),
      };
    });

    return {
      kind: "upsert",
      id,
      thread: m.threadId,
      receivedAt: yield* normalize(() => date(Number(m.internalDate))),
      isRead: m.labelIds ? !m.labelIds.includes("UNREAD") : null,
      subject,
      body: printable(chunks.join("\n")),
      names,
      sender,
      ...(preview && { from: printable(decodeWords(header(m.payload, "from"))), html:
        parts.some(p => p.mimeType.toLowerCase() === "text/html") ? formatted.join("") : "" }),
      recipient,
      folderIds: m.labelIds ?? [],
      ...(m.labelIds?.includes("CATEGORY_PROMOTIONS") && { providerPromotion: true as const }),
    } as const;
  });
}

const ref = Schema.Struct({ id: identifier });
const events = Schema.optionalKey(
  Schema.Array(Schema.Struct({ message: ref })),
);
const history = Schema.Struct({
  historyId,
  nextPageToken: Schema.optionalKey(opaque),
  history: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        messages: Schema.optionalKey(Schema.Array(ref)),
        messagesAdded: events,
        messagesDeleted: events,
        labelsAdded: events,
        labelsRemoved: events,
      }),
    ),
  ),
});
const gmailCatalog = (token: string) =>
  get(gmailBase + "/labels?fields=labels(id,name)", token).pipe(
    Effect.flatMap((x) =>
      decode(
        Schema.Struct({
          labels: Schema.Array(
            Schema.Struct({
              id: identifier,
              name: Schema.String.check(Schema.isBetweenLength(1, 4096)),
            }),
          ).check(Schema.isMaxLength(10000)),
        }),
        x,
      ),
    ),
    Effect.map((x) => x.labels.filter((l) => !gmailExcluded(l.id))),
  );
const gmail = (
  token: string,
  saved: string | null,
  selection: readonly string[] | null,
  cutoff: number | null,
) =>
  Effect.gen(function* () {
    let state: typeof gmailCursor.Type =
      saved === null
        ? {
            provider: "gmail" as const,
            stage: "list" as const,
            page: null,
            history: (yield* get(
              gmailBase + "/profile?fields=historyId",
              token,
            ).pipe(
              Effect.flatMap((x) => decode(Schema.Struct({ historyId }), x)),
            )).historyId,
          }
        : yield* restore(gmailCursor, saved, maxJson);
    if (
      selection &&
      (saved === null || (state.stage === "delta" && state.page === null))
    ) {
      const allowed = new Set((yield* gmailCatalog(token)).map((l) => l.id));
      const labels = selection.filter((id) => allowed.has(id));
      if (
        state.labels &&
        JSON.stringify(state.labels) !== JSON.stringify(labels)
      )
        return yield* issue("reset_required");
      state = { ...state, labels, index: state.index ?? 0 };
    }
    if (state.labels?.length === 0) {
      return {
        ids: [],
        folder: null,
        complete: true,
        cursor: JSON.stringify({ ...state, stage: "delta", page: null }),
      };
    }

    if (state.stage === "list") {
      const request = yield* gmailHistoryRequest(state.page ?? undefined).pipe(
        Effect.mapError(invalid),
      );
      const url = new URL(request.url);
      url.searchParams.set("maxResults", String(pageSize));
      // Gmail interprets calendar-date queries in Pacific time. A one-second
      // overlap preserves midnight itself; internalDate enforces the exact UTC cutoff.
      if (cutoff !== null && cutoff > 0)
        url.searchParams.set("q", "after:" + (cutoff / 1000 - 1));
      const index = state.index ?? 0;
      if (state.labels) {
        if (!state.labels[index]) return yield* issue("reset_required");
        url.searchParams.set("labelIds", state.labels[index]);
      }
      const page = yield* get(
        url.href,
        token,
        undefined,
        !!state.page || !!state.labels,
      ).pipe(
        Effect.catchIf(
          (e) => e.code === "invalid_page" && !!state.labels,
          (e) =>
            Effect.gen(function* () {
              const catalog = yield* gmailCatalog(token);
              if (!catalog.some((label) => label.id === state.labels?.[index]))
                return yield* issue("reset_required");
              return yield* e;
            }),
        ),
        Effect.flatMap(decodeGmailHistory),
        Effect.mapError((e) => (e instanceof MailboxError ? e : invalid())),
      );
      return {
        ids: page.changes.map((c) => c.sourceId),
        folder: null,
        complete: false,
        cursor: JSON.stringify({
          ...state,
          stage:
            page.next || (state.labels && index + 1 < state.labels.length)
              ? "list"
              : "delta",
          ...(state.labels ? { index: page.next ? index : index + 1 } : {}),
          page: page.next,
        }),
      };
    }
    const params = new URLSearchParams({
      startHistoryId: state.history,
      maxResults: String(pageSize),
    });
    if (state.page) params.set("pageToken", state.page);
    const page = yield* get(
      gmailBase + "/history?" + params,
      token,
      undefined,
      true,
    ).pipe(Effect.flatMap((x) => decode(history, x)));
    const ids = new Set(
      (page.history ?? []).flatMap((h) =>
        [
          ...(h.messages ?? []),
          ...(h.messagesAdded ?? []).map((e) => e.message),
          ...(h.messagesDeleted ?? []).map((e) => e.message),
          ...(h.labelsAdded ?? []).map((e) => e.message),
          ...(h.labelsRemoved ?? []).map((e) => e.message),
        ].map((m) => m.id),
      ),
    );
    return {
      ids: Array.from(ids),
      folder: null,
      complete: !page.nextPageToken,
      cursor: JSON.stringify({
        ...state,
        page: page.nextPageToken ?? null,
        history: page.nextPageToken ? state.history : page.historyId,
      }),
    };
  });

const addr = Schema.Struct({
  emailAddress: Schema.Struct({
    name: Schema.optionalKey(Schema.String),
    address: Schema.optionalKey(Schema.String),
  }),
});
const graphMessageSchema = Schema.Struct({
  id: identifier,
  conversationId: identifier,
  webLink: Schema.optionalKey(Schema.NullOr(Schema.String.check(Schema.isMaxLength(8192)))),
  parentFolderId: identifier,
  receivedDateTime: Schema.String,
  isRead: Schema.optionalKey(Schema.NullOr(Schema.Boolean)),
  subject: Schema.String,
  body: Schema.Struct({ contentType: Schema.String, content: Schema.String }),
  from: Schema.optionalKey(Schema.NullOr(addr)),
  toRecipients: Schema.optionalKey(Schema.Array(addr)),
  ccRecipients: Schema.optionalKey(Schema.Array(addr)),
  bccRecipients: Schema.optionalKey(Schema.Array(addr)),
});
const immutable = 'IdType="ImmutableId"';
function receivedMillis(value: string | undefined) {
  if (!value || !/(?:Z|[+-]\d{2}:\d{2})$/i.test(value)) return NaN;
  return Date.parse(value);
}
function graphMessage(
  folders: readonly string[] | ((folder: string) => boolean),
  id: string,
  token: string,
  cutoff: number | null,
  preview = false,
) {
  const deleted = { kind: "delete" as const, id };
  const load = Effect.gen(function* () {
    const path = yield* normalize(
      () =>
        graphBase +
        "/messages/" +
        pathId(id) +
        "?$select=id,parentFolderId" +
        (cutoff === null ? "" : ",receivedDateTime"),
    );
    const meta = yield* get(path, token, immutable).pipe(
      Effect.flatMap((x) =>
        decode(
          Schema.Struct({
            id: identifier,
            parentFolderId: identifier,
            receivedDateTime: Schema.optionalKey(Schema.String),
          }),
          x,
        ),
      ),
      Effect.catchIf(
        (e) => e.code === "not_found",
        () => Effect.succeed(null),
      ),
    );
    if (!meta) return deleted;
    if (meta.id !== id) return yield* invalid();
    if (!(typeof folders === "function" ? folders(meta.parentFolderId) : folders.includes(meta.parentFolderId))) return deleted;
    if (cutoff !== null) {
      const date = receivedMillis(meta.receivedDateTime);
      if (!Number.isFinite(date)) return yield* invalid();
      if (date < cutoff) return deleted;
    }
    return yield* graphFolderMessage(meta.parentFolderId, id, token, cutoff, preview);
  });
  // A move between the metadata check and scoped body read can produce a 404.
  return load.pipe(
    Effect.catchIf(
      (e) => e.code === "not_found",
      () =>
        load.pipe(
          Effect.mapError((e) =>
            e.code === "not_found" ? issue("provider_unavailable") : e,
          ),
        ),
    ),
  );
}

function graphFolderMessage(
  folder: string,
  id: string,
  token: string,
  cutoff: number | null,
  preview = false,
) {
  return Effect.gen(function* () {
    const path = yield* normalize(
      () =>
        graphBase +
        "/mailFolders/" +
        pathId(folder) +
        "/messages/" +
        pathId(id),
    );
    const url =
      path +
      "?$select=id,conversationId,parentFolderId,subject,receivedDateTime,isRead,body,webLink,from,toRecipients,ccRecipients,bccRecipients";
    const m = yield* get(
      url,
      token,
      immutable + (preview ? ', outlook.body-content-type="html"' : ', outlook.body-content-type="text"'),
    ).pipe(Effect.flatMap((x) => decode(graphMessageSchema, x)));
    if (m.id !== id) return yield* invalid();
    if (m.parentFolderId !== folder) return yield* issue("not_found");
    const received = receivedMillis(m.receivedDateTime);
    if (!Number.isFinite(received)) return yield* invalid();
    if (cutoff !== null && received < cutoff)
      return { kind: "delete" as const, id };
    if (Buffer.byteLength(m.body.content) > maxBody)
      return yield* issue("message_too_large");
    const type = m.body.contentType.toLowerCase();
    if (type !== "text" && type !== "html") return yield* invalid();
    const recipients = [
      ...(m.toRecipients ?? []),
      ...(m.ccRecipients ?? []),
      ...(m.bccRecipients ?? []),
    ];
    return {
      kind: "upsert",
      id,
      thread: m.conversationId,
      ...(m.webLink ? { webLink: m.webLink } : {}),
      receivedAt: yield* normalize(() => date(m.receivedDateTime)),
      isRead: m.isRead ?? null,
      subject: printable(m.subject),
      body: printable(
        type === "html"
          ? yield* normalize(() => plainHtml(m.body.content))
          : m.body.content,
      ),
      ...(preview && {html: type === "html" ? m.body.content : "",
        from: [m.from?.emailAddress.name, m.from?.emailAddress.address].filter(Boolean).join(" · ")}),
      folderIds: [m.parentFolderId],
      sender: m.from?.emailAddress.address ? [m.from.emailAddress.address] : [],
      recipient: recipients.flatMap((x) =>
        x.emailAddress.address ? [x.emailAddress.address] : [],
      ),
      names: [m.from, ...recipients].flatMap((x) =>
        x?.emailAddress.name ? [x.emailAddress.name] : [],
      ),
    } as const;
  });
}

type Inventory = NonNullable<GraphState["inventory"]>;
const startGraphInventory = (token: string) =>
  Effect.gen(function* () {
    const denied = yield* Effect.forEach(
      ["deleteditems", "junkemail", "searchfolders"],
      (alias) =>
        get(
          graphBase + "/mailFolders/" + alias + "?$select=id",
          token,
          immutable,
        ).pipe(
          Effect.flatMap((x) => decode(graphFolderRef, x)),
          Effect.map((r) => r.id),
          Effect.catchIf(
            (e) => alias === "searchfolders" && e.code === "not_found",
            () => Effect.succeed(null),
          ),
        ),
      { concurrency: 3 },
    );
    return {
      exclude: denied.filter((x) => x !== null),
      found: [],
      queue: [null],
      link: null,
      pages: 0,
    } satisfies Inventory;
  });
const inventoryPage = (token: string, scan: Inventory, names: boolean) =>
  Effect.gen(function* () {
    if (scan.pages >= maxInventoryPages) return yield* issue("folder_limit");
    const [parent, ...rest] = scan.queue;
    const url = yield* normalize(() =>
      folderListUrl(parent, scan.link, names),
    ).pipe(Effect.mapError(() => issue("reset_required")));
    const page = yield* get(url, token, immutable, true).pipe(
      Effect.flatMap((x) => decode(folderList, x)),
    );
    const entries: { id: string; name: string; parent: string | null }[] = [];
    const found = new Set(scan.found),
      children: string[] = [];
    for (const f of page.value) {
      if (parent !== null && parent !== f.parentFolderId)
        return yield* issue("reset_required");
      const type = (
        f["@odata.type"] ?? "#microsoft.graph.mailFolder"
      ).toLowerCase();
      if (
        f.isHidden ||
        scan.exclude.includes(f.id) ||
        type !== "#microsoft.graph.mailfolder" ||
        found.has(f.id)
      )
        continue;
      if (names) {
        if (!f.displayName) return yield* invalid();
        entries.push({ id: f.id, name: f.displayName, parent });
      }
      found.add(f.id);
      if (found.size > maxGraphFolders) return yield* issue("folder_limit");
      if (f.childFolderCount > 0) children.push(f.id);
    }
    const next = page["@odata.nextLink"] ?? null;
    if (next) {
      yield* normalize(() => folderListUrl(parent, next));
      if (next === scan.link) return yield* issue("reset_required");
    }
    const queue = [...(next ? [parent] : []), ...rest, ...children];
    return {
      entries,
      next: {
        ...scan,
        found: [...found],
        pages: scan.pages + 1,
        queue,
        link: next,
      } satisfies Inventory,
    };
  });
// Every Gmail inbox has the same label ID. Read only the profile field needed
// to distinguish authorizations, under the existing gmail.readonly grant.
export const gmailAddress = (accessToken: string) =>
  get(gmailBase + "/profile?fields=emailAddress", accessToken).pipe(
    Effect.flatMap(value => decode(Schema.Struct({
      emailAddress: Schema.String.check(Schema.isBetweenLength(1, 512)),
    }), value)),
    Effect.map(profile => profile.emailAddress.toLowerCase()),
  );

export const listFolders = (
  provider: Provider,
  accessToken: string,
  inboxOnly = false,
): Effect.Effect<readonly { id: string; name: string }[], MailboxError> =>
  provider === "gmail"
    ? gmailCatalog(accessToken).pipe(Effect.map(labels =>
        inboxOnly ? labels.filter(label => label.id === "INBOX") : labels))
    : inboxOnly
    ? get(graphBase + "/mailFolders/inbox?$select=id,displayName,isHidden", accessToken, immutable).pipe(
        Effect.flatMap(value => decode(graphInbox, value)),
        Effect.map(folder => folder.isHidden ? [] : [{ id: folder.id, name: folder.displayName }]),
      )
    : Effect.gen(function* () {
        let work: Inventory = yield* startGraphInventory(accessToken);
        const paths = new Map<string, string>();
        while (work.queue.length) {
          const page = yield* inventoryPage(accessToken, work, true);
          for (const entry of page.entries) {
            const ancestor =
              entry.parent === null ? null : paths.get(entry.parent);
            if (ancestor === undefined) return yield* invalid();
            const path =
              ancestor === null ? entry.name : ancestor + "/" + entry.name;
            if (path.length > 16384) return yield* issue("folder_limit");
            paths.set(entry.id, path);
          }
          work = page.next;
        }
        return [...paths]
          .map(([id, name]) => ({ id, name }))
          .sort((a, b) => a.name.localeCompare(b.name));
      });

interface GraphWork {
  ids: readonly string[];
  folders: readonly string[];
  cursor: string;
  complete: boolean;
}
const graph = (
  provider: GraphState["provider"],
  token: string,
  saved: string | null,
  selection: readonly string[] | null,
  cutoff: number | null,
) =>
  Effect.gen(function* () {
    let state: GraphState =
      saved === null
        ? newRound(provider, [])
        : yield* restore(graphCursor, saved, maxJson);
    if (state.provider !== provider) return yield* issue("reset_required");
    if (state.stage === "start") {
      state = {
        ...state,
        stage: "inventory",
        inventory: yield* startGraphInventory(token),
      };
    }
    const empty = (next: GraphState, complete = false): GraphWork => ({
      ids: [],
      folders: [],
      cursor: JSON.stringify(next),
      complete,
    });
    if (state.stage === "inventory") {
      const scan = state.inventory;
      if (!scan || !scan.queue.length) return yield* issue("reset_required");
      const { next: inventory } = yield* inventoryPage(token, scan, false);
      if (inventory.queue.length) return empty({ ...state, inventory });
      const found = new Set(
        inventory.found.filter(
          (id) => selection === null || selection.includes(id),
        ),
      );
      if (state.records.some((r) => !found.has(r.id)))
        return yield* issue("reset_required");
      const previous = new Map(state.records.map((r) => [r.id, r.link]));
      const records = [...found]
        .sort()
        .map((id) => ({ id, link: previous.get(id) ?? null }));
      return records.length
        ? empty({
            ...state,
            records,
            inventory: null,
            index: 0,
            stage: "messages",
          })
        : empty(newRound(provider, []), true);
    }
    const record = state.records[state.index];
    if (!record) return yield* issue("reset_required");
    const req = yield* graphHistoryRequest(
      record.id,
      record.link ?? undefined,
      cutoff !== null,
    ).pipe(Effect.mapError(() => issue("reset_required")));
    const page = yield* get(
      req.url,
      token,
      immutable + ", odata.maxpagesize=" + pageSize,
      true,
    ).pipe(
      Effect.flatMap((x) => decodeGraphHistory(record.id, x, cutoff !== null)),
      Effect.mapError((e) => (e instanceof MailboxError ? e : invalid())),
    );
    if (page.next && page.next === record.link) return yield* invalid();
    // Graph caps date-filtered message deltas at 5,000. Page the entire ID/date
    // stream, dropping confirmed-old initial records before any message GET.
    const baseline = record.link === null || !!record.initial;
    const ids = new Set<string>();
    for (const c of page.changes) {
      const received = receivedMillis(c.receivedAt);
      if (
        cutoff !== null &&
        baseline &&
        c.kind === "fetch" &&
        Number.isFinite(received) &&
        received < cutoff
      )
        continue;
      ids.add(c.sourceId);
    }
    const records = state.records.map((r, i) =>
      i === state.index
        ? {
            id: r.id,
            link: page.next ?? page.checkpoint,
            ...(cutoff !== null && baseline && page.next
              ? { initial: true }
              : {}),
          }
        : r,
    );
    const index = page.next ? state.index : state.index + 1,
      complete = index === records.length;
    const nextState = complete
      ? newRound(provider, records)
      : { ...state, records, index };
    return {
      ids: [...ids],
      folders: records.map((r) => r.id),
      cursor: JSON.stringify(nextState),
      complete,
    } satisfies GraphWork;
  });

const pendingWork = Schema.Struct({
  ids: Schema.Array(identifier).check(Schema.isBetweenLength(1, 10000)),
  folder: Schema.optionalKey(Schema.Null),
  folders: Schema.optionalKey(
    Schema.Array(identifier).check(Schema.isMaxLength(maxGraphFolders)),
  ),
  cursor: Schema.String.check(Schema.isBetweenLength(1, maxJson)),
  complete: Schema.Boolean,
});
// A history record can describe many messages. Persist its remaining IDs along
// with the following provider cursor before hydrating the next bounded batch.
export const readPage = (
  provider: Provider,
  accessToken: string,
  saved: string | null,
  selection: readonly string[] | null = null,
  since: string | null = null,
  batchSize: 1 | 2 | 8 = 8,
  cursorSince: string | null = since,
): Effect.Effect<MailboxPage, MailboxError> =>
  Effect.gen(function* () {
    if (
      selection &&
      (selection.length > 10000 ||
        selection.some((id) => !id || id.length > 2048))
    )
      return yield* issue("folder_limit");
    const allowed = selection === null ? null : [...new Set(selection)].sort();
    if ((since !== null && !validHistoryDate(since)) ||
        (cursorSince !== since && (!saved || !cursorSince || !since || !validHistoryDate(cursorSince) || cursorSince > since)))
      return yield* issue("invalid_since");
    // Provider pagination binds the original list date. Hydration must still use today's stricter cutoff.
    const cutoff = since === null ? null : Date.parse(since + "T00:00:00.000Z");
    const scope =
      allowed === null && cursorSince === null
        ? ""
        : "scope/" +
          createHash("sha256")
            .update(
              JSON.stringify(
                cursorSince === null
                  ? [provider, allowed]
                  : [provider, allowed, cursorSince],
              ),
            )
            .digest("hex") +
          "/";
    if (
      saved &&
      (!saved.startsWith(scope) || (!scope && saved.startsWith("scope/")))
    )
      return yield* issue("reset_required");
    const cursor = saved === null ? null : saved.slice(scope.length);
    if (allowed?.length === 0)
      return { changes: [], cursor: scope + "empty", complete: true };
    const prefix = "pending/" + provider + "/";
    const work = cursor?.startsWith(prefix)
      ? yield* restore(pendingWork, cursor.slice(prefix.length), maxJson)
      : provider === "gmail"
        ? yield* gmail(accessToken, cursor, allowed, cursorSince && cursorSince !== since
          ? Date.parse(cursorSince + "T00:00:00.000Z") : cutoff)
        : yield* graph(provider, accessToken, cursor, allowed, cutoff);
    const selected = "folders" in work ? work.folders : undefined;
    if ((provider !== "gmail") !== (selected !== undefined))
      return yield* issue("reset_required");
    if (work.ids.length > 10000) return yield* issue("message_too_large");
    const batch = work.ids.slice(0, batchSize);
    const remaining = work.ids.slice(batchSize);
    const following = remaining.length
      ? prefix + JSON.stringify({ ...work, ids: remaining })
      : work.cursor;
    if (following.length > maxJson) return yield* issue("message_too_large");
    const changes = yield* Effect.forEach(
      batch,
      (id) => {
        const read =
          selected === undefined
            ? gmailMessage(id, accessToken, allowed, cutoff)
            : graphMessage(selected, id, accessToken, cutoff);
        return read.pipe(
          Effect.catchIf(
            (e) => e.code === "message_too_large" || e.code === "invalid_page",
            (e) =>
              Effect.succeed({
                kind: "unavailable" as const,
                id,
                reason:
                  e.code === "message_too_large"
                    ? ("message_too_large" as const)
                    : ("unsupported_message" as const),
              }),
          ),
        );
      },
      { concurrency: 2 },
    );
    return {
      changes,
      complete: !remaining.length && work.complete,
      cursor: scope + following,
    };
  });

// Match the opaque local identity before fetching a body. Gmail search timestamps
// may differ from the stored internalDate, even for a message still in the inbox.
const gmailPreviewId = (token: string, seconds: number, matches: (id: string) => boolean) =>
  Effect.gen(function* () {
    for (const radius of [300, 86400]) {
      const query = new URLSearchParams({
        q: `after:${seconds-radius} before:${seconds+radius}`,
        maxResults: "500",
        fields: "messages/id,nextPageToken,resultSizeEstimate",
      });
      for (let page = 0; page < 10; page++) {
        const raw = yield* get(gmailBase + "/messages?" + query, token, undefined, false, true);
        const data = yield* decode(Schema.Struct({
          messages: Schema.optionalKey(Schema.Array(ref)), nextPageToken: Schema.optionalKey(opaque),
        }), raw);
        const match = data.messages?.find(r => matches(r.id));
        if (match) return match.id;
        if (!data.nextPageToken) break;
        query.set("pageToken", data.nextPageToken);
      }
    }
  });

const graphPreviewId = (token: string, seconds: number, matches: (id: string) => boolean) =>
  Effect.gen(function* () {
    let url = graphBase + "/messages?" + new URLSearchParams({
      "$filter": "receivedDateTime ge " + new Date((seconds-1)*1000).toISOString() + " and receivedDateTime lt " + new Date((seconds+2)*1000).toISOString(),
      "$select":"id", "$top":"500"
    });
    for (let page = 0; page < 10; page++) {
      const raw = yield* get(url, token, immutable);
      const data = yield* decode(Schema.Struct({value:Schema.Array(ref),"@odata.nextLink":Schema.optionalKey(opaque)}),raw);
      const match = data.value.find(r => matches(r.id));
      if (match) return match.id;
      const next = data["@odata.nextLink"];
      if (!next) break;
      const target = yield* normalize(() => new URL(next));
      if (target.origin + target.pathname !== graphBase + "/messages" || target.username || target.password) return yield* invalid();
      url = target.href;
    }
  });

export const readOriginalPreview = (provider: Provider, token: string, received: string,
  matches: (id: string) => boolean, selection: readonly string[] | null,
  allowedFolder: (id: string) => boolean, cutoff: number | null) => Effect.gen(function* () {
  const seconds = Math.floor(Date.parse(received)/1000);
  const lookup = provider === "gmail" ? gmailPreviewId : graphPreviewId;
  const id = yield* lookup(token, seconds, matches);
  if (!id) return yield* issue("not_found");
  const m = provider === "gmail" ? yield* gmailMessage(id,token,selection,cutoff,true) :
    yield* graphMessage(folder => allowedFolder(folder) && (selection === null || selection.includes(folder)),id,token,cutoff,true);
  if (m.kind !== "upsert") return yield* issue("not_found");
  return { subject:m.subject, sender:m.from ?? "", ...(m.names.length && {participantNames:m.names}), formatted: m.html ? yield* normalize(() => previewTree(m.html!)).pipe(Effect.catch(() => Effect.succeed(null))) : null,
    text:m.body, original: providerOriginal(provider, id, "webLink" in m ? m.webLink : undefined) };
});
