import type { compileRules } from "./regex-rules.ts";
import { createHmac } from "node:crypto";
import { Effect } from "effect";
import { SqlClient } from "effect/sql";
import { Content } from "./services.ts";
import { encrypt, decrypt, open, seal, type Payload } from "./privacy.ts";
import { originalURL, providerOriginal } from "./review/original.js";
import type { Provider } from "./providers/oauth.ts";
import type { MailboxChange } from "./providers/mailbox.ts";
import { preserveMailbox, type sanitizeMailbox } from "./mail-privacy.ts";

export function localId(
  key: Buffer,
  account: string,
  kind: "message" | "thread" | "folder" | "mailbox" | "mailbox-name",
  source: string,
) {
  const bytes = createHmac("sha256", key)
    .update([account, kind, source].join("\0"))
    .digest();
  bytes[6] = (bytes[6] & 15) | 128;
  bytes[8] = (bytes[8] & 63) | 128;
  const hex = bytes.subarray(0, 16).toString("hex");
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    hex.slice(12, 16),
    hex.slice(16, 20),
    hex.slice(20),
  ].join("-");
}

export const folderKeys = (
  key: Buffer,
  account: string,
  ids: readonly string[],
) => [...new Set(ids.map((id) => localId(key, account, "folder", id)))];

/**
 * Apply folder and history scope before preparing a provider change for local storage.
 * For an in-scope upsert, sanitize the text, derive local IDs, and evaluate address
 * rules while the original headers are still in memory.
 */
export const prepareChange = (
  key: Buffer,
  account: string,
  change: MailboxChange,
  sanitize: typeof sanitizeMailbox,
  selection: ReadonlySet<string> | null = null,
  since: string | null = null,
  rules?: ReturnType<typeof compileRules>,
  redactionEnabled = true,
) =>
  Effect.gen(function* () {
    const id = localId(key, account, "message", change.id);
    if (change.kind === "delete") return { kind: "delete" as const, id };
    if (change.kind === "unavailable")
      return {
        kind: "unavailable" as const,
        id,
        reason: change.reason,
      };
    const folders = change.folderIds ?? [];
    if (
      (selection && !folders.some((id) => selection.has(id))) ||
      (since !== null &&
        !(Date.parse(change.receivedAt) >= Date.parse(since + "T00:00:00Z")))
    )
      return { kind: "delete" as const, id };
    const analyzed = yield* Effect.result(
      redactionEnabled
        ? sanitize(change.subject, change.body, change.names)
        : preserveMailbox(change.subject, change.body, change.names),
    );
    if (analyzed._tag === "Failure") {
      if (analyzed.failure.code === "mail_privacy_input_too_large")
        return {
          kind: "unavailable" as const,
          id,
          reason: "message_too_large" as const,
        };
      return yield* analyzed.failure;
    }
    const clean: Payload = {
      ...analyzed.success,
      redacted: redactionEnabled,
      ...(change.providerPromotion && { providerPromotion: true }),
      ...rules?.matchAddresses(change.sender ?? [], change.recipient ?? []),
    };
    return {
      kind: "upsert" as const,
      id,
      thread: localId(key, account, "thread", change.thread),
      providerMessage: change.id,
      webLink: change.webLink,
      received: change.receivedAt,
      isRead: change.isRead ?? null,
      folders: folderKeys(key, account, folders),
      clean,
    };
  });
export type LocalChange = Effect.Success<ReturnType<typeof prepareChange>>;

export const sealOriginal = (key: Buffer, identity: string, link: string) =>
  seal(key, "original/" + identity, Buffer.from(link));

export function openOriginal(key: Buffer, provider: string, identity: string, box: string | null) {
  if (!box) return null;
  try {
    return originalURL(provider, open(key, "original/" + identity, box).toString());
  } catch {
    // Never disclose a damaged link. The next provider update can repair it.
    return null;
  }
}

/**
 * Persist a prepared change while the caller holds the account lease. The caller
 * commits the page and its cursor in one transaction so a failed page can be replayed.
 */
