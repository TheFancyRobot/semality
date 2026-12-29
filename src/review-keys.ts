import { queueCacheKey, queueRevision } from "./queue-cache-key.ts";
import { Content } from "./services.ts";
import { constants, createPublicKey, verify } from "node:crypto";
import { calculateJwkThumbprint, decodeProtectedHeader, importJWK } from "jose";
import { Effect, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { failure } from "./errors.ts";
import { authenticate } from "./search.ts";

const id = Schema.String.check(Schema.isUUID());
const sourceId = Schema.Struct({ accountId: id, messageId: id });
export const ReviewKeyRegistration = Schema.Struct({
  publicKey: Schema.Struct({
    kty: Schema.Literal("RSA"),
    e: Schema.Literal("AQAB"),
    n: Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_-]{512}$/)),
  }),
  wrappedPrivateKey: Schema.String.check(Schema.isBetweenLength(256, 8192)),
});
export const StandaloneReviewKeyRegistration = Schema.Struct({
  ...ReviewKeyRegistration.fields,
  signature: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_-]{512}$/))),
});
export type ReviewPublicKey = typeof ReviewKeyRegistration.Type.publicKey;
type KeyRow = {
  key_id: string;
  public_key: ReviewPublicKey;
  wrapped_private_key: string;
};

const reviewActor = (token: string) =>
  Effect.gen(function* () {
    const actor = yield* authenticate(token, true);
    if (!token.startsWith("review_"))
      return yield* failure(403, "review_credential_required");
    const db = yield* SqlClient.SqlClient;
    yield* db`SELECT set_config('gateway.tenant',${actor.tenant_id},true),set_config('gateway.principal',${actor.principal_id},true)`;
    return actor;
  });

export const reviewKey = (token: string, input?: unknown) =>
  Effect.gen(function* () {
    const db = yield* SqlClient.SqlClient;
    return yield* db.withTransaction(
      Effect.gen(function* () {
        const actor = yield* reviewActor(token);
        const [allowed] =
          yield* db`SELECT 1 FROM accounts a JOIN access_grants g ON (g.tenant_id,g.account_id)=(a.tenant_id,a.id)
      WHERE a.tenant_id=${actor.tenant_id} AND a.review_principal=${actor.principal_id} AND g.principal_id=${actor.principal_id} AND g.read_messages LIMIT 1`;
        if (!allowed) {
          if (input !== undefined)
            return yield* failure(403, "private_mailbox_required");
          return { required: false } as const;
        }
        if (input !== undefined) {
          const valid = yield* Schema.decodeUnknownEffect(
            StandaloneReviewKeyRegistration,
          )(input, { onExcessProperty: "error" }).pipe(
            Effect.mapError(() => failure(400, "invalid_review_key")),
          );
          const keyId = yield* verifiedKeyId(valid);
          if (valid.signature) {
            const [current] = yield* db<KeyRow>`SELECT key_id,public_key,wrapped_private_key
              FROM review_keys WHERE tenant_id=${actor.tenant_id} AND principal_id=${actor.principal_id}`;
            if (!current || current.key_id !== keyId)
              return yield* failure(409, "recovery_changed");
            const message = Buffer.from(JSON.stringify(["semality/standalone-rewrap/v1",
              actor.tenant_id, actor.principal_id, keyId, current.wrapped_private_key, valid.wrappedPrivateKey]));
            const authorized = yield* Effect.try({
              try: () => verify("sha256", message, {
                key: createPublicKey({ key: current.public_key, format: "jwk" }),
                padding: constants.RSA_PKCS1_PSS_PADDING, saltLength: 32,
              }, Buffer.from(valid.signature!, "base64url")),
              catch: () => failure(403, "invalid_review_key"),
            });
            if (!authorized) return yield* failure(403, "invalid_review_key");
            const changed = yield* db`UPDATE review_keys SET wrapped_private_key=${valid.wrappedPrivateKey},
              wrap_version=wrap_version+1 WHERE tenant_id=${actor.tenant_id} AND principal_id=${actor.principal_id}
              AND key_id=${keyId} AND wrapped_private_key=${current.wrapped_private_key} RETURNING key_id`;
            if (!changed.length) return yield* failure(409, "recovery_changed");
          } else {
            const inserted = yield* db`INSERT INTO review_keys (tenant_id,principal_id,key_id,public_key,wrapped_private_key)
              VALUES (${actor.tenant_id},${actor.principal_id},${keyId},${JSON.stringify(valid.publicKey)}::jsonb,${valid.wrappedPrivateKey})
              ON CONFLICT (tenant_id,principal_id) DO NOTHING RETURNING key_id`;
            if (!inserted.length) return yield* failure(409, "review_key_already_exists");
          }
        }
        const [row] =
          yield* db<KeyRow>`SELECT key_id,public_key,wrapped_private_key FROM review_keys WHERE tenant_id=${actor.tenant_id} AND principal_id=${actor.principal_id}`;
        const key = row
          ? {
              keyId: row.key_id,
              publicKey: row.public_key,
              wrappedPrivateKey: row.wrapped_private_key,
            }
          : null;
        return {
          required: true,
          tenant: actor.tenant_id,
          recipient: actor.principal_id,
          key,
        } as const;
      }),
    );
  });

