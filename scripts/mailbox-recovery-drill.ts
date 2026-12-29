import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import {
  createCipheriv,
  createDecipheriv,
  randomBytes,
  randomUUID,
} from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { decrypt } from "../src/privacy.ts";

// Only the disposable native fixture supplies a source container and recovery records.
function docker(
  args: string[],
  input?: string | Buffer,
  env?: NodeJS.ProcessEnv,
) {
  return execFileSync("docker", args, {
    input,
    env,
    stdio: "pipe",
    maxBuffer: 32 * 1024 * 1024,
    timeout: 60_000,
  });
}

export function snapshotFixture(container: string) {
  assert.match(
    docker(["inspect", "-f", "{{.Name}}", container]).toString().trim(),
    /^\/semality-smoke-[a-f0-9-]+$/,
  );
  const dump = docker([
    "exec",
    container,
    "pg_dump",
    "-Fc",
    "-U",
    "postgres",
    "-d",
    "semality",
  ]);
  const key = randomBytes(32);
  const iv = randomBytes(12);
  try {
    const cipher = createCipheriv("aes-256-gcm", key, iv);
    const encrypted = Buffer.concat([cipher.update(dump), cipher.final()]);
    return {
      key,
      archive: Buffer.concat([iv, cipher.getAuthTag(), encrypted]),
    };
  } finally {
    dump.fill(0);
  }
}

function openArchive(archive: Buffer, key: Buffer) {
  const decipher = createDecipheriv(
    "aes-256-gcm",
    key,
    archive.subarray(0, 12),
  );
  decipher.setAuthTag(archive.subarray(12, 28));
  return Buffer.concat([
    decipher.update(archive.subarray(28)),
    decipher.final(),
  ]);
}

async function until(check: () => boolean, description: string) {
  for (let i = 0; i < 100; i++) {
    if (check()) return;
    await delay(200);
  }
  throw Error(description);
}

async function withRestoredFixture(
  snapshot: ReturnType<typeof snapshotFixture>,
  records: Record<string, string>,
  check: (fixture: {
    sql: (statement: string) => string; name: string; args: string[]; ready: () => Promise<void>;
    restoreMs: number; encryptedArchiveBytes: number; quarantine: string;
  }) => Promise<void>,
) {
  const name = "semality-recovery-" + randomUUID();
  const dir = mkdtempSync(join(tmpdir(), "semality-recovery-"));
  const file = join(dir, "fixture.backup");
  const variables = Object.entries(records).flatMap(([key, value]) => [
    "-v",
    key + "=" + value,
  ]);
  const args = [
    "exec",
    "-i",
    name,
    "psql",
    "-XqAt",
    "-v",
    "ON_ERROR_STOP=1",
    "-U",
    "postgres",
    "-d",
    "recovery",
    ...variables,
  ];
  const sql = (statement: string) => docker(args, statement).toString().trim();
  const ready = () =>
    until(() => {
      try {
        docker([
          "exec",
          name,
          "pg_isready",
          "-h",
          "127.0.0.1",
          "-U",
          "postgres",
          "-d",
          "recovery",
        ]);
        return true;
      } catch {
        return false;
      }
    }, "The quarantined PostgreSQL instance did not start");
  let createdVolume = false;
  let createdContainer = false;
  try {
    writeFileSync(file, snapshot.archive, { mode: 0o600, flag: "wx" });
    const sealed = readFileSync(file);
    assert.throws(() => openArchive(sealed, randomBytes(32)));
    const damaged = Buffer.from(sealed);
    damaged[damaged.length - 1] ^= 1;
    assert.throws(() => openArchive(damaged, snapshot.key));

    docker(["volume", "create", name]);
    createdVolume = true;
    docker(
      [
        "create",
        "--name",
        name,
        "--network",
        "none",
        "--mount",
        "type=volume,source=" + name + ",target=/var/lib/postgresql/data",
        "-e",
        "POSTGRES_DB=recovery",
        "-e",
        "POSTGRES_PASSWORD",
        "pgvector/pgvector:pg16",
      ],
      undefined,
      { ...process.env, POSTGRES_PASSWORD: randomBytes(32).toString("hex") },
    );
    createdContainer = true;
    docker(["start", name]);
    await ready();
    assert.equal(
      docker(["inspect", "-f", "{{.HostConfig.NetworkMode}}", name])
        .toString()
        .trim(),
      "none",
    );
    sql(`CREATE ROLE gateway_api NOLOGIN;
      CREATE ROLE gateway_writer NOLOGIN;
      CREATE ROLE gateway_dashboard NOLOGIN IN ROLE gateway_writer;`);
    const restoreStart = performance.now();
    const dump = openArchive(sealed, snapshot.key);
    try {
      docker(
        [
          "exec",
          "-i",
          name,
          "pg_restore",
          "--single-transaction",
          "--exit-on-error",
          "--no-owner",
          "-U",
          "postgres",
          "-d",
          "recovery",
        ],
        dump,
      );
    } finally {
      dump.fill(0);
    }
    const restoreMs = Math.round(performance.now() - restoreStart);
    assert.equal(
      sql(
        "SELECT count(*) FROM pg_roles WHERE rolname IN ('gateway_api','gateway_writer','gateway_dashboard') AND NOT rolcanlogin",
      ),
      "3",
    );
    const quarantine = readFileSync(new URL("./quarantine-applications.sql", import.meta.url), "utf8");
    await check({ sql, name, args, ready, restoreMs, encryptedArchiveBytes: sealed.length, quarantine });
  } finally {
    snapshot.key.fill(0);
    rmSync(dir, { recursive: true, force: true });
    try {
      if (createdContainer) docker(["rm", "-f", name]);
    } finally {
      if (createdVolume) docker(["volume", "rm", name]);
    }
  }
}

