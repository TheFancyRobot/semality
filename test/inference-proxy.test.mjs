import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { test } from "node:test";
import { ConfigProvider, Effect } from "effect";
import { inferenceProxy } from "../scripts/inference-proxy.mjs";
import { classifyAttention } from "../src/attention.ts";
import { inferenceBackend, requestEmbedding } from "../src/inference.ts";
import { BillSelector } from "../src/tasks/bills-report.ts";
import { summarize } from "../src/tasks/summarize.ts";
import { detector } from "./fixtures/privacy-detector.ts";
import { failure } from "../src/errors.ts";

async function listen(t, server) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise((done) => server.close(done)));
  return `http://127.0.0.1:${server.address().port}`;
}

test("only authenticated local inference crosses the proxy", async (t) => {
  let available = true;
  const privacy = await detector(t, () => available ? [] : new Response(null, { status: 503 }));
  const seen = [];
  let billRequests = 0;
  const upstream = await listen(t, createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    seen.push({ path: request.url, auth: request.headers.authorization });
    const body = JSON.parse(Buffer.concat(chunks));
    if (body.model === "bills") {
      billRequests++;
      assert.match(JSON.stringify(body.messages), /Find bills for \[EMAIL\]/);
      assert.doesNotMatch(JSON.stringify(body.messages), /example\.org|674829/);
    }
    let data;
    if (request.url === "/v1/embeddings") data = { data: [{ embedding: [1, 0] }] };
    else if (request.url === "/api/chat") data = { message: { content: JSON.stringify({
      kind: "information", evidence: 0, reason: "An update", headline: "", condition: "", timing: "",
    }) } };
    else {
      const verdict = body.model === "bills" ? { bills: [] } : { points: [{ role: "update", passage: 0 }] };
      data = { choices: [{ message: { content: JSON.stringify(verdict) } }] };
    }
    response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(data));
  }));
  const token = randomBytes(32).toString("hex");
  const origin = await listen(t, inferenceProxy({ token, models: new Set(["review", "summary", "embed", "bills"]), upstream }));
  const headers = { authorization: `Bearer ${token}`, "content-type": "application/json" };
  const post = (path, body, options = headers) => fetch(origin + path, { method: "POST", headers: options, body: JSON.stringify(body) });
  assert.equal((await post("/api/chat", { model: "review" }, { "content-type": "application/json" })).status, 401);
  assert.equal((await post("/api/delete", {}, headers)).status, 404);
  assert.equal((await post("/api/chat?x=1", { model: "review" })).status, 404);
  assert.equal((await post("/api/chat", { model: "unapproved" })).status, 403);
  assert.equal((await post("/api/chat", { model: "review", message: "x".repeat(520 * 1024) })).status, 413);
  assert.deepEqual(seen, []);

  const vars = { INFERENCE_PROXY_ORIGIN: origin, INFERENCE_PROXY_TOKEN: token, SUMMARY_MODEL: "summary", REPORT_MODEL: "bills" };
  const saved = Object.fromEntries(Object.keys(vars).map((name) => [name, process.env[name]]));
  Object.assign(process.env, vars);
  const originalEndpoint = process.env.ACTION_ITEMS_URL;
  delete process.env.ACTION_ITEMS_URL;
  t.after(() => {
    for (const [name, value] of Object.entries({ ...saved, ACTION_ITEMS_URL: originalEndpoint })) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });
  const email = { subject: "Synthetic status", body: "The fixture is ready.", receivedAt: "2026-12-09T12:00:00Z", messageId: "fixture" };
  assert.equal((await Effect.runPromise(classifyAttention(email, "review"))).kind, "information");
  assert.equal((await Effect.runPromise(summarize("message", [email]))).points.length, 1);
  let checks = 0;
  const report = () => Effect.runPromise(Effect.flatMap(BillSelector, (select) =>
    select("find", "Find bills for someone@example.org. Verification code 674829",
      { week: { monday: "2026-12-07", sunday: "2026-12-13" } },
      Array(5).fill({ subject: email.subject, text: email.body, receivedAt: email.receivedAt }),
      [], Effect.suspend(() => ++checks === 1 ? Effect.void : failure(409, "report_grant_changed")))));
  await assert.rejects(report(), { code: "report_grant_changed" });
  assert.equal(checks, 2);
  assert.equal(billRequests, 1);
  available = false;
  await assert.rejects(report(), { code: "local_privacy_analysis_failed" });
  assert.equal(checks, 2);
  assert.equal(billRequests, 1);
  assert.doesNotMatch(privacy.requested.join(" "), /example\.org|674829/);
  const loadEmbedding = (extra = {}) => Effect.runPromise(inferenceBackend("EMBEDDING").pipe(Effect.provideService(
    ConfigProvider.ConfigProvider, ConfigProvider.fromUnknown({ ...vars, EMBEDDING_MODEL: "embed", ...extra }),
  )));
  await assert.rejects(loadEmbedding({ EMBEDDING_URL: upstream + "/v1/embeddings" }), { code: "invalid_inference_endpoint" });
  assert.deepEqual(await requestEmbedding(await loadEmbedding(), email.body, "document", undefined, new AbortController().signal), [1, 0]);
  assert.deepEqual(seen, ["/api/chat", "/v1/chat/completions", "/v1/chat/completions", "/v1/embeddings"]
    .map((path) => ({ path, auth: undefined })));
});
