import { Effect } from "effect";
import { Classifier } from "../src/classifier.ts";
import { fixture as demo } from "../src/demo.ts";
import { cases } from "../test/fixtures/classification.ts";
import { coverageCases } from "../test/fixtures/category-coverage.ts";
import { definitions } from "../src/taxonomy.ts";
import { labelMetrics } from "./label-metrics.ts";

const coverage = process.argv.includes("--coverage");
const [flag, extra] = process.argv.slice(2).filter(arg => arg !== "--coverage");
if (extra !== undefined || (flag !== undefined && flag !== "--regex" && flag !== "--llm"))
  throw Error("Use --regex or --llm, optionally with --coverage");
const requested = flag === "--regex" ? "regex" : flag === "--llm" ? "llm" : "auto";
const corpus = coverage ? coverageCases : cases;

const report = await Effect.runPromise(
  Effect.gen(function* () {
    const service = yield* Classifier;
    const method = requested === "auto" ? service.mode : requested;
    let expected = 0,
      matched = 0,
      forbidden = 0;
    const misses = [], judgments = [];
    for (const [i, fixture] of corpus.entries()) {
      const { labels, source } = yield* service.classify(
        fixture,
        method,
        demo.tenant,
      );
      if (source === "regex-fallback")
        throw Error("Model evaluation requires an available model");
      const predicted = labels.filter(label => Object.hasOwn(definitions, label));
      judgments.push({ expected: fixture.include, excluded: fixture.exclude, predicted });
      const missing = fixture.include.filter((k) => !labels.includes(k));
      const extra = fixture.exclude.filter((k) => labels.includes(k));
      expected += fixture.include.length;
      matched += fixture.include.length - missing.length;
      forbidden += extra.length;
      if (missing.length || extra.length)
        misses.push({ case: i + 1, missing, forbidden: extra });
    }
    return {
      corpus: coverage ? "category-coverage-v2" : "category-regression-v1", version: service.version,
      method,
      messages: corpus.length,
      ...(coverage && { exact: corpus.length - misses.length }),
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
if (!coverage && (report.forbidden || report.matched / report.expected < 0.85))
  process.exitCode = 1;
