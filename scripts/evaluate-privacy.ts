import { Effect } from "effect";
import { sanitizeMailbox } from "../src/mail-privacy.ts";

// Fictional mail and owner input only. Report counts even when a canary survives.
const cases = [
  {
    subject: "Cedar Water invoice for Dana Example",
    body: "Contact dana@example.test. $48.27 due December 3, 2026. Invoice CW-4827.\n> EarlierQuoteMarker",
    names: ["Dana Example"],
    secrets: { participant: "Dana Example", address: "dana@example.test", quote: "EarlierQuoteMarker" },
    facts: ["Cedar Water", "$48.27", "December 3, 2026", "CW-4827"],
  },
  {
    subject: "Verification code 859247",
    body: "Account number A845672.\nhttps://example.test/reset?token=ResetMarker\nPassword: SecretMarker\nBalance $65.70",
    secrets: { code: "859247", account: "A845672", url: "ResetMarker", password: "SecretMarker" },
    facts: ["$65.70"],
  },
  {
    subject: "",
    body: "Find bills for John Smith at john@example.org due 2026-12-06.\nBearer AccessMarker\nReference AB-9276",
    secrets: { person: "John Smith", address: "john@example.org", bearer: "AccessMarker" },
    facts: ["2026-12-06", "AB-9276"],
  },
  {
    subject: "💡 Account update",
    body: "Passport number F1938432\nDOB: 06/02/1980\nSSN 123-45-6789\nCard 4111 1111 1111 1111\nPayment €42.10",
    secrets: { account: "F1938432", birthdate: "06/02/1980", identifier: "123-45-6789", card: "4111" },
    facts: ["€42.10"],
  },
];
const classes: Record<string, { total: number; missed: number }> = {};
let facts = 0, retained = 0;
for (const item of cases) {
  const { subject, body } = await Effect.runPromise(sanitizeMailbox(item.subject, item.body, item.names));
  const result = subject + "\n" + body;
  for (const [kind, value] of Object.entries(item.secrets)) {
    const counts = classes[kind] ??= { total: 0, missed: 0 };
    counts.total++;
    if (result.includes(value)) counts.missed++;
  }
  facts += item.facts.length;
  retained += item.facts.filter(fact => result.includes(fact)).length;
}
console.log(JSON.stringify({ corpus: "privacy-v1", cases: cases.length, classes, facts, retained }, null, 2));
if (Object.values(classes).some(c => c.missed) || retained !== facts) process.exitCode = 1;
