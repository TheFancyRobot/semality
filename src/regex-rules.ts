import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { Config, Effect, Schema } from "effect";
import { RE2JS } from "re2js";
import { failure } from "./services.ts";
import { classificationMode, Label, ruleLabels } from "./taxonomy.ts";
import type { Payload } from "./privacy.ts";
import { offerLanguage } from "./review/triage.js";

const ruleSchema = Schema.Struct({
  label: Label,
  fields: Schema.Array(
    Schema.Literals(["sender", "recipient", "subject", "body"]),
  ).check(Schema.isBetweenLength(1, 4)),
  pattern: Schema.String.check(Schema.isBetweenLength(1, 2048)),
});
// Prefer transactional phrases and recognizable subject formats over isolated topic words.
const defaults: (typeof ruleSchema.Type)[] = [
  {
    label: "order",
    fields: ["subject", "body"],
    pattern: String.raw`(?im)(?:^|[.!?]\s+)(?:your order (?:is |has been )?confirmed|order #[\w\[\]-]+ (?:is )?confirmed|order confirmation|thank you for your (?:order|purchase))\b`,
  },
  {
    label: "shipping",
    fields: ["subject", "body"],
    pattern: String.raw`(?im)^(?:your (?:order|package|shipment) (?:has shipped|is (?:out for delivery|on its way)|was delivered)\b|tracking (?:number|id)\s*[:#])`,
  },
  {
    label: "newsletter",
    fields: ["subject"],
    pattern: String.raw`(?i)\b(?:newsletter|(?:daily|weekly|monthly) (?:digest|roundup))\b`,
  },
  {
    label: "appointment",
    fields: ["subject", "body"],
    pattern: String.raw`(?im)^(?:(?:your )?appointment (?:confirmation|reminder|is confirmed|has been rescheduled)\b|invitation:|updated invitation:)`,
  },
  {
    label: "travel",
    fields: ["subject", "body"],
    pattern: String.raw`(?im)^(?:your (?:flight itinerary|boarding pass|hotel reservation)|flight confirmation|hotel booking confirmation|check in for your flight)\b`,
  },
  {
    label: "subscription",
    fields: ["subject", "body"],
    pattern: String.raw`(?im)^(?:(?:your )?(?:subscription|membership) (?:will renew|has (?:renewed|expired|been cancel(?:l)?ed)|renewal|expires)|renewal reminder)\b`,
  },
  {
    label: "security",
    fields: ["subject", "body"],
    pattern: String.raw`(?im)^(?:(?:new|unusual) sign[- ]in|password reset (?:request|code)|(?:your |one.time )?verification code|security alert|two.factor authentication code)\b`,
  },
  {
    label: "development",
    fields: ["subject"],
    pattern: String.raw`(?i)(?:^\[[\w.-]+/[\w.-]+\].*\(#\d+\)|\b(?:pull request|merge request|build failed|ci pipeline failed)\b)`,
  },
  {
    label: "healthcare",
    fields: ["subject", "body"],
    pattern: String.raw`(?im)^(?:your (?:prescription (?:is ready|refill)|lab results|test results are available)|prescription refill (?:ready|reminder)|new message from your care team)\b`,
  },
  {
    label: "correspondence",
    fields: ["subject"],
    pattern: String.raw`(?i)^\s*re:\s*\S`,
  },
  {
    label: "promotion",
    fields: ["subject", "body"],
    pattern: "(?i)" + offerLanguage.source,
  },
];
const hash = (value: unknown) =>
  createHash("sha256").update(JSON.stringify(value)).digest("hex");

/**
 * Compile operator-supplied rules alongside the starter rules.
 * A rule contributes its label when any selected field matches.
 *
 * @param input - Parsed JSON array of rule definitions. An empty array uses the defaults.
 * @returns Matchers for provider addresses during import and stored message projections during classification.
 * @throws If a rule fails schema validation or its pattern fails RE2 compilation.
 */
export function compileRules(input: unknown) {
  const specs = Schema.decodeUnknownSync(Schema.Array(ruleSchema))(input, {
    onExcessProperty: "error",
  });
  const rules = [...defaults, ...specs].map(({ label, fields, pattern }) => ({
    label,
    fields,
    id: hash([label, [...new Set(fields)].sort(), pattern]),
    expression: RE2JS.compile(pattern),
  }));
  const addressRules = rules.filter(({ fields }) =>
    fields.some((field) => field === "sender" || field === "recipient"),
  );
  // Text-only rule edits can use the stored subject and body without rereading provider headers.
  const addressVersion = hash(addressRules.map((r) => r.id).sort());
  return {
    labels: rules.map((r) => r.label),
    version: hash(rules.map((r) => r.id).sort()),
    /**
     * Test each From, To, Cc, or Bcc address separately while provider headers are
     * available. The encrypted projection keeps the rule version and matching rule IDs.
     */
    matchAddresses(sender: readonly string[], recipient: readonly string[]) {
      if (!addressRules.length) return {};
      const matches = addressRules.filter(
        ({ fields, expression }) =>
          (fields.includes("sender") &&
            sender.some((s) => expression.test(s))) ||
          (fields.includes("recipient") &&
            recipient.some((s) => expression.test(s))),
      );
      return {
        addressVersion,
        addressMatches: matches.map((r) => r.id).sort(),
      };
    },
    /**
     * Combine stored address matches with matches on the current subject and body.
     * An unchanged rule ID can still supply a positive match after other rules change.
     */
    classify(mail: Payload) {
      const labels = ruleLabels(mail.subject + "\n" + mail.body);
      if (mail.providerPromotion) labels.add("promotion");
      for (const rule of rules) {
        if (
          mail.addressMatches?.includes(rule.id) ||
          rule.fields.some(
            (f) =>
              (f === "subject" || f === "body") &&
              rule.expression.test(mail[f]),
          )
        )
          labels.add(rule.label);
      }
      return {
        labels: [...labels].sort(),
        addressRulesComplete:
          !addressRules.length || mail.addressVersion === addressVersion,
      };
    },
  };
}

export const loadRegexRules = Effect.gen(function* () {
  if ((yield* classificationMode) === "llm") return compileRules([]);
  const path = yield* Config.String("CLASSIFIER_REGEX_FILE").pipe(
    Config.withDefault(""),
  );
  return yield* Effect.tryPromise({
    try: async () =>
      compileRules(path ? JSON.parse(await readFile(path, "utf8")) : []),
    catch: () => failure(500, "invalid_classifier_regex_file"),
  });
});

// Reuse the built-in taxonomy when a review has no stored classifier result.
const reviewRules = compileRules([]);
export const reviewCategories = (mail: Payload) => reviewRules.classify(mail).labels;
