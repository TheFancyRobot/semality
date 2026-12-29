import { Effect } from "effect";
import { Classifier } from "../src/classifier.ts";
import { fixture as demo } from "../src/demo.ts";
import { cases } from "../test/fixtures/classification.ts";
import { definitions } from "../src/taxonomy.ts";
import { labelMetrics } from "./label-metrics.ts";

const flag = process.argv[2];
if (flag !== undefined && flag !== "--regex" && flag !== "--llm")
  throw Error("Use --regex or --llm");
const method = flag === "--regex" ? "regex" : flag === "--llm" ? "llm" : "auto";

const report = await Effect.runPromise(
  Effect.gen(function* () {
    const service = yield* Classifier;
    let expected = 0,
      matched = 0,
      forbidden = 0;
    const misses = [], judgments = [];
    for (const [i, fixture] of cases.entries()) {
      const { labels, source } = yield* service.classify(
        fixture,
        method,
        demo.tenant,
      );
      if (source === "regex-fallback")
        throw Error("Model evaluation requires an available model");
      judgments.push({ expected: fixture.include, excluded: fixture.exclude, predicted: labels });
      const missing = fixture.include.filter((k) => !labels.includes(k));
      const extra = fixture.exclude.filter((k) => labels.includes(k));
      expected += fixture.include.length;
      matched += fixture.include.length - missing.length;
      forbidden += extra.length;
      if (missing.length || extra.length)
        misses.push({ case: i + 1, missing, forbidden: extra });
    }
    return {
      corpus: "category-regression-v1", version: service.version,
      method,
      messages: cases.length,
      matched,
      expected,
      forbidden,
      abstentions: judgments.filter(j => !j.predicted.length).length,
      ...labelMetrics(Object.keys(definitions), judgments),
      misses,
    };
  }).pipe(Effect.provide(Classifier.layer)),
);
console.log(JSON.stringify(report, null, 2));
if (report.forbidden || report.matched / report.expected < 0.85)
  process.exitCode = 1;
