import {
  createHash,
  randomBytes,
  randomUUID,
  timingSafeEqual,
} from "node:crypto";
import { readFile } from "node:fs/promises";
import { encrypt } from "../privacy.ts";
import { Effect } from "effect";
import { SqlClient } from "effect/sql";
import { failure } from "../errors.ts";
import { reviewPrincipal, rotateReviewCredential } from "../review-grant.ts";
import { identifier } from "../workspace/store.ts";
import { workAwaitingReview } from "../workspace/owner.ts";
import type { GlobalRole } from "./rbac.ts";

export type { GlobalRole } from "./rbac.ts";
export type InvitePurpose = "bootstrap" | "instance" | "legacy";
export type AccountRow = {
  id: string;
  username: string;
  global_role: GlobalRole;
  disabled_at: string | null;
};

export const usernameFor = (value: unknown) => {
  const name = typeof value === "string" ? value.trim().toLowerCase() : "\u0000";
  if (!/^[a-z0-9][a-z0-9._-]{2,31}$/.test(name))
    throw failure(400, "invalid_username");
  return name;
};
// NFC without trimming; 15–128 Unicode code points; no lone surrogates.
export const normalizePassword = (value: unknown) => {
  if (typeof value !== "string") throw failure(400, "invalid_password");
  const text = value.normalize("NFC");
  const points = Array.from(text).length;
  if (!text.isWellFormed() || points < 15 || points > 128)
    throw failure(400, "invalid_password");
  return text;
};

let weakPasswords: Set<string> | undefined;
const weakList = async () =>
  weakPasswords ??= (
    await readFile(
      new URL("./vendor/common-passwords.txt", import.meta.url),
      "utf8",
    )
  )
    .split("\n")
    .filter((line) => line && !line.startsWith("#"))
    .reduce(
      (set, line) => set.add(line.normalize("NFC").toLowerCase()),
      new Set<string>(),
    );
export const weakPasswordDenied = async (
  password: string,
  username: string,
) => {
  const lower = password.toLowerCase();
  return (
    lower === username || lower === "semality" || (await weakList()).has(lower)
  );
};

// 32 random bytes as unpadded canonical base64url. Only the namespaced SHA-256
// digest persists, and session digests never share a namespace with invites.
export const newToken = () => randomBytes(32).toString("base64url");
const b64url = /^[A-Za-z0-9_-]{43}$/;
export const tokenDigest = (namespace: "session" | "invite", token: string) => {
  if (!b64url.test(token)) throw failure(400, "invalid_token");
  return Buffer.from(
    createHash("sha256").update(`semality/${namespace}/v1:` + token).digest(),
  );
};
export const sha256 = (input: Buffer) =>
  Buffer.from(createHash("sha256").update(input).digest());
export const digestBytes = (value: unknown) => {
  if (typeof value !== "string" || !b64url.test(value))
    throw failure(400, "invalid_digest");
  const bytes = Buffer.from(value, "base64url");
  if (bytes.length !== 32 || bytes.toString("base64url") !== value)
    throw failure(400, "invalid_digest");
  return bytes;
};

export const audit = (
  action: string,
  opts: {
    actor?: string | null;
    org?: string | null;
    target?: string | null;
  } = {},
) =>
  Effect.gen(function* () {
    const db = yield* SqlClient.SqlClient;
    yield* db`INSERT INTO identity_events (actor_user_id,action,org_id,target_user_id)
    VALUES (${opts.actor ?? null},${action},${opts.org ?? null},${opts.target ?? null})`;
  });

// Fixed 15-minute windows shared by every dashboard process through PostgreSQL.
// Buckets are taken in a stable name order, hits saturate instead of overflow,
// and the decision commits even for throttled callers.
type Bucket = { name: string; limit: number };
export const meter = (buckets: readonly Bucket[]) =>
  Effect.gen(function* () {
    const db = yield* SqlClient.SqlClient;
    const keys = [...buckets].sort((a, b) => (a.name < b.name ? -1 : 1));
    return yield* Effect.uninterruptible(
      db.withTransaction(
        Effect.gen(function* () {
          let retry = 0;
          let windowStart = "";
          for (const bucket of keys) {
            const [row] = yield* db<{ hits: number; window_start: string }>`
      INSERT INTO identity_rate_limits (bucket,window_start,hits)
      VALUES (${bucket.name},to_timestamp(floor(extract(epoch from now())/900)*900),1)
      ON CONFLICT (bucket,window_start) DO UPDATE
      SET hits = LEAST(identity_rate_limits.hits + 1, 2147483647)
      RETURNING hits, window_start::text`;
            if (row) windowStart = row.window_start;
            if (row && row.hits > bucket.limit) {
              const start = Date.parse(
                row.window_start.endsWith("+00:00")
                  ? row.window_start
                  : row.window_start + "Z",
              );
              retry = Math.max(retry, Math.max(1, Math.ceil((start + 900_000 - Date.now()) / 1000)));
              break;
            }
          }
          return { allowed: retry === 0, retryAfter: retry, windowStart };
        }),
      ),
    );
  });
