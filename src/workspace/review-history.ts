// Upgrade the public-key protection of a worker-authored ciphertext without
// granting the client write access to a message, assessment, label or report.
import { createHash, randomBytes } from "node:crypto";
import { decodeProtectedHeader } from "jose";
import { Effect } from "effect";
import { SqlClient } from "effect/sql";
import { hybridEnrollmentEnabled } from "../identity/hybrid-review.ts";
import { failure } from "../errors.ts";
import { publicRecipient, ReviewTooLarge, sealHybridRecord } from "../review-hpke.ts";
import { openReportRun } from "../tasks/report-runner.ts";
import { reportPilotEnabled } from "../tasks/report-store.ts";
import { readThreadReviews } from "./thread-reviews.ts";
import { identifier, pack, unpack, type Owner } from "./store.ts";

const kinds = ["message", "label", "thread", "report"] as const;
type Kind = typeof kinds[number];
const types: Record<Kind, string> = {
  message: "semality-review-v1", label: "semality-review-labels-v1",
  thread: "semality-thread-review-v1", report: "semality-report-v1",
};
type Position = { kind: Kind; bucket: string; id: string };
type Candidate = { bucket: string; id: string };
const zero = "00000000-0000-0000-0000-000000000000";
const cursorName = "hybrid-history/v1";
const firstPosition = (kind: Kind): Position => ({ kind, bucket: zero, id: zero });
function position(o: Owner, cursor: unknown): Position {
  if (!cursor) return firstPosition("message");
  try {
    if (typeof cursor !== "string" || cursor.length > 1024) throw Error();
    const p = JSON.parse(unpack(o, cursorName, cursor));
    if (!kinds.includes(p.kind)) throw Error();
    return { kind: p.kind, bucket: identifier(p.bucket), id: identifier(p.id) };
  } catch { throw failure(400, "invalid_cursor"); }
}

