import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { evaluateQuality } from "../scripts/evaluate-quality.ts";
import { definitions } from "../src/taxonomy.ts";
import { mailboxCases } from "./fixtures/category-coverage.ts";

const labels = Object.keys(definitions);
const criteria = { minPositive: 1, minNegative: 1, minPredicted: 1, precision: 1, recall: 1 };
const plan = Object.fromEntries([...labels, "attention"].map(key => [key, criteria]));
const reference = [
  { case: 1, provider: "gmail", categories: labels, attention: "attention" },
  { case: 2, provider: "hotmail", categories: [], attention: "information" },
];

test("the mailbox reference covers the full taxonomy without subjects or bodies", () => {
  const result = spawnSync(process.execPath, ["scripts/evaluate-mailbox.ts", "--reference"], { encoding: "utf8" });
  assert.equal(result.status, 0);
  const truth = JSON.parse(result.stdout);
  assert.equal(truth.length, mailboxCases.length);
  const check = evaluateQuality(plan, truth);
  assert.equal(check.stage, "preflight");
  assert.ok(check.ready);
  for (const provider of ["gmail", "hotmail"]) {
    const actual = mailboxCases.filter(row => row.provider === provider);
    assert.ok(actual.some(row => row.attention === "attention"));
    assert.ok(actual.some(row => row.attention === "uncertain"));
  }
});

test("preflight checks both mail providers and every threshold before any predictions", () => {
  const result = evaluateQuality(plan, reference);
  assert.equal(result.stage, "preflight");
  assert.equal(result.ready, true);
  assert.equal("passed" in result, false);
  const thin = evaluateQuality({ ...plan, bill: { ...criteria, minPositive: 2 } }, reference);
  assert.deepEqual(thin.failures, ["bill.minPositive"]);
  const single = evaluateQuality(plan, reference.slice(0, 1));
  assert.ok(single.failures.includes("hotmail.missing"));
  assert.ok(single.failures.includes("attention.minNegative"));
  for (const invalid of [{}, { ...plan, invoice: null }, { ...plan, unexpected: criteria },
    { ...plan, order: { ...criteria, precision: 1.1 } }, { ...plan, attention: { ...criteria, minPositive: 0 } }])
    assert.throws(() => evaluateQuality(invalid, reference), /Invalid threshold format/);
});

test("an omitted message counts against recall and abstaining does not hide a miss", () => {
  const perfect = evaluateQuality(plan, reference, reference.toReversed());
  assert.equal(perfect.stage, "scored");
  assert.equal(perfect.passed, true);
  assert.equal(perfect.noCategory, 1);
  const incomplete = evaluateQuality(plan, reference, reference.slice(1));
  assert.equal(incomplete.stage, "scored");
  assert.equal(incomplete.omitted, 1);
  assert.equal(incomplete.perLabel.invoice.recall, 0);
  assert.equal(incomplete.perLabel.attention.missed, 1);
  assert.ok(incomplete.failures.includes("missingPredictions"));
  const abstained = evaluateQuality(plan, reference, [{...reference[0], attention: "uncertain"}, reference[1]]);
  assert.equal(abstained.stage, "scored");
  assert.equal(abstained.uncertain, 1);
  assert.equal(abstained.perLabel.attention.precision, null);
  assert.deepEqual(abstained.failures, ["attention.minPredicted", "attention.precision", "attention.recall"]);
  const extra = evaluateQuality(plan, reference, [reference[0], { ...reference[1], categories: ["order"] }]);
  assert.equal(extra.stage, "scored");
  assert.equal(extra.passed, false);
  assert.equal(extra.perLabel.order.precision, 0.5);
  assert.equal(extra.byProvider.hotmail.perLabel?.order.falsePositive, 1);
  assert.deepEqual(extra.failures, ["order.precision"]);
});

test("unknown, repeated, relabeled or content-bearing inputs cannot count as evidence", () => {
  for (const invalid of [[reference[0], reference[0]], [{ ...reference[0], provider: "hotmail" }],
    [{ ...reference[0], case: 99 }], [{ ...reference[0], categories: ["order", "order"] }],
    [{ ...reference[0], categories: ["custom"] }], [{ ...reference[0], subject: "private" }]])
    assert.throws(() => evaluateQuality(plan, reference, invalid), /Repeated|Invalid|matching/);
});

test("the offline command binds preflight and scoring to the same files and fails without echoing mail", t => {
  const dir = mkdtempSync(join(tmpdir(), "semality-quality-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const run = (...args: string[]) => spawnSync(process.execPath, ["scripts/evaluate-quality.ts", ...args], { encoding: "utf8" });
  const template = JSON.parse(run("--template").stdout);
  assert.deepEqual(Object.keys(template), Object.keys(plan));
  assert.equal(template.attention.recall, null);
  const files = [plan, reference, []].map((value, i) => {
    const file = join(dir, i + ".json");
    writeFileSync(file, JSON.stringify(value));
    return file;
  });
  const before = run(...files.slice(0, 2));
  const after = run(...files);
  assert.equal(before.status, 0);
  assert.equal(after.status, 1);
  const first = JSON.parse(before.stdout).digests;
  const last = JSON.parse(after.stdout).digests;
  assert.equal(first.reference, last.reference);
  assert.equal(first.thresholds, last.thresholds);
  assert.match(last.predictions, /^[0-9a-f]{64}$/);
  writeFileSync(files[2], "[malformed PrivateMarker");
  const failed = run(...files);
  assert.equal(failed.status, 1);
  assert.doesNotMatch(failed.stdout + failed.stderr, /PrivateMarker/);
});