export const meterHits = () =>
  Effect.gen(function* () {
    const db = yield* SqlClient.SqlClient;
    const [row] = yield* db<{ n: string }>`SELECT coalesce(sum(hits),0)::text AS n FROM identity_rate_limits`;
    return Number(row?.n ?? 0);
  });
export const pruneRateLimits = () =>
  Effect.gen(function* () {
    const db = yield* SqlClient.SqlClient;
    yield* db`DELETE FROM identity_rate_limits WHERE window_start < now() - interval '30 minutes'`;
    yield* db`DELETE FROM user_sessions WHERE expires_at < now() - interval '1 day'`;
    yield* db`DELETE FROM user_invites WHERE expires_at < now() - interval '30 days'`;
  });

export const lookupAccount = (username: string) =>
  Effect.gen(function* () {
    const db = yield* SqlClient.SqlClient;
    const [row] = yield* db<{
      id: string;
      username: string;
      password_hash: string;
      global_role: GlobalRole;
      disabled_at: string | null;
    }>`SELECT id,username,password_hash,global_role,disabled_at::text FROM user_accounts WHERE username=${username}`;
    return row;
  });
export const accountById = (id: string) =>
  Effect.gen(function* () {
    const db = yield* SqlClient.SqlClient;
    const [row] = yield* db<AccountRow>`SELECT id,username,global_role,disabled_at::text FROM user_accounts WHERE id=${id}`;
    return row;
  });
// Compare-and-update against the hash a login just verified, so an intervening
// reset is never silently overwritten by the rehash.
export const casPassword = (userId: string, verified: string, next: string) =>
  Effect.gen(function* () {
    const db = yield* SqlClient.SqlClient;
    const rows =
      yield* db`UPDATE user_accounts SET password_hash=${next} WHERE id=${userId} AND password_hash=${verified} RETURNING id`;
    return rows.length > 0;
  });
export const setPassword = (userId: string, next: string) =>
  Effect.gen(function* () {
    const db = yield* SqlClient.SqlClient;
    yield* db`UPDATE user_accounts SET password_hash=${next} WHERE id=${userId}`;
  });
export const dropSessions = (userId: string) =>
  Effect.gen(function* () {
    const db = yield* SqlClient.SqlClient;
    yield* db`DELETE FROM user_sessions WHERE user_id=${userId}`;
  });
// Lock the account and re-check credential hash and disabled state before the
// session is issued, so a concurrent reset cannot resurrect a login.
export const loginSession = (userId: string, verifiedHash: string) =>
  Effect.gen(function* () {
    const db = yield* SqlClient.SqlClient;
    return yield* db.withTransaction(
      Effect.gen(function* () {
        const [row] = yield* db<{ id: string }>`SELECT id FROM user_accounts
        WHERE id=${userId} AND password_hash=${verifiedHash} AND disabled_at IS NULL FOR UPDATE`;
        if (!row) return yield* failure(401, "invalid_credentials");
        const token = newToken();
        yield* db`INSERT INTO user_sessions (digest,user_id,expires_at)
        VALUES (${tokenDigest("session", token)},${userId},now() + interval '8 hours')`;
        return { token, expiresAt: Date.now() + 8 * 3600_000 };
      }),
    );
  });
// Absolute 8h expiry and 30 minute idle. Only deliberate user actions touch
// last_seen_at, throttled to once a minute; polling reads never extend idle.
export const resolveSession = (digest: Buffer, touch: boolean) =>
  Effect.gen(function* () {
    const db = yield* SqlClient.SqlClient;
    const [row] = yield* db<AccountRow>`
    SELECT a.id,a.username,a.global_role,a.disabled_at::text
    FROM user_sessions s JOIN user_accounts a ON a.id=s.user_id
    WHERE s.digest=${digest} AND s.expires_at>now()
    AND s.last_seen_at > now() - interval '30 minutes' AND a.disabled_at IS NULL`;
    if (!row) return null;
    if (touch)
      yield* db`UPDATE user_sessions SET last_seen_at=now()
      WHERE digest=${digest} AND last_seen_at < now() - interval '1 minute'`;
    return row;
  });
export const deleteSession = (digest: Buffer) =>
  Effect.gen(function* () {
    const db = yield* SqlClient.SqlClient;
    yield* db`DELETE FROM user_sessions WHERE digest=${digest}`;
  });
// Deployment-wide metering reset, used when a test case must start clean.
export const clearMetering = () =>
  Effect.gen(function* () {
    const db = yield* SqlClient.SqlClient;
    yield* db`DELETE FROM identity_rate_limits`;
  });
