import { loadRegexRules } from "./regex-rules.ts";
import { Attention, AttentionSourceCheck, attentionPolicy } from "./attention.ts";
import { modelReviewVersion } from "./review/triage.js";
import { createHash, randomUUID } from "node:crypto";
import { Cause, Config, Context, Effect, Exit, Layer, Redacted, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { Content, failure, GatewayError } from "./services.ts";
import { encrypt, decrypt } from "./privacy.ts";
import {
  authorize,
  refresh,
  type ClientKind,
  type Provider,
} from "./providers/oauth.ts";
import { GmailImportPace, gmailAddress, gmailImportPacer, MailboxError, readPage, listFolders, readOriginalPreview } from "./providers/mailbox.ts";
import { prepareChange, storeChange, folderKeys, localId, sealOriginal } from "./mail-projection.ts";
import { originalURL } from "./review/original.js";
import { reviewPrincipal } from "./review-grant.ts";
import {
  activeRecipient,
  storePrivateReview,
  type Recipient,
} from "./private-review.ts";
import type { ReviewPublicKey } from "./review-keys.ts";
import { historyStartForDays, validHistoryDate } from "./mail-history.ts";
import { mailboxRedactionEnabled, sanitizeMailbox } from "./mail-privacy.ts";
import { disabledWorkspaces, resolveOwner, workAwaitingReview } from "./workspace/owner.ts";
import { refreshKey } from "./refresh-key.ts";
export class MailSource extends Context.Service<
  MailSource,
  {
    authorize: typeof authorize;
    refresh: (
      provider: Provider,
      refreshToken: string,
      kind?: ClientKind,
    ) => Effect.Effect<
      { accessToken: string; refreshToken: string | undefined },
      GatewayError
    >;
    readPage: typeof readPage;
    listFolders: typeof listFolders;
    gmailAddress?: typeof gmailAddress;
    preview?: typeof readOriginalPreview;
    sanitize: typeof sanitizeMailbox;
  }
>()("semality/MailSource") {
  static readonly live = Layer.succeed(this, {
    authorize,
    refresh: (provider, token, kind) => refresh(provider, token, kind),
    readPage,
    listFolders,
    gmailAddress,
    preview: readOriginalPreview,
    sanitize: sanitizeMailbox,
  });
}

// Account mode provides MailboxOwner per request from stored ownership; the
// operator CLI and unclaimed installs fall back to the configured env.
const owner = resolveOwner;

// Provider-only references remain valid for older callers with a single
// mailbox. Resolve once so a concurrent addition can never widen an UPDATE.
export type MailboxTarget = Provider | { provider: Provider; accountId: string };
const resolveMailbox = (target: MailboxTarget, forSync = false) =>
  Effect.gen(function* () {
    if (typeof target !== "string") return target;
    const db = yield* SqlClient.SqlClient, op = yield* owner;
    const rows = yield* db<{ account_id: string }>`SELECT account_id FROM mailbox_connections
      WHERE tenant_id=${op.tenant} AND provider=${target} LIMIT 2`;
    if (rows.length > 1) return yield* failure(409, "choose_mailbox");
    if (!rows.length) return yield* (forSync
      ? failure(409, "not_connected_or_sync_busy") : failure(404, "not_connected"));
    return { provider: target, accountId: rows[0].account_id };
  });

export function connectionName(value: unknown) {
  if (typeof value !== "string" || !value.trim() || value.length > 64 ||
      /[\p{Cc}\p{Bidi_Control}]/u.test(value)) throw failure(400, "invalid_connection_name");
  return value.trim().normalize("NFC");
}
const nameKey = (key: Buffer, tenant: string, name: string) =>
  localId(key, tenant, "mailbox-name", name.toLowerCase());
const nameBox = (key: Buffer, tenant: string, account: string, name: string) =>
  encrypt(key, [tenant, account, "name"].join("/"), { subject: "", body: name });

// Creating a local owner grants no mailbox access. Consent creates the collection grant.
export const ensureOwner = Effect.gen(function* () {
  const db = yield* SqlClient.SqlClient,
    op = yield* owner;
  if (op.principalId !== null) {
    const [stored] = yield* db<{ id: string }>`SELECT id FROM principals
    WHERE tenant_id=${op.tenant} AND id=${op.principalId}`;
    if (!stored) return yield* failure(403, "owner_mismatch");
    return stored.id;
  }
  // A workspace claimed by an account is managed: the legacy owner-token path
  // refuses it instead of recreating the principal its bearer was revoked from.
  const managed = yield* db<{ user_id: string }>`SELECT user_id FROM user_workspaces WHERE tenant_id=${op.tenant}`;
  if (managed.length) return yield* failure(409, "workspace_managed");
  yield* db`INSERT INTO principals (tenant_id,id,token_hash) VALUES (${op.tenant},${randomUUID()},${op.hash}) ON CONFLICT (token_hash) DO NOTHING`;
  const [principal] = yield* db<{
    id: string;
  }>`SELECT id FROM principals WHERE tenant_id=${op.tenant} AND token_hash=${op.hash}`;
  if (!principal) return yield* failure(403, "owner_mismatch");
  return principal.id;
});

export type FolderSelection = readonly string[] | null;
type Folder = { id: string; name: string };
export type FolderChooser = (
  folders: readonly Folder[],
  current: FolderSelection,
) => Effect.Effect<FolderSelection, GatewayError>;
const folderIds = Schema.Array(
  Schema.String.check(Schema.isBetweenLength(1, 2048)),
).check(Schema.isMaxLength(10000));
const normalizeSelection = (ids: FolderSelection) =>
  Effect.gen(function* () {
    if (ids === null) return null;
    const valid = yield* Schema.decodeUnknownEffect(folderIds)(ids).pipe(
      Effect.mapError(() => failure(400, "invalid_folder_selection")),
    );
    return [...new Set(valid)].sort();
  });
const checkCatalog = (
  ids: FolderSelection,
  folders: readonly Folder[],
  previous: FolderSelection = null,
) =>
  Effect.gen(function* () {
    const selected = yield* normalizeSelection(ids);
    const available = new Set([
      ...(previous ?? []),
      ...folders.map((f) => f.id),
    ]);
    if (selected?.some((id) => !available.has(id)))
      return yield* failure(400, "unknown_sync_folder");
    return selected;
  });
const packSelection = (
  key: Buffer,
  tenant: string,
  account: string,
  selection: FolderSelection,
) =>
  selection === null
    ? null
    : encrypt(key, [tenant, account, "folders"].join("/"), {
        subject: "",
        body: JSON.stringify(selection),
      });
export const unpackSelection = (
  key: Buffer,
  tenant: string,
  account: string,
  box: string | null,
): FolderSelection =>
  box === null
    ? null
    : Schema.decodeUnknownSync(folderIds)(
        JSON.parse(
          decrypt(key, [tenant, account, "folders"].join("/"), box).body,
        ),
      );

const defaultNames = { gmail: "Gmail", hotmail: "Outlook (personal)", microsoft365: "Outlook (work or school)" };
// Serialize default label checks and first-mailbox task binding with connection creation.
export const lockMailboxConnections = (db: SqlClient.SqlClient, tenant: string) =>
  db`SELECT pg_advisory_xact_lock(hashtextextended('semality/mailbox-name/v1/' || ${tenant}::uuid::text, 914528731))`;

export const checkConnection = (provider: Provider, name?: string, except?: string) =>
  Effect.gen(function* () {
    const db = yield* SqlClient.SqlClient, op = yield* owner;
    const label = name ?? defaultNames[provider];
    const digest = nameKey(op.key, op.tenant, label);
    const rows = yield* db<{ provider: Provider; name_key: string | null }>`
      SELECT provider,name_key FROM mailbox_connections WHERE tenant_id=${op.tenant}
      ${except ? db`AND account_id<>${except}` : db``}
      AND (name_key=${digest} OR name_key IS NULL ${name === undefined ? db`OR provider=${provider}` : db``})`;
    if (name === undefined && rows.some(row => row.provider === provider))
      return yield* failure(409, "already_connected");
    if (rows.some(row => row.name_key === digest || (!row.name_key && defaultNames[row.provider].toLowerCase() === label.toLowerCase())))
      return yield* failure(409, "connection_name_taken");
  });

export const connectMailbox = (
  provider: Provider,
  choose?: FolderChooser | "inbox",
  directSelection?: FolderSelection,
  since?: string | null,
  storage: "private" | "indexed" = "private",
  prompt?: (url: string) => void,
  grant?: {
    accessToken: string;
    refreshToken: string;
    kind?: ClientKind;
    confirm: Effect.Effect<void, GatewayError, SqlClient.SqlClient>;
  },
  name?: string,
) =>
  Effect.gen(function* () {
    yield* mailboxRedactionEnabled;
    const db = yield* SqlClient.SqlClient;
    const op = yield* owner;
    const source = yield* MailSource;
    const kind = grant ? grant.kind ?? "web" : "native";
    if (provider === "microsoft365" && (kind !== "web" || !op.principalId || storage !== "private"))
      return yield* failure(400, "private_web_mailbox_required");
    if (grant && kind === "native" && (provider !== "gmail" || !op.principalId || storage !== "private"))
      return yield* failure(400, "invalid_option");
    if (name !== undefined && (!name || choose !== "inbox" || directSelection !== undefined))
      return yield* failure(400, "invalid_option");
    yield* checkConnection(provider, name);
    const start = since === undefined ? historyStartForDays(30) : since;
    if (start !== null && !validHistoryDate(start))
      return yield* failure(400, "invalid_history_start");
    const confirm = grant?.confirm ?? Effect.void;
    let refreshToken = grant?.refreshToken ?? (yield* source.authorize(provider, prompt));
    let selection: FolderSelection = null;
    let sourceKey: string | null = null;
    let backfill: { account: string; digest: string } | undefined;
    if (directSelection === null || directSelection?.length === 0) {
      selection = directSelection;
    } else if (choose || directSelection) {
      const tokens = grant ?? (yield* source.refresh(provider, refreshToken, kind));
      refreshToken = tokens.refreshToken ?? refreshToken;
      yield* confirm;
      const folders = yield* source.listFolders(provider, tokens.accessToken, choose === "inbox" && !directSelection);
      if (choose === "inbox" && !directSelection && folders.length !== 1)
        return yield* failure(400, "inbox_unavailable");
      const ids = directSelection ?? (typeof choose === "function" ? yield* choose(folders, null) : [folders[0].id]);
      selection = yield* checkCatalog(ids, folders);
      if (name) {
        const identify = (token: string, inbox?: string) => Effect.gen(function* () {
          yield* confirm;
          const id = provider === "gmail"
            ? yield* (source.gmailAddress?.(token) ?? failure(503, "mailbox_identity_unavailable"))
            : inbox ?? (yield* source.listFolders(provider, token, true))[0]?.id;
          if (!id) return yield* failure(400, "inbox_unavailable");
          return localId(op.key, op.tenant, "mailbox", provider + "/" + id);
        });
        sourceKey = yield* identify(tokens.accessToken, folders[0].id);
        // Only pre-upgrade and operator connections lack a source identity.
        const [legacy] = yield* db<{ account_id: string }>`SELECT account_id FROM mailbox_connections
          WHERE tenant_id=${op.tenant} AND provider=${provider} AND source_key IS NULL`;
        if (legacy) {
          yield* confirm;
          const token = yield* connectedAccess(provider, legacy.account_id, undefined, false);
          backfill = { account: legacy.account_id, digest: yield* identify(token) };
        }
      }
    }
    const account = randomUUID(),
      collection = randomUUID();
    yield* db.withTransaction(
      Effect.gen(function* () {
        yield* confirm;
        const key = yield* refreshKey(op.key, true);
        yield* lockMailboxConnections(db, op.tenant);
        yield* checkConnection(provider, name);
        if (backfill)
          yield* db`UPDATE mailbox_connections SET source_key=${backfill.digest} WHERE tenant_id=${op.tenant}
            AND account_id=${backfill.account} AND provider=${provider} AND source_key IS NULL`;
        if (sourceKey && (yield* db`SELECT 1 FROM mailbox_connections WHERE tenant_id=${op.tenant}
          AND provider=${provider} AND source_key IS NULL`).length)
          return yield* failure(409, "connection_changed");
        const box = encrypt(key, [op.tenant, account, "refresh"].join("/"), {
          subject: "", body: refreshToken,
        });
        const principalId = yield* ensureOwner;
        const recipient =
          storage === "private"
            ? reviewPrincipal(op.tenant, principalId)
            : null;
        yield* db`INSERT INTO accounts (tenant_id,id,provider,review_principal,history_since,synced_at) VALUES (${op.tenant},${account},${provider},${recipient},${start}::date,CASE WHEN ${selection?.length === 0}::boolean THEN now() ELSE NULL END)`;
        yield* db`INSERT INTO collections VALUES (${op.tenant},${account},${collection})`;
        const inserted = yield* db`INSERT INTO mailbox_connections
          (tenant_id,account_id,collection_id,provider,refresh_box,folder_selection_box,folder_version,oauth_client_kind,name_box,name_key,source_key)
          VALUES (${op.tenant},${account},${collection},${provider},${box},${packSelection(op.key, op.tenant, account, selection)},
            ${selection === null ? 0 : 1},${kind},${name ? nameBox(op.key, op.tenant, account, name) : null},
            ${name ? nameKey(op.key, op.tenant, name) : null},${sourceKey})
          ON CONFLICT DO NOTHING RETURNING account_id`;
        if (!inserted.length) return yield* failure(409, "already_connected");
        yield* db`UPDATE workspace_tasks SET account_id=${account},bind_on_connect=false
          WHERE tenant_id=${op.tenant} AND provider=${provider} AND bind_on_connect`;
        yield* db`INSERT INTO access_grants (tenant_id,principal_id,account_id,collection_id,read_messages)
      VALUES (${op.tenant},${principalId},${account},${collection},true)`;
      }),
    );
    return account;
  });

type Claim = {
  attention_classifier: string | null;
  account_id: string;
  collection_id: string;
  folder_selection_box: string | null;
  folder_version: string;
  folder_reconciling: boolean;
  cursor_box: string | null;
};

// Serialize refresh-token rotation for the watcher and the owner CLI. Commit a
// provider-revoked grant purge before returning its typed error to the caller.
const connectedAccess = (provider: Provider, account: string, lease?: string, retireRevoked = true) =>
  Effect.gen(function* () {
    const db = yield* SqlClient.SqlClient,
      op = yield* owner,
      source = yield* MailSource;
    const result = yield* db.withTransaction(
      Effect.gen(function* () {
        const key = yield* refreshKey(op.key);
        const scoped = db`tenant_id=${op.tenant} AND account_id=${account} AND provider=${provider}`;
        const fence = lease
          ? db`AND lease_id=${lease} AND lease_until>now()`
          : db``;
        const [row] = yield* db<{
          refresh_box: string;
          oauth_client_kind: ClientKind;
        }>`SELECT refresh_box,oauth_client_kind FROM mailbox_connections WHERE ${scoped} ${fence}
          AND tenant_id NOT IN (${disabledWorkspaces(db)}) FOR UPDATE`;
        if (!row)
          return yield* failure(
            409,
            lease ? "sync_lease_expired" : "connection_changed",
          );
        const aad = [op.tenant, account, "refresh"].join("/");
        const token = yield* Effect.try({
          try: () => decrypt(key, aad, row.refresh_box).body,
          catch: () => failure(500, "refresh_key_unavailable"),
        });
        const refreshed = yield* Effect.result(
          source.refresh(provider, token, row.oauth_client_kind),
        );
        if (refreshed._tag === "Failure") {
          if (
            retireRevoked && ["oauth_grant_invalid", "read_only_scope_required"].includes(
              refreshed.failure.code,
            )
          )
            yield* purgeAccount(op.tenant, account);
        } else if (
          refreshed.success.refreshToken &&
          refreshed.success.refreshToken !== token
        ) {
          const box = encrypt(key, aad, {
            subject: "",
            body: refreshed.success.refreshToken,
          });
          yield* db`UPDATE mailbox_connections SET refresh_box=${box} WHERE ${scoped}`;
        }
        return refreshed;
      }),
    );
    if (result._tag === "Failure") return yield* result.failure;
    return result.success.accessToken;
  });

const settingsFor = (target: MailboxTarget) =>
  Effect.gen(function* () {
    const op = yield* owner,
      db = yield* SqlClient.SqlClient;
    const { provider, accountId } = yield* resolveMailbox(target);
    const [row] = yield* db<{
      account_id: string;
      name_box: string | null;
      folder_selection_box: string | null;
      version: string;
      since: string | null;
      retention_days: number | null;
    }>`
    SELECT c.account_id,c.name_box,c.folder_selection_box,c.folder_version::text AS version,a.retention_days,to_char(a.history_since,'YYYY-MM-DD') AS since
    FROM mailbox_connections c JOIN accounts a ON (a.tenant_id,a.id)=(c.tenant_id,c.account_id)
    WHERE c.tenant_id=${op.tenant} AND c.provider=${provider} AND c.account_id=${accountId}`;
    if (!row) return yield* failure(404, "not_connected");
    return {
      provider, account: row.account_id,
      nameBox: row.name_box,
      name: row.name_box ? decrypt(op.key, [op.tenant, row.account_id, "name"].join("/"), row.name_box).body : undefined,
      revision: row.account_id + "/" + row.version + (row.name_box ? "/" + createHash("sha256").update(row.name_box).digest("hex") : ""),
      version: row.version,
      since: row.since,
      retentionDays: row.retention_days,
      selection: unpackSelection(
        op.key,
        op.tenant,
        row.account_id,
        row.folder_selection_box,
      ),
    };
  });
const catalogFor = (provider: Provider, account: string) =>
  Effect.gen(function* () {
    const source = yield* MailSource;
    return yield* source.listFolders(
      provider,
      yield* connectedAccess(provider, account),
    );
  });
export const getMailboxFolders = (provider: Provider) =>
  Effect.gen(function* () {
    const { account, selection } = yield* settingsFor(provider);
    return { folders: yield* catalogFor(provider, account), selection };
  });

export const editMailboxFolders = (
  provider: Provider,
  choose: FolderChooser,
  directSelection?: FolderSelection,
) =>
  Effect.gen(function* () {
    const settings = yield* settingsFor(provider);
    const { account, selection: current } = settings;
    let next: FolderSelection;
    if (
      directSelection !== undefined &&
      (directSelection === null ||
        directSelection.every((id) => current?.includes(id)))
    ) {
      next = yield* normalizeSelection(directSelection);
    } else {
      const folders = yield* catalogFor(provider, account);
      const requested =
        directSelection === undefined
          ? yield* choose(folders, current)
          : directSelection;
      next = yield* checkCatalog(requested, folders, current);
    }
    return yield* saveScope(settings, next, settings.since);
  });

export const getMailboxHistory = (provider: Provider) =>
  settingsFor(provider).pipe(Effect.map((settings) => settings.since));

export const workspaceMailboxScope = (target: MailboxTarget) => Effect.gen(function* () {
  const settings = yield* settingsFor(target);
  return { selection: settings.selection, since: settings.since, retentionDays: settings.retentionDays,
    version: settings.revision, ...(settings.name && { name: settings.name }),
    folders: yield* catalogFor(settings.provider, settings.account) };
});

export const updateMailboxScope = (target: MailboxTarget, selection: FolderSelection, since: string | null, version: string, retentionDays?: unknown, name?: string) =>
  Effect.gen(function* () {
    if (since !== null && !validHistoryDate(since)) return yield* failure(400, "invalid_history_start");
    if (retentionDays !== undefined && retentionDays !== null &&
        (typeof retentionDays !== "number" || !Number.isInteger(retentionDays) || retentionDays < 1 || retentionDays > 36500))
      return yield* failure(400, "invalid_retention_days");
    const settings = yield* settingsFor(target);
    if (settings.revision !== version) return yield* failure(409, "folder_selection_changed");
    const next = selection === null || selection.every(id => settings.selection?.includes(id))
      ? yield* normalizeSelection(selection)
      : yield* checkCatalog(selection, yield* catalogFor(settings.provider, settings.account), settings.selection);
    return yield* saveScope(settings, next, since, retentionDays, name);
  });

export const editMailboxHistory = (provider: Provider, since: string | null) =>
  Effect.gen(function* () {
    if (since !== null && !validHistoryDate(since))
      return yield* failure(400, "invalid_history_start");
    const settings = yield* settingsFor(provider);
    return yield* saveScope(settings, settings.selection, since);
  });

type MailboxSettings = Effect.Success<ReturnType<typeof settingsFor>>;
const saveScope = (
  settings: MailboxSettings,
  next: FolderSelection,
  since: string | null,
  retentionDays = settings.retentionDays,
  name?: string,
) =>
  Effect.gen(function* () {
    const op = yield* owner,
      db = yield* SqlClient.SqlClient;
    const { account, version, selection: current } = settings;
    const where = db`tenant_id=${op.tenant} AND account_id=${account}`;
    return yield* db.withTransaction(
      Effect.gen(function* () {
        const renamed = name !== undefined && name !== settings.name;
        if (renamed) yield* lockMailboxConnections(db, op.tenant);
        const [held] =
          yield* db`SELECT 1 FROM mailbox_connections WHERE ${where} AND folder_version=${version}
            AND name_box IS NOT DISTINCT FROM ${settings.nameBox}::text FOR UPDATE`;
        if (!held)
          return yield* failure(409, "folder_selection_changed");
        if (renamed) {
          yield* checkConnection(settings.provider, name, account);
          yield* db`UPDATE mailbox_connections SET name_box=${nameBox(op.key, op.tenant, account, name)},
            name_key=${nameKey(op.key, op.tenant, name)} WHERE ${where}`;
        }
        const foldersChanged = JSON.stringify(next) !== JSON.stringify(current);
        if (!foldersChanged && since === settings.since && retentionDays === settings.retentionDays) return renamed;
        if (settings.retentionDays) yield* db`SELECT expire_mail(${op.tenant},${account})`;
        if (foldersChanged && next !== null) {
          const keys = folderKeys(op.key, account, next);
          const retained = db`SELECT message_id FROM mailbox_message_folders WHERE ${where}
        AND folder_keys && ARRAY(SELECT jsonb_array_elements_text(${JSON.stringify(keys)}::jsonb)::uuid)`;
          yield* db`DELETE FROM members WHERE ${where} AND message_id NOT IN (${retained})`;
          yield* db`DELETE FROM messages WHERE ${where} AND id NOT IN (${retained})`;
          yield* db`DELETE FROM private_review_items WHERE ${where} AND NOT (folder_keys && ARRAY(SELECT jsonb_array_elements_text(${JSON.stringify(keys)}::jsonb)::uuid))`;
        }
        if (
          since !== null &&
          (settings.since === null || since > settings.since)
        ) {
          const expired = db`SELECT id FROM messages WHERE ${where} AND received_at < ${since + "T00:00:00Z"}::timestamptz`;
          yield* db`DELETE FROM members WHERE ${where} AND message_id IN (${expired})`;
          yield* db`DELETE FROM messages WHERE ${where} AND received_at < ${since + "T00:00:00Z"}::timestamptz`;
          yield* db`DELETE FROM private_review_items WHERE ${where} AND received_at < ${since + "T00:00:00Z"}::timestamptz`;
        }
        yield* db`DELETE FROM mailbox_gaps WHERE ${where}`;
        const empty = next?.length === 0;
        yield* db`UPDATE mailbox_connections SET folder_selection_box=${packSelection(op.key, op.tenant, account, next)},
      folder_version=folder_version+1,share_scope_version=share_scope_version+1,
      folder_reconciling=${!empty},lease_id=NULL,lease_until=NULL,
      scoped_lease_id=NULL,cursor_box=NULL,round_started_at=NULL WHERE ${where}`;
        yield* db`UPDATE accounts SET history_since=${since}::date,retention_days=${retentionDays},index_epoch=index_epoch+1,synced_at=CASE WHEN ${empty}::boolean THEN now() ELSE NULL END
      WHERE tenant_id=${op.tenant} AND id=${account}`;
        return true;
      }),
    );
  });

// One transaction per mailbox. The watcher also sweeps paused and disabled accounts.
export const expireMail = Effect.gen(function* () {
  const db = yield* SqlClient.SqlClient;
  const rows = yield* db<{ tenant_id: string; id: string }>`SELECT tenant_id,id FROM accounts
    WHERE retention_days IS NOT NULL ORDER BY tenant_id,id`;
  let removed = 0;
  let failed = false;
  for (const row of rows) {
    const result = yield* Effect.result(db<{ removed: number }>`SELECT expire_mail(${row.tenant_id},${row.id}) AS removed`);
    if (result._tag === "Failure") failed = true;
    else removed += result.success[0].removed;
  }
  if (failed) return yield* failure(500, "retention_cleanup_failed");
  return { mailboxes: rows.length, removed };
});

export const syncMailbox = (target: MailboxTarget, rebuild = false, onStarted?: () => void) =>
  Effect.gen(function* () {
    const redactionEnabled = yield* mailboxRedactionEnabled;
    const db = yield* SqlClient.SqlClient,
      op = yield* owner,
      source = yield* MailSource;
    const { provider, accountId } = yield* resolveMailbox(target, true);
    const budget = provider === "gmail"
      ? yield* Config.Int("GMAIL_SYNC_UNITS_PER_MINUTE").pipe(Config.withDefault(5400))
      : undefined;
    // Even an eight-message page with extra date checks must fit its lease.
    if (budget !== undefined && (!Number.isSafeInteger(budget) || budget < 120))
      return yield* failure(400, "invalid_gmail_sync_budget");
    const pace = budget === undefined ? undefined : gmailImportPacer(budget);
    const lease = randomUUID();
    const scoped = db`tenant_id=${op.tenant} AND account_id=${accountId} AND provider=${provider}`;
    const checkReviewGrant = (row: Claim, principal: string | null) =>
      provider !== "microsoft365" ? Effect.void : Effect.gen(function* () {
        const [grant] = yield* db`SELECT 1 FROM access_grants WHERE tenant_id=${op.tenant}
          AND principal_id=${principal} AND account_id=${row.account_id}
          AND collection_id=${row.collection_id} AND read_messages FOR SHARE`;
        if (!grant) return yield* failure(409, "review_grant_required");
      });
    const claim = Effect.gen(function* () {
      const [row] =
        yield* db<Claim>`UPDATE mailbox_connections SET lease_id=${lease},review_lease_id=${lease},scoped_lease_id=${lease},history_lease_id=${lease},retention_lease_id=${lease},lease_until=now()+interval '15 minutes',round_started_at=coalesce(round_started_at,now())
      WHERE ${scoped} AND (lease_until IS NULL OR lease_until <= now())
        AND tenant_id NOT IN (${disabledWorkspaces(db)})
      RETURNING account_id,collection_id,folder_selection_box,folder_version::text,folder_reconciling,cursor_box,attention_classifier`;
      if (!row) return yield* failure(409, "not_connected_or_sync_busy");
      // Read in a new statement after obtaining the connection lock. A history
      // edit may have committed while the claim waited for that lock.
      const [account] = yield* db<{
        since: string | null;
        retention_days: number | null;
        review_principal: string | null;
      }>`SELECT review_principal,retention_days,to_char(retained_history_start(history_since,retention_days),'YYYY-MM-DD') AS since
        FROM accounts WHERE tenant_id=${op.tenant} AND id=${row.account_id}`;
      if (!account) return yield* failure(409, "connection_changed");
      yield* checkReviewGrant(row, account.review_principal);
      if (account.retention_days) yield* db`SELECT expire_mail(${op.tenant},${row.account_id})`;
      const classifier = `attention/v${modelReviewVersion}/${attentionPolicy}`;
      // Start one resumable enumeration after an upgrade. Existing ciphertext
      // stays available until replaced or reconciled at the end of the scan.
      if (account.review_principal && row.attention_classifier !== classifier) {
        const [revision] = yield* db<{ version: string }>`UPDATE mailbox_connections
          SET attention_classifier=${classifier},folder_version=folder_version+1,
              folder_reconciling=true,cursor_box=NULL,round_started_at=now()
          WHERE ${scoped} RETURNING folder_version::text AS version`;
        row.folder_version = revision.version;
        row.folder_reconciling = true;
        row.cursor_box = null;
        yield* db`UPDATE accounts SET synced_at=NULL,index_epoch=index_epoch+1
          WHERE tenant_id=${op.tenant} AND id=${row.account_id}`;
      }
      return {
        ...row,
        since: account.since,
        rolling: account.retention_days !== null,
        principal: account.review_principal,
      };
    });
    return yield* Effect.acquireUseRelease(
      db.withTransaction(claim),
      (row) =>
        Effect.gen(function* () {
          const account = row.account_id;
          const where = db`tenant_id=${op.tenant} AND account_id=${account}`;
          const mine = db`${where} AND lease_id=${lease} AND lease_until>now()
            AND tenant_id NOT IN (${disabledWorkspaces(db)})`;
          // A page spanning UTC midnight must restart at the saved cursor under the new window.
          const currentWindow = row.rolling ? db`AND EXISTS (SELECT FROM accounts a WHERE a.tenant_id=${op.tenant}
            AND a.id=${account} AND retained_history_start(a.history_since,a.retention_days)=${row.since}::date)` : db``;
          const lock = Effect.gen(function* () {
            const held =
              yield* db`SELECT account_id FROM mailbox_connections WHERE ${mine} ${currentWindow} FOR UPDATE`;
            if (!held.length) return yield* failure(409, "sync_lease_expired");
            yield* checkReviewGrant(row, row.principal);
          });
          const renewLease = db`UPDATE mailbox_connections SET lease_until=now()+interval '15 minutes'
            WHERE ${mine} RETURNING lease_id`.pipe(Effect.flatMap(renewed =>
              renewed.length ? Effect.void : Effect.fail(failure(409, "sync_lease_expired"))));
          const aad = (field: string) => [op.tenant, account, field].join("/");
          const ids = unpackSelection(
            op.key,
            op.tenant,
            account,
            row.folder_selection_box,
          );
          if (ids?.length === 0) return { account, pages: 0 };
          let recipient: Recipient | undefined;
          if (row.principal) {
            const [profile] = yield* db<{
              key_id: string;
              public_key: ReviewPublicKey;
            }>`SELECT key_id,public_key FROM review_keys
              WHERE tenant_id=${op.tenant} AND principal_id=${row.principal}`;
            if (!profile) return yield* failure(409, "review_key_required");
            recipient = yield* activeRecipient(
              op.tenant, row.principal,
              profile.key_id,
              profile.public_key,
            );
          }
          const regexRules = recipient ? undefined : yield* loadRegexRules;
          const selection = ids === null ? null : new Set(ids);
          onStarted?.();
          const getAccess = connectedAccess(provider, account, lease);
          let access = yield* getAccess;
          const saved = row.cursor_box ? decrypt(op.key, aad("cursor"), row.cursor_box) : null;
          let cursor = saved?.body ?? null;
          // Keep the list query stable across midnight. Explicit scope changes clear the entire cursor.
          let cursorSince = row.rolling && saved?.subject ? saved.subject : row.since;
          const resetIndex = db.withTransaction(
            Effect.gen(function* () {
              yield* lock;
              yield* db`DELETE FROM mailbox_gaps WHERE ${where}`;
              yield* db`DELETE FROM members WHERE ${where}`;
              yield* db`DELETE FROM messages WHERE ${where}`;
              yield* db`DELETE FROM private_review_items WHERE ${where}`;
              yield* db`UPDATE accounts SET synced_at=NULL,index_epoch=index_epoch+1 WHERE tenant_id=${op.tenant} AND id=${account}`;
              yield* db`UPDATE mailbox_connections SET cursor_box=NULL,round_started_at=now() WHERE ${mine}`;
            }),
          );
          if (rebuild) {
            yield* resetIndex;
            cursor = null;
            cursorSince = row.since;
          }
          let pages = 0,
            reset = false,
            quotaFailures = 0;
          while (true) {
            yield* checkReviewGrant(row, row.principal);
            const readPage = () => source.readPage(provider, access, cursor, ids, row.since, recipient ? 1 : 8, cursorSince);
            const read = readPage().pipe(
              Effect.catchIf(
                error => error.code === "reauthorize",
                () => Effect.gen(function* () {
                  access = yield* getAccess;
                  yield* checkReviewGrant(row, row.principal);
                  return yield* readPage();
                }),
              ),
            );
            const pageResult = yield* Effect.result(
              pace ? Effect.provideService(read, GmailImportPace, pace) : read,
            );
            if (
              pageResult._tag === "Failure" &&
              "code" in pageResult.failure &&
              pageResult.failure.code === "reset_required" &&
              cursor &&
              !reset
            ) {
              // The provider can no longer certify old membership. Rebuild under stable local IDs.
              yield* resetIndex;
              cursor = null;
              cursorSince = row.since;
              reset = true;
              continue;
            }
            if (pageResult._tag === "Failure") {
              const error = pageResult.failure;
              if (provider !== "gmail" || !(error instanceof MailboxError) || error.code !== "rate_limited")
                return yield* Effect.fail(error);
              const backoff = Math.min(900, 60 * 2 ** Math.min(quotaFailures++, 4));
              let remaining = Math.max(error.retryAfterSeconds ?? 0, backoff) + Math.floor(Math.random() * 6);
              yield* Effect.logInfo(`Gmail sync rate limited. Retrying the current page in ${remaining} seconds.`);
              // Keep a single claimant through cooldown, without holding a DB
              // transaction or extending a crashed worker's lease for hours.
              while (remaining > 0) {
                yield* renewLease;
                const seconds = Math.min(remaining, 300);
                yield* Effect.sleep(seconds * 1000);
                remaining -= seconds;
              }
              yield* lock;
              continue;
            }
            quotaFailures = 0;
            const page = pageResult.success;
            if (!page.complete && page.cursor === cursor)
              return yield* failure(502, "stalled_provider_cursor");
            yield* lock;
            const prepare = Effect.forEach(
              page.changes,
              (change) =>
                prepareChange(
                  op.key,
                  account,
                  change,
                  source.sanitize,
                  selection,
                  row.since,
                  regexRules,
                  row.principal ? true : redactionEnabled,
                ).pipe(Effect.flatMap(local => Effect.gen(function* () {
                  const review = recipient && local.kind === "upsert"
                    ? yield* (yield* Attention)(local.clean).pipe(Effect.provideService(
                      AttentionSourceCheck, lock.pipe(Effect.mapError(() => failure(409, "sync_lease_expired"))),
                    )) : undefined;
                  return { local, review };
                }))),
              { concurrency: 2 },
            );
            // Multiple model passes can outlast a lease even for a single message.
            const changes = yield* recipient ? Effect.raceFirst(prepare,
              Effect.forever(Effect.sleep("1 minute").pipe(Effect.andThen(renewLease)))) : prepare;
            yield* db.withTransaction(
              Effect.gen(function* () {
                yield* lock;
                for (const { local: change, review } of changes) {
                  if (recipient) {
                    yield* storePrivateReview(
                      op.tenant,
                      account,
                      row.collection_id,
                      provider,
                      recipient,
                      change,
                      row.folder_version,
                      review,
                    );
                    continue;
                  }
                  yield* storeChange(
                    op.tenant,
                    account,
                    row.collection_id,
                    provider,
                    change,
                    row.folder_version,
                  );
                }
                if (page.complete && row.folder_reconciling) {
                  // Retained entries may have been deleted upstream before the new
                  // history anchor. Only a finished scan can retire unseen entries.
                  const seen = db`SELECT message_id FROM mailbox_message_folders WHERE ${where} AND seen_version=${row.folder_version}`;
                  yield* db`DELETE FROM members WHERE ${where} AND message_id NOT IN (${seen})`;
                  yield* db`DELETE FROM messages WHERE ${where} AND id NOT IN (${seen})`;
                  yield* db`DELETE FROM private_review_items WHERE ${where} AND seen_version<>${row.folder_version}`;
                }
                const next = encrypt(op.key, aad("cursor"), {
                  subject: row.rolling ? cursorSince ?? "" : "",
                  body: page.cursor,
                });
                // A page may resume days later. Report coverage conservatively from the
                // beginning of the reconciled round, including across process restarts.
                yield* db`UPDATE accounts SET synced_at=CASE WHEN ${page.complete} THEN
                  (SELECT round_started_at FROM mailbox_connections WHERE ${where}) ELSE synced_at END,
                  index_epoch=index_epoch+1 WHERE tenant_id=${op.tenant} AND id=${account}`;
                yield* db`UPDATE mailbox_connections SET cursor_box=${next},last_sync_error=NULL,lease_until=now()+interval '15 minutes',
                  folder_reconciling=CASE WHEN ${page.complete} THEN false ELSE folder_reconciling END,
                  round_started_at=CASE WHEN ${page.complete} THEN NULL ELSE round_started_at END
                  WHERE ${where} AND lease_id=${lease}`;
              }),
            );
            pages++;
            if (page.complete) return { account, pages };
            cursor = page.cursor;
          }
        }),
      (_, exit) => {
        const interrupted = Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause);
        const error = Exit.isFailure(exit) ? Cause.squash(exit.cause) : undefined;
        // Never persist an exception message, provider response or email text.
        const code = error instanceof MailboxError || error instanceof GatewayError
          ? error.code : Exit.isFailure(exit) ? "mailbox_sync_failed" : null;
        return db`UPDATE mailbox_connections SET lease_id=NULL, lease_until=NULL,
          last_sync_error=CASE WHEN ${interrupted} THEN last_sync_error ELSE ${code === "review_grant_required" ? null : code} END
          WHERE ${scoped} AND lease_id=${lease}`.pipe(Effect.ignore);
      },
    );
  });

