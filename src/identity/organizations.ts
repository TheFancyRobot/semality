import { randomBytes } from "node:crypto";
import { randomUUID } from "node:crypto";
import { Effect } from "effect";
import { SqlClient } from "effect/sql";
import { failure } from "../errors.ts";
import {
  hookAction,
  identifier,
  label,
  removeTask,
  retryDelivery,
  runTask,
  saveHook,
  saveTask,
  unpack,
  type Fields,
  type WorkflowScope,
} from "../workspace/store.ts";
import { unpackSelection } from "../mailbox-sync.ts";
import { saveBillingContact } from "./billing.ts";
import { tokenDigest } from "./store.ts";
import type { InviteRow } from "./store.ts";
import type { Principal } from "./routes.ts";

export type OrgRole = "owner" | "admin" | "member";
export type OrgRow = { id: string; name: string; role: OrgRole };
type MemberRow = { user_id: string; username: string; role: OrgRole };
const rank: Record<OrgRole, number> = { owner: 3, admin: 2, member: 1 };
// An organization workflow scope is never a mail workspace: it has no principal,
// and its encrypted packaging uses a distinct AAD namespace.
export const organizationScope = (
  org: { id: string },
  key: Buffer,
): WorkflowScope => ({ id: org.id, key, kind: "organization" });
const auditOrg = (
  action: string,
  actor: string | null,
  org: string | null,
  target: string | null = null,
) =>
  Effect.gen(function* () {
    const db = yield* SqlClient.SqlClient;
    yield* db`INSERT INTO identity_events (actor_user_id,action,org_id,target_user_id)
    VALUES (${actor},${action},${org},${target})`;
  });
// Live membership decides every organization capability; nothing is cached, so a
// role change or removal applies to the next request.
export const membership = (orgId: string, userId: string) =>
  Effect.gen(function* () {
    const db = yield* SqlClient.SqlClient;
    const [row] = yield* db<OrgRow>`
    SELECT o.id,o.name,m.role FROM organizations o
    JOIN organization_members m ON (m.org_id,m.user_id)=(o.id,${userId})
    WHERE o.id=${orgId}`;
    return row ?? null;
  });
// Scheduling enumerates every organization scope when the mode is enabled.
export const organizationScopes = () =>
  Effect.gen(function* () {
    const db = yield* SqlClient.SqlClient;
    return yield* db<{ id: string; name: string }>`SELECT id,name FROM organizations ORDER BY id`;
  });
export const myOrganizations = (userId: string) =>
  Effect.gen(function* () {
    const db = yield* SqlClient.SqlClient;
    return yield* db<OrgRow>`SELECT o.id,o.name,m.role FROM organizations o
    JOIN organization_members m ON (m.org_id,m.user_id)=(o.id,${userId})
    ORDER BY o.created_at,o.id`;
  });
const activeOwners = (orgId: string) =>
  Effect.gen(function* () {
    const db = yield* SqlClient.SqlClient;
    const [row] = yield* db<{ n: string }>`SELECT count(*)::text AS n FROM organization_members m
    WHERE m.org_id=${orgId} AND m.role='owner' AND m.user_id IN
    (SELECT id FROM user_accounts WHERE disabled_at IS NULL)`;
    return Number(row?.n ?? 0);
  });
// Disabling the sole active owner of an organization is refused as well.
export const blocksDisable = (userId: string) =>
  Effect.gen(function* () {
    const db = yield* SqlClient.SqlClient;
    const rows = yield* db<{ org_id: string }>`
    SELECT m.org_id FROM organization_members m WHERE m.user_id=${userId} AND m.role='owner'`;
    for (const row of rows)
      if ((yield* activeOwners(row.org_id)) <= 1) return true;
    return false;
  });
