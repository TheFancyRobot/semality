import assert from "node:assert/strict";
import { test } from "node:test";
import { randomBytes } from "node:crypto";
import { ConfigProvider, Effect, Layer, ManagedRuntime } from "effect";
import { PgliteClient } from "@effect/sql-pglite";
import { Classifier } from "../src/classifier.ts";
import { Content, currentContent, failure, withInferenceCheck } from "../src/services.ts";
import { seal } from "../src/privacy.ts";
import { providerModels } from "../src/inference/model-catalog.ts";
import { writeConnection } from "../src/inference/system-provider.ts";
import { Attention } from "../src/attention.ts";
import { summarize } from "../src/tasks/summarize.ts";
import { assessConversation } from "../src/thread-attention.ts";
import { BillSelector } from "../src/tasks/bills-report.ts";
import { reportCalendar, reportTemplate } from "../src/tasks/report-definition.ts";
import { inferenceBackend } from "../src/inference.ts";
import { fixture, seed } from "../src/demo.ts";
import { processEmbedding, reembedMailbox } from "../src/embedding-worker.ts";
import { search } from "../src/search.ts";
import { openEmbeddedDemo } from "../scripts/embedded-db.ts";
import { detector } from "./fixtures/privacy-detector.ts";

const config = (values: Record<string, string | undefined>) =>
  Effect.provideService(
    ConfigProvider.ConfigProvider,
    ConfigProvider.fromUnknown(values),
  );
const tenants = fixture.tenant;
const key = randomBytes(32).toString("hex");

test("isolated Ollama chat allows for a cold load while embeddings retain their deadline", async (t) => {
  const timeouts: number[] = [];
  const timeout = AbortSignal.timeout;
  t.mock.method(AbortSignal, "timeout", (milliseconds: number) => {
    timeouts.push(milliseconds);
    return timeout(milliseconds);
  });
  const proxy = "http://127.0.0.1:55252";
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    assert.equal(new URL(url).origin, proxy);
    assert.equal(new Headers(init.headers).get("authorization"), `Bearer ${key}`);
    return new Response(null);
  });
  await Effect.runPromise(
    Effect.gen(function* () {
      for (const task of ["CLASSIFIER", "EMBEDDING"] as const) {
        const { post } = yield* inferenceBackend(task);
        assert.ok(post);
        yield* Effect.promise((signal) => post({}, undefined, signal));
      }
    }).pipe(config({ INFERENCE_PROXY_ORIGIN: proxy, INFERENCE_PROXY_TOKEN: key })),
  );
  assert.deepEqual(timeouts, [120000, 10000]);
});

test("hosted classification validates evidence and sends provider authentication", async (t) => {
  const findings = {
    findings: [{ label: "order", quote: "Your order is confirmed" }],
  };
  const mail = {
    subject: "Confirmation",
    body: "Your order is confirmed",
    addressMatches: ["private-rule-id"],
  };
  for (const provider of ["anthropic", "cohere", "gemini", "openai", "azure"]) {
    const mock = t.mock.method(
      globalThis,
      "fetch",
      async (url: URL | string, init: RequestInit) => {
        assert.equal(new URL(String(url)).protocol, "https:");
        assert.equal(init.redirect, "error");
        assert.equal(
          new Headers(init.headers).get(
            provider === "anthropic" ? "x-api-key" : "authorization",
          ),
          provider === "anthropic" ? "secret" : "Bearer secret",
        );
        const body = JSON.parse(String(init.body));
        assert.equal(body.model, "test-model");
        assert.doesNotMatch(String(init.body), /private-rule-id|Bearer secret/);
        if (provider === "anthropic") {
          assert.equal(body.tool_choice.name, "mail_categories");
          return Response.json({
            content: [
              { type: "tool_use", name: "mail_categories", input: findings },
            ],
          });
        }
        if (provider === "cohere")
          return Response.json({
            message: {
              content: [{ type: "text", text: JSON.stringify(findings) }],
            },
          });
        return Response.json({
          choices: [{ message: { content: JSON.stringify(findings) } }],
        });
      },
    );
    await Effect.runPromise(
      Effect.gen(function* () {
        const classifier = yield* Classifier;
        const result = yield* classifier.classify(mail, "llm", fixture.tenant);
        assert.deepEqual(result.labels, ["order"]);
        assert.equal(mock.mock.callCount(), 1);
      }).pipe(
        Effect.provide(Classifier.layer),
        config({
          CLASSIFIER_PROVIDER: provider,
          CLASSIFIER_MODEL: "test-model",
          CLASSIFIER_API_KEY: "secret",
          ...(provider === "azure"
            ? {
                CLASSIFIER_URL:
                  "https://example.openai.azure.com/openai/v1/chat/completions",
              }
            : {}),
        }),
      ),
    );
    mock.mock.restore();
  }
});

