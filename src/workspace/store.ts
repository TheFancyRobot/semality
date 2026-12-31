import { createHash, randomBytes, randomUUID } from "node:crypto";
import { Effect } from "effect";
import { SqlClient } from "effect/sql";
import { failure } from "../errors.ts";
import { decrypt, encrypt } from "../privacy.ts";
import {
  ensureOwner,
  lockMailboxConnections,
  mailboxStatus,
  unpackSelection,
} from "../mailbox-sync.ts";
import { reviewPrincipal, rotateReviewCredential } from "../review-grant.ts";
import { endpoint, type DeliveryRequest } from "./webhooks.ts";
import { applicationGrants } from "./applications.ts";

// The personal scope. `token` is the disclosed owner bearer and exists only for
// the explicit legacy HTTP gate; account mode never depends on it. The owner
// principal is resolved per execution through the MailboxOwner scope.
export type Owner = { tenant: string; token: string; key: Buffer };
// A workflow tenant is either a personal workspace or an organization. Personal
// packaging keeps the existing AAD byte-for-byte; organizations use their own
// namespace, so a scope can never unwrap another scope's signing secret.
export type WorkflowScope = {
  id: string;
  key: Buffer;
  kind: "personal" | "organization";
};
export const scopeOf = (value: Owner | WorkflowScope): WorkflowScope =>
  "kind" in value ? value : { id: value.tenant, key: value.key, kind: "personal" };
export type Fields = Record<string, unknown>;
export function label(value: unknown, max = 80) {
  if (
    typeof value !== "string" ||
    !value.trim() ||
    value.trim().length > max ||
    /[\x00-\x1f\x7f]/.test(value)
  )
    throw failure(400, "invalid_name");
  return value.trim();
}
export function choice<T extends string>(
  value: unknown,
  choices: readonly T[],
): T {
  if (!choices.includes(value as T)) throw failure(400, "invalid_option");
  return value as T;
}
export function identifier(value: unknown) {
  if (
    typeof value !== "string" ||
    !/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(value)
  )
    throw failure(400, "invalid_id");
  return value;
}
function enabled(value: unknown) {
  if (typeof value !== "boolean") throw failure(400, "invalid_option");
  return value;
}
const aad = (o: Owner | WorkflowScope, field: string) => {
  const s = scopeOf(o);
  return s.id + (s.kind === "personal" ? "/workspace/" : "/organization/") + field;
};
export const pack = (o: Owner | WorkflowScope, field: string, value: string) =>
  encrypt(scopeOf(o).key, aad(o, field), { subject: "", body: value });
export const unpack = (o: Owner | WorkflowScope, field: string, box: string) =>
  decrypt(scopeOf(o).key, aad(o, field), box).body;

export const initialize = (o: Owner) =>
  Effect.gen(function* () {
    const db = yield* SqlClient.SqlClient,
      owner = yield* ensureOwner,
      timezone = Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
    yield* db`INSERT INTO workspaces (tenant_id,owner_id,timezone) VALUES (${o.tenant},${owner},${timezone}) ON CONFLICT DO NOTHING`;
    const [mine] =
      yield* db`SELECT owner_id FROM workspaces WHERE tenant_id=${o.tenant} AND owner_id=${owner}`;
    if (!mine) return yield* failure(403, "owner_mismatch");
  });
export const reviewAccess = (o: Owner) =>
  Effect.gen(function* () {
    const db = yield* SqlClient.SqlClient;
    const [w] = yield* db<{
      review_box: string | null;
      owner_id: string;
    }>`SELECT review_box,owner_id FROM workspaces WHERE tenant_id=${o.tenant}`;
    if (!w?.review_box) return { providers: [] as string[], accounts: [] as string[], credential: null };
    const credential = unpack(o, "review", w.review_box);
    const grants = yield* db<{
      provider: string;
      account_id: string;
    }>`SELECT DISTINCT c.provider,c.account_id FROM principals p
    JOIN access_grants g ON (p.tenant_id,p.id)=(g.tenant_id,g.principal_id)
    JOIN mailbox_connections c ON (c.tenant_id,c.account_id,c.collection_id)=(g.tenant_id,g.account_id,g.collection_id)
    WHERE p.tenant_id=${o.tenant} AND p.id=${reviewPrincipal(o.tenant, w.owner_id)} AND g.read_messages
    AND p.token_hash=${createHash("sha256").update(credential).digest("hex")} ORDER BY c.provider,c.account_id`;
    return {
      providers: [...new Set(grants.map((g) => g.provider))],
      accounts: grants.map((g) => g.account_id),
      credential: grants.length ? credential : null,
    };
  });
