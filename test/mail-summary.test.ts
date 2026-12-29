import assert from "node:assert/strict";
import { test } from "node:test";
import { Effect } from "effect";
import { SqlClient } from "effect/sql";
import { openDashboardDemo } from "../scripts/dashboard-demo.ts";
import {
  connectMailbox,
  disconnectMailbox,
  syncMailbox,
} from "../src/mailbox-sync.ts";
import { localId } from "../src/mail-projection.ts";
import { grantReview } from "../src/workspace/store.ts";
import { SummarySelector, summarize } from "../src/tasks/summarize.ts";
import { runMailboxSummary, runThreadAttention } from "../src/workspace/summaries.ts";

test("the selector offers only the numbers of available passages", async t => {
  t.mock.method(globalThis, "fetch", async (_url: URL, req: RequestInit) => {
    const data = JSON.parse(String(req.body));
    const schema = data.format ?? data.response_format.json_schema.schema;
    assert.deepEqual(schema.properties.points.items.properties.passage.enum, [0, 1]);
    const message = { content: JSON.stringify({ points: [{ role: "update", passage: 1 }] }) };
    return Response.json({ message, choices: [{ message }] });
  });
  const result = await Effect.runPromise(summarize("message", [{
    messageId: "new", receivedAt: "2026-12-15T12:00:00Z", subject: "Plans",
    body: "Thanks for checking. The room is booked.\n> Please book the room.",
  }]));
  assert.equal(result.points[0].quote, "The room is booked.");
});

test("a summary can only return a numbered source passage", async () => {
  const source = [
    {
      messageId: "source",
      receivedAt: "2026-11-30T12:00:00Z",
      subject: "Booking",
      body: "Please confirm the address.",
    },
  ];
  await assert.rejects(
    Effect.runPromise(
      summarize("message", source).pipe(
        Effect.provideService(SummarySelector, () =>
          Effect.succeed([{ role: "request", passage: 17 }]),
        ),
      ),
    ),
    { code: "summary_verdict_invalid" },
  );
  const result = await Effect.runPromise(
    summarize("message", source).pipe(
      Effect.provideService(SummarySelector, () =>
        Effect.succeed([
          { role: "request", passage: 0 },
          { role: "update", passage: 0 },
        ]),
      ),
    ),
  );
  assert.deepEqual(
    result.points.map((p) => [p.quote, p.messageId]),
    [["Please confirm the address.", "source"]],
  );
});

test("a selected passage can lower certainty without implying a new assignment", async () => {
  const source = [
    "The owner is still unknown.",
    "Those dates are disputed.",
    "Please send your notes by Friday.",
    "Please confirm why the deadline is unconfirmed.",
    "Could you clarify whether the owner is still unknown?",
  ].map((body, i) => ({
    messageId: String(i), subject: "Plan", body,
    receivedAt: new Date(Date.UTC(2026, 11, i + 1)).toISOString(),
  }));
  const result = await Effect.runPromise(
    summarize("thread", source).pipe(
      Effect.provideService(SummarySelector, (_kind, passages) =>
        Effect.succeed(passages.map((_, passage) => ({ role: "request" as const, passage }))),
      ),
    ),
  );
  assert.deepEqual(Object.fromEntries(result.points.map(p => [p.messageId, p.role])), {
    0: "unclear", 1: "unclear", 2: "request", 3: "request", 4: "request",
  });
});

test("withdrawal withholds the summary and stops a second thread reader", async (t) => {
  const demo = await openDashboardDemo(0, {
    fixtureAttention: true,
    background: false,
  });
  t.after(demo.close);
  await demo.run(disconnectMailbox("gmail"));
  await demo.run(
    connectMailbox("gmail", undefined, ["INBOX"], undefined, "indexed"),
  );
  await demo.run(grantReview(demo.o, ["gmail"]));
  await demo.run(syncMailbox("gmail"));
  let selected = false;
  await assert.rejects(
    demo.run(
      Effect.gen(function* () {
        const db = yield* SqlClient.SqlClient;
        const [c] = yield* db<{
          account_id: string;
        }>`SELECT account_id FROM mailbox_connections WHERE tenant_id=${demo.o.tenant}`;
        const id = localId(demo.o.key, c.account_id, "message", "1");
        return yield* runMailboxSummary(
          demo.o.tenant,
          c.account_id,
          id,
          "thread",
        ).pipe(
          Effect.provideService(SummarySelector, (_kind, passages) =>
            Effect.gen(function* () {
              assert.ok(passages.some((p) => p.messageId === id));
              selected = true;
              yield* db`UPDATE access_grants SET read_messages=false WHERE tenant_id=${demo.o.tenant} AND account_id=${c.account_id}`.pipe(
                Effect.orDie,
              );
              return [{ role: "update" as const, passage: 0 }];
            }),
          ),
        );
      }),
    ),
    { code: "summary_sources_changed" },
  );
  assert.ok(selected);
  // The rolled-back transaction above leaves access intact for the first thread reader.
  let sends = 0;
  await assert.rejects(demo.run(Effect.gen(function* () {
    const db = yield* SqlClient.SqlClient;
    const [row] = yield* db<{ account_id: string }>`SELECT account_id FROM mailbox_connections WHERE tenant_id=${demo.o.tenant}`;
    const id = localId(demo.o.key, row.account_id, "message", "1");
    const run = Effect.runPromiseWith(yield* Effect.context());
    t.mock.method(globalThis, "fetch", async () => {
      sends++;
      await run(db`UPDATE access_grants SET read_messages=false WHERE tenant_id=${demo.o.tenant} AND account_id=${row.account_id}`);
      return Response.json({ choices: [{ message: { content: '{"requests":[]}' } }] });
    });
    return yield* runThreadAttention(demo.o.tenant, row.account_id, id);
  })), { code: "summary_sources_changed" });
  assert.equal(sends, 1);
});
