import { randomUUID } from "node:crypto";
import { Effect } from "effect";
import { SqlClient } from "effect/sql";
import { failure } from "../errors.ts";
import { liveMapping } from "../identity/store.ts";
import { mailboxRedactionEnabled } from "../mail-privacy.ts";
import { folderKeys } from "../mail-projection.ts";
import { unpackSelection } from "../mailbox-sync.ts";
import { reviewPrincipal } from "../review-grant.ts";
import type { ReviewPublicKey } from "../review-keys.ts";
import { pack, unpack, type Owner } from "../workspace/store.ts";
import {
  nextReportOccurrence,
  renderReportPrompt,
  reportCalendar,
  reportDefinition,
  reportTemplate,
  type ReportCalendar,
  type ReportDefinition,
} from "./report-definition.ts";

export const reportPilotEnabled = () => process.env.SELF_HOSTED_GMAIL_TASKS === "true";

type TaskRow = {
  id: string;
  account_id: string;
  grant_id: string;
  folder_version: string;
  config_version: number;
  config_box: string;
  enabled: boolean;
  next_at: string | null;
};
type Mailbox = {
  id: string;
  collection_id: string;
  folder_version: string;
  folder_selection_box: string | null;
  history_start: string | null;
};
export type ReportRun = {
  tenant_id: string;
  id: string;
  task_id: string;
  grant_id: string;
  config_version: number;
  calendar: ReportCalendar;
  attempts: number;
  lease: string;
};
export const reportLeaseSeconds = 60;
export const reportAttemptSeconds = 8 * 60;
export const reportMaxAttempts = 3;
const taskConfig = (o: Owner, row: TaskRow) => ({
  ...reportDefinition(JSON.parse(unpack(o, "report-task/" + row.id, row.config_box))),
  enabled: row.enabled,
});

const indexedMailboxes = (o: Owner, account?: string, lock = false) =>
  Effect.gen(function* () {
    if (!(yield* mailboxRedactionEnabled)) return [];
    const db = yield* SqlClient.SqlClient;
    const live = lock
      ? (yield* db<{ owner: string }>`SELECT owner FROM public.lock_active_report_owner(${o.tenant}::uuid)`)[0]
      : yield* liveMapping(o.tenant);
    if (!live) return [];
    const rows = yield* db<Mailbox>`
      SELECT c.account_id AS id,c.collection_id,c.folder_version::text,c.folder_selection_box,
        to_char(retained_history_start(a.history_since,a.retention_days),'YYYY-MM-DD') AS history_start
      FROM mailbox_connections c JOIN accounts a
        ON (a.tenant_id,a.id)=(c.tenant_id,c.account_id)
      JOIN access_grants g
        ON (g.tenant_id,g.account_id,g.collection_id)=(c.tenant_id,c.account_id,c.collection_id)
      WHERE c.tenant_id=${o.tenant} AND c.provider='gmail' AND a.review_principal IS NULL
        AND g.principal_id=${live.owner} AND g.read_messages
        ${account ? db`AND c.account_id=${account}` : db``}
        ORDER BY c.account_id
        ${lock ? db`FOR SHARE OF c,a,g` : db``}`;
    return rows.map(mailbox => ({ ...mailbox, owner: live.owner }));
  });

const selectionFor = (o: Owner, m: Mailbox) =>
  unpackSelection(o.key, o.tenant, m.id, m.folder_selection_box);

function allowedFolders(definition: ReportDefinition, available: readonly string[] | null) {
  if (available?.length === 0 || (available && definition.folders?.some((id) => !available.includes(id))))
    throw failure(409, "report_scope_unavailable");
  return definition.folders ?? available;
}

