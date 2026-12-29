import { Effect } from "effect";
import { readFileSync } from "node:fs";
import { assessActionItem, attentionPolicy, attentionReviewer, classifyAttention, attentionModel, recallPrompt } from "../src/attention.ts";
import { labelMetrics } from "./label-metrics.ts";

// Each pair shares a subject. Only the first body gives the recipient a next step.
const pairs = [
  ["Council releases its transit plan",
    "I need your take on the attached plan for tomorrow’s hearing. Is the proposed route workable?",
    "Is this the route residents deserve? Read the full story in our daily briefing."],
  ["Winter lab pricing",
    "Your blood draw is booked for Tuesday. The lab needs your signed consent form before it can proceed.",
    "Our winter prices end Tuesday. Pick your favorite package while supplies last."],
  ["Invoice for November",
    "Your bank returned the transfer. The balance is outstanding and payment is due on Monday.",
    "The balance has been paid in full by automatic transfer. Keep this copy for your records."],
  ["Board packet",
    "You are the final signer. The attached packet is waiting for your signature.",
    "Morgan is the final signer. I’m sending you a copy so you know where things stand."],
  ["Thursday workshop",
    "There are two rooms available. Which one should I reserve for your session?",
    "I reserved the room we discussed. Everything is in place for your session."],
  ["Access to the shared folder",
    "I still can’t open the folder. You’re its owner. Would you grant me access?",
    "Access is working again. Please disregard my earlier request.\n> Would you grant me access?"],
  ["Print proof",
    "Could you approve the print proof by Friday? The printer is waiting.",
    "Sam approved the print proof this morning. The printer already has it."],
  ["Community survey",
    "You agreed to deliver the survey results to the board. They’re due tomorrow.",
    "What do you think of the new park? Take our reader survey by tomorrow. Unsubscribe."],
];

