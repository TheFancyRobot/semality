import { Config, Effect, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { decrypt } from "./privacy.ts";
import { currentContent, failure, withInferenceCheck } from "./services.ts";
import { disabledWorkspaces } from "./workspace/owner.ts";

type ClaimedJob = {
  id: string;
  tenant_id: string;
  account_id: string;
  message_id: string;
  revision: number;
  lease_id: string;
  payload: string;
  model: string | null;
};

export const processEmbedding = (target?: {
  tenant: string;
  account: string;
  message: string;
}) =>
  Effect.gen(function* () {
    const db = yield* SqlClient.SqlClient;
    const content = yield* currentContent;
    if (content.embeddingsEnabled === false) return "idle" as const;
    const scope = target
      ? db`AND j.tenant_id=${target.tenant} AND j.account_id=${target.account} AND j.message_id=${target.message}`
      : db``;
    // Commit the claim before inference. A lost final lease requires an operator retry.
    const [job] = yield* db<ClaimedJob>`WITH due AS (
    SELECT j.id,j.tenant_id FROM embedding_jobs j JOIN messages m
      ON (m.tenant_id,m.account_id,m.id,m.revision)=(j.tenant_id,j.account_id,j.message_id,j.revision)
    WHERE j.attempts < 5 AND j.available_at <= now() AND (j.lease_until IS NULL OR j.lease_until <= now())
      AND m.projection_redacted AND m.projection_revision=m.revision
      AND m.tenant_id NOT IN (${disabledWorkspaces(db)})
    ${scope} ORDER BY j.available_at, j.id LIMIT 1 FOR UPDATE OF j SKIP LOCKED
  ), claimed AS (
    UPDATE embedding_jobs j SET attempts = attempts + 1,
      lease_id = gen_random_uuid(), lease_until = now() + interval '5 minutes'
    FROM due WHERE j.id = due.id AND public.lock_index_owner(due.tenant_id) RETURNING j.*
  )
  SELECT c.id, c.tenant_id, c.account_id, c.message_id, c.revision, c.lease_id, m.payload, m.model
  FROM claimed c JOIN messages m
  ON (m.tenant_id,m.account_id,m.id,m.revision) = (c.tenant_id,c.account_id,c.message_id,c.revision)`;
    if (!job) return "idle" as const;

    const check = Effect.gen(function* () {
      if (content !== (yield* currentContent)) return yield* failure(409, "inference_destination_changed");
      const active = yield* db`SELECT 1 FROM embedding_jobs j JOIN messages m
        ON (m.tenant_id,m.account_id,m.id,m.revision)=(j.tenant_id,j.account_id,j.message_id,j.revision)
        WHERE j.id=${job.id} AND j.lease_id=${job.lease_id} AND j.lease_until>clock_timestamp() AND j.revision=${job.revision}
        AND m.projection_redacted AND m.projection_revision=m.revision AND m.embedding IS NULL
        AND m.model IS NOT DISTINCT FROM ${job.model} AND m.tenant_id NOT IN (${disabledWorkspaces(db)})
        AND public.lock_index_owner(m.tenant_id) FOR SHARE OF m,j SKIP LOCKED`;
      if (!active.length) return yield* failure(409, "embedding_source_changed");
    });
    const identity = [
      job.tenant_id,
      job.account_id,
      job.message_id,
      job.revision,
    ].join("/");
    const embedding = yield* Effect.result(
      Effect.try({
        try: () => {
          const mail = decrypt(content.key, identity, job.payload);
          if (mail.redacted !== true) throw Error("redacted source required");
          return mail;
        },
        catch: () => "invalid_payload" as const,
      }).pipe(
        Effect.flatMap(mail => withInferenceCheck(check,
          send => content.embed(mail.subject + "\n" + mail.body, "document", job.tenant_id, send),
        ).pipe(Effect.mapError(e => {
          if (e.code === "embedding_source_changed" || e.code === "inference_destination_changed")
            return "embedding_source_changed";
          if (e.code === "inference_check_unavailable" || e.code === "inference_settings_unavailable")
            return "embedding_check_unavailable";
          return "inference_unavailable";
        }))),
      ),
    );
    if (embedding._tag === "Failure") {
      const reason = embedding.failure;
      const updated = yield* db<{ attempts: number }>`UPDATE embedding_jobs SET
      attempts = CASE WHEN ${reason} = 'invalid_payload' THEN 5
        WHEN ${reason} = 'embedding_source_changed' THEN greatest(0,attempts-1)
        ELSE attempts END,
      last_error = ${reason}, lease_id = NULL, lease_until = NULL,
      available_at = now() + (interval '1 second' * power(2, attempts))
      WHERE id = ${job.id} AND lease_id = ${job.lease_id} AND lease_until > now()
      RETURNING attempts`;
      if (!updated.length) return "superseded" as const;
      return updated[0].attempts >= 5
        ? ("failed" as const)
        : ("deferred" as const);
    }

    return yield* db.withTransaction(
      Effect.gen(function* () {
        // Message writers and their trigger lock the message before the job. Keep the same order.
        const message =
          yield* db`SELECT id FROM messages WHERE tenant_id=${job.tenant_id}
      AND account_id=${job.account_id} AND id=${job.message_id} AND revision=${job.revision}
      AND projection_redacted AND projection_revision=revision
      AND tenant_id NOT IN (${disabledWorkspaces(db)})
      AND model IS NOT DISTINCT FROM ${job.model} AND embedding IS NULL FOR UPDATE`;
        if (!message.length) return "superseded" as const;
        const lease = yield* db`SELECT id FROM embedding_jobs WHERE id=${job.id}
      AND lease_id=${job.lease_id} AND lease_until > now() FOR UPDATE`;
        if (!lease.length) return "superseded" as const;
        const vector = embedding.success;
        yield* db`UPDATE messages SET embedding=${vector}::vector, model=${content.model}
          WHERE tenant_id=${job.tenant_id} AND account_id=${job.account_id} AND id=${job.message_id}`;
        return "indexed" as const;
      }),
    );
  });

export const embeddingWorker = Effect.forever(
  Effect.gen(function* () {
    const outcome = yield* processEmbedding();
    if (outcome === "idle") yield* Effect.sleep("1 second");
  }),
);

export const embeddingStatus = Effect.gen(function* () {
  const db = yield* SqlClient.SqlClient;
  return yield* db<{
    id: string;
    attempts: number;
    status: string;
    last_error: string | null;
  }>`
    SELECT id, attempts, last_error, CASE
      WHEN lease_until > now() THEN 'running' WHEN attempts >= 5 THEN 'failed'
      WHEN available_at > now() THEN 'delayed' ELSE 'ready' END AS status
    FROM embedding_jobs ORDER BY available_at, id LIMIT 100`;
});

/** Queue stored vectors for the configured tenant when changing the embedding space. */
export const reembedMailbox = Effect.gen(function* () {
  const tenant = yield* Config.NonEmptyString("OWNER_TENANT_ID");
  const content = yield* currentContent;
  const db = yield* SqlClient.SqlClient;
  if (content.embeddingsEnabled === false) return yield* failure(409, "embedding_model_unconfigured");
  const [result] = yield* db<{ queued: number }>`WITH queued AS (
    UPDATE messages SET embedding=NULL,model=NULL WHERE tenant_id=${tenant}
      AND projection_redacted AND projection_revision=revision
      AND embedding IS NOT NULL AND model IS DISTINCT FROM ${content.model} RETURNING 1
    ) SELECT count(*)::int AS queued FROM queued`;
  return result;
});

export const retryEmbedding = (id: unknown) =>
  Effect.gen(function* () {
    const jobId = yield* Schema.decodeUnknownEffect(
      Schema.String.check(Schema.isUUID()),
    )(id).pipe(Effect.mapError(() => failure(400, "invalid_job_id")));
    const db = yield* SqlClient.SqlClient;
    const result =
      yield* db`UPDATE embedding_jobs SET attempts=0, available_at=now(), last_error=NULL,
    lease_id=NULL, lease_until=NULL WHERE id=${jobId} AND attempts >= 5
    AND (lease_until IS NULL OR lease_until <= now()) RETURNING id`;
    return result.length === 1;
  });