export const reportTasksState = (o: Owner) =>
  Effect.gen(function* () {
    const db = yield* SqlClient.SqlClient;
    const eligible = yield* indexedMailboxes(o);
    const mailboxes = eligible.map(m => ({ id: m.id, folders: selectionFor(o, m), historyStart: m.history_start }));
    const tasks = yield* db<TaskRow>`
      SELECT id,account_id,grant_id,folder_version::text,config_version,config_box,enabled,next_at::text
      FROM report_tasks WHERE tenant_id=${o.tenant} ORDER BY id`;
    const runs = yield* db`
      SELECT r.id,r.task_id,r.trigger,r.occurrence::text,r.state,r.error_code,r.finished_at::text,
        r.queued_at::text,r.started_at::text,
        r.envelope IS NOT NULL AND r.grant_id=t.grant_id AND (r.retention_until IS NULL OR r.retention_until>statement_timestamp()) AS saved
      FROM report_tasks t JOIN LATERAL (
        SELECT * FROM report_runs r WHERE (r.tenant_id,r.task_id)=(t.tenant_id,t.id)
          AND (r.id IN (SELECT h.id FROM report_runs h WHERE (h.tenant_id,h.task_id)=(t.tenant_id,t.id)
              ORDER BY h.occurrence DESC,h.id LIMIT 10)
            OR r.id=(SELECT h.id FROM report_runs h WHERE (h.tenant_id,h.task_id)=(t.tenant_id,t.id)
                AND h.state='complete' AND h.grant_id=t.grant_id
              ORDER BY h.occurrence DESC,h.id LIMIT 1))
      ) r ON true WHERE t.tenant_id=${o.tenant} ORDER BY r.occurrence DESC,r.id`;
    return {
      template: reportTemplate,
      mailboxes, mailbox: mailboxes.length === 1 ? mailboxes[0] : undefined,
      tasks: tasks.map((row) => ({
        id: row.id, ...taskConfig(o, row), nextAt: row.next_at,
        grantActive: eligible.some(m => m.id === row.account_id && m.folder_version === row.folder_version),
      })),
      runs,
    };
  });

export const previewReportTask = (o: Owner, input: unknown, occurrence?: string) =>
  Effect.gen(function* () {
    const definition = reportDefinition(input);
    const [mailbox] = yield* indexedMailboxes(o, definition.accountId);
    if (!mailbox) return yield* failure(409, "indexed_gmail_required");
    const folders = allowedFolders(definition, selectionFor(o, mailbox));
    const now = new Date().toISOString();
    const calendar = reportCalendar(definition, occurrence ?? nextReportOccurrence(definition, now) ?? now);
    return {
      calendar,
      folders,
      historyStart: mailbox.history_start,
      steps: definition.steps.map((prompt, index) =>
        renderReportPrompt(prompt, calendar, index === 1 ? [] : undefined)),
    };
  });

export const saveReportTask = (o: Owner, id: string | null, input: unknown, authorized: boolean) =>
  Effect.gen(function* () {
    const definition = reportDefinition(input);
    const db = yield* SqlClient.SqlClient;
    return yield* db.withTransaction(Effect.gen(function* () {
      // Serialize task creation and the per-workspace limit.
      yield* db`SELECT tenant_id FROM workspaces WHERE tenant_id=${o.tenant} FOR UPDATE`;
      const [mailbox] = yield* indexedMailboxes(o, definition.accountId, true);
      if (!mailbox) return yield* failure(409, "indexed_gmail_required");
      allowedFolders(definition, selectionFor(o, mailbox));
      const now = new Date().toISOString();
      const box = (task: string) => pack(o, "report-task/" + task, JSON.stringify(definition));
      if (id) {
        const [old] = yield* db<TaskRow>`
          SELECT id,account_id,grant_id,folder_version::text,config_version,config_box,enabled,next_at::text
          FROM report_tasks WHERE tenant_id=${o.tenant} AND id=${id} FOR UPDATE`;
        if (!old) return yield* failure(404, "report_task_missing");
        const before = taskConfig(o, old);
        const sameScope = old.account_id === mailbox.id && old.folder_version === mailbox.folder_version &&
          before.days === definition.days && JSON.stringify(before.folders) === JSON.stringify(definition.folders);
        if (!sameScope && !authorized) return yield* failure(400, "report_consent_required");
        const sameSchedule = before.timezone === definition.timezone &&
          JSON.stringify(before.schedule) === JSON.stringify(definition.schedule);
        const next = definition.enabled
          ? (sameSchedule && old.next_at ? old.next_at : nextReportOccurrence(definition, now))
          : null;
        if (!sameScope)
          yield* db`UPDATE report_runs SET envelope=NULL,snapshot_box=NULL,key_id=NULL
            WHERE tenant_id=${o.tenant} AND task_id=${id}`;
        yield* db`UPDATE report_tasks SET account_id=${mailbox.id},
          grant_id=${sameScope ? old.grant_id : randomUUID()},folder_version=${mailbox.folder_version},
          config_version=config_version+1,config_box=${box(id)},enabled=${definition.enabled},
          next_at=${next},dispatch_after='-infinity' WHERE tenant_id=${o.tenant} AND id=${id}`;
        return { id };
      }
      if (!authorized) return yield* failure(400, "report_consent_required");
      const [total] = yield* db<{ n: number }>`
        SELECT count(*)::int AS n FROM report_tasks WHERE tenant_id=${o.tenant}`;
      if (total.n >= 20) return yield* failure(409, "report_task_limit");
      const task = randomUUID();
      yield* db`INSERT INTO report_tasks
        (tenant_id,id,account_id,grant_id,folder_version,config_box,enabled,next_at)
        VALUES (${o.tenant},${task},${mailbox.id},${randomUUID()},${mailbox.folder_version},
          ${box(task)},${definition.enabled},${definition.enabled ? nextReportOccurrence(definition, now) : null})`;
      return { id: task };
    }));
  });

