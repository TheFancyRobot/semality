import { test } from "node:test";
import assert from "node:assert/strict";
import { Effect } from "effect";
import { assessConversation } from "../src/thread-attention.ts";

const messages = [
  {messageId:"original",receivedAt:"2026-11-30",subject:"Visit",body:"If interested, reply with a date."},
  {messageId:"later",receivedAt:"2026-12-01",subject:"Re: Visit",body:"Still interested?\n> If interested, reply with a date."},
];
const request = {kind:"optional_reply",email:1,quote:"If interested, reply with a date.",headline:"Reply with a date",condition:"If interested"};
test("thread readers see dated messages together and the verified ask cites its originating email", async t => {
  const inputs:string[]=[];
  t.mock.method(globalThis,"fetch",async (_: unknown,init:RequestInit) => {
    const input = JSON.parse(String(init.body)).messages[1].content;
    inputs.push(input);
    assert.ok(input.includes("Still interested?") && input.includes("2026-11-30"));
    assert.ok(!input.includes("> If interested"));
    return Response.json({choices:[{message:{content:JSON.stringify({requests:[request]})}}]});
  });
  const result=await Effect.runPromise(assessConversation(messages));
  assert.equal(inputs.length,2);
  assert.equal(result.complete,true);
  assert.deepEqual(result.requests.map(r=>[r.kind,r.messageId,r.passage]),[["optional_reply","original",request.quote]]);
});
test("a shortened thread quote cannot hide that the task still needs a volunteer", async t => {
  const assignment = "One of you must approve the form by Friday.";
  const personal = "Please send me the file.";
  t.mock.method(globalThis, "fetch", async () => Response.json({ choices: [{ message: { content: JSON.stringify({
    requests: [
      { ...request, kind: "action", quote: "approve the form", headline: "Approve the form by Friday" },
      { ...request, kind: "action", quote: personal, headline: "Send the file" },
    ],
  }) } }] }));
  const review = await Effect.runPromise(assessConversation([{ ...messages[0], body: assignment + " " + personal }]));
  assert.equal(review.complete, true);
  assert.deepEqual(review.requests.map(r => [r.kind, r.passage]), [["uncertain", assignment], ["action", personal]]);
  assert.doesNotMatch(review.requests[0].headline, /approve|Friday/i);
});

test("a new line can change the assignee without punctuation", async t => {
  const personal = "Please send the file", group = "One of you must approve the form";
  t.mock.method(globalThis, "fetch", async () => Response.json({ choices: [{ message: { content: JSON.stringify({
    requests: [personal, "approve the form"].map(quote => ({ ...request, kind: "action", quote })),
  }) } }] }));
  const review = await Effect.runPromise(assessConversation([{ ...messages[0], body: personal + "\n" + group }]));
  assert.deepEqual(review.requests.map(r => [r.kind, r.passage]), [["action", personal], ["uncertain", group]]);
});

test("a personal check can mention volunteers and a separate volunteer clause stays unassigned", async t => {
  const check = "You must check whether one of you received the form.";
  const body = check + " One of you must sign, and please send me the file.";
  t.mock.method(globalThis, "fetch", async () => Response.json({ choices: [{ message: { content: JSON.stringify({
    requests: [check, "must sign", "please send me the file"].map(quote => ({ ...request, kind: "action", quote })),
  }) } }] }));
  const review = await Effect.runPromise(assessConversation([{ ...messages[0], body }]));
  assert.deepEqual(review.requests.map(r => r.kind), ["action", "uncertain", "action"]);
});

