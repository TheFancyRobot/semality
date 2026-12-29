import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ConfigProvider, Effect } from "effect";
import { Classifier } from "../src/classifier.ts";
import { prepareChange } from "../src/mail-projection.ts";
import { cases } from "./fixtures/classification.ts";
import { definitions } from "../src/taxonomy.ts";
import { compileRules } from "../src/regex-rules.ts";

const specs = [
  { label: "travel", fields: ["sender"], pattern: "(?i)@airline[.]test$" },
  { label: "development", fields: ["recipient"], pattern: "^dev@" },
  { label: "appointment", fields: ["subject", "body"], pattern: "booking" },
  {
    label: "order",
    fields: ["sender", "recipient", "subject", "body"],
    pattern: "parts",
  },
];

test("redaction opt-out preserves source text and records its provenance", async () => {
  const change = await Effect.runPromise(
    prepareChange(
      Buffer.alloc(32),
      "local",
      {
        kind: "upsert",
        id: "id",
        thread: "thread",
        receivedAt: "2026-01-01T00:00:00Z",
        names: [],
        subject: "Contact Dana Example",
        body: "dana@example.test and token: abc123456789",
      },
      () => Effect.die("redaction must be skipped"),
      null,
      null,
      undefined,
      false,
    ),
  );
  assert.equal(change.kind, "upsert");
  if (change.kind !== "upsert") return;
  assert.equal(change.clean.subject, "Contact Dana Example");
  assert.equal(change.clean.body, "dana@example.test and token: abc123456789");
  assert.equal(change.clean.redacted, false);
});

test("regex fields match independently, with import-time evidence for addresses", async () => {
  const rules = compileRules(specs);
  assert.deepEqual(
    rules.classify({ subject: "An update", body: "", providerPromotion: true }).labels,
    ["promotion"],
  );
  const change = await Effect.runPromise(
    prepareChange(
      Buffer.alloc(32),
      "local",
      {
        kind: "upsert",
        id: "id",
        thread: "thread",
        receivedAt: "2026-01-01T00:00:00Z",
        sender: ["info@AIRLINE.test"],
        recipient: ["parts@shop.test", "dev@work.test"],
        names: [],
        subject: "Hi",
        body: "Confirm your booking",
      },
      (subject, body) => Effect.succeed({ subject, body }),
      null,
      null,
      rules,
    ),
  );
  assert.ok(change.kind === "upsert");
  assert.doesNotMatch(JSON.stringify(change), /@/);
  assert.deepEqual(rules.classify(change.clean), {
    labels: ["appointment", "development", "order", "travel"],
    addressRulesComplete: true,
  });
  const swapped = {
    ...rules.matchAddresses(["dev@work.test"], ["info@AIRLINE.test"]),
    subject: "booking",
    body: "dev@work.test",
  };
  assert.deepEqual(rules.classify(swapped).labels, ["appointment"]);
  assert.deepEqual(rules.classify({ subject: "", body: "parts" }), {
    labels: ["order"],
    addressRulesComplete: false,
  });
  const changed = compileRules([{ ...specs[0], pattern: "@other[.]test$" }]);
  assert.deepEqual(changed.classify(change.clean), {
    labels: [],
    addressRulesComplete: false,
  });
  assert.throws(() => compileRules([{ ...specs[0], pattern: "[" }]));
  assert.throws(() => compileRules([{ ...specs[0], fields: [] }]));
  assert.throws(() => compileRules([{ ...specs[0], fields: ["thread"] }]));
});

