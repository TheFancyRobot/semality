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
import { Content } from "../src/services.ts";

test("hybrid activation and verified archive batches preserve a live historical message and label", async t => {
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
  await db.query("INSERT INTO user_workspaces VALUES ($1,$2,$3)",[user,o.tenant,principal]);
  await db.query("INSERT INTO user_sessions(digest,user_id,expires_at) VALUES ($1,$2,now()+interval '1 hour')",[session,user]);
  await db.query("INSERT INTO accounts(tenant_id,id,provider,review_principal) VALUES ($1,$2,'gmail',$3)",[o.tenant,mailbox,principal]);
  await db.query("INSERT INTO collections VALUES ($1,$2,$3)",[o.tenant,mailbox,collection]);
  await db.query("INSERT INTO access_grants VALUES ($1,$2,$3,$4,true)",[o.tenant,principal,mailbox,collection]);
  await db.query("INSERT INTO review_keys(tenant_id,principal_id,key_id,public_key,wrapped_private_key) VALUES ($1,$2,$3,$4,'fixture-wrap')",[o.tenant,principal,kid,JSON.stringify(jwk)]);
  await db.query(`INSERT INTO private_review_items(tenant_id,account_id,collection_id,id,principal_id,key_id,thread_id,received_at,folder_keys,seen_version,envelope,label_envelope)
    VALUES ($1,$2,$3,$4,$5,$6,$4,now(),'{}',1,$7,$8)`,[o.tenant,mailbox,collection,message,principal,kid,...envelopes]);
  const rows = async () => (await db.query<{envelope:string;label_envelope:string;thread_generation:number}>(`SELECT envelope,label_envelope,thread_generation FROM private_review_items`)).rows[0];
  const original = await rows();
  await db.query("INSERT INTO account_vaults(user_id,vault_id,password_wrap,recovery_wrap,recipient_id,recipient_wrap) VALUES ($1,$2,'pw','recovery',$3,'rsa')",[user,vault,kid]);
  await assert.rejects(db.query("UPDATE private_review_items SET envelope='unsafe fallback'"),/hybrid review enrollment pending/);
  const asDashboard = <A,E,R>(effect:Effect.Effect<A,E,R>) => runtime.runPromise(Effect.gen(function*(){
    const sql = yield* SqlClient.SqlClient;
    return yield* sql.withTransaction(Effect.gen(function*(){
      yield* sql.unsafe("SET LOCAL ROLE gateway_dashboard");
      return yield* effect;
    }));
  }) as Effect.Effect<A,E,SqlClient.SqlClient|Content>);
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
  await start(); assert.equal(await finish(randomBytes(32)),false); assert.equal(await finish(proof),false);
  await start(); assert.equal(await finish(proof),true); assert.equal(await finish(proof),false);
  assert.equal((await asDashboard(activeRecipient(o.tenant,principal,kid,jwk as never))).hybrid?.id,keyId);
  await assert.rejects(db.query("UPDATE private_review_items SET label_envelope='unsafe fallback'"),/hybrid review writer required/);

  const run = (cursor:unknown,confirmations?:unknown) => asDashboard(protectReviewHistory(o,principal,session,cursor,confirmations));
  const confirm = async (stage: {type:string;envelope:string;account:string;object:string},index:number) => {
    const info = reviewInfo(keyId,o.tenant,principal,stage.account,stage.object,stage.type+"/archive-v1");
    const inner = JSON.parse(Buffer.from(hpke("open",seed,info,Buffer.from(stage.envelope.split(".")[2],"base64url"))).toString()) as string;
    assert.equal(inner,envelopes[index]);
    const {plaintext} = await compactDecrypt(inner,rsa.privateKey);
    assert.deepEqual(JSON.parse(Buffer.from(plaintext).toString()),{index});
    return createHash("sha256").update(inner).digest("hex");
  };
  let batch = await run(null);
  assert.equal(batch.prepared.length,1);
  assert.equal((await run(null,["1".repeat(64)])).upgraded,0);
  const firstProof = await confirm(batch.prepared[0],0);
  await db.query("UPDATE access_grants SET read_messages=false");
  assert.equal((await run(null,[firstProof])).upgraded,0);
  assert.deepEqual(await rows(),original);
  await db.query("UPDATE access_grants SET read_messages=true");
  batch = await run(null);
  const committed = await run(null,[await confirm(batch.prepared[0],0)]);
  assert.equal(committed.upgraded,1);
  assert.equal((await rows()).envelope,batch.prepared[0].envelope);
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
  seed.fill(0);
});