test("an unverified citation cannot move a request to its reminder",async t=>{
  t.mock.method(globalThis,"fetch",async()=>Response.json({choices:[{message:{content:JSON.stringify({requests:[{...request,email:2}]})}}]}));
  await assert.rejects(Effect.runPromise(assessConversation(messages)),{code:"thread_assessment_invalid"});
});
test("withdrawal during the last reader withholds the thread result", async t => {
  const { AttentionSourceCheck } = await import("../src/attention.ts");
  const { failure } = await import("../src/errors.ts");
  let calls = 0;
  t.mock.method(globalThis, "fetch", async () => {
    calls++;
    return Response.json({ choices:[{message:{content:JSON.stringify({ requests:[request] })}}] });
  });
  await assert.rejects(Effect.runPromise(assessConversation(messages).pipe(
    Effect.provideService(AttentionSourceCheck, Effect.suspend(() =>
      calls === 2 ? failure(409, "summary_sources_changed") : Effect.void)),
  )), { code:"summary_sources_changed" });
  assert.equal(calls, 2);
});
test("a thread citation cannot join two passages across quoted text", async t => {
  t.mock.method(globalThis, "fetch", async () =>
    Response.json({choices:[{message:{content:JSON.stringify({requests:[request]})}}]}));
  const mail = { ...messages[0], body: "If interested,\n> Old question.\nreply with a date." };
  await assert.rejects(Effect.runPromise(assessConversation([mail])), {code:"thread_assessment_invalid"});
});
test("a disagreement about whether a request is still open is incomplete",async t=>{
  let pass=0;
  t.mock.method(globalThis,"fetch",async()=>Response.json({choices:[{message:{content:JSON.stringify({requests:pass++?[]:[request]})}}]}));
  assert.equal((await Effect.runPromise(assessConversation(messages))).complete,false);
});

test("the same conditional callback belongs once to the first notice, with both exceptions", async t => {
  const quote = "Please call us about your account.";
  const condition = "Only if you haven't paid or arranged a payment plan.";
  const notices = messages.map(m => ({...m,subject:"Account update",body:quote + " Disregard this notice if you have paid or arranged a payment plan."}));
  const callback = {kind:"optional_reply",email:1,headline:"Call about the account",condition,quote};
  t.mock.method(globalThis, "fetch", async () => Response.json({choices:[{message:{content:JSON.stringify({requests:[callback]})}}]}));
  const review = await Effect.runPromise(assessConversation(notices));
  assert.equal(review.complete,true);
  assert.deepEqual(review.requests.map(r=>[r.messageId,r.kind,r.condition]),[["original","action",condition]]);
});

test("an elective call stays elective even if the email contains a payment-plan disclaimer", async t => {
  const body = "If interested, call our team for a free consultation. If you paid or have a payment plan, disregard the billing reminder.";
  const candidate = {kind:"optional_reply",email:1,quote:"call our team for a free consultation",headline:"Call for a consultation",condition:"Disregard the reminder if you paid or have a payment plan."};
  t.mock.method(globalThis, "fetch", async () => Response.json({choices:[{message:{content:JSON.stringify({requests:[candidate]})}}]}));
  const review = await Effect.runPromise(assessConversation(messages.map(m => ({...m, body}))));
  assert.equal(review.requests[0].kind, "optional_reply");
});

test("an oversized thread falls back to message reviews and a service outage remains retryable", async t => {
  let status = 413;
  const calls = t.mock.method(globalThis, "fetch", async () => new Response(null,{status}));
  const oversized = { ...messages[0], subject: "", body: "A\n> B\n".repeat(10_001) };
  assert.deepEqual(await Effect.runPromise(assessConversation([oversized, messages[1]])), {complete:false,requests:[]});
  assert.equal(calls.mock.callCount(), 0);
  assert.deepEqual(await Effect.runPromise(assessConversation(messages)), {complete:false,requests:[]});
  status = 503;
  await assert.rejects(Effect.runPromise(assessConversation(messages)), {code:"attention_model_unavailable"});
});

test("job-alert navigation cannot become an optional thread request", async t => {
  const body = "View job. See all jobs on LinkedIn. Manage your job alerts.";
  const candidate = {...request,quote:"Manage your job alerts.",headline:"Manage alerts"};
  t.mock.method(globalThis,"fetch",async()=>Response.json({choices:[{message:{content:JSON.stringify({requests:[candidate]})}}]}));
  const result = await Effect.runPromise(assessConversation(messages.map(m=>({...m,body}))));
  assert.deepEqual(result,{complete:true,requests:[]});
});