// Session age inspection for expiry/idle assertions.
export const forceIdle = (userId: string, minutes: number) =>
  Effect.gen(function* () {
    const db = yield* SqlClient.SqlClient;
    yield* db`UPDATE user_sessions SET last_seen_at=now() - (${minutes} * interval '1 minute') WHERE user_id=${userId}`;
  });
export const forceAbsolute = (token: string, hours: number) =>
  Effect.gen(function* () {
    const db = yield* SqlClient.SqlClient;
    yield* db`UPDATE user_sessions SET expires_at=now() - (${hours} * interval '1 hour') WHERE digest=${tokenDigest("session", token)}`;
  });
export const sessionLastSeen = (token: string) =>
  Effect.gen(function* () {
    const db = yield* SqlClient.SqlClient;
    const [row] = yield* db<{ seen: string }>`SELECT last_seen_at::text AS seen FROM user_sessions WHERE digest=${tokenDigest("session", token)}`;
    return row?.seen ?? null;
  });
export const tokenOf = (token: string) => tokenDigest("session", token);
export const sessionAlive = (digest: Buffer) =>
  Effect.gen(function* () {
    const db = yield* SqlClient.SqlClient;
    const rows =
      yield* db`SELECT 1 FROM user_sessions s JOIN user_accounts a ON a.id=s.user_id
      WHERE s.digest=${digest} AND s.expires_at>now() AND a.disabled_at IS NULL`;
    return rows.length > 0;
  });

export type InviteRow = {
  id: string;
  purpose: InvitePurpose;
  bound_username: string;
  expires_at: string;
  status: string;
};
// Registration and any other live invite reserve the username; a deployment
// invite is re-minted only by revoking the old pending rows under the lock.
const mintInviteLocked = (
  purpose: InvitePurpose,
  username: string,
  createdBy: string | null,
  legacyTenant: string | null,
  replace: "same" | "all",
) =>
  Effect.gen(function* () {
    const db = yield* SqlClient.SqlClient;
    yield* db`SELECT identity_admin_lock()`;
    const [taken] = yield* db<{ id: string }>`SELECT id FROM user_accounts WHERE username=${username}`;
    if (taken) return yield* failure(409, "invite_exists");
    yield* db`UPDATE user_invites SET revoked_at=now()
    WHERE bound_username=${username} AND consumed_at IS NULL AND revoked_at IS NULL
    AND ${replace === "all" ? db`true` : db`purpose=${purpose}`}`;
    const id = randomUUID();
    const token = newToken();
    yield* db`INSERT INTO user_invites (id,digest,purpose,bound_username,legacy_tenant_id,created_by,expires_at)
    VALUES (${id},${tokenDigest("invite", token)},${purpose},${username},${legacyTenant},${createdBy},now() + interval '24 hours')`;
    yield* audit(purpose + ".invite.mint", { actor: createdBy });
    return { id, token };
  });
// `createdBy` is null only for a CLI-issued provisioning invite, before any
// account exists.
export const mintInvite = (
  purpose: "instance" | "legacy",
  username: string,
  createdBy: string | null,
  legacyTenant: string | null = null,
) => mintInviteLocked(purpose, username, createdBy, legacyTenant, "same");
export const mintBootstrapInvite = (username: string) =>
  Effect.gen(function* () {
    const db = yield* SqlClient.SqlClient;
    return yield* db.withTransaction(Effect.gen(function* () {
      yield* db`SELECT identity_admin_lock()`;
      if (yield* hasDeploymentOwner())
        return yield* failure(409, "already_initialized");
      const [taken] = yield* db<{ id: string }>`SELECT id FROM user_accounts WHERE username=${username}`;
      if (taken) return yield* failure(409, "invite_exists");
      // The pending bootstrap link is replaced only while no admin exists yet.
      yield* db`UPDATE user_invites SET revoked_at=now() WHERE purpose='bootstrap'
      AND consumed_at IS NULL AND revoked_at IS NULL`;
      const id = randomUUID();
      const token = newToken();
      yield* db`INSERT INTO user_invites (id,digest,purpose,bound_username,expires_at)
      VALUES (${id},${tokenDigest("invite", token)},'bootstrap',${username},now() + interval '24 hours')`;
      yield* audit("bootstrap.invite.mint");
      return { id, token };
    }));
  });
export const listInvites = () =>
  Effect.gen(function* () {
    const db = yield* SqlClient.SqlClient;
    return yield* db<InviteRow>`SELECT id,purpose,bound_username,expires_at::text,
    CASE WHEN revoked_at IS NOT NULL THEN 'revoked' WHEN consumed_at IS NOT NULL THEN 'consumed'
      WHEN expires_at<=now() THEN 'expired' ELSE 'pending' END AS status
    FROM user_invites ORDER BY created_at DESC,id DESC LIMIT 100`;
  });