export const createOrganization = (
  name: string,
  ownerUserId: string,
  actor: string,
) =>
  Effect.gen(function* () {
    const db = yield* SqlClient.SqlClient;
    return yield* db.withTransaction(
      Effect.gen(function* () {
        yield* db`SELECT identity_admin_lock()`;
        const [target] = yield* db<{ id: string }>`SELECT id FROM user_accounts
        WHERE id=${ownerUserId} AND disabled_at IS NULL`;
        if (!target) return yield* failure(404, "user_missing");
        const id = randomUUID();
        yield* db`SELECT organization_lock(${id})`;
        yield* db`INSERT INTO organizations (id,name) VALUES (${id},${name})`;
        // The creator does not join automatically; only the nominated owner does.
        yield* db`INSERT INTO organization_members (org_id,user_id,role)
        VALUES (${id},${target.id},'owner')`;
        yield* auditOrg("org.create", actor, id, target.id);
        return { id, name };
      }),
    );
  });
export const orgMembers = (orgId: string) =>
  Effect.gen(function* () {
    const db = yield* SqlClient.SqlClient;
    // Only this organization's identities, never unrelated deployment accounts.
    return yield* db<MemberRow>`SELECT m.user_id,a.username,m.role FROM organization_members m
    JOIN user_accounts a ON a.id=m.user_id WHERE m.org_id=${orgId}
    ORDER BY CASE m.role WHEN 'owner' THEN 0 WHEN 'admin' THEN 1 ELSE 2 END,a.username`;
  });
export const orgInvites = (orgId: string) =>
  Effect.gen(function* () {
    const db = yield* SqlClient.SqlClient;
    return yield* db<InviteRow>`SELECT i.id,'org' AS purpose,a.username AS bound_username,
    i.expires_at::text,
    CASE WHEN i.revoked_at IS NOT NULL THEN 'revoked' WHEN i.consumed_at IS NOT NULL THEN 'consumed'
      WHEN i.expires_at<=now() THEN 'expired' ELSE 'pending' END AS status
    FROM organization_invites i JOIN user_accounts a ON a.id=i.user_id
    WHERE i.org_id=${orgId} ORDER BY i.created_at DESC,i.id DESC LIMIT 100`;
  });
const linkToken = () => randomBytes(32).toString("base64url");
export const mintOrgInvite = (orgId: string, username: string, actor: string) =>
  Effect.gen(function* () {
    const db = yield* SqlClient.SqlClient;
    return yield* db.withTransaction(
      Effect.gen(function* () {
        yield* db`SELECT organization_lock(${orgId})`;
        const [target] = yield* db<{ id: string }>`SELECT id FROM user_accounts
        WHERE username=${username} AND disabled_at IS NULL`;
        if (!target) return yield* failure(404, "user_missing");
        const [member] = yield* db<{ user_id: string }>`SELECT user_id FROM organization_members
        WHERE org_id=${orgId} AND user_id=${target.id}`;
        // Inviting an existing member is a conflict.
        if (member) return yield* failure(409, "already_member");
        // Replacing a pending link revokes it under the same lock.
        yield* db`UPDATE organization_invites SET revoked_at=now()
        WHERE org_id=${orgId} AND user_id=${target.id}
        AND consumed_at IS NULL AND revoked_at IS NULL`;
        const id = randomUUID();
        const token = linkToken();
        yield* db`INSERT INTO organization_invites (id,org_id,user_id,digest,created_by,expires_at)
        VALUES (${id},${orgId},${target.id},${tokenDigest("invite", token)},${actor},now() + interval '24 hours')`;
        yield* auditOrg("org.invite.mint", actor, orgId, target.id);
        return { id, username, token };
      }),
    );
  });
