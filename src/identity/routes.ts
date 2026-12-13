import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { Effect } from "effect";
import { SqlClient } from "effect/sql";
import type { IncomingMessage, ServerResponse } from "node:http";
import { failure, GatewayError } from "../errors.ts";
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
import { accountVault, insertVault, isOpaqueCredential, newOpaqueRecord, opaqueExchange, vaultFrame, vaultInput } from "./opaque.ts";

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
  const exchange = opaqueExchange(run, deps.storageKey);
  const sessionBinding = (req: IncomingMessage) => parseSessionCookie(req,config)?.toString("base64url") ?? "";
  // Credential metering commits in PostgreSQL before any Argon2 work, so a
  // throttled caller costs one indexed insert.
  const meter = (req: IncomingMessage, username?: string, category = "credential") => {
    const peer = peerAddress(req, config);
    const buckets = [
      { name: "g:" + category, limit: 1000 },
      { name: "p:" + category + ":" + peer, limit: 50 },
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
    const budget = typeof value === "object" ? await meter(req, undefined, "proof") : await meter(req, principal.username);
    if (!budget.allowed) {
      throttled(res, budget.retryAfter);
      return null;
    }
    const password =
      typeof value === "string" ? value.normalize("NFC") : "\u0000";
    const account = await run(identity.lookupAccount(principal.username));
    if (!account || account.disabled_at)
      throw failure(401, "invalid_credentials");
    const ok = isOpaqueCredential(account.password_hash)
      ? await exchange.finish(account.username, value, "step", sessionBinding(req) + "|" + req.url) === account.password_hash
      : await verifyPassword(password, account.password_hash).catch(() => false);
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
  async function opaqueStart(req: IncomingMessage, res: ServerResponse) {
    const body = await bodyFields(req);
    const username = identity.usernameFor(body.username);
    const budget = await meter(req, username);
    if (!budget.allowed) return throttled(res, budget.retryAfter);
    if (body.purpose === "registration")
      return json(res, 200, await exchange.registration(username, body.registrationRequest));
    const purpose = body.purpose;
    if (purpose !== "register" && purpose !== "login" && purpose !== "step")
      throw failure(400, "invalid_request");
    if (purpose === "register") {
      // Prove the proposed record before enrollment. Authorization to create
      // or replace this credential is checked independently at final commit.
      const target = body.target;
      if (
        target !== "/api/account/signup" &&
        target !== "/api/account/password/reset" &&
        target !== "/api/account/password/change" &&
        target !== "/api/account/vault/transfer"
      )
        throw failure(400, "invalid_request");
      let binding = target;
      if (target === "/api/account/password/change" || target === "/api/account/vault/transfer") {
        const actor = await authenticate(req);
        if (actor?.username !== username) return unauthorized(res);
        binding = sessionBinding(req) + "|" + target;
      }
      return json(
        res,
        200,
        await exchange.begin(
          username,
          body.startLoginRequest,
          purpose,
          binding,
          newOpaqueRecord(body.registrationRecord),
        ),
      );
    }
    let binding = "";
    if (purpose === "step") {
      const actor = await authenticate(req);
      if (!actor || actor.username !== username) return unauthorized(res);
      if (
        typeof body.target !== "string" ||
        !body.target.startsWith("/api/") ||
        body.target.length > 180
      )
        throw failure(400, "invalid_request");
      binding = sessionBinding(req) + "|" + body.target;
    }
    const account = await run(identity.lookupAccount(username));
    return json(
      res,
      200,
      await exchange.begin(
        username,
        body.startLoginRequest,
        purpose,
        binding,
        account && !account.disabled_at ? account.password_hash : null,
        { bucket: `u:${peerAddress(req, config)}|${username}`, window: budget.windowStart },
      ),
    );
  }
  async function vault(req: IncomingMessage, res: ServerResponse) {
    const actor = await authenticate(req);
    if (!actor) return unauthorized(res);
    const row = await run(accountVault(actor.id));
    const lease = createHmac("sha256", deps.storageKey)
      .update("semality/vault/device/v1/" + sessionBinding(req))
      .digest("base64url");
    const account = await run(identity.lookupAccount(actor.username));
    json(res, 200, {
      username: actor.username,
      enrolled: !!account && isOpaqueCredential(account.password_hash),
      vault: row,
      lease,
    });
  }

  async function unlockVault(req: IncomingMessage, res: ServerResponse) {
    const body = await bodyFields(req);
    const stepped = await stepUp(req, res, body.currentPassword);
    if (!stepped) return;
    if (!isOpaqueCredential(stepped.stored)) throw failure(409, "legacy_unlock_required");
    return vault(req, res);
  }

  async function restoreVault(req: IncomingMessage, res: ServerResponse) {
    const body = await bodyFields(req);
    const stepped = await stepUp(req, res, body.currentPassword);
    if (!stepped) return;
    const passwordWrap = vaultFrame(body.passwordWrap);
    const updated = await run(
      Effect.gen(function* () {
        const db = yield* SqlClient.SqlClient;
        return yield* db.withTransaction(
          Effect.gen(function* () {
            const digest = parseSessionCookie(req, config)!;
            yield* db`SELECT id FROM user_accounts WHERE id=${stepped.principal.id} FOR UPDATE`;
            if (!(yield* identity.verifiedSessionRole(digest, stepped.principal.id, stepped.stored)))
              return yield* failure(401, "invalid_credentials");
            return yield* db`UPDATE account_vaults SET password_wrap=${passwordWrap},revision=revision+1
          WHERE user_id=${stepped.principal.id} AND vault_id::text=${String(body.vaultId)} AND revision::text=${String(body.revision)}
            AND password_wrap IS NULL RETURNING user_id`;
          }),
        );
      }),
    );
    if (!updated.length) throw failure(409, "recovery_changed");
    json(res, 200, { restored: true });
  }

  async function transfer(req: IncomingMessage, res: ServerResponse) {
    const body = await bodyFields(req);
    const stepped = await stepUp(req, res, body.currentPassword);
    if (!stepped) return;
    const id = stepped.principal.id;
    const initial = !isOpaqueCredential(stepped.stored);
    const next = initial
      ? await exchange.finish(
          stepped.principal.username,
          body.registrationProof,
          "register",
          sessionBinding(req) + "|/api/account/vault/transfer",
        )
      : stepped.stored;
    const proposed = initial ? vaultInput(body.vault) : null;
    const digest = parseSessionCookie(req, config)!;
    const frame = body.recipientWrap;
    if (!initial && frame === undefined) throw failure(400, "invalid_vault");
    if (frame !== undefined && (typeof frame !== "string" || !/^[A-Za-z0-9_-]{500,16000}$/.test(frame)))
      throw failure(400, "invalid_vault");
    const fresh = await run(
      Effect.gen(function* () {
        const db = yield* SqlClient.SqlClient;
        return yield* db.withTransaction(
          Effect.gen(function* () {
            yield* db`SELECT id FROM user_accounts WHERE id=${id} FOR UPDATE`;
            if (!(yield* identity.verifiedSessionRole(digest, id, stepped.stored)))
              return yield* failure(401, "invalid_credentials");
            const profile = yield* identity.managedKey(digest);
            if (frame !== undefined && (!profile.key || body.keyId !== profile.key.keyId))
              return yield* failure(409, "recovery_changed");
            if (initial) {
              if (profile.key && !frame) return yield* failure(409, "legacy_unlock_required");
              const kit = yield* identity.recoveryRow(id);
              const digestValue = identity.digestBytes(body.phraseDigest);
              if (!kit?.phrase_digest || !timingSafeEqual(kit.phrase_digest, digestValue))
                return yield* failure(409, "recovery_changed");
              if (!(yield* identity.casPassword(id, stepped.stored, next)))
                return yield* failure(409, "credentials_changed");
              yield* insertVault(id, proposed!);
            }
            if (frame !== undefined) {
              const updated =
                yield* db`UPDATE account_vaults SET recipient_id=${String(body.keyId)},recipient_wrap=${String(frame)},
            revision=revision+1 WHERE user_id=${id} AND recipient_id IS NULL AND revision=${String(initial ? "1" : body.revision)} RETURNING user_id`;
              if (!updated.length) return yield* failure(409, "recovery_changed");
            }
            if (initial) {
              yield* identity.dropSessions(id);
              return yield* identity.loginSession(id, next);
            }
            return null;
          }),
        );
      }),
    );
    if (fresh) res.setHeader("set-cookie", sessionCookie(config, fresh.token));
    json(res, 200, { transferred: true });
  }

  async function login(req: IncomingMessage, res: ServerResponse) {
    const body = await bodyFields(req);
    const username = identity.usernameFor(body.username);
    const budget =
      body.loginProof === undefined ? await meter(req, username) : await meter(req, undefined, "proof");
    if (!budget.allowed) return throttled(res, budget.retryAfter);
    const account = await run(identity.lookupAccount(username));
    const stored = account?.password_hash ?? config.dummyHash;
    const proved = body.loginProof !== undefined;
    const password = proved ? "" : identity.normalizePassword(body.password);
    const matches = proved
      ? (await exchange.finish(username, body.loginProof, "login", "").catch(error => {
          if (error instanceof GatewayError && error.code === "invalid_credentials") return null;
          throw error;
        })) === stored
      : (await verifyPassword(password, isOpaqueCredential(stored) ? config.dummyHash : stored).catch(
          () => false,
        )) && !isOpaqueCredential(stored);
    // Every authentication failure is the same answer, so existence never leaks.
    if (!account || !matches || account.disabled_at) {
      await run(identity.audit("login.failure"));
      throw failure(401, "invalid_credentials");
    }
    // Lock and recheck the account before issuing the session, so a concurrent
    // reset cannot be resurrected into a live cookie.
    const created = await run(identity.loginSession(account.id, stored));
    if (!proved && (await needsRehash(stored).catch(() => false))) {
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
    const budget = body.registrationProof === undefined ? await meter(req, username) : await meter(req, undefined, "proof");
    if (!budget.allowed) return throttled(res, budget.retryAfter);
    const enrolled = body.registrationProof !== undefined;
    const password = enrolled ? "" : identity.normalizePassword(body.password);
    if (!enrolled && await identity.weakPasswordDenied(password, username))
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
    const hashed = enrolled ? await exchange.finish(username,body.registrationProof,"register","/api/account/signup") : await hashPassword(password);
    const vault = enrolled ? vaultInput(body.vault) : null;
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
            if (vault) yield* insertVault(id,vault);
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
    const enrolled = isOpaqueCredential(stepped.stored);
    const next = enrolled ? "" : identity.normalizePassword(body.newPassword);
    if (!enrolled && (await identity.weakPasswordDenied(next, stepped.principal.username)))
      throw failure(400, "weak_password");
    if (!enrolled && next === stepped.password) throw failure(400, "password_unchanged");
    const hashed = enrolled
      ? await exchange.finish(
          stepped.principal.username,
          body.registrationProof,
          "register",
          sessionBinding(req) + "|/api/account/password/change",
        )
      : await hashPassword(next);
    const newWrap = enrolled ? vaultFrame(body.passwordWrap) : null;
    // Sessions die with the credential in one transaction; no login is issued.
    const applied = await run(
      Effect.gen(function* () {
        const db = yield* SqlClient.SqlClient;
        return yield* db.withTransaction(
          Effect.gen(function* () {
            if (!(yield* identity.applyPasswordChange(stepped.principal.id, stepped.stored, hashed)))
              return false;
            if (newWrap) {
              const updated =
                yield* db`UPDATE account_vaults SET password_wrap=${newWrap},revision=revision+1
              WHERE user_id=${stepped.principal.id} AND revision=${String(body.revision)} AND vault_id::text=${String(body.vaultId)} RETURNING user_id`;
              if (!updated.length) return yield* failure(409, "recovery_changed");
            }
            return true;
          }),
        );
      }),
    );
    if (!applied) throw failure(409, "credentials_changed");
    res.setHeader("set-cookie", clearedSessionCookie(config));
    await run(identity.audit("password.change", { actor: stepped.principal.id }));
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
      "/api/account/vault": vault,
      "/api/account/billing": billing,
      "/api/admin/state": adminState,
      "/api/admin/inference/models": modelCatalog,
    },
    POST: {
      "/api/account/login": login,
      "/api/account/opaque/start": opaqueStart,
      "/api/account/vault/transfer": transfer,
      "/api/account/vault/restore": restoreVault,
      "/api/account/vault/unlock": unlockVault,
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
    exchange,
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
