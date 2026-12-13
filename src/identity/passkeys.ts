import { isIP } from "node:net";
import { Effect } from "effect";
import { SqlClient } from "effect/sql";
import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
  type AuthenticationResponseJSON,
  type RegistrationResponseJSON,
} from "@simplewebauthn/server";
import { failure } from "../errors.ts";
import { accountVault, vaultFrame } from "./opaque.ts";
import { verifiedRecoveryWrap } from "../review-keys.ts";
import {
  opaqueToken,
  parseSessionCookie,
  sessionCookie,
  sha256Digest,
  type IdentityConfig,
} from "./auth.ts";
import {
  bodyFields,
  type Handler,
  type RouteMap,
  type Runner,
  type createIdentityRoutes,
} from "./routes.ts";
import {
  audit,
  deleteSession,
  loginSession,
  managedKey,
  resolveSession,
  verifiedSessionRole,
} from "./store.ts";

export const passkeyOrigin = (origin: URL) =>
  (origin.protocol === "https:" || origin.hostname === "localhost") &&
  !isIP(origin.hostname) &&
  !origin.hostname.includes(":");

export const userPasskeys = (user: string, rp: string) =>
  Effect.gen(function* () {
    const db = yield* SqlClient.SqlClient;
    return yield* db<{ id: string; created: string; key_id: string | null }>`
    SELECT p.id,p.created_at::text AS created, CASE WHEN v.recipient_id IS NULL OR
      (v.password_wrap IS NOT NULL AND starts_with(p.review_wrap, 'vault1.' || v.vault_id::text || '.')) THEN r.key_id END AS key_id
    FROM account_passkeys p LEFT JOIN account_vaults v ON v.user_id=p.user_id
    LEFT JOIN public.recovery_key_status(${user}::uuid) r ON r.key_id=p.review_key_id
    WHERE p.user_id=${user} AND p.rp_id=${rp} ORDER BY p.created_at`;
  });

const invalid = () => failure(401, "invalid_passkey");
const validID = (id: unknown): id is string =>
  typeof id === "string" && /^[A-Za-z0-9_-]{1,1366}$/.test(id);