export const revokeInvite = (id: string, actor: string) =>
  Effect.gen(function* () {
    const db = yield* SqlClient.SqlClient;
    yield* db`SELECT identity_admin_lock()`;
    const rows =
      yield* db`UPDATE user_invites SET revoked_at=now() WHERE id=${identifier(id)}
      AND consumed_at IS NULL AND revoked_at IS NULL RETURNING id`;
    if (!rows.length) return yield* failure(404, "invite_missing");
    yield* audit("invite.revoke", { actor });
    return { id };
  });
export const claimInvite = (token: string, username: string) =>
  Effect.gen(function* () {
    const db = yield* SqlClient.SqlClient;
    const [row] = yield* db<{
      id: string;
      purpose: InvitePurpose;
      legacy_tenant_id: string | null;
    }>`UPDATE user_invites SET consumed_at=now()
    WHERE digest=${tokenDigest("invite", token)} AND bound_username=${username}
    AND consumed_at IS NULL AND revoked_at IS NULL AND expires_at>now()
    AND (purpose='legacy') = (legacy_tenant_id IS NOT NULL)
    RETURNING id,purpose,legacy_tenant_id::text AS legacy_tenant_id`;
    return row;
  });
// Read-only invite lookup for the enrollment screen. The token is the whole
// capability: whoever holds it may claim that username, so naming the bound
// username to that holder reveals nothing a successful claim would not grant.
// An unknown token is refused the same way a malformed one is at signup.
export type InvitePeek = {
  status: "pending" | "expired" | "consumed" | "revoked";
  purpose: InvitePurpose;
  bound_username: string;
  expires_at: string;
  legacy_tenant_id: string | null;
  workspace_claimed: boolean;
};
export const peekInvite = (token: string) =>
  Effect.gen(function* () {
    const db = yield* SqlClient.SqlClient;
    const [row] =
      yield* db<
        Omit<InvitePeek, "workspace_claimed"> & { claimed: boolean }
      >`SELECT
      CASE WHEN revoked_at IS NOT NULL THEN 'revoked'
        WHEN consumed_at IS NOT NULL THEN 'consumed'
        WHEN expires_at<=now() THEN 'expired' ELSE 'pending' END AS status,
      purpose,bound_username,expires_at::text,legacy_tenant_id::text AS legacy_tenant_id,
      EXISTS(SELECT 1 FROM user_workspaces w WHERE w.tenant_id=user_invites.legacy_tenant_id) AS claimed
      FROM user_invites WHERE digest=${tokenDigest("invite", token)}`;
    if (!row) return yield* failure(404, "invite_missing");
    return {
      ...row,
      workspace_claimed: row.legacy_tenant_id !== null && row.claimed,
    };
  });
export const signupUsernameReserved = (username: string) =>
  Effect.gen(function* () {
    const db = yield* SqlClient.SqlClient;
    const rows =
      yield* db`SELECT 1 FROM user_invites WHERE bound_username=${username}
      AND consumed_at IS NULL AND revoked_at IS NULL AND expires_at>now()`;
    return rows.length > 0;
  });

export const recoveryStatus = (userId: string) =>
  Effect.gen(function* () {
    const db = yield* SqlClient.SqlClient;
    const [row] = yield* db<{
      version: string;
      phrase: boolean;
      code: boolean;
    }>`SELECT version::text,(phrase_digest IS NOT NULL) AS phrase,(reset_code_digest IS NOT NULL) AS code
    FROM user_recovery WHERE user_id=${userId}`;
    return row;
  });
export const recoveryRow = (userId: string) =>
  Effect.gen(function* () {
    const db = yield* SqlClient.SqlClient;
    const [row] = yield* db<{
      version: string;
      phrase_digest: Buffer | null;
      reset_code_digest: Buffer | null;
    }>`SELECT version::text,phrase_digest,reset_code_digest FROM user_recovery WHERE user_id=${userId}`;
    return row;
  });
export const insertRecovery = (
  userId: string,
  phrase: Buffer,
  code: Buffer,
) =>
  Effect.gen(function* () {
    const db = yield* SqlClient.SqlClient;
    yield* db`INSERT INTO user_recovery (user_id,version,phrase_digest,reset_code_digest)
    VALUES (${userId},1,${phrase},${code})`;
  });
