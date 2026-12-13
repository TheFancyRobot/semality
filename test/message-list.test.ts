import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import {
  Client,
  StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import { ManagedRuntime } from "effect";
import { openEmbeddedDemo } from "../scripts/embedded-db.ts";
import { digest } from "../src/demo.ts";
import { gateway } from "../src/http.ts";
import { backfillListingProjections } from "../src/listing-projection.ts";
import { ListMessagesResult } from "../src/message-list.ts";
import { encrypt } from "../src/privacy.ts";

test("chronological REST and MCP references page only the caller's redacted mail", async (t) => {
  const { db, services } = await openEmbeddedDemo();
  const key = randomBytes(32);
  process.env.CONTENT_KEY = key.toString("hex");
  const runtime = ManagedRuntime.make(services);
  const api = gateway(runtime);
  const client = new Client({ name: "listing-check", version: "1" });
  t.after(async () => {
    await client.close();
    if (api.server.listening) await api.close();
    await db.close();
  });
  const tenant = randomUUID(),
    account = randomUUID(),
    group = randomUUID(),
    hiddenGroup = randomUUID(),
    thread = randomUUID();
  const token = randomBytes(32).toString("hex"),
    peerToken = randomBytes(32).toString("hex");
  const principal = randomUUID(),
    peer = randomUUID();
  await db.query(
    "INSERT INTO accounts (tenant_id,id,provider,synced_at,history_since) VALUES ($1,$2,'gmail','2025-11-04T00:00:00Z','2025-10-01')",
    [tenant, account],
  );
  await db.query("INSERT INTO collections VALUES ($1,$2,$3),($1,$2,$4)", [
    tenant,
    account,
    group,
    hiddenGroup,
  ]);
  await db.query("INSERT INTO principals VALUES ($1,$2,$3),($1,$4,$5)", [
    tenant,
    principal,
    digest(token),
    peer,
    digest(peerToken),
  ]);
  await db.query(
    "INSERT INTO access_grants VALUES ($1,$2,$3,$4,false),($1,$5,$3,$4,true)",
    [tenant, principal, account, group, peer],
  );
  const start = "2025-11-02T05:00:00Z",
    end = "2025-11-03T06:00:00Z";
  const at = "2025-11-02T06:30:00.";
  const add = async (
    date: string,
    isRead: boolean | null,
    redacted: boolean | undefined,
    verified: boolean,
    collection = group,
    threadId = thread,
  ) => {
    const id = randomUUID();
    const payload = encrypt(key, [tenant, account, id, 1].join("/"), {
      subject: "Fixture",
      body: "Synthetic message",
      ...(redacted !== undefined ? { redacted } : {}),
    });
    await db.query(
      "INSERT INTO messages (tenant_id,account_id,id,thread_id,received_at,revision,payload,terms,is_read,projection_revision,projection_redacted) VALUES ($1,$2,$3,$4,$5,1,$6,''::tsvector,$7,$8,$9)",
      [
        tenant,
        account,
        id,
        threadId,
        date,
        payload,
        isRead,
        verified ? 1 : null,
        verified ? redacted : null,
      ],
    );
    await db.query("INSERT INTO members VALUES ($1,$2,$3,$4)", [
      tenant,
      account,
      collection,
      id,
    ]);
    return id;
  };
  const latest = await add(at + "000003Z", false, true, true);
  const tied = await add(at + "000002Z", true, true, true);
  const alsoTied = await add(at + "000002Z", null, true, false);
  const first = await add(start, true, true, true, group, randomUUID());
  await add(end, false, true, true);
  await db.exec("SET ROLE gateway_api");
  await new Promise<void>((resolve) =>
    api.server.listen(0, "127.0.0.1", resolve),
  );
  const base = "http://127.0.0.1:" + (api.server.address() as AddressInfo).port;
  const original = globalThis.fetch;
  let egress = 0;
  t.mock.method(
    globalThis,
    "fetch",
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(
        input instanceof Request ? input.url : input.toString(),
      );
      if (url.origin !== base) {
        egress++;
        throw Error("Unexpected network request");
      }
      return original(input, init);
    },
  );
  const headers = (auth: string) => ({
    "content-type": "application/json",
    authorization: "Bearer " + auth,
  });
  await client.connect(
    new StreamableHTTPClientTransport(new URL("/mcp", base), {
      requestInit: { headers: headers(token) },
    }),
  );
  const post = (args: unknown, auth = token) =>
    fetch(base + "/v1/messages/list", {
      method: "POST",
      headers: headers(auth),
      body: JSON.stringify(args),
    });
  const parity = async (args: Record<string, unknown>) => {
    const response = await post(args);
    assert.equal(response.status, 200);
    assert.match(response.headers.get("cache-control") ?? "", /no-store/);
    const rest: typeof ListMessagesResult.Type = await response.json();
    const mcp = await client.callTool({ name: "list_emails", arguments: args });
    assert.equal(mcp.isError ?? false, false);
    assert.deepEqual(mcp.structuredContent, rest);
    return rest;
  };
  const range = { start, end },
    args = { receivedRange: range, limit: 2 };
  const baseline = await parity(args);
  const tieOrder = [tied, alsoTied].sort().reverse();
  assert.deepEqual(
    baseline.messages.map((m) => m.messageId),
    [latest, tieOrder[0]],
  );
  assert.equal(baseline.messages[0].readState, "unread");
  assert.equal(baseline.completeForScope, true);
  assert.ok(baseline.nextCursor);
  assert.doesNotMatch(
    JSON.stringify(baseline),
    /Synthetic message|Fixture|ciphertext|payload/,
  );
  assert.equal(
    (
      await fetch(base + "/v1/accounts/" + account + "/messages/" + latest, {
        headers: headers(token),
      })
    ).status,
    403,
  );
  const bookmarks = {queueCache:true,accountIds:[account],messageIds:[latest]};
  const savedKey = async (credential: string) => {
    const response = await post(bookmarks,credential);
    assert.equal(response.status,200);
    return (await response.json() as typeof ListMessagesResult.Type).messages[0]?.cacheKey;
  };
  assert.equal(await savedKey(token),undefined,"a listing grant cannot unlock a cached card");
  const peerKey = await savedKey(peerToken);
  assert.match(peerKey!,/^[a-f0-9]{64}$/);
  const cards = await fetch(base + "/v1/review/cards", {
    method:"POST",headers:{...headers(peerToken),"x-semality-queue-cache":"1"},
    body:JSON.stringify([{accountId:account,messageId:latest}]),
  });
  assert.equal(cards.status,200);
  assert.equal((await cards.json())[0].cacheKey,peerKey);
  const next = { ...args, cursor: baseline.nextCursor };
  const tail = await parity(next);
  assert.deepEqual(
    tail.messages.map((m) => m.messageId),
    [tieOrder[1], first],
  );
  assert.equal(tail.nextCursor, null);
  const combined = [...baseline.messages, ...tail.messages];
  assert.equal(
    combined.find((m) => m.messageId === alsoTied)?.readState,
    "unknown",
  );
  assert.equal(combined.find((m) => m.messageId === tied)?.readState, "read");
  await db.exec("RESET ROLE");
  await add(at + "000004Z", false, true, true, hiddenGroup);
  const raw = await add(at + "000006Z", false, false, false);
  await add(at + "000005Z", false, undefined, false);
  await add(at + "000007Z", true, false, true);
  await db.query(
    "INSERT INTO mailbox_gaps VALUES ($1,$2,$3,$4,'unsupported_message')",
    [tenant, account, hiddenGroup, randomUUID()],
  );
  await db.query("UPDATE accounts SET index_epoch=index_epoch+1 WHERE id=$1", [
    account,
  ]);
  await db.exec("SET ROLE gateway_api");
  assert.deepEqual(await parity(args), baseline);
  assert.deepEqual(await parity(next), tail);
  assert.equal((await post(next, peerToken)).status, 409);
  assert.equal((await post({ ...next, limit: 1 })).status, 409);
  assert.equal(
    (await post({ ...next, cursor: baseline.nextCursor + "0" })).status,
    409,
  );
  const byThread = await parity({
    thread: { accountId: account, threadId: thread },
    receivedRange: range,
  });
  assert.deepEqual(
    byThread.messages.map((m) => m.messageId),
    [latest, ...tieOrder],
  );
  const completeEmpty = await parity({
    receivedRange: {
      start: "2025-10-01T00:00:00Z",
      end: "2025-10-02T00:00:00Z",
    },
  });
  assert.equal(completeEmpty.completeForScope, true);
  assert.equal(completeEmpty.messages.length, 0);
  const partial = await parity({
    receivedRange: {
      start: "2025-09-01T00:00:00Z",
      end: "2025-12-01T00:00:00Z",
    },
  });
  assert.deepEqual(partial.coverage[0].reasons, [
    "history_start_limit",
    "stale_checkpoint",
  ]);
  assert.deepEqual(partial.coverage[0].completeIntervals, [
    {
      start: "2025-10-01T00:00:00.000000Z",
      end: "2025-11-04T00:00:00.000000Z",
    },
  ]);
  await db.exec("RESET ROLE");
  await db.query("UPDATE accounts SET synced_at=NULL WHERE id=$1", [account]);
  await db.query(
    "INSERT INTO mailbox_gaps VALUES ($1,$2,$3,$4,'unsupported_message')",
    [tenant, account, group, randomUUID()],
  );
  await db.exec("SET ROLE gateway_api");
  const importing = await parity(args);
  assert.equal(importing.completeForScope, false);
  assert.deepEqual(importing.coverage[0].reasons, [
    "import_in_progress",
    "messages_unavailable",
  ]);
  assert.deepEqual(importing.coverage[0].completeIntervals, []);
  assert.deepEqual(importing.messages, baseline.messages);
  await db.exec("RESET ROLE");
  await db.query(
    "UPDATE accounts SET synced_at='2025-11-04T00:00:00Z' WHERE id=$1",
    [account],
  );
  await db.query("DELETE FROM mailbox_gaps WHERE collection_id=$1", [group]);
  await db.exec("SET ROLE gateway_api");
  for (const invalid of [
    {},
    { query: "guess" },
    { receivedRange: { start: end, end: start } },
    { receivedRange: { start: "2025-02-30T00:00:00Z", end } },
    { ...args, limit: 0 },
  ]) {
    assert.equal((await post(invalid)).status, 400);
  }
  assert.equal(
    (await post({ ...args, accountIds: [randomUUID()] })).status,
    404,
  );
  assert.equal((await post(args, "bad")).status, 401);
  const spec = await fetch(base + "/openapi.json", { headers: headers(token) }).then((r) => r.json());
  const operation = spec.paths["/v1/messages/list"].post;
  assert.ok(operation.responses["200"]);
  assert.deepEqual(
    operation.requestBody.content["application/json"].schema.allOf[0].anyOf,
    [{ required: ["receivedRange"] }, { required: ["thread"] }, {required:["messageIds","accountIds","queueCache"]}],
  );
  await db.exec("RESET ROLE; SET ROLE gateway_writer");
  assert.equal(await runtime.runPromise(backfillListingProjections), 3);
  assert.equal(await runtime.runPromise(backfillListingProjections), 0);
  const proof = await db.query(
    "SELECT projection_redacted,is_read FROM messages WHERE id=$1",
    [raw],
  );
  assert.deepEqual(proof.rows, [
    { projection_redacted: false, is_read: false },
  ]);
  await db.exec("RESET ROLE; SET ROLE gateway_api");
  assert.deepEqual(await parity(args), baseline);
  await db.exec("RESET ROLE");
  await db.query("UPDATE messages SET is_read=true WHERE id=$1", [latest]);
  await db.exec("SET ROLE gateway_api");
  assert.equal((await post(next)).status, 409);
  const refreshed = await parity(args);
  assert.equal(refreshed.messages[0].readState, "read");
  await db.exec("RESET ROLE");
  const replacement = encrypt(key, [tenant, account, latest, 1].join("/"), {
    subject: "Fixture",
    body: "Raw replacement",
    redacted: false,
  });
  await db.query("UPDATE messages SET payload=$1 WHERE id=$2", [
    replacement,
    latest,
  ]);
  await db.exec("SET ROLE gateway_api");
  assert.equal(
    (await post({ ...args, cursor: refreshed.nextCursor })).status,
    409,
  );
  assert.equal(await savedKey(peerToken),undefined,"a withdrawn projection cannot unlock its cached copy");
  const remaining = await parity(args);
  assert.deepEqual(
    remaining.messages.map((m) => m.messageId),
    tieOrder,
  );
  await db.exec("RESET ROLE");
  await db.query("DELETE FROM access_grants WHERE principal_id=$1", [
    principal,
  ]);
  await db.exec("SET ROLE gateway_api");
  assert.equal(
    (await post({ ...args, cursor: remaining.nextCursor })).status,
    409,
  );
  assert.deepEqual((await parity(args)).coverage, []);
  assert.equal((await post(args, peerToken)).status, 200);
  await db.exec(
    "RESET ROLE; REVOKE INSERT ON disclosures FROM gateway_api; SET ROLE gateway_api",
  );
  assert.equal((await post(args, peerToken)).status, 500);
  assert.equal(egress, 0);
});
