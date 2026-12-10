import { randomUUID } from "node:crypto";
import { Effect } from "effect";
import { SqlClient } from "effect/sql";
import type { IncomingMessage, ServerResponse } from "node:http";
import { failure } from "../errors.ts";
import { readBody } from "../http.ts";
import { reviewPrincipal } from "../review-grant.ts";
import { identifier, label } from "../workspace/store.ts";
import {
  clearedSessionCookie,
  hashPassword,
  isOpaqueToken,
  needsRehash,
  opaqueToken,
  parseSessionCookie,
  peerAddress,
  sessionCookie,
  verifyPassword,
  type IdentityConfig,
} from "./auth.ts";
import { effectiveRole, hasPermission, systemActionPermissions } from "./rbac.ts";
import { setFeatureFlag, setInferenceProfile, systemSettings } from "./system-settings.ts";
import { publicConnection, resolveEndpoint, savedConnection, writeConnection } from "../inference/system-provider.ts";
import { providerModels } from "../inference/model-catalog.ts";
import { inferenceProfiles } from "../inference/profiles.ts";
import { personalBilling, saveBillingContact } from "./billing.ts";
import { createOrganization } from "./organizations.ts";
import * as identity from "./store.ts";

export type Runner = <A, E>(
  effect: Effect.Effect<A, E, SqlClient.SqlClient>,
  signal?: AbortSignal,
) => Promise<A>;
export type Principal = {
  id: string;
  username: string;
  role: identity.GlobalRole;
};
export type Handler = (
  req: IncomingMessage,
  res: ServerResponse,
) => Promise<void>;
export type RouteMap = Record<string, Record<string, Handler>>;
export type StepUp = {
  principal: Principal;
  stored: string;
  password: string;
};
export type IdentityDeps = {
  // The shared storage key opens workspace review boxes during legacy adoption.
  storageKey: Buffer;
};

const json = (res: ServerResponse, status: number, data: unknown) => {
  res
    .writeHead(status, { "content-type": "application/json; charset=utf-8" })
    .end(JSON.stringify(data));
};
export const bodyFields = async (req: IncomingMessage) => {
  const value = await readBody(req);
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw failure(400, "invalid_request");
  return value as Record<string, unknown>;
};
const unauthorized = (res: ServerResponse) =>
  json(res, 401, { code: "account_session_required" });