export const grantReview = (
  o: Owner, providers: unknown, accountIds?: unknown, supported: readonly string[] = ["gmail", "hotmail"],
) =>
  Effect.gen(function* () {
    const byAccount = accountIds !== undefined;
    const selection = byAccount ? accountIds : providers;
    if (!Array.isArray(selection) || (byAccount ? providers !== undefined : selection.length > supported.length))
      return yield* failure(400, "invalid_option");
    const chosen = byAccount ? selection.map(identifier) : selection.map(p => choice(p, supported));
    const db = yield* SqlClient.SqlClient;
    return yield* db.withTransaction(
      Effect.gen(function* () {
        const owner = yield* ensureOwner;
        const credential = yield* rotateReviewCredential(
          o.tenant,
          owner,
          chosen.length ? "issue" : "revoke",
          chosen,
          byAccount,
        );
        yield* db`UPDATE workspaces SET review_box=${credential ? pack(o, "review", credential) : null} WHERE tenant_id=${o.tenant}`;
      }),
    );
  });
export const workspaceState = (o: Owner) =>
  Effect.gen(function* () {
    const db = yield* SqlClient.SqlClient;
    const [profile] =
      yield* db`SELECT name,display_name,timezone FROM workspaces WHERE tenant_id=${o.tenant}`;
    const mailboxes = yield* mailboxStatus;
    const tasks =
      yield* db`SELECT id,name,provider,account_id,bind_on_connect,read_filter,days,cadence,enabled,next_at::text FROM workspace_tasks WHERE tenant_id=${o.tenant} ORDER BY created_at,id`;
    const runs =
      yield* db`SELECT id,task_id,task_name,trigger,matches,coverage,created_at::text FROM workspace_runs WHERE tenant_id=${o.tenant} ORDER BY created_at DESC,id DESC LIMIT 50`;
    const hooks = yield* db<{
      id: string;
      name: string;
      enabled: boolean;
      endpoint_box: string;
    }>`SELECT id,name,enabled,endpoint_box FROM workspace_hooks WHERE tenant_id=${o.tenant} ORDER BY created_at,id`;
    const deliveries =
      yield* db`SELECT d.id,h.name AS hook_name,d.hook_id,d.payload->>'type' AS event,d.state,d.attempts,d.http_status,d.next_at::text,d.created_at::text
    FROM workspace_deliveries d JOIN workspace_hooks h ON (h.tenant_id,h.id)=(d.tenant_id,d.hook_id)
    WHERE d.tenant_id=${o.tenant} ORDER BY d.created_at DESC,d.id DESC LIMIT 50`;
    const review = yield* reviewAccess(o);
    return {
      profile,
      mailboxes,
      applications: yield* applicationGrants(o.tenant),
      tasks,
      runs,
      deliveries,
      reviewProviders: review.providers,
      reviewAccounts: review.accounts,
      hooks: hooks.map(({ endpoint_box, ...h }) => ({
        ...h,
        host: new URL(unpack(o, h.id + "/url", endpoint_box)).host,
      })),
    };
  });
export const saveSettings = (
  o: Owner,
  section: "account" | "workspace",
  f: Fields,
) =>
  Effect.gen(function* () {
    const db = yield* SqlClient.SqlClient,
      name = label(f.name);
    if (section === "workspace") {
      yield* db`UPDATE workspaces SET name=${name} WHERE tenant_id=${o.tenant}`;
      return;
    }
    const timezone = label(f.timezone);
    try {
      new Intl.DateTimeFormat("en", { timeZone: timezone });
    } catch {
      return yield* failure(400, "invalid_timezone");
    }
    yield* db`UPDATE workspaces SET display_name=${name}, timezone=${timezone} WHERE tenant_id=${o.tenant}`;
  });