// Accepting never downgrades an existing role, and an unclaimed link is valid
// only while its inviter still holds owner or admin in that organization.
export const acceptOrgInvite = (token: string, caller: Principal) =>
  Effect.gen(function* () {
    const db = yield* SqlClient.SqlClient;
    return yield* db.withTransaction(
      Effect.gen(function* () {
        const [invite] = yield* db<{ id: string; org_id: string; created_by: string | null }>`
        SELECT id,org_id,created_by::text AS created_by FROM organization_invites
        WHERE digest=${tokenDigest("invite", token)} AND user_id=${caller.id}
        AND consumed_at IS NULL AND revoked_at IS NULL AND expires_at>now()`;
        if (!invite) return yield* failure(400, "invite_unavailable");
        yield* db`SELECT organization_lock(${invite.org_id})`;
        const [inviter] = yield* db<{ role: OrgRole }>`SELECT role FROM organization_members
        WHERE org_id=${invite.org_id} AND user_id=${invite.created_by}
        AND role IN ('owner','admin')`;
        const [live] = yield* db<{ id: string }>`SELECT id FROM user_accounts
        WHERE id=${caller.id} AND disabled_at IS NULL`;
        if (!inviter || !live)
          return yield* failure(400, "invite_unavailable");
        yield* db`UPDATE organization_invites SET consumed_at=now() WHERE id=${invite.id}`;
        yield* db`INSERT INTO organization_members (org_id,user_id,role)
        VALUES (${invite.org_id},${caller.id},'member')
        ON CONFLICT (org_id,user_id) DO NOTHING`;
        yield* auditOrg("org.invite.accept", caller.id, invite.org_id, caller.id);
        return { orgId: invite.org_id };
      }),
    );
  });
export type OrgState = {
  id: string;
  name: string;
  role: OrgRole;
  tasks: readonly Record<string, unknown>[];
  runs: readonly Record<string, unknown>[];
  ownSources: readonly {
    org_id: string;
    task_id: string;
    task_name: string;
    provider: string;
  }[];
  billingEmail?: string | null;
  members?: readonly MemberRow[];
  invites?: readonly InviteRow[];
  hooks?: readonly { id: string; name: string; enabled: boolean; host: string }[];
  deliveries?: readonly Record<string, unknown>[];
};
export const organizationState = (
  org: OrgRow,
  caller: Principal,
  key: Buffer,
) =>
  Effect.gen(function* () {
    const db = yield* SqlClient.SqlClient,
      scope = organizationScope(org, key),
      manager = rank[org.role] >= rank.admin;
    const tasks =
      yield* db<Record<string, unknown>>`SELECT id,name,provider,read_filter,days,cadence,enabled,next_at::text,scope_version::text
      FROM workspace_tasks WHERE tenant_id=${scope.id} ORDER BY created_at,id`;
    const runs =
      yield* db<Record<string, unknown>>`SELECT id,task_id,task_name,trigger,matches,coverage,created_at::text FROM workspace_runs
      WHERE tenant_id=${scope.id} ORDER BY created_at DESC,id DESC LIMIT 50`;
    const ownSources = yield* db<{
      org_id: string;
      task_id: string;
      task_name: string;
      provider: string;
    }>`SELECT s.org_id,t.name AS task_name,t.provider,s.task_id FROM org_task_sources s
    JOIN workspace_tasks t ON (t.tenant_id,t.id)=(s.org_id,s.task_id)
    WHERE s.org_id=${scope.id} AND s.source_user_id=${caller.id}`;
    const base = {
      id: org.id,
      name: org.name,
      role: org.role,
      tasks,
      runs,
      ownSources,
    };
    if (!manager) return base;
    const [billing] = yield* db<{ email: string | null }>`
      SELECT b.email FROM organization_members m LEFT JOIN billing_contacts b ON b.scope_id=m.org_id
      WHERE m.org_id=${org.id} AND m.user_id=${caller.id} AND m.role IN ('owner','admin')`;
    if (!billing) return yield* failure(403, "forbidden");
    const hooks = yield* db<{
      id: string;
      name: string;
      enabled: boolean;
      endpoint_box: string;
    }>`SELECT id,name,enabled,endpoint_box FROM workspace_hooks WHERE tenant_id=${scope.id} ORDER BY created_at,id`;
    const deliveries = yield* db<Record<string, unknown>>`
    SELECT d.id,h.name AS hook_name,d.hook_id,d.payload->>'type' AS event,d.state,d.attempts,d.http_status,d.next_at::text,d.created_at::text
    FROM workspace_deliveries d JOIN workspace_hooks h ON (h.tenant_id,h.id)=(d.tenant_id,d.hook_id)
    WHERE d.tenant_id=${scope.id} ORDER BY d.created_at DESC,d.id DESC LIMIT 50`;
    return {
      ...base,
      billingEmail: billing.email,
      members: yield* orgMembers(org.id),
      invites: yield* orgInvites(org.id),
      hooks: hooks.map(({ endpoint_box, ...h }) => ({
        ...h,
        host: new URL(unpack(scope, h.id + "/url", endpoint_box)).host,
      })),
      deliveries,
    };
  });
