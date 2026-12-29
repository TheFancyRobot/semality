import { randomUUID } from "node:crypto";
import { Config, Effect } from "effect";
import {
  AttentionSchedule,
  serialModelSchedule,
} from "./attention-schedule.ts";
import { SqlClient } from "effect/sql";
import { Attention, AttentionSourceCheck, attentionPolicy, messageGuidance, previousAttentionPolicy } from "./attention.ts";
import { hasGroupRequest } from "./reply-invitation.ts";
import { messageSections } from "./review/conversation.js";
import { decrypt, open, seal } from "./privacy.ts";
import type { ReviewAssessment } from "./review/triage.js";
import { modelReviewVersion } from "./review/triage.js";
import { Content, failure, GatewayError } from "./services.ts";
import { disabledWorkspaces } from "./workspace/owner.ts";

export const indexedAttentionPolicy =
  modelReviewVersion + "/" + attentionPolicy;
export const previousIndexedAttentionPolicy =
  modelReviewVersion + "/" + previousAttentionPolicy;
export const attentionIdentity = (identity: string, policy = indexedAttentionPolicy) =>
  "indexed-attention/" + policy + "/" + identity;

type Job = {
  tenant_id: string;
  account_id: string;
  id: string;
  revision: number;
  payload: string;
  projection_revision: number | null;
  attention_box: string | null;
  attention_policy: string | null;
  attention_retry: boolean;
  attention_lease: string;
};

function claimJobs(size: number, lease: string) {
  return Effect.gen(function* () {
    const db = yield* SqlClient.SqlClient;
    return yield* db<Job>`
    WITH due AS (
      SELECT m.tenant_id,m.account_id,m.id FROM messages m
      JOIN accounts a ON (a.tenant_id,a.id)=(m.tenant_id,m.account_id)
      WHERE a.review_principal IS NULL AND (m.projection_redacted OR m.projection_revision IS DISTINCT FROM m.revision)
        AND m.tenant_id NOT IN (${disabledWorkspaces(db)})
        AND (m.attention_box IS NULL OR m.attention_policy IS DISTINCT FROM ${indexedAttentionPolicy} OR m.attention_retry)
        AND m.attention_due<=now()
      ORDER BY m.received_at DESC,m.id LIMIT ${size} FOR UPDATE OF m SKIP LOCKED
    ) UPDATE messages m SET attention_lease=${lease},attention_due=now()+interval '10 minutes'
      FROM due WHERE (m.tenant_id,m.account_id,m.id)=(due.tenant_id,due.account_id,due.id)
        AND public.lock_index_owner(due.tenant_id)
      RETURNING m.tenant_id,m.account_id,m.id,m.revision,m.payload,m.projection_revision,
                m.attention_box,m.attention_policy,m.attention_retry,m.attention_lease`;
  });
}

