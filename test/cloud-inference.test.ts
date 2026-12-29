import assert from "node:assert/strict";
import { test } from "node:test";
import { ConfigProvider, Effect } from "effect";
import { GoogleAuth } from "google-auth-library";
import {
  inferenceBackend,
  requestEmbedding,
  requestFindings,
} from "../src/inference.ts";

const tenant = "03000000-0000-4000-8000-000000000001";
const signal = new AbortController().signal;
const findings = {
  findings: [{ label: "order", quote: "Your order is confirmed." }],
};
const schema = { type: "object", properties: { findings: { type: "array" } } };
const backend = (
  task: "CLASSIFIER" | "EMBEDDING",
  provider: string,
  model: string,
  extra: Record<string, string> = {},
) =>
  Effect.runPromise(
    inferenceBackend(task).pipe(
      Effect.provideService(
        ConfigProvider.ConfigProvider,
        ConfigProvider.fromUnknown({
          [task + "_PROVIDER"]: provider,
          [task + "_MODEL"]: model,
          AWS_REGION: "us-east-1",
          GOOGLE_CLOUD_PROJECT: "test-project",
          GOOGLE_CLOUD_LOCATION: "us-central1",
          ...extra,
        }),
      ),
    ),
  );

test("Bedrock sends signed Converse and InvokeModel requests using the system provider", async (t) => {
  const env: Record<string, string | undefined> = {
    AWS_ACCESS_KEY_ID: "test-access-key",
    AWS_SECRET_ACCESS_KEY: "test-secret",
    AWS_SESSION_TOKEN: "test-session",
    AWS_PROFILE: undefined,
    AWS_BEARER_TOKEN_BEDROCK: undefined,
  };
  for (const [name, value] of Object.entries(env)) {
    const old = process.env[name];
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
    t.after(() => {
      if (old === undefined) delete process.env[name];
      else process.env[name] = old;
    });
  }
  const calls = t.mock.method(
    globalThis,
    "fetch",
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = new Request(input, init);
      const url = new URL(req.url);
      assert.equal(url.hostname, "bedrock-runtime.us-east-1.amazonaws.com");
      assert.match(
        req.headers.get("authorization") ?? "",
        /^AWS4-HMAC-SHA256 .*test-access-key/,
      );
      assert.equal(req.redirect, "error");
      const data = await req.json();
      if (url.pathname.endsWith("/converse")) {
        assert.equal(data.messages[0].content[0].text, '{"email":"hello"}');
        if (!data.toolConfig) {
          assert.match(data.system[0].text, /Return only a JSON object/);
          return Response.json({
            output: {
              message: {
                role: "assistant",
                content: [{ text: JSON.stringify(findings) }],
              },
            },
          });
        }
        assert.equal(data.toolConfig.toolChoice.tool.name, "mail_categories");
        return Response.json({
          output: {
            message: {
              role: "assistant",
              content: [
                {
                  toolUse: {
                    name: "mail_categories",
                    toolUseId: "id",
                    input: findings,
                  },
                },
              ],
            },
          },
        });
      }
      assert.ok(url.pathname.endsWith("/invoke"));
      if (url.pathname.includes("titan")) {
        assert.deepEqual(data, { inputText: "hello" });
        return Response.json({ embedding: [0, 1] });
      }
      assert.deepEqual(data, {
        texts: ["hello"],
        input_type: "search_query",
        truncate: "NONE",
      });
      return Response.json({ embeddings: [[1, 0]] });
    },
  );
  const classifier = await backend(
    "CLASSIFIER",
    "bedrock",
    "sample.converse-model",
  );
  const send = t.mock.fn(globalThis.fetch);
  assert.deepEqual(
    await requestFindings(
      classifier,
      "sys",
      "hello",
      schema,
      "schema",
      tenant,
      signal,
      { send },
    ),
    findings,
  );
  assert.equal(send.mock.callCount(), 1);
  for (const [model, expected] of [
    ["amazon.titan-embed-text-v2:0", [0, 1]],
    ["cohere.embed-english-v3", [1, 0]],
  ] as const)
    assert.deepEqual(
      await requestEmbedding(
        await backend("EMBEDDING", "bedrock", model),
        "hello",
        "query",
        tenant,
        signal,
      ),
      expected,
    );
  assert.deepEqual(
    await requestFindings(
      classifier,
      "sys",
      "hello",
      schema,
      "prompt",
      tenant,
      signal,
    ),
    findings,
  );
  assert.equal(calls.mock.callCount(), 4);
  assert.equal(send.mock.callCount(), 1);
  const denied = t.mock.fn(async () => { throw Error("withdrawn"); });
  const request = (send: typeof fetch) =>
    requestFindings(classifier, "sys", "hello", schema, "schema", tenant, signal, { send });
  await Promise.all([assert.rejects(request(denied), /withdrawn/), request(send)]);
  assert.equal(denied.mock.callCount(), 1);
  assert.equal(send.mock.callCount(), 2);
  assert.equal(calls.mock.callCount(), 5);
  const model = await backend("EMBEDDING", "bedrock", "amazon.titan-embed-text-v2:0");
  const embed = (send: typeof fetch) => requestEmbedding(model, "hello", "document", tenant, signal, send);
  const [, vector] = await Promise.all([assert.rejects(embed(denied), /withdrawn/), embed(send)]);
  assert.deepEqual(vector, [0, 1]);
  assert.equal(denied.mock.callCount(), 2);
  assert.equal(send.mock.callCount(), 3);
  assert.equal(calls.mock.callCount(), 6);
});

