import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { ManagedRuntime } from "effect";
import { openEmbeddedDemo } from "./embedded-db.ts";
import { seedSyntheticMailbox } from "../src/demo.ts";
import { Content } from "../src/services.ts";
import { search } from "../src/search.ts";
import {
  cases,
  messages,
  earlierMessage,
  privateMessage,
} from "../test/fixtures/search-relevance.ts";

const token = randomBytes(32).toString("hex");
process.env.CONTENT_KEY = randomBytes(32).toString("hex");
process.env.DEMO_TOKEN = token;
const { db, services } = await openEmbeddedDemo();
const runtime = ManagedRuntime.make(services);

function scores(
  ids: readonly string[],
  relevant: readonly string[],
  k: number,
) {
  const page = ids.slice(0, k);
  const matched = page.filter((id) => relevant.includes(id)).length;
  const dcg = page.reduce(
    (sum, id, i) => sum + (relevant.includes(id) ? 1 / Math.log2(i + 2) : 0),
    0,
  );
  const ideal = relevant
    .slice(0, k)
    .reduce((sum, _, i) => sum + 1 / Math.log2(i + 2), 0);
  return { recall: matched / relevant.length, ndcg: dcg / ideal };
}
try {
  await db.exec("SET ROLE gateway_writer");
  const backend = await runtime.runPromise(Content);
  const seeded = await runtime.runPromise(seedSyntheticMailbox(messages));
  assert.equal(
    seeded.embedded,
    messages.length,
    "The evaluation needs the configured embedding provider and dimensions.",
  );
  await db.exec("RESET ROLE; SET ROLE gateway_api");
  console.log(
    JSON.stringify({
      dataset: "synthetic-search-v1",
      messages: messages.length,
      queries: cases.length,
      model: backend.model,
      dimensions: backend.dimensions,
    }),
  );
  const metrics = [];
  for (const mode of ["keyword", "semantic", "hybrid"] as const) {
    let recall3 = 0,
      ndcg3 = 0,
      recall10 = 0,
      ndcg10 = 0;
    for (const scenario of cases) {
      const result = await runtime.runPromise(
        search(token, {
          mode,
          query: scenario.query,
          limit: 10,
          ...(scenario.receivedRange
            ? { receivedRange: scenario.receivedRange }
            : {}),
        }),
      );
      assert.ok(result.completeForRequestedMode, "Unavailable mode: " + mode);
      const ids = result.hits.map((h) => h.messageId);
      assert.ok(!ids.includes(privateMessage), "Private message returned");
      assert.ok(
        !scenario.receivedRange || !ids.includes(earlierMessage),
        "Date filter failed",
      );
      if (scenario.name === "lexical" && mode === "keyword")
        assert.equal(ids[0], scenario.relevant[0]);
      const top3 = scores(ids, scenario.relevant, 3);
      const top10 = scores(ids, scenario.relevant, 10);
      recall3 += top3.recall;
      ndcg3 += top3.ndcg;
      recall10 += top10.recall;
      ndcg10 += top10.ndcg;
      console.log(
        JSON.stringify({
          mode,
          case: scenario.name,
          rankOfFirstRelevant:
            ids.findIndex((id) => scenario.relevant.includes(id)) + 1 || null,
          ...top3,
        }),
      );
    }
    const mean = (sum: number) => Number((sum / cases.length).toFixed(3));
    metrics.push({
      mode,
      recallAt3: mean(recall3),
      ndcgAt3: mean(ndcg3),
      recallAt10: mean(recall10),
      ndcgAt10: mean(ndcg10),
    });
  }
  console.table(metrics);
} finally {
  await runtime.dispose();
  await db.close();
}