export const saveTask = (
  o: Owner | WorkflowScope,
  f: Fields,
  // Callers that need authority beyond scope ownership run their check here, so
  // it commits or rolls back with the mutation.
  authorize?: Effect.Effect<unknown, unknown, SqlClient.SqlClient>,
) =>
  SqlClient.SqlClient.use(db => db.withTransaction(Effect.gen(function* () {
    const scope = scopeOf(o),
      id = f.id === undefined ? randomUUID() : identifier(f.id);
    if (authorize) yield* authorize;
    const name = label(f.name),
      provider = scope.kind === "personal" && f.id !== undefined && f.provider === undefined
        ? null : choice(f.provider, ["any", "gmail", "hotmail"]),
      read = choice(f.read, ["any", "read", "unread"]);
    const singleMailbox = scope.kind === "personal" && provider !== null && provider !== "any";
    // Older clients repeat the provider on edit. That does not select another account.
    const providerOnlyEdit = singleMailbox && f.id !== undefined && f.accountId === undefined;
    let account: string | null = null;
    if (singleMailbox && !providerOnlyEdit) {
      const selected = f.accountId === undefined ? null : identifier(f.accountId);
      if (!selected) yield* lockMailboxConnections(db, scope.id);
      const matches = yield* db<{ account_id: string }>`SELECT account_id FROM mailbox_connections
        WHERE tenant_id=${scope.id} AND provider=${provider}
          ${selected ? db`AND account_id=${selected}` : db``} LIMIT 2`;
      if (matches.length > 1 || (selected && !matches.length)) return yield* failure(409, "choose_mailbox");
      account = matches[0]?.account_id ?? null;
    } else if (f.accountId !== undefined) return yield* failure(400, "invalid_option");
    const days = f.days,
      cadence = choice(f.cadence, ["manual", "hourly", "daily"]),
      active = enabled(f.enabled);
    if (
      typeof days !== "number" ||
      !Number.isInteger(days) ||
      days < 1 ||
      days > 365
    )
      return yield* failure(400, "invalid_days");
    // New public-account and organization workflows are bounded so a self-host
    // operator can cap outbound load; legacy personal installs keep their limits.
    const cap = yield* cappedScope(scope);
    if (f.id === undefined && cap) {
      const [existing] = yield* db<{ n: string }>`SELECT count(*)::text AS n FROM workspace_tasks WHERE tenant_id=${scope.id}`;
      if (Number(existing?.n ?? 0) >= 50) return yield* failure(409, "task_limit");
    }
    // An organization task has no source yet, so it stays undue until the
    // consent transaction initializes it from the current cadence.
    const due =
      !active || cadence === "manual" || scope.kind === "organization"
        ? null
        : new Date(
            Date.now() + (cadence === "daily" ? 86400 : 3600) * 1000,
          ).toISOString();
    if (f.id === undefined) {
      yield* db`INSERT INTO workspace_tasks (tenant_id,id,name,provider,account_id,bind_on_connect,read_filter,days,cadence,enabled,next_at)
      VALUES (${scope.id},${id},${name},${provider},${account},${singleMailbox && !account},${read},${days},${cadence},${active},${due}::timestamptz)`;
    } else {
      const [updated] = yield* db<{ provider: string }>`UPDATE workspace_tasks SET name=${name},
      ${provider && !providerOnlyEdit ? db`provider=${provider},account_id=${account},bind_on_connect=false,` : db``}
      read_filter=${read},days=${days},
      next_at=CASE WHEN cadence=${cadence} AND enabled=${active} THEN next_at ELSE ${due}::timestamptz END,
      cadence=${cadence},enabled=${active},scope_version=scope_version+1
      WHERE tenant_id=${scope.id} AND id=${id} RETURNING provider`;
      if (!updated) return yield* failure(404, "task_missing");
      if (providerOnlyEdit && updated.provider !== provider) return yield* failure(409, "choose_mailbox");
      // Any task edit invalidates the consented source, and the cascade removes
      // its dependent runs and deliveries. An organization schedule stays paused
      // until the source owner consents to the new version again.
      yield* db`DELETE FROM org_task_sources WHERE org_id=${scope.id} AND task_id=${id}`;
      if (scope.kind === "organization")
        yield* db`UPDATE workspace_tasks SET next_at=NULL WHERE tenant_id=${scope.id} AND id=${id}`;
    }
    return { id };
  })));
