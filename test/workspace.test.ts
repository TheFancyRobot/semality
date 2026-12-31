import assert from "node:assert/strict";
import { createHmac, randomUUID } from "node:crypto";
import test from "node:test";
import { Effect } from "effect";
import { SqlClient } from "effect/sql";
import { openDashboardDemo } from "../scripts/dashboard-demo.ts";
import { configureReviewGrant } from "../src/review-grant.ts";
import { connectMailbox, disconnectMailbox, editMailboxFolders, mailboxStatus, syncMailbox } from "../src/mailbox-sync.ts";
import { createWorkspace, listen, portOf } from "../src/workspace/server.ts";
import * as store from "../src/workspace/store.ts";
import {
  endpoint,
  publicAddress,
  signedRequest,
} from "../src/workspace/webhooks.ts";

test("webhook endpoints and signatures validate the destination and the exact event bytes", () => {
  for (const url of [
    "http://example.org",
    "https://localhost",
    "https://user:pw@example.org",
    "https://0x7f000001",
    "https://[::ffff:127.0.0.1]",
    "https://10.5.0.1",
    "https://169.254.169.254/path",
    "https://host.local",
    "https://example.org/path#x",
  ])
    assert.throws(() => endpoint(url));
  for (const ip of [
    "100.64.0.1",
    "192.0.2.1",
    "224.0.0.1",
    "2001:db8::1",
    "fc00::1",
    "fe80::1",
  ])
    assert.equal(publicAddress(ip), false, ip);
  assert.equal(publicAddress("8.8.8.8"), true);
  assert.equal(publicAddress("2606:4700:4700::1111"), true);
  assert.equal(
    endpoint("https://hooks.example.org/path?token=demo").hostname,
    "hooks.example.org",
  );
  const wire = signedRequest(
    {
      url: "https://example.org",
      secret: "fixture",
      payload: {
        id: "event-1",
        type: "webhook.test",
        createdAt: new Date(0).toISOString(),
        data: {},
      },
    },
    1234,
  );
  assert.equal(wire.headers["semality-event-id"], "event-1");
  assert.equal(
    wire.headers["semality-signature"],
    "v1=" +
      createHmac("sha256", "fixture")
        .update("1234." + wire.body)
        .digest("hex"),
  );
});

