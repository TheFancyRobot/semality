import assert from "node:assert/strict";
import { test } from "node:test";
import { Effect } from "effect";
import { classifyAttention, messageGuidance, passagesFor } from "../src/attention.ts";

test("topic reminders distinguish a direct instruction, a routine bill and a separate personal request", () => {
  assert.match(messageGuidance("Invoice ready. Balance due Friday."), /unless it actually requests/);
  const direct = messageGuidance("Invoice A. Please remit payment today.");
  assert.match(direct, /personal instruction/);
  assert.doesNotMatch(direct, /unless it actually requests/);
  assert.match(messageGuidance("One of you must approve the form."), /volunteer/);
  assert.equal(messageGuidance("One of you must sign. Please send me the file."), "");
  assert.match(messageGuidance("Would you like me to get dessert?"), /personal plan/);
  assert.match(messageGuidance("New device sign-in"), /blocked access/);
  assert.equal(messageGuidance("The meeting has moved."), "");
});

test("inline evidence stays separate and shares the authored text budget", () => {
  const source = { subject: "", body: "Opening.\nOn Wednesday, A wrote:\n> Please send by Sunday.\nPlease sign by Friday.\n> Old invoice.\nI will check the amount." };
  const { parts, clipped } = passagesFor(source);
  assert.deepEqual(parts.map(p => p.text), ["Opening.", "Please sign by Friday.", "I will check the amount."]);
  assert.equal(clipped, false);
  const limited = passagesFor(source, 8);
  assert.deepEqual(limited.parts, [parts[0]]);
  assert.equal(limited.clipped, true);
  assert.equal(passagesFor({ ...source, body: "Opening.\n> Old" }, 8).clipped, false);
});

test("oversized HTML is withheld from inference without dropping the subject", () => {
  const body = "<html><body>" + "Example mail content. ".repeat(14000) + "</body></html>";
  const result = passagesFor({ subject: "Fixture subject", body });
  assert.equal(result.clipped, true);
  assert.deepEqual(result.parts, [{ field: "Subject", text: "Fixture subject" }]);
});

const modelReply = (value: unknown) => Response.json({ message: { content: JSON.stringify(value) } });

test("a model cannot assign a group request to the reader or keep its deadline", async t => {
  t.mock.method(globalThis, "fetch", async () => modelReply({
    kind: "decision", headline: "Approve the file", condition: "", reason: "Signature", timing: "by Friday", evidence: 1,
  }));
  const read = (body: string) => Effect.runPromise(classifyAttention({ subject: "Team", body }));
  for (const body of [
    "One of you must approve this by Friday.", "Could someone sign by Friday?", "Can either of you sign?",
    "Could someone please sign by Friday?", "Please could one of you confirm by Friday?",
  ]) {
    const review = await read(body);
    assert.equal(review.kind, "uncertain");
    assert.equal(review.passage, body);
    assert.equal(review.deadline, "");
    assert.equal(review.headline, undefined);
  }
  for (const body of [
    "Each one of you must approve this by Friday.",
    "Every one of you must sign by Friday.",
    "One of you must sign. Could you approve the file by Friday?",
    "Can you confirm whether any of you received the file?",
    "One of you must sign, and please send me the file.",
    "You must check whether one of you received the form.",
    "You need to check whether any of you received the form.",
  ]) assert.equal((await read(body)).kind, "decision", body);
  for (const body of [
    "One of you must sign by Friday. Would you approve the file by Monday?",
    "One of you must sign by Friday, and please send me the file by Monday.",
    "Please send me the file by Monday, but one of you must sign by Friday.",
  ]) {
    const mixed = await read(body);
    assert.equal(mixed.kind, "decision", body);
    assert.equal(mixed.deadline, "by Monday", body);
  }
});

