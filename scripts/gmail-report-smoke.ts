import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { compactDecrypt } from "jose";
import { Effect } from "effect";
import { SqlClient } from "effect/sql";
import * as identity from "../src/identity/store.ts";
import { sha256Digest } from "../src/identity/auth.ts";
import { folderKeys } from "../src/mail-projection.ts";
import { expireMail } from "../src/mailbox-sync.ts";
import { BillSelector } from "../src/tasks/bills-report.ts";
import { reportTemplate } from "../src/tasks/report-definition.ts";
import {
  claimReportRun,
  enqueueDueReports,
  liveReportTask,
  previewReportTask,
  queueReportRun,
  reportTasksState,
  saveReportTask,
} from "../src/tasks/report-store.ts";
import { searchForReport } from "../src/search.ts";
import { openReportCitation, openReportRun, processReportRun } from "../src/tasks/report-runner.ts";
import { scoped, type WorkspaceEnv } from "../src/workspace/actions.ts";
import { initialize, type Owner } from "../src/workspace/store.ts";
import { interruptReportWorker } from "./report-worker-smoke.ts";
import { verifyUnopenedReportRecovery } from "./mailbox-recovery-drill.ts";

type Run = <A, E>(effect: Effect.Effect<A, E, WorkspaceEnv>) => Promise<A>;
const exactSelector: typeof BillSelector.Service = (stage, prompt, calendar, sources, bills) => {
  assert.deepEqual(calendar.week, { monday: "2026-11-30", sunday: "2026-12-06" });
  if (stage === "update") {
    assert.ok(bills.some((bill) => bill.reference === "CW-4827" && bill.status === "scheduled"));
    assert.match(prompt, /"reference":"NB-7210"/);
  } else {
    assert.match(prompt, /2026-11-30 through 2026-12-06/);
  }
  const planned = [
    ["Cedar Water statement", "Cedar Water", "$48.27", "December 3, 2026", "CW-4827", "scheduled"],
    ["Reminder about invoice", "Cedar Water", "$48.27", "December 3, 2026", "CW-4827", "scheduled"],
    ["Northline broadband autopay", "Northline broadband", "$72.10", "December 2, 2026", "NB-7210", "scheduled"],
    ["Northline broadband second", "Northline broadband", "$72.10", "December 5, 2026", "NB-7211", "due"],
    ["December home heating", "Frostline Energy", "$64.15", "December 4, 2026", "FE-6415", "scheduled"],
  ] as const;
  const updates = [
    ["Cedar Water transfer", "Cedar Water", "$48.27", "December 3, 2026", "CW-4827", "failed"],
    ["Northline broadband payment", "Northline broadband", "$72.10", "December 2, 2026", "NB-7210", "paid"],
  ] as const;
  return Effect.succeed((stage === "find" ? planned : updates).map(
    ([subject, biller, amount, date, reference, status]) => {
      const source = sources.findIndex((item) => item.subject.startsWith(subject));
      assert.ok(source >= 0, subject);
      const quote = status === "paid" ? sources[source].text.replaceAll("\n", " ") : sources[source].text;
      return { source, biller, amount, date, reference, status, quote };
    },
  ));
};

