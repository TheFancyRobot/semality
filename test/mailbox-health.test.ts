import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { test } from "node:test";
import { PgliteClient } from "@effect/sql-pglite";
import { ConfigProvider, Effect } from "effect";
import { openEmbeddedDemo } from "../scripts/embedded-db.ts";
import { mailboxHealth } from "../scripts/mailbox-health.ts";
import { encrypt } from "../src/privacy.ts";

test("operator health counts active connections without exposing mail, IDs or error text", async t => {
  const { db } = await openEmbeddedDemo();
  const services = PgliteClient.layer({ liveClient: db });
  t.after(() => db.close());
  const key = randomBytes(32);
  const read = (limit = "900") => Effect.runPromise(mailboxHealth.pipe(
    Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromEnvRecord({
      OAUTH_STORAGE_KEY: key.toString("hex"), MAILBOX_MAX_SYNC_AGE_SECONDS: limit,
    })),
    Effect.provide(services),
  ));
  assert.equal((await read("")).sync.maxAgeSeconds, null);
  for (const invalid of ["0", "-1", "1.5", "1e3", " 12", "9007199254740992"])
    await assert.rejects(read(invalid), { code: "invalid_health_config" });
  assert.equal((await read()).status, "ok");
  const tenant = randomUUID(), mailbox = randomUUID(), collection = randomUUID();
  await db.query("INSERT INTO accounts(tenant_id,id,provider) VALUES ($1,$2,'gmail')", [tenant, mailbox]);
  await db.query("INSERT INTO collections VALUES ($1,$2,$3)", [tenant, mailbox, collection]);
  await db.query(`INSERT INTO mailbox_connections(tenant_id,account_id,collection_id,provider,refresh_box)
    VALUES ($1,$2,$3,'gmail','private-marker')`, [tenant, mailbox, collection]);
  await db.exec("SET ROLE gateway_writer");
  assert.equal((await read()).status, "partial");
  await db.exec("UPDATE accounts SET synced_at=now()-interval '1 hour'");
  const stale = await read();
  assert.equal(stale.status, "attention");
  assert.equal(stale.sync.overBudget, 1);
  assert.ok(stale.sync.oldestCheckpointSeconds! >= 3600);
  assert.equal((await read("7200")).status, "ok");
  await db.exec("UPDATE mailbox_connections SET last_sync_error='local_privacy_analysis_failed'");
  assert.equal((await read("7200")).sync.detectorFailures, 1);
  await db.exec("UPDATE mailbox_connections SET last_sync_error='private-marker@example.test'");
  const failed = await read("7200");
  assert.equal(failed.sync.failed, 1);
  for (const value of [tenant, mailbox, "gmail", "private-marker", key.toString("hex")])
    assert.equal(JSON.stringify(failed).includes(value), false);
  const paused = encrypt(key, [tenant, mailbox, "folders"].join("/"), { subject: "", body: "[]" });
  await db.query("UPDATE mailbox_connections SET folder_selection_box=$1", [paused]);
  assert.equal((await read()).sync.paused, 1);
  assert.equal((await read()).status, "ok");
  await db.exec("RESET ROLE");
  const user = randomUUID(), owner = randomUUID();
  await db.query("INSERT INTO principals VALUES ($1,$2,'test')", [tenant, owner]);
  await db.query("INSERT INTO workspaces(tenant_id,owner_id) VALUES ($1,$2)", [tenant, owner]);
  await db.query(`INSERT INTO user_accounts(id,username,password_hash,global_role,disabled_at)
    VALUES ($1,'disabled.user','fixture','user',now())`, [user]);
  await db.query("INSERT INTO user_workspaces VALUES ($1,$2,$3)", [user, tenant, randomUUID()]);
  await db.exec("UPDATE mailbox_connections SET folder_selection_box=NULL; SET ROLE gateway_writer");
  assert.equal((await read()).sync.disabled, 1);
  assert.equal((await read()).status, "ok");
  await db.exec("RESET ROLE; UPDATE user_accounts SET disabled_at=NULL; SET ROLE gateway_writer");
  await db.exec("UPDATE mailbox_connections SET last_sync_error=NULL; UPDATE accounts SET synced_at=now()");
  await db.query(`INSERT INTO messages(tenant_id,account_id,id,thread_id,received_at,revision,payload,terms,projection_revision,projection_redacted)
    VALUES ($1,$2,gen_random_uuid(),gen_random_uuid(),now(),1,'private-marker','',1,true)`, [tenant, mailbox]);
  await db.exec(`UPDATE embedding_jobs SET attempts=5,last_error='inference_unavailable';
    UPDATE messages SET category_attempts=5`);
  const blocked = await read();
  assert.equal(blocked.status, "attention");
  assert.equal(blocked.index.failedEmbeddings, 1);
  assert.equal(blocked.index.failedClassifications, 1);
  assert.equal(blocked.index.inferenceErrors, 1);
  await db.exec(`UPDATE embedding_jobs SET last_error='embedding_source_changed';
    UPDATE messages SET category_lease=gen_random_uuid(),category_due=now()+interval '1 minute'`);
  const interrupted = await read();
  assert.equal(interrupted.index.sourceChanges, 1);
  assert.equal(interrupted.index.inferenceErrors, 0);
  assert.equal(interrupted.index.failedClassifications, 0);
  await db.exec("UPDATE messages SET category_due=now()-interval '1 second'");
  assert.equal((await read()).index.failedClassifications, 1);
  await db.exec("UPDATE embedding_jobs SET last_error='embedding_check_unavailable'");
  assert.equal((await read()).index.sourceCheckErrors, 1);
  await db.exec("RESET ROLE; UPDATE user_accounts SET disabled_at=now(); SET ROLE gateway_writer");
  assert.equal((await read()).status, "ok");
  assert.equal((await read()).index.embeddings, 0);
  await db.exec("RESET ROLE; UPDATE user_accounts SET disabled_at=NULL; SET ROLE gateway_writer");
  assert.equal((await read()).status, "attention");
  await db.exec("UPDATE messages SET retention_until=now()");
  assert.equal((await read()).status, "ok");
  const work = randomUUID(), recipient = randomUUID(), inbox = randomUUID();
  await db.query("INSERT INTO principals VALUES ($1,$2,'review')", [tenant, recipient]);
  await db.query("INSERT INTO accounts(tenant_id,id,provider,review_principal) VALUES ($1,$2,'microsoft365',$3)", [tenant, work, recipient]);
  await db.query("INSERT INTO collections VALUES ($1,$2,$3)", [tenant, work, inbox]);
  await db.query(`INSERT INTO mailbox_connections(tenant_id,account_id,collection_id,provider,oauth_client_kind,refresh_box)
    VALUES ($1,$2,$3,'microsoft365','web','fixture')`, [tenant, work, inbox]);
  assert.equal((await read()).sync.paused, 1);
  assert.equal((await read()).status, "ok");
  await db.query("INSERT INTO access_grants VALUES ($1,$2,$3,$4,true)", [tenant, recipient, work, inbox]);
  assert.equal((await read()).sync.paused, 0);
  assert.equal((await read()).status, "partial");
  await db.exec("RESET ROLE; SET ROLE gateway_api");
  await assert.rejects(read());
});
