import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { Effect, ManagedRuntime } from "effect";
import { SqlClient } from "effect/sql";
import { openEmbeddedDemo } from "./embedded-db.ts";
import { digest, seedSyntheticMailbox } from "../src/demo.ts";
import { processEmbedding } from "../src/embedding-worker.ts";
import { localId } from "../src/mail-projection.ts";
import { mailboxRedactionEnabled, sanitizeMailbox } from "../src/mail-privacy.ts";
import { connectMailbox, MailSource, syncMailbox } from "../src/mailbox-sync.ts";
import { Content } from "../src/services.ts";
import { search, type SearchRequest } from "../src/search.ts";
import { MailboxOwner } from "../src/workspace/owner.ts";
import {
  cases,
  messages,
  earlierMessage,
  privateMessage,
  mailboxes, orders, policyThread, scopedCases,
} from "../test/fixtures/search-relevance.ts";

type Scenario = Pick<typeof SearchRequest.Type, "query" | "receivedRange" | "categories" | "groupBy"> &
  { name: string; relevant: string[] };
type Scope = { name: string; accountIds?: string[] };
const coverage = process.argv.includes("--coverage");
const scenarios: readonly Scenario[] = coverage ? scopedCases : cases;
const token = randomBytes(32).toString("hex");
const key = randomBytes(32);
const tenant = randomUUID();
process.env.CONTENT_KEY = randomBytes(32).toString("hex");
process.env.DEMO_TOKEN = token;
const { db, services } = await openEmbeddedDemo();
const runtime = ManagedRuntime.make(services);

const seedProviders = Effect.gen(function* () {
  assert.equal(mailboxes.gmail.length, mailboxes.hotmail.length);
  assert.ok(yield* mailboxRedactionEnabled, "The two-account benchmark requires redaction.");
  const source = MailSource.of({
    authorize: () => Effect.succeed("fixture-refresh"),
    refresh: () => Effect.succeed({ accessToken: "fixture", refreshToken: undefined }),
    listFolders: () => Effect.succeed([{ id: "INBOX", name: "Inbox" }]),
    sanitize: sanitizeMailbox,
    readPage: provider => {
      assert.ok(provider !== "microsoft365", "Work mail cannot be indexed");
      return Effect.succeed({
        complete: true, cursor: "end",
        changes: mailboxes[provider].map(row => ({
          ...row, kind: "upsert" as const, names: [], folderIds: ["INBOX"],
          thread: policyThread.includes(row.id) ? policyThread[0] : row.id,
        })),
      });
    },
  });
  const db = yield* SqlClient.SqlClient;
  const scopes: Scope[] = [];
  const accountIds = [];
  for (const name of ["gmail", "hotmail"] as const) {
    const account = yield* connectMailbox(name, undefined, ["INBOX"], null, "indexed").pipe(Effect.provideService(MailSource, source));
    yield* syncMailbox(name).pipe(Effect.provideService(MailSource, source));
    const message = (id: string) => localId(key, account, "message", id);
    // Hold category judgments fixed so classifier quality cannot affect this comparison.
    yield* db`UPDATE messages SET category_labels=CASE WHEN id IN ${db.in(orders.map(message))}
      THEN ARRAY['order'] ELSE ARRAY[]::text[] END,category_updated=now() WHERE account_id=${account}`;
    yield* db`DELETE FROM members WHERE account_id=${account} AND message_id=${message(privateMessage)}`;
    for (const row of mailboxes[name])
      assert.equal(yield* processEmbedding({ tenant, account, message: message(row.id) }), "indexed");
    scopes.push({ name, accountIds: [account] });
    accountIds.push(account);
  }
  return [...scopes, { name: "combined", accountIds }];
});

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
  let scopes: Scope[] = [{ name: "single" }];
  if (coverage) {
    scopes = await runtime.runPromise(seedProviders.pipe(Effect.provideService(MailboxOwner,
      { tenant, key, principalId: null, hash: digest(token) })));
  } else {
    const seeded = await runtime.runPromise(seedSyntheticMailbox(messages));
    assert.equal(seeded.embedded, messages.length, "The evaluation needs the configured embedding provider and dimensions.");
  }
  await db.exec("RESET ROLE; SET ROLE gateway_api");
  console.log(
    JSON.stringify({
      dataset: coverage ? "synthetic-search-v2" : "synthetic-search-v1",
      messages: coverage ? mailboxes.gmail.length + mailboxes.hotmail.length : messages.length,
      queries: scenarios.length,
      model: backend.model,
      dimensions: backend.dimensions,
    }),
  );
  const metrics = [];
  for (const { name: scope, accountIds } of scopes) for (const mode of ["keyword", "semantic", "hybrid"] as const) {
    let recall3 = 0,
      ndcg3 = 0,
      recall10 = 0,
      ndcg10 = 0;
    const resolve = (ids: string[], kind: "thread" | "message" = "message") =>
      accountIds?.flatMap(account => ids.map(id => localId(key, account, kind, id))) ?? ids;
    const hidden = resolve([privateMessage]), earlier = resolve([earlierMessage]), labeled = resolve(orders);
    for (const scenario of scenarios) {
      const { name, relevant, ...request } = scenario;
      const result = await runtime.runPromise(
        search(token, { ...request, mode, limit: 10, ...(accountIds && { accountIds }) }),
      );
      assert.ok(result.completeForRequestedMode, "Unavailable mode: " + mode);
      if (accountIds) assert.deepEqual(new Set(result.coverage.map(c => c.accountId)), new Set(accountIds));
      for (const hit of result.hits) {
        assert.ok(!accountIds || accountIds.includes(hit.accountId), "Account filter failed");
        assert.ok(!hidden.includes(hit.messageId), "Private message returned");
        assert.ok(!request.receivedRange || !earlier.includes(hit.messageId), "Date filter failed");
        assert.ok(!request.categories || labeled.includes(hit.messageId), "Category filter failed");
      }
      const expected = resolve(relevant, request.groupBy);
      const ids = result.hits.map(h => request.groupBy === "thread" ? h.threadId : h.messageId);
      assert.equal(new Set(ids).size, ids.length, "Duplicate result");
      if (mode === "keyword" && ["lexical", "category", "thread"].includes(name))
        assert.deepEqual(new Set(ids), new Set(expected), "Keyword control failed for " + name);
      const top3 = scores(ids, expected, 3);
      const top10 = scores(ids, expected, 10);
      recall3 += top3.recall;
      ndcg3 += top3.ndcg;
      recall10 += top10.recall;
      ndcg10 += top10.ndcg;
      console.log(
        JSON.stringify({
          mode,
          scope, case: name,
          rankOfFirstRelevant:
            ids.findIndex((id) => expected.includes(id)) + 1 || null,
          ...top3,
          recallAt10: top10.recall, ndcgAt10: top10.ndcg,
        }),
      );
    }
    const mean = (sum: number) => Number((sum / scenarios.length).toFixed(3));
    metrics.push({
      scope, mode,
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