export function mailboxSyncJobs() {
  const pending = new Set<Promise<unknown>>();
  async function start(
    target: MailboxTarget,
    run: <A, E>(effect: Effect.Effect<A, E, Content | SqlClient.SqlClient | MailSource>) => Promise<A>,
  ) {
    for (let attempt = 0; ; attempt++) {
      const started = Promise.withResolvers<void>();
      const job = run(syncMailbox(target, false, started.resolve));
      pending.add(job);
      const forget = () => { pending.delete(job); };
      void job.then(forget, forget);
      try {
        return await Promise.race([
          started.promise.then(() => ({ status: "syncing" })),
          job.then(({ pages }) => ({ status: pages ? "completed" : "paused" })),
        ]);
      } catch (error) {
        if (!(error instanceof GatewayError) || error.code !== "not_connected_or_sync_busy") throw error;
        const matches = (await run(mailboxStatus)).filter(row => typeof target === "string"
          ? row.provider === target : row.provider === target.provider && row.account_id === target.accountId);
        if (matches.length !== 1) throw error;
        const [mailbox] = matches;
        if (!mailbox) throw error;
        if (mailbox.sync_state === "syncing" || mailbox.sync_state === "paused") return { status: mailbox.sync_state };
        // The prior claimant finished between our claim and status check.
        if (attempt > 0) return { status: "retry" };
      }
    }
  }
  async function drain() {
    if (!pending.size) return;
    const timeout = Promise.withResolvers<void>();
    const timer = setTimeout(timeout.resolve, 5_000);
    try { await Promise.race([Promise.allSettled(pending), timeout.promise]); }
    finally { clearTimeout(timer); }
  }
  return { start, drain };
}