// Shape, thumbprint and normal-wrap validation, shared by the bearer path and
// the managed dashboard path so both enforce identical bounds.
export const verifiedKeyId = (valid: ReviewKeyInput) =>
  Effect.tryPromise({
    try: async () => {
      const n = Buffer.from(valid.publicKey.n, "base64url");
      const parts = valid.wrappedPrivateKey.split(".");
      const h = decodeProtectedHeader(valid.wrappedPrivateKey);
      const kid = await calculateJwkThumbprint(valid.publicKey);
      if (
        !(n[0] & 128) ||
        !(n[n.length - 1] & 1) ||
        parts.length !== 5 ||
        parts.some((p) => !/^[A-Za-z0-9_-]+$/.test(p)) ||
        parts[1].length !== 54 ||
        parts[2].length !== 16 ||
        parts[4].length !== 22 ||
        h.typ !== "semality-private-key-v1" ||
        h.alg !== "PBES2-HS256+A128KW" ||
        h.enc !== "A256GCM" ||
        h.kid !== kid ||
        h.p2c !== 600000 ||
        typeof h.p2s !== "string" ||
        !/^[A-Za-z0-9_-]{22}$/.test(h.p2s) ||
        Object.keys(h).some(
          (k) =>
            !["typ", "alg", "enc", "kid", "p2c", "p2s"].includes(k),
        )
      )
        throw new Error();
      await importJWK(valid.publicKey, "RSA-OAEP-256");
      return kid;
    },
    catch: () => failure(400, "invalid_review_key"),
  });
export type ReviewKeyInput = typeof ReviewKeyRegistration.Type;
// A recovery wrap is a dir/A256GCM compact JWE bound to kid, recipient and kit
// version. The segments, header keys and sizes are checked before storage.
const RECOVERY_HEADERS = ["alg", "enc", "typ", "kid", "rid", "kv"];
export const ReviewRecoveryWrap = Schema.String.check(
  Schema.isBetweenLength(64, 16384),
);
export const verifiedRecoveryWrap = (
  wrap: string,
  bound: { keyId: string; tenant: string; recipient: string; kitVersion: string },
) =>
  Effect.tryPromise({
    try: async () => {
      // Compact dir/A256GCM: five segments, empty encrypted key, fixed-size IV
      // and authentication tag.
      const parts = wrap.split(".");
      if (
        parts.length !== 5 ||
        parts[1] !== "" ||
        !parts.every((p) => p === "" || /^[A-Za-z0-9_-]+$/.test(p)) ||
        parts[2].length !== 16 ||
        parts[4].length !== 22 ||
        parts[3].length < 22
      )
        throw new Error();
      const h = decodeProtectedHeader(wrap);
      if (
        Object.keys(h).some((key) => !RECOVERY_HEADERS.includes(key)) ||
        h.alg !== "dir" ||
        h.enc !== "A256GCM" ||
        h.typ !== "semality-review-recovery-v1" ||
        h.kid !== bound.keyId ||
        h.rid !== bound.tenant + "/" + bound.recipient ||
        String(h.kv) !== bound.kitVersion ||
        !/^[\w-]{43}$/.test(String(h.kid))
      )
        throw new Error();
      return true;
    },
    catch: () => failure(400, "invalid_recovery_wrap"),
  });

export const readPrivateReview = (token: string, input: unknown, cache = false) =>
  Effect.gen(function* () {
    const db = yield* SqlClient.SqlClient;
    return yield* db.withTransaction(
      Effect.gen(function* () {
        const actor = yield* reviewActor(token);
        const ref = yield* Schema.decodeUnknownEffect(sourceId)(input, {
          onExcessProperty: "error",
        }).pipe(Effect.mapError(() => failure(400, "invalid_request")));
        const [row] = yield* db<{
          envelope: string; label_envelope: string | null; cache_revision: string | null; retention_until: string | null;
        }>`SELECT envelope,label_envelope,retention_until::text,${cache ? queueRevision(db,true) : db`NULL`} AS cache_revision FROM private_review_items m
      WHERE tenant_id=${actor.tenant_id} AND principal_id=${actor.principal_id} AND account_id=${ref.accountId} AND id=${ref.messageId}`;
        if (!row) return yield* failure(404, "review_unavailable");
        yield* db`INSERT INTO disclosures (tenant_id,principal_id,message_ids,operation)
      VALUES (${actor.tenant_id},${actor.principal_id},ARRAY[${ref.messageId}::uuid],'messages.read')`;
        return {
          ...(row.retention_until && { retentionDeadline: new Date(row.retention_until).toISOString() }),
          ...(row.cache_revision && {cacheKey:queueCacheKey((yield* Content).key,token,ref.accountId,ref.messageId,row.cache_revision)}),
          envelope: row.envelope, ...(row.label_envelope && {labelEnvelope:row.label_envelope}),
        };
      }),
    );
  });
