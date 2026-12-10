import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { setTimeout as delay } from "node:timers/promises";
import { Effect } from "effect";
import { SqlClient } from "effect/sql";
import { pack } from "../src/workspace/store.ts";
import { renewReportLease } from "../src/tasks/report-runner.ts";
import {
  claimReportRun,
  enqueueDueReports,
  failExpiredReportRuns,
  reportAttemptSeconds,
  reportMaxAttempts,
  type ReportRun,
} from "../src/tasks/report-store.ts";

type Run = <A, E>(effect: Effect.Effect<A, E, SqlClient.SqlClient>) => Promise<A>;

export async function interruptReportWorker(
  run: Run,
  database: string,
  task: string,
  signal: "SIGKILL" | "SIGTERM",
) {
  const requested = Promise.withResolvers<void>();
  const model = createServer((request, response) => {
    request.resume();
    request.once("end", () => {
      if (request.url === "/v1/embeddings") {
        response.setHeader("content-type", "application/json");
        response.end(JSON.stringify({ data: [{ embedding: [1, ...Array(383).fill(0)] }] }));
      } else {
        assert.equal(request.url, "/v1/chat/completions");
        requested.resolve();
      }
    });
  });
  model.listen(0, "127.0.0.1");
  await once(model, "listening");
  const address = model.address();
  assert.ok(address && typeof address !== "string");
  const child = spawn(process.execPath, ["src/main.ts", "report-worker"], {
    env: {
      ...process.env,
      DATABASE_URL: database,
      EMBEDDING_URL: "http://127.0.0.1:" + address.port + "/v1/embeddings",
      ACTION_ITEMS_URL: "http://127.0.0.1:" + address.port + "/v1/chat/completions",
      REPORT_MODEL: "synthetic-report",
      REPORT_WORKER_CONCURRENCY: "2",
    },
    stdio: ["ignore", "ignore", "pipe"],
  });
  const exited = once(child, "exit");
  let stderr = "";
  child.stderr.on("data", (line) => { stderr += line; });
  const current = () => run(Effect.gen(function* () {
    const db = yield* SqlClient.SqlClient;
    const [row] = yield* db<ReportRun & { due: string; state: string }>`
      SELECT tenant_id,task_id,id,grant_id,config_version,calendar,lease,attempts,due::text,state
      FROM report_runs WHERE task_id=${task} AND trigger='scheduled' ORDER BY occurrence DESC LIMIT 1`;
    return row;
  }));
  try {
    await Promise.race([
      requested.promise,
      exited.then(() => { throw Error("Report worker exited before inference: " + stderr); }),
      delay(15_000, undefined, { ref: false }).then(() => { throw Error("Report worker never started inference"); }),
    ]);
    const claimed = await current();
    assert.equal(claimed.state, "running");
    assert.ok(claimed.lease);
    if (signal === "SIGKILL") {
      // The server holds the model request until interruption. Observe renewal
      // from the actual heartbeat before simulating a process crash.
      const deadline = Date.now() + 19_000;
      let renewed = false;
      while (Date.now() < deadline) {
        const latest = await current();
        assert.equal(latest.lease, claimed.lease);
        if (Date.parse(latest.due) > Date.parse(claimed.due)) {
          renewed = true;
          break;
        }
        await delay(200);
      }
      assert.ok(renewed, "The report worker did not renew its lease");
    }
    child.kill(signal);
    const exit = await exited;
    assert.deepEqual(exit, signal === "SIGKILL" ? [null, signal] : [0, null], stderr);
    const after = await current();
    if (signal === "SIGTERM") {
      assert.equal(after.state, "queued");
      assert.equal(after.lease, null);
    } else {
      assert.equal(after.lease, claimed.lease);
      assert.equal(await run(claimReportRun()), undefined);
    }
    return claimed;
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await exited.catch(() => {});
    await new Promise<void>((resolve) => {
      model.close(() => resolve());
      model.closeAllConnections();
    });
  }
}

