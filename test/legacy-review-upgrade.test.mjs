import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import { test } from "node:test";
import { PGlite } from "@electric-sql/pglite";
import { vector } from "@electric-sql/pglite-pgvector";
import { PgliteClient } from "@effect/sql-pglite";
import { Effect, ManagedRuntime } from "effect";
import { SqlClient } from "effect/sql";
import { applyEmbeddedMigration } from "../scripts/embedded-db.ts";
import { readPrivateReview, reviewKey } from "../src/review-keys.ts";
import { managedKey } from "../src/identity/store.ts";

for (const withVault of [false, true]) test(
  `a database upgrade preserves the original wraps, ciphertext and grant ${withVault ? "with" : "without"} an account vault`,
  async (t) => {
  const f = JSON.parse(await readFile(new URL("./fixtures/legacy-review-v1.json", import.meta.url), "utf8"));
  const { tenant, recipient, key, recoveryWrap } = f.profile;
  const { accountId, messageId, threadId, receivedAt } = f.ref;
  const collection = randomUUID(), owner = randomUUID(), user = randomUUID();
  const session = randomBytes(32), credential = "review_" + randomBytes(32).toString("hex");
  const tokenHash = createHash("sha256").update(credential).digest("hex");
  const db = await PGlite.create({ extensions: { vector } });
  const runtime = ManagedRuntime.make(PgliteClient.layer({ liveClient: db }));
  t.after(async () => { await runtime.dispose(); await db.close(); });
  const files = (await readdir(new URL("../migrations/", import.meta.url))).filter(f => f.endsWith(".sql")).sort();
  const legacy = "036-system-inference.sql";
  assert.ok(files.includes(legacy));
  for (const name of files.filter(n => n <= legacy)) await applyEmbeddedMigration(db, name);

  // Build the legacy rows under their original foreign keys, RLS policies and
  // grants before applying newer migrations. Only public synthetic data enters.
  await db.transaction(async tx => {
    await tx.query("INSERT INTO principals (tenant_id,id,token_hash) VALUES ($1,$2,$3),($1,$4,$5)",
      [tenant, recipient, tokenHash, owner, randomBytes(32).toString("hex")]);
    await tx.query("INSERT INTO accounts (tenant_id,id,provider,review_principal) VALUES ($1,$2,'synthetic',$3)",
      [tenant, accountId, recipient]);
    await tx.query("INSERT INTO collections (tenant_id,account_id,id) VALUES ($1,$2,$3)", [tenant, accountId, collection]);
    await tx.query("INSERT INTO access_grants (tenant_id,principal_id,account_id,collection_id,read_messages) VALUES ($1,$2,$3,$4,true)",
      [tenant, recipient, accountId, collection]);
    await tx.query("INSERT INTO review_keys (tenant_id,principal_id,key_id,public_key,wrapped_private_key) VALUES ($1,$2,$3,$4,$5)",
      [tenant, recipient, key.keyId, key.publicKey, key.wrappedPrivateKey]);
    await tx.query("INSERT INTO private_review_items (tenant_id,account_id,collection_id,id,principal_id,key_id,thread_id,received_at,folder_keys,seen_version,envelope,label_envelope) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'{}',1,$9,$10)",
      [tenant, accountId, collection, messageId, recipient, key.keyId, threadId, receivedAt, f.message, f.labels]);
    await tx.query("INSERT INTO thread_assessments (tenant_id,account_id,thread_id,fingerprint,due,result_box) VALUES ($1,$2,$3,'fixture',now(),$4)",
      [tenant, accountId, threadId, f.thread]);
    await tx.query("INSERT INTO workspaces (tenant_id,owner_id) VALUES ($1,$2)", [tenant, owner]);
    await tx.query("INSERT INTO user_accounts (id,username,password_hash) VALUES ($1,'fixture.owner','fixture')", [user]);
    await tx.query("INSERT INTO user_workspaces (user_id,tenant_id,review_principal_id) VALUES ($1,$2,$3)", [user, tenant, recipient]);
    await tx.query("INSERT INTO user_sessions (digest,user_id,expires_at) VALUES ($1,$2,now()+interval '1 hour')", [session, user]);
    await tx.query("INSERT INTO user_recovery (user_id,version,phrase_digest) VALUES ($1,1,$2)", [user, randomBytes(32)]);
    await tx.query("INSERT INTO review_recovery_wraps (user_id,tenant_id,principal_id,key_id,kit_version,recovery_wrap) VALUES ($1,$2,$3,$4,1,$5)",
      [user, tenant, recipient, key.keyId, recoveryWrap]);
    const task = randomUUID(), grant = randomUUID();
    await tx.query("INSERT INTO report_tasks (tenant_id,id,account_id,grant_id,folder_version,config_box,enabled) VALUES ($1,$2,$3,$4,0,'fixture',false)",
      [tenant, task, accountId, grant]);
    await tx.query("INSERT INTO report_runs (tenant_id,task_id,id,grant_id,config_version,occurrence,trigger,calendar,state,key_id,envelope) VALUES ($1,$2,$3,$4,1,now(),'manual','{}','complete',$5,$6)",
      [tenant, task, f.reportId.split("/")[0], grant, key.keyId, f.report]);
  });
  for (const name of files.filter(n => n > legacy)) {
    await applyEmbeddedMigration(db, name);
    if (withVault && name === "038-opaque-account-vaults.sql") {
      await db.query("INSERT INTO account_vaults(user_id,vault_id,password_wrap,recovery_wrap,recipient_id,recipient_wrap) VALUES ($1,$2,'password','backup',$3,'recipient')",
        [user,randomUUID(),key.keyId]);
    }
  }
  assert.deepEqual((await db.query("SELECT hybrid_required FROM review_keys")).rows, [{hybrid_required:withVault}]);

  const withRole = (roleCommand, operation) => runtime.runPromise(Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    return yield* sql.withTransaction(Effect.gen(function* () {
      yield* sql.unsafe(roleCommand);
      return yield* operation;
    }));
  }));
  const source = { accountId, messageId };
  const privateReview = () => withRole("SET LOCAL ROLE gateway_api", readPrivateReview(credential, source));
  assert.deepEqual(await privateReview(), { envelope: f.message, labelEnvelope: f.labels });
  // Once a workspace is managed, this bearer can still read authorized
  // ciphertext, but only a live account session can fetch the key wraps.
  assert.equal((await withRole("SET LOCAL ROLE gateway_api", reviewKey(credential))).key, null);
  const recovered = await withRole("SET LOCAL ROLE gateway_dashboard", managedKey(session));
  assert.equal(recovered.key.keyId, key.keyId);
  assert.deepEqual(recovered.key.publicKey, key.publicKey);
  assert.equal(recovered.key.wrappedPrivateKey, key.wrappedPrivateKey);
  assert.equal(recovered.recoveryWrap, recoveryWrap);
  assert.deepEqual((await db.query("SELECT result_box FROM thread_assessments")).rows, [{ result_box: f.thread }]);
  assert.deepEqual((await db.query("SELECT key_id,envelope FROM report_runs")).rows, [{ key_id: key.keyId, envelope: f.report }]);

  await db.query("UPDATE access_grants SET read_messages=false WHERE tenant_id=$1 AND principal_id=$2", [tenant, recipient]);
  await assert.rejects(privateReview(), { code: "review_unavailable" });
});