export function passkeyRoutes(
  run: Runner,
  config: IdentityConfig,
  auth: ReturnType<typeof createIdentityRoutes>,
): RouteMap {
  const rp = config.origin.hostname;
  const origin = config.origin.origin;
  const ceremonyCookie = {
    cookie: config.secure ? "__Host-semality_ceremony" : "semality_local_ceremony",
    secure: config.secure,
  };
  const options: Handler = async (req, res) => {
    const body = await bodyFields(req);
    const purpose = body.purpose;
    if (
      !passkeyOrigin(config.origin) ||
      !["login", "register", "unlock"].includes(String(purpose))
    )
      throw failure(400, "passkey_unavailable");
    let session: Buffer | null = null;
    let keys: readonly { id: string; key_id: string | null }[] = [];
    let principal;
    if (purpose === "register") {
      const step = await auth.stepUp(req, res, body.currentPassword);
      if (!step) return;
      principal = step.principal;
    } else {
      const budget = await auth.meter(req);
      if (!budget.allowed) return auth.throttled(res, budget.retryAfter);
      if (purpose === "unlock") principal = await auth.authenticate(req);
    }
    if (purpose !== "login") {
      session = parseSessionCookie(req, config);
      if (!session || !principal)
        throw failure(401, "account_session_required");
      keys = await run(userPasskeys(principal.id, rp));
    }
    const args =
      purpose === "register" && principal
        ? await generateRegistrationOptions({
            rpName: "Semality",
            rpID: rp,
            userName: principal.username,
            userID: Buffer.from(principal.id),
            attestationType: "none",
            authenticatorSelection: {
              residentKey: "required",
              userVerification: "required",
            },
            excludeCredentials: keys.map(({ id }) => ({ id })),
          })
        : await generateAuthenticationOptions({
            rpID: rp,
            userVerification: "required",
            ...(purpose === "unlock"
              ? {
                  allowCredentials: keys
                    .filter((k) => (body.id ? k.id === body.id : !!k.key_id))
                    .map(({ id }) => ({ id })),
                }
              : {}),
          });
    if (
      purpose === "unlock" &&
      "allowCredentials" in args &&
      !args.allowCredentials?.length
    )
      throw failure(409, "passkey_unlock_unavailable");
    const token = opaqueToken();
    await run(
      Effect.gen(function* () {
        const db = yield* SqlClient.SqlClient;
        yield* db`DELETE FROM passkey_challenges WHERE expires_at<=now()`;
        yield* db`INSERT INTO passkey_challenges(digest,challenge,purpose,origin,session_digest)
        VALUES (${sha256Digest(token)},${args.challenge},${String(purpose)},${origin},${session})`;
      }),
    );
    res.setHeader("set-cookie", sessionCookie(ceremonyCookie, token, 300));
    auth.json(res, 200, args);
  };
  const finish: Handler = async (req, res) => {
    const body = await bodyFields(req);
    const digest = parseSessionCookie(req, ceremonyCookie);
    if (!digest) throw invalid();
    const session = parseSessionCookie(req, config);
    const [challenge] = await run(
      Effect.gen(function* () {
        const db = yield* SqlClient.SqlClient;
        return yield* db<{
          challenge: string;
          purpose: string;
        }>`DELETE FROM passkey_challenges
        WHERE digest=${digest} AND expires_at>now() AND origin=${origin}
        AND (purpose='login' OR session_digest=${session}) RETURNING challenge,purpose`;
      }),
    );
    res.setHeader("set-cookie", sessionCookie(ceremonyCookie, "", 0));
    if (!challenge) throw invalid();
    const response = body.credential as
      RegistrationResponseJSON | AuthenticationResponseJSON | undefined;
    if (!response || !validID(response.id) || response.rawId !== response.id)
      throw invalid();
    const principal =
      challenge.purpose !== "login" ? await auth.authenticate(req) : null;
    if (challenge.purpose !== "login" && !principal) throw invalid();
    const checks = {
      expectedChallenge: challenge.challenge,
      expectedRPID: rp,
      expectedOrigin: origin,
      requireUserVerification: true,
    };
    if (challenge.purpose === "register" && principal && session) {
      const result = await verifyRegistrationResponse({
        ...checks,
        response: response as RegistrationResponseJSON,
      }).catch(() => null);
      if (!result?.verified || !result.registrationInfo) throw invalid();
      const { credential } = result.registrationInfo;
      if (credential.id !== response.id) throw invalid();
      await run(
        Effect.gen(function* () {
          const db = yield* SqlClient.SqlClient;
          return yield* db.withTransaction(Effect.gen(function* () {
            const rows = yield* db`INSERT INTO account_passkeys(id,rp_id,user_id,public_key,counter)
              SELECT ${credential.id},${rp},a.id,${Buffer.from(credential.publicKey)},${credential.counter}
              FROM user_sessions s JOIN user_accounts a ON a.id=s.user_id WHERE s.digest=${session}
              AND a.id=${principal.id} AND a.disabled_at IS NULL AND s.expires_at>now()
              AND s.last_seen_at>now()-interval '30 minutes' FOR UPDATE OF a,s
              ON CONFLICT DO NOTHING RETURNING id`;
            if (!rows.length) return yield* invalid();
            yield* audit("passkey.register", { actor: principal.id });
          }));
        }),
      );
      return auth.json(res, 201, { id: credential.id });
    }
    const [stored] = await run(
      Effect.gen(function* () {
        const db = yield* SqlClient.SqlClient;
        return yield* db<{
          user_id: string;
          public_key: Uint8Array;
          counter: string;
          password_hash: string;
        }>`
        SELECT k.user_id,k.public_key,k.counter::text,a.password_hash FROM account_passkeys k
        JOIN user_accounts a ON a.id=k.user_id WHERE k.id=${response.id} AND rp_id=${rp} AND a.disabled_at IS NULL`;
      }),
    );
    const assertion = response as AuthenticationResponseJSON;
    const handle = assertion.response?.userHandle;
    if (
      !stored ||
      (principal && stored.user_id !== principal.id) ||
      ((handle || challenge.purpose === "login") &&
        handle !== Buffer.from(stored.user_id).toString("base64url"))
    )
      throw invalid();
    const result = await verifyAuthenticationResponse({
      ...checks,
      response: assertion,
      credential: {
        id: response.id,
        publicKey: new Uint8Array(stored.public_key),
        counter: Number(stored.counter),
      },
    }).catch(() => null);
    if (!result?.verified) throw invalid();
    const wrap = body.reviewWrap;
    const out = await run(
      Effect.gen(function* () {
        const db = yield* SqlClient.SqlClient;
        return yield* db.withTransaction(
          Effect.gen(function* () {
            // Account first, as in password reset and passkey removal.
            const [active] =
              yield* db`SELECT id FROM user_accounts WHERE id=${stored.user_id}
          AND password_hash=${stored.password_hash} AND disabled_at IS NULL FOR UPDATE`;
            if (!active) return yield* invalid();
            if (
              challenge.purpose !== "login" &&
              (!session || !(yield* resolveSession(session, false)))
            )
              return yield* invalid();
            const [key] = yield* db<{
              review_wrap: string | null;
            }>`UPDATE account_passkeys SET counter=${result.authenticationInfo.newCounter}
          WHERE id=${response.id} AND user_id=${stored.user_id} AND rp_id=${rp} AND counter=${stored.counter}
          RETURNING CASE WHEN review_key_id = (
            SELECT key_id FROM public.recovery_key_status(${stored.user_id}::uuid)
          ) AND NOT EXISTS (
            SELECT FROM account_vaults v WHERE v.user_id=account_passkeys.user_id AND v.recipient_id IS NOT NULL
            AND (v.password_wrap IS NULL OR v.recipient_id <> review_key_id OR
              NOT starts_with(review_wrap, 'vault1.' || v.vault_id::text || '.'))
          ) THEN review_wrap END AS review_wrap`;
            if (!key) return yield* invalid();
            if (wrap !== undefined) {
              if (
                challenge.purpose !== "unlock" ||
                !session ||
                typeof wrap !== "string" ||
                wrap.length > 16384
              )
                return yield* failure(400, "invalid_recovery_wrap");
              const profile = yield* managedKey(session);
              if (!profile.key)
                return yield* failure(409, "passkey_unlock_unavailable");
              const vault = yield* accountVault(stored.user_id);
              if (vault?.recipient_id) {
                const prefix = "vault1." + vault.vault_id + ".";
                if (!vault.password_wrap || vault.recipient_id !== profile.key.keyId || !wrap.startsWith(prefix))
                  return yield* failure(409, "passkey_unlock_unavailable");
                vaultFrame(wrap.slice(prefix.length));
              } else {
                if (!profile.recoverable) return yield* failure(409, "passkey_unlock_unavailable");
                yield* verifiedRecoveryWrap(wrap, {
                  ...profile,
                  keyId: profile.key.keyId,
                  kitVersion: "1",
                });
              }
              yield* db`UPDATE account_passkeys SET review_wrap=${wrap},review_key_id=${profile.key.keyId} WHERE id=${response.id}`;
            }
            if (challenge.purpose !== "login")
              return { reviewWrap: key.review_wrap, token: null };
            const created = yield* loginSession(
              stored.user_id,
              stored.password_hash,
            );
            if (session) yield* deleteSession(session);
            yield* audit("login", { actor: stored.user_id });
            return { reviewWrap: key.review_wrap, token: created.token };
          }),
        );
      }),
    );
    if (out.token)
      res.setHeader("set-cookie", [
        sessionCookie(ceremonyCookie, "", 0),
        sessionCookie(config, out.token),
      ]);
    auth.json(res, 200, { reviewWrap: out.reviewWrap });
  };
  const remove: Handler = async (req, res) => {
    const body = await bodyFields(req);
    const step = await auth.stepUp(req, res, body.currentPassword);
    if (!step) return;
    if (!validID(body.id)) throw failure(400, "invalid_request");
    const id = body.id;
    const session = parseSessionCookie(req, config)!;
    await run(
      Effect.gen(function* () {
        const db = yield* SqlClient.SqlClient;
        return yield* db.withTransaction(
          Effect.gen(function* () {
            yield* db`SELECT id FROM user_accounts WHERE id=${step.principal.id} FOR UPDATE`;
            if (
              !(yield* verifiedSessionRole(
                session,
                step.principal.id,
                step.stored,
              ))
            )
              return yield* invalid();
            yield* db`DELETE FROM account_passkeys WHERE id=${id} AND user_id=${step.principal.id} AND rp_id=${rp}`;
            yield* audit("passkey.remove", { actor: step.principal.id });
          }),
        );
      }),
    );
    auth.json(res, 200, { removed: true });
  };
  return {
    POST: {
      "/api/account/passkeys/options": options,
      "/api/account/passkeys/finish": finish,
      "/api/account/passkeys/remove": remove,
    },
  };
}