export async function verifyReportWorkerBurst(run: Run, second: Run, dashboard: Run, key: Buffer) {
  const at = new Date(Math.floor(Date.now() / 60_000) * 60_000 - 60_000);
  const occurrence = at.toISOString();
  const schedule = { weekday: at.getUTCDay() || 7, time: occurrence.slice(11, 16) };
  const workspaces = Array.from({ length: 96 }, (_, index) => ({
    tenant: randomUUID(), user: randomUUID(), owner: randomUUID(), account: randomUUID(),
    username: "report.burst." + index,
  }));
  const tasks = workspaces.flatMap((workspace, index) =>
    Array.from({ length: index === 0 ? 2 : 1 }, () => {
      const id = randomUUID();
      const config = {
        name: "Synthetic load", accountId: workspace.account, folders: null, days: 20, timezone: "UTC",
        schedule, steps: ["Find the bills"], enabled: true,
      };
      return {
        tenant: workspace.tenant, account: workspace.account, id, grant_id: randomUUID(),
        box: pack({ tenant: workspace.tenant, token: "", key },
          "report-task/" + id, JSON.stringify(config)),
      };
    }),
  );
  await dashboard(Effect.gen(function* () {
    const db = yield* SqlClient.SqlClient;
    yield* db.withTransaction(Effect.gen(function* () {
      const rows = db`jsonb_to_recordset(${JSON.stringify(workspaces)}::jsonb)
        AS w(tenant uuid,"user" uuid,owner uuid,account uuid,username text)`;
      yield* db`INSERT INTO principals (tenant_id,id,token_hash)
        SELECT tenant,owner,owner::text FROM ${rows}`;
      yield* db`INSERT INTO workspaces (tenant_id,owner_id) SELECT tenant,owner FROM ${rows}`;
      yield* db`INSERT INTO user_accounts (id,username,password_hash)
        SELECT "user",username,'synthetic-only' FROM ${rows}`;
      yield* db`INSERT INTO user_workspaces (user_id,tenant_id,review_principal_id)
        SELECT "user",tenant,owner FROM ${rows}`;
      yield* db`INSERT INTO accounts (tenant_id,id,provider) SELECT tenant,account,'gmail' FROM ${rows}`;
      yield* db`INSERT INTO report_tasks (tenant_id,id,account_id,grant_id,folder_version,config_box,enabled,next_at)
        SELECT tenant,id,account,grant_id,1,box,true,${occurrence}::timestamptz
        FROM jsonb_to_recordset(${JSON.stringify(tasks)}::jsonb)
          AS s(tenant uuid,id uuid,account uuid,grant_id uuid,box text)`;
    }));
  }));

  const selected = await Promise.all(
    [run, second, run, second].map((runtime) => runtime(enqueueDueReports(key))),
  );
  assert.equal(selected.reduce((sum, item) => sum + item.scheduled, 0), tasks.length);
  assert.equal((await run(enqueueDueReports(key))).scheduled, 0);
  const busyWorkspace = workspaces[0].tenant;
  await run(Effect.gen(function* () {
    const db = yield* SqlClient.SqlClient;
    // Make both jobs for one workspace the first candidates for every worker.
    yield* db`UPDATE report_runs SET due='-infinity' WHERE tenant_id=${busyWorkspace}`;
  }));
  const calls = Array.from({ length: 12 }, (_, n) => n % 2 === 0 ? run : second);
  const claims = (await Promise.all(calls.map((runtime) => runtime(claimReportRun()))))
    .filter((job) => job !== undefined);
  assert.equal(claims.length, calls.length);
  assert.equal(new Set(claims.map((job) => job.tenant_id)).size, claims.length);
  assert.equal(new Set(claims.map((job) => job.id)).size, claims.length);
  assert.ok(claims.every((job) => job.calendar.at === at.toISOString().replace(".000", "")));

  const victim = claims.find((job) => job.tenant_id === busyWorkspace);
  assert.ok(victim);
  assert.ok(await second(renewReportLease(victim)));
  await run(Effect.gen(function* () {
    const db = yield* SqlClient.SqlClient;
    yield* db`UPDATE report_runs SET attempt_started_at=
        statement_timestamp()-${reportAttemptSeconds}::int * interval '1 second'
      WHERE tenant_id=${victim.tenant_id} AND id=${victim.id}`;
  }));
  assert.equal(await run(renewReportLease(victim)), false);
  const forceExpiry = () => run(Effect.gen(function* () {
    const db = yield* SqlClient.SqlClient;
    yield* db`UPDATE report_runs SET
        attempt_started_at=statement_timestamp()-${reportAttemptSeconds}::int * interval '1 second',
        due='-infinity' WHERE tenant_id=${victim.tenant_id} AND id=${victim.id}`;
  }));
  await forceExpiry();
  assert.equal(await run(renewReportLease(victim)), false);
  const retry = await second(claimReportRun());
  assert.equal(retry?.id, victim.id);
  assert.deepEqual(retry?.calendar, victim.calendar);
  assert.equal(retry?.attempts, 2);
  assert.notEqual(retry?.lease, victim.lease);
  assert.equal(await run(renewReportLease(victim)), false);
  await forceExpiry();
  const last = await run(claimReportRun());
  assert.equal(last?.id, victim.id);
  assert.equal(last?.attempts, reportMaxAttempts);
  await forceExpiry();
  assert.equal(await run(failExpiredReportRuns), 1);
  const [exhausted] = await run(Effect.gen(function* () {
    const db = yield* SqlClient.SqlClient;
    return yield* db`SELECT state,error_code FROM report_runs WHERE id=${victim.id}`;
  }));
  assert.deepEqual(exhausted, { state: "failed", error_code: "report_worker_interrupted" });

  // A corrupt schedule can't hold up other tenants or lose its occurrence.
  const [corrupt, healthy] = tasks.slice(-2);
  await run(Effect.gen(function* () {
    const db = yield* SqlClient.SqlClient;
    yield* db`UPDATE report_tasks SET next_at=${occurrence},config_box='invalid' WHERE id=${corrupt.id}`;
    yield* db`UPDATE report_tasks SET next_at=${occurrence} WHERE id=${healthy.id}`;
    yield* db`DELETE FROM report_runs WHERE id IN (
      SELECT id FROM report_runs WHERE task_id IN (${corrupt.id},${healthy.id})
    )`;
  }));
  assert.deepEqual(await run(enqueueDueReports(key)), { scheduled: 1, deferred: 1 });
  assert.deepEqual(await run(enqueueDueReports(key)), { scheduled: 0, deferred: 0 });
  const backlogged = tasks[1];
  const missed = new Date(at.getTime() - 14 * 86_400_000).toISOString();
  await run(Effect.gen(function* () {
    const db = yield* SqlClient.SqlClient;
    yield* db`DELETE FROM report_runs WHERE tenant_id=${backlogged.tenant} AND task_id=${backlogged.id}`;
    yield* db`UPDATE report_tasks SET next_at=${missed} WHERE id=${backlogged.id}`;
  }));
  assert.equal((await run(enqueueDueReports(key))).scheduled, 1);
  assert.equal((await second(enqueueDueReports(key))).scheduled, 0);
  const [catchup] = await run(Effect.gen(function* () {
    const db = yield* SqlClient.SqlClient;
    return yield* db<{ occurrence: string }>`UPDATE report_runs SET state='failed',lease=NULL
      WHERE tenant_id=${backlogged.tenant} AND task_id=${backlogged.id} RETURNING occurrence::text`;
  }));
  assert.equal(Date.parse(catchup.occurrence), Date.parse(missed));
  assert.equal((await second(enqueueDueReports(key))).scheduled, 1);
  console.log("Report worker burst passed for 97 occurrences, concurrent claims, lease fencing, bounded retries, and isolated schedule failures.");
}