test("workspace owner sessions, review grants, scheduler, and durable delivery recovery stay scoped", async (t) => {
  const demo = await openDashboardDemo(0, { background: false });
  t.after(() => demo.close());
  const { o, run, task } = demo;
  const ownerServer = createWorkspace(o, run, { gatewayPort: demo.port, secure: true });
  await listen(ownerServer.server, 0);
  t.after(() => ownerServer.close());
  const base = "http://127.0.0.1:" + portOf(ownerServer.server);
  const headers = {
    "content-type": "application/json",
    "x-semality-workspace": "1",
  };
  const post = (
    path: string,
    body: unknown,
    extra: Record<string, string> = {},
  ) =>
    fetch(base + "/api/workspace/" + path, {
      method: "POST",
      headers: { ...headers, ...extra },
      body: JSON.stringify(body),
    });
  assert.equal((await fetch(base + "/api/workspace/state")).status, 401);
  assert.equal(
    (await post("session", { token: "review_" + "a".repeat(64) })).status,
    401,
  );
  assert.equal(
    (
      await post(
        "session",
        { token: o.token },
        { origin: "http://127.0.0.1:12" },
      )
    ).status,
    403,
  );
  assert.equal(
    (await post("session", { token: o.token }, { "x-semality-workspace": "" }))
      .status,
    403,
  );
  const login = await post("session", { token: o.token });
  assert.equal(login.status, 200);
  assert.match(login.headers.get("set-cookie")!, /HttpOnly; SameSite=Strict; Max-Age=28800; Secure/);
  const cookie = login.headers.get("set-cookie")!.split(";")[0];
  const action = (payload: Record<string, unknown>) =>
    post("actions", payload, { cookie });
  const state = () =>
    fetch(base + "/api/workspace/state", { headers: { cookie } }).then((r) =>
      r.json(),
    );
  const before = await state();
  assert.equal(before.sample, false);
  assert.ok(!JSON.stringify(before).includes("review_"));
  assert.ok(!JSON.stringify(before).includes(o.token));
  assert.equal(
    (await action({ action: "task.save", id: "not-an-id" })).status,
    400,
  );
  assert.equal(
    (await action({ action: "task.delete", id: randomUUID() })).status,
    404,
  );
  assert.equal(
    (
      await action({
        action: "account.save",
        name: "T",
        timezone: "no such zone",
      })
    ).status,
    400,
  );
  assert.equal(
    (
      await action({
        action: "webhook.save",
        name: "Receiver",
        url: "http://127.0.0.1/events",
        enabled: true,
      })
    ).status,
    400,
  );
  assert.equal(
    (
      await fetch(base + "/v1/review/key", {
        headers: { authorization: "Bearer " + o.token },
      })
    ).status,
    401,
  );
  const session = () =>
    fetch(base + "/review/session", { headers: { cookie } }).then((r) =>
      r.json(),
    );
  assert.ok((await session()).credential);
  await run(configureReviewGrant("revoke", []));
  assert.equal((await session()).credential, null);
  await run(store.grantReview(o, ["gmail"]));
  assert.ok((await session()).credential);
  const id = before.hooks[0].id;
  await run(store.hookAction(o, id, "delete"));
  const url = "https://hooks.example.org/private?token=fixture-query";
  const h = await run(
    store.saveHook(o, { name: "Owner configured label", url, enabled: true }),
  );
  const secret = h.secret!;
  const boxes = await run(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      return yield* sql<{
        endpoint_box: string;
        secret_box: string;
      }>`SELECT endpoint_box,secret_box FROM workspace_hooks`;
    }),
  );
  assert.ok(!JSON.stringify(boxes).includes("fixture-query"));
  assert.ok(!JSON.stringify(boxes).includes(secret));
  assert.equal((await state()).hooks[0].host, "hooks.example.org");
  assert.ok(!JSON.stringify(await state()).includes(secret));
  const other = { ...o, tenant: randomUUID() };
  await assert.rejects(run(store.hookAction(other, h.id, "rotate")));
  await assert.rejects(run(store.removeTask(other, task.id)));
  const sqlRun = (sqlText: string) =>
    run(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql.unsafe(sqlText);
      }),
    );
  await sqlRun("UPDATE workspace_tasks SET next_at=now()-interval '1 minute'");
  const scheduled = await Promise.all([
    run(store.runTask(o)),
    run(store.runTask(o)),
  ]);
  assert.equal(scheduled.filter(Boolean).length, 1);
  const history = await state();
  assert.equal(history.runs.length, 1);
  assert.equal(history.runs[0].trigger, "scheduled");
  assert.equal(history.runs[0].coverage, "partial");
  assert.equal(history.deliveries.length, 1);
  const first = await run(store.claimDelivery(o));
  assert.ok(first);
  assert.deepEqual(Object.keys(first.request.payload).sort(), [
    "createdAt",
    "data",
    "id",
    "type",
  ]);
  assert.deepEqual(Object.keys(first.request.payload.data).sort(), [
    "coverage",
    "matches",
    "runId",
    "taskId",
  ]);
  assert.equal(first.request.url, url);
  assert.equal(first.request.secret, secret);
  assert.equal(await run(store.claimDelivery(o)), null);
  // A crashed sender can be replaced after expiry. The late first result cannot overwrite its result.
  await sqlRun(
    "UPDATE workspace_deliveries SET next_at=now()-interval '1 second'",
  );
  const second = await run(store.claimDelivery(o));
  assert.ok(second);
  assert.equal(second.id, first.id);
  assert.notEqual(second.lease, first.lease);
  await run(store.finishDelivery(o, first.id, first.lease, 1, 200));
  assert.equal((await state()).deliveries[0].state, "sending");
  await run(store.finishDelivery(o, second.id, second.lease, 2, 503));
  assert.equal((await state()).deliveries[0].state, "queued");
  await sqlRun(
    "UPDATE workspace_deliveries SET next_at=now()-interval '1 second'",
  );
  const third = await run(store.claimDelivery(o));
  assert.ok(third);
  await run(store.finishDelivery(o, third.id, third.lease, 3, null));
  assert.equal((await state()).deliveries[0].state, "failed");
  await run(store.retryDelivery(o, first.id));
  await demo.app.tick();
  assert.equal((await state()).deliveries[0].state, "delivered");
  await assert.rejects(run(store.retryDelivery(o, first.id)));
  const result = await demo.db.query<{ ok: boolean }>(
    "SELECT has_table_privilege('gateway_api','workspaces','SELECT') OR has_table_privilege('gateway_api','workspace_hooks','SELECT') AS ok",
  );
  assert.equal(result.rows[0].ok, false);
  const logout = await post("logout", {}, { cookie });
  assert.equal(logout.status, 200);
  assert.match(logout.headers.get("set-cookie")!, /HttpOnly; SameSite=Strict; Max-Age=0; Secure/);
  assert.equal(
    (await fetch(base + "/api/workspace/state", { headers: { cookie } }))
      .status,
    401,
  );
  assert.equal((await session()).credential, null);
});

