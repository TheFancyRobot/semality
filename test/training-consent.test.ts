import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { randomUUID } from "node:crypto";
import { connectMailbox, disconnectMailbox } from "../src/mailbox-sync.ts";
import { grantReview } from "../src/workspace/store.ts";
import { openDashboardDemo } from "../scripts/dashboard-demo.ts";
import { listen, portOf } from "../src/workspace/server.ts";
import { trainingCollector, trainingConsent, trainingStatus, sendTrainingExample } from "../src/workspace/training.ts";

test("only an approved example under current owner consent reaches the configured recipient", async t => {
  const { o, run, close, db } = await openDashboardDemo(0,{background:false,fixtureAttention:true});
  t.after(close);
  const events: unknown[] = [];
  let personalIdentity = "";
  const server = createServer(async (req,res)=>{
    if (req.method === "HEAD") {
      res.writeHead(200, {"x-semality-dataset":personalIdentity || "shared"}).end();
      return;
    }
    const parts = [];
    for await (const p of req) parts.push(p);
    events.push(JSON.parse(Buffer.concat(parts).toString()));
    assert.equal(req.headers.authorization,"Bearer fixture-token");
    res.writeHead(201).end();
  });
  await listen(server,0);
  t.after(()=>server.close());
  const c = trainingCollector({TRAINING_COLLECTOR_URL:"http://127.0.0.1:"+portOf(server)+"/examples",TRAINING_COLLECTOR_TOKEN:"fixture-token"})!;
  assert.equal(trainingCollector({}),null);
  const initial = await run(trainingStatus(o,c));
  assert.equal(initial?.consent,null);
  const f = { id:randomUUID(), approved:true, source:"independent", permission:true,
    input:"Which time should I book?", label:"attention", emailType:"correspondence",
    priority:"high", recommendedAction:"reply", consent:"" };
  await assert.rejects(run(sendTrainingExample(o,c,f)),{code:"training_approval_required"});
  await run(trainingConsent(o,c,{policy:c.policy,enabled:true}));
  f.consent = (await run(trainingStatus(o,c)))!.consent!;
  await assert.rejects(run(sendTrainingExample(o,c,{...f,approved:false})));
  await assert.rejects(run(sendTrainingExample({...o,tenant:randomUUID()},c,f)));
  await assert.rejects(run(sendTrainingExample(o,{...c,policy:"another-destination"},f)));
  await assert.rejects(run(sendTrainingExample(o,c,{...f,label:"guessed"})));
  await assert.rejects(run(sendTrainingExample(o,c,{...f,source:"mailbox", accountId:randomUUID(), messageId:randomUUID()})),{code:"training_source_ineligible"});
  await assert.rejects(run(sendTrainingExample(o,c,{...f,permission:false})));
  assert.equal(events.length,0);
  await run(sendTrainingExample(o,c,{...f, extra:"omitted metadata"}));
  assert.deepEqual(events,[{input:f.input,label:f.label,emailType:f.emailType,priority:f.priority,
    action:f.recommendedAction,labels:["category:correspondence","priority:high","action:reply"]}]);
  await run(trainingConsent(o,c,{policy:c.policy,enabled:false}));
  await assert.rejects(run(sendTrainingExample(o,c,f)));
  await run(trainingConsent(o,c,{policy:c.policy,enabled:true}));
  await assert.rejects(run(sendTrainingExample(o,c,f)));
  assert.equal(events.length,1);
  const consent = (await run(trainingStatus(o,c)))!.consent!;
  await run(disconnectMailbox("gmail"));
  await run(connectMailbox("gmail", undefined, ["INBOX"], undefined, "indexed"));
  await run(connectMailbox("hotmail", undefined, ["INBOX"], undefined, "indexed"));
  await run(grantReview(o,["gmail","hotmail"]));
  await db.exec("SET ROLE gateway_writer");
  const {rows} = await db.query<{account_id:string;collection_id:string;provider:string}>(
    "SELECT account_id,collection_id,provider FROM mailbox_connections WHERE tenant_id=$1",[o.tenant]);
  for (const account of rows) {
    const message = randomUUID();
    await db.query("INSERT INTO messages(tenant_id,account_id,id,thread_id,received_at,revision,payload,terms) VALUES($1,$2,$3,$3,now(),1,'test',''::tsvector)",
      [o.tenant,account.account_id,message]);
    await db.query("INSERT INTO members(tenant_id,account_id,collection_id,message_id) VALUES($1,$2,$3,$4)",
      [o.tenant,account.account_id,account.collection_id,message]);
    const submission = {...f,source:"mailbox",consent,accountId:account.account_id,messageId:message};
    if (account.provider === "gmail")
      await assert.rejects(run(sendTrainingExample(o,c,submission)),{code:"training_source_ineligible"});
    else {
      const first = await run(sendTrainingExample(o,c,submission));
      const second = await run(sendTrainingExample(o,c,{...submission,id:randomUUID()}));
      assert.equal(first.alreadySent,false);
      assert.deepEqual(second,{receipt:first.receipt,alreadySent:true});
    }
  }
  assert.equal(events.length,2);
  const mailboxEvent = events[1] as {group?:unknown};
  assert.equal(typeof mailboxEvent.group,"string");
  assert.match(String(mailboxEvent.group),/^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/);
  const personal = trainingCollector({TRAINING_MODE:"personal",TRAINING_PERSONAL_TENANT_ID:o.tenant,
    TRAINING_COLLECTOR_URL:c.url,TRAINING_COLLECTOR_TOKEN:c.token})!;
  assert.throws(() => trainingCollector({TRAINING_MODE:"personal",TRAINING_PERSONAL_TENANT_ID:o.tenant,
    TRAINING_COLLECTOR_URL:"https://collector.example/examples",TRAINING_COLLECTOR_TOKEN:c.token}));
  assert.equal((await run(trainingStatus(o,personal)))?.consent,null);
  assert.equal(await run(trainingStatus({...o,tenant:randomUUID()},personal)),null);
  await run(trainingConsent(o,personal,{policy:personal.policy,enabled:true}));
  const privateConsent = (await run(trainingStatus(o,personal)))!.consent!;
  await assert.rejects(run(sendTrainingExample(o,personal,{...f,consent:privateConsent})),{code:"training_delivery_unconfirmed"});
  assert.equal(events.length,2);
  personalIdentity = personal.scope;
  await run(sendTrainingExample(o,personal,{...f,consent:privateConsent}));
  assert.equal(events.length,3);
  await assert.rejects(run(sendTrainingExample(o,c,{...f,consent:privateConsent})),{code:"training_approval_required"});
});
