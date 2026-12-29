import { categoryCatalog } from "../src/categories.ts";
import { failure } from "../src/services.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { Effect, Layer, ManagedRuntime } from "effect";
import { Classifier } from "../src/classifier.ts";
import { processClassification } from "../src/classification-worker.ts";
import { search } from "../src/search.ts";
import { definitions, ruleLabels, validateFindings } from "../src/taxonomy.ts";
import { openEmbeddedDemo } from "../scripts/embedded-db.ts";
import { fixture, seed } from "../src/demo.ts";
import { detector } from "./fixtures/privacy-detector.ts";
import { decrypt, encrypt } from "../src/privacy.ts";

const query = "how much money did i spend on bicycle parts?";
test("bicycle parts are classified only when configured as a custom label", () => {
  const body = "Replacement bicycle brake pads";
  const label = "bicycle-parts";
  const findings = { findings: [{ label, quote: body }] };
  assert.deepEqual(validateFindings({ findings: [] }, body, definitions), []);
  assert.throws(
    () => validateFindings(findings, body, definitions),
    /invalid category/,
  );
  assert.deepEqual(
    validateFindings(findings, body, {
      ...definitions,
      [label]: "Bicycle components",
    }),
    [label],
  );
});
test("ungrounded, unknown, or conditional claims cannot create a payment label", () => {
  const labels = (body: string, quote: string) =>
    validateFindings(
      { findings: [{ label: "payment", quote }] },
      body,
      definitions,
    );
  assert.deepEqual(labels("Save $10", "You paid $10"), []);
  assert.deepEqual(
    labels("If you paid $50 then claim your prize", "you paid $50"),
    [],
  );
  assert.deepEqual(
    labels("We charged your card $24.", "We charged your card $24."),
    ["payment"],
  );
  assert.throws(() =>
    validateFindings(
      { findings: [{ label: "administrator", quote: "foo" }] },
      "foo",
      definitions,
    ),
  );
});

test("model event quotes cannot hide a denial or a zero amount", () => {
  for (const [label, prefix, quote] of [
    ["order", "No ", "order was placed"],
    ["payment", "Unless ", "your card was charged $7.95"],
    ["refund", "If ", "we refunded £3.50"],
    ["payment", "", "We charged your account $0.00"],
    ["bill", "", "Balance due: €0.00"],
    ["refund", "", "We refunded £0"],
  ]) {
    assert.deepEqual(validateFindings({ findings: [{ label, quote }] }, prefix + quote, definitions), [], label);
  }
});

test("a previous line's wording cannot turn a receipt into a conditional payment", () => {
  for (const text of [
    "Your order will ship soon\nWe received your payment.",
    "Your May statement\nPayment received.",
    "Your May statement\r\n  Payment received.",
    "Your May statement\rPayment received.",
    "If needed, check and call us\u2028Payment received.",
  ]) assert.ok(ruleLabels(text).has("payment"), text);
  for (const text of ["Payment received only if funds clear.", "Your May statement\nPayment received for $0.00."])
    assert.equal(ruleLabels(text).has("payment"), false, text);
});

test("a receipt with a zero amount cannot be rescued by quoting only the confirmation", () => {
  const paid = (text: string, quote = text) =>
    validateFindings({ findings: [{ label: "payment", quote }] }, text, definitions);
  for (const [event, amount] of [
    ["We received your payment", " of $0.00."],
    ["Payment received", " for £ 0.0."],
    ["Payment was successful", " for €0."],
  ]) {
    assert.equal(ruleLabels(event + amount).has("payment"), false);
    assert.deepEqual(paid(event + amount, event), []);
    assert.deepEqual(paid(event + amount), []);
    for (const suffix of [".", " of $0.01.", " for £2.00."]) {
      assert.ok(ruleLabels(event + suffix).has("payment"));
      assert.deepEqual(paid(event + suffix, event), ["payment"]);
    }
  }
  const mixed = "Payment received for $0.00. We received your payment of $36.";
  assert.ok(ruleLabels(mixed).has("payment"));
  assert.deepEqual(paid(mixed, "Payment received"), []);
  assert.deepEqual(paid(mixed), ["payment"]);
});

test("evidence qualifiers apply to the quoted event, including omitted conditions", () => {
  const labels = (label: string, text: string, quote = text) =>
    validateFindings({ findings: [{ label, quote }] }, text, definitions);
  for (const [label, event, condition] of [
    ["payment", "Your payment of $12 was processed", " only if the balance was sufficient."],
    ["refund", "We refunded you £55.60", " only if the return passed inspection."],
    ["order", "Your order is confirmed", " unless your card was declined."],
    ["payment", "We charged your card $12.50", " if you accepted the offer."],
  ]) {
    assert.deepEqual(labels(label, event + condition), [], event);
    assert.deepEqual(labels(label, event + condition, event), [], event);
    assert.deepEqual(labels(label, event + "."), [label], event);
  }
  for (const [label, text] of [
    ["payment", "You made a $12 payment with no additional fee."],
    ["payment", "We charged your card $12.50. If you need help, contact us."],
    ["order", "Your order is confirmed and will ship tomorrow."],
    ["refund", "We refunded you £55.60 and will email a receipt."],
  ]) assert.deepEqual(labels(label, text), [label], text);
});