test("model evidence is cited from the current message and uncertain work carries no deadline", async t => {
  let result: unknown = { headline: "Approve the budget", condition: "", timing: "", reason: "It is the recipient's turn.", kind: "decision", evidence: 1 };
  const quote = "Could you approve the budget by Friday?";
  t.mock.method(globalThis, "fetch", async (url: URL, req: RequestInit) => {
    assert.equal(String(url), "http://127.0.0.1:11434/api/chat");
    const data = JSON.parse(String(req.body));
    assert.equal(data.think, false);
    assert.equal(data.truncate, false);
    assert.equal(data.shift, false);
    assert.deepEqual(data.options, { temperature: 0, num_predict: 2048, num_ctx: 16_384 });
    assert.ok(!data.messages[1].content.includes("old quoted request"));
    return modelReply(result);
  });
  const read = (body = quote + "\n> old quoted request") =>
    Effect.runPromise(classifyAttention({ subject: "Production", body }, "fixture"));
  const decision = await read();
  assert.equal(decision.kind, "decision");
  assert.equal(decision.passage, quote);
  assert.equal(decision.field, "Message");
  assert.equal(decision.deadline, "by Friday");
  assert.equal(decision.model, "fixture");
  assert.ok(!("reason" in decision));
  result = { headline: "", condition: "", timing: "", reason: "Someone has to do it.", kind: "uncertain", evidence: 1 };
  assert.equal((await read()).deadline, "");
  result = { reason: "Unverifiable", kind: "action", evidence: 99 };
  assert.equal((await read()).kind, "uncertain");
  result = { kind: "reply" };
  assert.equal((await read()).kind, "uncertain");
});

test("line wrapping never drops the end of an in-budget email", () => {
  const lines = Array.from({length: 220}, (_, i) => `Catalog item ${i}`);
  const body = [...lines, "Your order is on hold. Please confirm the address."].join("\r\n");
  const { parts, input, clipped } = passagesFor({subject: "Catalog", body});
  assert.equal(clipped, false);
  assert.ok(parts.length < 30);
  assert.deepEqual(parts[0], {field: "Subject", text: "Catalog"});
  for (const p of parts.slice(1)) assert.ok(body.includes(p.text));
  const presented = input.split("\n").slice(1).map((line, i) => {
    const prefix = `[${i + 1}] Message: `;
    assert.ok(line.startsWith(prefix));
    return line.slice(prefix.length);
  });
  assert.equal(presented.join(" "), body.replace(/\s+/g, " "));
});

test("a single reader cannot return a verdict after its source is withdrawn", async t => {
  const { assessActionItem, AttentionSourceCheck } = await import("../src/attention.ts");
  const { failure } = await import("../src/errors.ts");
  let revoked = false;
  const fetch = t.mock.method(globalThis, "fetch", async () => {
    revoked = true;
    return modelReply({ headline: "", condition: "", timing: "", reason: "No assignee.", kind: "uncertain", evidence: 1 });
  });
  await assert.rejects(Effect.runPromise(assessActionItem({ subject: "Plan", body: "Who can help?" }).pipe(
    Effect.provideService(AttentionSourceCheck, Effect.suspend(() => revoked ? failure(409, "attention_source_changed") : Effect.void)),
  )), { code: "attention_source_changed" });
  assert.equal(fetch.mock.callCount(), 1);
});

test("changing the model destination prevents a second request to the previous endpoint", async t => {
  const { assessActionItem } = await import("../src/attention.ts");
  const { SystemInference } = await import("../src/inference/system-provider.ts");
  const next = { protocol: "openai-compatible" as const, baseUrl: "https://example.test/v1",
    apiKey: "", chatModel: "different", reviewerModel: "", embeddingModel: "", dimensions: 384 };
  let changed = false;
  const fetch = t.mock.method(globalThis, "fetch", async () => {
    changed = true;
    return modelReply({ headline: "Confirm", condition: "", timing: "", reason: "", kind: "reply", evidence: 1 });
  });
  await assert.rejects(Effect.runPromise(assessActionItem({ subject: "Plan", body: "Please confirm." }).pipe(
    Effect.provideService(SystemInference, Effect.sync(() => changed ? next : null)),
  )), { code: "inference_destination_changed" });
  assert.equal(fetch.mock.callCount(), 1);
});

