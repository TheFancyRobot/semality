import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { Effect, Layer, ManagedRuntime } from "effect";
import { SqlClient } from "effect/sql";
import { PgliteClient } from "@effect/sql-pglite";
import { CompactEncrypt, calculateJwkThumbprint, compactDecrypt, exportJWK, generateKeyPair } from "jose";
import { openEmbeddedDemo } from "../scripts/embedded-db.ts";
import { protectReviewHistory } from "../src/workspace/review-history.ts";
import { reviewInfo } from "../src/review/hybrid.js";
import { activeRecipient } from "../src/private-review.ts";
import { reviewPrincipal } from "../src/review-grant.ts";
import { pack } from "../src/workspace/store.ts";
import { readThreadReviews } from "../src/workspace/thread-reviews.ts";
import { openReportRun } from "../src/tasks/report-runner.ts";
import { reportTemplate, reportDefinition, reportCalendar } from "../src/tasks/report-definition.ts";
import { Content } from "../src/services.ts";

test("hybrid activation and verified archive batches preserve messages, labels, thread fingerprints and report snapshots", async t => {
  const inheritedRollout = process.env.SEMALITY_HYBRID_ENROLLMENT;
  process.env.SEMALITY_HYBRID_ENROLLMENT = "active";
  t.after(() => {
    if (inheritedRollout === undefined) delete process.env.SEMALITY_HYBRID_ENROLLMENT;
    else process.env.SEMALITY_HYBRID_ENROLLMENT = inheritedRollout;
  });
  const {db} = await openEmbeddedDemo();
  const o = {tenant:randomUUID(),key:randomBytes(32),token:""};
  const runtime = ManagedRuntime.make(Layer.merge(PgliteClient.layer({ liveClient: db }),Layer.succeed(Content,{key:o.key} as never)));
  t.after(async () => { await runtime.dispose(); await db.close(); });
  const owner = randomUUID(), principal = reviewPrincipal(o.tenant,owner), user = randomUUID(), session = randomBytes(32);
  const vault = randomUUID(), mailbox = randomUUID(), collection = randomUUID(), message = randomUUID();
  const rsa = await generateKeyPair("RSA-OAEP-256",{modulusLength:3072,extractable:true});
  const jwk = await exportJWK(rsa.publicKey), kid = await calculateJwkThumbprint(jwk);
  const types = ["semality-review-v1","semality-review-labels-v1"];
  const envelopes = await Promise.all(types.map((typ,i) => new CompactEncrypt(Buffer.from(JSON.stringify({index:i})))
    .setProtectedHeader({alg:"RSA-OAEP-256",enc:"A256GCM",kid,typ,rid:[o.tenant,principal,mailbox,message].join("/")}).encrypt(rsa.publicKey)));
  await db.query("INSERT INTO principals VALUES ($1,$2,'owner'),($1,$3,'review')",[o.tenant,owner,principal]);
  await db.query("INSERT INTO workspaces(tenant_id,owner_id) VALUES ($1,$2)",[o.tenant,owner]);
  await db.query("INSERT INTO user_accounts(id,username,password_hash,global_role) VALUES ($1,'archive.user','fixture','user')",[user]);
  await db.query("INSERT INTO user_sessions(digest,user_id,expires_at) VALUES ($1,$2,now()+interval '1 hour')",[session,user]);
  await db.query("INSERT INTO accounts(tenant_id,id,provider,review_principal) VALUES ($1,$2,'gmail',$3)",[o.tenant,mailbox,principal]);
  await db.query("INSERT INTO collections VALUES ($1,$2,$3)",[o.tenant,mailbox,collection]);
  await db.query("INSERT INTO access_grants VALUES ($1,$2,$3,$4,true)",[o.tenant,principal,mailbox,collection]);
  await db.query("INSERT INTO review_keys(tenant_id,principal_id,key_id,public_key,wrapped_private_key) VALUES ($1,$2,$3,$4,'fixture-wrap')",[o.tenant,principal,kid,JSON.stringify(jwk)]);
  await db.query(`INSERT INTO private_review_items(tenant_id,account_id,collection_id,id,principal_id,key_id,thread_id,received_at,folder_keys,seen_version,envelope,label_envelope)
    VALUES ($1,$2,$3,$4,$5,$6,$4,now(),'{}',1,$7,$8)`,[o.tenant,mailbox,collection,message,principal,kid,...envelopes]);
  const rows = async () => (await db.query<{envelope:string;label_envelope:string;thread_generation:number}>(`SELECT envelope,label_envelope,thread_generation FROM private_review_items WHERE id=$1`,[message])).rows[0];
  const asDashboard = <A,E,R>(effect:Effect.Effect<A,E,R>) => runtime.runPromise(Effect.gen(function*(){
    const sql = yield* SqlClient.SqlClient;
    return yield* sql.withTransaction(Effect.gen(function*(){
      yield* sql.unsafe("SET LOCAL ROLE gateway_dashboard");
      return yield* effect;
    }));
  }) as Effect.Effect<A,E,SqlClient.SqlClient|Content>);
  const secondMessage = randomUUID();
  const extra = await new CompactEncrypt(Buffer.from('{"index":0}')).setProtectedHeader({alg:"RSA-OAEP-256",enc:"A256GCM",kid,
    typ:types[0],rid:[o.tenant,principal,mailbox,secondMessage].join("/")}).encrypt(rsa.publicKey);
  await db.query(`INSERT INTO private_review_items(tenant_id,account_id,collection_id,id,principal_id,key_id,thread_id,received_at,folder_keys,seen_version,envelope)
    VALUES ($1,$2,$3,$4,$5,$6,$7,now(),'{}',1,$8)`,[o.tenant,mailbox,collection,secondMessage,principal,kid,message,extra]);
  await db.query("INSERT INTO mailbox_connections(tenant_id,account_id,collection_id,provider,refresh_box) VALUES ($1,$2,$3,'hotmail','fixture')",
    [o.tenant,mailbox,collection]);
  const [thread] = await asDashboard(readThreadReviews(o.tenant,mailbox,[message]));
  types.push("semality-thread-review-v1","semality-report-v1");
  const legacy = (account:string,object:string,index:number) => new CompactEncrypt(Buffer.from(JSON.stringify({index})))
    .setProtectedHeader({alg:"RSA-OAEP-256",enc:"A256GCM",kid,typ:types[index],rid:[o.tenant,principal,account,object].join("/")}).encrypt(rsa.publicKey);
  envelopes.push(await legacy(mailbox,message,2));
  await db.query("INSERT INTO thread_assessments(tenant_id,account_id,thread_id,fingerprint,due,result_box) VALUES ($1,$2,$3,$4,now(),$5)",
    [o.tenant,mailbox,message,thread.version,envelopes[2]]);
  const indexed = randomUUID(), indexedCollection = randomUUID(), task = randomUUID(), grant = randomUUID(), report = randomUUID();
  await db.query("INSERT INTO accounts(tenant_id,id,provider) VALUES ($1,$2,'gmail')",[o.tenant,indexed]);
  await db.query("INSERT INTO collections VALUES ($1,$2,$3)",[o.tenant,indexed,indexedCollection]);
  await db.query("INSERT INTO mailbox_connections(tenant_id,account_id,collection_id,provider,refresh_box) VALUES ($1,$2,$3,'gmail','fixture')",
    [o.tenant,indexed,indexedCollection]);
  await db.query("INSERT INTO access_grants VALUES ($1,$2,$3,$4,true)",[o.tenant,owner,indexed,indexedCollection]);
  const definition = reportDefinition({...reportTemplate,enabled:true,accountId:indexed,folders:null,timezone:"UTC"});
  const calendar = reportCalendar(definition,"2026-12-03T16:00:00Z");
  const snapshot = JSON.stringify({sources:[],cited:[]});
  const snapshotBox = pack(o,"report-snapshot/"+report,snapshot);
  const reportId = report + "/" + createHash("sha256").update(snapshot).digest("hex");
  envelopes.push(await legacy(indexed,reportId,3));
  await db.query(`INSERT INTO report_tasks(tenant_id,id,account_id,grant_id,folder_version,config_box,enabled)
    VALUES ($1,$2,$3,$4,0,$5,true)`,[o.tenant,task,indexed,grant,pack(o,"report-task/"+task,JSON.stringify(definition))]);
  await db.query(`INSERT INTO report_runs(tenant_id,task_id,id,grant_id,config_version,occurrence,trigger,calendar,state,key_id,snapshot_box,envelope)
    VALUES ($1,$2,$3,$4,1,now(),'manual',$5,'complete',$6,$7,$8)`,[o.tenant,task,report,grant,JSON.stringify(calendar),kid,snapshotBox,envelopes[3]]);
  const previousFlag = process.env.SELF_HOSTED_GMAIL_TASKS;
  process.env.SELF_HOSTED_GMAIL_TASKS="true";
  t.after(()=>{ if (previousFlag===undefined) delete process.env.SELF_HOSTED_GMAIL_TASKS; else process.env.SELF_HOSTED_GMAIL_TASKS=previousFlag; });
  const original = await rows();
  await db.query("INSERT INTO account_vaults(user_id,vault_id,password_wrap,recovery_wrap,recipient_id,recipient_wrap) VALUES ($1,$2,'pw','recovery',$3,'rsa')",[user,vault,kid]);
  await db.query("INSERT INTO user_workspaces VALUES ($1,$2,$3)",[user,o.tenant,principal]);
  await assert.rejects(db.query("UPDATE private_review_items SET envelope='unsafe fallback'"),/hybrid review enrollment pending/);
  await assert.rejects(asDashboard(activeRecipient(o.tenant,principal,kid,jwk as never)));

  // The browser/worker integration checks the independent dual-key RSA + HPKE
  // challenge. Exercise its storage commit, failed consumption, CAS and replay.
  const script = "../src/review/vendor/hpke/wasm_exec.js";
  await import(script);
  const go = new (globalThis as any).Go();
  const instance = await WebAssembly.instantiate(await readFile(new URL("../src/review/vendor/hpke/review.wasm",import.meta.url)),go.importObject);
  void go.run(instance.instance);
  const hpke = (globalThis as any).semalityHPKE;
  const empty = new Uint8Array(), {publicKey,seed} = hpke("generate",empty,empty,empty);
  const keyId = "pq1-" + createHash("sha256").update(publicKey).digest("base64url");
  const proposal = {keyId,publicKey:Buffer.from(publicKey).toString("base64url"),seedWrap:"a".repeat(16)+"."+"a".repeat(64),legacyId:kid,vaultId:vault,revision:"1"};
  const proof = randomBytes(32);
  const start = () => db.query("SELECT begin_hybrid_review($1,$2,$3::jsonb)",[session,proof,JSON.stringify(proposal)]);
  const finish = async (bytes:Buffer) => (await db.query<{ok:boolean}>("SELECT finish_hybrid_review($1,$2) AS ok",[session,bytes])).rows[0].ok;
  await start(); assert.equal(await finish(randomBytes(32)),false);
  assert.equal(await finish(proof),true); assert.equal(await finish(proof),false);
  assert.equal((await asDashboard(activeRecipient(o.tenant,principal,kid,jwk as never))).hybrid?.id,keyId);
  await assert.rejects(db.query("UPDATE thread_assessments SET result_box='unsafe fallback'"),/hybrid review writer required/);
  await assert.rejects(db.query("UPDATE report_runs SET envelope='unsafe fallback'"),/hybrid review writer required/);
  await assert.rejects(db.query("UPDATE private_review_items SET label_envelope='unsafe fallback'"),/hybrid review writer required/);

  const run = (cursor:unknown,confirmations?:unknown) => asDashboard(protectReviewHistory(o,principal,session,cursor,confirmations));
  const confirm = async (stage: {type:string;envelope:string;account:string;object:string},index:number) => {
    const info = reviewInfo(keyId,o.tenant,principal,stage.account,stage.object,stage.type+"/archive-v1");
    const {jwe:inner,ticket} = JSON.parse(Buffer.from(hpke("open",seed,info,Buffer.from(stage.envelope.split(".")[2],"base64url"))).toString()) as {jwe:string;ticket:string};
    assert.equal(inner,stage.object===secondMessage ? extra : envelopes[index]);
    const {plaintext} = await compactDecrypt(inner,rsa.privateKey);
    assert.deepEqual(JSON.parse(Buffer.from(plaintext).toString()),{index});
    return createHash("sha256").update(ticket).update("\0").update(inner).digest("hex");
  };
  let batch = await run(null);
  assert.deepEqual((await run(null)).prepared,batch.prepared);
  assert.equal(batch.prepared.length,2);
  await db.exec("BEGIN; SET LOCAL ROLE gateway_writer");
  await db.query("DELETE FROM private_review_items WHERE id=$1",[message]);
  await db.exec("RESET ROLE");
  const staged = await db.query("SELECT id FROM review_archive_staging");
  await db.exec("ROLLBACK");
  assert.deepEqual(staged.rows,[{id:secondMessage}]);
  assert.equal((await run(null,["1".repeat(64)])).upgraded,0);
  const oldDigest = createHash("sha256").update(envelopes[0]).digest("hex");
  assert.equal((await run(null,[oldDigest])).upgraded,0,"access to an old ciphertext does not prove its proposed outer wrap opened");
  const expiring = batch.prepared[0];
  const expiringProof = await confirm(expiring,0);
  const expired = await runtime.runPromise(Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    return yield* sql.withTransaction(Effect.gen(function* () {
      // Expire the fixture after the transaction starts, before the dashboard consumes it.
      yield* sql`SELECT now()`;
      yield* Effect.sleep(20);
      const [ticket] = yield* sql<{expiredAfterStart:boolean}>`UPDATE review_archive_staging
        SET expires_at=clock_timestamp() WHERE session_digest=${session} AND kind='message' AND id=${expiring.object}
        RETURNING expires_at>now() AS "expiredAfterStart"`;
      assert.equal(ticket.expiredAfterStart,true);
      yield* sql.unsafe("SET LOCAL ROLE gateway_dashboard");
      return yield* protectReviewHistory(o,principal,session,null,[expiringProof]);
    }));
  }));
  assert.equal(expired.upgraded,0);
  assert.deepEqual(await rows(),original);
  batch = await run(null);
  const firstProof = await confirm(batch.prepared[0],0);
  await db.query("UPDATE access_grants SET read_messages=false");
  assert.equal((await run(null,[firstProof])).upgraded,0);
  assert.deepEqual(await rows(),original);
  await db.query("UPDATE access_grants SET read_messages=true");
  batch = await run(null);
  const committed = await run(null,await Promise.all(batch.prepared.map(item=>confirm(item,0))));
  assert.equal(committed.upgraded,2);
  assert.equal((await rows()).envelope,batch.prepared.find(item=>item.object===message)!.envelope);
  assert.equal((await rows()).thread_generation,original.thread_generation);
  assert.equal((await rows()).label_envelope,original.label_envelope);
  // Restart with a clean cursor. The already-upgraded message is skipped.
  batch = await run(null);
  assert.equal(batch.prepared.length,0);
  const cursor = batch.next;
  batch = await run(cursor);
  assert.equal((await run(cursor,[await confirm(batch.prepared[0],1)])).upgraded,1);
  assert.equal((await rows()).label_envelope,batch.prepared[0].envelope);
  assert.equal((await run(cursor,[firstProof])).upgraded,0);
  const threads = await run(batch.next);
  assert.equal(threads.prepared.length,1);
  const threadProof = await confirm(threads.prepared[0],2);
  await db.query("UPDATE access_grants SET read_messages=false WHERE principal_id=$1",[principal]);
  assert.equal((await run(batch.next,[threadProof])).upgraded,0);
  await db.query("UPDATE access_grants SET read_messages=true WHERE principal_id=$1",[principal]);
  assert.equal((await run(batch.next,[threadProof])).upgraded,1);
  const [currentThread] = await asDashboard(readThreadReviews(o.tenant,mailbox,[message]));
  assert.equal(currentThread.version,thread.version);
  assert.deepEqual(currentThread.result,{envelope:threads.prepared[0].envelope});
  const reports = await run(threads.next);
  assert.equal(reports.prepared.length,1);
  await db.exec(`BEGIN;
    CREATE TEMP TABLE stale_stage ON COMMIT DROP AS SELECT * FROM review_archive_staging WHERE kind='report';
    SET LOCAL ROLE gateway_writer; UPDATE report_runs SET envelope=NULL; RESET ROLE`);
  const cleared = await db.query("SELECT id FROM review_archive_staging WHERE kind='report'");
  await db.exec("INSERT INTO review_archive_staging SELECT * FROM stale_stage");
  assert.equal((await db.query("SELECT id FROM review_archive_staging WHERE kind='report'")).rows.length,1);
  await db.exec("SET LOCAL ROLE gateway_writer; DELETE FROM report_runs; RESET ROLE");
  const deleted = await db.query("SELECT id FROM review_archive_staging WHERE kind='report'");
  await db.exec("ROLLBACK");
  assert.deepEqual(cleared.rows,[]);
  assert.deepEqual(deleted.rows,[]);
  const authorizedReport = await confirm(reports.prepared[0],3);
  await db.query("UPDATE report_tasks SET grant_id=$1 WHERE id=$2",[randomUUID(),task]);
  assert.equal((await run(threads.next,[authorizedReport])).upgraded,0);
  await db.query("UPDATE report_tasks SET grant_id=$1 WHERE id=$2",[grant,task]);
  assert.equal((await run(threads.next,[authorizedReport])).upgraded,1);
  const savedReport = await asDashboard(openReportRun(o,report,task));
  assert.deepEqual(savedReport,{accountId:indexed,reportId,envelope:reports.prepared[0].envelope});
  assert.equal((await db.query<{snapshot_box:string}>("SELECT snapshot_box FROM report_runs")).rows[0].snapshot_box,snapshotBox);
  const previousRollout = process.env.SEMALITY_HYBRID_ENROLLMENT;
  try {
    process.env.SEMALITY_HYBRID_ENROLLMENT="paused";
    await assert.rejects(run(null));
    assert.deepEqual(await asDashboard(openReportRun(o,report,task)),savedReport);
    assert.equal((await asDashboard(activeRecipient(o.tenant,principal,kid,jwk as never))).hybrid?.id,keyId);
  } finally {
    if (previousRollout===undefined) delete process.env.SEMALITY_HYBRID_ENROLLMENT;
    else process.env.SEMALITY_HYBRID_ENROLLMENT=previousRollout;
  }
  // The remaining browser-local follow-ups still need this archived seed
  // after every connected private mailbox is gone.
  await db.query("DELETE FROM mailbox_connections WHERE account_id=$1",[mailbox]);
  await db.query("DELETE FROM access_grants WHERE account_id=$1",[mailbox]);
  await db.query("DELETE FROM collections WHERE account_id=$1",[mailbox]);
  await db.query("DELETE FROM accounts WHERE id=$1",[mailbox]);
  const removed = await asDashboard(Effect.gen(function*() {
    const sql = yield* SqlClient.SqlClient;
    return yield* sql`DELETE FROM review_keys WHERE tenant_id=${o.tenant} AND principal_id=${principal} RETURNING key_id`;
  }));
  assert.equal(removed.length,0);
  assert.equal((await asDashboard(activeRecipient(o.tenant,principal,kid,jwk as never))).hybrid?.id,keyId);
  seed.fill(0);
});