test("a credit in a second clause still needs unconditional source evidence", () => {
  const credit = "a £12.25 credit was issued";
  const claim = "The return was received and " + credit;
  const labels = (text: string, quote = text) =>
    validateFindings({ findings: [{ label: "refund", quote }] }, text, definitions);
  for (const quote of [credit, claim]) {
    assert.deepEqual(labels(claim + ".", quote), ["refund"]);
    assert.deepEqual(labels("If " + claim + ", keep this email.", quote), []);
    assert.deepEqual(labels(claim + " only if the items matched.", quote), []);
  }
  assert.deepEqual(labels("The payment failed and " + credit + ".", credit), ["refund"]);
});

test("a service update alone is insufficient evidence of a conversation", () => {
  const labels = (quote: string) => validateFindings(
    { findings: [{ label: "correspondence", quote }] }, quote, definitions,
  );
  const notice = "Your lab results are now available.";
  for (const quote of [
    "Your account [SECRET] been changed successfully.",
    "Your password has been reset.",
    "Patient portal\n" + notice + " Please contact the clinic for details.",
    "Your prescription is ready for pickup.",
  ]) assert.deepEqual(labels(quote), [], quote);
  for (const quote of [
    notice + " Should we call together?",
    "Your password has been reset. I can help you sign back in.",
    "Thanks for your notes. Your slides are ready.",
    "The change request is available for review.",
  ]) assert.deepEqual(labels(quote), ["correspondence"], quote);
});

test("model billing evidence can quote a dated service invoice subject", () => {
  const subject = "Invoice for your 4/15/26 session";
  const findings = { findings: [{ label: "bill", quote: subject }] };
  assert.deepEqual(validateFindings(findings, subject + "\nYour document is ready.", definitions), ["bill"]);
  assert.deepEqual(validateFindings(findings, subject + "\nPaid in full.", definitions), []);
  assert.deepEqual(validateFindings(findings, "Example subject lines\n" + subject, definitions), []);
});

test("model invoices need evidence of original billing", () => {
  const quote = "Amount due: $129";
  const findings = { findings: [{ label: "invoice", quote }] };
  assert.deepEqual(validateFindings(findings, "Your invoice\n" + quote, definitions), ["bill", "invoice"]);
  assert.deepEqual(validateFindings(findings, "Your invoice is overdue\n" + quote, definitions), []);
  assert.deepEqual([...ruleLabels("Your invoice\nInvoice #129 is unpaid. Here is your invoice.")], ["bill", "invoice"]);
  for (const notice of ["Invoice #129 is overdue.", "Invoice A-10 remains past due.", "Reminder: invoice 123 remains unpaid."]) {
    const text = "Your invoice\n" + notice;
    assert.deepEqual([...ruleLabels(text)], ["bill"], notice);
    for (const evidence of ["Your invoice", notice])
      assert.deepEqual(validateFindings({ findings: [{ label: "invoice", quote: evidence }] }, text, definitions), []);
  }
  assert.deepEqual(validateFindings(findings, "Payment reminder\n" + quote + ". Here is your invoice.", definitions), []);
  for (const notice of [
    "Copy of invoice #129", "Here is another copy of the invoice.", "This is a copy of your invoice.",
    "Duplicate invoice", "Attached is a copy of invoice 129.", "Resending your invoice.",
  ]) {
    const text = "Your invoice\n" + notice + "\n" + quote;
    assert.deepEqual([...ruleLabels(text)], ["bill"], notice);
    assert.deepEqual(validateFindings(findings, text, definitions), [], notice);
  }
  for (const offer of [
    "If you need a copy of your invoice, call us.", "Duplicate invoice available on request.",
    "Invoice copy is available upon request.", "A copy of your invoice can be requested.",
    "A duplicate invoice will be provided on request.",
  ]) {
    const original = "Your invoice\n" + quote + ".\n" + offer;
    assert.deepEqual([...ruleLabels(original)], ["bill", "invoice"], offer);
    assert.deepEqual(validateFindings(findings, original, definitions), ["bill", "invoice"], offer);
    assert.deepEqual([...ruleLabels(original + "\nDuplicate invoice")], ["bill"], offer);
  }
});

