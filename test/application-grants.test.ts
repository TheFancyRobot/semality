import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { Effect } from "effect";
import { openDashboardDemo } from "../scripts/dashboard-demo.ts";
import {
  connectMailbox, convertToPrivateReview, disconnectMailbox, editMailboxFolders, mailboxStatus, syncMailbox,
} from "../src/mailbox-sync.ts";
import { createWorkspace, listen, portOf } from "../src/workspace/server.ts";
import { changeApplication, applicationGrants } from "../src/workspace/applications.ts";

test("an app can select three indexed inboxes without granting access to a later sibling", async t => {
  const { run, o, close } = await openDashboardDemo(0, { background: false });
  t.after(close);
  await run(disconnectMailbox("gmail"));
  const add = (name: string) => run(connectMailbox("gmail", "inbox", undefined, undefined, "indexed", undefined, undefined, name));
  for (const name of ["First", "Second", "Third"]) await add(name);
  const accounts = (await run(mailboxStatus)).map(m => ({ id: m.account_id, version: m.share_scope_version }));
  await run(changeApplication(o, { action: "application.save", name: "Example", days: 7, readMessages: false, accounts }, Effect.void));
  await add("Fourth");
  const granted = async () => (await run(applicationGrants(o.tenant)))[0].accounts;
  assert.deepEqual(await granted(), accounts.map(m => m.id));
  await run(disconnectMailbox({ provider: "gmail", accountId: accounts[1].id }));
  assert.deepEqual(await granted(), [accounts[0].id, accounts[2].id]);
});