test("long promotions need reader agreement and a mailbox category cannot settle an obligation", async t => {
  const { assessActionItem } = await import("../src/attention.ts");
  let votes: string[] = [];
  t.mock.method(globalThis, "fetch", async () => {
    const kind = votes.shift();
    assert.ok(kind);
    return modelReply({ headline: "Read the message", condition: "", timing: "", reason: "", kind, evidence: 1 });
  });
  const read = (body: string) => Effect.runPromise(assessActionItem({subject: "Member offers", body, providerPromotion: true}));
  const sale = "Save 20% on our collection.\n".repeat(300);
  votes = ["promotion", "promotion"];
  const agreed = await read(sale);
  assert.equal(agreed.kind, "information");
  assert.equal(agreed.clipped, false);
  assert.equal(agreed.promotion, true);
  assert.ok(sale.includes(agreed.passage));
  assert.equal(votes.length, 0);
  const obligation = "Your paid order is on hold. Please confirm your address before we can ship it.\n";
  votes = ["promotion", "reply"];
  assert.equal((await read(obligation + sale)).kind, "uncertain");
  votes = ["reply", "reply"];
  assert.equal((await read(obligation + "Take 20% off a second order.")).kind, "reply");
  assert.equal(votes.length, 0);
});

test("optional replies require agreement and do not inherit a payment deadline or an unsupported goal", async t => {
  const { assessActionItem } = await import("../src/attention.ts");
  let verdicts: string[] = [];
  t.mock.method(globalThis, "fetch", async () => modelReply({
    reason: "", kind: verdicts.shift(), evidence: 1, headline: "Check the details",
    condition: "Only if you want to see the plan.", optionalGoal: "see the plan", timing: "August 4",
  }));
  const read = (body: string) => Effect.runPromise(assessActionItem({subject:"Update", body, providerPromotion:true}));
  verdicts = ["optional_reply", "optional_reply"];
  const elective = await read("If you want to see the plan, reply for details.");
  assert.equal(elective.kind, "optional_reply");
  assert.equal(elective.optionalGoal, "see the plan");
  assert.equal(elective.condition, "Only if you want to see the plan.");
  assert.equal(elective.deadline, "");
  verdicts = ["optional_reply", "reply"];
  assert.equal((await read("Reply for details.")).kind, "uncertain");
  // Even two mistaken optional votes must cite an invitation from the sender.
  verdicts = ["optional_reply", "optional_reply"];
  const alert = await read("Your LinkedIn job alert. View job. See all jobs. Manage your job alerts.");
  assert.equal(alert.kind, "information");
  assert.equal(alert.headline, undefined);
  assert.equal(alert.optionalGoal, undefined);
  verdicts = ["action", "action"];
  const required = await read("Your debit was returned. Please make a replacement payment.");
  assert.equal(required.optionalGoal, undefined);
  assert.equal(required.condition, undefined);
  assert.equal(required.deadline, "");
});

test("a choice in the subject cannot erase a factual prerequisite in the cited passage", async t => {
  t.mock.method(globalThis, "fetch", async () => modelReply({
    kind: "action", evidence: 1, headline: "Update your address", reason: "", timing: "by Friday",
    condition: "Only if you want to merge your accounts and the addresses differ.", optionalGoal: "merge your accounts",
  }));
  const result = await Effect.runPromise(classifyAttention({
    subject: "If you want to merge your accounts",
    body: "If the account addresses differ, update your address by Friday.",
  }, "review"));
  assert.equal(result.condition, "If the account addresses differ");
  assert.equal(result.optionalGoal, undefined);
});

test("local inference outages can be retried before a private mailbox advances its cursor", async t => {
  t.mock.method(globalThis, "fetch", async () => new Response(null, { status: 503 }));
  await assert.rejects(Effect.runPromise(classifyAttention({ subject: "Meeting", body: "Please confirm." })),
    { code: "attention_model_unavailable" });
});