test("destinations fail closed on unsupported operations, insecure endpoints and ambient key overrides", async () => {
  const base = {
    EMBEDDING_PROVIDER: "openai",
    EMBEDDING_MODEL: "model",
    OPENAI_API_KEY: "ambient",
  };
  for (const overrides of [
    { EMBEDDING_PROVIDER: "anthropic" },
    { EMBEDDING_PROVIDER: "typo" },
    { EMBEDDING_URL: "https://custom.example/embed" },
    { EMBEDDING_URL: "http://custom.example/embed", EMBEDDING_API_KEY: "key" },
    { EMBEDDING_URL: "https://host.example/?key=secret" },
    { EMBEDDING_PROVIDER: "local", EMBEDDING_URL: "https://external.example" },
  ]) {
    await assert.rejects(
      Effect.runPromise(
        inferenceBackend("EMBEDDING").pipe(config({ ...base, ...overrides })),
      ),
    );
  }
});

test("Cohere document and query embeddings work across an index migration and tenant-scoped reindex", async (t) => {
  const { url } = await detector(t);
  const token = randomBytes(32).toString("hex");
  const { db } = await openEmbeddedDemo();
  const make = (remote: boolean) =>
    ManagedRuntime.make(
      Layer.merge(Content.layer, PgliteClient.layer({ liveClient: db })).pipe(
        Layer.provideMerge(
          ConfigProvider.layer(
            ConfigProvider.fromUnknown({
              CONTENT_KEY: key,
              DEMO_TOKEN: token,
              OWNER_TENANT_ID: tenants,
              PRESIDIO_URL: url,
              ...(remote
                ? {
                    EMBEDDING_PROVIDER: "cohere",
                    EMBEDDING_MODEL: "custom",
                    EMBEDDING_DIMENSIONS: "4",
                    COHERE_API_KEY: "cohere-key",
                  }
                : {}),
            }),
          ),
        ),
      ),
    );
  const local = make(false),
    remote = make(true);
  t.after(async () => {
    await local.dispose();
    await remote.dispose();
    await db.close();
  });
  const purposes: string[] = [];
  t.mock.method(
    globalThis,
    "fetch",
    async (url: URL | string, init: RequestInit) => {
      if (String(url).startsWith("http://127.0.0.1"))
        return Response.json({ data: [{ embedding: Array(384).fill(1) }] });
      assert.equal(String(url), "https://api.cohere.com/v2/embed");
      assert.equal(
        new Headers(init.headers).get("authorization"),
        "Bearer cohere-key",
      );
      const body = JSON.parse(String(init.body));
      purposes.push(body.input_type);
      assert.equal(body.texts.length, 1);
      return Response.json({ embeddings: { float: [[0, 0, 1, 1]] } });
    },
  );
  await db.exec("SET ROLE gateway_writer");
  await local.runPromise(seed);
  // Change one visible vector first. Both spaces coexist while a deployment rolls over.
  await db.query("UPDATE messages SET embedding=NULL,model=NULL WHERE id=$1", [
    fixture.receipt,
  ]);
  assert.equal(await remote.runPromise(processEmbedding()), "indexed");
  await db.exec("RESET ROLE; SET ROLE gateway_api");
  const result = await remote.runPromise(
    search(token, { mode: "hybrid", query: "receipt" }),
  );
  assert.ok(
    result.coverage.some(
      (c) =>
        c.reasons.includes("semantic_index_partial") ||
        c.reasons.includes("semantic_index_unavailable"),
    ),
  );
  assert.deepEqual(purposes, ["search_document", "search_query"]);
  await db.exec("RESET ROLE; SET ROLE gateway_writer");
  assert.deepEqual(await remote.runPromise(reembedMailbox), { queued: 2 });
  assert.equal(await remote.runPromise(processEmbedding()), "indexed");
  assert.equal(await remote.runPromise(processEmbedding()), "indexed");
  assert.equal(await remote.runPromise(processEmbedding()), "idle");
  assert.deepEqual(await remote.runPromise(reembedMailbox), { queued: 0 });
  await db.exec("RESET ROLE; SET ROLE gateway_api");
  assert.equal(
    (
      await remote.runPromise(
        search(token, { mode: "semantic", query: "receipt" }),
      )
    ).completeForRequestedMode,
    true,
  );
});