test("historical worker, retries, corrections, revision fencing and authorized semantic filtering", async (t) => {
  await detector(t);
  const token = randomBytes(32).toString("hex");
  process.env.DEMO_TOKEN = token;
  process.env.CONTENT_KEY = randomBytes(32).toString("hex");
  const { db, services } = await openEmbeddedDemo();
  const original = globalThis.fetch;
  globalThis.fetch = async () =>
    Response.json({
      data: [
        { embedding: Array.from({ length: 384 }, (_, i) => (i === 0 ? 1 : 0)) },
      ],
    });
  let fail = true,
    block = false;
  const started = Promise.withResolvers<void>(),
    release = Promise.withResolvers<void>();
  const classifier = Layer.succeed(Classifier)({
    mode: "auto",
    version: "test-1",
    vocabulary: definitions,
    classify: (mail) =>
      Effect.gen(function* () {
        if (fail) {
          return yield* failure(503, "classification_unavailable");
        }
        if (block) {
          started.resolve();
          yield* Effect.promise(() => release.promise);
        }
        return {
          labels:
            mail.body.includes("chainring") || mail.body.includes("clinic")
              ? ["payment"]
              : ["promotion"],
          source: "rules+model" as const,
          addressRulesComplete: true,
        };
      }),
  });
  const rt = ManagedRuntime.make(Layer.merge(services, classifier));
  t.after(async () => {
    release.resolve();
    globalThis.fetch = original;
    await rt.dispose();
    await db.close();
  });
  await db.exec("SET ROLE gateway_writer");
  await rt.runPromise(seed);
  assert.equal(await rt.runPromise(processClassification()), "deferred");
  await db.exec("UPDATE messages SET category_due=now()");
  fail = false;
  for (let i = 0; i < 3; i++)
    assert.equal(await rt.runPromise(processClassification()), "classified");
  assert.equal(await rt.runPromise(processClassification()), "idle");
  // A completed classifier may abstain. Its empty assignment still counts as coverage.
  await db.query("UPDATE messages SET category_labels=ARRAY[]::text[] WHERE id=$1", [fixture.other]);
  const request = {
    query: "bike parts",
    mode: "semantic",
    categories: ["payment", "payment"],
  };
  const asApi = () => db.exec("RESET ROLE; SET ROLE gateway_api");
  await asApi();
  for (const mode of ["keyword", "semantic", "hybrid"]) {
    const broad = await rt.runPromise(search(token, { query, mode }));
    assert.deepEqual(broad.appliedCategories, []);
    const exploratory = await rt.runPromise(
      search(token, { query, mode, categories: [] }),
    );
    assert.deepEqual(exploratory.appliedCategories, []);
  }
  const result = await rt.runPromise(search(token, request));
  assert.deepEqual(
    result.hits.map((h) => h.messageId),
    [fixture.receipt],
  );
  assert.deepEqual(result.appliedCategories, ["payment"]);
  assert.deepEqual(result.coverage[0].reasons, []);
  await db.exec("RESET ROLE; SET ROLE gateway_writer");
  const { rows: [originalSource] } = await db.query<{ payload: string }>("SELECT payload FROM messages WHERE id=$1", [
    fixture.receipt,
  ]);
  const key = Buffer.from(process.env.CONTENT_KEY!, "hex");
  const identity = [fixture.tenant, fixture.account, fixture.receipt].join("/");
  const revised = encrypt(key, identity + "/2", decrypt(key, identity + "/1", originalSource.payload));
  await db.query("UPDATE messages SET revision=2,projection_revision=2,payload=$2 WHERE id=$1", [fixture.receipt, revised]);
  await asApi();
  const changed = await rt.runPromise(search(token, request));
  assert.deepEqual(changed.hits, []);
  assert.ok(changed.coverage[0].reasons.includes("category_index_partial"));
  await db.exec("RESET ROLE; SET ROLE gateway_writer");
  // Restore the original revision for the encrypted fixture to be readable.
  await db.query("UPDATE messages SET revision=1,projection_revision=1,payload=$2 WHERE id=$1", [fixture.receipt, originalSource.payload]);
  block = true;
  const slow = rt.runPromise(processClassification());
  await started.promise;
  await db.query(
    "UPDATE messages SET category_lease=NULL,category_labels=ARRAY['custom'],category_source='owner' WHERE id=$1",
    [fixture.receipt],
  );
  release.resolve();
  assert.equal(await slow, "superseded");
  await db.query(
    "UPDATE messages SET category_labels=ARRAY['hidden'] WHERE id=$1",
    [fixture.privateReply],
  );
  await asApi();
  const catalog = await rt.runPromise(categoryCatalog(token));
  assert.ok(catalog.categories.some((c) => c.label === "custom"));
  assert.ok(!catalog.categories.some((c) => c.label === "hidden"));
  await assert.rejects(rt.runPromise(categoryCatalog("invalid")));
  assert.deepEqual(
    (
      await rt.runPromise(
        search(token, {
          query: "bicycle parts",
          mode: "hybrid",
          categories: ["custom"],
        }),
      )
    ).hits.map((h) => h.messageId),
    [fixture.receipt],
  );
});