test("explicit regex bypasses inference; auto falls back or merges verified model findings", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "semality-regex-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, "rules.json");
  await writeFile(file, JSON.stringify(specs));
  const mail = { subject: "booking", body: "Your order is confirmed." };
  const fetch = t.mock.method(
    globalThis,
    "fetch",
    async () => new Response(null, { status: 503 }),
  );
  await Effect.runPromise(
    Effect.gen(function* () {
      const classifier = yield* Classifier;
      const forced = yield* classifier.classify(mail, "regex");
      assert.deepEqual(forced.labels, ["appointment", "order"]);
      assert.equal(forced.source, "regex");
      assert.equal(fetch.mock.callCount(), 0);
      const fallback = yield* classifier.classify(mail);
      assert.deepEqual(fallback, { ...forced, source: "regex-fallback" });
      assert.equal(fetch.mock.callCount(), 1);
      const unavailable = yield* Effect.result(
        classifier.classify(mail, "llm"),
      );
      assert.ok(
        unavailable._tag === "Failure" && unavailable.failure.status === 503,
      );
      fetch.mock.mockImplementation(async () =>
        Response.json({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  findings: [{ label: "order", quote: "order is confirmed" }],
                }),
              },
            },
          ],
        }),
      );
      const llmOnly = yield* classifier.classify(mail, "llm");
      assert.deepEqual(llmOnly, {
        labels: ["order"],
        source: "llm",
        addressRulesComplete: null,
      });
      const combined = yield* classifier.classify(mail);
      assert.deepEqual(combined.labels, ["appointment", "order"]);
      assert.equal(combined.source, "rules+model");
    }).pipe(
      Effect.provide(Classifier.layer),
      Effect.provideService(
        ConfigProvider.ConfigProvider,
        ConfigProvider.fromUnknown({ CLASSIFIER_REGEX_FILE: file }),
      ),
    ),
  );
});

test("deployment mode locks requests and auto follows the lock", async (t) => {
  const configured = (mode: string) =>
    Effect.provideService(
      ConfigProvider.ConfigProvider,
      ConfigProvider.fromUnknown({ CLASSIFIER_MODE: mode }),
    );
  const mail = { subject: "Newsletter", body: "Amount paid: $20." };
  const fetch = t.mock.method(globalThis, "fetch", async () =>
    Response.json({
      choices: [{ message: { content: JSON.stringify({ findings: [] }) } }],
    }),
  );
  for (const mode of ["regex", "llm"] as const) {
    await Effect.runPromise(
      Effect.gen(function* () {
        const classifier = yield* Classifier;
        for (const requested of [undefined, "auto", mode] as const) {
          const result = yield* classifier.classify(mail, requested);
          assert.equal(result.source, mode);
          assert.deepEqual(
            result.labels,
            mode === "regex" ? ["newsletter", "payment"] : [],
          );
        }
        const denied = yield* Effect.result(
          classifier.classify(mail, mode === "regex" ? "llm" : "regex"),
        );
        assert.ok(denied._tag === "Failure" && denied.failure.status === 403);
        assert.equal(fetch.mock.callCount(), mode === "regex" ? 0 : 3);
      }).pipe(Effect.provide(Classifier.layer), configured(mode)),
    );
  }
  await assert.rejects(
    Effect.runPromise(
      Classifier.pipe(Effect.provide(Classifier.layer), configured("typo")),
    ),
  );
});

test("starter regex rules cover each built-in label and abstain on ambiguous mail", () => {
  const defaults = compileRules([]);
  const expected = new Set<string>();
  for (const mail of cases) {
    const { labels } = defaults.classify(mail);
    for (const label of mail.include) {
      expected.add(label);
      assert.ok(
        labels.includes(label),
        mail.subject + " should match " + label,
      );
    }
    for (const label of mail.exclude)
      assert.ok(
        !labels.includes(label),
        mail.subject + " falsely matched " + label,
      );
  }
  assert.deepEqual([...expected].sort(), Object.keys(definitions).sort());
});

test("direct questions about the sender's help start conversations without a reply prefix", () => {
  const rules = compileRules([]);
  const conversation = (body: string) => rules.classify({ subject: "Plans", body }).labels.includes("correspondence");
  for (const question of [
    "I have a spare seat. Would you like me to pick you up?",
    "Do you want me to book the room?",
    "Shall I bring my notes tomorrow?",
  ]) assert.equal(conversation(question), true, question);
  for (const notice of [
    "Would you like to join our newsletter?",
    "Do you want an upgrade?",
    "Would you like me to",
    "Example wording: Shall I bring my notes?",
  ]) assert.equal(conversation(notice), false, notice);
});