test("a restarted runtime uses the saved profile for indexed classification and embeddings", async (t) => {
  const { db, services } = await openEmbeddedDemo();
  await db.exec("UPDATE system_settings SET inference_profile='studio'");
  await db.exec("SET ROLE gateway_api");
  const runtime = ManagedRuntime.make(services.pipe(Layer.provideMerge(ConfigProvider.layer(
    ConfigProvider.fromEnvRecord({
      CONTENT_KEY: key,
      INFERENCE_PROFILES: "studio",
      INFERENCE_STUDIO_CLASSIFIER_PROVIDER: "lmstudio",
      INFERENCE_STUDIO_CLASSIFIER_MODEL: "studio-chat",
      INFERENCE_STUDIO_EMBEDDING_PROVIDER: "lmstudio",
      INFERENCE_STUDIO_EMBEDDING_MODEL: "studio-embed",
      INFERENCE_STUDIO_EMBEDDING_DIMENSIONS: "8",
      EMBEDDING_URL: "https://deployment.example/v1/embeddings",
      EMBEDDING_API_KEY: "deployment-key",
    }),
  ))));
  t.after(async () => { await runtime.dispose(); await db.close(); });
  const calls = t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    assert.equal(url, "http://127.0.0.1:1234/v1/embeddings");
    assert.equal(new Headers(init.headers).get("authorization"), null);
    assert.equal(JSON.parse(String(init.body)).model, "studio-embed");
    return Response.json({ data: [{ embedding: Array(8).fill(1) }] });
  });
  const content = await runtime.runPromise(Content);
  assert.equal(content.dimensions, 8);
  await runtime.runPromise(content.embed("fixture"));
  assert.equal(calls.mock.callCount(), 1);
  const classifier = await runtime.runPromise(Classifier.pipe(Effect.provide(Classifier.layer)));
  assert.match(classifier.version, /studio-chat/);
  await assert.rejects(db.exec("UPDATE system_settings SET inference_profile='default'"), /permission denied/);
});

test("an unlisted saved inference profile is rejected before provider use", async (t) => {
  const { db, services } = await openEmbeddedDemo();
  await db.exec("UPDATE system_settings SET inference_profile='retired'");
  const runtime = ManagedRuntime.make(services.pipe(Layer.provideMerge(ConfigProvider.layer(
    ConfigProvider.fromEnvRecord({ CONTENT_KEY: key }),
  ))));
  t.after(async () => { await runtime.dispose(); await db.close(); });
  await assert.rejects(runtime.runPromise(Content), { code: "unknown_inference_profile" });
});

test("Voyage uses retrieval input types and validates native vector dimensions", async (t) => {
  const mock = t.mock.method(
    globalThis,
    "fetch",
    async (_url: URL | string, init: RequestInit) => {
      const data = JSON.parse(String(init.body));
      assert.equal(data.input_type, "query");
      assert.deepEqual(data.input, ["mail"]);
      return Response.json({ data: [{ embedding: [1, 0] }] });
    },
  );
  await Effect.runPromise(
    Effect.gen(function* () {
      const service = yield* Content;
      const result = yield* Effect.result(
        service.embed("mail", "query", tenants),
      );
      assert.ok(
        result._tag === "Failure" &&
          result.failure.code === "semantic_index_unavailable",
      );
      assert.equal(mock.mock.callCount(), 1);
    }).pipe(
      Effect.provide(Content.layer),
      config({
        CONTENT_KEY: key,
        EMBEDDING_PROVIDER: "voyage",
        EMBEDDING_MODEL: "test",
        EMBEDDING_API_KEY: "secret",
        EMBEDDING_DIMENSIONS: "3",
      }),
    ),
  );
});