test("Vertex uses ADC, regional or global publisher paths and retrieval task types", async (t) => {
  const auth = t.mock.method(
    GoogleAuth.prototype,
    "getRequestHeaders",
    async () =>
      new Headers({
        authorization: "Bearer fixture",
        "x-goog-user-project": "quota-project",
      }),
  );
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    assert.equal(init.redirect, "error");
    const headers = new Headers(init.headers);
    assert.equal(headers.get("authorization"), "Bearer fixture");
    assert.equal(headers.get("x-goog-user-project"), "quota-project");
    const body = JSON.parse(String(init.body));
    if (url.endsWith(":generateContent")) {
      assert.equal(
        url,
        "https://aiplatform.googleapis.com/v1/projects/test-project/locations/global/publishers/google/models/gemini-chat:generateContent",
      );
      assert.deepEqual(body.generationConfig.responseJsonSchema, schema);
      assert.deepEqual(body.contents[0].parts, [{ text: '{"email":"hello"}' }]);
      return Response.json({
        candidates: [
          {
            content: {
              parts: [
                { thought: true, text: "ignore" },
                { text: JSON.stringify(findings) },
              ],
            },
          },
        ],
      });
    }
    assert.equal(
      url,
      "https://us-central1-aiplatform.googleapis.com/v1/projects/test-project/locations/us-central1/publishers/google/models/gemini-embedding-001:predict",
    );
    assert.equal(body.parameters.autoTruncate, false);
    assert.equal(
      body.instances[0].task_type,
      body.instances[0].content === "query"
        ? "RETRIEVAL_QUERY"
        : "RETRIEVAL_DOCUMENT",
    );
    return Response.json({ predictions: [{ embeddings: { values: [0, 1] } }] });
  });
  const chat = await backend("CLASSIFIER", "vertex", "gemini-chat", {
    GOOGLE_CLOUD_LOCATION: "global",
  });
  const emb = await backend("EMBEDDING", "vertex", "gemini-embedding-001");
  const send = t.mock.fn(globalThis.fetch);
  assert.deepEqual(
    await requestFindings(
      chat,
      "system",
      "hello",
      schema,
      "schema",
      tenant,
      signal,
      { send },
    ),
    findings,
  );
  for (const purpose of ["query", "document"] as const)
    assert.deepEqual(
      await requestEmbedding(emb, purpose, purpose, tenant, signal, send),
      [0, 1],
    );
  assert.equal(auth.mock.callCount(), 3);
  assert.equal(send.mock.callCount(), 3);
  await assert.rejects(requestEmbedding(emb, "document", "document", tenant, signal, async () => {
    assert.equal(auth.mock.callCount(), 4);
    throw Error("withdrawn after auth");
  }), /withdrawn after auth/);
  assert.notEqual(
    emb.identity,
    (
      await backend("EMBEDDING", "vertex", "gemini-embedding-001", {
        GOOGLE_CLOUD_PROJECT: "other-project",
      })
    ).identity,
  );
});

test("cloud credentials stay scoped to native endpoints and supported embedding formats", async () => {
  await assert.rejects(
    backend("CLASSIFIER", "bedrock", "x", {
      CLASSIFIER_URL: "https://invalid.test",
    }),
  );
  await assert.rejects(backend("EMBEDDING", "bedrock", "unknown"), {
    code: "unsupported_bedrock_embedding_model",
  });
  await assert.rejects(backend("EMBEDDING", "vertex", "../other"));
  await assert.rejects(
    backend("CLASSIFIER", "vertex", "gemini", {
      GOOGLE_CLOUD_LOCATION: "a.invalid/path",
    }),
  );
});