// The consented source behind an organization event: live account and
// membership, current share and task versions, and a still-effective read grant.
export const sourceStillCurrent = (scope: WorkflowScope, sourceId: string) =>
  Effect.gen(function* () {
    const db = yield* SqlClient.SqlClient;
    const [row] = yield* db<{ ok: boolean }>`
    SELECT (a.disabled_at IS NULL AND (SELECT count(*) FROM organization_members m
      WHERE (m.org_id,m.user_id)=(s.org_id,s.source_user_id))>0) AS ok
    FROM org_task_sources s
    JOIN user_accounts a ON a.id=s.source_user_id
    JOIN workspaces w ON w.tenant_id=s.personal_tenant_id
    JOIN mailbox_connections c ON (c.tenant_id,c.account_id,c.collection_id)=(s.personal_tenant_id,s.account_id,s.collection_id)
    JOIN workspace_tasks t ON (t.tenant_id,t.id)=(s.org_id,s.task_id)
    WHERE s.org_id=${scope.id} AND s.id=${sourceId}
    AND c.share_scope_version=s.share_scope_version AND t.scope_version=s.task_version
    AND EXISTS (SELECT FROM access_grants g WHERE (g.tenant_id,g.account_id,g.collection_id)=(c.tenant_id,c.account_id,c.collection_id)
      AND g.principal_id=w.owner_id AND g.read_messages)`;
    return row?.ok === true;
  });
// The role gate re-reads live membership inside the effecting transaction, so a
// concurrent removal or demotion cannot leave a committed action behind.
const transactionalRole = (
  orgId: string,
  userId: string,
  minimum: OrgRole,
) =>
  Effect.gen(function* () {
    const db = yield* SqlClient.SqlClient;
    yield* db`SELECT organization_lock(${orgId})`;
    const [live] = yield* db<{ role: OrgRole }>`SELECT role FROM organization_members
    WHERE org_id=${orgId} AND user_id=${userId}`;
    if (!live) return yield* failure(404, "organization_unavailable");
    if (rank[live.role] < rank[minimum])
      return yield* failure(403, "forbidden");
    return live.role;
  });
