// Worker-side request/response contracts. These do not acquire a token or perform I/O.
import { Data, Effect, Schema } from "effect";

export class ProviderPageError extends Data.TaggedError("ProviderPageError")<{
  code: "invalid_cursor" | "invalid_page" | "invalid_folder";
}> {}
const error = (code: ProviderPageError["code"]) =>
  new ProviderPageError({ code });
const identifier = Schema.String.check(Schema.isBetweenLength(1, 2048));
const cursor = Schema.String.check(Schema.isBetweenLength(1, 16384));
const gmailPage = Schema.Struct({
  messages: Schema.optionalKey(
    Schema.Array(Schema.Struct({ id: identifier, threadId: identifier })).check(
      Schema.isMaxLength(500),
    ),
  ),
  nextPageToken: Schema.optionalKey(cursor),
  resultSizeEstimate: Schema.optionalKey(Schema.Int),
});
const graphPage = Schema.Struct({
  value: Schema.Array(
    Schema.Struct({
      id: identifier,
      receivedDateTime: Schema.optionalKey(Schema.NullOr(Schema.String)),
      "@removed": Schema.optionalKey(
        Schema.Struct({ reason: Schema.optionalKey(Schema.String) }),
      ),
    }),
  ).check(Schema.isMaxLength(1000)),
  "@odata.nextLink": Schema.optionalKey(cursor),
  "@odata.deltaLink": Schema.optionalKey(cursor),
});
export interface HistoryPage {
  changes: readonly {
    kind: "fetch" | "remove_from_scope";
    sourceId: string;
    receivedAt?: string;
  }[];
  next: string | null;
  checkpoint: string | null;
}

export const gmailHistoryRequest = (pageToken?: string) =>
  Effect.gen(function* () {
    const url = new URL(
      "https://gmail.googleapis.com/gmail/v1/users/me/messages",
    );
    url.searchParams.set("maxResults", "100");
    url.searchParams.set("includeSpamTrash", "false");
    if (pageToken !== undefined) {
      const valid = yield* Schema.decodeUnknownEffect(cursor)(pageToken).pipe(
        Effect.mapError(() => error("invalid_cursor")),
      );
      url.searchParams.set("pageToken", valid);
    }
    return {
      method: "GET" as const,
      url: url.href,
      redirect: "error" as const,
    };
  });

export const decodeGmailHistory = (input: unknown) =>
  Schema.decodeUnknownEffect(gmailPage)(input, {
    onExcessProperty: "error",
  }).pipe(
    Effect.mapError(() => error("invalid_page")),
    Effect.map(
      (page): HistoryPage => ({
        changes: (page.messages ?? []).map((m) => ({
          kind: "fetch",
          sourceId: m.id,
        })),
        next: page.nextPageToken ?? null,
        // Exhausting the initial enumeration does not establish a Gmail history ID.
        checkpoint: null,
      }),
    ),
  );

// Accept both documented Graph folder path forms. The folder ID is case sensitive.
const graphScope = (folder: string, link?: string, includeDate = false) =>
  Effect.try({
    try: () => {
      if (!/^[a-zA-Z0-9_+=/-]{1,2048}$/.test(folder))
        throw error("invalid_folder");
      const origin = "https://graph.microsoft.com";
      const path =
        "/v1.0/me/mailFolders/" +
        encodeURIComponent(folder) +
        "/messages/delta";
      if (link === undefined)
        return (
          origin +
          path +
          "?$select=id" +
          (includeDate ? ",receivedDateTime" : "")
        );
      if (link.length > 16384) throw error("invalid_cursor");
      const url = new URL(link);
      if (
        url.origin !== origin ||
        url.username ||
        url.password ||
        url.hash ||
        !url.search
      )
        throw error("invalid_cursor");
      if (
        includeDate &&
        [...url.searchParams.keys()].some((k) => k.toLowerCase() === "$filter")
      )
        throw error("invalid_cursor");
      const parts =
        /^\/v1\.0\/me\/mailfolders(?:\/([^/]+)|\('([^']+)'\))\/messages\/delta$/i.exec(
          url.pathname,
        );
      if (!parts || decodeURIComponent(parts[1] ?? parts[2]) !== folder)
        throw error("invalid_cursor");
      return link;
    },
    catch: (e) =>
      e instanceof ProviderPageError ? e : error("invalid_cursor"),
  });

export const graphHistoryRequest = (
  folder: string,
  link?: string,
  includeDate = false,
) =>
  graphScope(folder, link, includeDate).pipe(
    Effect.map((url) => ({
      method: "GET" as const,
      url,
      redirect: "error" as const,
      headers: {
        Prefer: 'IdType="ImmutableId", odata.maxpagesize=100',
      },
    })),
  );

export const decodeGraphHistory = (
  folder: string,
  input: unknown,
  includeDate = false,
) =>
  Effect.gen(function* () {
    const page = yield* Schema.decodeUnknownEffect(graphPage)(input).pipe(
      Effect.mapError(() => error("invalid_page")),
    );
    const next = page["@odata.nextLink"],
      checkpoint = page["@odata.deltaLink"];
    if ((next === undefined) === (checkpoint === undefined))
      return yield* error("invalid_page");
    const link = yield* graphScope(folder, next ?? checkpoint, includeDate);
    return {
      changes: page.value.map((m) => ({
        kind: m["@removed"]
          ? ("remove_from_scope" as const)
          : ("fetch" as const),
        sourceId: m.id,
        ...(m.receivedDateTime == null
          ? {}
          : { receivedAt: m.receivedDateTime }),
      })),
      next: next ? link : null,
      checkpoint: checkpoint ? link : null,
    } satisfies HistoryPage;
  });
