import { createHash, randomInt } from "node:crypto";
import { Cause, Effect } from "effect";
import { SqlClient } from "effect/sql";
import { failure, GatewayError } from "../errors.ts";
import { mailboxPreview } from "../mailbox-sync.ts";
import { activeRecipient, sealReview } from "../private-review.ts";
import { type ReportSearchScope } from "../search.ts";
import { pack, unpack, type Owner } from "../workspace/store.ts";
import { buildBillsReport } from "./bills-report.ts";
import type { ReportCalendar } from "./report-definition.ts";
import { checkReportSources, type SourceVersion } from "./report-evidence.ts";
import {
  claimReportRun,
  liveReportTask,
  reportAttemptSeconds,
  reportLeaseSeconds,
  reportMaxAttempts,
  type ReportRun,
} from "./report-store.ts";

type Live = Effect.Success<ReturnType<typeof liveReportTask>>;
const searchScope = (o: Owner, live: Live): ReportSearchScope => ({
  tenantId: o.tenant,
  ownerId: live.mailbox.owner,
  accountId: live.mailbox.id,
  collectionId: live.mailbox.collection_id,
  folderKeys: live.folderKeys,
  historyStart: live.mailbox.history_start,
});
type Snapshot = { sources: readonly SourceVersion[]; cited: readonly string[] };
const snapshotField = (run: string) => "report-snapshot/" + run;
const snapshotHash = (snapshot: Snapshot) =>
  createHash("sha256").update(JSON.stringify(snapshot)).digest("hex");

const knownFailures = new Set([
  "report_grant_changed", "report_source_changed", "report_scope_unavailable",
  "review_key_required", "invalid_recipient_key", "review_encryption_failed",
  "report_model_unavailable", "report_model_invalid", "local_embedding_endpoint_required",
  "local_privacy_analysis_failed", "inference_destination_changed",
  "unavailable_account", "report_deadline_exceeded", "report_lease_lost", "report_attempt_defect",
]);

const reportHeartbeatSeconds = 15;
const activeLease = (db: SqlClient.SqlClient, run: ReportRun) => db`
  tenant_id=${run.tenant_id} AND task_id=${run.task_id} AND id=${run.id}
  AND lease=${run.lease} AND state='running' AND due>clock_timestamp()`;

export const renewReportLease = (run: ReportRun) =>
  Effect.gen(function* () {
    const db = yield* SqlClient.SqlClient;
    const changed = yield* db`UPDATE report_runs SET due=least(
        clock_timestamp()+${reportLeaseSeconds}::int * interval '1 second',
        attempt_started_at+${reportAttemptSeconds}::int * interval '1 second'
      ) WHERE ${activeLease(db, run)}
        AND attempt_started_at+${reportAttemptSeconds}::int * interval '1 second'>clock_timestamp()
      RETURNING id`;
    return changed.length > 0;
  });

const maintainReportLease = (run: ReportRun) =>
  Effect.forever(Effect.gen(function* () {
    yield* Effect.sleep(reportHeartbeatSeconds * 1000);
    if (!(yield* renewReportLease(run)))
      return yield* failure(409, "report_lease_lost");
  }));

const executeReportRun = (o: Owner, run: ReportRun) =>
  Effect.gen(function* () {
    const db = yield* SqlClient.SqlClient;
    const claimed = activeLease(db, run);
    const work = Effect.gen(function* () {
      const live = yield* liveReportTask(o, run);
      if (live.task.config_version !== run.config_version || !live.task.enabled)
        return yield* failure(409, "report_grant_changed");
      const beforeInference = Effect.gen(function* () {
        const current = yield* liveReportTask(o, run);
        if (!current.task.enabled || current.task.config_version !== run.config_version || current.key.key_id !== live.key.key_id)
          return yield* failure(409, "report_grant_changed");
        if (!(yield* db`SELECT id FROM report_runs WHERE ${claimed}`).length)
          return yield* failure(409, "report_lease_lost");
      });
      const { report, snapshot: sources } = yield* buildBillsReport(
        { ...searchScope(o, live), beforeInference }, live.definition, run.calendar,
      );
      const snapshot = {
        sources,
        cited: [...new Set(report.bills.flatMap((bill) =>
          [bill.notice.id, ...(bill.update ? [bill.update.id] : []), ...(bill.conflict ? [bill.conflict.id] : [])]))],
      } satisfies Snapshot;
      const recipient = yield* activeRecipient(o.tenant, live.recipient, live.key.key_id, live.key.public_key);
      const envelope = yield* sealReview(o.tenant, live.mailbox.id, run.id + "/" + snapshotHash(snapshot),
        recipient, "semality-report-v1", report);
      const box = pack(o, snapshotField(run.id), JSON.stringify(snapshot));
      const state = report.reasons.length ? "partial" : "complete";
      yield* db.withTransaction(Effect.gen(function* () {
        const current = yield* liveReportTask(o, run, true);
        if (current.task.config_version !== run.config_version || current.key.key_id !== live.key.key_id)
          return yield* failure(409, "report_grant_changed");
        const deadline = yield* checkReportSources(searchScope(o, current), run.calendar, sources, true);
        const saved = yield* db`UPDATE report_runs SET state=${state},lease=NULL,finished_at=now(),error_code=NULL,
          retention_until=${deadline}::timestamptz,key_id=${recipient.keyId},snapshot_box=${box},envelope=${envelope}
          WHERE ${claimed} AND (${deadline}::timestamptz IS NULL OR ${deadline}::timestamptz>statement_timestamp()) RETURNING id`;
        if (!saved.length) return yield* failure(409, "report_lease_lost");
      }));
      return state;
    });
    const result = yield* Effect.result(work.pipe(
      Effect.raceFirst(maintainReportLease(run)),
      Effect.timeoutOrElse({
        duration: reportAttemptSeconds * 1000,
        orElse: () => Effect.fail(failure(503, "report_deadline_exceeded")),
      }),
      // The job boundary keeps a corrupt source or unexpected model response
      // from stopping other workers. Logs use only the operational error code.
      Effect.catchCauseIf(Cause.hasDies, () =>
        Effect.fail(failure(500, "report_attempt_defect"))),
    ));
    if (result._tag === "Failure") {
      const code =
        result.failure instanceof GatewayError && knownFailures.has(result.failure.code)
          ? result.failure.code
          : "report_unavailable";
      const retry = run.attempts < reportMaxAttempts && [
        "report_model_unavailable", "report_model_invalid", "report_unavailable", "review_encryption_failed",
        "report_deadline_exceeded", "local_privacy_analysis_failed", "inference_destination_changed",
      ].includes(code);
      // A dead or superseded lease leaves the row to its next owner. The job
      // deadline may expire before its cleanup, so fence by token as well.
      if (code === "report_lease_lost") {
        yield* Effect.logWarning("Report worker lost its lease", { runId: run.id, attempt: run.attempts });
        return;
      }
      const wait = 30 * 2 ** (run.attempts - 1) + randomInt(16);
      const changed = yield* db`UPDATE report_runs SET state=${retry ? "queued" : "failed"},lease=NULL,
        due=now()+${wait}::int * interval '1 second',
        finished_at=CASE WHEN ${retry}::boolean THEN NULL ELSE now() END,error_code=${code}
        WHERE tenant_id=${run.tenant_id} AND task_id=${run.task_id} AND id=${run.id}
          AND lease=${run.lease} AND state='running' RETURNING id`;
      if (changed.length) yield* Effect.logWarning("Report attempt ended", {
        runId: run.id, attempt: run.attempts, code, state: retry ? "queued" : "failed",
      });
    } else {
      yield* Effect.logInfo("Report attempt finished", { runId: run.id, attempt: run.attempts, state: result.success });
    }
  });