// Development cases used to refine ownership instructions. The three alternatives
// share a subject and vary the assignment, including genuinely ambiguous ownership.
const development = [
  ["Monthly statement", "The transfer failed. Please make a replacement payment by the 15th.", "Your next payment is due on the 15th. View statement | Make a payment | Set up autopay.", "A payment reversal needs investigation. The lender and the accounting team are still deciding who should handle it."],
  ["Delivery address", "The courier cannot release your parcel until you confirm your apartment number.", "Your parcel was delivered to reception at noon.", "Someone needs to check the address. I have not heard who is handling it."],
  ["New volunteer roster", "You're on the rota for Sunday. Please collect the keys from Pat before closing.", "Our volunteers collected the keys yesterday. Here's a photo of the event.", "We need someone to collect keys. Is anyone already on this?"],
  ["Quarterly figures", "Finance is blocked on the revenue numbers you promised. They need your spreadsheet tomorrow.", "Finance received the figures from Casey. Copying you for visibility.", "The spreadsheet still needs a second pair of eyes. Ownership TBD."],
  ["Benefits enrollment", "Your current selection expires tonight. To keep coverage you must submit your election.", "Your selection will renew automatically. Your current coverage continues.", "The notice says some plans need elections. I cannot tell whether yours is one of them."],
  ["Lab visit", "We booked your follow-up appointment. Will you confirm that Tuesday still works for you?", "Save on our most popular lab panel. Choose your bundle before Friday.", "A follow-up might be needed. The clinic is checking which patient this applies to."],
  ["Public hearing", "As the designated witness, you need to return the attached disclosure before testifying.", "Can you believe what happened at the hearing? Read the full story.", "A witness still has to file a disclosure. We have two possible witnesses and no final assignment."],
  ["Release candidate", "The release is waiting on your go or no-go. Which is it?", "Release approved by Lee. You're copied for the record.", "Someone on QA or product has the final say. We're waiting to learn who."],
  ["Portal permissions", "I cannot export the archive. As admin, would you enable exports for me?", "Exports work again, thanks.\n> Could you enable exports?", "One of the admins needs to enable exports. We haven't chosen one."],
  ["Contract renewal", "I negotiated two renewal options. Which one do you authorize us to sign?", "You signed the renewal last week. Enclosed is your copy.", "Still undecided who is authorized to sign. Sharing the two renewal options."],
  ["Speaker schedule", "You’re presenting the keynote. What title should I print next to your name?", "The schedule is finalized. Registration is optional for all readers.", "If you end up presenting we'll need a title. The speaker assignment is still open."],
  ["Design brief", "¿Puedes enviarme el diseño final antes del lunes? Lo necesito para imprimir.", "Ya recibimos el diseño final. Gracias por enviarlo.", "Alguien tiene que enviar el diseño. Todavía no sabemos quién."],
  ["Ticket update", "Your ticket is blocked. Please attach the crash report so I can investigate.", "Ticket closed. The incident report quotes a user saying “Please reply immediately.”", "The ticket says 'waiting on input' without saying whose input."],
];
// Reserved comparison set. Do not use these cases to tune the prompt.
const heldOut = [
  ["Reimbursement", "Your mileage claim is on hold. Which cost centre should payroll charge?", "Your mileage reimbursement is included in this payslip.", "Payroll says a mileage claim is missing a cost centre; the list of claimants wasn't attached."],
  ["Family pickup", "I have to stay late. Can you pick Maya up at five?", "Tom is picking Maya up today. Just keeping you posted.", "One of us has to collect Maya. I'm waiting for the rota before we decide."],
  ["Museum bulletin", "You're cataloguing the two borrowed paintings. The registrar needs both accession numbers from you.", "Last call for tickets! Will you join us for opening night?", "Either the registrar or the loan officer handles these numbers. The assignment hasn't been settled."],
  ["Account notice", "Your login is locked until you finish identity verification. Please complete it in the portal.", "Your identity verification succeeded. Access has been restored.", "Some accounts require another check. We have not identified the affected accounts yet."],
  ["Catering count", "The caterer needs your department's final headcount. How many places should I book?", "We booked 14 places from the headcount you sent. Thanks!", "One department hasn't provided numbers; I cannot see which one."],
  ["Spreadsheet handoff", "You'll take over reconciliations this week. Please finish column D before close.", "Imani has column D covered; you've been copied for reference.", "Ownership of column D is disputed. The finance lead hasn't decided."],
  ["Weekend shipment", "The parcel is at the depot. Bring your ID to collect it by Saturday or it goes back.", "Your parcel was collected yesterday. No further collection is necessary.", "A parcel is waiting but the recipient label is illegible. It might not be yours."],
  ["Shortlist", "We have one vacancy. As hiring manager, which finalist do you want us to call?", "I called the candidate you chose. Their acceptance is enclosed.", "If you become hiring manager we'll ask for your choice. The appointment is still pending."],
];
const confirmation = [
  ["Storm inspection", "As building supervisor you must submit the safety photos. Can you send them tonight?", "Inspection passed. The council has the photos.", "The supervisor has to submit photos. No one has been appointed supervisor yet."],
  ["Book club", "You offered to host. Which address should go on the invitation?", "We moved book club online and sent the link. Nothing to organize.", "We still need a host. Several members volunteered but we have not selected anyone."],
  ["Debit card", "Your card is blocked. Verify your last transaction in the app to restore it.", "The card was unblocked this morning and is ready to use.", "The bank says one joint card needs verification. They haven't said which holder needs to act."],
  ["Lab notes", "J’ai besoin de ta signature sur le formulaire avant vendredi.", "Nous avons déjà reçu le formulaire signé. Merci !", "Quelqu’un doit signer, mais on ne sait pas encore qui."],
];
type Bucket = "attention" | "information" | "uncertain";
type Judgment = { expected: Bucket; predicted: Bucket; cited: boolean };
const buckets: Bucket[] = ["attention", "information", "uncertain"];
const datasets = { original: pairs, development, heldOut, confirmation };
function summarize(model: string, split: string, rows: Judgment[]) {
  const errors = rows.flatMap((row, i) => row.expected === row.predicted ? [] : [{ case: i + 1, ...row }]);
  return {
    corpus: split === "inbox-triage" ? split : "attention-regression-v1",
    model, split, messages: rows.length, correct: rows.length - errors.length,
    missingModelVerdicts: rows.filter(row => !row.cited).length,
    uncertain: rows.filter(row => row.predicted === "uncertain").length,
    ...labelMetrics(buckets, rows.map(r => ({ expected: [r.expected], predicted: [r.predicted] }))),
    falseAttention: errors.filter(row => row.predicted === "attention").length,
    missedAttention: errors.filter(row => row.expected === "attention").length,
    routing: Object.fromEntries(buckets.map(expected => [
      expected, Object.fromEntries(buckets.map(predicted => [
        predicted, rows.filter(row => row.expected === expected && row.predicted === predicted).length,
      ])),
    ])),
    errors,
  };
}