export const mailboxStatus = Effect.gen(function* () {
  const db = yield* SqlClient.SqlClient,
    op = yield* owner;
  const rows = yield* db<{
    provider: Provider;
    account_id: string;
    name_box: string | null;
    folder_selection_box: string | null;
    sync_state: "syncing" | "pending" | "idle" | "awaiting_key" | "awaiting_access";
    lease_expires_at: string | null;
    last_sync_error: string | null;
    share_scope_version: string;
    synced_at: string | null;
    history_since: string | null;
    retention_days: number | null;
    storage: "private" | "indexed";
    messages: number;
    embedded: number;
    classified: number;
    unavailable: number;
  }>`
    SELECT c.provider,c.account_id,c.name_box,c.share_scope_version::text,c.folder_selection_box,c.last_sync_error,a.retention_days,to_char(retained_history_start(a.history_since,a.retention_days),'YYYY-MM-DD') AS history_since,a.synced_at::text,
      CASE WHEN c.lease_until > now() THEN c.lease_until::text END AS lease_expires_at,
      CASE WHEN (c.tenant_id,c.account_id) IN (${workAwaitingReview(db)}) THEN 'awaiting_access'
           WHEN a.review_principal IS NOT NULL AND NOT EXISTS (SELECT FROM review_keys k WHERE k.tenant_id=c.tenant_id
             AND k.principal_id=a.review_principal) THEN 'awaiting_key'
           WHEN c.lease_until > now() THEN 'syncing'
           WHEN a.synced_at IS NULL OR c.round_started_at IS NOT NULL THEN 'pending'
           ELSE 'idle' END AS sync_state,
      CASE WHEN a.review_principal IS NULL THEN 'indexed' ELSE 'private' END AS storage,
      (count(m.id) + (SELECT count(*) FROM private_review_items r WHERE r.tenant_id=c.tenant_id AND r.account_id=c.account_id))::int AS messages,count(m.embedding)::int AS embedded,count(m.category_labels)::int AS classified,
      (SELECT count(*)::int FROM mailbox_gaps g WHERE g.tenant_id=c.tenant_id AND g.account_id=c.account_id) AS unavailable
    FROM mailbox_connections c JOIN accounts a ON (a.tenant_id,a.id)=(c.tenant_id,c.account_id)
    LEFT JOIN messages m ON (m.tenant_id,m.account_id)=(c.tenant_id,c.account_id)
    WHERE c.tenant_id=${op.tenant} GROUP BY c.tenant_id,c.provider,c.account_id,a.history_since,a.retention_days,a.synced_at,a.review_principal ORDER BY c.provider,c.account_id`;
  return rows.map(({ folder_selection_box, name_box, sync_state, ...account }) => ({
    ...account,
    name: name_box ? decrypt(op.key, [op.tenant, account.account_id, "name"].join("/"), name_box).body : defaultNames[account.provider],
    sync_state:
      unpackSelection(
        op.key,
        op.tenant,
        account.account_id,
        folder_selection_box,
      )?.length === 0
        ? ("paused" as const)
        : sync_state,
  }));
});

