import {test} from "node:test";
import assert from "node:assert/strict";
import {conversationKey, messageSections} from "../src/review/conversation.js";

test("conversation identity stays in the mailbox and does not depend on subject", () => {
  const ref = {accountId:"first", threadId:"thread", messageId:"a"};
  assert.equal(conversationKey(ref), conversationKey({...ref, messageId:"b"}));
  assert.notEqual(conversationKey(ref), conversationKey({...ref, accountId:"second"}));
});

test("quoted replies keep their attribution and inline answers remain visible", () => {
  const header = "On Monday, an earlier sender\n<address@example.com> wrote:";
  assert.deepEqual(messageSections("Follow-up\n\n" + header + "\n> Earlier ask\nMy inline answer\n> More"), [
    {quoted:false,text:"Follow-up"}, {quoted:true,text:header+"\n> Earlier ask"},
    {quoted:false,text:"My inline answer"}, {quoted:true,text:"> More"},
  ]);
  assert.deepEqual(messageSections("Follow-up\n"+header+"\nOlder message").at(-1),
    {quoted:true,text:header+"\nOlder message"});
  assert.deepEqual(messageSections("On Monday the team met.\nPlease reply."), [
    {quoted:false,text:"On Monday the team met.\nPlease reply."},
  ]);
  assert.deepEqual(messageSections("On Monday the team met.\nOn Tuesday, Kim wrote:\n> Past")[0],
    {quoted:false, text:"On Monday the team met."});
  assert.equal(messageSections("A\n> B\n".repeat(10_000)).length, 20_000);
  assert.equal(messageSections("A\n> B\n".repeat(10_000) + "C"), null);
});

test("a reference to what someone wrote in prose keeps the current request", () => {
  for (const text of [
    "On Friday we close the books.\nPlease send me the signed form.\nAs Dana wrote: it is urgent.",
    "On Friday we close the books. As Dana wrote: please send the signed form.",
    "On Tuesday, please send the form.\nAlex Jr. <alex@example.org> wrote: it is urgent.",
    "On Tuesday please contact Alex Jr.\nAs Dana wrote: please send the signed form.",
    "On the form Dana wrote: please send a signed copy.",
  ]) assert.deepEqual(messageSections(text), [{quoted:false, text}]);
});

test("unprefixed history stays quoted even when it contains a nested quote", () => {
  for (const history of [
    "On Tuesday, A wrote:\n\nPlease confirm.\n> Earlier",
    "On Tuesday, A wrote: Please confirm.\n> Earlier",
    "On Tuesday, Alex Jr. <alex@example.org> wrote:\nPlease send the signed form.",
    "On Friday, Kim Sr.\n<kim@example.org> wrote: Please confirm.",
    "On Thursday, Lee Esq. wrote: Please confirm.",
    "On Tue, Nov 3, 2026 at 9:00 a.m. Dr. A. Lee\n<lee@example.org> wrote: Please confirm.",
    "On 3 November 2026, Lee wrote: Please confirm.",
    "On Fri. Dec. 4, 2026, Lee wrote: Please confirm.",
    "Original Message\t\nPlease confirm.", "-----Original Message-----\nPlease confirm.",
    "Forwarded message:\nPlease confirm.", "Begin forwarded message:\nPlease confirm.",
  ]) {
    assert.deepEqual(messageSections("Done.\r\n" + history), [
      {quoted:false, text:"Done."}, {quoted:true, text:history},
    ]);
  }
});

test("one active queue per thread preserves required work alongside optional replies and individual review status",async()=>{
  const {conversationRoutes}=await import("../src/review/conversation.js");
  const rows=["optional_reply","uncertain","reply"].map((kind,i)=>({kind,key:String(i),ref:{accountId:"account",threadId:"thread",messageId:String(i)}}));
  const notes=new Map();
  const route=()=>conversationRoutes(rows,notes).get("account/thread");
  assert.equal(route(),"attention");
  notes.set("2",{status:"done"});
  assert.equal(route(),"uncertain");
  notes.set("1",{status:"dismissed"});
  assert.equal(route(),"optional_reply");
});

test("fallback counts identical email copies once at the first active source, across pages and model wording", async () => {
  const {conversationReviewState} = await import("../src/review/conversation.js");
  const {messageCopyFingerprint} = await import("../src/attention.ts");
  const fingerprint = body => messageCopyFingerprint({subject:"Transfer notice",body});
  const originalBody = "Please approve the transfer.\nInvoice B7 — $145 due May 8.";
  const copy = (id, date, body) => ({
    key:id, kind:"action", ref:{accountId:"a",threadId:"t",messageId:id,receivedAt:date},
    headline:"Approve the transfer", passage:"Please approve the transfer.",copyFingerprint:fingerprint(body),
  });
  const first = copy("first","2026-05-01",originalBody);
  const repeat = {...copy("repeat","2026-05-02",originalBody.replace("\n", " ")),kind:"decision",headline:"Authorize payment"};
  const separate = copy("other","2026-05-03",originalBody.replace("B7","B8"));
  const otherThread = {...first,key:"thread2",ref:{...first.ref,threadId:"t2"}};
  const otherAccount = {...first,key:"account2",ref:{...first.ref,accountId:"b"}};
  const rows = [repeat,separate,otherThread,otherAccount,first];
  const notes = new Map();
  const saved = () => conversationReviewState(rows.values(),notes);
  assert.equal(saved().total,4);
  assert.deepEqual([...saved().requestCounts.keys()].sort(),["account2","first","other","thread2"]);
  notes.set("repeat",{status:"done"});
  assert.equal(saved().total,3);
  notes.set("other",{status:"dismissed"});
  assert.equal(saved().routes.has("a/t"),false);
  notes.delete("repeat");
  assert.equal(saved().requestCounts.get("first"),1);
});

test("complete thread requests retain their own counts and old reviews without copy evidence remain separate", async () => {
  const {conversationReviewState} = await import("../src/review/conversation.js");
  const ref = {accountId:"a",threadId:"t",messageId:"m",receivedAt:"2026-05-01"};
  const item = {key:"original",ref,kind:"action",copyFingerprint:"same"};
  const rows = [{...item,asks:[{kind:"action"},{kind:"reply"},{kind:"optional_reply"}]},
    {...item,key:"reminder",kind:"information",asks:[]}];
  assert.equal(conversationReviewState(rows,new Map()).total,2);
  const old = [{...item,copyFingerprint:undefined},{...item,key:"other",copyFingerprint:undefined}];
  assert.equal(conversationReviewState(old,new Map()).total,2);
});