test("a loopback LiteLLM gateway uses the configured model aliases across workspaces", async (t) => {
  const seen: string[] = [];
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    const request = JSON.parse(String(init.body));
    assert.equal(
      new Headers(init.headers).get("authorization"),
      "Bearer proxy-key",
    );
    seen.push(request.model);
    if (url.endsWith("/chat/completions"))
      return Response.json({
        choices: [{ message: { content: '{"findings":[]}' } }],
      });
    assert.equal(url, "http://127.0.0.1:4000/v1/embeddings");
    return Response.json({ data: [{ embedding: [1, 0] }] });
  });
  await Effect.runPromise(
    Effect.gen(function* () {
      const classifier = yield* Classifier;
      const content = yield* Content;
      assert.equal(yield* content.embed("query", "query", fixture.account), "[1,0]");
      assert.equal(
        (yield* classifier.classify(
          { subject: "", body: "hello" },
          "llm",
          tenants,
        )).source,
        "llm",
      );
      assert.equal(yield* content.embed("query", "query", tenants), "[1,0]");
      assert.deepEqual(seen, ["mail-embed", "mail-chat", "mail-embed"]);
    }).pipe(
      Effect.provide(Layer.merge(Content.layer, Classifier.layer)),
      config({
        CONTENT_KEY: key,
        CLASSIFIER_PROVIDER: "litellm",
        CLASSIFIER_MODEL: "mail-chat",
        EMBEDDING_PROVIDER: "litellm",
        EMBEDDING_MODEL: "mail-embed",
        EMBEDDING_DIMENSIONS: "2",
        CLASSIFIER_API_KEY: "proxy-key",
        EMBEDDING_API_KEY: "proxy-key",
      }),
    ),
  );
});

