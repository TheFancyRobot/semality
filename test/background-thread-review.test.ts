import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test, type TestContext } from "node:test";
import {
  calculateJwkThumbprint,
  compactDecrypt,
  exportJWK,
  generateKeyPair,
} from "jose";
import { Effect } from "effect";
import { SqlClient } from "effect/sql";
import { openDashboardDemo } from "../scripts/dashboard-demo.ts";
import {
  connectMailbox,
  disconnectMailbox,
  syncMailbox,
} from "../src/mailbox-sync.ts";
import { storeChange } from "../src/mail-projection.ts";
import { grantReview } from "../src/workspace/store.ts";
import {
  processThreadReview,
  readThreadReviews,
} from "../src/workspace/thread-reviews.ts";

const quote = "Could you approve the cover direction by tomorrow";
function model(t: TestContext) {
  let calls = 0,
    failNext = false;
  t.mock.method(
    globalThis,
    "fetch",
    async (_url: unknown, options: RequestInit) => {
      calls++;
      if (failNext) {
        failNext = false;
        throw Error("offline");
      }
      const data = JSON.parse(
        JSON.parse(String(options.body)).messages[1].content,
      );
      const emails = data.emails ?? data;
      const asks = JSON.stringify(emails).includes("I approved the cover")
        ? []
        : [
            {
              email: 2,
              kind: "action",
              headline: "Approve the cover",
              condition: "",
              quote,
            },
          ];
      return Response.json({
        choices: [{ message: { content: JSON.stringify({ requests: asks }) } }],
      });
    },
  );
  return {
    calls: () => calls,
    fail: () => {
      failNext = true;
    },
  };
}

const primaryThread = (privateMode = false) =>
  Effect.gen(function* () {
    const db = yield* SqlClient.SqlClient;
    const sources = privateMode ? db`private_review_items` : db`messages`;
    const [row] = yield* db<{
      account_id: string;
      thread_id: string;
      collection_id: string;
    }>`
    SELECT m.account_id,m.thread_id,c.collection_id FROM ${sources} m JOIN mailbox_connections c USING(tenant_id,account_id)
    GROUP BY m.account_id,m.thread_id,c.collection_id HAVING count(*)>1`;
    return row;
  });

test("a background pass saves outstanding asks, retries a failed update, and removes a resolved ask", async (t) => {
  const d = await openDashboardDemo(0, {
    background: false,
    fixtureAttention: true,
  });
  t.after(d.close);
  await d.run(disconnectMailbox("gmail"));
  await d.run(
    connectMailbox("gmail", undefined, ["INBOX"], undefined, "indexed"),
  );
  await d.run(grantReview(d.o, ["gmail"]));
  await d.run(syncMailbox("gmail"));
  const m = model(t);
  const { account_id, thread_id, collection_id } = await d.run(primaryThread());
  const read = async () =>
    (await d.run(readThreadReviews(d.o.tenant, account_id, [thread_id])))[0]
      ?.result;
  assert.deepEqual(await read(), { pending: true });
  assert.equal(m.calls(), 0);
  assert.equal(await d.run(processThreadReview(d.o.tenant)), true);
  const first = await read();
  assert.ok(
    first && "requests" in first && first.requests[0]?.passage === quote,
  );
  assert.deepEqual(await read(), first);
  assert.equal(await d.run(processThreadReview(d.o.tenant)), false);
  assert.equal(m.calls(), 2);
  // Commit a new provider message through the same projection used by sync.
  await d.run(
    storeChange(
      d.o.tenant,
      account_id,
      collection_id,
      "gmail",
      {
        kind: "upsert",
        id: randomUUID(),
        thread: thread_id,
        received: new Date().toISOString(),
        clean: {
          subject: "Re: Cover",
          body: "I approved the cover. No further action needed.",
          redacted: true,
        },
        isRead: false,
        folders: [],
        providerMessage: "closing-reply",
        webLink: undefined,
      },
      "1",
    ),
  );
  assert.deepEqual(await read(), { pending: true });
  m.fail();
  await d.run(processThreadReview(d.o.tenant));
  assert.deepEqual(await read(), { pending: true });
  assert.equal(await d.run(processThreadReview(d.o.tenant)), false);
  await d.run(
    Effect.gen(function* () {
      const db = yield* SqlClient.SqlClient;
      yield* db`UPDATE thread_assessments SET due=now() WHERE tenant_id=${d.o.tenant}`;
    }),
  );
  await d.run(processThreadReview(d.o.tenant));
  const finished = await read();
  assert.ok(
    finished &&
      "members" in finished &&
      finished.complete &&
      finished.members.length === 3,
  );
  assert.deepEqual(finished.requests, []);
  await d.run(grantReview(d.o, []));
  assert.equal(await read(), undefined);
});

test("private thread results are bound to the owner key and thread before storage", async (t) => {
  const d = await openDashboardDemo(0, {
    background: false,
    fixtureAttention: true,
  });
  t.after(d.close);
  const pair = await generateKeyPair("RSA-OAEP-256", {
    modulusLength: 3072,
    extractable: true,
  });
  const jwk = await exportJWK(pair.publicKey);
  const kid = await calculateJwkThumbprint(jwk);
  const principal = await d.run(
    Effect.gen(function* () {
      const db = yield* SqlClient.SqlClient;
      const [row] = yield* db<{
        review_principal: string;
      }>`SELECT review_principal FROM accounts WHERE tenant_id=${d.o.tenant} AND review_principal IS NOT NULL`;
      return row.review_principal;
    }),
  );
  await d.db.transaction(async (tx) => {
    await tx.query(
      "SELECT set_config('gateway.tenant',$1,true),set_config('gateway.principal',$2,true)",
      [d.o.tenant, principal],
    );
    await tx.query("INSERT INTO review_keys VALUES ($1,$2,$3,$4,$5)", [
      d.o.tenant,
      principal,
      kid,
      JSON.stringify(jwk),
      "test-wrapped",
    ]);
  });
  await d.run(syncMailbox("gmail"));
  model(t);
  const { account_id, thread_id } = await d.run(primaryThread(true));
  await d.run(processThreadReview(d.o.tenant));
  const [saved] = await d.run(
    readThreadReviews(d.o.tenant, account_id, [thread_id]),
  );
  assert.ok("envelope" in saved.result);
  const stored = await d.run(
    Effect.gen(function* () {
      const db = yield* SqlClient.SqlClient;
      return (yield* db<{
        result_box: string;
      }>`SELECT result_box FROM thread_assessments WHERE tenant_id=${d.o.tenant}`)[0]
        .result_box;
    }),
  );
  assert.equal(stored, saved.result.envelope);
  const { plaintext, protectedHeader: h } = await compactDecrypt(
    stored,
    pair.privateKey,
  );
  assert.equal(h.typ, "semality-thread-review-v1");
  assert.equal(h.rid, [d.o.tenant, principal, account_id, thread_id].join("/"));
  assert.equal(
    JSON.parse(new TextDecoder().decode(plaintext)).requests[0].passage,
    quote,
  );
});