function classifyJob(job: Job) {
  return Effect.gen(function* () {
    const db = yield* SqlClient.SqlClient;
    const { key } = yield* Content;
    const identity = [job.tenant_id, job.account_id, job.id, job.revision].join(
      "/",
    );
    const mine = db`tenant_id=${job.tenant_id} AND account_id=${job.account_id} AND id=${job.id}
    AND revision=${job.revision} AND attention_lease=${job.attention_lease} AND attention_due>now()
    AND tenant_id NOT IN (${disabledWorkspaces(db)})`;
    const payload = yield* Effect.try({
      try: () => decrypt(key, identity, job.payload),
      catch: () => failure(503, "indexed_attention_source_unavailable"),
    });
    if (payload.redacted !== true) {
      yield* db`UPDATE messages SET projection_redacted=false,projection_revision=revision,attention_lease=NULL WHERE ${mine}`;
      return "superseded";
    }
    if (job.projection_revision !== job.revision)
      yield* db`UPDATE messages SET projection_redacted=true,projection_revision=revision WHERE ${mine}`;
    // Revisit inline replies and mail affected by the new routing instructions.
    let previous: ReviewAssessment | undefined;
    if (job.attention_box && job.attention_policy === previousIndexedAttentionPolicy &&
        !job.attention_retry && payload.body.length <= 7000 && payload.subject.length <= 256 &&
        !messageGuidance(payload.subject + "\n" + payload.body) && !hasGroupRequest(payload.body) && !hasGroupRequest(payload.subject) &&
        !payload.body.includes(">") && messageSections(payload.body)?.every(section => !section.quoted)) {
      try {
        const saved: ReviewAssessment = JSON.parse(open(
          key, attentionIdentity(identity, previousIndexedAttentionPolicy), job.attention_box,
        ).toString());
        if (!saved.clipped && saved.kind !== "uncertain") previous = saved;
      } catch {
        // A result that cannot be opened is replaced through normal inference.
      }
    }
    const assess = yield* Attention;
    const current = Effect.gen(function* () {
      const rows = yield* db`SELECT 1 FROM messages WHERE ${mine} AND projection_redacted AND projection_revision=revision`
        .pipe(Effect.mapError(() => failure(503, "indexed_attention_source_unavailable")));
      if (!rows.length) return yield* failure(409, "attention_source_changed");
    });
    const result = yield* Effect.result(previous ? Effect.succeed(previous) :
      assess(payload).pipe(Effect.provideService(AttentionSourceCheck, current)));
    if (result._tag === "Failure") {
      if (result.failure instanceof GatewayError && result.failure.code === "attention_source_changed") return "superseded";
      yield* db`UPDATE messages SET attention_lease=NULL,attention_due=now()+interval '1 minute' WHERE ${mine}`;
      return "deferred";
    }
    const review = result.success;
    const box = seal(
      key,
      attentionIdentity(identity),
      Buffer.from(JSON.stringify(review)),
    );
    const rows =
      yield* db`UPDATE messages SET attention_box=${box},attention_policy=${indexedAttentionPolicy},
    attention_lease=NULL,attention_retry=${!!review.marketingPending},
    attention_due=CASE WHEN ${!!review.marketingPending} THEN now()+interval '5 minutes' ELSE '-infinity'::timestamptz END
    WHERE ${mine} RETURNING id`;
    return rows.length ? "classified" : "superseded";
  });
}

// A lease belongs to this group, but each message commits independently as
// soon as its own passes finish. Edits clear the individual row's lease.
export function processIndexedAttentionBatch(size: number) {
  return Effect.gen(function* () {
    if (!Number.isInteger(size) || size < 1 || size > 32)
      return yield* failure(400, "invalid_attention_batch_size");
    const db = yield* SqlClient.SqlClient;
    const lease = randomUUID();
    return yield* Effect.acquireUseRelease(
      claimJobs(size, lease),
      (jobs) => {
        if (!jobs.length) return Effect.succeed([]);
        const work = Effect.forEach(
          jobs,
          (job) =>
            classifyJob(job).pipe(
              Effect.catch(() =>
                db`UPDATE messages SET attention_lease=NULL,attention_due=now()+interval '1 minute'
          WHERE tenant_id=${job.tenant_id} AND account_id=${job.account_id} AND id=${job.id}
            AND revision=${job.revision} AND attention_lease=${lease}`.pipe(
                  Effect.as("deferred"),
                ),
              ),
            ),
          { concurrency: size },
        ).pipe(Effect.provideService(AttentionSchedule, serialModelSchedule()));
        const renew = Effect.forever(
          Effect.sleep("1 minute").pipe(
            Effect.andThen(
              db`UPDATE messages SET attention_due=now()+interval '10 minutes' WHERE attention_lease=${lease} AND attention_due>now()`,
            ),
          ),
        );
        return Effect.raceFirst(work, renew);
      },
      (jobs) =>
        jobs.length
          ? db`UPDATE messages SET attention_lease=NULL,attention_due=now() WHERE attention_lease=${lease}`.pipe(
              Effect.ignore,
            )
          : Effect.void,
    );
  });
}

export const processIndexedAttention = processIndexedAttentionBatch(1).pipe(
  Effect.map((results) => results[0] ?? "idle"),
);

export const indexedAttentionWorker = Effect.gen(function* () {
  const size = yield* Config.Int("ACTION_ITEMS_BATCH_SIZE").pipe(
    Config.withDefault(12),
  );
  if (size < 1 || size > 32)
    return yield* failure(400, "invalid_attention_batch_size");
  return yield* Effect.forever(
    Effect.gen(function* () {
      const results = yield* processIndexedAttentionBatch(size).pipe(
        Effect.catch(() => Effect.succeed(["deferred"])),
      );
      if (!results.length) yield* Effect.sleep(2000);
      else if (results.includes("deferred")) yield* Effect.sleep(15000);
    }),
  );
});