export const removeReportTask = (o: Owner, id: string) =>
  Effect.gen(function* () {
    const db = yield* SqlClient.SqlClient;
    yield* db`DELETE FROM report_tasks WHERE tenant_id=${o.tenant} AND id=${id}`;
  });

export const revokeReportTask = (o: Owner, id: string) =>
  Effect.gen(function* () {
    const db = yield* SqlClient.SqlClient;
    yield* db.withTransaction(Effect.gen(function* () {
      const [task] = yield* db`UPDATE report_tasks SET grant_id=${randomUUID()},folder_version=-1,
        config_version=config_version+1,enabled=false,next_at=NULL
        WHERE tenant_id=${o.tenant} AND id=${id} RETURNING id`;
      if (!task) return yield* failure(404, "report_task_missing");
      yield* db`UPDATE report_runs SET envelope=NULL,snapshot_box=NULL,key_id=NULL,
        state=CASE WHEN state IN ('queued','running') THEN 'failed' ELSE state END,
        error_code=CASE WHEN state IN ('queued','running') THEN 'report_grant_changed' ELSE error_code END,
        finished_at=CASE WHEN state IN ('queued','running') THEN now() ELSE finished_at END,lease=NULL
        WHERE tenant_id=${o.tenant} AND task_id=${id}`;
    }));
  });

export const liveReportTask = (o: Owner, ref: Pick<ReportRun, "task_id" | "grant_id">, lock = false) =>
  Effect.gen(function* () {
    const db = yield* SqlClient.SqlClient;
    const [task] = yield* db<TaskRow>`
      SELECT id,account_id,grant_id,folder_version::text,config_version,config_box,enabled,next_at::text FROM report_tasks
      WHERE tenant_id=${o.tenant} AND id=${ref.task_id} AND grant_id=${ref.grant_id}`;
    if (!task) return yield* failure(409, "report_grant_changed");
    const [mailbox] = yield* indexedMailboxes(o, task.account_id, lock);
    if (!mailbox || mailbox.folder_version !== task.folder_version)
      return yield* failure(409, "report_grant_changed");
    const definition = taskConfig(o, task);
    const folders = allowedFolders(definition, selectionFor(o, mailbox));
    const recipient = reviewPrincipal(o.tenant, mailbox.owner);
    const [key] = yield* db<{ key_id: string; public_key: ReviewPublicKey }>`
      SELECT key_id,public_key FROM review_keys WHERE tenant_id=${o.tenant} AND principal_id=${recipient}`;
    if (!key) return yield* failure(409, "review_key_required");
    if (lock) {
      const [same] = yield* db`SELECT id FROM report_tasks
        WHERE tenant_id=${o.tenant} AND id=${task.id} AND config_version=${task.config_version}
          AND grant_id=${ref.grant_id}
        FOR SHARE`;
      if (!same) return yield* failure(409, "report_grant_changed");
    }
    return {
      task,
      definition,
      mailbox,
      folders,
      folderKeys: folders === null ? null : folderKeys(o.key, mailbox.id, folders),
      recipient,
      key,
    };
  });