export function createIdentityRoutes(
  run: Runner,
  config: IdentityConfig,
  deps: IdentityDeps,
) {
  // Credential metering commits in PostgreSQL before any Argon2 work, so a
  // throttled caller costs one indexed insert.
  const meter = (req: IncomingMessage, username?: string) => {
    const peer = peerAddress(req, config);
    const buckets = [
      { name: "g:credential", limit: 1000 },
      { name: "p:credential:" + peer, limit: 50 },
    ];
    // The identifier bucket is charged only while the caller can still reach the
    // global budget, so rejected overflow cannot grow unbounded key sets.
    const name =
      username !== undefined && /^[A-Za-z0-9._-]{1,64}$/.test(username)
        ? username
        : undefined;
    if (name !== undefined)
      buckets.push({ name: `u:${peer}|${name}`, limit: 10 });
    return run(identity.meter(buckets));
  };
  const throttled = (res: ServerResponse, retryAfter: number) => {
    res.setHeader("retry-after", String(retryAfter));
    json(res, 429, { code: "rate_limited" });
  };
  const roleFor = (id: string, stored: identity.GlobalRole) => effectiveRole(id, stored, config.superadminIds);
  const authenticate = async (
    req: IncomingMessage,
    touch = true,
  ): Promise<Principal | null> => {
    const digest = parseSessionCookie(req, config);
    if (!digest) return null;
    const row = await run(identity.resolveSession(digest, touch));
    return row
      ? { id: row.id, username: row.username, role: roleFor(row.id, row.global_role) }
      : null;
  };
  // The current password is required for password change, recovery-kit edits,
  // instance administration and role mutations, and is charged to login limits.
  const stepUp = async (
    req: IncomingMessage,
    res: ServerResponse,
    value: unknown,
  ): Promise<StepUp | null> => {
    const principal = await authenticate(req, true);
    if (!principal) {
      unauthorized(res);
      return null;
    }
    const budget = await meter(req, principal.username);
    if (!budget.allowed) {
      throttled(res, budget.retryAfter);
      return null;
    }
    const password =
      typeof value === "string" ? value.normalize("NFC") : "\u0000";
    const account = await run(identity.lookupAccount(principal.username));
    if (!account || account.disabled_at)
      throw failure(401, "invalid_credentials");
    const ok = await verifyPassword(password, account.password_hash).catch(
      () => false,
    );
    if (!ok) throw failure(401, "invalid_credentials");
    return { principal, stored: account.password_hash, password };
  };
  // The session probe is the polling read: it never refreshes the idle window.
  async function session(req: IncomingMessage, res: ServerResponse) {
    const principal = await authenticate(req, false);
    const settings = await run(systemSettings(config));
    if (!principal)
      return json(res, 200, {
        authenticated: false,
        publicSignup: settings.publicSignup,
      });
    const mapping = await run(identity.workspaceMapping(principal.id));
    return json(res, 200, {
      authenticated: true,
      user: {
        id: principal.id,
        username: principal.username,
        role: principal.role,
      },
      publicSignup: settings.publicSignup,
      multiTenant: settings.multiTenant,
      workspace: mapping?.tenant ?? null,
    });
  }
  // The enrollment screen checks the invite from the URL fragment before it
  // asks for anything. The token is the whole capability, so naming its bound
  // username to its holder reveals nothing a successful claim would not grant.
  // Unknown, expired, revoked and consumed invites all answer 404 with a
  // reason, and none of them touch a row: only signup claims.
  async function invitePeek(req: IncomingMessage, res: ServerResponse) {
    const body = await bodyFields(req);
    const budget = await meter(req);
    if (!budget.allowed) return throttled(res, budget.retryAfter);
    const token = body.token;
    if (typeof token !== "string" || !isOpaqueToken(token))
      throw failure(404, "invite_missing");
    const invite = await run(identity.peekInvite(token));
    return json(res, 200, {
      status: invite.status,
      purpose: invite.purpose,
      username: invite.bound_username,
      expiresAt: invite.expires_at,
      workspaceClaimed: invite.workspace_claimed,
    });
  }
  async function login(req: IncomingMessage, res: ServerResponse) {
    const body = await bodyFields(req);
    const username = identity.usernameFor(body.username);
    const budget = await meter(req, username);
    if (!budget.allowed) return throttled(res, budget.retryAfter);
    const password = identity.normalizePassword(body.password);
    const account = await run(identity.lookupAccount(username));
    const stored = account?.password_hash ?? config.dummyHash;
    const matches = await verifyPassword(password, stored).catch(() => false);
    // Every authentication failure is the same answer, so existence never leaks.
    if (!account || !matches || account.disabled_at) {
      await run(identity.audit("login.failure"));
      throw failure(401, "invalid_credentials");
    }
    // Lock and recheck the account before issuing the session, so a concurrent
    // reset cannot be resurrected into a live cookie.
    const created = await run(identity.loginSession(account.id, stored));
    if (await needsRehash(stored).catch(() => false)) {
      const upgraded = await hashPassword(password);
      await run(identity.casPassword(account.id, stored, upgraded));
    }
    // Login never fixates an incoming credential: it revokes that session first.
    const previous = parseSessionCookie(req, config);
    if (previous) await run(identity.deleteSession(previous));
    res.setHeader("set-cookie", sessionCookie(config, created.token));
    await run(identity.audit("login", { actor: account.id }));
    const settings = await run(systemSettings(config));
    return json(res, 200, {
      authenticated: true,
      user: {
        id: account.id,
        username: account.username,
        role: roleFor(account.id, account.global_role),
      },
      publicSignup: settings.publicSignup,
      multiTenant: settings.multiTenant,
    });
  }
  async function logout(req: IncomingMessage, res: ServerResponse) {
    await bodyFields(req);
    const digest = parseSessionCookie(req, config);
    // Idempotent: an unknown or expired session still clears the cookie.
    if (digest) await run(identity.deleteSession(digest));
    res.setHeader("set-cookie", clearedSessionCookie(config));
    return json(res, 200, { authenticated: false });
  }
  // The signup transaction provisions exactly one private workspace plus the
  // recovery kit, and accepts no role, organization or arbitrary target.
  async function signup(req: IncomingMessage, res: ServerResponse) {
    const body = await bodyFields(req);
    const username = identity.usernameFor(body.username);
    const budget = await meter(req, username);
    if (!budget.allowed) return throttled(res, budget.retryAfter);
    const password = identity.normalizePassword(body.password);
    if (await identity.weakPasswordDenied(password, username))
      throw failure(400, "weak_password");
    const phrase = identity.digestBytes(body.phraseDigest);
    const code = identity.digestBytes(body.resetCodeDigest);
    const rawInvite = body.inviteToken;
    if (rawInvite != null && rawInvite !== "" && !isOpaqueToken(rawInvite))
      throw failure(400, "signup_unavailable");
    const token =
      typeof rawInvite === "string" && rawInvite !== "" ? rawInvite : null;
    if (token === null && !(await run(systemSettings(config))).publicSignup)
      throw failure(400, "signup_unavailable");
    const hashed = await hashPassword(password);
    const created = await run(
      Effect.gen(function* () {
        const db = yield* SqlClient.SqlClient;
        return yield* db.withTransaction(
          Effect.gen(function* () {
            yield* db`SELECT identity_admin_lock()`;
            const settings = yield* systemSettings(config);
            if (token === null && !settings.publicSignup)
              return yield* failure(400, "signup_unavailable");
            const [clash] =
              yield* db<{ id: string }>`SELECT id FROM user_accounts WHERE username=${username} FOR UPDATE`;
            const invite = token
              ? yield* identity.claimInvite(token, username)
              : null;
            // Invalid, expired, revoked, replayed or mismatched invites and a
            // taken username all answer the same way.
            if ((token !== null && !invite) || clash)
              return yield* failure(400, "signup_unavailable");
            // Public signup cannot take a username a live invite reserves.
            if (token === null && (yield* identity.signupUsernameReserved(username)))
              return yield* failure(400, "signup_unavailable");
            const id = randomUUID();
            const bootstrap = invite?.purpose === "bootstrap";
            // The first account needs the operator's bootstrap invite. A later account cannot use one.
            const needsBootstrap = !(yield* identity.hasDeploymentOwner());
            if (bootstrap !== needsBootstrap)
              return yield* failure(400, "signup_unavailable");
            const [account] = yield* db<{ global_role: identity.GlobalRole }>`INSERT INTO user_accounts (id,username,password_hash)
            VALUES (${id},${username},${hashed}) RETURNING global_role`;
            const role = roleFor(id, account!.global_role);
            yield* identity.insertRecovery(id, phrase, code);
            const legacy = invite?.legacy_tenant_id ?? null;
            if (invite?.purpose === "legacy" && legacy !== null) {
              const [workspace] = yield* db<{ owner_id: string }>`
              SELECT owner_id FROM workspaces WHERE tenant_id=${legacy} FOR UPDATE`;
              if (!workspace)
                return yield* failure(400, "signup_unavailable");
              const [claimed] =
                yield* db<{ user_id: string }>`SELECT user_id FROM user_workspaces WHERE tenant_id=${legacy}`;
              if (claimed) return yield* failure(409, "workspace_claimed");
              yield* identity.mapWorkspace(id, legacy, workspace.owner_id);
              yield* identity.adoptWorkspace(legacy, workspace.owner_id, deps.storageKey);
              yield* identity.audit("signup.legacy", { actor: id });
            } else {
              const tenant = randomUUID();
              const owner = randomUUID();
              // A random undisclosed token satisfies principals.token_hash; the
              // personal workspace is reachable only through the account session.
              yield* db`INSERT INTO principals (tenant_id,id,token_hash)
              VALUES (${tenant},${owner},${identity.tokenHex(opaqueToken())})`;
              yield* db`INSERT INTO workspaces (tenant_id,owner_id) VALUES (${tenant},${owner})`;
              yield* db`INSERT INTO user_workspaces (user_id,tenant_id,review_principal_id)
              VALUES (${id},${tenant},${reviewPrincipal(tenant, owner)})`;
              yield* identity.audit(bootstrap ? "bootstrap" : "signup", {
                actor: id,
              });
            }
            if (bootstrap)
              yield* db`DELETE FROM user_invites WHERE purpose='bootstrap'`;
            return { user: { id, username, role }, settings };
          }),
        );
      }),
    );
    const fresh = await run(identity.loginSession(created.user.id, hashed));
    res.setHeader("set-cookie", sessionCookie(config, fresh.token));
    return json(res, 201, {
      authenticated: true,
      user: created.user,
      publicSignup: created.settings.publicSignup,
      multiTenant: created.settings.multiTenant,
    });
  }
  async function passwordChange(req: IncomingMessage, res: ServerResponse) {
    const body = await bodyFields(req);
    const stepped = await stepUp(req, res, body.currentPassword);
    if (!stepped) return;
    if (!hasPermission(stepped.principal.role, "password.self")) throw failure(403, "forbidden");
    const next = identity.normalizePassword(body.newPassword);
    if (await identity.weakPasswordDenied(next, stepped.principal.username))
      throw failure(400, "weak_password");
    if (next === stepped.password) throw failure(400, "password_unchanged");
    const hashed = await hashPassword(next);
    // Sessions die with the credential in one transaction; no login is issued.
    const applied = await run(
      identity.applyPasswordChange(
        stepped.principal.id,
        stepped.stored,
        hashed,
      ),
    );
    if (!applied) throw failure(409, "credentials_changed");
    res.setHeader("set-cookie", clearedSessionCookie(config));
    await run(
      identity.audit("password.change", { actor: stepped.principal.id }),
    );
    return json(res, 200, { changed: true });
  }
  async function billing(req: IncomingMessage, res: ServerResponse) {
    const principal = await authenticate(req, false);
    if (!principal) return unauthorized(res);
    if (!hasPermission(principal.role, "billing.self")) throw failure(403, "forbidden");
    const { email } = await run(personalBilling(principal.id));
    return json(res, 200, { email });
  }
  async function billingChange(req: IncomingMessage, res: ServerResponse) {
    const body = await bodyFields(req);
    const stepped = await stepUp(req, res, body.currentPassword);
    if (!stepped) return;
    const { id } = stepped.principal;
    const digest = parseSessionCookie(req, config)!;
    const result = await run(Effect.gen(function* () {
      const db = yield* SqlClient.SqlClient;
      return yield* db.withTransaction(Effect.gen(function* () {
        const role = yield* identity.verifiedSessionRole(digest, id, stepped.stored);
        if (!role) return yield* failure(401, "invalid_credentials");
        if (!hasPermission(roleFor(id, role), "billing.self")) return yield* failure(403, "forbidden");
        const { scope } = yield* personalBilling(id);
        return yield* saveBillingContact(scope, body.email, id);
      }));
    }));
    return json(res, 200, result);
  }
  async function adminState(req: IncomingMessage, res: ServerResponse) {
    const principal = await authenticate(req, false);
    if (!principal) return unauthorized(res);
    if (!hasPermission(principal.role, "accounts.manage")) throw failure(403, "forbidden");
    const settings = await run(systemSettings(config));
    const [accounts, invites, organizations, profiles, connection] = await Promise.all([
      run(identity.listAccounts()),
      run(identity.listInvites()),
      settings.multiTenant ? run(identity.listOrganizations()) : Promise.resolve([]),
      run(inferenceProfiles),
      run(savedConnection),
    ]);
    // Safe metadata only: no mail data, no digest values, and invite tokens are
    // returned exactly once at creation.
    return json(res, 200, {
      accounts: accounts.map((row) => ({
        id: row.id,
        username: row.username,
        role: roleFor(row.id, row.role),
        primaryOwner: row.role === "superadmin",
        disabled: row.disabled,
      })),
      invites: invites.map((row) => ({
        id: row.id,
        username: row.bound_username,
        purpose: row.purpose,
        expiresAt: row.expires_at,
        status: row.status,
      })),
      // The organization list is omitted entirely when the mode is off.
      ...(settings.multiTenant ? { organizations } : {}),
      settings: {
        ...settings,
        inferenceProfiles: profiles,
        inferenceConnection: connection && publicConnection(connection),
      },
      multiTenant: settings.multiTenant,
    });
  }
  async function modelCatalog(req: IncomingMessage, res: ServerResponse) {
    const principal = await authenticate(req, false);
    if (!principal) return unauthorized(res);
    if (!hasPermission(principal.role, "inference.manage")) throw failure(403, "forbidden");
    const connection = await run(savedConnection);
    if (req.method === "POST") {
      const fields = await bodyFields(req);
      const models = await run(resolveEndpoint(fields, connection).pipe(Effect.flatMap(providerModels)), req.signal);
      return json(res, 200, { modelCount: models.length });
    }
    if (!connection) throw failure(409, "inference_connection_required");
    return json(res, 200, { models: await run(providerModels(connection)), protocol: connection.protocol, baseUrl: connection.baseUrl });
  }
  async function adminActions(req: IncomingMessage, res: ServerResponse) {
    const body = await bodyFields(req);
    const stepped = await stepUp(req, res, body.currentPassword);
    if (!stepped) return;
    const actor = stepped.principal;
    const action = body.action;
    const permission = typeof action === "string" && systemActionPermissions.get(action);
    if (!permission) throw failure(400, "unknown_action");
    if (!hasPermission(actor.role, permission)) throw failure(403, "forbidden");
    const digest = parseSessionCookie(req, config)!;
    // Serialize the live permission check and write with concurrent demotions.
    const result = await run(Effect.gen(function* () {
      const db = yield* SqlClient.SqlClient;
      return yield* db.withTransaction(Effect.gen(function* () {
        yield* db`SELECT identity_admin_lock()`;
        const role = yield* identity.verifiedSessionRole(digest, actor.id, stepped.stored);
        if (!role) return yield* failure(401, "invalid_credentials");
        if (!hasPermission(roleFor(actor.id, role), permission)) return yield* failure(403, "forbidden");
        switch (action) {
          case "invite.create":
            return yield* identity.mintInvite("instance", identity.usernameFor(body.username), actor.id);
          case "invite.revoke":
            return yield* identity.revokeInvite(identifier(body.id), actor.id);
          case "user.status":
            if (typeof body.disabled !== "boolean") return yield* failure(400, "invalid_option");
            return yield* identity.setStatus(identifier(body.userId), actor.id, body.disabled);
          case "org.create":
            if (!(yield* systemSettings(config)).multiTenant)
              return yield* failure(404, "organization_unavailable");
            return yield* createOrganization(label(body.name, 80), identifier(body.ownerUserId), actor.id);
          case "flag.set":
            return yield* setFeatureFlag(body.name, body.value, actor.id);
          case "inference.models":
            yield* writeConnection(body.models, "models");
            yield* identity.audit("inference.models.write", { actor: actor.id });
            return { saved: true };
          case "inference.connection":
          case "inference.configure":
            yield* writeConnection(body.connection, action === "inference.connection" ? "connection" : "all");
            yield* identity.audit("inference.connection.write", { actor: actor.id });
            return { configured: body.connection !== null };
          case "inference.select":
            return yield* setInferenceProfile(body.profile, actor.id);
          default:
            return yield* failure(400, "unknown_action");
        }
      }));
    }));
    return json(res, action === "invite.create" || action === "org.create" ? 201 : 200, result);
  }
  const routes: RouteMap = {
    GET: {
      "/api/account/session": session,
      "/api/account/billing": billing,
      "/api/admin/state": adminState,
      "/api/admin/inference/models": modelCatalog,
    },
    POST: {
      "/api/account/login": login,
      "/api/account/logout": logout,
      "/api/account/signup": signup,
      // The invite check carries a token, so it travels in a body like signup
      // does: never in a URL that outlives the request in a log or history.
      "/api/account/invite": invitePeek,
      "/api/account/password/change": passwordChange,
      "/api/account/billing": billingChange,
      "/api/admin/actions": adminActions,
      "/api/admin/inference/test": modelCatalog,
    },
  };
  return {
    routes,
    authenticate,
    stepUp,
    meter,
    throttled,
    json,
    // Managed key and recovery writes fence on the live session digest.
    sessionDigest: (req: IncomingMessage) => parseSessionCookie(req, config),
    cookie: (token: string) => sessionCookie(config, token),
    cleared: () => clearedSessionCookie(config),
  };
}