// Whole-kit writes (version bump) and independent method edits (no bump) share
// this row lock. Replacing the phrase proof increments the kit version, which
// is what review recovery wraps bind to.
export const writeRecovery = (
  userId: string,
  fields: {
    expectVersion?: number;
    phrase?: Buffer | null;
    code?: Buffer | null;
  },
) =>
  Effect.gen(function* () {
    const db = yield* SqlClient.SqlClient;
    // One transaction holds the row lock through the write and re-checks the
    // expected version in the UPDATE predicate, so two concurrent writers at the
    // same version produce exactly one winner and one version bump.
    return yield* db.withTransaction(
      Effect.gen(function* () {
        const [current] = yield* db<{
      version: string;
      phrase_digest: Buffer | null;
      reset_code_digest: Buffer | null;
    }>`SELECT version::text,phrase_digest,reset_code_digest FROM user_recovery
    WHERE user_id=${userId} FOR UPDATE`;
    if (!current) return yield* failure(404, "recovery_missing");
    if (
      fields.expectVersion !== undefined &&
      Number(current.version) !== fields.expectVersion
    )
      return yield* failure(409, "recovery_changed");
    const phrase = fields.phrase === undefined ? current.phrase_digest : fields.phrase;
    const code = fields.code === undefined ? current.reset_code_digest : fields.code;
    if (!phrase && !code) return yield* failure(400, "recovery_method_required");
    const replaced =
      fields.phrase !== undefined &&
      current.phrase_digest !== null &&
      (fields.phrase === null ||
        fields.phrase.length !== current.phrase_digest.length ||
        !timingSafeEqual(fields.phrase, current.phrase_digest));
        const version = Number(current.version) + (replaced ? 1 : 0);
        const rows =
          yield* db<{ version: string }>`UPDATE user_recovery SET phrase_digest=${phrase},reset_code_digest=${code},version=${version}
        WHERE user_id=${userId} AND ${fields.expectVersion === undefined ? db`true` : db`version=${fields.expectVersion}`}
        RETURNING version::text AS version`;
        if (!rows.length) return yield* failure(409, "recovery_changed");
        return { version: rows[0]!.version };
      }),
    );
  });

export const workspaceMapping = (userId: string) =>
  Effect.gen(function* () {
    const db = yield* SqlClient.SqlClient;
    const [row] = yield* db<{
      tenant: string;
      owner: string;
      review_principal: string;
    }>`SELECT u.tenant_id::text AS tenant,w.owner_id::text AS owner,u.review_principal_id::text AS review_principal
    FROM user_workspaces u JOIN workspaces w ON w.tenant_id=u.tenant_id WHERE u.user_id=${userId}`;
    return row;
  });
// Provision or adopt the personal workspace mapping. review_principal_id is
// written once here and never rewritten.
export const mapWorkspace = (userId: string, tenant: string, owner: string) =>
  Effect.gen(function* () {
    const db = yield* SqlClient.SqlClient;
    const rows =
      yield* db`INSERT INTO user_workspaces (user_id,tenant_id,review_principal_id)
    VALUES (${userId},${tenant},${reviewPrincipal(tenant, owner)})
    ON CONFLICT (user_id) DO NOTHING RETURNING user_id`;
    return rows.length > 0;
  });
export const mappingByTenant = (tenant: string) =>
  Effect.gen(function* () {
    const db = yield* SqlClient.SqlClient;
    const [row] = yield* db<{ user_id: string }>`SELECT user_id FROM user_workspaces WHERE tenant_id=${tenant}`;
    return row?.user_id;
  });

export const hasDeploymentOwner = () =>
  Effect.gen(function* () {
    const db = yield* SqlClient.SqlClient;
    const [row] = yield* db<{ present: boolean }>`SELECT EXISTS(
      SELECT FROM user_accounts WHERE global_role='superadmin') AS present`;
    return row!.present;
  });
export const listAccounts = () =>
  Effect.gen(function* () {
    const db = yield* SqlClient.SqlClient;
    return yield* db<{
      id: string;
      username: string;
      role: GlobalRole;
      disabled: boolean;
    }>`SELECT id,username,global_role AS role,(disabled_at IS NOT NULL) AS disabled
    FROM user_accounts ORDER BY created_at,id`;
  });
export const setStatus = (userId: string, actor: string, disabled: boolean) =>
  Effect.gen(function* () {
    const db = yield* SqlClient.SqlClient;
    return yield* db.withTransaction(
      Effect.gen(function* () {
        yield* db`SELECT identity_admin_lock()`;
        const [row] = yield* db<{ role: GlobalRole; disabled: boolean; self: boolean }>`SELECT global_role AS role,(disabled_at IS NOT NULL) AS disabled,id=${actor} AS self FROM user_accounts
        WHERE id=${identifier(userId)} FOR UPDATE`;
        if (!row) return yield* failure(404, "user_missing");
        if (row.disabled === disabled) return { id: userId };
        if (disabled && row.role === "superadmin")
          return yield* failure(409, "primary_owner_required");
        if (disabled && row.self)
          return yield* failure(409, "cannot_disable_self");
        // Disabling an account must not orphan an organization.
        if (disabled) {
          const orphan = yield* db<{ id: string }>`
          SELECT m.org_id AS id FROM organization_members m WHERE m.user_id=${userId} AND m.role='owner'`;
          for (const org of orphan) {
            const [left] = yield* db<{ n: string }>`SELECT count(*)::text AS n FROM organization_members o
            WHERE o.org_id=${org.id} AND o.role='owner' AND o.user_id<>${userId}
            AND EXISTS (SELECT FROM user_accounts a WHERE a.id=o.user_id AND a.disabled_at IS NULL)`;
            if (Number(left?.n ?? 0) === 0)
              return yield* failure(409, "owner_required");
          }
        }
        yield* db`UPDATE user_accounts SET disabled_at=${disabled ? new Date().toISOString() : null}::timestamptz
        WHERE id=${userId}`;
        // Disabling revokes every session; re-enabling restores sign-in only,
        // never mailbox sharing grants.
        if (disabled) yield* db`DELETE FROM user_sessions WHERE user_id=${userId}`;
        yield* audit(disabled ? "account.disable" : "account.enable", {
          actor,
          target: userId,
        });
        return { id: userId };
      }),
    );
  });