export const removeTask = (
  o: Owner | WorkflowScope,
  id: string,
  authorize?: Effect.Effect<unknown, unknown, SqlClient.SqlClient>,
) =>
  Effect.gen(function* () {
    const scope = scopeOf(o), db = yield* SqlClient.SqlClient;
    if (authorize) yield* authorize;
    const rows =
      yield* db`DELETE FROM workspace_tasks WHERE tenant_id=${scope.id} AND id=${id} RETURNING id`;
    if (!rows.length) return yield* failure(404, "task_missing");
  });
type Task = {
  id: string;
  name: string;
  provider: string;
  account_id?: string | null;
  read_filter: string;
  days: number;
  enabled: boolean;
  cadence: string;
};
export type TaskRow = Task & { scope_version: string };
// Work mail stays outside existing all-mailbox tasks and webhook deliveries.
// An organization run counts exactly one consented source account
// under its original owner principal. Read filter, days window, coverage and
// empty-folder semantics are unchanged from the original implementation.
export const countTaskMatches = (
  key: Buffer,
  tenant: string,
  task: Task,
  accountId = task.account_id,
) =>
  Effect.gen(function* () {
    const db = yield* SqlClient.SqlClient;
    const filter =
      task.read_filter === "any" ? null : task.read_filter === "read";
    const end = new Date(Math.floor(Date.now() / 60000) * 60000).toISOString();
    const start = new Date(
      Date.parse(end) - task.days * 86400_000,
    ).toISOString();
    const scopes = yield* db<{
      account_id: string;
      folder_selection_box: string | null;
    }>`SELECT c.account_id,c.folder_selection_box FROM mailbox_connections c
JOIN workspaces w ON w.tenant_id=c.tenant_id WHERE c.tenant_id=${tenant} AND c.provider IN ('gmail','hotmail')
AND (${task.provider}='any' OR c.provider=${task.provider})
AND ${accountId ? db`c.account_id=${accountId}` : db`${task.provider}='any'`}
AND EXISTS (SELECT FROM access_grants g WHERE (g.tenant_id,g.account_id,g.collection_id)=(c.tenant_id,c.account_id,c.collection_id)
AND g.principal_id=w.owner_id AND g.read_messages) FOR SHARE OF c`;
    const accounts = scopes
      .filter(
        (c) =>
          unpackSelection(key, tenant, c.account_id, c.folder_selection_box)
            ?.length !== 0,
      )
      .map((c) => c.account_id);
    const [result] = yield* db<{
      matches: number;
      accounts: number;
      partial: boolean;
    }>`WITH scope AS (
SELECT g.tenant_id,g.account_id,g.collection_id,retained_history_start(a.history_since,a.retention_days) AS history_since,a.synced_at,c.folder_reconciling,c.round_started_at
FROM workspaces w JOIN access_grants g ON (w.tenant_id,w.owner_id)=(g.tenant_id,g.principal_id)
JOIN mailbox_connections c ON (c.tenant_id,c.account_id,c.collection_id)=(g.tenant_id,g.account_id,g.collection_id)
JOIN accounts a ON (a.tenant_id,a.id)=(g.tenant_id,g.account_id)
WHERE w.tenant_id=${tenant} AND g.read_messages AND ${accounts.length ? db`c.account_id IN ${db.in(accounts)}` : db`false`}
), visible AS (
SELECT r.account_id,r.id,r.is_read FROM private_review_items r JOIN scope s USING (tenant_id,account_id,collection_id)
WHERE r.received_at BETWEEN ${start}::timestamptz AND ${end}::timestamptz
UNION SELECT m.account_id,m.id,m.is_read FROM members b JOIN scope s USING (tenant_id,account_id,collection_id)
JOIN messages m ON (m.tenant_id,m.account_id,m.id)=(b.tenant_id,b.account_id,b.message_id)
WHERE m.received_at BETWEEN ${start}::timestamptz AND ${end}::timestamptz
  AND m.projection_redacted AND m.projection_revision=m.revision
) SELECT (SELECT count(*)::int FROM visible WHERE ${filter}::boolean IS NULL OR is_read=${filter}) AS matches,count(*)::int AS accounts,
(${filter}::boolean IS NOT NULL AND EXISTS (SELECT FROM visible WHERE is_read IS NULL)) OR
coalesce(bool_or(s.synced_at IS NULL OR s.synced_at<${end}::timestamptz OR s.folder_reconciling OR s.round_started_at IS NOT NULL OR
s.history_since>${start.slice(0, 10)}::date OR EXISTS (SELECT FROM mailbox_gaps g WHERE (g.tenant_id,g.account_id)=(s.tenant_id,s.account_id))),false) AS partial FROM scope s`;
    return {
      matches: result.matches,
      coverage: !result.accounts
        ? "no_mailbox"
        : result.partial
          ? "partial"
          : "synced",
    };
  });
