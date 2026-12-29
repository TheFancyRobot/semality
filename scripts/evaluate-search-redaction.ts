import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { Effect, ManagedRuntime } from "effect";
import { sanitizeMailbox } from "../src/mail-privacy.ts";
import { Content } from "../src/services.ts";
import { openEmbeddedDemo } from "./embedded-db.ts";

// Both arms use these constants only. No mailbox rows, connection, input files or user queries.
const examples = [
  ["John Smith", "bicycle pedals"], ["Mary Johnson", "garden rake"],
  ["David Brown", "linen curtains"], ["Emily Wilson", "coffee grinder"],
  ["Robert Davis", "hiking boots"], ["Sarah Miller", "ceramic bowls"],
  ["Daniel Clark", "electric piano"], ["Jessica Martin", "camping stove"],
  ["Michael Williams", "fountain pen"], ["Laura Anderson", "tennis racket"],
  ["Thomas Harris", "dog collar"], ["Linda Lewis", "wool blanket"],
].map(([name, product], i) => ({ name, product, reference: "PX-" + (4721 + i) }));

process.env.CONTENT_KEY = randomBytes(32).toString("hex");
const { db, services } = await openEmbeddedDemo();
const runtime = ManagedRuntime.make(services);
try {
  const model = await runtime.runPromise(Content);
  assert.ok(model.local && !process.env.INFERENCE_PROXY_ORIGIN, "Use a direct, loopback embedding model");
  const scores = [];
  await db.exec("SET ROLE gateway_api");
  for (const masked of [false, true]) {
    const project = async (text: string, names: string[] = []) => {
      if (!masked) return text;
      const { body } = await Effect.runPromise(sanitizeMailbox("", text, names));
      assert.ok(!examples.some(row => body.includes(row.name)), "A fictional name survived masking");
      return body;
    };
    const documents = [];
    for (const { name, product, reference } of examples) {
      const text = await project(`Order ${reference} for ${name}. Your ${product} will ship tomorrow.`, [name]);
      documents.push({ text, vector: await runtime.runPromise(model.embed(text, "document")) });
    }
    for (const field of ["name", "product", "reference"] as const) {
      const inputs = new Set<string>();
      const keyword: number[] = [], semantic: number[] = [];
      for (const [i, row] of examples.entries()) {
        const query = row[field];
        const input = await project(query);
        inputs.add(input);
        const vector = await runtime.runPromise(model.embed(input, "query"));
        // Match search.ts. Keywords stay local and use the exact terms the caller entered.
        const { rows: [hit] } = await db.query<{ lexical: number | null; nearest: number }>(`
          WITH docs AS (
            SELECT id, to_tsvector('english',item->>'text') AS terms, (item->>'vector')::vector AS embedding
            FROM jsonb_array_elements($1::jsonb) WITH ORDINALITY AS corpus(item,id)
          ), ranks AS (
            SELECT id, CASE WHEN terms @@ q THEN row_number() OVER
              (ORDER BY (terms @@ q) DESC,ts_rank(terms,q) DESC,id)::int END AS lexical,
              row_number() OVER (ORDER BY embedding <=> $3::vector,id)::int AS nearest
            FROM docs, websearch_to_tsquery('english',$2) q
          ) SELECT lexical,nearest FROM ranks WHERE id=$4`, [JSON.stringify(documents), query, vector, i + 1]);
        keyword.push(hit.lexical ?? Infinity);
        semantic.push(hit.nearest);
      }
      if (!masked) assert.ok(keyword.every(rank => rank === 1), "Keyword control failed for " + field);
      for (const [mode, ranks] of Object.entries({ keyword, semantic })) {
        const found = (k: number) => ranks.filter(rank => rank <= k).length;
        scores.push({ masked, field, mode, distinctQueries: mode === "semantic" ? inputs.size : examples.length,
          first: found(1), top3: found(3), top10: found(10) });
      }
    }
  }
  console.log(JSON.stringify({ corpus: "search-redaction-v1", model: model.model, casesPerField: examples.length, scores }));
} finally {
  await runtime.dispose();
  await db.close();
}