test("production readers agree on queue, preserve primary subtype, and defer disagreements", async t => {
  const { assessActionItem } = await import("../src/attention.ts");
  let votes: string[] = [];
  const models: string[] = [];
  t.mock.method(globalThis, "fetch", async (_url: URL, req: RequestInit) => {
    const data = JSON.parse(String(req.body));
    models.push(data.model);
    assert.equal(data.options.num_predict, 2048);
    const vote = votes.shift();
    const marketing = data.messages[0].content.includes("identify commercial intent");
    const result = marketing ? {reason:"Fixture offer",role:vote,evidence:vote === "none" ? -1 : 0} : {headline:"Check the invoice",condition:"",timing:"",kind:vote,reason:"",evidence:1};
    assert.ok(marketing || data.messages[0].content.includes("ordinary conversational implications"));
    return modelReply(result);

  });
  const read = () => Effect.runPromise(assessActionItem({subject:"Invoice",body:"The invoice is due Friday."}));
  votes = ["action","reply","secondary"];
  const agreed = await read();
  assert.equal(agreed.kind, "action");
  assert.equal(agreed.passage, "The invoice is due Friday.");
  assert.equal(agreed.promotion,true);
  assert.equal(models.length, 3);
  votes = ["action","promotion"];
  const split = await read();
  assert.equal(split.kind, "uncertain");
  assert.equal(split.deadline, "");
  assert.equal(split.promotion,true);
  assert.equal(split.missingVerdict, undefined);
  votes = ["uncertain","primary"];
  const uncertain = await read();
  assert.equal(uncertain.kind,"uncertain");
  assert.equal(uncertain.primaryPromotion,true);
  votes = ["information","promotion"];
  assert.equal((await read()).promotion,true);
  assert.equal(models.length, 9);
});

test("an unfinished second answer withholds a first vote and reports missing evidence", async t => {
  const { assessActionItem } = await import("../src/attention.ts");
  let calls = 0;
  t.mock.method(globalThis, "fetch", async () => ++calls === 1
    ? modelReply({ kind: "reply", reason: "", evidence: 1, headline: "Confirm", condition: "", timing: "today" })
    : Response.json({ message: { content: '{"kind":"reply",' } }));
  const result = await Effect.runPromise(assessActionItem({
    subject: "Plan", body: "Could you confirm today?", providerPromotion: true,
  }));
  assert.equal(result.kind, "uncertain");
  assert.equal(result.missingVerdict, true);
  assert.equal(result.headline, undefined);
  assert.equal(result.deadline, "");
  assert.match(result.hint, /unreadable/);
});

test("marketing requires a valid passage index and cannot manufacture an action", async t => {
  const {classifyMarketing} = await import("../src/attention.ts");
  t.mock.method(globalThis, "fetch", async () =>
    modelReply({reason:"Fixture offer",role:"primary",evidence:42}));
  assert.deepEqual(await Effect.runPromise(classifyMarketing({subject:"Example",body:"New arrivals."},"fixture")),{});
});

test("a failed marketing pass preserves a supported action and can be retried", async t => {
  const { assessActionItem } = await import("../src/attention.ts");
  let marketingCalls = 0;
  t.mock.method(globalThis, "fetch", async (_url: URL, req: RequestInit) => {
    const { messages } = JSON.parse(String(req.body));
    if (messages[0].content.includes("identify commercial intent")) {
      marketingCalls++;
      return new Response(null,{status:503});
    }
    return modelReply({headline:"Sign the filing",condition:"",timing:"",kind:"action",reason:"Requested",evidence:1});
  });
  const mail = {subject:"Filing",body:"Please sign the attached filing by Friday."};
  const result = await Effect.runPromise(assessActionItem(mail));
  assert.equal(result.kind,"action");
  assert.equal(result.marketingPending,true);
  const categorized = await Effect.runPromise(assessActionItem({...mail,providerPromotion:true}));
  assert.equal(categorized.kind,"action");
  assert.equal(categorized.marketingPending,undefined);
  assert.equal(marketingCalls,1);
});

