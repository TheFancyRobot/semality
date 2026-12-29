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
export const taxonomyRevision = "taxonomy-2.prompt-2.rules-16";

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
  /\b(?:amount paid|total paid|paid(?: in full| today)?\s*[:$£€\d]|(?:you|we) paid|(?:was|we|you were|we have) charged|payment (?:received|(?:was )?successful|processed)|received your payment|charged (?:to|your)|purchased for)\b/i;
const conditional =
  /\b(?:if|unless|could|would|will|may|might|never|no(?=\s+(?:order|charge|payment|refund|credit|purchase|shipment|balance|amount)\b)|not|wasn.t|weren.t|failed|declined|pending|example|hypothetical|pre.authori[sz])\b/i;
const clauseBreak = /[!?;\r\n\u2028\u2029]|\.(?!\d)|\b(?:and|but)\b/i;
// Read around the matched event, even if the model omitted a qualifier from its quote.
export function confirmedEvent(text: string, start: number, end: number) {
  while (start < end && /[.!?\s]/.test(text[start])) start++;
  const before = text.slice(Math.max(0, start - 160), start);
  // A condition can govern both sides of “and”, even in a shortened model quote.
  const lead = before.split(/[,;!?\r\n\u2028\u2029]|\.(?!\d)/).at(-1) ?? "";
  if (/\b(?:if|unless|provided that)\b.*\band\b/i.test(lead)) return false;
  const prefix = before.split(clauseBreak).at(-1) ?? "";
  const after = text.slice(end, end + 160);
  if (/\b(?:received your payment|payment (?:received|(?:was )?successful|processed))$/i.test(text.slice(start, end)) &&
      /^\s*(?:(?:of|for)\s+|:\s*)?[$£€]\s*0+(?:\.0+)?(?!\d|[.,]\d)/i.test(after)) return false;
  const suffix = after.split(clauseBreak, 1)[0];
  return !conditional.test(prefix + text.slice(start, end)) &&
    !/\b(?:if|unless|provided that|subject to|contingent on|only when|pending)\b/i.test(suffix);
}
function confirmed(text: string, pattern: RegExp, quote = text, offset = 0) {
  for (const match of quote.matchAll(new RegExp(pattern, "gim"))) {
    const start = offset + match.index;
    if (confirmedEvent(text, start, start + match[0].length)) return true;
  }
  return false;
}
const amount = String.raw`[$£€][ \t]*(?=[\d,]*(?:\.\d?)?[1-9])\d[\d,]*(?:\.\d{1,2})?\b`;
const positiveAmount = new RegExp(amount);
const due = new RegExp(
  String.raw`(?:^[ \t]*|[.!?][ \t]+)(?:your |the )?(?:(?:(?:amount|balance|total|payment) due[ \t]*:?[ \t]*|please (?:pay|remit) )${amount}|${amount} balance is (?:still )?due\b|(?:reminder: )?(?:invoice #?[\w-]+|balance) (?:is|remains) (?:unpaid|overdue|past due)\b)`,
  "im",
);
// A dated service invoice can be identified by its subject when the amount
// and payment instructions are only available in a separate document.
const invoiceSubject =
  /^[ \t]*invoice[ \t]+for[ \t]+(?:your[ \t]+)?(?:\d{1,2}\/\d{1,2}\/(?:\d{4}|\d{2})|\d{4}-\d{2}-\d{2}|\[date\])[ \t]+(?:session|appointment|visit|consultation)\b/i;