function insertReportRun(o: Owner, task: TaskRow, calendar: ReportCalendar, trigger: "manual" | "scheduled") {
  return Effect.gen(function* () {
    const db = yield* SqlClient.SqlClient;
    const [run] = yield* db<{ id: string }>`INSERT INTO report_runs
      (tenant_id,task_id,id,config_version,grant_id,occurrence,calendar,trigger)
      VALUES (${o.tenant},${task.id},${randomUUID()},${task.config_version},${task.grant_id},
        ${calendar.at},${JSON.stringify(calendar)}::jsonb,${trigger})
      ON CONFLICT (tenant_id,task_id,trigger,occurrence) DO NOTHING RETURNING id`;
    return run;
  });
}

export const queueReportRun = (o: Owner, id: string, now = new Date().toISOString()) =>
  Effect.gen(function* () {
    const db = yield* SqlClient.SqlClient;
    return yield* db.withTransaction(Effect.gen(function* () {
      const [task] = yield* db<TaskRow>`
        SELECT id,account_id,grant_id,folder_version::text,config_version,config_box,enabled,next_at::text
        FROM report_tasks WHERE tenant_id=${o.tenant} AND id=${id} FOR UPDATE`;
      if (!task) return yield* failure(404, "report_task_missing");
      if (!task.enabled) return yield* failure(409, "report_task_paused");
      const [pending] = yield* db<{ id: string }>`SELECT id FROM report_runs
        WHERE tenant_id=${o.tenant} AND task_id=${id} AND config_version=${task.config_version}
          AND trigger='manual' AND state IN ('queued','running') LIMIT 1`;
      return pending ?? (yield* insertReportRun(o, task, reportCalendar(taskConfig(o, task), now), "manual"));
    }));
  });

export const enqueueDueReports = (key: Buffer) =>
  Effect.gen(function* () {
    const db = yield* SqlClient.SqlClient;
    return yield* db.withTransaction(Effect.gen(function* () {
      // Advance next_at and insert the occurrence under the same task row lock.
      // Queue one scheduled occurrence per task during catch-up.
      const tasks = yield* db<TaskRow & { tenant_id: string; next_at: string }>`
        SELECT t.tenant_id,t.id,t.account_id,t.grant_id,t.folder_version::text,
          t.config_version,t.config_box,t.enabled,
          to_char(t.next_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS next_at
        FROM report_tasks t JOIN user_workspaces u USING (tenant_id)
        JOIN user_accounts a ON a.id=u.user_id
        WHERE t.enabled AND t.next_at<=now() AND t.dispatch_after<=now() AND a.disabled_at IS NULL
          AND NOT EXISTS (
            SELECT FROM report_runs r WHERE r.tenant_id=t.tenant_id AND r.task_id=t.id
              AND r.trigger='scheduled' AND r.config_version=t.config_version
              AND r.state IN ('queued','running')
          )
        ORDER BY t.next_at,t.tenant_id,t.id LIMIT 32 FOR UPDATE OF t SKIP LOCKED`;
      let scheduled = 0;
      let deferred = 0;
      for (const task of tasks) {
        const owner = { tenant: task.tenant_id, key, token: "" };
        const timing = yield* Effect.result(Effect.try({
          try: () => {
            const definition = taskConfig(owner, task);
            return {
              calendar: reportCalendar(definition, task.next_at),
              next: nextReportOccurrence(definition, task.next_at),
            };
          },
          catch: () => failure(500, "report_schedule_unavailable"),
        }));
        if (timing._tag === "Failure") {
          yield* db`UPDATE report_tasks SET dispatch_after=now()+interval '5 minutes'
            WHERE tenant_id=${task.tenant_id} AND id=${task.id}`;
          deferred++;
          continue;
        }
        yield* insertReportRun(owner, task, timing.success.calendar, "scheduled");
        yield* db`UPDATE report_tasks SET next_at=${timing.success.next},dispatch_after='-infinity'
          WHERE tenant_id=${task.tenant_id} AND id=${task.id}`;
        scheduled++;
      }
      return { scheduled, deferred };
    }));
  });

