import { test } from "node:test";
import assert from "node:assert/strict";
import { assess, reviewWindow } from "../src/review/triage.js";

test("Action Items cites a literal request, preserves uncertainty, and does not invent a deadline", () => {
  const read = (body, subject = "Studio notes") => assess({ body, subject });
  const direct = read(
    "For the press check.\nCould you approve the cover by Friday?\nThanks.",
  );
  assert.equal(direct.kind, "decision");
  assert.equal(direct.passage, "Could you approve the cover by Friday?");
  assert.equal(direct.deadline, "by Friday");
  const current = read("On Friday we close the books.\nPlease send me the signed form.\nAs Dana wrote: it is urgent.");
  assert.equal(current.kind, "action");
  assert.equal(current.passage, "Please send me the signed form.");
  assert.equal(read("> Pay by Friday.\nCould you approve the cover by Monday?").deadline, "by Monday");
  const conflicting = read(
    "Could you approve the cover by Friday? Could you approve it by Tuesday instead?",
  );
  assert.equal(conflicting.kind, "uncertain");
  assert.equal(conflicting.deadline, "");
  assert.equal(read("Could someone approve this by Friday?").kind, "uncertain");
  assert.equal(
    read("Could you approve the cover? Please disregard that request.").kind,
    "uncertain",
  );
  assert.equal(
    read(
      "For reference, the proofs are ready.\n> Could you approve it by Friday?",
    ).kind,
    "information",
  );
  assert.equal(read("Could you share your notes when you can?").deadline, "");
  assert.equal(read("Miscellaneous notes.").kind, "uncertain");
  assert.equal(
    read(
      "For reference, here are the proofs. Please let me know if you have any questions.",
    ).kind,
    "information",
  );
  assert.equal(read("For reference. " + "a".repeat(17000)).clipped, true);
});

const sale = "🎉 30% off lab tests for Cyber Week";
const headline = "Trump losing his grip on GOP and [PII] know it";

test("news headlines, rhetorical questions and appeals to readers do not request a personal response", () => {
  for (const body of [
    "Can you believe it? Read the full story.",
    "We need your support by Friday. Please chip in to support our reporting.",
    "Please reply with your thoughts. Read the full article. Unsubscribe.",
    "In today’s newsletter, the reporter asked “Could you confirm that by Friday?”",
    "Could you share this story with your friends? View this email in your browser.",
    "Will you help spread the word by Friday? Read the full article. Unsubscribe.",
  ]) {
    const result = assess({ subject: headline, body });
    assert.equal(result.kind, "information", body);
    assert.equal(result.deadline, "", body);
    assert.equal(result.promotion, undefined);
  }
  assert.notEqual(assess({ subject: headline }).kind, "reply");
  assert.notEqual(assess({ subject: "Can you believe the result?", body: "" }).kind, "reply");
  const ask = "Could you tell me what you think of this article by Friday?";
  const personal = assess({ subject: headline, body: ask + "\nRead the full story. Unsubscribe." });
  assert.equal(personal.kind, "reply");
  assert.equal(personal.deadline, "by Friday");
  assert.equal(personal.passage, ask);
  const attachment = "Could you translate the attached document for me?";
  assert.equal(assess({ subject: headline, body: attachment }).kind, "reply");
});

test("older encrypted reply labels require support in their saved evidence", () => {
  const saved = { version: 2, kind: "reply", field: "Message", passage: "Will you chip in to support our reporting by Friday?", deadline: "by Friday", hint: "", clipped: false };
  assert.equal(assess({ subject: headline, review: saved }).kind, "information");
  assert.equal(assess({ subject: headline, review: { ...saved, field: "Subject", passage: headline } }).kind, "uncertain");
  const direct = { ...saved, passage: "Could you confirm the interview by Friday?" };
  assert.equal(assess({ subject: headline, review: direct }), direct);
  const partial = { ...saved, passage: "Could you", clipped: true };
  assert.equal(assess({ subject: headline, review: partial }), partial);
});
test("sales invitations stay informational and never borrow the offer's expiry as a deadline", () => {
  const offers = [
    { subject: sale, body: "Please choose your bundle by Friday." },
    { subject: sale, body: "Could you book a test before Friday?" },
    { subject: sale, body: "" },
    { subject: "Last chance", body: "Could you guess what's inside? Save 25% before midnight. Shop now." },
    { subject: "What's new this season", body: "Explore our latest collection. Please reply by Tuesday to claim your discount." },
    { subject: "Our latest release", body: "Would you like to book a demo by Tuesday?" },
    { subject: "Early access for members", body: "Please reply before Friday to reserve yours. Unsubscribe." },
    { subject: "Re: 30% off this week", body: "Could you reply by Friday?" },
    { subject: "A note from the studio", body: "Could you take a look before Friday?", providerPromotion: true },
    { subject: "Free shipping on your first order", body: "Shop now.\n> Could you approve the budget by Friday?" },
  ];
  for (const source of offers) {
    const result = assess(source);
    assert.equal(result.kind, "information", source.subject);
    assert.equal(result.promotion, true, source.subject);
    assert.equal(result.deadline, "", source.subject);
    assert.ok((result.field === "Subject" ? source.subject : source.body).includes(result.passage));
  }
});

