import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { Schema } from "effect";
import { definitions } from "../src/taxonomy.ts";
import { labelMetrics } from "./label-metrics.ts";

const categories = Object.keys(definitions);
const labels = [...categories, "attention"];
const providers = ["gmail", "hotmail"] as const;
const count = Schema.Int.check(Schema.isGreaterThan(0));
const rate = Schema.Finite.check(Schema.isGreaterThan(0), Schema.isLessThanOrEqualTo(1));
const limits = Schema.Struct({
  minPositive: count, minNegative: count, minPredicted: count, precision: rate, recall: rate,
});
const plan = Schema.Struct(Object.fromEntries(labels.map(label => [label, limits])));
const cases = Schema.Array(Schema.Struct({
  case: count,
  provider: Schema.Literals(providers),
  categories: Schema.Array(Schema.Literals(categories)).check(Schema.isMaxLength(categories.length)),
  attention: Schema.Literals(["attention", "information", "uncertain"]),
}));
type Row = typeof cases.Type[number];
const decisions = (row: Row) => row.attention === "attention" ? [...row.categories, "attention"] : row.categories;

function decode<S extends Schema.ConstraintDecoder<unknown>>(schema: S, input: unknown, name: string) {
  try {
    return Schema.decodeUnknownSync(schema)(input, { onExcessProperty: "error" });
  } catch {
    // Schema and JSON errors can include values from an accidentally selected file.
    throw Error("Invalid " + name + " format");
  }
}

function index(input: unknown, name: string) {
  const rows = new Map<number, Row>();
  for (const row of decode(cases, input, name)) {
    if (rows.has(row.case) || new Set(row.categories).size !== row.categories.length)
      throw Error("Repeated case or category in " + name);
    rows.set(row.case, row);
  }
  return rows;
}

export function evaluateQuality(criteria: unknown, reference: unknown, predictions?: unknown) {
  const floors = decode(plan, criteria, "threshold");
  const truth = index(reference, "reference");
  const actual = predictions === undefined ? undefined : index(predictions, "prediction");
  if (actual) for (const row of actual.values()) {
    if (truth.get(row.case)?.provider !== row.provider) throw Error("Prediction has no matching reference case");
  }
  const rows = Array.from(truth.values(), row => {
    const result = actual?.get(row.case);
    return { provider: row.provider, expected: decisions(row), predicted: result ? decisions(result) : [] };
  });
  const failures: string[] = [];
  const byProvider = Object.fromEntries(providers.map(provider => {
    const subset = rows.filter(r => r.provider === provider);
    if (!subset.length) failures.push(provider + ".missing");
    return [provider, { cases: subset.length, ...(actual && { perLabel: labelMetrics(labels, subset).perLabel }) }];
  }));
  const { perLabel } = labelMetrics(labels, rows);
  const support = Object.fromEntries(labels.map(label => {
    const { support, correct, falsePositive, precision, recall } = perLabel[label];
    const floor = floors[label];
    if (support < floor.minPositive) failures.push(label + ".minPositive");
    if (rows.length - support < floor.minNegative) failures.push(label + ".minNegative");
    if ((actual ? correct + falsePositive : rows.length) < floor.minPredicted)
      failures.push(label + ".minPredicted");
    if (actual && (precision === null || precision < floor.precision)) failures.push(label + ".precision");
    if (actual && (recall === null || recall < floor.recall)) failures.push(label + ".recall");
    return [label, { positive: support, negative: rows.length - support }];
  }));
  const coverage = { cases: rows.length, byProvider, failures };
  if (!actual) return { ...coverage, stage: "preflight", support, ready: !failures.length } as const;
  const omitted = truth.size - actual.size;
  if (omitted) failures.push("missingPredictions");
  const submitted = [...actual.values()];
  return {
    ...coverage, stage: "scored", passed: !failures.length, omitted,
    noCategory: submitted.filter(row => !row.categories.length).length,
    uncertain: submitted.filter(row => row.attention === "uncertain").length, perLabel,
  } as const;
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  if (args.length === 1 && args[0] === "--template") {
    const empty = Object.fromEntries(Object.keys(limits.fields).map(key => [key, null]));
    console.log(JSON.stringify(Object.fromEntries(labels.map(label => [label, empty])), null, 2));
  } else if (args.length === 2 || args.length === 3) {
    const digests: Record<string, string> = {};
    function read(name: string, path: string) {
      try {
        const bytes = readFileSync(path);
        digests[name] = createHash("sha256").update(bytes).digest("hex");
        return JSON.parse(bytes.toString("utf8"));
      } catch {
        throw Error("Cannot read " + name + " JSON");
      }
    }
    const result = evaluateQuality(read("thresholds", args[0]), read("reference", args[1]),
      args.length === 3 ? read("predictions", args[2]) : undefined);
    console.log(JSON.stringify({ digests, ...result }, null, 2));
    if (result.failures.length) process.exitCode = 1;
  } else {
    throw Error("Supply --template or thresholds.json reference.json [predictions.json]");
  }
}