test("grouped mail keeps both passes isolated and serves one inference call at a time", async t => {
  const { assessActionItem, attentionModel, attentionReviewer } = await import("../src/attention.ts");
  const { AttentionSchedule, serialModelSchedule } = await import("../src/attention-schedule.ts");
  const calls: string[] = [];
  let active = 0, peak = 0;
  t.mock.method(globalThis, "fetch", async (_url: URL, req: RequestInit) => {
    const data = JSON.parse(String(req.body));
    peak = Math.max(peak,++active);
    try {
      calls.push(data.model);
      const matches = data.messages[1].content.match(/Fixture-[A-D]/g);
      assert.equal(matches?.length,1);
      const marketing = data.messages[0].content.includes("identify commercial intent");
      await new Promise(resolve => setImmediate(resolve));
      const answer = marketing ? {reason:"",role:"none",evidence:-1} :
        {headline:"Send the report",condition:"",timing:"",kind:matches[0] === "Fixture-B" ? "uncertain" : "action",reason:"",evidence:1};
      return modelReply(answer);
    } finally { active--; }
  });
  const inputs = ["A","B","C","D"].map(id => ({subject:"Fixture-"+id, body:"Please send the report."}));
  const expected = await Effect.runPromise(Effect.forEach(inputs, assessActionItem));
  calls.length=0;
  const actual = await Effect.runPromise(Effect.forEach(inputs, assessActionItem, {concurrency:4})
    .pipe(Effect.provideService(AttentionSchedule,serialModelSchedule())));
  assert.deepEqual(actual,expected);
  assert.equal(peak,1);
  assert.deepEqual(calls, [...Array(5).fill(attentionModel),...Array(6).fill(attentionReviewer)]);
});

test("withdrawing a queued model request does not start it or block the next message", async () => {
  const {serialModelSchedule} = await import("../src/attention-schedule.ts");
  const schedule = serialModelSchedule(), release = Promise.withResolvers<void>();
  const signal = new AbortController().signal, stop = new AbortController();
  const first = schedule("a","p",signal,() => release.promise);
  const cancelled = schedule("a","p",stop.signal,async () => assert.fail("cancelled request started"));
  const failed = schedule("b","p",signal,async () => { throw Error("fixture failure"); });
  const last = schedule("b","p",signal,async () => "done");
  const rejection = assert.rejects(cancelled,{name:"AbortError"});
  const failure = assert.rejects(failed,/fixture failure/);
  stop.abort();release.resolve();
  await Promise.all([first,rejection,failure]);
  assert.equal(await last,"done");
});

test("a canceled order delivered as HTML retains the request about future deliveries", () => {
  const source = { subject: "Order canceled", body: `<!DOCTYPE html><html><head><style>${".header{color:blue}".repeat(500)}</style></head>
    <body><p>We canceled this shipment.</p><p>${"&zwnj;&nbsp;".repeat(900)}</p>
    <p>Update your payment method to continue future deliveries.</p></body></html>` };
  const {input, parts, clipped} = passagesFor(source);
  assert.equal(clipped, false);
  assert.ok(input.length < 220);
  assert.ok(parts.some(part => part.text.includes("Update your payment method to continue future deliveries.")));
  assert.doesNotMatch(input, /style|header|zwnj/);
});

test("a current payment request cannot inherit an earlier invoice date from the same citation", async t => {
  const body = "Please make a replacement payment today to restore access.\nOriginal installment\nDue on Wed, 04/08/2026";
  const verdict = { reason: "A debit failed.", kind: "action", evidence: 1, headline: "Make a payment by Wed, 04/08/2026", condition: "", timing: "04/08/2026" };
  t.mock.method(globalThis, "fetch", async () => modelReply(verdict));
  const result = await Effect.runPromise(classifyAttention({subject:"Declined debit",body}));
  assert.equal(result.deadline, "today");
  assert.equal(result.headline, "Make a payment");
});

test("the cited imperative supplies its own deadline instead of a nearby invoice date", async t => {
  const body = "The invoice was due by Monday. Sign the contract by Friday.";
  t.mock.method(globalThis, "fetch", async () => modelReply({
    kind: "action", reason: "Signature requested", headline: "Sign the contract",
    evidence: 1, condition: "", timing: "by Monday",
  }));
  const result = await Effect.runPromise(classifyAttention({ subject: "Contract", body }));
  assert.equal(result.deadline, "by Friday");
});

test("a deadline after a semicolon must belong to the request", async t => {
  t.mock.method(globalThis, "fetch", async () => modelReply({
    kind: "action", reason: "Signature requested", headline: "Sign the contract",
    evidence: 1, condition: "", timing: "by Friday",
  }));
  const due = async (body: string) => (await Effect.runPromise(classifyAttention({ subject: "Contract", body }))).deadline;
  assert.equal(await due("Please sign the contract; the signed copy is due by Friday."), "by Friday");
  assert.equal(await due("Please sign the contract by Wednesday; the invoice was due by Friday."), "by Wednesday");
  assert.equal(await due("Please sign the contract; one of you must submit it by Friday."), "");
  assert.equal(await due("Please sign the contract; Sam's copy is due by Friday."), "");
});

