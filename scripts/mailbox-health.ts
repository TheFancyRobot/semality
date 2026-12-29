import { Config, Effect, Exit, Redacted } from "effect";
import { SqlClient } from "effect/sql";
import { database, failure } from "../src/services.ts";
import { unpackSelection } from "../src/mailbox-sync.ts";
import { disabledWorkspaces, workAwaitingReview } from "../src/workspace/owner.ts";

// Deployment-wide operator check. Only fixed fields and aggregate counts leave this process.
export const mailboxHealth = Effect.gen(function* () {
  const raw = yield* Config.String("MAILBOX_MAX_SYNC_AGE_SECONDS").pipe(Config.withDefault(null));
  const limit = raw === null ? null : Number(raw);
  const hex = Redacted.value(yield* Config.Redacted("OAUTH_STORAGE_KEY"));
  if (!/^[a-f0-9]{64}$/i.test(hex) || (raw !== null && (!/^[1-9]\d*$/.test(raw) || !Number.isSafeInteger(limit))))
    return yield* failure(400, "invalid_health_config");
  const key = Buffer.from(hex, "hex");
  const db = yield* SqlClient.SqlClient;
  return yield* db.withTransaction(Effect.gen(function* () {
    yield* db`SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY`;
    const connections = yield* db<{
      tenant_id: string; account_id: string; folder_selection_box: string | null;
      disabled: boolean; incomplete: boolean; age: number | null; first_import_age: number | null;
      failed: boolean; detector: boolean; gaps: number; awaiting_access: boolean;
    }>`SELECT c.tenant_id,c.account_id,c.folder_selection_box,u.disabled_at IS NOT NULL AS disabled,
      (c.tenant_id,c.account_id) IN (${workAwaitingReview(db)}) AS awaiting_access,
      a.synced_at IS NULL OR c.round_started_at IS NOT NULL AS incomplete,
      floor(extract(epoch FROM now()-a.synced_at))::float8 AS age,
      floor(extract(epoch FROM now()-c.round_started_at))::float8 AS first_import_age,
      c.last_sync_error IS NOT NULL AS failed,
      c.last_sync_error IS NOT DISTINCT FROM 'local_privacy_analysis_failed' AS detector,
      (SELECT count(*)::int FROM mailbox_gaps g WHERE (g.tenant_id,g.account_id)=(c.tenant_id,c.account_id)) AS gaps
      FROM mailbox_connections c JOIN accounts a ON (a.tenant_id,a.id)=(c.tenant_id,c.account_id)
      LEFT JOIN user_workspaces w ON w.tenant_id=c.tenant_id LEFT JOIN user_accounts u ON u.id=w.user_id`;
    const sync = {
      active: 0, paused: 0, disabled: 0, incomplete: 0, unavailableItems: 0, failed: 0, detectorFailures: 0,
      oldestCheckpointSeconds: null as number | null, maxAgeSeconds: limit, overBudget: 0,
    };
    for (const c of connections) {
      if (c.disabled) { sync.disabled++; continue; }
      if (c.awaiting_access || unpackSelection(key, c.tenant_id, c.account_id, c.folder_selection_box)?.length === 0) {
        sync.paused++;
        continue;
      }
      sync.active++;
      if (c.incomplete) sync.incomplete++;
      if (c.failed) sync.failed++;
      if (c.detector) sync.detectorFailures++;
      sync.unavailableItems += c.gaps;
      if (c.age !== null) sync.oldestCheckpointSeconds = Math.max(sync.oldestCheckpointSeconds ?? 0, c.age);
      if (limit !== null && (c.age ?? c.first_import_age ?? 0) > limit) sync.overBudget++;
    }
    const [index] = yield* db<Record<string, number>>`SELECT
      count(j.id)::int AS embeddings,
      count(*) FILTER (WHERE j.attempts>=5 AND (j.lease_until IS NULL OR j.lease_until<=now()))::int AS "failedEmbeddings",
      count(*) FILTER (WHERE j.last_error='inference_unavailable')::int AS "inferenceErrors",
      count(*) FILTER (WHERE j.last_error='embedding_source_changed')::int AS "sourceChanges",
      count(*) FILTER (WHERE j.last_error='embedding_check_unavailable')::int AS "sourceCheckErrors",
      count(*) FILTER (WHERE m.category_labels IS NULL)::int AS classifications,
      count(*) FILTER (WHERE m.category_labels IS NULL AND m.category_attempts>=5
        AND (m.category_lease IS NULL OR m.category_due<=now()))::int AS "failedClassifications",
      count(*) FILTER (WHERE m.attention_retry)::int AS "attentionRetries"
      FROM messages m LEFT JOIN embedding_jobs j
        ON (j.tenant_id,j.account_id,j.message_id,j.revision)=(m.tenant_id,m.account_id,m.id,m.revision)
      WHERE m.projection_redacted AND m.projection_revision=m.revision
        AND m.tenant_id NOT IN (${disabledWorkspaces(db)})`;
    const [reports24h] = yield* db<Record<string, number>>`SELECT
      count(*) FILTER (WHERE state='complete')::int AS complete,
      count(*) FILTER (WHERE state='partial')::int AS partial,
      count(*) FILTER (WHERE state='failed')::int AS failed
      FROM report_runs WHERE finished_at>=now()-interval '24 hours'`;
    const failed = sync.failed || sync.overBudget || index.failedEmbeddings || index.failedClassifications;
    const status = failed ? "attention" : sync.incomplete || sync.unavailableItems ? "partial" : "ok";
    return { status, sync, index, reports24h };
  }));
});

if (import.meta.main) {
  const result = await Effect.runPromiseExit(mailboxHealth.pipe(Effect.provide(database)));
  if (Exit.isFailure(result)) {
    console.error("mailbox_health_unavailable");
    process.exitCode = 2;
  } else {
    console.log(JSON.stringify(result.value));
    if (result.value.status === "attention") process.exitCode = 1;
  }
}