test("saving one system provider changes live review, classification, and embedding calls", async (t) => {
  const privacy = await detector(t);
  const { db, services } = await openEmbeddedDemo();
  const runtime = ManagedRuntime.make(services.pipe(Layer.provideMerge(
    ConfigProvider.layer(ConfigProvider.fromEnvRecord({ CONTENT_KEY: key, PRESIDIO_URL: privacy.url })),
  )));
  t.after(async () => { await runtime.dispose(); await db.close(); });
  const initial = await runtime.runPromise(currentContent);
  const classifier = await runtime.runPromise(Classifier.pipe(Effect.provide(Classifier.layer)));
  const settings = {
    protocol: "openai-compatible", baseUrl: "http://inference.lan:8000/v1/", chatModel: "lan-chat",
    reviewerModel: "", embeddingModel: "lan-embed", dimensions: 2, apiKey: "test-provider-key",
  };
  await db.exec("SET ROLE gateway_dashboard");
  await runtime.runPromise(writeConnection(settings));
  const [{ inference_connection: box }] = (await db.query<{ inference_connection: string }>("SELECT inference_connection FROM system_settings")).rows;
  assert.doesNotMatch(box, /test-provider-key|inference\.lan/);
  // A connection saved by the previous UI can have an empty approval list.
  const legacyBox = seal(Buffer.from(key, "hex"), "semality/system-inference/v1",
    Buffer.from(JSON.stringify({ ...settings, baseUrl: "http://inference.lan:8000/v1", tenants: [] })));
  await db.query("UPDATE system_settings SET inference_connection=$1", [legacyBox]);
  await db.exec("RESET ROLE; SET ROLE gateway_writer");
  const responses = [
    { findings: [{ label: "order", quote: "Your order is confirmed" }] },
    { kind: "information", reason: "A confirmation.", evidence: 0, timing: "", headline: "", condition: "" },
    { points: [{ role: "update", passage: 0 }] },
    { requests: [] },
    { bills: [] },
  ];
  const calls: string[] = [];
  const transport = globalThis.fetch;
  t.mock.method(globalThis, "fetch", async (url: URL | string, init: RequestInit) => {
    if (String(url) === privacy.url) return transport(url, init);
    assert.equal(init.redirect, "error");
    assert.equal(new Headers(init.headers).get("authorization"), "Bearer test-provider-key");
    const endpoint = String(url);
    calls.push(endpoint);
    const data = JSON.parse(typeof init.body === "string" ? init.body : new TextDecoder().decode(init.body as Uint8Array));
    if (endpoint === "http://inference.lan:8000/v1/embeddings") {
      assert.equal(data.model, "lan-embed");
      return Response.json({ object: "list", model: data.model, data: [{ object: "embedding", index: 0, embedding: [1, 0] }], usage: { prompt_tokens: 2, total_tokens: 2 } });
    }
    assert.equal(endpoint, "http://inference.lan:8000/v1/chat/completions");
    assert.equal(data.model, "lan-chat");
    if (calls.length > 2) assert.equal(data.response_format?.type, "json_schema");
    if (calls.length === 6) {
      const modelInput = JSON.stringify(data.messages);
      assert.match(modelInput, /Find bills for \[EMAIL\]/);
      assert.doesNotMatch(modelInput, /person@example/);
    }
    return Response.json({ id: "test", model: data.model, created: 1, choices: [
      { index: 0, finish_reason: "stop", message: { role: "assistant", content: JSON.stringify(responses.shift()) } },
    ] });
  });
  const mail = { subject: "Shop", body: "Your order is confirmed", providerPromotion: true as const };
  const content = await runtime.runPromise(currentContent);
  assert.notEqual(content.model, initial.model);
  assert.equal(content.dimensions, 2);
  await assert.rejects(runtime.runPromise(withInferenceCheck(failure(401, "unauthorized"),
    send => content.embed("sanitized query", "query", tenants, send))), { code: "unauthorized" });
  assert.deepEqual(calls, []);
  assert.equal(await runtime.runPromise(content.embed("sanitized query", "query", tenants)), "[1,0]");

  const active = await runtime.runPromise(classifier.current!);
  const send = t.mock.fn(globalThis.fetch);
  assert.deepEqual((await runtime.runPromise(active.classify(mail, "llm", tenants, send))).labels, ["order"]);
  assert.equal(send.mock.callCount(), 1);
  const timeout = t.mock.method(AbortSignal, "timeout");
  const review = await runtime.runPromise(Attention.use(assess => assess(mail)));
  assert.equal(review.model, "lan-chat");
  assert.equal(send.mock.callCount(), 1);
  assert.ok(timeout.mock.calls.some(call => call.arguments[0] === 300_000));
  timeout.mock.restore();
  const summary = await runtime.runPromise(summarize("message", [{ ...mail, messageId: "fixture", receivedAt: "2026-01-01" }]));
  assert.equal(summary.points[0]?.quote, mail.body);
  const receivedAt = "2026-01-01T12:00:00Z";
  const email = { ...mail, messageId: "one", receivedAt };
  const thread = await runtime.runPromise(assessConversation([email, { ...email, messageId: "two" }]));
  assert.deepEqual(thread, { complete: true, requests: [] });
  const calendar = reportCalendar({ ...reportTemplate, accountId: fixture.account, enabled: true, folders: null, timezone: "UTC" }, receivedAt);
  const evidence = [{ receivedAt, subject: mail.subject, text: mail.body, clipped: false,
    source: { id: email.messageId, revision: 1, digest: "fixture" } }];
  const bills = await runtime.runPromise(BillSelector.use(select =>
    select("find", "Find bills for person@example.org", calendar, evidence, [], Effect.void)));
  assert.deepEqual(bills, []);
  assert.equal(calls.length, 6);
  assert.equal(await runtime.runPromise(content.embed("another workspace", "query", fixture.account)), "[1,0]");
  assert.deepEqual(responses, []);
  await assert.rejects(db.exec("UPDATE system_settings SET inference_connection=NULL"), /permission denied/);
  await db.exec("RESET ROLE; SET ROLE gateway_dashboard");
  await runtime.runPromise(writeConnection(null));
  assert.equal((await runtime.runPromise(currentContent)).model, initial.model);
  assert.equal((await runtime.runPromise(classifier.current!)).version, classifier.version);
});

