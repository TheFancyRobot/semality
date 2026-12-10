import { Config, Schema } from "effect";

// Purpose and topic are independent. A receipt can include a promotion.
export const definitions: Record<string, string> = {
  payment:
    "Evidence the recipient actually paid or was charged. A quoted price, unpaid invoice, conditional offer or order awaiting payment is insufficient.",
  order: "A specific order was placed or confirmed.",
  refund: "An actual return, refund or credit was issued to the recipient.",
  bill: "An invoice, statement or request for a payment still due.",
  invoice: "The original invoice issued for specific goods or services, including an email that delivers it. Exclude payment reminders, overdue notices, receipts, and quotes.",
  shipping: "Tracking, dispatch or delivery of a specific shipment.",
  promotion: "Advertisement, sale, coupon or offer.",
  newsletter: "Recurring editorial digest or informational bulletin.",
  appointment: "A particular meeting, booking or appointment.",
  travel: "Transportation, lodging or a travel itinerary.",
  subscription: "A recurring membership, renewal or cancellation.",
  security: "Account security, sign-in or authentication notice.",
  development: "Software development, source code or issue tracking.",
  healthcare: "Medical care, prescriptions or health services.",
  correspondence: "A personal or work conversation.",
};
export const Label = Schema.String.check(
  Schema.isPattern(/^[a-z][a-z0-9-]{0,47}$/),
);
export const Labels = Schema.Array(Label).check(Schema.isMaxLength(32));
/** Bump when changes to the prompt, evidence checks, or built-in financial rules require reclassification. */
export const taxonomyRevision = "taxonomy-2.prompt-2.rules-8";

export const ClassificationMethod = Schema.Literals(["auto", "regex", "llm"]);
export type ClassificationMethod = typeof ClassificationMethod.Type;
export const classificationMode = Config.schema(
  ClassificationMethod,
  "CLASSIFIER_MODE",
).pipe(Config.withDefault("auto" as const));

export const findingSchema = Schema.Struct({
  findings: Schema.Array(
    Schema.Struct({
      label: Label,
      quote: Schema.String.check(Schema.isBetweenLength(3, 240)),
    }),
  ).check(Schema.isMaxLength(32)),
});

// Financial evidence has a second, deterministic check independent of the model.
const paid =
  /\b(?:amount paid|total paid|paid(?: in full| today)?\s*[:$£€\d]|(?:you|we) paid|(?:was|we|you were|we have) charged|payment (?:received|successful|processed)|received your payment|charged (?:to|your)|purchased for)\b/i;
const conditional =
  /\b(?:if|could|would|will|may|might|never|not|wasn.t|weren.t|failed|declined|pending|example|hypothetical|pre.authori[sz])\b/i;
const due = /\b(?:amount due|balance due)\s*:\s*[$£€]\s*(?!0(?:\.00)?\b)\d/i;
// A dated service invoice can be identified by its subject when the amount
// and payment instructions are only available in a separate document.
const invoiceSubject =
  /^[ \t]*invoice[ \t]+for[ \t]+(?:your[ \t]+)?(?:\d{1,2}\/\d{1,2}\/(?:\d{4}|\d{2})|\d{4}-\d{2}-\d{2}|\[date\])[ \t]+(?:session|appointment|visit|consultation)\b/i;