test("manual sync and personal counts stay on the selected Gmail account after adding and removing a sibling", async t => {
  const demo = await openDashboardDemo(0, { background: false, fixtureAttention: true });
  t.after(demo.close);
  const { run, o } = demo;
  await run(disconnectMailbox("gmail"));
  const connect = async (name: string) => ({
    provider: "gmail" as const,
    accountId: await run(connectMailbox("gmail", "inbox", undefined, undefined, "indexed", undefined, undefined, name)),
  });
  const first = await connect("Personal");
  const fields = { name: "Inbox", provider: "gmail", read: "any", days: 30, cadence: "manual", enabled: true };
  const task = await run(store.saveTask(o, fields));
  const second = await connect("Billing");
  const result = () => run(store.runTask(o, task.id));
  await assert.rejects(run(store.saveTask(o, fields)), { code: "choose_mailbox" });
  await assert.rejects(run(syncMailbox("gmail")), { code: "choose_mailbox" });
  await run(syncMailbox(second));
  const rows = await run(mailboxStatus);
  assert.equal(rows.find(m => m.account_id === first.accountId)?.messages, 0);
  const total = rows.find(m => m.account_id === second.accountId)!.messages;
  assert.ok(total > 0);
  const unbound = await run(store.countTaskMatches(o.key, o.tenant, {
    ...fields, id: task.id, read_filter: "any", account_id: null,
  }));
  assert.equal(unbound.coverage, "no_mailbox");
  assert.equal((await result())?.matches, 0);
  await run(syncMailbox(first));
  assert.equal((await result())?.matches, total);
  await run(disconnectMailbox(first));
  assert.equal((await result())?.coverage, "no_mailbox");
  const sameScope = { ...fields, provider: undefined, id: task.id, name: "Old inbox" };
  await run(store.saveTask(o, sameScope));
  assert.equal((await result())?.coverage, "no_mailbox");
  await run(store.saveTask(o, { ...fields, id: task.id }));
  assert.equal((await result())?.coverage, "no_mailbox");
  await assert.rejects(run(store.saveTask(o, { ...fields, id: task.id, name: "Wrong", provider: "hotmail" })), { code: "choose_mailbox" });
  assert.equal((await run(store.workspaceState(o))).tasks.find(row => row.id === task.id)?.name, fields.name);
  await assert.rejects(run(store.saveTask(o, { ...fields, id: randomUUID() })), { code: "task_missing" });
  await assert.rejects(run(store.saveTask(o, { ...sameScope, accountId: second.accountId })), { code: "invalid_option" });
  await assert.rejects(run(store.saveTask(o, { ...fields, ...first, id: task.id })), { code: "choose_mailbox" });
  await run(store.saveTask(o, { ...fields, ...second, id: task.id }));
  assert.equal((await result())?.matches, total);
});