const invoiceHeading =
  /^[ \t]*(?:(?:your|new)[ \t]+)?invoice(?:[ \t]*(?:[:#]|[–—-])[ \t]*\S.*|[ \t]+(?:for|from)[ \t]+\S.*)?[ \t]*$/i;
const invoiceDelivery =
  /(?:^|[.!?\n][ \t]*)(?:please find (?:your|the) invoice attached|attached is (?:(?:your|the) invoice|invoice #?\d+)|invoice attached|here is your invoice|your invoice (?:is attached|is ready|is now available))\b/im;
const invoiceFollowUp =
  /\b(?:reminders?|overdue|past[- ]due|missed payment|payment confirmation|payment received|second notice|final notice|resending|previously sent|copy of (?:your|the) invoice|pro forma|draft|template|sample|estimate|quote|receipt)\b/i;
// Require a copy notice, so a footer offering a duplicate doesn't exclude the original.
const invoiceCopy =
  /(?:^|[.!?\n])[ \t]*(?:(?:this is|here is|attached is|please find(?: attached)?) )?(?:a |another |the )?(?:copy of (?:the |your )?invoice|duplicate invoice|invoice copy|resending (?:the |your )?invoice)\b(?![ \t]+(?:(?:(?:is |will be |can be )?(?:available|provided|sent) )?(?:on|upon|by) request|can be requested)\b)/i;
const overdueInvoiceRequest =
  /(?:^|[.!?\n])[ \t]*(?:you missed a payment|reminder:[ \t]*invoice #?[\w-]+ (?:is|remains) unpaid|(?:reminder:[ \t]*)?(?:(?:(?:your|the) )?invoice(?: #?[\w-]+)?|your (?:payment|balance|account)) (?:is|was|remains) (?:now )?(?:past[- ]due|overdue))\b/im;
const settledInvoice = /\b(?:paid in full|no payment (?:is )?due)\b/i;
const hasServiceInvoiceSubject = (text: string) =>
  invoiceSubject.test(text) && !settledInvoice.test(text);
function hasOriginalInvoice(text: string) {
  const [subject] = text.split("\n", 1);
  return (
    !invoiceFollowUp.test(subject) &&
    !invoiceCopy.test(text) &&
    !overdueInvoiceRequest.test(text) &&
    !settledInvoice.test(text) &&
    (invoiceSubject.test(subject) ||
      invoiceDelivery.test(text) ||
      (invoiceHeading.test(subject) && due.test(text)))
  );
}
const paidLine = new RegExp(
  String.raw`^(?:amount paid|total paid)\s*:\s*${amount}`,
  "im",
);
// Match an affirmative settlement statement with an actual amount. A bare
// price, a scheduled installment, or a conditional second-person claim is insufficient.
const amountPayment = new RegExp(
  String.raw`(?:^[ \t]*|[.!?][ \t]+)(?:you (?:just |successfully )?made (?:a |an )?|we(?:['’]ve| have)? received your )${amount}\s+payment\b(?=\s*(?:$|[.!\n]|(?:with|to|towards?|on|for)\b))`,
  "gim",
);
const paymentReceived = /(?:^[ \t]*|[.!?]\s+)(?:we (?:have )?received your payment|payment (?:was successful|received))(?=[.!\n]|$| (?:of|for)\b)/im;
const paymentConfirmed = new RegExp(
  String.raw`(?:^[ \t]*|[.!?][ \t]+)(?:(?:your (?:card|account) was charged|we charged your (?:card|account)) ${amount}|your payment of ${amount} (?:has been|was) (?:received|processed)\b|thank you for paying [^.?!\n]{0,90}${amount})`,
  "im",
);
const refundConfirmed = new RegExp(
  String.raw`(?:^[ \t]*|[.!?][ \t]+|(?<=\band)[ \t]+)(?:we (?:(?:issued|processed) (?:a |your )?refund (?:of |for )?|refunded (?:you )?)${amount}|we sent ${amount} back to your (?:original payment method|card|account)\b|(?:a |your )?${amount} credit (?:was|has been) issued\b)`,
  "im",
);
/** Identify payment, unpaid balance, and refund evidence in the sanitized subject and body. */
export function ruleLabels(text: string) {
  const labels = new Set<string>();
  if (due.test(text) || hasServiceInvoiceSubject(text)) labels.add("bill");
  if (hasOriginalInvoice(text)) {
    labels.add("bill");
    labels.add("invoice");
  }
  if (
    !/\b(?:example|hypothetical|sample receipt|failed payment|payment failed)\b/i.test(text) &&
    [amountPayment, paymentConfirmed, paidLine, paymentReceived].some(pattern => confirmed(text, pattern))
  )
    labels.add("payment");
  if (confirmed(text, refundConfirmed) && !/\b(?:example|hypothetical|sample)\b/i.test(text))
    labels.add("refund");
  return labels;
}
// For evidence-sensitive labels the quote must describe a specific event.
export const passwordChange = /\byour (?:(?:account|login) )?(?:password (?:was|has been)|\[SECRET\](?: been)?) (?:changed|reset|updated)\b/i;
const portalNotice = /\byour (?:(?:lab|test) results are|prescription is) (?:now )?(?:ready|available)\b/i;
const exchange = /\?|\b(?:i|me|my|let['’]s|(?:can|could|would|will) you|let us know)\b/i;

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
    if (label === "correspondence" && (passwordChange.test(quote) || portalNotice.test(quote)) && !exchange.test(quote))
      continue;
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
      const supports = (pattern: RegExp) => confirmed(text, pattern, quote, pos);
      if (
        !(
          supports(check) ||
          (label === "bill" && pos === 0 && supports(invoiceSubject) && hasServiceInvoiceSubject(text)) ||
          (label === "bill" && supports(due)) ||
          (label === "refund" && supports(refundConfirmed)) ||
          (label === "payment" && (supports(amountPayment) || supports(paymentConfirmed)))
        ) ||
        (/[£$€]\s*0\b/.test(quote) && !positiveAmount.test(quote) &&
          (label === "payment" || label === "bill" || label === "refund"))
      )
        continue;
    }
    labels.add(label);
  }
  return [...labels].sort();
}