test("independent REST and MCP clients enforce consent, expiry, rotation and shared budgets", async (t) => {
  const { run, db, o, gatewayPort, close } = await openDashboardDemo(0, { background: false, fixtureAttention: true });
  t.after(close);
  const workspace = createWorkspace(o, run, { gatewayPort });
  await listen(workspace.server, 0);
  t.after(() => workspace.close());
  const dashboard = "http://127.0.0.1:" + portOf(workspace.server) + "/api/workspace/";
  const gateway = "http://127.0.0.1:" + gatewayPort;
  const post = (path: string, payload: unknown, cookie = "") => fetch(dashboard + path, {
    method: "POST", body: JSON.stringify(payload),
    headers: { "content-type": "application/json", "x-semality-workspace": "1", cookie },
  });
  const login = await post("session", { token: o.token });
  const cookie = login.headers.get("set-cookie")!.split(";")[0];
  const action = async (payload: unknown, expected = 200) => {
    const response = await post("actions", payload, cookie);
    const result = await response.json();
    assert.equal(response.status, expected, result.code);
    return result;
  };
  const state = () => fetch(dashboard + "state", { headers: { cookie } }).then(r => r.json());
  const rest = (credential: string, path: string, body?: unknown) => fetch(gateway + path, {
    method: body === undefined ? "GET" : "POST", body: JSON.stringify(body),
    headers: { authorization: "Bearer " + credential, "content-type": "application/json" },
  });
  const connect = async (credential: string) => {
    const client = new Client({ name: "test", version: "1" });
    await client.connect(new StreamableHTTPClientTransport(new URL(gateway + "/mcp"), {
      requestInit: { headers: { authorization: "Bearer " + credential } },
    }));
    t.after(() => client.close());
    return client;
  };
  const scopes = async () => (await run(mailboxStatus)).map(m => ({ id: m.account_id, version: m.share_scope_version }));
  const fields = { action: "application.save", name: "Reader", days: 7, readMessages: false, accounts: await scopes() };
  assert.equal((await post("actions", fields)).status, 401);
  await action(fields, 409); // Private review storage is never delegable.
  await run(disconnectMailbox("gmail"));
  await run(connectMailbox("gmail", undefined, ["INBOX"], undefined, "indexed"));
  await run(syncMailbox("gmail"));
  await run(connectMailbox("hotmail", undefined, ["INBOX"], undefined, "indexed"));
  const [gmail, outlook] = await scopes();
  fields.accounts = [gmail];
  await action({ ...fields, days: 0 }, 400);
  await action({ ...fields, days: 366 }, 400);
  await action({ ...fields, tenant: randomUUID() }, 400);
  await action({ ...fields, accounts: [gmail, gmail] }, 409);
  await action({ ...fields, accounts: [{ ...gmail, id: randomUUID() }] }, 409);
  const uppercase = { ...gmail, id: gmail.id.toUpperCase() };
  await action({ ...fields, accounts: [gmail, uppercase] }, 409);
  const first = await action({ ...fields, accounts: [uppercase] });
  assert.match(first.credential, /^app_[a-f0-9]{64}$/);
  await action({ ...fields, name: " reader " }, 409);
  const initial = await state();
  assert.deepEqual(initial.applications[0].accounts, [gmail.id]);
  assert.ok(!JSON.stringify(initial).includes(first.credential));
  assert.equal((await post("session", { token: first.credential })).status, 401);
  const query = { query: "studio", mode: "keyword", limit: 1 };
  const search = (bearer: string, extra = {}) => rest(bearer, "/v1/search", { ...query, ...extra });
  const page = await (await search(first.credential)).json();
  assert.ok(page.nextCursor, page.code);
  assert.deepEqual(page.coverage.map((x: { accountId: string }) => x.accountId), [gmail.id]);
  assert.equal((await search(first.credential, { accountIds: [outlook.id] })).status, 404);
  const { accountId, messageId } = page.hits[0];
  const path = "/v1/accounts/" + accountId + "/messages/" + messageId;
  assert.equal((await rest(first.credential, path)).status, 403);
  const limited = await connect(first.credential);
  assert.equal((await limited.listTools()).tools.some(tool => tool.name === "get_email"), false);
  assert.deepEqual((await limited.callTool({ name: "search_emails", arguments: query })).structuredContent, page);
  const list = { receivedRange: { start: "2020-01-01T00:00:00Z", end: "2099-01-01T00:00:00Z" }, limit: 1 };
  const listing = await (await rest(first.credential, "/v1/messages/list", list)).json();
  assert.ok(listing.nextCursor, listing.code);
  const replacement = { ...fields, client: { id: first.id, version: 1 }, readMessages: true };
  const { credential } = await action(replacement);
  assert.notEqual(credential, first.credential);
  await action(replacement, 409);
  assert.equal((await search(first.credential)).status, 401);
  assert.equal((await search(credential, { cursor: page.nextCursor })).status, 409);
  assert.equal((await rest(credential, "/v1/messages/list", { ...list, cursor: listing.nextCursor })).status, 409);
  const reader = await connect(credential);
  const message = await (await rest(credential, path)).json();
  assert.match(message.citation.url, /^https:\/\/mail\.google\.com\/mail\/#all\/\d+$/);
  assert.deepEqual((await reader.callTool({ name: "get_email", arguments: { accountId, messageId } })).structuredContent, message);
  for (const [endpoint, body] of [
    [path + "?projection=redacted"], ["/v1/review/key"], ["/v1/review/items/" + accountId + "/" + messageId],
    ["/v1/review/cards", {}], ["/v1/messages/list", { ...list, queueCache: true }],
  ] as const) assert.equal((await rest(credential, endpoint, body)).status, 403);
  const both = await action({ ...fields, name: "Assistant", accounts: [gmail, outlook] });
  const adjust = (values: string) => db.exec("RESET ROLE; UPDATE application_clients SET " + values + " WHERE name='Assistant'; SET ROLE gateway_api");
  await adjust("calls=59");
  const assistant = await connect(both.credential);
  assert.ok((await assistant.callTool({ name: "search_emails", arguments: query })).structuredContent);
  const limitedResponse = await search(both.credential);
  assert.equal(limitedResponse.status, 429);
  assert.equal(limitedResponse.headers.get("retry-after"), "60");
  await adjust("calls=0,bytes=4194303");
  assert.equal((await assistant.callTool({ name: "search_emails", arguments: query })).isError, true);
  await adjust("budget_start=now()-interval '2 minutes'");
  assert.equal((await search(both.credential)).status, 200);
  await adjust("expires_at=now()-interval '1 second'");
  assert.equal((await search(both.credential)).status, 401);
  await adjust("expires_at=now()+interval '1 hour'");

  const started = Promise.withResolvers<void>(), finish = Promise.withResolvers<void>();
  const original = globalThis.fetch;
  t.after(() => { globalThis.fetch = original; finish.resolve(); });
  let holdResponse = false, modelCalls = 0;
  globalThis.fetch = async (input, init) => {
    if (new URL(input instanceof Request ? input.url : input).pathname === "/v1/chat/completions") {
      modelCalls++;
      if (holdResponse) {
        started.resolve();
        await finish.promise;
      }
      return Response.json({ choices: [{ message: { content: '{"findings":[]}' } }] });
    }
    return original(input, init);
  };
  // Expire the caller when its authorized source read commits, before the model request.
  await db.exec(`RESET ROLE;
    CREATE FUNCTION expire_after_read() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER AS $$
    BEGIN
      UPDATE application_clients SET expires_at=now() WHERE (tenant_id,id)=(NEW.tenant_id,NEW.principal_id);
      RETURN NULL;
    END $$;
    CREATE TRIGGER expire_after_read AFTER INSERT ON disclosures FOR EACH ROW
      WHEN (NEW.operation='messages.read') EXECUTE FUNCTION expire_after_read();
    SET ROLE gateway_api`);
  const renew = () => db.exec("RESET ROLE; UPDATE application_clients SET expires_at=now()+interval '1 hour' WHERE name='Reader'; SET ROLE gateway_api");
  assert.equal((await rest(credential, "/v1/classify", { accountId, messageId, method: "llm" })).status, 401);
  await renew();
  const classify = () => reader.callTool({ name: "classify_email", arguments: { accountId, messageId, method: "auto" } });
  const expired = await classify();
  assert.equal(expired.isError, true);
  assert.deepEqual(expired.content, [{ type: "text", text: "unauthorized" }]);
  assert.equal(modelCalls, 0);
  await db.exec("RESET ROLE; DROP TRIGGER expire_after_read ON disclosures; DROP FUNCTION expire_after_read(); SET ROLE gateway_api");
  await renew();
  await db.exec("RESET ROLE; REVOKE EXECUTE ON FUNCTION public.lock_inference_settings() FROM gateway_api; SET ROLE gateway_api");
  const unchecked = await classify();
  assert.equal(unchecked.isError, true);
  assert.deepEqual(unchecked.content, [{ type: "text", text: "inference_check_unavailable" }]);
  assert.equal(modelCalls, 0);
  await db.exec("RESET ROLE; GRANT EXECUTE ON FUNCTION public.lock_inference_settings() TO gateway_api; SET ROLE gateway_api");
  const renewed = await classify();
  assert.ok(!renewed.isError);
  assert.partialDeepStrictEqual(renewed.structuredContent, { source: "rules+model" });
  assert.equal(modelCalls, 1);
  assert.equal((await rest(credential, "/v1/classify", { accountId, messageId, method: "llm" })).status, 200);
  assert.equal(modelCalls, 2);
  holdResponse = true;
  const pending = rest(credential, "/v1/classify", { accountId, messageId, method: "llm" });
  assert.equal(await Promise.race([started.promise, pending.then(r => r.status)]), undefined);
  await action({ action: "application.revoke", client: { id: first.id, version: 2 } });
  finish.resolve();
  assert.equal((await pending).status, 401);
  assert.equal(modelCalls, 3);
  assert.equal((await rest(credential, path)).status, 401);
  assert.equal((await search(both.credential)).status, 200);
  await run(editMailboxFolders("gmail", () => Effect.succeed([]), []));
  const narrowed = (await state()).applications[0];
  assert.deepEqual(narrowed.accounts, [outlook.id]);
  assert.equal(narrowed.version, 2);
  assert.equal((await search(both.credential, { accountIds: [gmail.id] })).status, 404);
  await action(fields, 409);
  await action({ ...fields, accounts: [(await scopes())[0]] }, 409);
  await run(convertToPrivateReview("hotmail"));
  assert.equal((await search(both.credential)).status, 401);
  await db.exec("RESET ROLE");
  const events = await db.query<{ operation: string }>("SELECT operation FROM application_events ORDER BY recorded_at,version");
  assert.deepEqual(events.rows.map(e => e.operation), ["issue", "replace", "issue", "revoke", "withdraw", "withdraw"]);
  assert.ok((await db.query("SELECT * FROM disclosures WHERE principal_id=$1", [first.id])).rows.length > 0);
});