// A missing identity schema is a startup failure, never an authentication
// downgrade: the dashboard refuses to serve without it.
export const identityReadyCheck = (superadminIds: ReadonlySet<string>) =>
  Effect.gen(function* () {
    const db = yield* SqlClient.SqlClient;
    const [row] = yield* db<{ present: boolean }>`
      SELECT (to_regclass('public.user_accounts') IS NOT NULL
        AND to_regclass('public.billing_contacts') IS NOT NULL) AS present`;
    if (!row?.present) return yield* failure(500, "identity_schema_missing");
    const [workspace] = yield* db<{ present: boolean }>`SELECT (to_regclass('public.user_workspaces') IS NOT NULL) AS present`;
    if (!workspace?.present) return yield* failure(500, "identity_schema_missing");
    const [role] = yield* db<{ allowed: boolean }>`SELECT current_user = 'gateway_dashboard' AS allowed`;
    if (!role?.allowed) return yield* failure(500, "dashboard_database_role_required");
    if (superadminIds.size) {
      const configured = [...superadminIds];
      const active = yield* db<{ id: string }>`SELECT id FROM user_accounts
        WHERE id IN ${db.in(configured)} AND disabled_at IS NULL`;
      const enabled = new Set(active.map((account) => account.id));
      yield* Effect.logInfo("Server-configured superadmins", { enabled: [...enabled] });
      const inactive = configured.filter((id) => !enabled.has(id));
      if (inactive.length)
        yield* Effect.logWarning("Superadmin configuration references missing or disabled accounts", { ids: inactive });
    }
    return true;
  });
// Organization identifiers and names only, for the instance-administration
// screen. Members, tasks and mail never appear here.
export const listOrganizations = () =>
  Effect.gen(function* () {
    const db = yield* SqlClient.SqlClient;
    return yield* db<{ id: string; name: string }>`SELECT id,name FROM organizations ORDER BY created_at,id`;
  });
export const accountCount = () =>
  Effect.gen(function* () {
    const db = yield* SqlClient.SqlClient;
    const [row] = yield* db<{ n: string }>`SELECT count(*)::text AS n FROM user_accounts`;
    return Number(row?.n ?? 0);
  });
// Password change/reset and disabling revoke every session in the same
// transaction that writes the credential, fenced on the verified hash.
export const applyPasswordChange = (
  userId: string,
  verified: string,
  next: string,
) =>
  Effect.gen(function* () {
    const db = yield* SqlClient.SqlClient;
    return yield* db.withTransaction(
      Effect.gen(function* () {
        const [row] = yield* db<{ id: string }>`SELECT id FROM user_accounts
        WHERE id=${userId} AND password_hash=${verified} AND disabled_at IS NULL FOR UPDATE`;
        if (!row) return false;
        yield* db`UPDATE user_accounts SET password_hash=${next} WHERE id=${userId}`;
        yield* db`DELETE FROM user_sessions WHERE user_id=${userId}`;
        return true;
      }),
    );
  });
// A password reset consumes exactly the method used, never the review-wrap
// passphrase or the other factor, and never changes the kit version.
export const applyPasswordReset = (
  userId: string,
  method: "phrase" | "code",
  next: string,
  expectVersion: number,
  verifiedDigest: Buffer,
) =>
  Effect.gen(function* () {
    const db = yield* SqlClient.SqlClient;
    return yield* db.withTransaction(
      Effect.gen(function* () {
        const [row] = yield* db<{ id: string }>`SELECT id FROM user_accounts
        WHERE id=${userId} AND disabled_at IS NULL FOR UPDATE`;
        if (!row) return yield* failure(401, "invalid_recovery");
        const [kit] = yield* db<{
          version: string;
          phrase: boolean;
          code: boolean;
        }>`SELECT version::text,(phrase_digest IS NOT NULL) AS phrase,(reset_code_digest IS NOT NULL) AS code
        FROM user_recovery WHERE user_id=${userId}
          AND ${method === "phrase" ? db`phrase_digest` : db`reset_code_digest`}=${verifiedDigest} FOR UPDATE`;
        if (!kit || Number(kit.version) !== expectVersion)
          return yield* failure(401, "invalid_recovery");
        // Consuming the last remaining factor would leave the account with no
        // recovery method at all, so it is refused before any write.
        const last = method === "phrase" ? !kit.code : !kit.phrase;
        if (last) return yield* failure(409, "recovery_method_required");
        yield* db`UPDATE user_accounts SET password_hash=${next} WHERE id=${userId}`;
        yield* db`UPDATE user_recovery
        SET ${method === "phrase" ? db`phrase_digest=NULL` : db`reset_code_digest=NULL`}
        WHERE user_id=${userId}`;
        yield* db`DELETE FROM user_sessions WHERE user_id=${userId}`;
        return true;
      }),
    );
  });