export async function verifyGmailReport(
  run: Run,
  restart: Run,
  dashboard: Run,
  o: Owner,
  accountId: string,
  key: { keyId: string; publicKey: object; privateKey: CryptoKey; wrappedPrivateKey: string },
  syntheticId: (id: string) => string,
  providerCalls: () => number,
  workerDatabase?: string,
  recoveryContainer?: string,
) {
  const initialProviderCalls = providerCalls();
  await run(Effect.gen(function* () {
    const db = yield* SqlClient.SqlClient;
    yield* db`UPDATE accounts SET retention_days=36500 WHERE tenant_id=${o.tenant} AND id=${accountId}`;
  }));
  await run(initialize(o));
  const user = randomUUID();
  const setup = await dashboard(Effect.gen(function* () {
    const db = yield* SqlClient.SqlClient;
    const pass = "synthetic-only";
    yield* db`INSERT INTO user_accounts (id,username,password_hash)
      VALUES (${user},'gmail.report.owner',${pass})`;
    const [workspace] = yield* db<{ owner_id: string }>`SELECT owner_id FROM workspaces WHERE tenant_id=${o.tenant}`;
    yield* identity.mapWorkspace(user, o.tenant, workspace.owner_id);
    yield* identity.insertRecovery(user, randomBytes(32), randomBytes(32));
    const mapping = yield* identity.workspaceMapping(user);
    assert.ok(mapping);
    yield* db`INSERT INTO principals (tenant_id,id,token_hash)
      VALUES (${o.tenant},${mapping.review_principal},${identity.tokenHex(identity.newToken())})
      ON CONFLICT (tenant_id,id) DO NOTHING`;
    return yield* identity.loginSession(user, pass);
  }));

  const definition = {
    ...reportTemplate, accountId, folders: ["INBOX"], timezone: "America/Chicago", days: 10,
    enabled: true, steps: [reportTemplate.steps[0], reportTemplate.steps[1] + " {{ steps.find_bills.output.bills }}"],
  };
  const occurrence = "2026-12-03T18:00:00Z";
  const preview = await run(previewReportTask(o, definition, occurrence));
  assert.match(preview.steps[0], /2026-11-30 through 2026-12-06/);
  await assert.rejects(run(saveReportTask(o, null, definition, false)), { code: "report_consent_required" });
  const task = await run(saveReportTask(o, null, definition, true));
  const moveAttachment = (label: string) => run(Effect.gen(function* () {
    const db = yield* SqlClient.SqlClient;
    const [key] = folderKeys(o.key, accountId, [label]);
    yield* db`UPDATE mailbox_message_folders SET folder_keys=ARRAY[${key}::uuid]
      WHERE tenant_id=${o.tenant} AND account_id=${accountId}
        AND message_id=${syntheticId("attachment")}`;
  }));
  await moveAttachment("Label_Personal");
  const manual = await run(queueReportRun(o, task.id, occurrence));
  await run(processReportRun(o.key));
  const noKey = await run(reportTasksState(o));
  assert.equal(noKey.runs[0].error_code, "review_key_required");
  assert.equal(noKey.runs[0].id, manual?.id);
  await dashboard(identity.writeManagedKey(sha256Digest(setup.token), {
    op: "register", keyId: key.keyId, publicKey: JSON.stringify(key.publicKey),
    wrappedPrivateKey: key.wrappedPrivateKey,
  }));
  const setAppointmentEligibility = (redacted: boolean) => run(Effect.gen(function* () {
    const db = yield* SqlClient.SqlClient;
    yield* db`UPDATE messages SET embedding=NULL,model=NULL,projection_redacted=${redacted}
      WHERE tenant_id=${o.tenant} AND account_id=${accountId} AND id=${syntheticId("appointment")}`;
  }));
  await setAppointmentEligibility(false);

  // Simulate an interrupted worker after it has claimed the original calendar.
  await run(Effect.gen(function* () {
    const db = yield* SqlClient.SqlClient;
    yield* db`UPDATE report_tasks SET next_at=${occurrence} WHERE tenant_id=${o.tenant} AND id=${task.id}`;
  }));
  const firstClaim = workerDatabase
    ? await interruptReportWorker(run, workerDatabase, task.id, "SIGKILL")
    : await run(Effect.gen(function* () {
        assert.deepEqual(yield* enqueueDueReports(o.key), { scheduled: 1, deferred: 0 });
        return yield* claimReportRun();
      }));
  assert.equal(firstClaim?.calendar.at, occurrence);
  assert.deepEqual(firstClaim?.calendar, preview.calendar);
  const grant = await run(liveReportTask(o, firstClaim!));
  const excluded = await run(searchForReport({
    tenantId: o.tenant, ownerId: grant.mailbox.owner, accountId,
    collectionId: grant.mailbox.collection_id, historyStart: grant.mailbox.history_start,
    folderKeys: grant.folderKeys, beforeInference: Effect.void,
  }, { mode: "keyword", query: "dentist OR gym", receivedRange: preview.calendar.received }));
  assert.deepEqual(excluded.hits, []);
  assert.equal(excluded.coverage[0].missingEmbeddings, 0);
  await run(Effect.gen(function* () {
    const db = yield* SqlClient.SqlClient;
    yield* db`UPDATE report_runs SET due=now() WHERE tenant_id=${o.tenant} AND id=${firstClaim!.id}`;
    yield* db`UPDATE report_tasks SET next_at=NULL WHERE tenant_id=${o.tenant} AND id=${task.id}`;
  }));
  if (workerDatabase) {
    const secondClaim = await interruptReportWorker(run, workerDatabase, task.id, "SIGTERM");
    assert.equal(secondClaim.id, firstClaim!.id);
    assert.notEqual(secondClaim.lease, firstClaim!.lease);
    assert.equal(secondClaim.attempts, 2);
    assert.deepEqual(secondClaim.calendar, preview.calendar);
    console.log("Report-worker process passed for heartbeat renewal, SIGKILL fencing, and immediate SIGTERM requeue.");
  }
  const execute = (selector = exactSelector) =>
    processReportRun(o.key).pipe(Effect.provideService(BillSelector, selector));
  await Promise.all([run(execute()), restart(execute())]);

  const decrypt = async (result: Awaited<ReturnType<typeof open>>) => {
    const opened = await compactDecrypt(result.envelope, key.privateKey);
    assert.equal(opened.protectedHeader.typ, "semality-report-v1");
    assert.match(String(opened.protectedHeader.rid), new RegExp(result.reportId + "$"));
    return JSON.parse(Buffer.from(opened.plaintext).toString());
  };
  const open = (id: string) => restart(openReportRun(o, id, task.id));
  const saved = await open(firstClaim!.id);
  assert.doesNotMatch(saved.envelope, /Cedar Water|CW-4827|72\.10/);
  const report = await decrypt(saved);
  assert.deepEqual(report.calendar, preview.calendar);
  assert.deepEqual(report.reasons, []);
  assert.deepEqual(report.bills.map((bill: { reference: string; status: string }) => [bill.reference, bill.status]),
    [["NB-7210", "paid"], ["CW-4827", "failed"], ["FE-6415", "scheduled"], ["NB-7211", "due"]]);
  assert.equal(report.bills[0].update.id, syntheticId("broadband-paid"));
  assert.match(report.bills[0].update.quote, /on\nDecember 2, 2026/);
  assert.equal(report.bills[1].update.id, syntheticId("water-failure"));
  assert.equal(report.bills[1].notice.id, syntheticId("water-notice"));

  if (process.argv.includes("--report-model")) {
    const actual = await run(queueReportRun(o, task.id, "2026-12-03T18:30:00Z"));
    await run(processReportRun(o.key));
    const actualReport = await decrypt(await open(actual!.id));
    const statuses = new Map(actualReport.bills.map((bill: { reference: string; status: string }) =>
      [bill.reference, bill.status]));
    assert.equal(statuses.get("CW-4827"), "failed");
    assert.equal(statuses.get("NB-7210"), "paid");
    assert.equal(statuses.get("NB-7211"), "due");
    assert.ok(statuses.has("FE-6415"));
    console.log("The configured local report model corroborated the synthetic failure, payment and separate installment.");
  }
  // Once the pending projection is eligible, its missing vector counts.
  await moveAttachment("INBOX");
  await setAppointmentEligibility(true);
  const later = await run(queueReportRun(o, task.id, "2026-12-03T19:00:00Z"));
  await run(execute());
  const partial = await decrypt(await open(later!.id));
  assert.ok(partial.reasons.includes("semantic_index_partial"));
  assert.ok(partial.reasons.includes("attachment_evidence_unavailable"));
  assert.equal(partial.coverage.missingEmbeddings, 1);
  assert.equal((await open(firstClaim!.id)).envelope, saved.envelope);
  const history = await run(reportTasksState(o));
  assert.equal(history.runs.filter((item) => item.trigger === "scheduled").length, 1);
  assert.ok(history.runs.some((item) => item.id === firstClaim!.id && item.state === "complete"
    && Date.parse(String(item.occurrence)) === Date.parse(occurrence)));
  assert.ok(history.runs.some((item) => item.id === later!.id && item.state === "partial"));
  const storage = await run(Effect.gen(function* () {
    const db = yield* SqlClient.SqlClient;
    return yield* db`SELECT calendar,snapshot_box,envelope FROM report_runs WHERE tenant_id=${o.tenant}`;
  }));
  assert.doesNotMatch(JSON.stringify(storage), /Cedar Water|CW-4827|furnace|Find bills|John Smith/i);
  await run(Effect.gen(function* () {
    const db = yield* SqlClient.SqlClient;
    const [row] = yield* db`SELECT r.retention_until>now() AND r.retention_until<=m.retention_until AS bounded
      FROM report_runs r JOIN messages m ON m.tenant_id=r.tenant_id AND m.account_id=${accountId} AND m.id=${syntheticId("water-failure")}
      WHERE r.tenant_id=${o.tenant} AND r.id=${later!.id}`;
    assert.equal(row.bounded, true);
    yield* db`UPDATE report_runs SET retention_until=statement_timestamp() WHERE tenant_id=${o.tenant} AND id=${later!.id}`;
  }));
  await assert.rejects(open(later!.id), { code: "report_unavailable" });
  assert.equal((await run(reportTasksState(o))).runs.find(r => r.id === later!.id)?.saved, false);
  assert.equal((await run(expireMail)).removed, 1);
  await run(Effect.gen(function* () {
    const db = yield* SqlClient.SqlClient;
    const [row] = yield* db`SELECT envelope,snapshot_box,key_id FROM report_runs WHERE tenant_id=${o.tenant} AND id=${later!.id}`;
    assert.deepEqual(row, { envelope: null, snapshot_box: null, key_id: null });
  }));
  const mapping = await run(identity.workspaceMapping(user));
  assert.ok(mapping);
  const original = () => restart(scoped(openReportCitation(o, firstClaim!.id, task.id, syntheticId("water-failure")), {
    tenant: o.tenant, key: o.key, principalId: mapping.owner, hash: null,
  }));
  assert.equal(providerCalls(), initialProviderCalls);
  assert.deepEqual(await original(), { original: "https://mail.google.com/mail/#all/water-failure" });
  assert.ok(providerCalls() > initialProviderCalls);
  const invalidateSource = (valid: boolean) => run(Effect.gen(function* () {
    const db = yield* SqlClient.SqlClient;
    yield* db`UPDATE messages SET projection_redacted=${valid}
      WHERE tenant_id=${o.tenant} AND account_id=${accountId} AND id=${syntheticId("water-failure")}`;
  }));
  await invalidateSource(false);
  await assert.rejects(open(firstClaim!.id), { code: "report_source_changed" });
  await invalidateSource(true);

  // Pausing after the first selection must stop even the next derived query.
  const paused = await run(queueReportRun(o, task.id, "2026-12-03T19:30:00Z"));
  let selections = 0;
  const pauseAfterFind: typeof exactSelector = (stage, ...parameters) => Effect.gen(function* () {
    selections++;
    const rows = yield* exactSelector(stage, ...parameters);
    yield* saveReportTask(o, task.id, { ...definition, enabled: false }, false);
    return rows;
  });
  await run(execute(pauseAfterFind));
  assert.equal(selections, 1);
  assert.equal((await run(reportTasksState(o))).runs.find(r => r.id === paused!.id)?.error_code, "report_grant_changed");
  await run(saveReportTask(o, task.id, definition, false));

  // The same inference call can finish after an authorized folder change, but
  // neither it nor a historical report can disclose mail under the old grant.
  const narrow = await run(queueReportRun(o, task.id, "2026-12-03T20:00:00Z"));
  const narrowDuringInference: typeof exactSelector = (stage, ...parameters) => Effect.gen(function* () {
    if (stage === "update") yield* Effect.promise(() => run(Effect.gen(function* () {
      const db = yield* SqlClient.SqlClient;
      yield* db`UPDATE mailbox_connections SET folder_version=folder_version+1
        WHERE tenant_id=${o.tenant} AND account_id=${accountId}`;
    })));
    return yield* exactSelector(stage, ...parameters);
  });
  await run(execute(narrowDuringInference));
  await assert.rejects(open(narrow!.id), { code: "report_unavailable" });
  await assert.rejects(open(firstClaim!.id), { code: "report_grant_changed" });
  const afterRevocation = providerCalls();
  await assert.rejects(original(), { code: "report_grant_changed" });
  assert.equal(providerCalls(), afterRevocation);
  if (recoveryContainer) {
    // Reauthorize the new scope. Shorten one source's lifetime before the worker takes its snapshot.
    await run(saveReportTask(o, task.id, definition, true));
    const early = syntheticId("heat-notice");
    const late = syntheticId("water-failure");
    const unopened = await run(queueReportRun(o, task.id, "2026-12-03T20:30:00Z"));
    assert.ok(unopened);
    await run(Effect.gen(function* () {
      const db = yield* SqlClient.SqlClient;
      yield* db`UPDATE messages SET retention_until=date_trunc('second',clock_timestamp())+interval '30 seconds'
        WHERE tenant_id=${o.tenant} AND account_id=${accountId} AND id=${early}`;
    }));
    await run(execute());
    const state = await run(reportTasksState(o));
    assert.equal(state.runs.find(r => r.id === unopened.id)?.saved, true);
    await verifyUnopenedReportRecovery(recoveryContainer, {
      tenant: o.tenant, gmail: accountId, report: unopened.id, early, late,
    });
    await assert.rejects(open(unopened.id), { code: "report_unavailable" });
    assert.equal((await run(expireMail)).removed, 2);
    assert.equal((await run(expireMail)).removed, 0);
    console.log("The unopened report and its first expiring source were removed on both live and restored fixture databases.");
  }
  console.log("Scheduled Gmail report passed for fixed retry dates, database claims, cited status updates, encrypted reopening, coverage, and grant narrowing.");
}