export async function verifyUnopenedReportRecovery(
  container: string,
  records: { tenant: string; gmail: string; report: string; early: string; late: string },
) {
  await withRestoredFixture(snapshotFixture(container), records, async ({ sql, quarantine }) => {
    const remaining = sql(`SELECT greatest(0,extract(epoch FROM r.retention_until-clock_timestamp())*1000)::int
      FROM report_runs r JOIN messages a ON a.tenant_id=r.tenant_id AND a.account_id=:'gmail' AND a.id=:'early'
      JOIN messages b ON b.tenant_id=r.tenant_id AND b.account_id=a.account_id AND b.id=:'late'
      WHERE r.tenant_id=:'tenant' AND r.id=:'report' AND r.envelope IS NOT NULL AND r.snapshot_box IS NOT NULL
        AND r.key_id IS NOT NULL AND r.retention_until=a.retention_until AND a.retention_until<b.retention_until`);
    assert.match(remaining, /^\d+$/);
    assert.ok(Number(remaining) <= 30_000);
    await delay(Number(remaining) + 50);
    assert.equal(sql(quarantine), "2");
    assert.equal(sql(quarantine), "0");
    assert.equal(sql(`SELECT envelope IS NULL AND snapshot_box IS NULL AND key_id IS NULL
      FROM report_runs WHERE tenant_id=:'tenant' AND id=:'report'`), "t");
    assert.equal(sql(`SELECT id FROM messages WHERE tenant_id=:'tenant' AND account_id=:'gmail'
      AND id IN (:'early',:'late')`), records.late);
  });
}