// Explicit owner action. Re-import from the provider so private storage never
// relies on a preceding unredacted projection or an old provider checkpoint.
export const convertToPrivateReview = (target: MailboxTarget) =>
  Effect.gen(function* () {
    const { provider, accountId } = yield* resolveMailbox(target);
    const db = yield* SqlClient.SqlClient,
      op = yield* owner;
    return yield* db.withTransaction(
      Effect.gen(function* () {
        const [mailbox] = yield* db<{
          account_id: string;
          review_principal: string | null;
        }>`SELECT c.account_id,a.review_principal
      FROM mailbox_connections c JOIN accounts a ON (a.tenant_id,a.id)=(c.tenant_id,c.account_id)
      WHERE c.tenant_id=${op.tenant} AND c.provider=${provider} AND c.account_id=${accountId} FOR UPDATE OF c,a`;
        if (!mailbox) return yield* failure(404, "not_connected");
        if (mailbox.review_principal) return false;
        const recipient = reviewPrincipal(op.tenant, yield* ensureOwner);
        const scope = db`tenant_id=${op.tenant} AND account_id=${mailbox.account_id}`;
        yield* db`SELECT expire_mail(${op.tenant},${mailbox.account_id})`;
        yield* db`DELETE FROM mailbox_gaps WHERE ${scope}`;
        yield* db`DELETE FROM members WHERE ${scope}`;
        yield* db`DELETE FROM messages WHERE ${scope}`;
        // A storage-class change is a scope change: shared counts are invalidated
        // in the same transaction.
        yield* db`UPDATE mailbox_connections SET cursor_box=NULL,round_started_at=NULL,
      lease_id=NULL,lease_until=NULL,folder_reconciling=false,
      share_scope_version=share_scope_version+1 WHERE ${scope}`;
        yield* db`UPDATE accounts SET review_principal=${recipient},synced_at=NULL,index_epoch=index_epoch+1
      WHERE tenant_id=${op.tenant} AND id=${mailbox.account_id}`;
        return true;
      }),
    );
  });