// Whether a workflow scope belongs to the deployment's new public accounts, which
// share the outbound load caps with organization scopes. Legacy and demo personal
// installs keep their existing uncapped behaviour.
const cappedScope = (scope: WorkflowScope) =>
  Effect.gen(function* () {
    const db = yield* SqlClient.SqlClient;
    const [row] = yield* db<{ capped: boolean }>`
    SELECT capped FROM workflow_scopes WHERE id=${scope.id}`;
    return row?.capped ?? false;
  });
type RunRow = {
  task_id: string;
  org_source_id: string | null;
  source_tenant: string | null;
  source_account: string | null;
  source_user_id?: string;
  source_share_version: string | null;
  task_version: string | null;
  owner_live: boolean;
};
export const runTask = (
  o: Owner | WorkflowScope,
  id?: string,
  authorize?: Effect.Effect<unknown, unknown, SqlClient.SqlClient>,
) =>
  Effect.gen(function* () {
    const scope = scopeOf(o);
    const db = yield* SqlClient.SqlClient;
    return yield* db.withTransaction(
      Effect.gen(function* () {
        if (authorize) yield* authorize;
        const [task] =
          yield* db<Task & { scope_version: string }>`SELECT * FROM workspace_tasks WHERE tenant_id=${scope.id}
      AND ${id ? db`id=${id}` : db`enabled AND next_at<=now()`} ORDER BY next_at,id LIMIT 1
      FOR UPDATE ${id ? db`` : db`SKIP LOCKED`}`;
        if (!task) {
          if (id) return yield* failure(404, "task_missing");
          return null;
        }
        if (!task.enabled) return yield* failure(409, "task_paused");
        if (scope.kind === "personal") {
          const counted = yield* countTaskMatches(
            scope.key,
            scope.id,
            task,
          );
          return yield* record(scope, task, id, counted);
        }
        // An organization task counts only through one explicit consented
        // source: no provider query, no payload, no personal scope leakage.
        const [source] = yield* db<RunRow>`
        SELECT s.task_id,s.id::text AS org_source_id,p.tenant_id::text AS source_tenant,
          s.account_id::text AS source_account,s.source_user_id::text AS source_user_id,
          s.share_scope_version::text AS source_share_version,
          s.task_version::text AS task_version,
          (a.disabled_at IS NULL) AS owner_live
        FROM org_task_sources s
        JOIN workspaces p ON p.tenant_id=s.personal_tenant_id
        JOIN user_accounts a ON a.id=s.source_user_id
        WHERE s.org_id=${scope.id} AND s.task_id=${task.id} FOR UPDATE OF s`;
        // bigint columns arrive as strings or numbers depending on the driver, so
        // versions are compared as text.
        if (
          !source ||
          !source.owner_live ||
          String(source.task_version) !== String(task.scope_version) ||
          String(source.source_share_version) !==
            String(yield* currentShareVersion(source))
        ) {
          if (id) return yield* failure(409, "task_source_required");
          // A scheduled task without a live source stays paused and silent.
          yield* db`UPDATE workspace_tasks SET next_at=NULL WHERE tenant_id=${scope.id} AND id=${task.id}`;
          return null;
        }
        const counted = yield* countTaskMatches(
          scope.key,
          source.source_tenant!,
          task,
          source.source_account!,
        );
        return yield* record(scope, task, id, counted, source.org_source_id);
      }),
    );
  });
