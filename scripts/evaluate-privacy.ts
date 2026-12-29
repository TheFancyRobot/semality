import { Effect } from "effect";
import { sanitizeMailbox } from "../src/mail-privacy.ts";

// Fictional mail and owner input only. Report counts even when a canary survives.
const cases: { subject: string; body: string; names?: string[]; secrets: Record<string, string>; facts: string[] }[] = [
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
  {
    subject: "Credential rotation",
    body: "app_" + "a".repeat(64) + "\nreview_" + "b".repeat(64)
      + "\nsmr1_" + "C".repeat(43) + "\nwhsec_" + "d".repeat(43) + "\nDue 2026-12-24",
    secrets: { app: "a".repeat(16), review: "b".repeat(16), reset: "C".repeat(16), webhook: "d".repeat(16) },
    facts: ["2026-12-24"],
  },
  {
    subject: "Self-hosted settings",
    body: "OWNER_TOKEN=" + "e".repeat(64) + "\nMAILBOX_REFRESH_KEY=" + "f".repeat(64)
      + "\nDATABASE_URL=postgresql://gateway_writer:DatabaseMarker@127.0.0.1/semality\nBalance $28.58",
    secrets: { owner: "e".repeat(16), refresh: "f".repeat(16), database: "DatabaseMarker" },
    facts: ["$28.58"],
  },
  {
    subject: "Private note",
    body: "Recovery phrase: FictionalMarker example notes\n-----BEGIN PRIVATE KEY-----\nKeyMarker\n-----END PRIVATE KEY-----\nInvoice GR-2734",
    secrets: { phrase: "FictionalMarker", key: "KeyMarker" },
    facts: ["GR-2734"],
  },
  {
    subject: "Réservation for Jose\u0301 Rivera",
    body: "📬 José Rivera <owner+work@example.test>\nTotal $91.20\nOn Monday, sender wrote:\nQuotedMarker",
    names: ["José Rivera"],
    secrets: { participant: "José Rivera", address: "owner+work@", quote: "QuotedMarker" },
    facts: ["$91.20"],
  },
  {
    subject: "Sign in",
    body: "Authentication code is 147 852\nAuthorization: Basic RmljdGl0aW91cw==\nBalance $19.47\n-- \nSignatureMarker",
    secrets: { code: "147 852", basic: "RmljdGl0aW91cw", signature: "SignatureMarker" },
    facts: ["$19.47"],
  },
  {
    subject: "Reference GH-4129",
    body: "ghp_FictionalTokenMarker\nClient secret: SecretWordsMarker\nDue December 17, 2026.\n-----Original Message-----\nOldBodyMarker",
    secrets: { token: "FictionalTokenMarker", client: "SecretWordsMarker", quote: "OldBodyMarker" },
    facts: ["GH-4129", "December 17, 2026"],
  },
  {
    subject: "Second proof",
    body: "The proof is ready.\nOn Tuesday, PreviousMarker wrote:\n> QuotedEstimateMarker\nPlease confirm $73.28 by Friday.\n> ContactMarker\nEmail: author@sample.test\n-- \nInlineSignatureMarker",
    secrets: { sender: "PreviousMarker", quote: "QuotedEstimateMarker", history: "ContactMarker",
      address: "author@sample.test", signature: "InlineSignatureMarker" },
    facts: ["proof is ready", "$73.28", "Friday"],
  },
  {
    subject: "Dashboard configuration",
    body: "GMAIL_WEB_CLIENT_SECRET=MailboxSecretMarker\nHOTMAIL_WEB_CLIENT_SECRET='OutlookSecretMarker'\n"
      + "MICROSOFT365_WEB_CLIENT_SECRET='WorkSecretMarker~+&='\n"
      + "INFERENCE_PROXY_TOKEN=ProxyMarker\nEMBEDDING_API_KEY=ModelKeyMarker\n"
      + JSON.stringify({ client_secret: 'quoted" ValueMarker', access_token: "AccessKeyMarker", amount: "$52.76" })
      + "\nDue 2026-12-23",
    secrets: { gmail: "MailboxSecretMarker", outlook: "OutlookSecretMarker", microsoft365: "WorkSecretMarker", proxy: "ProxyMarker",
      inference: "ModelKeyMarker", client: "ValueMarker", access: "AccessKeyMarker" },
    facts: ["$52.76", "2026-12-23"],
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
console.log(JSON.stringify({ corpus: "privacy-v4", cases: cases.length, classes, facts, retained }, null, 2));
if (Object.values(classes).some(c => c.missed) || retained !== facts) process.exitCode = 1;