const choiceRole = (value: unknown): OrgRole => {
  if (value !== "owner" && value !== "admin" && value !== "member")
    throw failure(400, "invalid_role");
  return value;
};
// Only the source owner consents, only for their own live account matching the
// task provider, and only for the exact current task version. The source scope is
// always read from the database, never from the request.
const authorizeSource = (
  orgId: string,
  caller: Principal,
  f: Fields,
  key: Buffer,
) =>
  Effect.gen(function* () {
    const db = yield* SqlClient.SqlClient,
      taskId = identifier(f.taskId),
      accountId = identifier(f.accountId);
    if (typeof f.version !== "string" || !/^\d{1,19}$/.test(f.version))
      return yield* failure(400, "invalid_version");
    const [mapping] = yield* db<{ tenant: string; owner: string }>`
    SELECT u.tenant_id::text AS tenant,w.owner_id::text AS owner
    FROM user_workspaces u JOIN workspaces w ON w.tenant_id=u.tenant_id
    WHERE u.user_id=${caller.id}`;
    if (!mapping) return yield* failure(404, "workspace_unavailable");
    return yield* db.withTransaction(
      Effect.gen(function* () {
        yield* db`SELECT organization_lock(${orgId})`;
        const [task] = yield* db<{ provider: string; scope_version: string }>`
        SELECT provider,scope_version::text FROM workspace_tasks
        WHERE tenant_id=${orgId} AND id=${taskId} FOR UPDATE`;
        if (!task) return yield* failure(404, "task_missing");
        if (task.scope_version !== f.version)
          return yield* failure(409, "task_changed");
        const [connection] = yield* db<{
          collection_id: string;
          share_scope_version: string;
          provider: string;
          folder_selection_box: string | null;
        }>`SELECT c.collection_id,c.share_scope_version::text,c.provider,c.folder_selection_box
        FROM mailbox_connections c
        WHERE c.tenant_id=${mapping.tenant} AND c.account_id=${accountId} AND c.provider IN ('gmail','hotmail') FOR SHARE OF c`;
        if (!connection) return yield* failure(404, "account_unavailable");
        // An emptied folder scope shares nothing.
        if (
          unpackSelection(key, mapping.tenant, accountId, connection.folder_selection_box)
            ?.length === 0
        )
          return yield* failure(409, "mailbox_scope_empty");
        if (task.provider !== "any" && task.provider !== connection.provider)
          return yield* failure(409, "account_provider_mismatch");
        const [grant] = yield* db<{ one: number }>`SELECT 1 AS one FROM access_grants g
        WHERE (g.tenant_id,g.principal_id)=(${mapping.tenant},${mapping.owner})
        AND g.account_id=${accountId} AND g.collection_id=${connection.collection_id}
        AND g.read_messages`;
        if (!grant) return yield* failure(403, "mailbox_read_grant_required");
        const [existing] = yield* db<{ owner: string }>`SELECT source_user_id::text AS owner
        FROM org_task_sources WHERE org_id=${orgId} AND task_id=${taskId} FOR UPDATE`;
        // A second account can never take over a still-live grant.
        if (existing && existing.owner !== caller.id)
          return yield* failure(409, "task_source_already_set");
        // A stale prior source and its dependents die with the new consent.
        yield* db`DELETE FROM org_task_sources WHERE org_id=${orgId} AND task_id=${taskId}`;
        const id = randomUUID();
        yield* db`INSERT INTO org_task_sources (id,org_id,task_id,source_user_id,personal_tenant_id,account_id,collection_id,share_scope_version,task_version)
        VALUES (${id},${orgId},${taskId},${caller.id},${mapping.tenant},${accountId},${connection.collection_id},${connection.share_scope_version},${task.scope_version})`;
        // Due work starts only now, from the current cadence and enabled flag.
        yield* db`UPDATE workspace_tasks SET next_at=CASE WHEN enabled AND cadence<>'manual'
        THEN now() + (CASE WHEN cadence='daily' THEN interval '1 day' ELSE interval '1 hour' END) ELSE next_at END
        WHERE tenant_id=${orgId} AND id=${taskId}`;
        yield* auditOrg("org.source.authorize", caller.id, orgId, caller.id);
        return { id };
      }),
    );
  });
const revokeSource = (orgId: string, caller: Principal, taskId: string) =>
  Effect.gen(function* () {
    const db = yield* SqlClient.SqlClient;
    return yield* db.withTransaction(
      Effect.gen(function* () {
        yield* db`SELECT organization_lock(${orgId})`;
        const [mine] = yield* db<{ id: string }>`SELECT id FROM org_task_sources
        WHERE org_id=${orgId} AND task_id=${taskId} AND source_user_id=${caller.id} FOR UPDATE`;
        if (!mine) return yield* failure(404, "task_source_missing");
        yield* db`UPDATE workspace_tasks SET next_at=NULL WHERE tenant_id=${orgId} AND id=${taskId}`;
        // The cascade removes dependent runs and queued deliveries.
        yield* db`DELETE FROM org_task_sources WHERE id=${mine.id}`;
        yield* auditOrg("org.source.revoke", caller.id, orgId, caller.id);
        return { revoked: true };
      }),
    );
  });