const releaseInterruptedReport = (run: ReportRun) =>
  Effect.gen(function* () {
    const db = yield* SqlClient.SqlClient;
    const exhausted = run.attempts >= reportMaxAttempts;
    yield* db`UPDATE report_runs SET state=${exhausted ? "failed" : "queued"},lease=NULL,due=now(),
      finished_at=CASE WHEN ${exhausted}::boolean THEN now() ELSE NULL END,
      error_code='report_worker_interrupted' WHERE ${activeLease(db, run)}`;
  }).pipe(Effect.catch(() => Effect.logWarning("Report shutdown could not release its lease")));

export const processReportRun = (key: Buffer) =>
  Effect.uninterruptibleMask((restore) =>
    Effect.gen(function* () {
      const run = yield* claimReportRun();
      if (!run) return false;
      const owner = { tenant: run.tenant_id, key, token: "" };
      yield* restore(executeReportRun(owner, run)).pipe(
        Effect.onInterrupt(() => releaseInterruptedReport(run)),
      );
      return true;
    }),
  );

const authorizedReport = (o: Owner, id: string, task: string) =>
  Effect.gen(function* () {
    const db = yield* SqlClient.SqlClient;
    return yield* db.withTransaction(Effect.gen(function* () {
      const [row] = yield* db<Pick<ReportRun, "id" | "task_id" | "grant_id"> & {
        calendar: ReportCalendar;
        envelope: string;
        snapshot_box: string;
        key_id: string;
      }>`SELECT id,task_id,grant_id,calendar,envelope,snapshot_box,key_id
        FROM report_runs WHERE tenant_id=${o.tenant} AND task_id=${task} AND id=${id}
          AND state IN ('complete','partial') AND envelope IS NOT NULL
          AND (retention_until IS NULL OR retention_until>statement_timestamp())`;
      if (!row) return yield* failure(404, "report_unavailable");
      const current = yield* liveReportTask(o, row, true);
      if (current.key.key_id !== row.key_id) return yield* failure(409, "report_grant_changed");
      const snapshot: Snapshot = JSON.parse(unpack(o, snapshotField(id), row.snapshot_box));
      const scope = searchScope(o, current);
      yield* checkReportSources(scope, row.calendar, snapshot.sources, true);
      return { current, snapshot, envelope: row.envelope };
    }));
  });

export const openReportRun = (o: Owner, id: string, task: string) =>
  Effect.gen(function* () {
    const { current, snapshot, envelope } = yield* authorizedReport(o, id, task);
    return { accountId: current.mailbox.id, reportId: id + "/" + snapshotHash(snapshot), envelope };
  });

export const openReportCitation = (o: Owner, id: string, task: string, message: string) =>
  Effect.gen(function* () {
    const { current, snapshot } = yield* authorizedReport(o, id, task);
    if (!snapshot.cited.includes(message)) return yield* failure(404, "report_source_unavailable");
    const preview = yield* mailboxPreview(o.tenant, current.mailbox.id, message, current.folders);
    yield* authorizedReport(o, id, task);
    if (!preview.original) return yield* failure(404, "report_source_unavailable");
    return { original: preview.original };
  });