const currentShareVersion = (source: RunRow) =>
  Effect.gen(function* () {
    const db = yield* SqlClient.SqlClient;
    const [row] = yield* db<{ v: string }>`SELECT c.share_scope_version::text AS v
    FROM mailbox_connections c
    WHERE c.tenant_id=${source.source_tenant!}::uuid AND c.account_id=${source.source_account!}::uuid`;
    return row?.v ?? "-1";
  });
const record = (
  scope: WorkflowScope,
  task: Task & { scope_version: string },
  manual: string | undefined,
  counted: { matches: number; coverage: string },
  orgSource?: string | null,
) =>
  Effect.gen(function* () {
    const db = yield* SqlClient.SqlClient, run = randomUUID();
    if (!manual)
      yield* db`UPDATE workspace_tasks SET next_at=now()+${task.cadence === "daily" ? "1 day" : "1 hour"}::interval WHERE tenant_id=${scope.id} AND id=${task.id}`;
    yield* db`INSERT INTO workspace_runs (tenant_id,id,task_id,task_name,trigger,matches,coverage,org_source_id)
    VALUES (${scope.id},${run},${task.id},${task.name},${manual ? "manual" : "scheduled"},${counted.matches},${counted.coverage},${orgSource ?? null})`;
    const hooks = yield* db<{ id: string }>`SELECT id FROM workspace_hooks WHERE tenant_id=${scope.id} AND enabled FOR SHARE`;
    for (const hook of hooks)
      // An organization event carries only identifiers: no count, coverage,
      // source id, label or content ever leaves the dashboard.
      yield* enqueue(scope, hook.id, "task.completed", {
        taskId: task.id,
        runId: run,
        ...(scope.kind === "personal"
          ? { matches: counted.matches, coverage: counted.coverage }
          : {}),
      }, orgSource ?? null);
    return { id: run, matches: counted.matches, coverage: counted.coverage };
  });
const enqueue = (
  o: Owner | WorkflowScope,
  hook: string,
  type: string,
  data: Fields,
  orgSource: string | null = null,
) =>
  Effect.gen(function* () {
    const scope = scopeOf(o), db = yield* SqlClient.SqlClient,
      id = randomUUID();
    const payload = { id, type, createdAt: new Date().toISOString(), data };
    yield* db`INSERT INTO workspace_deliveries (tenant_id,id,hook_id,payload,org_source_id)
    VALUES (${scope.id},${id},${hook},${JSON.stringify(payload)}::jsonb,${orgSource})`;
    return { id };
  });