export async function verifyFixtureRecovery(
  snapshot: ReturnType<typeof snapshotFixture>,
  records: {
    tenant: string;
    gmail: string;
    message: string;
    hotmail: string;
    principal: string;
    client: string;
    delivery: string;
  },
  contentKey: Buffer,
) {
  await withRestoredFixture(snapshot, records, async ({ sql, name, args, ready, restoreMs, encryptedArchiveBytes, quarantine }) => {
    const visible = () =>
      sql(`
      BEGIN;
      SET LOCAL ROLE gateway_api;
      SET LOCAL gateway.tenant TO :'tenant';
      SET LOCAL gateway.principal TO :'principal';
      SELECT count(*) FROM messages;
      COMMIT;`);
    assert.equal(sql("SELECT count(*) FROM mailbox_connections"), "2");
    assert.equal(sql("SELECT pg_has_role('gateway_dashboard','gateway_writer','USAGE')"), "t");
    const activeClient = () => sql(`SELECT count(*) FROM principals p
      CROSS JOIN LATERAL authenticate(p.token_hash) WHERE p.tenant_id=:'tenant' AND p.id=:'client'`);
    assert.equal(activeClient(), "1");
    sql(quarantine);
    sql(quarantine);
    assert.equal(activeClient(), "0");
    assert.equal(sql(`SELECT count(*) FROM application_events WHERE tenant_id=:'tenant'
      AND client_id=:'client' AND operation='revoke' AND version=2`), "1");
    assert.equal(sql("SELECT count(*) FROM application_clients WHERE revoked_at IS NULL"), "0");
    assert.equal(sql("SELECT count(*) FROM access_grants WHERE principal_id=:'client'"), "0");
    const deliveryState = () =>
      sql(
        "SELECT state || '/' || attempts FROM workspace_deliveries WHERE tenant_id=:'tenant' AND id=:'delivery'",
      );
    assert.equal(deliveryState(), "sending/1");
    assert.equal(
      sql("SELECT count(*) FROM workspace_runs WHERE tenant_id=:'tenant'"),
      "1",
    );
    sql(
      "BEGIN; UPDATE workspace_hooks SET enabled=false; UPDATE workspace_tasks SET enabled=false,next_at=NULL; COMMIT;",
    );
    const row = JSON.parse(
      sql(`SELECT json_build_object('id',id,'revision',revision,'payload',payload)
      FROM messages WHERE tenant_id=:'tenant' AND account_id=:'hotmail'`),
    );
    const identity = [
      records.tenant,
      records.hotmail,
      row.id,
      row.revision,
    ].join("/");
    assert.throws(() => decrypt(randomBytes(32), identity, row.payload));
    assert.match(decrypt(contentKey, identity, row.payload).body, /sprocket/);
    assert.equal(
      sql(
        "SELECT vector_dims(embedding) FROM messages WHERE account_id=:'hotmail' AND terms @@ plainto_tsquery('english','sprocket')",
      ),
      "384",
    );
    assert.equal(
      sql(
        "SELECT count(*) FROM messages WHERE id=:'message' AND account_id=:'gmail'",
      ),
      "1",
    );

    // Replay the two confirmed post-backup events from outside the snapshot.
    // Runtime logins stay disabled throughout, including between these checks.
    sql(`BEGIN;
      DELETE FROM mailbox_gaps WHERE tenant_id=:'tenant' AND account_id=:'gmail' AND message_id=:'message';
      DELETE FROM members WHERE tenant_id=:'tenant' AND account_id=:'gmail' AND message_id=:'message';
      DELETE FROM messages WHERE tenant_id=:'tenant' AND account_id=:'gmail' AND id=:'message';
      UPDATE accounts SET index_epoch=index_epoch+1 WHERE tenant_id=:'tenant' AND id=:'gmail';
      COMMIT;`);
    assert.equal(visible(), "1");
    assert.equal(
      sql(
        "SELECT count(*) FROM messages WHERE tenant_id=:'tenant' AND account_id=:'hotmail'",
      ),
      "1",
    );
    sql(`BEGIN;
      DELETE FROM mailbox_gaps WHERE tenant_id=:'tenant' AND account_id=:'hotmail';
      DELETE FROM mailbox_connections WHERE tenant_id=:'tenant' AND account_id=:'hotmail';
      DELETE FROM access_grants WHERE tenant_id=:'tenant' AND account_id=:'hotmail';
      DELETE FROM members WHERE tenant_id=:'tenant' AND account_id=:'hotmail';
      DELETE FROM messages WHERE tenant_id=:'tenant' AND account_id=:'hotmail';
      DELETE FROM collections WHERE tenant_id=:'tenant' AND account_id=:'hotmail';
      DELETE FROM accounts WHERE tenant_id=:'tenant' AND id=:'hotmail';
      COMMIT;`);
    assert.equal(visible(), "0");

    assert.equal(sql("SHOW fsync"), "on");
    assert.equal(sql("SHOW synchronous_commit"), "on");
    sql(
      "CREATE TABLE recovery_probe (id int PRIMARY KEY); INSERT INTO recovery_probe VALUES (1);",
    );
    const openTx = spawn("docker", args, {
      stdio: ["pipe", "ignore", "ignore"],
    });
    const exited = once(openTx, "exit");
    openTx.stdin.end(
      "SET application_name='recovery_open_tx'; BEGIN; INSERT INTO recovery_probe VALUES (2); SELECT pg_sleep(60);",
    );
    try {
      await until(
        () =>
          sql(
            "SELECT count(*) FROM pg_stat_activity WHERE application_name='recovery_open_tx' AND wait_event='PgSleep'",
          ) === "1",
        "Uncommitted transaction did not reach its checkpoint",
      );
      const crashStart = performance.now();
      docker(["kill", "--signal=KILL", name]);
      await exited;
      docker(["start", name]);
      await ready();
      const restartMs = Math.round(performance.now() - crashStart);
      assert.equal(sql("SELECT id FROM recovery_probe ORDER BY id"), "1");
      assert.equal(deliveryState(), "sending/1");
      assert.equal(
        sql(
          "SELECT (SELECT count(*) FROM workspace_hooks WHERE enabled) + (SELECT count(*) FROM workspace_tasks WHERE enabled)",
        ),
        "0",
      );
      assert.equal(visible(), "0");
      assert.equal(
        sql(`SELECT (SELECT count(*) FROM messages) + (SELECT count(*) FROM members)
        + (SELECT count(*) FROM embedding_jobs) + (SELECT count(*) FROM mailbox_message_folders)
        + (SELECT count(*) FROM mailbox_gaps) + (SELECT count(*) FROM mailbox_connections WHERE account_id=:'hotmail')
        + (SELECT count(*) FROM access_grants WHERE account_id=:'hotmail')`),
        "0",
      );
      assert.equal(
        sql(
          "SELECT count(*) FROM mailbox_connections WHERE account_id=:'gmail'",
        ),
        "1",
      );
      console.log(
        JSON.stringify({
          recovery: "passed",
          encryptedArchiveBytes,
          restoreMs,
          crashRestartMs: restartMs,
          appliedFixtureDeletionRecords: 2,
          restoredAppRevocationVerified: true,
          quarantinedWorkspaceDeliveries: 1,
          runtimeLogins: 0,
        }),
      );
    } finally {
      openTx.kill();
    }
  });
}