test("a volunteer's deadline cannot stay in the personal action title", async t => {
  t.mock.method(globalThis, "fetch", async () => modelReply({
    kind: "action", reason: "A file is needed.", headline: "Send the file by Friday",
    evidence: 1, condition: "", timing: "by Friday",
  }));
  const read = (body: string) => Effect.runPromise(classifyAttention({ subject: "File", body }));
  const mixed = await read("One of you must sign by Friday, and please send me the file by Monday.");
  assert.equal(mixed.deadline, "by Monday");
  assert.equal(mixed.headline, "Send the file");
  assert.equal((await read("Please send the file by Friday.")).headline, "Send the file by Friday");
});

test("the full message is retried at a larger context and can surface a request past 7000 characters", async t => {
  const contexts: number[] = [];
  const inputs: string[] = [];
  const quote = "Please approve the final design by Friday.";
  const source = {subject:"Project update",body:"For reference, the inventory is unchanged.\n".repeat(240) + "\n" + quote};
  t.mock.method(globalThis, "fetch", async (_url: URL, req: RequestInit) => {
    const data = JSON.parse(String(req.body));
    const input = JSON.parse(data.messages[1].content).email;
    contexts.push(data.options.num_ctx);
    inputs.push(input);
    assert.ok(input.indexOf(quote) > 7000);
    if (contexts.length === 1)
      return Response.json({error:"the prompt is longer than the context length currently available to the model"},{status:400});
    const citation = input.split("\n").find((line: string) => line.includes(quote));
    const evidence = Number(/^\[(\d+)\]/.exec(citation)?.[1]);
    return modelReply({kind:"decision",reason:"Approval requested",headline:"Approve the final design",condition:"",timing:"by Friday",evidence});
  });
  const result = await Effect.runPromise(classifyAttention(source));
  assert.equal(result.kind, "decision");
  assert.equal(result.clipped, false);
  assert.ok(result.passage.includes(quote));
  assert.equal(result.deadline, "by Friday");
  assert.deepEqual(contexts, [16_384, 32_768]);
  assert.equal(inputs[0], inputs[1]);
});

test("exhausted context limits settle the review and marketing pass without retrying identical inputs", async t => {
  const {classifyMarketing} = await import("../src/attention.ts");
  const calls = t.mock.method(globalThis, "fetch", async () => new Response(null,{status:413}));
  const source = {subject:"Account",body:"One short message."};
  const result = await Effect.runPromise(classifyAttention(source));
  assert.equal(result.kind, "uncertain");
  assert.equal(result.clipped, true);
  assert.equal(result.inputLimit, "provider");
  assert.match(result.hint, /provider rejected/);
  assert.deepEqual(await Effect.runPromise(classifyMarketing(source,"fixture")), {});
  assert.equal(calls.mock.callCount(), 4);
});

test("oversized HTML reports a preparation limit before contacting the model", async t => {
  const calls = t.mock.method(globalThis, "fetch", async () => { throw Error("unexpected request"); });
  const result = await Effect.runPromise(classifyAttention({ subject: "Catalog", body: "<html>" + " ".repeat(256 * 1024) + "</html>" }));
  assert.equal(result.inputLimit, "source");
  assert.equal(result.clipped, true);
  assert.equal(calls.mock.callCount(), 0);
});

test("repayment guidance applies to payment schedules and leaves the ordinary failed-debit prompt intact", async () => {
  const { paymentScheduleInstructions } = await import("../src/attention.ts");
  for (const text of ["Repayment scheduled date: May 8.", "Your repayment date is May 8.", "Scheduled repayment of $145."]) {
    assert.match(paymentScheduleInstructions(text), /manual step/);
  }
  assert.equal(paymentScheduleInstructions("Your scheduled debit failed. Make a replacement payment today."), "");
  assert.equal(paymentScheduleInstructions("The meeting is scheduled. Attached is the payment receipt."), "");
});