const candidates = process.argv.slice(2);
const production = candidates[0] === "--production";
if (production) {
  if (candidates.length !== 1) throw Error("Use --production alone with the configured local readers.");
  candidates[0] = [attentionModel, attentionReviewer].filter(Boolean).join(" + ");
}
function readReasoningEffort(value = "none"): "none" | "low" {
  if (value === "none" || value === "low") return value;
  throw Error("ATTENTION_EVAL_REASONING accepts none or low");
}
const reasoningEffort = production ? "none" : readReasoningEffort(process.env.ATTENTION_EVAL_REASONING);
const recall = candidates[0] === "--recall";
if (recall) candidates.shift();
const agreement = candidates[0] === "--agreement";
if (agreement) candidates.shift();
const externalOnly = candidates[0] === "--inbox-triage";
let externalMessages: { subject: string; body: string; expected: Bucket }[] = [];
if (externalOnly) {
  candidates.shift();
  const path = candidates.shift();
  if (!path) throw Error("Supply the path to inbox-triage's public synthetic test.jsonl");
  const expectedByLabel = new Map<string, Bucket>([
    ["deadline", "attention"], ["needs_reply", "attention"],
    ["might_interest", "information"], ["skippable", "information"],
  ]);
  externalMessages = readFileSync(path, "utf8").trim().split(/\r?\n/).map((line, i) => {
    try {
      const { subject, body, label } = JSON.parse(line);
      const expected = expectedByLabel.get(label);
      if (expected && typeof subject === "string" && typeof body === "string")
        return { subject, body, expected };
    } catch {
      // JSON syntax errors can include private source text.
    }
    throw Error(`Invalid inbox-triage test case ${i + 1}`);
  });
}
if (agreement && new Set(candidates).size < 2) throw Error("--agreement needs at least two distinct model names");
if (!candidates.length) candidates.push(process.env.ATTENTION_EVAL_MODEL || attentionModel);
const reference = new Map<string, Judgment[]>();
function report(model: string, split: string, rows: Judgment[]) {
  const policy = production ? attentionPolicy : recall ? "recall" : "default";
  console.log(JSON.stringify({ policy, reasoningEffort, ...summarize(model, split, rows) }));
  if (!agreement) return;
  if (model === candidates[0]) {
    reference.set(split, rows);
    return;
  }
  const first = reference.get(split)!;
  const paired = rows.map((row, i): Judgment => ({
    ...row, predicted: row.predicted === first[i].predicted ? row.predicted : "uncertain",
    cited: row.cited && first[i].cited,
  }));
  console.log(JSON.stringify({ policy, reasoningEffort, agreement: [candidates[0], model],
    ...summarize(candidates[0] + " + " + model, split, paired) }));
}
async function judge(model: string, subject: string, body: string, expected: Bucket): Promise<Judgment> {
  const review = await Effect.runPromise(
    production ? assessActionItem({ subject, body }) :
      classifyAttention({ subject, body }, model, process.env.ATTENTION_EVAL_URL, recall ? recallPrompt : undefined, reasoningEffort),
  );
  const predicted = review.kind === "optional_reply" ? "information" : review.kind === "information" || review.kind === "uncertain" ? review.kind : "attention";
  return { expected, predicted, cited: Boolean(review.model && review.passage && !review.missingVerdict) };
}
for (const model of candidates) {
  if (externalOnly) {
    const rows = [];
    for (const { subject, body, expected } of externalMessages)
      rows.push(await judge(model, subject, body, expected));
    report(model, "inbox-triage", rows);
    continue;
  }
  for (const [split, cases] of Object.entries(datasets)) {
    const rows: Judgment[] = [];
    for (const [subject, ...bodies] of cases) {
      for (const [index, body] of bodies.entries()) {
        rows.push(await judge(model, subject, body, buckets[index]));
      }
    }
    report(model, split, rows);
  }
}