test("count tasks respect mailbox grants, folder pauses, read evidence and the last completed sync", async (t) => {
  const demo = await openDashboardDemo(0, { background: false });
  t.after(() => demo.close());
  const { o, run } = demo;
  const task = await run(
    store.saveTask(o, {
      name: "Unread in Outlook",
      provider: "hotmail",
      read: "unread",
      days: 7,
      cadence: "manual",
      enabled: true,
    }),
  );
  await run(store.saveTask(o, { id: task.id, name: "Still waiting", read: "unread", days: 7, cadence: "manual", enabled: true }));
  const pending = (await run(store.workspaceState(o))).tasks.find(row => row.id === task.id);
  assert.equal(pending?.provider, "hotmail");
  assert.equal(pending?.account_id, null);
  assert.equal(pending?.bind_on_connect, true);
  const result = () => run(store.runTask(o, task.id));
  assert.equal((await result())?.coverage, "no_mailbox");
  const account = await run(
    connectMailbox("hotmail", undefined, null, null, "indexed"),
  );
  const bound = (await run(store.workspaceState(o))).tasks.find(row => row.id === task.id);
  assert.equal(bound?.account_id, account);
  assert.equal(bound?.bind_on_connect, false);
  const hiddenCollection = randomUUID(),
    allowedId = randomUUID(),
    unreadOutside = randomUUID(),
    unknownId = randomUUID();
  await run(
    Effect.gen(function* () {
      const db = yield* SqlClient.SqlClient;
      const [c] = yield* db<{
        collection_id: string;
      }>`SELECT collection_id FROM mailbox_connections WHERE tenant_id=${o.tenant} AND account_id=${account}`;
      yield* db`INSERT INTO collections VALUES (${o.tenant},${account},${hiddenCollection})`;
      for (const [id, collection, read, redacted] of [
        [allowedId, c.collection_id, false, true],
        [unreadOutside, hiddenCollection, false, true],
        [unknownId, c.collection_id, null, true],
        [randomUUID(), c.collection_id, false, false],
      ] as const) {
        yield* db`INSERT INTO messages (tenant_id,account_id,id,thread_id,received_at,revision,payload,terms,is_read,projection_revision,projection_redacted)
        VALUES (${o.tenant},${account},${id},${id},now()-interval '2 hours',1,'opaque-fixture',''::tsvector,${read},1,${redacted})`;
        yield* db`INSERT INTO members VALUES (${o.tenant},${account},${collection},${id})`;
      }
      yield* db`UPDATE accounts SET synced_at=now() WHERE tenant_id=${o.tenant} AND id=${account}`;
    }),
  );
  let count = await result();
  assert.equal(count?.matches, 1);
  assert.equal(count?.coverage, "partial");
  await run(
    Effect.gen(function* () {
      const db = yield* SqlClient.SqlClient;
      yield* db`UPDATE messages SET is_read=true WHERE tenant_id=${o.tenant} AND id=${unknownId}`;
    }),
  );
  count = await result();
  assert.equal(count?.matches, 1);
  assert.equal(count?.coverage, "synced");
  await run(
    Effect.gen(function* () {
      const db = yield* SqlClient.SqlClient;
      yield* db`UPDATE accounts SET synced_at=now()-interval '2 days' WHERE tenant_id=${o.tenant} AND id=${account}`;
    }),
  );
  assert.equal((await result())?.coverage, "partial");
  await run(editMailboxFolders("hotmail", () => Effect.succeed([]), []));
  count = await result();
  assert.equal(count?.matches, 0);
  assert.equal(count?.coverage, "no_mailbox");
});