// Each request does bounded work. Only an opaque resume token and the number
// of authorized, successful replacements leave this path.
export const protectReviewHistory = (o: Owner, recipient: string, session: Buffer, cursor: unknown, confirmations?: unknown) => Effect.gen(function* () {
  const db = yield* SqlClient.SqlClient;
  if (!hybridEnrollmentEnabled()) return yield* failure(503,"hybrid_enrollment_paused");
  const p = position(o, cursor);
  const proofs = new Set<string>();
  if (confirmations !== undefined) {
    if (!Array.isArray(confirmations) || confirmations.length > 5 ||
      confirmations.some(s => typeof s !== "string" || !/^[a-f0-9]{64}$/.test(s))) return yield* failure(400,"invalid_confirmation");
    for (const s of confirmations) proofs.add(s);
  } else yield* db`DELETE FROM review_archive_staging WHERE expires_at<=clock_timestamp()`;
  let oversized = 0;
  const prepared: { account: string; object: string; type: string; envelope: string }[] = [];
  const [key] = yield* db<{ key_id: string; active_hybrid_id: string; public_key: string }>`
    SELECT k.key_id,k.active_hybrid_id,h.public_key FROM review_keys k JOIN review_hybrid_keys h
    ON (h.tenant_id,h.principal_id,h.legacy_id,h.key_id)=(k.tenant_id,k.principal_id,k.key_id,k.active_hybrid_id)
    WHERE k.tenant_id=${o.tenant} AND k.principal_id=${recipient}`;
  if (!key) return yield* failure(409, "hybrid_enrollment_required");
  const pub = publicRecipient(key.active_hybrid_id, key.public_key);
  const legacy = (value: string) => db`${db(value)} LIKE 'ey%.%.%.%.%'`;
  const after = db`(${p.bucket}::uuid,${p.id}::uuid)`;
  const message = p.kind === "message" || p.kind === "label";
  const column = p.kind === "label" ? "label_envelope" : "envelope";
  const candidates = message ? yield* db<Candidate>`SELECT account_id AS bucket,id FROM private_review_items
    WHERE tenant_id=${o.tenant} AND principal_id=${recipient} AND key_id=${key.key_id} AND ${legacy(column)}
      AND (account_id,id)>${after} ORDER BY account_id,id LIMIT 5`
    : p.kind === "thread" ? yield* db<Candidate>`SELECT t.account_id AS bucket,t.thread_id AS id FROM thread_assessments t
      JOIN accounts a ON (a.tenant_id,a.id)=(t.tenant_id,t.account_id) WHERE t.tenant_id=${o.tenant}
        AND a.review_principal=${recipient} AND ${legacy("result_box")} AND (t.account_id,t.thread_id)>${after}
      ORDER BY t.account_id,t.thread_id LIMIT 5`
    : reportPilotEnabled() ? yield* db<Candidate>`SELECT task_id AS bucket,id FROM report_runs
      WHERE tenant_id=${o.tenant} AND key_id=${key.key_id} AND state IN ('complete','partial')
        AND ${legacy("envelope")} AND (task_id,id)>${after} ORDER BY task_id,id LIMIT 5` : [];
  const upgraded = yield* db.withTransaction(Effect.gen(function* () {
    let count = 0;
    for (const c of candidates) {
      const changed = yield* Effect.gen(function* () {
        let original: string, account = c.bucket, object = c.id;
        let generation: string | undefined;
        let fingerprint: string | undefined;
        if (message) {
          const [row] = yield* db<{ original: string; generation: string }>`SELECT i.${db(column)} AS original,
            i.thread_generation::text AS generation FROM private_review_items i JOIN access_grants g
            ON (g.tenant_id,g.account_id,g.collection_id,g.principal_id)=(i.tenant_id,i.account_id,i.collection_id,i.principal_id)
            WHERE i.tenant_id=${o.tenant} AND i.account_id=${account} AND i.id=${object}
              AND i.principal_id=${recipient} AND i.key_id=${key.key_id} AND g.read_messages
            FOR SHARE OF g FOR NO KEY UPDATE OF i`;
          if (!row?.original) return false;
          original = row.original; generation = row.generation;
        } else if (p.kind === "thread") {
          const rows = yield* readThreadReviews(o.tenant, account, [object], true);
          const result = rows[0]?.result;
          if (!result || !("envelope" in result) || typeof result.envelope !== "string") return false;
          fingerprint = rows[0].version;
          original = result.envelope;
        } else {
          const result = yield* openReportRun(o, c.id, c.bucket).pipe(
            Effect.catchIf(e => "_tag" in e && e._tag === "GatewayError" && [403,404,409].includes(e.status), () => Effect.succeed(null)),
          );
          if (!result) return false;
          // Take the report lock before touching staging, in the same order as cleanup.
          const [live] = yield* db`SELECT 1 FROM report_runs WHERE tenant_id=${o.tenant}
            AND task_id=${c.bucket} AND id=${c.id} AND key_id=${key.key_id} AND envelope=${result.envelope}
            AND (retention_until IS NULL OR retention_until>clock_timestamp()) FOR NO KEY UPDATE`;
          if (!live) return false;
          original = result.envelope; account = result.accountId; object = result.reportId;
        }
        if (original.startsWith("srev2")) return false;
        // Inner JOSE authentication happens on the device. Check the public
        // routing fields so a damaged/unrelated legacy row stays untouched.
        try {
          const h = decodeProtectedHeader(original);
          if (h.alg !== "RSA-OAEP-256" || h.enc !== "A256GCM" || h.typ !== types[p.kind] ||
            h.kid !== key.key_id || h.rid !== [o.tenant,recipient,account,object].join("/")) return false;
        } catch { return false; }
        const digest = createHash("sha256").update(original).digest("hex");
        const staging = db`session_digest=${session} AND kind=${p.kind} AND bucket=${c.bucket} AND id=${c.id}`;
        if (confirmations === undefined) {
          const ticket = randomBytes(32).toString("base64url");
          const confirmation = createHash("sha256").update(ticket).update("\0").update(original).digest("hex");
          const wrapped = yield* Effect.tryPromise({
            try: () => sealHybridRecord(key.active_hybrid_id,pub,o.tenant,recipient,account,object,
            types[p.kind]+"/archive-v1",{jwe:original,ticket},"srev2a"),
            catch: (error) => error instanceof ReviewTooLarge ? error : failure(503,"review_encryption_failed"),
          }).pipe(Effect.catchIf(error => error instanceof ReviewTooLarge, () => Effect.succeed(null)));
          if (wrapped === null) { oversized++; return false; }
          if (p.kind === "thread") {
            const [fresh] = yield* readThreadReviews(o.tenant, account, [object], true);
            if (fresh?.version !== fingerprint || !fresh || !("envelope" in fresh.result) || fresh.result.envelope !== original) return false;
          }
          yield* db`DELETE FROM review_archive_staging WHERE ${staging}
            AND (key_id<>${key.active_hybrid_id} OR original_hash<>${digest})`;
          const [inserted] = yield* db<{envelope:string}>`INSERT INTO review_archive_staging
            (session_digest,kind,bucket,id,key_id,original_hash,confirmation_hash,envelope)
            VALUES (${session},${p.kind},${c.bucket},${c.id},${key.active_hybrid_id},${digest},${confirmation},${wrapped})
            ON CONFLICT DO NOTHING RETURNING envelope`;
          const staged = inserted ?? (yield* db<{envelope:string}>`SELECT envelope FROM review_archive_staging
            WHERE ${staging} AND key_id=${key.active_hybrid_id} AND original_hash=${digest} AND expires_at>clock_timestamp()`)[0];
          if (staged) prepared.push({ account,object,type:types[p.kind],envelope:staged.envelope });
          return false;
        }
        if (!proofs.size) return false;
        const [verified] = yield* db<{envelope:string}>`DELETE FROM review_archive_staging WHERE ${staging}
          AND key_id=${key.active_hybrid_id} AND original_hash=${digest} AND confirmation_hash IN ${db.in([...proofs])}
          AND expires_at>clock_timestamp() RETURNING envelope`;
        if (!verified) return false;
        const wrapped = verified.envelope;
        if (message) {
          const updated = yield* db`UPDATE private_review_items SET ${db(column)}=${wrapped}
            WHERE tenant_id=${o.tenant} AND account_id=${account} AND id=${object} AND principal_id=${recipient}
              AND key_id=${key.key_id} AND thread_generation=${generation!}::bigint AND ${db(column)}=${original} RETURNING id`;
          if (!updated.length) return false;
          // The stamp trigger tracks content edits. Undo only the generation it
          // allocated to this envelope-only update, in the same row transaction.
          if (p.kind === "message") yield* db`UPDATE private_review_items SET thread_generation=${generation!}::bigint
            WHERE tenant_id=${o.tenant} AND account_id=${account} AND id=${object}`;
        } else if (p.kind === "thread") {
          const [row] = yield* db`UPDATE thread_assessments SET result_box=${wrapped}
            WHERE tenant_id=${o.tenant} AND account_id=${account} AND thread_id=${object} AND fingerprint=${fingerprint!} AND result_box=${original} RETURNING thread_id`;
          if (!row) return false;
        } else {
          const [row] = yield* db`UPDATE report_runs SET envelope=${wrapped} WHERE tenant_id=${o.tenant}
            AND task_id=${c.bucket} AND id=${c.id} AND key_id=${key.key_id} AND envelope=${original} RETURNING id`;
          if (!row) return false;
        }
        return true;
      });
      if (changed) count++;
    }
    return count;
  }));
  const nextKind = kinds[kinds.indexOf(p.kind) + 1];
  const last = candidates.at(-1);
  const next = candidates.length === 5 && last ? { kind: p.kind, ...last } : nextKind ? firstPosition(nextKind) : null;
  return { prepared, upgraded, ...(oversized && {oversized}), next: next && pack(o, cursorName, JSON.stringify(next)) };
});