test("the system Anthropic connection uses Messages for authorized mail and keeps embedding jobs pending", async (t) => {
  const { db, services } = await openEmbeddedDemo();
  const runtime = ManagedRuntime.make(services.pipe(Layer.provideMerge(
    ConfigProvider.layer(ConfigProvider.fromEnvRecord({ CONTENT_KEY: key })),
  )));
  t.after(async () => { await runtime.dispose(); await db.close(); });
  await runtime.runPromise(writeConnection({ protocol: "anthropic", baseUrl: "https://anthropic.example", apiKey: "fixture-key",
    chatModel: "reader", reviewerModel: "", embeddingModel: "", dimensions: 384 }));
  const fetch = t.mock.method(globalThis, "fetch", async (url: URL | string, init: RequestInit) => {
    assert.equal(new URL(String(url)).pathname, "/v1/messages");
    assert.equal(new Headers(init.headers).get("x-api-key"), "fixture-key");
    assert.equal(init.redirect, "error");
    return Response.json({ id: "msg_fixture", model: "reader", role: "assistant", type: "message", stop_reason: "end_turn",
      stop_sequence: null, content: [{ type: "text", text: '{"points":[{"role":"update","passage":0}]}' }],
      usage: { input_tokens: 5, output_tokens: 5 } });
  });
  const messages = [{ messageId: "fixture", subject: "Update", body: "The delivery arrived.", receivedAt: "2026-01-01" }];
  assert.equal((await runtime.runPromise(currentContent)).embeddingsEnabled, false);
  assert.equal(await runtime.runPromise(processEmbedding()), "idle");
  assert.equal(fetch.mock.callCount(), 0);
  const result = await runtime.runPromise(summarize("message", messages));
  assert.equal(result.points[0]?.quote, messages[0].body);
  assert.equal(fetch.mock.callCount(), 1);
});

test("Anthropic model discovery reads every cursor with the saved credentials", async t => {
  const cursors: (string | null)[] = [];
  t.mock.method(globalThis, "fetch", async (url: URL | string, init: RequestInit) => {
    const endpoint = new URL(url), cursor = endpoint.searchParams.get("after_id");
    assert.equal(endpoint.pathname, "/v1/models");
    assert.equal(new Headers(init.headers).get("x-api-key"), "test-key");
    assert.equal(init.redirect, "error");
    cursors.push(cursor);
    const id = cursor ? "reader-b" : "reader-a";
    return Response.json({ data: [{ id, type: "model", display_name: id, created_at: "2025-01-01T00:00:00Z" }],
      first_id: id, last_id: id, has_more: !cursor });
  });
  const ids = await Effect.runPromise(providerModels({ protocol: "anthropic", baseUrl: "http://catalog.lan",
    apiKey: "test-key" }));
  assert.deepEqual(ids, ["reader-a", "reader-b"]);
  assert.deepEqual(cursors, [null, "reader-a"]);
});

test("model-list connection failures report a reason without exposing provider text", async t => {
  let causeCode = "";
  t.mock.method(globalThis, "fetch", async () => {
    throw new TypeError("fetch failed", { cause: Object.assign(new Error("private transport detail"), { code: causeCode }) });
  });
  const endpoint = { protocol: "openai-compatible" as const, baseUrl: "https://fixture.example/v1", apiKey: "fixture-key" };
  for (const [code, expected] of Object.entries({ ENOTFOUND: "catalog_dns", ECONNREFUSED: "catalog_refused",
    CERT_HAS_EXPIRED: "catalog_certificate", ECONNRESET: "catalog_unreachable" })) {
    causeCode = code;
    const error = await Effect.runPromise(Effect.flip(providerModels(endpoint)));
    assert.equal(error.code, expected);
    assert.doesNotMatch(JSON.stringify(error), /private transport detail|fixture-key/);
  }
});
