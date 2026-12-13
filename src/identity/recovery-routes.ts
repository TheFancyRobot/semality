import { accountVault, isOpaqueCredential, type opaqueExchange, vaultFrame } from "./opaque.ts";
import { Effect } from "effect";
import { SqlClient } from "effect/sql";
import { hybridEnrollmentEnabled, beginHybrid, finishHybrid, hybridProfile } from "./hybrid-review.ts";
import { userPasskeys } from "./passkeys.ts";
import { failure } from "../errors.ts";
import { readBody } from "../http.ts";
import { verifiedKeyId, verifiedRecoveryWrap } from "../review-keys.ts";
import { constantTimeEquals, hashPassword, type IdentityConfig } from "./auth.ts";
import * as identity from "./store.ts";
import type { Handler, Principal, RouteMap, Runner, StepUp } from "./routes.ts";

const json = (res: Parameters<Handler>[1], status: number, data: unknown) => {
  res
    .writeHead(status, { "content-type": "application/json; charset=utf-8" })
    .end(JSON.stringify(data));
};
const fields = async (req: Parameters<Handler>[0]) => {
  const value = await readBody(req);
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw failure(400, "invalid_request");
  return value as Record<string, unknown>;
};
const text = (value: unknown, max = 4096) => {
  if (typeof value !== "string" || !value.length || value.length > max)
    throw failure(400, "invalid_request");
  return value;
};
const decimal = (value: unknown) => {
  if (typeof value !== "string" || !/^\d{1,19}$/.test(value))
    throw failure(400, "invalid_version");
  return value;
};
// Account control and authorization are never decryption capability: a reset
// touches the password and its own factor only, and never a review wrap.
export function createRecoveryRoutes(deps: {
  run: Runner;
  exchange: ReturnType<typeof opaqueExchange>;
  config: IdentityConfig;
  authenticate: (req: Parameters<Handler>[0], touch?: boolean) => Promise<Principal | null>;
  stepUp: (
    req: Parameters<Handler>[0],
    res: Parameters<Handler>[1],
    value: unknown,
  ) => Promise<StepUp | null>;
  meter: (req: Parameters<Handler>[0], username?: string) => Promise<{ allowed: boolean; retryAfter: number }>;
  sessionDigest: (req: Parameters<Handler>[0]) => Buffer | null;
}) {
  const { run, config } = deps;
  // Constant-time comparison against the stored digest, before any password work.
  const matches = (stored: Buffer | null, proof: Buffer) =>
    stored !== null && constantTimeEquals(stored, proof);
  async function passwordReset(req: Parameters<Handler>[0], res: Parameters<Handler>[1]) {
    const body = await fields(req);
    const username = identity.usernameFor(body.username);
    const method = body.method;
    if (method !== "phrase" && method !== "code") throw failure(400, "invalid_option");
    const budget = await deps.meter(req, username);
    if (!budget.allowed) {
      res.setHeader("retry-after", String(budget.retryAfter));
      return json(res, 429, { code: "rate_limited" });
    }
    // Both factors are compared as their stored namespaced digest: the phrase
    // method sends the derived account-reset output, the code method sends the
    // password-only code itself. Neither is accepted for the other.
    const expected =
      method === "phrase"
        ? identity.sha256(
            Buffer.concat([
              Buffer.from("semality/account-reset/v1:", "utf8"),
              identity.digestBytes(body.proof),
            ]),
          )
        : resetCodeDigests(body.proof);
    const account = await run(identity.lookupAccount(username));
    const kit = account ? await run(identity.recoveryRow(account.id)) : null;
    const stored =
      kit === null || kit === undefined
        ? null
        : method === "phrase"
          ? kit.phrase_digest
          : kit.reset_code_digest;
    // Unknown user, missing factor, disabled account, consumed or replayed
    // credential: one indistinguishable answer.
    const valid = Array.isArray(expected)
      ? expected.map(digest => matches(stored,digest)).includes(true)
      : matches(stored,expected);
    if (!account || account.disabled_at || !valid) {
      await run(identity.audit("recovery.failure"));
      throw failure(401, "invalid_recovery");
    }
    const version = Number(kit!.version);
    // Hashing runs outside the lock; the mutation re-checks the digest under it.
    const enrolled = isOpaqueCredential(account.password_hash);
    if (body.prepare === true) {
      const vault = enrolled && method === "phrase" ? await run(accountVault(account.id)) : null;
      return json(res, 200, {
        enrolled,
        vault: vault && {
          vault_id: vault.vault_id,
          recovery_wrap: vault.recovery_wrap,
          revision: vault.revision,
        },
      });
    }
    let hashed: string;
    if (enrolled) {
      hashed = await deps.exchange.finish(
        username,
        body.registrationProof,
        "register",
        "/api/account/password/reset",
      );
    } else {
      const next = identity.normalizePassword(body.newPassword);
      if (await identity.weakPasswordDenied(next, username)) throw failure(400, "weak_password");
      hashed = await hashPassword(next);
    }
    const nextWrap = enrolled && method === "phrase" ? vaultFrame(body.passwordWrap) : null;
    const applied = await run(
      Effect.gen(function* () {
        const db = yield* SqlClient.SqlClient;
        return yield* db.withTransaction(
          Effect.gen(function* () {
            const [current] = yield* db`SELECT id FROM user_accounts WHERE id=${account.id}
          AND password_hash=${account.password_hash} AND disabled_at IS NULL FOR UPDATE`;
            if (!current || !(yield* identity.applyPasswordReset(account.id, method, hashed, version, stored!)))
              return false;
            if (enrolled) {
              const updated =
                yield* db`UPDATE account_vaults SET password_wrap=${nextWrap},revision=revision+1
            WHERE user_id=${account.id} AND (${method === "code"} OR (revision::text=${String(body.revision)}
            AND vault_id::text=${String(body.vaultId)})) RETURNING user_id`;
              if (!updated.length) return yield* failure(409, "recovery_changed");
            }
            return true;
          }),
        );
      }),
    );
    if (!applied) throw failure(401, "invalid_recovery");
    await run(identity.audit("password.reset", { actor: account.id }));
    const after = await run(identity.recoveryProfile(account.id));
    return json(res, 200, {
      reset: true,
      ...(enrolled ? {enrolled: true} : {}),
      // Only the used login factor was consumed: the same phrase still opens the
      // local data wrap until the user rotates it.
      dataRecoveryAvailable: after.recoverable,
      consumedMethod: method,
    });
  }
  // Include the current public key ID because a new recipient can reuse a wrap version.
  async function recoveryState(req: Parameters<Handler>[0], res: Parameters<Handler>[1]) {
    const principal = await deps.authenticate(req, true);
    if (!principal) throw failure(401, "account_session_required");
    const status = await run(identity.recoveryStatus(principal.id));
    const review = await run(identity.recoveryProfile(principal.id));
    const vault = await run(accountVault(principal.id));
    return json(res, 200, {
      ...(vault ? {
        opaqueEnrolled: true,
        needsRecipientTransfer: !!vault.password_wrap && review.hasKey && !vault.recipient_id,
        needsVaultRecovery: vault.password_wrap === null,
      } : {}),
      passkeys: await run(userPasskeys(principal.id, config.origin.hostname)),
      phraseResetAvailable: status?.phrase === true,
      passwordCodeAvailable: status?.code === true,
      reviewKeyRecoverable: review.recoverable,
      kitVersion: status?.version ?? "1",
      reviewKeyId: review.keyId,
      wrapVersion: review.wrapVersion,
      hasReviewKey: review.hasKey,
      ...(vault?.password_wrap && vault.recipient_id && hybridEnrollmentEnabled() && { hybridAvailable: true }),
    });
  }
  // The account's own ciphertext for recovery: independent of a temporary review
  // grant loss, and never any review content.
  async function reviewKey(req: Parameters<Handler>[0], res: Parameters<Handler>[1]) {
    const principal = await deps.authenticate(req, true);
    if (!principal) throw failure(401, "account_session_required");
    const digest = deps.sessionDigest(req);
    if (!digest) throw failure(401, "invalid_session");
    const profile = await run(identity.managedKey(digest));
    const vault = await run(accountVault(principal.id));
    return json(res, 200, {
      ...(vault ? {passwordUnlock: !!vault.password_wrap && (!profile.key || vault.recipient_id === profile.key.keyId)} : {}),
      unlockPasskeys: (await run(userPasskeys(principal.id, config.origin.hostname))).filter(k => k.key_id && k.key_id === profile.keyId).map(k => k.id),
      tenant: profile.tenant,
      recipient: profile.recipient,
      key: profile.key,
      ...await run(hybridProfile(digest)),
      recoveryWrap: profile.recoveryWrap,
      kitVersion: profile.kitVersion,
    });
  }
  // Restoration of the normal wrap, or a first recovery wrap on an existing key.
  async function submitReviewKey(req: Parameters<Handler>[0], res: Parameters<Handler>[1]) {
    const body = await fields(req);
    const stepped = await deps.stepUp(req, res, body.currentPassword);
    if (!stepped) return;
    const digest = deps.sessionDigest(req);
    if (!digest) throw failure(401, "invalid_session");
    const kitVersion = decimal(body.kitVersion);
    const wrapVersion = decimal(body.wrapVersion);
    const keyId = text(body.keyId, 128);
    const wrappedPrivateKey =
      body.wrappedPrivateKey === undefined ? null : text(body.wrappedPrivateKey, 8192);
    const recoveryWrap =
      body.recoveryWrap === undefined ? null : text(body.recoveryWrap, 32768);
    if (wrappedPrivateKey === null && recoveryWrap === null)
      throw failure(400, "wrap_required");
    const current = await run(identity.managedKey(digest));
    if (!current.key || current.key.keyId !== keyId)
      throw failure(409, "recovery_changed");
    if (current.kitVersion !== kitVersion)
      throw failure(409, "recovery_changed");
    if (wrappedPrivateKey !== null) {
      const verified = await run(
        verifiedKeyId({
          publicKey: current.key!.publicKey as never,
          wrappedPrivateKey,
        }),
      );
      if (verified !== keyId) throw failure(400, "invalid_review_key");
    }
    if (recoveryWrap) {
      const phrase =
        body.phraseDigest === undefined ? null : identity.digestBytes(body.phraseDigest);
      // Any recovery enrollment must prove the active kit.
      if (!phrase) throw failure(400, "invalid_digest");
      const kit = await run(identity.recoveryRow(stepped.principal.id));
      if (!kit?.phrase_digest || !constantTimeEquals(kit.phrase_digest, phrase))
        throw failure(409, "recovery_changed");
      await run(
        verifiedRecoveryWrap(recoveryWrap, {
          keyId,
          tenant: current.tenant,
          recipient: current.recipient,
          kitVersion,
        }),
      );
    }
    // Null fields are omitted so the definer's `change ? 'x'` tests only see
    // values the caller actually sent.
    const written = await run(
      identity.writeManagedKey(digest, {
        op: "rewrap",
        keyId,
        wrapVersion,
        kitVersion,
        ...(wrappedPrivateKey === null ? {} : { wrappedPrivateKey }),
        ...(recoveryWrap === null ? {} : { recoveryWrap }),
        ...(body.phraseDigest === undefined
          ? {}
          : { phraseDigest: identity.digestBytes(body.phraseDigest).toString("base64url") }),
      }),
    );
    return json(res, 200, { wrapVersion: written.wrapVersion });
  }
  async function recoveryKit(req: Parameters<Handler>[0], res: Parameters<Handler>[1]) {
    const body = await fields(req);
    const stepped = await deps.stepUp(req, res, body.currentPassword);
    if (!stepped) return;
    const expectVersion = Number(decimal(body.version));
    const phrase =
      body.phraseDigest === undefined ? null : identity.digestBytes(body.phraseDigest);
    const code =
      body.resetCodeDigest === undefined ? null : identity.digestBytes(body.resetCodeDigest);
    if (phrase === null && code === null)
      throw failure(400, "recovery_method_required");
    const keyId = body.keyId === undefined ? null : text(body.keyId, 128);
    const wrapVersion =
      body.wrapVersion === undefined ? null : decimal(body.wrapVersion);
    const recoveryWrap =
      body.recoveryWrap === undefined ? null : text(body.recoveryWrap, 32768);
    const userId = stepped.principal.id;
    const mapping = await run(identity.workspaceMapping(userId));
    if (!mapping) throw failure(404, "workspace_unavailable");
    const existing = await run(identity.recoveryProfile(userId));
    // No review key yet: unexpected key fields are refused rather than stored.
    if (!existing.hasKey && (keyId || wrapVersion || recoveryWrap))
      throw failure(400, "invalid_request");
    if (keyId && existing.keyId !== keyId)
      throw failure(409, "recovery_changed");
    // A recovery wrap only ever accompanies a whole-phrase rotation; first-time
    // enrollment on a pre-existing key goes through the review-key endpoint.
    if (recoveryWrap && phrase === null) throw failure(400, "invalid_request");
    // Rotating the phrase while a key exists requires its new wrap up front.
    if (phrase !== null && existing.hasKey && !recoveryWrap)
      throw failure(400, "wrap_required");
    if (recoveryWrap) {
      if (!keyId || !wrapVersion) throw failure(400, "invalid_request");
      if (wrapVersion !== existing.wrapVersion)
        throw failure(409, "recovery_changed");
      await run(
        verifiedRecoveryWrap(recoveryWrap, {
          keyId,
          tenant: mapping.tenant,
          recipient: mapping.review_principal,
          kitVersion: String(expectVersion + 1),
        }),
      );
    }
    const vaultRecovery =
      phrase && isOpaqueCredential(stepped.stored) ? vaultFrame(body.vaultRecoveryWrap) : null;
    const version = await run(
      Effect.gen(function* () {
        const db = yield* SqlClient.SqlClient;
        return yield* db.withTransaction(
          Effect.gen(function* () {
            const digest = deps.sessionDigest(req);
            yield* db`SELECT id FROM user_accounts WHERE id=${userId} FOR UPDATE`;
            if (!digest || !(yield* identity.verifiedSessionRole(digest, userId, stepped.stored)))
              return yield* failure(401, "invalid_credentials");
            if (!(yield* identity.recoveryRow(userId))) {
              if (expectVersion !== 1) return yield* failure(409, "recovery_changed");
              yield* db`INSERT INTO user_recovery(user_id,version,phrase_digest,reset_code_digest)
            VALUES(${userId},1,${phrase},${code})`;
              if (!recoveryWrap) return "1";
            }
            if (vaultRecovery) {
              const updated =
                yield* db`UPDATE account_vaults SET recovery_wrap=${vaultRecovery},revision=revision+1
            WHERE user_id=${userId} AND vault_id::text=${String(body.vaultId)} AND revision::text=${String(body.vaultRevision)} RETURNING user_id`;
              if (!updated.length) return yield* failure(409, "recovery_changed");
            }
            if (recoveryWrap) {
              // Version bump, proof rotation and the re-wrapped recovery wrap commit in
              // one definer transaction, so a stale version changes nothing partially.
              const digest = deps.sessionDigest(req);
              if (!digest) throw failure(401, "invalid_session");
              const written = yield* identity.writeManagedKey(digest, {
                op: "rotate_kit",
                keyId,
                wrapVersion,
                kitVersion: String(expectVersion),
                phraseDigest: body.phraseDigest,
                recoveryWrap,
                ...(body.wrappedPrivateKey === undefined
                  ? {}
                  : { wrappedPrivateKey: text(body.wrappedPrivateKey, 8192) }),
              });
              return written.kitVersion !== undefined ? written.kitVersion : String(expectVersion + 1);
            } else {
              const written = yield* identity.writeRecovery(userId, {
                expectVersion,
                ...(phrase === null ? {} : { phrase }),
                ...(code === null ? {} : { code }),
              });
              return written.version;
            }
          }),
        );
      }),
    );
    await run(identity.audit("recovery.kit", { actor: userId }));
    return json(res, 200, { version });
  }
  const hybridHandler = (handler: typeof beginHybrid | typeof finishHybrid): Handler => async (req, res) => {
    const principal = await deps.authenticate(req, true);
    const session = deps.sessionDigest(req);
    if (!principal || !session) throw failure(401, "account_session_required");
    return json(res, 200, await handler(run, session, await fields(req)));
  };
  const routes: RouteMap = {
    GET: {
      "/api/account/recovery": recoveryState,
      "/api/account/recovery/review-key": reviewKey,
    },
    POST: {
      "/api/account/recovery/hybrid/begin": hybridHandler(beginHybrid),
      "/api/account/recovery/hybrid/finish": hybridHandler(finishHybrid),
      "/api/account/password/reset": passwordReset,
      "/api/account/recovery/review-key": submitReviewKey,
      "/api/account/recovery/kit": recoveryKit,
    },
  };
  return routes;
}
const resetCodeDigests = (value: unknown) => {
  const raw = text(value, 80);
  if (!raw.startsWith("smr1_")) throw failure(400, "invalid_recovery_code");
  const secret = identity.digestBytes(raw.slice("smr1_".length));
  const namespace = Buffer.from("semality/password-code/v1:");
  // Older dashboard builds re-encoded the decimal string representation of a
  // Uint8Array. Accept those saved 256-bit codes with the same one-time semantics.
  const previousNamespace = Buffer.from(Array.from(namespace).join(","));
  return [namespace, previousNamespace].map(prefix =>
    identity.sha256(Buffer.concat([prefix,secret])));
};