test("masked identifiers retain transactional context without classifying a placeholder alone", () => {
  const rules = compileRules([]);
  const labels = (body: string) => rules.classify({ subject: "Update", body }).labels;
  assert.deepEqual(labels("Flight [PII] to [PII] will depart from gate [PII]."), ["travel"]);
  assert.deepEqual(labels("Flight [PII] is delayed."), ["travel"]);
  assert.deepEqual(labels("Your account [SECRET] been changed successfully."), ["security"]);
  assert.deepEqual(labels("Your [SECRET] reset."), ["security"]);
  for (const text of ["[SECRET]", "Your account [SECRET] is a voucher.", "Flight [PII] deals", "Your [PII] changed."])
    assert.deepEqual(labels(text), [], text);
});

test("starter rules require confirmed events, including for small amounts", () => {
  const rules = compileRules([]);
  const labels = (body: string) => rules.classify({ subject: "Details", body }).labels;
  for (const body of [
    "Would you like an annual family membership?",
    "If your order for a table is confirmed, we will let you know.",
    "Your order for a sofa has not been confirmed.",
    "If your card was charged £100, call our support line.",
    "Your card was charged $0.00 for verification.",
    "Your payment of $12 was processed only if the balance was sufficient.",
    "We refunded you £55.60 only if the return passed inspection.",
    "Your order is confirmed only if the payment clears.",
    "No order was placed.",
    "Please pay €0.00.",
    "We have not issued a credit. Your refund is pending.",
    "If your return arrived and a $15 credit was issued, check your balance.",
    "The bag arrived and a $0.00 credit was issued.",
    "The return arrived and a $7 credit was issued only if it was unopened.",
    "Tracking number unavailable. Your parcel has not shipped.",
    "Would you like to book a meeting?",
  ]) assert.deepEqual(labels(body), [], body);
  assert.deepEqual(labels("Your payment of £0.04 was processed."), ["payment"]);
  assert.deepEqual(labels("You made a $12 payment with no additional fee."), ["payment"]);
  assert.deepEqual(labels("Your order is confirmed and will ship tomorrow."), ["order"]);
  assert.deepEqual(labels("We charged your card $12.50. If you need help, contact us."), ["payment"]);
  assert.deepEqual(labels("We refunded $5 only if eligible. We refunded $2."), ["refund"]);
  assert.deepEqual(labels("Your account was charged €1,101.20."), ["payment"]);
  assert.deepEqual(labels("We refunded you £55.60."), ["refund"]);
  assert.deepEqual(labels("Your items arrived and a €12 credit has been issued."), ["refund"]);
  assert.deepEqual(labels("Your $13 balance is due next week."), ["bill"]);
  assert.deepEqual(labels("Your medical appointment is booked for Thursday."), ["appointment", "healthcare"]);
  assert.deepEqual(labels("Your train leaves in an hour."), ["travel"]);
});

test("a dated service invoice subject supplies billing evidence", () => {
  const rules = compileRules([]);
  const plainBody = "Your document is available in the portal.";
  for (const subject of [
    "Invoice for your 4/15/26 session with Example Provider",
    "Invoice for your [DATE] consultation",
    "Invoice for 2026-04-15 appointment",
  ]) {
    assert.deepEqual(rules.classify({ subject, body: plainBody }).labels, ["bill", "invoice"]);
  }
  assert.deepEqual(rules.classify({
    subject: "Invoice for your 4/15/26 session",
    body: "This invoice was paid in full.\nTotal paid: $50.",
  }).labels, ["payment"]);
  assert.deepEqual(rules.classify({
    subject: "Invoice template available",
    body: "Example: Invoice for your 4/15/26 session.",
  }).labels, []);
});

test("invoice rules distinguish the original billing message from a follow-up", () => {
  const rules = compileRules([]);
  assert.deepEqual(rules.classify({
    subject: "Studio equipment order",
    body: "Please find your invoice attached. It covers the studio equipment we delivered today.",
  }).labels, ["bill", "invoice"]);
  for (const subject of ["Invoice #129", "Your account needs attention"]) {
    assert.deepEqual(rules.classify({
      subject,
      body: "Your invoice is overdue. Balance due: $129. Here is your invoice.",
    }).labels, ["bill"]);
  }
  assert.deepEqual(rules.classify({
    subject: "Payment confirmation",
    body: "We received your payment.\nAttached is your invoice for your records.",
  }).labels, ["payment"]);
});