// Session fencing for step-up writes: after slow work outside the lock, the
// mutation rechecks the session digest, the account and the verified hash.
export const verifiedSessionRole = (
  sessionDigest: Buffer,
  userId: string,
  verified: string,
) =>
  Effect.gen(function* () {
    const db = yield* SqlClient.SqlClient;
    const [row] = yield* db<{ global_role: GlobalRole }>`
      SELECT a.global_role FROM user_sessions s JOIN user_accounts a ON a.id=s.user_id
      WHERE s.digest=${sessionDigest} AND a.id=${userId} AND a.password_hash=${verified}
      AND a.disabled_at IS NULL AND s.expires_at>now()
      AND s.last_seen_at > now() - interval '30 minutes'`;
    return row?.global_role ?? null;
  });
// Legacy adoption: rotate the disclosed owner bearer and this workspace's review
// credential in place, storing a new independent bearer in the existing
// encrypted review box. The workspace mapping retires delegated applications.
// Owner and review grants, keys, ciphertext, settings, tasks, hooks and mail IDs stay intact.
export const tokenHex = (token: string) =>
  createHash("sha256").update(token).digest("hex");
export const adoptWorkspace = (tenant: string, owner: string, key: Buffer) =>
  Effect.gen(function* () {
    const db = yield* SqlClient.SqlClient;
    const [box] = yield* db<{ review_box: string | null }>`
    SELECT review_box FROM workspaces WHERE tenant_id=${tenant} FOR UPDATE`;
    yield* db`UPDATE principals SET token_hash=${tokenHex(randomBytes(32).toString("hex"))}
    WHERE tenant_id=${tenant} AND id=${owner}`;
    const app = reviewPrincipal(tenant, owner);
    const bearer = "review_" + randomBytes(32).toString("hex");
    // A credential used only for standalone review rotates as well, and the box
    // stays null until the owner explicitly enables dashboard review.
    yield* db`UPDATE principals SET token_hash=${tokenHex(bearer)}
    WHERE tenant_id=${tenant} AND id=${app}`;
    if (box?.review_box)
      yield* db`UPDATE workspaces SET review_box=${encrypt(key, tenant + "/workspace/review", {
        subject: "",
        body: bearer,
      })} WHERE tenant_id=${tenant}`;
    return { review: !!box?.review_box };
  });

// Scheduling enumerates active mapped personal workspaces rather than relying on
// a logged-in browser. Disabled accounts stay excluded until re-enabled.
export const mappedOwners = () =>
  Effect.gen(function* () {
    const db = yield* SqlClient.SqlClient;
    return yield* db<{ tenant: string; owner: string }>`
    SELECT u.tenant_id::text AS tenant,w.owner_id::text AS owner
    FROM user_workspaces u JOIN user_accounts a ON a.id=u.user_id
    JOIN workspaces w ON w.tenant_id=u.tenant_id
    WHERE a.disabled_at IS NULL ORDER BY u.tenant_id,u.user_id`;
  });
// Run again in the connection transaction after the last provider request.
// Sign-out and workspace reassignment serialize with the credential write.
export const confirmMailboxSession = (session: Buffer, tenant: string, owner: string | null, expires: number) =>
  Effect.gen(function* () {
    const db = yield* SqlClient.SqlClient;
    const [live] = yield* db`SELECT 1 FROM user_sessions s
      JOIN user_accounts a ON a.id=s.user_id
      JOIN user_workspaces u ON u.user_id=s.user_id
      JOIN workspaces w ON w.tenant_id=u.tenant_id
      WHERE s.digest=${session} AND s.expires_at>clock_timestamp() AND a.disabled_at IS NULL
        AND s.last_seen_at>clock_timestamp()-interval '30 minutes'
        AND u.tenant_id=${tenant} AND w.owner_id=${owner}
      FOR SHARE`.pipe(Effect.mapError(() => failure(503, "workspace_unavailable")));
    if (!live || expires <= Date.now()) return yield* failure(401, "account_session_required");
  });
// Existence alone does not identify a mailbox when a provider has siblings.
export const connectionExists = (tenant: string, provider: string) =>
  Effect.gen(function* () {
    const db = yield* SqlClient.SqlClient;
    const rows =
      yield* db`SELECT 1 FROM mailbox_connections WHERE tenant_id=${tenant} AND provider=${provider}`;
    return rows.length > 0;
  });
