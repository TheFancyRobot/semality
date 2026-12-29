import assert from "node:assert/strict";
import { test } from "node:test";
import { Effect } from "effect";
import { assessActionItem } from "../src/attention.ts";
import { assessConversation } from "../src/thread-attention.ts";

// Run against the configured local models with TEST_LOCAL_ACTION_MODELS=1.
// These fictional emails test model behavior separately from the offline transport tests.
const options = { skip: process.env.TEST_LOCAL_ACTION_MODELS !== "1" };
test("local readers find a request after the first 7000 characters of an email", options, async () => {
  const quote = "Please approve the revised workshop room layout by Friday.";
  const notes = Array.from({ length: 115 }, (_, i) =>
    "For reference, setup note " + (i + 1) + ": equipment checks are complete and the inventory is unchanged.",
  ).join("\n");
  assert.ok(notes.length > 7000);
  const result = await Effect.runPromise(assessActionItem({
    subject: "Workshop room layout update",
    body: notes + "\n\n" + quote,
  }));
  assert.ok(["action", "decision", "reply"].includes(result.kind), result.kind);
  assert.equal(result.clipped, false);
  assert.ok(result.passage.includes(quote));
  assert.match(result.headline ?? "", /approv/i);
});

test("local models distinguish canceled shipments from future deliveries", options, async () => {
  const result = await Effect.runPromise(assessActionItem({ subject:"Shipment cancellation",body:
    "<!doctype html><body><p>We canceled this week's shipment after the card was declined.</p><p>If you want the next deliveries, update your billing details in your subscription.</p></body>" }));
  assert.equal(result.kind,"action");
  assert.match(result.headline ?? "",/updat|chang|correct/i);
  assert.match([result.condition,result.optionalGoal].join(" "), /deliver|subscription|shipment/i);
});

test("local thread readers retain both callback exceptions and cite the first request", options, async () => {
  const body = "Your account has two missed installments. Please call our office to discuss the account. If you have already paid or set up a payment plan, disregard this notice.";
  const result = await Effect.runPromise(assessConversation(["2026-07-03","2026-07-05"].map((receivedAt,i) =>
    ({messageId:String(i),receivedAt,subject:"Account follow-up",body}))));
  assert.equal(result.complete,true);
  assert.equal(result.requests.length,1);
  const [request] = result.requests;
  assert.equal(request.messageId,"0");
  // A requested call can be a required reply. Both subtypes count in Action Items.
  assert.ok(request.kind === "action" || request.kind === "reply", request.kind);
  assert.match(request.headline,/call|contact/i);
  assert.match(request.condition,/paid|made (?:a |the )?payment/i);
  assert.match(request.condition,/plan|arrangement/i);
});

test("local models show the requested payment time and exclude the original installment date", options, async () => {
  const result = await Effect.runPromise(assessActionItem({subject:"Debit returned", body:
    "Your scheduled debit failed. Please make a replacement payment today to restore the account.\nInvoice details\nOriginal installment due on Wed, 04/08/2026."}));
  assert.equal(result.kind,"action");
  assert.match(result.deadline,/today/i);
  assert.doesNotMatch([result.headline,result.condition,result.deadline].join(" "),/04\/08|April 8/i);
});

test("local readers distinguish scheduled repayments from a failed transfer requiring a manual payment", options, async () => {
  const subject = "Your advance confirmation";
  const confirmation = "Your transfer is confirmed. Repayment amount: $145. Repayment scheduled date: May 8. Continue making payments on time to keep your higher limit.";
  const receipt = await Effect.runPromise(assessActionItem({subject, body:confirmation}));
  assert.equal(receipt.kind, "information");
  assert.equal(receipt.headline, undefined);
  assert.equal(receipt.deadline, "");
  const remedy = await Effect.runPromise(assessActionItem({subject,
    body:"The scheduled repayment of $145 failed. Please log in and make a manual payment by Friday to restore your account."}));
  assert.equal(remedy.kind, "action");
  assert.match(remedy.headline ?? "", /pay|transfer/i);
  const thread = await Effect.runPromise(assessConversation(["2026-05-01", "2026-05-02"].map((receivedAt,i) =>
    ({subject, body:confirmation, messageId:String(i), receivedAt}))));
  assert.equal(thread.complete, true);
  assert.deepEqual(thread.requests, []);
});

test("a scheduled AutoPay notice offers self-service without asking for a reply", options, async () => {
  const subject = "Your AutoPay payment is scheduled for May 8";
  const body = "Review the details. Sign in to your account. Your automatic payment is coming up. View or change your AutoPay preferences online.";
  const review = await Effect.runPromise(assessActionItem({subject,body}));
  assert.equal(review.kind,"information");
  assert.equal(review.headline,undefined);
  const failed = await Effect.runPromise(assessActionItem({subject:"Scheduled payment failed",body:"Your AutoPay debit was returned. Please make a manual payment today to restore your account."}));
  assert.equal(failed.kind,"action");
});

test("local readers separate a job alert from a recruiter's invitation to respond", options, async () => {
  const alert = await Effect.runPromise(assessActionItem({subject:"Your software engineer job alert",
    body:"New matches for your search. Software Engineer, Northstar: View job. See all jobs. Manage your job alerts. Unsubscribe."}));
  assert.equal(alert.kind,"information");
  const invitation = await Effect.runPromise(assessActionItem({subject:"Software engineer opportunity",
    body:"Your search engineering work caught my eye. If you're interested in the role, reply with your availability and I will send the details."}));
  // Both readers may see the reply and disagree about whether it is elective.
  if (invitation.kind === "uncertain") assert.match(invitation.hint,/disagree/);
  else assert.equal(invitation.kind,"optional_reply");
});

test("local readers retain personal requests alongside general notices and ambiguous assignments", options, async () => {
  const read = (subject: string, body: string) => Effect.runPromise(assessActionItem({ subject, body }));
  for (const [subject, body] of [
    ["Invoice", "Your invoice is attached. Please remit the outstanding $56.90 within ten working days."],
    ["Family photos", "I found the old album. Would you like me to bring it over?"],
    ["Records", "One of you will be selected later. For now please forward this message to the team."],
  ]) {
    const result = await read(subject, body);
    assert.ok(["reply", "action", "decision"].includes(result.kind), subject + ": " + result.kind);
    assert.ok(result.passage && !result.missingVerdict);
  }
  const volunteer = await read("Team reminder", "Two team members have access to this file. One of you must approve it today.");
  assert.equal(volunteer.kind, "uncertain");
  assert.ok(volunteer.passage && !volunteer.missingVerdict);
});