const invoiceHeading =
  /^[ \t]*(?:(?:your|new)[ \t]+)?invoice(?:[ \t]*(?:[:#]|[–—-])[ \t]*\S.*|[ \t]+(?:for|from)[ \t]+\S.*)?[ \t]*$/i;
const invoiceDelivery =
  /(?:^|[.!?\n][ \t]*)(?:please find (?:your|the) invoice attached|attached is (?:your|the) invoice|here is your invoice|your invoice (?:is attached|is ready|is now available))\b/im;
const invoiceFollowUp =
  /\b(?:reminders?|overdue|past[- ]due|missed payment|payment confirmation|payment received|second notice|final notice|resending|previously sent|copy of (?:your|the) invoice|pro forma|draft|template|sample|estimate|quote|receipt)\b/i;
const overdueInvoiceRequest =
  /(?:^|[.!?\n])[ \t]*(?:you missed a payment|your (?:invoice|payment|balance|account) (?:is|was|remains) (?:now )?(?:past[- ]due|overdue))\b/im;
const settledInvoice = /\b(?:paid in full|no payment (?:is )?due)\b/i;
const hasServiceInvoiceSubject = (text: string) =>
  invoiceSubject.test(text) && !settledInvoice.test(text);
function hasOriginalInvoice(text: string) {
  const [subject] = text.split("\n", 1);
  return (
    !invoiceFollowUp.test(subject) &&
    !overdueInvoiceRequest.test(text) &&
    !settledInvoice.test(text) &&
    (invoiceSubject.test(subject) ||
      invoiceDelivery.test(text) ||
      (invoiceHeading.test(subject) && due.test(text)))
  );
}
const paidLine =
  /^(?:amount paid|total paid)\s*:\s*[$£€]\s*\d[\d,.]*(?:\s|$|[.!])/im;
// Match an affirmative settlement statement with an actual amount. A bare
// price, a scheduled installment, or a conditional second-person claim is insufficient.
const amountPayment =
  /(?:^|[.!?]\s+|\n)[ \t]*(?:you (?:just |successfully )?made (?:a |an )?|we(?:['’]ve| have)? received your )[$£€]\s*\d[\d,]*(?:\.\d{2})?\s+payment\b(?=\s*(?:$|[.!\n]|(?:with|to|towards?|on|for)\b))([^.!?\n]{0,160})/gim;
function hasAmountPayment(text: string) {
  if (/\b(?:example|sample|hypothetical) receipt\b/i.test(text)) return false;
  return Array.from(text.matchAll(amountPayment)).some(
    (match) => !conditional.test(match[1]),
  );
}
/** Identify payment, unpaid balance, and refund evidence in the sanitized subject and body. */
export function ruleLabels(text: string) {
  const labels = new Set<string>();
  if (due.test(text) || hasServiceInvoiceSubject(text)) labels.add("bill");
  if (hasOriginalInvoice(text)) {
    labels.add("bill");
    labels.add("invoice");
  }
  if (
    hasAmountPayment(text) ||
    ((paidLine.test(text) ||
      /(?:^|[.!?]\s+|\n)(?:we (?:have )?received your payment|payment (?:was successful|received))(?=[.!\n]|$| (?:of|for)\b)/im.test(
        text,
      ) ||
      /(?:^|[.!?]\s+|\n)we charged your (?:card|account) [$£€]\s*\d/im.test(
        text,
      )) &&
      !/\b(?:example|hypothetical|sample receipt|if you|failed payment|payment failed)\b/i.test(
        text,
      ))
  )
    labels.add("payment");
  if (
    /(?:^|[.!?]\s+|\n)we (?:issued|processed) (?:a |your )?refund (?:of |for )?[$£€]\s*\d/im.test(
      text,
    )
  )
    labels.add("refund");
  return labels;
}
// For evidence-sensitive labels the quote must describe a specific event.
const evidence: Record<string, RegExp> = {
  shipping:
    /\b(?:has shipped|has been shipped|out for delivery|tracking (?:number|id)|estimated delivery|shipment (?:is|was|has)|package (?:is|was|has))\b/i,
  order:
    /\b(?:order (?:is |was |has been )?(?:confirmed|placed|received|shipped|delivered)|(?:your )?order confirmation|thanks? (?:you )?for (?:your )?(?:order|purchase)|thank you for (?:your )?(?:order|purchase)|your order (?:number|id)\s*[:#]|order\s*#\s*[a-z0-9-]*\d)\b/i,
  refund:
    /\b(?:refund (?:has been |was |is )?(?:issued|processed|completed)|(?:issued|processed|received) (?:a |your )?refund|(?:we|has been|was) (?:credited|refunded)|refunded (?:you|to))\b/i,
  bill: /\b(?:amount due|balance due|payment due|invoice (?:number|total|#)|please (?:pay|remit)|payment is due|bill is due)\b/i,
};
/**
 * Validate model-proposed labels against the exact excerpt sent for inference.
 * Financial, order, and shipping findings also require evidence of a specific event.
 *
 * @returns Sorted, distinct labels supported by a quoted passage. Unsupported findings are skipped.
 * @throws If the response is malformed or proposes a label outside the configured vocabulary.
 */
export function validateFindings(
  input: unknown,
  text: string,
  vocabulary: Record<string, string>,
) {
  const parsed = Schema.decodeUnknownSync(findingSchema)(input, {
    onExcessProperty: "error",
  });
  const labels = new Set<string>();
  for (const { label, quote } of parsed.findings) {
    if (!Object.hasOwn(vocabulary, label)) throw Error("invalid category");
    if (!text.includes(quote)) continue;
    if (label === "invoice") {
      const subjectQuote =
        text.startsWith(quote) &&
        (invoiceSubject.test(quote) || invoiceHeading.test(quote));
      if (
        hasOriginalInvoice(text) &&
        (subjectQuote || invoiceDelivery.test(quote) || due.test(quote))
      ) {
        labels.add("bill");
        labels.add("invoice");
      }
      continue;
    }
    const check = label === "payment" ? paid : evidence[label];
    if (check) {
      const pos = text.indexOf(quote);
      // A quote may start after a qualifier such as “if”. Check the preceding clause too.
      const prefix =
        text
          .slice(Math.max(0, pos - 100), pos)
          .split(/[.!?\n]/)
          .at(-1) ?? "";
      if (
        !(
          check.test(quote) ||
          (label === "bill" && pos === 0 && invoiceSubject.test(quote) && hasServiceInvoiceSubject(text)) ||
          (label === "payment" && hasAmountPayment(quote))
        ) ||
        conditional.test(prefix + quote)
      )
        continue;
    }
    labels.add(label);
  }
  return [...labels].sort();
}