// The watcher discovers its work from the shared database instead of a logged-in
// browser: every active personal connection, with its stored owner principal.
export const accountConnections = () =>
  Effect.gen(function* () {
    const db = yield* SqlClient.SqlClient;
    return yield* db<{ tenant: string; owner: string; provider: string; accountId: string }>`
    SELECT u.tenant_id::text AS tenant,w.owner_id::text AS owner,c.provider,c.account_id::text AS "accountId"
    FROM user_workspaces u JOIN user_accounts a ON a.id=u.user_id
    JOIN workspaces w ON w.tenant_id=u.tenant_id
    JOIN mailbox_connections c ON c.tenant_id=u.tenant_id
    WHERE a.disabled_at IS NULL AND (c.tenant_id,c.account_id) NOT IN (${workAwaitingReview(db)})
    ORDER BY c.tenant_id,c.provider,c.account_id`;
  });
export const liveMapping = (tenant: string) =>
  Effect.gen(function* () {
    const db = yield* SqlClient.SqlClient;
    const [row] = yield* db<{ tenant: string; owner: string }>`
    SELECT u.tenant_id::text AS tenant,w.owner_id::text AS owner
    FROM user_workspaces u JOIN user_accounts a ON a.id=u.user_id
    JOIN workspaces w ON w.tenant_id=u.tenant_id
    WHERE u.tenant_id=${tenant} AND a.disabled_at IS NULL`;
    return row;
  });
// Managed key read through the narrow security-definer helper: the caller supplies
// only the session digest, so tenant, recipient and kit version cannot be chosen.
export type ManagedKeyProfile = {
  tenant: string;
  recipient: string;
  kitVersion: string;
  hasKey: boolean;
  keyId: string | null;
  wrapVersion: string;
  key: {
    keyId: string;
    publicKey: unknown;
    wrappedPrivateKey: string;
    wrapVersion: string;
  } | null;
  recoveryWrap: string | null;
  recoverable: boolean;
};
const asText = (value: unknown) => (value === null || value === undefined ? "" : String(value));
export const managedKey = (sessionDigest: Buffer) =>
  Effect.gen(function* () {
    const db = yield* SqlClient.SqlClient;
    const [row] = yield* db<{ profile: unknown }>`
    SELECT managed_review_key(${sessionDigest}) AS profile`;
    const value = row?.profile as
      | {
          tenant?: string;
          recipient?: string;
          kitVersion?: string;
          key?: Record<string, unknown> | null;
          recoveryWrap?: string | null;
          hasRecoveryWrap?: boolean;
        }
      | null;
    if (!value?.tenant || !value.recipient)
      return yield* failure(401, "invalid_session");
    const key = value.key
      ? {
          keyId: asText(value.key.keyId),
          publicKey: value.key.publicKey,
          wrappedPrivateKey: asText(value.key.wrappedPrivateKey),
          wrapVersion: asText(value.key.wrapVersion),
        }
      : null;
    return {
      tenant: value.tenant,
      recipient: value.recipient,
      kitVersion: value.kitVersion ?? "1",
      hasKey: !!key,
      keyId: key?.keyId ?? null,
      wrapVersion: key?.wrapVersion ?? "0",
      key,
      recoveryWrap: value.recoveryWrap ?? null,
      recoverable: !!key && value.hasRecoveryWrap === true,
    } satisfies ManagedKeyProfile;
  });
export const writeManagedKey = (
  sessionDigest: Buffer,
  change: Record<string, unknown>,
) =>
  Effect.gen(function* () {
    const db = yield* SqlClient.SqlClient;
    const [row] = yield* db<{ result: unknown }>`
    SELECT write_managed_review_key(${sessionDigest}, ${JSON.stringify(change)}::jsonb) AS result`;
    const value = row?.result as
      | { wrapVersion?: string; keyId?: string; kitVersion?: string }
      | null;
    if (!value?.wrapVersion) return yield* failure(409, "recovery_changed");
    return {
      wrapVersion: value.wrapVersion,
      keyId: value.keyId,
      // rotate_kit reports the bumped kit; other operations carry no kit field.
      ...(value.kitVersion === undefined ? {} : { kitVersion: value.kitVersion }),
    };
  });
// Recovery status for the account: key presence and wrap version alongside the
// kit version, with no digest values exposed.
export const recoveryProfile = (userId: string) =>
  Effect.gen(function* () {
    const db = yield* SqlClient.SqlClient;
    const [row] = yield* db<{
      has_key: boolean;
      key_id: string | null;
      wrap_version: string;
      has_wrap: boolean;
    }>`
    SELECT * FROM public.recovery_key_status(${userId}::uuid)`;
    if (!row) return yield* failure(404, "workspace_unavailable");
    return {
      hasKey: row.has_key,
      keyId: row.key_id,
      wrapVersion: row.wrap_version ?? "0",
      hasWrap: row.has_wrap,
      recoverable: row.has_key && row.has_wrap,
    };
  });