export const saveHook = (
  o: Owner | WorkflowScope,
  f: Fields,
  authorize?: Effect.Effect<unknown, unknown, SqlClient.SqlClient>,
) =>
  Effect.gen(function* () {
    const scope = scopeOf(o), db = yield* SqlClient.SqlClient,
      id = f.id === undefined ? randomUUID() : identifier(f.id),
      name = label(f.name),
      active = enabled(f.enabled);
    if (authorize) yield* authorize;
    const url = f.url || f.id === undefined ? endpoint(f.url).href : null;
    if (f.id === undefined) {
      const cap = yield* cappedScope(scope);
      if (cap) {
        const [enabled] = yield* db<{ n: string }>`SELECT count(*)::text AS n FROM workspace_hooks
        WHERE tenant_id=${scope.id} AND enabled`;
        if (Number(enabled?.n ?? 0) >= 10) return yield* failure(409, "webhook_limit");
      }
      const secret = "whsec_" + randomBytes(32).toString("base64url");
      yield* db`INSERT INTO workspace_hooks (tenant_id,id,name,enabled,endpoint_box,secret_box)
      VALUES (${scope.id},${id},${name},${active},${pack(scope, id + "/url", url!)},${pack(scope, id + "/secret", secret)})`;
      return { id, secret };
    }
    const rows =
      yield* db`UPDATE workspace_hooks SET name=${name},enabled=${active},endpoint_box=coalesce(${url ? pack(scope, id + "/url", url) : null},endpoint_box)
    WHERE tenant_id=${scope.id} AND id=${id} RETURNING id`;
    if (!rows.length) return yield* failure(404, "webhook_missing");
    return { id };
  });
export const hookAction = (
  o: Owner | WorkflowScope,
  id: string,
  action: "test" | "delete" | "rotate",
  authorize?: Effect.Effect<unknown, unknown, SqlClient.SqlClient>,
) =>
  Effect.gen(function* () {
    const scope = scopeOf(o), db = yield* SqlClient.SqlClient;
    return yield* db.withTransaction(
      Effect.gen(function* () {
        if (authorize) yield* authorize;
        const [hook] = yield* db<{
          enabled: boolean;
        }>`SELECT enabled FROM workspace_hooks WHERE tenant_id=${scope.id} AND id=${id} FOR UPDATE`;
        if (!hook) return yield* failure(404, "webhook_missing");
        if (action === "test") {
          if (!hook.enabled) return yield* failure(409, "webhook_paused");
          // An organization webhook test carries an empty object.
          return yield* enqueue(scope, id, "webhook.test", {});
        }
        if (action === "delete") {
          yield* db`DELETE FROM workspace_hooks WHERE tenant_id=${scope.id} AND id=${id}`;
          return;
        }
        const secret = "whsec_" + randomBytes(32).toString("base64url");
        yield* db`UPDATE workspace_hooks SET secret_box=${pack(scope, id + "/secret", secret)} WHERE tenant_id=${scope.id} AND id=${id}`;
        return { secret };
      }),
    );
  });
export const retryDelivery = (
  o: Owner | WorkflowScope,
  id: string,
  authorize?: Effect.Effect<unknown, unknown, SqlClient.SqlClient>,
) =>
  Effect.gen(function* () {
    const scope = scopeOf(o), db = yield* SqlClient.SqlClient;
    if (authorize) yield* authorize;
    const rows =
      yield* db`UPDATE workspace_deliveries d SET next_at=now(),attempts=0,state='queued',http_status=NULL,lease=NULL
    FROM workspace_hooks h WHERE (h.tenant_id,h.id)=(d.tenant_id,d.hook_id) AND h.enabled AND d.tenant_id=${scope.id} AND d.id=${id}
    AND d.state='failed' RETURNING d.id`;
    if (!rows.length) return yield* failure(409, "delivery_unavailable");
  });
