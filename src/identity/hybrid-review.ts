import { constants, createHash, createPublicKey, publicEncrypt, randomBytes } from "node:crypto";
import { SqlClient } from "effect/sql";
import { Effect } from "effect";
import { failure } from "../errors.ts";
import { publicRecipient, sealHybridRecord } from "../review-hpke.ts";
import { managedKey } from "./store.ts";
import type { Runner } from "./routes.ts";

// Keep already-enrolled key lookup and decryption working throughout a
// rolling deploy. Only the exact default/active setting permits new enrollment.
export const hybridEnrollmentEnabled = () => (process.env.SEMALITY_HYBRID_ENROLLMENT ?? "active") === "active";
const type = "semality-hybrid-enrollment-v1";
const digest = (a: Buffer, b: Buffer) => createHash("sha256").update(a).update(b).digest();
const required = (value: unknown, pattern: RegExp) => {
  if (typeof value !== "string" || !pattern.test(value)) throw failure(400, "invalid_hybrid_key");
  return value;
};

export const hybridProfile = (session: Buffer) => Effect.gen(function* () {
  const db = yield* SqlClient.SqlClient;
  const [row] = yield* db<{ hybrid: unknown; portable: { vaultId: string; revision: string; username: string } | null }>`
    SELECT public.hybrid_review_profile(${session}) AS hybrid, public.hybrid_review_vault(${session}) AS portable`;
  return { ...row, ...(!hybridEnrollmentEnabled() && { hybridEnrollmentPaused: true }) };
});

export async function beginHybrid(run: Runner, session: Buffer, body: Record<string, unknown>) {
  if (!hybridEnrollmentEnabled()) throw failure(503,"hybrid_enrollment_paused");
  const profile = await run(managedKey(session));
  const { hybrid, portable } = await run(hybridProfile(session));
  if (hybrid || !portable || !profile.key?.publicKey || portable.vaultId !== body.vaultId ||
    portable.revision !== body.revision || profile.key.keyId !== body.legacyId)
    throw failure(409, "review_key_changed");
  const keyId = required(body.keyId, /^pq1-[A-Za-z0-9_-]{43}$/);
  const encoded = required(body.publicKey, /^[A-Za-z0-9_-]{1622}$/);
  const seedWrap = required(body.seedWrap, /^[A-Za-z0-9_-]{16}\.[A-Za-z0-9_-]{64}$/);
  let key: Uint8Array;
  try { key = publicRecipient(keyId, encoded); } catch { throw failure(400, "invalid_hybrid_key"); }
  const legacyProof = randomBytes(32);
  const hybridProof = randomBytes(32);
  const expected = digest(legacyProof, hybridProof);
  const legacy = publicEncrypt({
    key: createPublicKey({ key: profile.key.publicKey, format: "jwk" }),
    padding: constants.RSA_PKCS1_OAEP_PADDING, oaepHash: "sha256",
    oaepLabel: Buffer.from(type),
  }, legacyProof);
  const challenge = randomBytes(16).toString("base64url");
  const box = await sealHybridRecord(keyId, key, profile.tenant, profile.recipient,
    portable.vaultId, challenge, type, hybridProof.toString("base64url"));
  const proposal = { ...portable, legacyId: profile.key.keyId, keyId, publicKey: encoded, seedWrap };
  await run(Effect.gen(function* () {
    const db = yield* SqlClient.SqlClient;
    yield* db`SELECT public.begin_hybrid_review(${session},${expected},${JSON.stringify(proposal)}::jsonb)`;
  }));
  return { legacy: legacy.toString("base64url"), challenge, box };
}

export async function finishHybrid(run: Runner, session: Buffer, body: Record<string, unknown>) {
  if (!hybridEnrollmentEnabled()) throw failure(503,"hybrid_enrollment_paused");
  const bytes = (value: unknown) => Buffer.from(required(value, /^[A-Za-z0-9_-]{43}$/), "base64url");
  const proof = digest(bytes(body.legacy), bytes(body.hybrid));
  const ok = await run(Effect.gen(function* () {
    const db = yield* SqlClient.SqlClient;
    const [row] = yield* db<{ ok: boolean }>`SELECT public.finish_hybrid_review(${session},${proof}) AS ok`;
    return row.ok;
  }));
  if (!ok) throw failure(409, "review_key_changed");
  return { enrolled: true };
}
