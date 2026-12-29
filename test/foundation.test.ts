import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import { openEmbeddedDemo } from "../scripts/embedded-db.ts";
import {
  Client,
  StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import { Effect, ManagedRuntime } from "effect";
import { seed, fixture } from "../src/demo.ts";
import { gateway } from "../src/http.ts";
import { sanitize, encrypt, decrypt } from "../src/privacy.ts";
import { detector } from "./fixtures/privacy-detector.ts";

test("sanitization precedes authenticated encryption; ciphertext is bound to the message", () => {
  const key = randomBytes(32);
  const payload = {
    subject: "receipt",
    body: sanitize("Dana Example dana@example.test code 123456\n> private", [
      "Dana Example",
    ]),
  };
  assert.equal(payload.body, "[PERSON] [EMAIL] [SECRET]");
  const box = encrypt(key, "tenant/message", payload);
  assert.deepEqual(decrypt(key, "tenant/message", box), payload);
  assert.throws(() => decrypt(key, "other/message", box));
});

test("local PostgreSQL retrieval, REST/MCP parity, private reply exclusion and revocation", async (t) => {
  let detectorDown = false;
  const person = "Morgan Example";
  const { requested: analyzed } = await detector(t, (text) => {
    if (detectorDown) return new Response(null, { status: 503 });
    const offset = text.indexOf(person);
    if (offset < 0) return [];
    const start = Array.from(text.slice(0, offset)).length;
    return [{ start, end: start + person.length, entity_type: "PERSON", score: 1 }];
  });
  const { db, services } = await openEmbeddedDemo();
  t.after(() => db.close());
  const token = randomBytes(32).toString("hex");
  process.env.DEMO_TOKEN = token;
  process.env.CONTENT_KEY = randomBytes(32).toString("hex");
  const originalFetch = globalThis.fetch;
  process.env.CLASSIFIER_MODE = "auto";
  process.env.CLASSIFIER_PROVIDER = "ollama";
  const classificationStarted = Promise.withResolvers<void>();
  const releaseClassification = Promise.withResolvers<void>();
  t.after(() => releaseClassification.resolve());
  let externalAttempts = 0;
  let inferenceDown = false;
  let rotateOnSplit = false;
  const modelInputs: string[] = [];
  // Fail any provider egress. Set REAL_MODEL=1 to run the same assertions against local Ollama.
  globalThis.fetch = async (input, init) => {
    const url = new URL(
      input instanceof Request ? input.url : input.toString(),
    );
    if (url.hostname !== "127.0.0.1") {
      externalAttempts++;
      throw Error("nonlocal network disabled");
    }
    if (url.pathname === "/v1/embeddings") {
      if (inferenceDown) return new Response(null, { status: 503 });
      const text: string = JSON.parse(String(init?.body)).input;
      modelInputs.push(text);
      if (rotateOnSplit) {
        rotateOnSplit = false;
        await db.exec("RESET ROLE");
        await db.query("UPDATE principals SET token_hash=$1 WHERE (tenant_id,id)=($2,$3)",
          ["0".repeat(64), fixture.tenant, fixture.principal]);
        await db.exec("SET ROLE gateway_api");
        return new Response(null, { status: 413 });
      }
      assert.doesNotMatch(text, /dana@example|123456|Dana Example/i);
      if (process.env.REAL_MODEL !== "1") {
        const numbers = Array(384).fill(0);
        numbers[/bicycle|chainring/i.test(text) ? 0 : 1] = 1;
        return Response.json({ data: [{ embedding: numbers }] });
      }
    }
    if (url.pathname === "/v1/chat/completions") {
      classificationStarted.resolve();
      await releaseClassification.promise;
      return Response.json({ choices: [{ message: { content: '{"findings":[]}' } }] });
    }
    return originalFetch(input, init);
  };
  t.after(() => {
    globalThis.fetch = originalFetch;
  });
  await db.exec("SET ROLE gateway_writer");
  const seeded = await Effect.runPromise(Effect.provide(seed, services));
  assert.deepEqual(seeded, { imported: 3, embedded: 3 });
  await db.exec("RESET ROLE");
  const storage = await db.query<{ payload: string; terms: string }>(
    "SELECT payload,terms::text FROM messages WHERE id=$1",
    [fixture.receipt],
  );
  assert.doesNotMatch(storage.rows[0].terms, /dana|example|123456|medical/i);
  assert.doesNotMatch(storage.rows[0].payload, /chainring|dana|123456/i);
  // Duplicate the visible source identity in a second tenant. Even its account ID must stay hidden.
  const otherTenant = randomUUID();
  const otherAccount = randomUUID();
  await db.query(
    "INSERT INTO accounts SELECT $1,$2,provider,synced_at FROM accounts LIMIT 1",
    [otherTenant, otherAccount],
  );
  await db.query(
    "INSERT INTO messages SELECT $1,$2,id,thread_id,received_at,revision,payload,terms,embedding,model FROM messages WHERE id=$3",
    [otherTenant, otherAccount, fixture.receipt],
  );
  await db.exec("SET ROLE gateway_api");
  const app = gateway(ManagedRuntime.make(services));
  await new Promise<void>((resolve) =>
    app.server.listen(0, "127.0.0.1", resolve),
  );
  t.after(() => app.close());
  const base = "http://127.0.0.1:" + (app.server.address() as AddressInfo).port;
  const headers = {
    authorization: "Bearer " + token,
    "content-type": "application/json",
  };
  const rest = (args: unknown, auth = headers) =>
    fetch(base + "/v1/search", {
      method: "POST",
      headers: auth,
      body: JSON.stringify(args),
    });
  for (const auth of [{}, { authorization: "Bearer invalid" }, { authorization: "Bearer " + "0".repeat(64) }]) {
    const response = await fetch(base + "/openapi.json", { headers: auth as Record<string, string> });
    assert.equal(response.status, 401);
    assert.equal((await response.json()).code, "unauthorized");
  }
  const contract = await fetch(base + "/openapi.json", { headers });
  assert.equal(contract.headers.get("cache-control"), "private, no-store");
  const spec = await contract.json();
  assert.deepEqual(await fetch(base + "/review/session").then((r) => r.json()), { sample: false });
  assert.equal(spec.info.title, "Semality synthetic foundation");
  assert.ok(
    spec.paths["/v1/search"].post.requestBody.content["application/json"].schema
      .properties.mode,
  );
  const client = new Client({ name: "foundation-test", version: "1" });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(base + "/mcp"), {
      requestInit: { headers },
    }),
  );
  t.after(() => client.close());
  assert.equal(client.getServerVersion()?.name, "semality");
  assert.ok(
    (await client.listTools()).tools.some(
      (tool) => tool.name === "search_emails",
    ),
  );
  const detail = (
    messageId: string,
    accountId = fixture.account,
    auth = headers,
  ) =>
    fetch(base + "/v1/accounts/" + accountId + "/messages/" + messageId, {
      headers: auth,
    });
  const argsForRead = {
    accountId: fixture.account,
    messageId: fixture.receipt,
  };
  const readTool = () =>
    client.callTool({ name: "get_email", arguments: argsForRead });
  assert.ok(spec.paths["/v1/accounts/{accountId}/messages/{messageId}"].get);
  assert.ok(
    (await client.listTools()).tools.some((t) => t.name === "get_email"),
  );
  inferenceDown = true;
  const detailResponse = await detail(fixture.receipt);
  assert.equal(detailResponse.status, 200);
  assert.match(detailResponse.headers.get("cache-control") ?? "", /no-store/);
  const message = await detailResponse.json();
  assert.equal(message.subject, "Workshop receipt");
  assert.match(message.body, /chainring/i);
  assert.doesNotMatch(
    JSON.stringify(message),
    /dana|example.test|123456|Juniper|embedding|payload/i,
  );
  assert.deepEqual((await readTool()).structuredContent, message);
  const classify = (messageId: string, method: string) =>
    fetch(base + "/v1/classify", {
      method: "POST",
      headers,
      body: JSON.stringify({ ...argsForRead, messageId, method }),
    });
  const classification = await (
    await classify(fixture.receipt, "regex")
  ).json();
  assert.deepEqual(classification, {
    labels: [],
    source: "regex",
    addressRulesComplete: true,
    provenance: { source: "message", projection: "redacted" },
  });
  const classificationTool = await client.callTool({
    name: "classify_email",
    arguments: { ...argsForRead, method: "regex" },
  });
  assert.deepEqual(classificationTool.structuredContent, classification);
  assert.equal((await classify(fixture.privateReply, "regex")).status, 404);
  assert.equal((await classify(fixture.receipt, "unknown")).status, 400);
  assert.equal(
    (
      await detail(fixture.receipt, fixture.account, {
        ...headers,
        authorization: "Bearer invalid",
      })
    ).status,
    401,
  );
  for (const response of [
    await detail(fixture.privateReply),
    await detail(randomUUID()),
    await detail(fixture.receipt, otherAccount),
  ]) {
    assert.equal(response.status, 404);
    assert.equal((await response.json()).code, "message_unavailable");
  }
  inferenceDown = false;
  // The local keyword index contains only a placeholder for this address.
  const addressQuery = "dana@example.test";
  const previousCalls = modelInputs.length;
  const previousAnalyses = analyzed.length;
  assert.deepEqual(
    (await (await rest({ query: addressQuery, mode: "keyword" })).json()).hits,
    [],
  );
  assert.equal(analyzed.length, previousAnalyses);
  const question = "how much did I spend on bicycle parts?";
  await db.exec("RESET ROLE; REVOKE EXECUTE ON FUNCTION public.lock_inference_settings() FROM gateway_api; SET ROLE gateway_api");
  const unchecked = await rest({ query: question, mode: "hybrid" });
  assert.equal(unchecked.status, 503);
  assert.equal((await unchecked.json()).code, "inference_check_unavailable");
  assert.equal(modelInputs.length, previousCalls);
  await db.exec("RESET ROLE; GRANT EXECUTE ON FUNCTION public.lock_inference_settings() TO gateway_api; SET ROLE gateway_api");
  const generic = await (
    await rest({ query: question, mode: "semantic" })
  ).json();
  assert.deepEqual(generic.appliedCategories, []);
  for (const query of [addressQuery, person, `"${person}", ${addressQuery}!`]) {
    const hybrid = { query, mode: "hybrid" };
    const response = await rest(hybrid);
    assert.equal(response.status, 200);
    const hits = await response.json();
    assert.equal(hits.completeForRequestedMode, false);
    assert.equal(hits.coverage[0].effectiveMode, "keyword");
    assert.deepEqual(hits.coverage[0].reasons, ["semantic_query_redacted"]);
    assert.deepEqual(hits.hits, []);
    assert.deepEqual((await client.callTool({ name: "search_emails", arguments: hybrid })).structuredContent, hits);
    const semantic = { query, mode: "semantic" };
    const error = await rest(semantic);
    assert.equal(error.status, 422);
    assert.equal((await error.json()).code, "semantic_query_redacted");
    const tool = await client.callTool({ name: "search_emails", arguments: semantic });
    assert.equal(tool.isError, true);
    assert.deepEqual(tool.content, [{ type: "text", text: "semantic_query_redacted" }]);
  }
  assert.equal((await rest({ query: person, mode: "semantic", accountIds: [fixture.other] })).status, 404);
  assert.deepEqual(modelInputs.slice(previousCalls), [question]);
  assert.ok(spec.paths["/v1/search"].post.responses["422"]);
  const sensitive = { mode: "hybrid", query: `🚲 chainring for ${person}; password: CanaryPassphrase` };
  const redacted = "🚲 chainring for [PERSON]; [SECRET]";
  const safeResult = await rest(sensitive);
  assert.equal(safeResult.status, 200);
  assert.deepEqual(
    (await client.callTool({ name: "search_emails", arguments: sensitive })).structuredContent,
    await safeResult.json(),
  );
  assert.deepEqual(modelInputs.slice(-2), [redacted, redacted]);
  assert.ok(analyzed.slice(-2).every((input) => input.includes(person) && !input.includes("CanaryPassphrase")));
  assert.equal(
    (await rest({ query: "bad\0query", mode: "keyword" })).status,
    400,
  );

  // A read grant for a different collection in the same account cannot upgrade a search grant.
  const emptyCollection = randomUUID();
  await db.exec("RESET ROLE; UPDATE access_grants SET read_messages=false");
  await db.query("INSERT INTO collections VALUES ($1,$2,$3)", [
    fixture.tenant,
    fixture.account,
    emptyCollection,
  ]);
  await db.query("INSERT INTO access_grants VALUES ($1,$2,$3,$4,true)", [
    fixture.tenant,
    fixture.principal,
    fixture.account,
    emptyCollection,
  ]);
  await db.exec("SET ROLE gateway_api");
  assert.equal((await detail(fixture.receipt)).status, 404);
  assert.equal((await readTool()).isError, true);
  await db.exec(
    "RESET ROLE; UPDATE access_grants SET read_messages=false; SET ROLE gateway_api",
  );
  assert.equal((await detail(fixture.receipt)).status, 403);
  assert.equal((await classify(fixture.receipt, "regex")).status, 403);
  assert.ok(
    !(await client.listTools()).tools.some((t) => t.name === "get_email"),
  );
  await assert.rejects(readTool(), /Tool get_email not found/);
  // A disclosure must commit its audit record before any content is returned.
  await db.exec(
    "RESET ROLE; UPDATE access_grants SET read_messages=true; REVOKE INSERT ON disclosures FROM gateway_api; SET ROLE gateway_api",
  );
  assert.equal((await detail(fixture.receipt)).status, 500);
  await db.exec(
    "RESET ROLE; GRANT INSERT ON disclosures TO gateway_api; SET ROLE gateway_api",
  );
  for (const mode of ["keyword", "semantic", "hybrid"]) {
    const args = {
      query: mode === "keyword" ? "chainring" : "bicycle parts",
      mode,
    };
    const res = await rest(args);
    assert.equal(res.status, 200);
    const result = await res.json();
    assert.equal(result.hits[0].messageId, fixture.receipt);
    assert.deepEqual(
      result.coverage.map((entry: { accountId: string }) => entry.accountId),
      [fixture.account],
    );
    assert.ok(
      result.hits.every(
        (h: { messageId: string }) => h.messageId !== fixture.privateReply,
      ),
    );
    const tool = await client.callTool({
      name: "search_emails",
      arguments: args,
    });
    assert.deepEqual(tool.structuredContent, result);
    assert.doesNotMatch(JSON.stringify(result), /dana@example|123456|Juniper/i);
  }
  assert.equal(
    (await rest({ query: "clinic", mode: "keyword" }).then((r) => r.json()))
      .hits.length,
    0,
  );
  assert.equal(
    (
      await rest({
        query: "test",
        mode: "keyword",
        accountIds: [fixture.other],
      })
    ).status,
    404,
  );
  assert.equal(
    (await rest({ query: "test", mode: "keyword", tenantId: fixture.tenant }))
      .status,
    400,
  );
  assert.equal(
    (await rest({}, { ...headers, authorization: "Bearer invalid" })).status,
    401,
  );
  detectorDown = true;
  const beforeOutage = modelInputs.length;
  const fallback = { query: "chainring", mode: "hybrid" };
  const fallbackResult = await rest(fallback).then((r) => r.json());
  assert.equal(fallbackResult.hits[0].messageId, fixture.receipt);
  assert.equal(fallbackResult.coverage[0].effectiveMode, "keyword");
  assert.ok(fallbackResult.coverage[0].reasons.includes("semantic_index_unavailable"));
  assert.deepEqual(
    (await client.callTool({ name: "search_emails", arguments: fallback })).structuredContent,
    fallbackResult,
  );
  assert.equal((await rest({ ...fallback, mode: "semantic" })).status, 503);
  assert.equal(modelInputs.length, beforeOutage);
  detectorDown = false;
  inferenceDown = true;
  const degraded = await rest({ query: "chainring", mode: "hybrid" }).then(
    (r) => r.json(),
  );
  assert.equal(degraded.hits[0].messageId, fixture.receipt);
  assert.equal(degraded.coverage[0].effectiveMode, "keyword");
  assert.equal(
    (await rest({ query: "chainring", mode: "semantic" })).status,
    503,
  );
  inferenceDown = false;
  await db.exec("RESET ROLE");
  const oldVector = (
    await db.query<{ vec: string; model: string }>(
      "SELECT embedding::text AS vec,model FROM messages WHERE tenant_id=$1 AND id=$2",
      [fixture.tenant, fixture.other],
    )
  ).rows[0];
  await db.query(
    "UPDATE messages SET embedding=NULL,model=NULL WHERE tenant_id=$1 AND id=$2",
    [fixture.tenant, fixture.other],
  );
  await db.exec("SET ROLE gateway_api");
  const partial = await rest({ mode: "semantic", query: "bicycle parts" }).then(
    (r) => r.json(),
  );
  assert.equal(partial.hits[0].messageId, fixture.receipt);
  assert.deepEqual(partial.coverage[0].reasons, ["semantic_index_partial"]);
  assert.equal(partial.completeForRequestedMode, false);
  await db.exec("RESET ROLE");
  await db.query(
    "UPDATE messages SET embedding=$1::vector,model=$2 WHERE tenant_id=$3 AND id=$4",
    [oldVector.vec, oldVector.model, fixture.tenant, fixture.other],
  );
  const indexState = () => db.query(
    "SELECT id, synced_at, (SELECT count(*) FROM embedding_jobs) AS jobs FROM accounts ORDER BY id",
  ).then((r) => r.rows);
  const imported = await indexState();
  await db.exec("SET ROLE gateway_api");
  const offlineSearch = async (args: Record<string, unknown>) => {
    const response = await rest(args);
    assert.equal(response.status, 200);
    const result = await response.json();
    const tool = await client.callTool({ name: "search_emails", arguments: args });
    assert.deepEqual(tool.structuredContent, result);
    return result;
  };
  for (const mode of ["keyword", "semantic", "hybrid"]) {
    const args = {
      query: "workshop", mode, limit: 1,
      receivedRange: { start: "2025-09-08T00:00:00Z", end: "2099-01-01T00:00:00Z" },
    };
    const first = await offlineSearch(args);
    assert.ok(first.nextCursor);
    const last = await offlineSearch({ ...args, cursor: first.nextCursor });
    assert.equal(last.nextCursor, null);
    for (const result of [first, last]) {
      assert.equal(result.hits.length, 1);
      assert.equal(result.coverage[0].effectiveMode, mode);
      assert.deepEqual(result.coverage[0].reasons, ["stale_checkpoint"]);
      assert.equal(result.completeForRequestedMode, false);
    }
    assert.deepEqual(new Set([first.hits[0].messageId, last.hits[0].messageId]),
      new Set([fixture.receipt, fixture.other]));
    const miss = await offlineSearch({
      ...args, receivedRange: { start: "2010-01-01T00:00:00Z", end: "2010-01-02T00:00:00Z" },
    });
    assert.deepEqual(miss.hits, []);
    assert.equal(miss.nextCursor, null);
    assert.equal(miss.completeForRequestedMode, true);
    assert.equal(miss.coverage[0].effectiveMode, mode);
  }
  await db.exec("RESET ROLE");
  assert.deepEqual(await indexState(), imported);
  await db.exec("SET ROLE gateway_api");
  const page = { query: "bicycle parts", mode: "hybrid", limit: 1 };
  const first = await rest(page).then((r) => r.json());
  assert.ok(first.nextCursor);
  const next = await rest({ ...page, cursor: first.nextCursor }).then((r) =>
    r.json(),
  );
  assert.equal(next.hits[0].messageId, fixture.other);
  const pendingClassification = classify(fixture.receipt, "llm");
  const firstEvent = await Promise.race([classificationStarted.promise, pendingClassification]);
  assert.equal(firstEvent, undefined, "The request must reach the model before revocation");
  await db.exec("RESET ROLE; DELETE FROM access_grants; SET ROLE gateway_api");
  releaseClassification.resolve();
  assert.equal((await pendingClassification).status, 403);
  assert.equal((await rest({ ...page, cursor: first.nextCursor })).status, 409);
  const args = { query: "chainring", mode: "keyword" };
  const after = await rest(args).then((r) => r.json());
  assert.deepEqual(after.hits, []);
  assert.deepEqual(after.coverage, []);
  assert.deepEqual(
    (await client.callTool({ name: "search_emails", arguments: args }))
      .structuredContent,
    after,
  );
  await db.exec("RESET ROLE");
  const audit = await db.query("SELECT id FROM disclosures");
  assert.ok(audit.rows.length >= 8);
  assert.equal(
    (
      await db.query(
        "SELECT id FROM disclosures WHERE operation='messages.read'",
      )
    ).rows.length,
    5,
  );
  await db.exec("SET ROLE gateway_api");
  rotateOnSplit = true;
  const beforeSplit = modelInputs.length;
  assert.equal((await rest(page)).status, 401);
  assert.equal(modelInputs.length, beforeSplit + 1);
  const revoked = await fetch(base + "/openapi.json", { headers });
  assert.equal(revoked.status, 401);
  assert.equal((await revoked.json()).code, "unauthorized");
  assert.equal(externalAttempts, 0);
});