export const storeChange = (
  tenant: string,
  account: string,
  collection: string,
  provider: Provider,
  change: LocalChange,
  version: string,
) =>
  Effect.gen(function* () {
    const db = yield* SqlClient.SqlClient;
    const content = yield* Content;
    const where = db`tenant_id=${tenant} AND account_id=${account}`;
    if (change.kind === "unavailable") {
      yield* db`INSERT INTO mailbox_gaps (tenant_id,account_id,collection_id,message_id,reason)
              VALUES (${tenant},${account},${collection},${change.id},${change.reason})
              ON CONFLICT (tenant_id,account_id,message_id) DO UPDATE SET reason=excluded.reason`;
    } else {
      yield* db`DELETE FROM mailbox_gaps WHERE ${where} AND message_id=${change.id}`;
    }
    if (change.kind !== "upsert") {
      yield* db`DELETE FROM members WHERE ${where} AND message_id=${change.id}`;
      yield* db`DELETE FROM messages WHERE ${where} AND id=${change.id}`;
      return;
    }
    const [old] = yield* db<{
      revision: number;
      payload: string;
      original_box: string | null;
      thread_id: string;
      received: string;
    }>`SELECT revision,payload,original_box,thread_id,received_at::text AS received FROM messages WHERE ${where} AND id=${change.id} FOR UPDATE`;
    const updateFolders = db`INSERT INTO mailbox_message_folders
      (tenant_id,account_id,message_id,folder_keys,seen_version)
      VALUES (${tenant},${account},${change.id},ARRAY(SELECT jsonb_array_elements_text(${JSON.stringify(change.folders)}::jsonb)::uuid),${version})
      ON CONFLICT (tenant_id,account_id,message_id) DO UPDATE SET folder_keys=excluded.folder_keys,seen_version=excluded.seen_version`;
    const identity = [tenant, account, change.id].join("/") + "/";
    const link = change.clean.redacted ? providerOriginal(provider, change.providerMessage, change.webLink) : null;
    const linkBox = (revision: number) => link && sealOriginal(content.key, identity + revision, link);
    if (
      old &&
      old.thread_id === change.thread &&
      Date.parse(old.received) === Date.parse(change.received)
    ) {
      const previous = decrypt(
        content.key,
        identity + old.revision,
        old.payload,
      );
      if (
        previous.body === change.clean.body &&
        previous.subject === change.clean.subject &&
        previous.redacted === change.clean.redacted
      ) {
        const previousLink = openOriginal(content.key, provider, identity + old.revision, old.original_box);
        if (previousLink !== link)
          yield* db`UPDATE messages SET original_box=${linkBox(old.revision)} WHERE ${where} AND id=${change.id}`;
        const rulesChanged = previous.addressVersion !== change.clean.addressVersion;
        const promotionChanged = previous.providerPromotion !== change.clean.providerPromotion;
        if (
          rulesChanged ||
          promotionChanged ||
          JSON.stringify(previous.addressMatches) !==
            JSON.stringify(change.clean.addressMatches)
        ) {
          const payload = encrypt(
            content.key,
            identity + old.revision,
            change.clean,
          );
          yield* db`UPDATE messages SET payload=${payload} WHERE ${where} AND id=${change.id}`;
          // A configuration refresh leaves completed assignments for the bounded reprocess
          // command. Fence pending work, which may still hold the previous projection.
          if (rulesChanged)
            yield* db`UPDATE messages SET category_version=NULL WHERE ${where} AND id=${change.id}
              AND category_source IS DISTINCT FROM 'owner'`;
          const pendingOnly =
            rulesChanged && !promotionChanged
              ? db`AND category_labels IS NULL`
              : db``;
          yield* db`UPDATE messages SET category_labels=NULL,category_source=NULL,category_version=NULL,
            category_updated=NULL,category_attempts=0,category_due=now(),category_lease=NULL
            WHERE ${where} AND id=${change.id} AND category_source IS DISTINCT FROM 'owner' ${pendingOnly}`;
        }
        yield* db`UPDATE messages SET is_read=${change.isRead},projection_revision=revision,
          projection_redacted=${change.clean.redacted === true} WHERE ${where} AND id=${change.id}
          AND (is_read IS DISTINCT FROM ${change.isRead}::boolean OR projection_revision IS DISTINCT FROM revision
               OR projection_redacted IS DISTINCT FROM ${change.clean.redacted === true})`;
        yield* updateFolders;
        return;
      }
    }
    const rev = (old?.revision ?? 0) + 1;
    const payload = encrypt(content.key, identity + rev, change.clean);
    const text = change.clean.subject + "\n" + change.clean.body;
    yield* db`INSERT INTO messages (tenant_id,account_id,id,thread_id,received_at,revision,payload,original_box,terms,is_read,projection_revision,projection_redacted)
            VALUES (${tenant},${account},${change.id},${change.thread},${change.received},${rev},${payload},${linkBox(rev)},to_tsvector('english',${text}),${change.isRead},${rev},${change.clean.redacted === true})
            ON CONFLICT (tenant_id,account_id,id) DO UPDATE SET thread_id=excluded.thread_id,received_at=excluded.received_at,
            is_read=excluded.is_read,projection_revision=excluded.projection_revision,projection_redacted=excluded.projection_redacted,
            revision=excluded.revision,payload=excluded.payload,original_box=excluded.original_box,terms=excluded.terms,embedding=NULL,model=NULL`;
    yield* updateFolders;
    yield* db`INSERT INTO members VALUES (${tenant},${account},${collection},${change.id}) ON CONFLICT DO NOTHING`;
  });
