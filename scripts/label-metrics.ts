/** Omitted exclusions mean the whole label set was judged. An explicit list leaves other predictions unscored. */
export function labelMetrics(labels: readonly string[], rows: readonly {
  expected: readonly string[];
  predicted: readonly string[];
  excluded?: readonly string[];
}[]) {
  const perLabel = Object.fromEntries(labels.map(label => {
    let support = 0, correct = 0, falsePositive = 0, unjudged = 0;
    for (const row of rows) {
      const expected = row.expected.includes(label);
      if (expected) support++;
      if (!row.predicted.includes(label)) continue;
      if (expected) correct++;
      else if (!row.excluded || row.excluded.includes(label)) falsePositive++;
      else unjudged++;
    }
    const judged = correct + falsePositive;
    return [label, {
      support, correct, falsePositive, missed: support - correct, unjudged,
      precision: judged ? correct / judged : null,
      recall: support ? correct / support : null,
      f1: support + judged ? 2 * correct / (support + judged) : null,
    }];
  }));
  const scores = Object.values(perLabel).map(row => row.f1).filter(f => f !== null);
  return { perLabel, macroF1: scores.length ? scores.reduce((s, v) => s + v, 0) / scores.length : null };
}
