import { Config, Effect, Redacted } from "effect";
import { SqlClient } from "effect/sql";
import { failure } from "../errors.ts";
import { mailboxRedactionEnabled } from "../mail-privacy.ts";
import { currentContent } from "../services.ts";
import { processReportRun } from "./report-runner.ts";
import { enqueueDueReports, failExpiredReportRuns } from "./report-store.ts";

export const reportWorker = Effect.gen(function* () {
  const configured = Redacted.value(yield* Config.Redacted("OAUTH_STORAGE_KEY"));
  if (!/^[a-f\d]{64}$/i.test(configured))
    return yield* failure(500, "invalid_owner_config");
  const key = Buffer.from(configured, "hex");
  const concurrency = yield* Config.Int("REPORT_WORKER_CONCURRENCY").pipe(Config.withDefault(2));
  if (concurrency < 1 || concurrency > 16)
    return yield* failure(500, "invalid_report_worker_concurrency");
  const content = yield* currentContent;
  if (!content.local && !content.systemProvider) return yield* failure(409, "local_embedding_endpoint_required");
  if (!(yield* mailboxRedactionEnabled)) return yield* failure(409, "report_redaction_required");
  const db = yield* SqlClient.SqlClient;
  // Fail startup on a missing migration or a mismatched database role.
  yield* db`SELECT attempt_started_at FROM report_runs LIMIT 0`;
  yield* db`SELECT dispatch_after FROM report_tasks LIMIT 0`;
  yield* Effect.logInfo("Report worker ready", { concurrency });

  const dispatch = Effect.forever(Effect.gen(function* () {
    const expired = yield* failExpiredReportRuns;
    const { scheduled, deferred } = yield* enqueueDueReports(key);
    if (expired || deferred)
      yield* Effect.logWarning("Report scheduler needs attention", { expired, deferred });
    if (!scheduled) yield* Effect.sleep("2 seconds");
  }).pipe(Effect.catch(() => Effect.gen(function* () {
    yield* Effect.logWarning("Report dispatch unavailable");
    yield* Effect.sleep("5 seconds");
  }))));

  const consume = Effect.forever(Effect.gen(function* () {
    const worked = yield* processReportRun(key);
    if (!worked) yield* Effect.sleep("1 second");
  }).pipe(Effect.catch(() => Effect.gen(function* () {
    yield* Effect.logWarning("Report claim unavailable");
    yield* Effect.sleep("5 seconds");
  }))));

  yield* Effect.all([dispatch, ...Array.from({ length: concurrency }, () => consume)],
    { concurrency: "unbounded", discard: true });
});