// Caller holds the connection row lock. Message deletes also remove derived embedding jobs.
const purgeAccount = (tenant: string, account: string) =>
  Effect.gen(function* () {
    const db = yield* SqlClient.SqlClient;
    const scope = db`tenant_id=${tenant} AND account_id=${account}`;
    yield* db`SELECT expire_mail(${tenant},${account})`;
    yield* db`DELETE FROM mailbox_gaps WHERE ${scope}`;
    yield* db`DELETE FROM mailbox_connections WHERE ${scope}`;
    yield* db`DELETE FROM access_grants WHERE ${scope}`;
    yield* db`DELETE FROM members WHERE ${scope}`;
    yield* db`DELETE FROM messages WHERE ${scope}`;
    yield* db`DELETE FROM collections WHERE ${scope}`;
    const [removed] = yield* db<{
      review_principal: string | null;
    }>`DELETE FROM accounts
      WHERE tenant_id=${tenant} AND id=${account} RETURNING review_principal`;
    if (removed?.review_principal)
      yield* db`DELETE FROM review_keys WHERE tenant_id=${tenant} AND principal_id=${removed.review_principal}
        AND NOT hybrid_required AND active_hybrid_id IS NULL
        AND NOT EXISTS (SELECT FROM accounts WHERE tenant_id=${tenant} AND review_principal=${removed.review_principal})
        AND NOT EXISTS (
          SELECT FROM report_tasks t JOIN user_workspaces u USING (tenant_id)
          WHERE u.tenant_id=${tenant} AND u.review_principal_id=${removed.review_principal}
        )`;
  });