// Role checks run inside the transaction that effects the change, and the scope
// always comes from the resolved route plus live membership.
export const orgAction = (
  org: OrgRow,
  caller: Principal,
  f: Fields,
  key: Buffer,
) =>
  Effect.gen(function* () {
    const db = yield* SqlClient.SqlClient;
    // One transaction holds the advisory lock from the role gate through the
    // mutation, so concurrent sole-owner changes cannot both commit.
    return yield* db.withTransaction(orgActionInner(org, caller, f, key));
  });
const orgActionInner = (
  org: OrgRow,
  caller: Principal,
  f: Fields,
  key: Buffer,
) =>
  Effect.gen(function* () {
    const db = yield* SqlClient.SqlClient,
      scope = organizationScope(org, key),
      need = (minimum: OrgRole) =>
        rank[org.role] >= rank[minimum]
          ? Effect.void
          : failure(403, "forbidden");
    const id = () => identifier(f.id),
      userId = () => identifier(f.userId);
    switch (f.action) {
      case "billing.contact":
        yield* transactionalRole(org.id, caller.id, "admin");
        return yield* saveBillingContact(org.id, f.email, caller.id, org.id);
      case "org.rename":
        return yield* Effect.uninterruptible(
          Effect.gen(function* () {
            yield* need("owner");
            yield* db`SELECT organization_lock(${org.id})`;
            const name = label(f.name, 80);
            yield* db`UPDATE organizations SET name=${name} WHERE id=${org.id}`;
            yield* auditOrg("org.rename", caller.id, org.id);
            return { name };
          }),
        );
      case "member.invite":
        return yield* Effect.uninterruptible(
          Effect.gen(function* () {
            yield* need("admin");
            return yield* mintOrgInvite(
              org.id,
              String(f.username ?? ""),
              caller.id,
            );
          }),
        );
      case "member.invite.revoke":
        return yield* Effect.uninterruptible(
          Effect.gen(function* () {
            yield* need("admin");
            yield* db`SELECT organization_lock(${org.id})`;
            const rows =
              yield* db`UPDATE organization_invites SET revoked_at=now()
              WHERE id=${id()} AND org_id=${org.id} AND consumed_at IS NULL AND revoked_at IS NULL RETURNING id`;
            if (!rows.length) return yield* failure(404, "invite_missing");
            yield* auditOrg("org.invite.revoke", caller.id, org.id);
            return { id: id() };
          }),
        );
      case "member.role":
        return yield* Effect.uninterruptible(
          Effect.gen(function* () {
            yield* need("owner");
            const role = choiceRole(f.role);
            yield* db`SELECT organization_lock(${org.id})`;
            const [target] = yield* db<{ role: OrgRole }>`SELECT role FROM organization_members
            WHERE org_id=${org.id} AND user_id=${userId()}`;
            if (!target) return yield* failure(404, "member_missing");
            if (target.role === role) return { userId: userId() };
            if (target.role === "owner" && (yield* activeOwners(org.id)) <= 1)
              return yield* failure(409, "owner_required");
            yield* db`UPDATE organization_members SET role=${role}
            WHERE org_id=${org.id} AND user_id=${userId()}`;
            yield* auditOrg("org.member.role", caller.id, org.id, userId());
            return { userId: userId() };
          }),
        );
      case "member.remove":
        return yield* Effect.uninterruptible(
          Effect.gen(function* () {
            yield* need("admin");
            yield* db`SELECT organization_lock(${org.id})`;
            const [target] = yield* db<{ role: OrgRole }>`SELECT role FROM organization_members
            WHERE org_id=${org.id} AND user_id=${userId()}`;
            if (!target) return yield* failure(404, "member_missing");
            // An admin removes members only; an owner may remove anyone as long
            // as an active owner survives.
            if (rank[target.role] >= rank.admin && org.role !== "owner")
              return yield* failure(403, "forbidden");
            if (target.role === "owner" && (yield* activeOwners(org.id)) <= 1)
              return yield* failure(409, "owner_required");
            yield* db`DELETE FROM organization_members
            WHERE org_id=${org.id} AND user_id=${userId()}`;
            yield* auditOrg("org.member.remove", caller.id, org.id, userId());
            return { userId: userId() };
          }),
        );
      case "member.leave":
        return yield* Effect.uninterruptible(
          Effect.gen(function* () {
            yield* db`SELECT organization_lock(${org.id})`;
            if (org.role === "owner" && (yield* activeOwners(org.id)) <= 1)
              return yield* failure(409, "owner_required");
            yield* db`DELETE FROM organization_members WHERE org_id=${org.id} AND user_id=${caller.id}`;
            yield* auditOrg("org.leave", caller.id, org.id, caller.id);
            return { left: true };
          }),
        );
      case "task.source.authorize":
        return yield* authorizeSource(org.id, caller, f, key);
      case "task.source.revoke":
        return yield* revokeSource(org.id, caller, identifier(f.taskId));
      case "task.save":
        return yield* Effect.uninterruptible(
          Effect.gen(function* () {
            return yield* saveTask(scope, f, transactionalRole(org.id, caller.id, "admin"));
          }),
        );
      case "task.run":
        return yield* Effect.uninterruptible(
          Effect.gen(function* () {
            return yield* runTask(
              scope,
              f.id === undefined ? undefined : id(),
              transactionalRole(org.id, caller.id, "admin"),
            );
          }),
        );
      case "task.delete":
        return yield* Effect.uninterruptible(
          Effect.gen(function* () {
            return yield* removeTask(
              scope,
              id(),
              transactionalRole(org.id, caller.id, "admin"),
            );
          }),
        );
      case "webhook.save":
        return yield* Effect.uninterruptible(
          Effect.gen(function* () {
            return yield* saveHook(scope, f, transactionalRole(org.id, caller.id, "admin"));
          }),
        );
      case "webhook.test":
        return yield* Effect.uninterruptible(
          Effect.gen(function* () {
            return yield* hookAction(
              scope,
              id(),
              "test",
              transactionalRole(org.id, caller.id, "admin"),
            );
          }),
        );
      case "webhook.rotate":
        return yield* Effect.uninterruptible(
          Effect.gen(function* () {
            return yield* hookAction(
              scope,
              id(),
              "rotate",
              transactionalRole(org.id, caller.id, "admin"),
            );
          }),
        );
      case "webhook.delete":
        return yield* Effect.uninterruptible(
          Effect.gen(function* () {
            return yield* hookAction(
              scope,
              id(),
              "delete",
              transactionalRole(org.id, caller.id, "admin"),
            );
          }),
        );
      case "delivery.retry":
        return yield* Effect.uninterruptible(
          Effect.gen(function* () {
            return yield* retryDelivery(
              scope,
              id(),
              transactionalRole(org.id, caller.id, "admin"),
            );
          }),
        );
      default:
        return yield* failure(400, "unknown_action");
    }
  });
export const mySharedSources = (caller: Principal) =>
  Effect.gen(function* () {
    const db = yield* SqlClient.SqlClient;
    return yield* db<{
      orgId: string;
      orgName: string;
      taskId: string;
      taskName: string;
      accountId: string;
      provider: string;
    }>`SELECT s.org_id AS "orgId",o.name AS "orgName",s.task_id AS "taskId",
    t.name AS "taskName",s.account_id AS "accountId",t.provider FROM org_task_sources s
    JOIN organizations o ON o.id=s.org_id
    JOIN workspace_tasks t ON (t.tenant_id,t.id)=(s.org_id,s.task_id)
    WHERE s.source_user_id=${caller.id} ORDER BY o.name,t.name`;
  });
export const revokeOwnSource = (
  caller: Principal,
  orgId: string,
  taskId: string,
) => revokeSource(orgId, caller, taskId);