export const failExpiredReportRuns = Effect.gen(function* () {
  const db = yield* SqlClient.SqlClient;
  const expired = yield* db`WITH expired AS (
    SELECT tenant_id,task_id,id FROM report_runs WHERE state='running'
      AND due<=now() AND attempts>=${reportMaxAttempts}
    ORDER BY due,occurrence,tenant_id,task_id,id LIMIT 32 FOR UPDATE SKIP LOCKED
  ) UPDATE report_runs r SET state='failed',lease=NULL,finished_at=now(),
          error_code='report_worker_interrupted'
    FROM expired e WHERE (r.tenant_id,r.task_id,r.id)=(e.tenant_id,e.task_id,e.id) RETURNING r.id`;
  return expired.length;
});

export const claimReportRun = () =>
  Effect.gen(function* () {
    const db = yield* SqlClient.SqlClient;
    return yield* db.withTransaction(Effect.gen(function* () {
      // A short workspace row lock serializes claims within that workspace.
      // Other workers can skip it and claim work for another workspace.
      const skipped: string[] = [];
      for (let selection = 0; selection < 4; selection++) {
        const [workspace] = yield* db<{ tenant_id: string }>`
          SELECT r.tenant_id FROM report_runs r JOIN workspaces w ON w.tenant_id=r.tenant_id
          JOIN user_workspaces u ON u.tenant_id=r.tenant_id
          JOIN user_accounts a ON a.id=u.user_id
          WHERE r.state IN ('queued','running') AND r.due<=now()
            AND r.attempts<${reportMaxAttempts} AND a.disabled_at IS NULL
            ${skipped.length ? db`AND r.tenant_id NOT IN ${db.in(skipped)}` : db``}
            AND NOT EXISTS (SELECT FROM report_runs active
              WHERE active.tenant_id=r.tenant_id AND active.state='running' AND active.due>now())
          ORDER BY r.due,r.occurrence,r.tenant_id,r.task_id,r.id LIMIT 1 FOR UPDATE OF w SKIP LOCKED`;
        if (!workspace) return;
        // Check again in a fresh snapshot after locking. A concurrent claim
        // can commit during the first statement, which makes us try elsewhere.
        const [claimed] = yield* db<ReportRun>`WITH candidate AS (
          SELECT task_id,id FROM report_runs r WHERE r.tenant_id=${workspace.tenant_id}
            AND r.state IN ('queued','running') AND r.due<=now() AND r.attempts<${reportMaxAttempts}
            AND NOT EXISTS (SELECT FROM report_runs active
              WHERE active.tenant_id=r.tenant_id AND active.state='running' AND active.due>now())
          ORDER BY r.due,r.occurrence,r.task_id,r.id LIMIT 1 FOR UPDATE OF r SKIP LOCKED
        ) UPDATE report_runs r SET state='running',attempts=attempts+1,
          started_at=coalesce(started_at,now()),attempt_started_at=now(),
          due=now()+${reportLeaseSeconds}::int * interval '1 second',lease=${randomUUID()}
        FROM candidate c WHERE r.tenant_id=${workspace.tenant_id} AND (r.task_id,r.id)=(c.task_id,c.id)
        RETURNING r.tenant_id,r.id,r.task_id,r.grant_id,r.config_version,r.calendar,r.attempts,r.lease`;
        if (claimed) return claimed;
        skipped.push(workspace.tenant_id);
      }
    }));
  });