export const claimDelivery = (o: Owner | WorkflowScope) =>
  Effect.gen(function* () {
    const scope = scopeOf(o), db = yield* SqlClient.SqlClient;
    return yield* db.withTransaction(
      Effect.gen(function* () {
        const [row] = yield* db<{
          id: string;
          hook_id: string;
          payload: DeliveryRequest["payload"];
          attempts: number;
          endpoint_box: string;
          secret_box: string;
          org_source_id: string | null;
        }>`
      SELECT d.id,d.hook_id,d.payload,d.attempts,h.endpoint_box,h.secret_box,d.org_source_id
      FROM workspace_deliveries d JOIN workspace_hooks h ON (h.tenant_id,h.id)=(d.tenant_id,d.hook_id)
      WHERE d.tenant_id=${scope.id} AND d.next_at<=now() AND d.state IN ('queued','sending') AND h.enabled
      ORDER BY d.next_at,d.id LIMIT 1 FOR UPDATE OF d SKIP LOCKED`;
        if (!row) return null;
        // An organization event with a source is only claimed while that consent
        // is still current; invalid events are dropped rather than retried.
        if (row.org_source_id && !(yield* sourceStillCurrent(scope, row.org_source_id))) {
          yield* db`DELETE FROM workspace_deliveries WHERE tenant_id=${scope.id} AND id=${row.id}`;
          return null;
        }
        const lease = randomUUID();
        yield* db`UPDATE workspace_deliveries SET lease=${lease},state='sending',attempts=attempts+1,next_at=now()+interval '1 minute'
      WHERE tenant_id=${scope.id} AND id=${row.id}`;
        return {
          id: row.id,
          lease,
          attempt: row.attempts + 1,
          orgSource: row.org_source_id,
          request: {
            payload: row.payload,
            url: unpack(scope, row.hook_id + "/url", row.endpoint_box),
            secret: unpack(scope, row.hook_id + "/secret", row.secret_box),
          },
        };
      }),
    );
  });
// The consented source behind an organization event: live account, live
// membership, current share and task versions, and a still-effective read grant.
export const sourceStillCurrent = (scope: WorkflowScope, sourceId: string) =>
  Effect.gen(function* () {
    const db = yield* SqlClient.SqlClient;
    const [row] = yield* db<{ ok: boolean }>`
    SELECT (a.disabled_at IS NULL) AS ok FROM org_task_sources s
    JOIN user_accounts a ON a.id=s.source_user_id
    JOIN organization_members m ON (m.org_id,m.user_id)=(s.org_id,s.source_user_id)
    JOIN workspaces w ON w.tenant_id=s.personal_tenant_id
    JOIN mailbox_connections c ON (c.tenant_id,c.account_id,c.collection_id)=(s.personal_tenant_id,s.account_id,s.collection_id)
    JOIN workspace_tasks t ON (t.tenant_id,t.id)=(s.org_id,s.task_id)
    WHERE s.org_id=${scope.id} AND s.id=${sourceId} AND w.owner_id IS NOT NULL
    AND c.share_scope_version=s.share_scope_version AND t.scope_version=s.task_version
    AND EXISTS (SELECT FROM access_grants g WHERE (g.tenant_id,g.account_id,g.collection_id)=(c.tenant_id,c.account_id,c.collection_id)
      AND g.principal_id=w.owner_id AND g.read_messages)`;
    return row?.ok === true;
  });
export const finishDelivery = (
  o: Owner | WorkflowScope,
  id: string,
  lease: string,
  attempt: number,
  status: number | null,
) =>
  Effect.gen(function* () {
    const scope = scopeOf(o), db = yield* SqlClient.SqlClient,
      ok = status !== null && status >= 200 && status < 300;
    const state = ok ? "delivered" : attempt >= 3 ? "failed" : "queued";
    yield* db`UPDATE workspace_deliveries SET state=${state},lease=NULL,http_status=${status},next_at=now()+${attempt === 1 ? "1 minute" : "5 minutes"}::interval
    WHERE tenant_id=${scope.id} AND id=${id} AND lease=${lease}`;
  });

// The stored workspace owner, which is the only actor for personal operations.
export const ownerPrincipal = (db: SqlClient.SqlClient, tenant: string) =>
  Effect.gen(function* () {
    const [row] = yield* db<{ owner_id: string }>`SELECT owner_id FROM workspaces WHERE tenant_id=${tenant}`;
    if (!row) return yield* failure(404, "workspace_unavailable");
    return row.owner_id;
  });

// An event whose consent vanished after the claim is dropped, never retried.
export const dropDelivery = (o: Owner | WorkflowScope, id: string, lease: string) =>
  Effect.gen(function* () {
    const scope = scopeOf(o), db = yield* SqlClient.SqlClient;
    yield* db`DELETE FROM workspace_deliveries WHERE tenant_id=${scope.id} AND id=${id} AND lease=${lease}`;
  });
