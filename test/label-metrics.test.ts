import assert from "node:assert/strict";
import test from "node:test";
import { labelMetrics } from "../scripts/label-metrics.ts";
import { summaryScore } from "../scripts/evaluate-summaries.ts";
import { definitions } from "../src/taxonomy.ts";
import { coverageCases } from "./fixtures/category-coverage.ts";

test("coverage judges every built-in label and includes positives, overlaps and negative messages", () => {
  const labels = Object.keys(definitions).sort();
  for (const row of coverageCases) assert.deepEqual([...row.include, ...row.exclude].sort(), labels);
  for (const label of labels) assert.ok(coverageCases.filter(row => row.include.includes(label)).length >= 3, label);
  assert.ok(coverageCases.some(row => row.include.length > 1));
  assert.ok(coverageCases.some(row => !row.include.length));
});

test("multi-label evaluation counts abstentions as misses and separates unjudged predictions", () => {
  const { perLabel, macroF1 } = labelMetrics(["a", "b", "c"], [
    { expected: ["a", "b"], predicted: ["a", "c"], excluded: [] },
    { expected: ["a"], predicted: [] },
    { expected: [], predicted: ["a", "b"], excluded: ["a"] },
    { expected: [], predicted: ["a"] },
  ]);
  assert.deepEqual(perLabel.a, {
    support: 2, correct: 1, falsePositive: 2, missed: 1, unjudged: 0,
    precision: 1/3, recall: 1/2, f1: 2/5,
  });
  assert.equal(perLabel.b.precision, null);
  assert.equal(perLabel.b.recall, 0);
  assert.equal(perLabel.b.unjudged, 1);
  assert.equal(perLabel.c.f1, null);
  assert.equal(macroF1, 1/5);
  assert.equal(labelMetrics(["a"], []).macroF1, null);
});

test("summary requests need a complete, current passage from the right source", () => {
  const current = { messageId: "1", quote: "The old deadline is canceled and you now need to sign by Monday.", role: "request" } as const;
  const score = summaryScore(5, [
    { ...current, messageId: "01" },
    { ...current, quote: "you now need to sign" },
    { ...current, messageId: "0", quote: "Please sign the contract by Friday." },
  ]);
  assert.equal(score.unsupportedQuotes, 2);
  assert.equal(score.unsupportedRequests, 3);
  assert.equal(score.staleOrDisputedDeadlines, 1);
  assert.equal(score.missedRequests, 1);
  assert.equal(score.missedDeadlines, 1);
  assert.equal(summaryScore(5, [current]).missedDeadlines, 0);
});