export const disconnectMailbox = (target: MailboxTarget) =>
  Effect.gen(function* () {
    const { provider, accountId } = yield* resolveMailbox(target);
    const db = yield* SqlClient.SqlClient,
      op = yield* owner;
    yield* db.withTransaction(
      Effect.gen(function* () {
        const [row] = yield* db<{
          account_id: string;
        }>`SELECT account_id FROM mailbox_connections WHERE tenant_id=${op.tenant} AND provider=${provider} AND account_id=${accountId} FOR UPDATE`;
        if (!row) return yield* failure(404, "not_connected");
        yield* purgeAccount(op.tenant, row.account_id);
      }),
    );
  });

export const mailboxPreview = (tenant:string, account:string, message:string, reportFolders?: readonly string[] | null) => Effect.gen(function* () {
  const op = yield* owner, db = yield* SqlClient.SqlClient, source = yield* MailSource;
  if (tenant !== op.tenant || !source.preview) return yield* failure(404,"preview_unavailable");
  const [w] = yield* db<{owner_id:string}>`SELECT owner_id FROM workspaces WHERE tenant_id=${tenant}`;
  if (!w) return yield* failure(404,"preview_unavailable");
  if (reportFolders !== undefined && op.principalId !== w.owner_id) return yield* failure(404,"preview_unavailable");
  const principal = reportFolders !== undefined ? w.owner_id : reviewPrincipal(tenant,w.owner_id);
  const access = db<{
    provider: Provider; received: string; folder_keys: string[]; folder_selection_box: string | null;
    since: string | null; version: string; credential: string; revision: string; indexed: boolean; missing: boolean;
  }>`
    SELECT c.provider, item.received_at::text AS received,item.folder_keys,c.folder_selection_box,
      p.token_hash AS credential,item.revision::text,item.indexed,item.missing,
      to_char(retained_history_start(a.history_since,a.retention_days),'YYYY-MM-DD') AS since,c.folder_version::text AS version FROM mailbox_connections c
    JOIN accounts a ON (a.tenant_id,a.id)=(c.tenant_id,c.account_id)
    JOIN access_grants g ON (g.tenant_id,g.account_id,g.collection_id)=(c.tenant_id,c.account_id,c.collection_id)
    JOIN principals p ON (p.tenant_id,p.id)=(g.tenant_id,g.principal_id)
    JOIN LATERAL (
      SELECT i.received_at,i.folder_keys,i.revision,false AS indexed,false AS missing
      FROM private_review_items i WHERE i.tenant_id=c.tenant_id
        AND i.account_id=c.account_id AND i.collection_id=c.collection_id AND i.principal_id=${principal} AND i.id=${message}
      UNION ALL
      SELECT m.received_at,mf.folder_keys,m.revision,true,m.original_box IS NULL AND m.projection_redacted AND m.projection_revision=m.revision
      FROM members b JOIN messages m ON (m.tenant_id,m.account_id,m.id)=(b.tenant_id,b.account_id,b.message_id)
      LEFT JOIN mailbox_message_folders mf ON (mf.tenant_id,mf.account_id,mf.message_id)=(m.tenant_id,m.account_id,m.id)
      WHERE (b.tenant_id,b.account_id,b.collection_id)=(c.tenant_id,c.account_id,c.collection_id) AND b.message_id=${message}
    ) item ON true WHERE c.tenant_id=${tenant} AND c.account_id=${account} AND g.principal_id=${principal} AND g.read_messages
      AND c.tenant_id NOT IN (${disabledWorkspaces(db)})`;
  const [row] = yield* access;
  if (!row) return yield* failure(404,"preview_unavailable");
  const currentSelection = unpackSelection(op.key,tenant,account,row.folder_selection_box);
  const selection = reportFolders
    ? reportFolders.filter(label => currentSelection === null || currentSelection.includes(label))
    : currentSelection;
  const token = yield* connectedAccess(row.provider,account,undefined,false);
  const preview = yield* source.preview(row.provider,token,row.received,
    id => localId(op.key,account,"message",id) === message, selection,
    folder => selection?.includes(folder) ?? !!row.folder_keys?.includes(localId(op.key,account,"folder",folder)),
    row.since ? Date.parse(row.since+"T00:00:00Z") : null);
  const current = db`SELECT * FROM (${access}) a WHERE a.version=${row.version} AND a.credential=${row.credential}
    AND a.indexed=${row.indexed} AND a.revision=${row.revision} AND a.received=${row.received}`;
  const original = originalURL(row.provider, preview.original);
  // Repair a pre-044 link only from a preview already requested by the owner.
  const box = original && row.missing && reportFolders === undefined
    ? sealOriginal((yield* Content).key, [tenant, account, message, row.revision].join("/"), original) : null;
  const [allowed] = yield* box ? db`WITH permitted AS (${current}), repaired AS (
      UPDATE messages SET original_box=${box} WHERE tenant_id=${tenant} AND account_id=${account}
        AND id=${message} AND revision=${row.revision} AND original_box IS NULL
        AND projection_redacted AND projection_revision=revision AND EXISTS (SELECT FROM permitted WHERE missing)
    ) SELECT 1 FROM permitted` : current;
  if (!allowed) return yield* failure(404,"preview_unavailable");
  return { ...preview, original };
});