test("an offer or list footer does not hide an existing obligation or supply its deadline", () => {
  const examples = [
    {
      subject: "Your scheduled lab appointment",
      body: "Please confirm your appointment by Tuesday. Save 30% on additional tests by Friday.",
      kind: "reply", deadline: "by Tuesday",
    },
    {
      subject: "30% off campaign",
      body: "Could you approve the campaign budget by Tuesday? Shop now before Friday.",
      kind: "decision", deadline: "by Tuesday",
    },
    {
      subject: "A message about your lab visit",
      body: "Please confirm your appointment and save 30% on extras by Friday.",
      kind: "reply", deadline: "",
    },
    {
      subject: "Re: 30% off the renewal",
      body: "Could you approve the discount by noon?",
      kind: "decision", deadline: "by noon",
    },
    {
      subject: "Follow-up", providerPromotion: true,
      body: "Could you upload the signed consent form? Our limited-time offer ends by Friday.",
      kind: "action", deadline: "",
    },
    {
      subject: "Lunch next week",
      body: "Could you let me know if Tuesday works? Shop our sale by Friday. Unsubscribe.",
      kind: "reply", deadline: "",
    },
    {
      subject: "Please confirm your appointment by noon",
      body: "Special offer for additional tests. Unsubscribe.",
      kind: "reply", deadline: "by noon",
    },
    {
      subject: "Invoice reminder", providerPromotion: true,
      body: "Please pay by Friday. Use promo code NEXT on your next order.",
      kind: "action", deadline: "by Friday",
    },
    {
      subject: "Your receipt",
      body: "Thank you for your payment. Please choose a bundle for next time. Shop now.",
      kind: "information", deadline: "",
    },
    {
      subject: "An update from our office",
      body: "Please send the signed contract by Friday. Manage your preferences.",
      kind: "action", deadline: "by Friday",
    },
  ];
  for (const { kind, deadline, ...source } of examples) {
    const result = assess(source);
    assert.equal(result.kind, kind, source.subject);
    assert.equal(result.deadline, deadline, source.subject);
    assert.equal(result.promotion, undefined, source.subject);
  }
});

test("earlier private reviews are corrected only when the retained evidence supports a promotion", () => {
  const saved = {
    kind: "decision", field: "Message", passage: "Please choose your bundle by Friday.",
    deadline: "by Friday", hint: "", clipped: false,
  };
  const result = assess({ subject: sale, review: saved });
  assert.equal(result.promotion, true);
  assert.equal(result.kind, "information");
  assert.equal(result.field, "Subject");
  assert.equal(result.passage, sale);
  assert.equal(result.deadline, "");
  assert.equal(assess({ subject: sale, review: { ...saved, clipped: true, passage: "Could you take a look by Friday?" } }).promotion, true);
  assert.equal(assess({ subject: "Studio notes", review: saved }), saved);
  const approval = { ...saved, passage: "Could you approve the campaign budget by Friday?" };
  assert.equal(assess({ subject: sale, review: approval }), approval);
  const incomplete = { ...saved, clipped: true, passage: "Could you please review the attached" };
  assert.equal(assess({ subject: sale, review: incomplete }), incomplete);
  const current = { ...approval, version: result.version, clipped: true, passage: "Could you review" };
  assert.equal(assess({ subject: sale, review: current }), current);
});

test("daily window spans seven local dates across clock changes and ends at the displayed minute", () => {
  const previous = process.env.TZ;
  try {
    process.env.TZ = "America/Chicago";
    assert.deepEqual(reviewWindow(new Date("2026-11-03T17:05:58Z")), {
      start: "2026-10-28T05:00:00.000Z",
      end: "2026-11-03T17:05:00.000Z",
    });
    assert.deepEqual(reviewWindow(new Date("2026-03-11T16:21:42Z")), {
      start: "2026-03-05T06:00:00.000Z",
      end: "2026-03-11T16:21:00.000Z",
    });
  } finally {
    if (previous === undefined) delete process.env.TZ;
    else process.env.TZ = previous;
  }
});
