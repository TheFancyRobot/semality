import { createHash } from "node:crypto";
import { Effect, Layer, Redacted } from "effect";
import { type AiError, EmbeddingModel, LanguageModel } from "effect/ai";
import { FetchHttpClient } from "effect/http";
import { AnthropicClient, AnthropicLanguageModel } from "@effect/ai-anthropic";
import { OpenAiClient, OpenAiEmbeddingModel, OpenAiLanguageModel } from "@effect/ai-openai-compat";
import type { Backend, CloudAdapter } from "../inference.ts";
import { failure } from "../errors.ts";
import type { Connection, ProviderEndpoint } from "./system-provider.ts";

// Provider errors may contain the request or an echoed passage. Only expose
// operational codes, including length errors used by the existing split logic.
function runProvider<A>(effect: Effect.Effect<A, AiError.AiError>, signal: AbortSignal, task: "chat" | "embedding") {
  return Effect.runPromise(effect.pipe(
    Effect.mapError(({ reason }) => {
      const status = "http" in reason ? reason.http?.response?.status : undefined;
      if (status === 413 || (status === 400 && "description" in reason &&
        /context[_ ](?:length|size)|too many (?:input )?tokens|input (?:is )?too long/i.test(reason.description ?? "")))
        return failure(413, task === "chat" ? "classification_input_too_long" : "embedding_input_too_long");
      return failure(503, task === "chat" ? "classification_unavailable" : "semantic_index_unavailable");
    }),
    Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
    Effect.withTracerEnabled(false),
  ), { signal });
}

export const clientOptions = (connection: ProviderEndpoint) => ({
  apiUrl: connection.baseUrl,
  ...(connection.apiKey && { apiKey: Redacted.make(connection.apiKey) }),
});

export function systemBackend(connection: Connection, model: string, task: "chat" | "embedding",
  timeoutMs = task === "chat" ? 120_000 : 10_000): Backend {
  const options = clientOptions(connection);
  const client = OpenAiClient.layer(options).pipe(Layer.provide(FetchHttpClient.layer));
  const identity = JSON.stringify([connection.protocol, createHash("sha256").update(connection.baseUrl).digest("hex"), model]);
  const native: CloudAdapter = {
    identity,
    async findings({ system, email, schema, format, maxTokens }, signal, send = globalThis.fetch) {
      if (!model) throw failure(503, "chat_model_unconfigured");
      const responseFormat = format === "schema"
        ? { type: "json_schema", json_schema: { name: "result", strict: true, schema } }
        : format === "json" ? { type: "json_object" } : undefined;
      const languageModel = connection.protocol === "anthropic"
        ? AnthropicLanguageModel.layer({ model, config: { max_tokens: maxTokens ?? 2048 } }).pipe(
          Layer.provide(AnthropicClient.layer(options)), Layer.provide(FetchHttpClient.layer))
        : OpenAiLanguageModel.layer({ model, config: { max_output_tokens: maxTokens ?? 2048, response_format: responseFormat } }).pipe(Layer.provide(client));
      const result = await runProvider(LanguageModel.generateText({
        prompt: [
          { role: "system", content: system + "\nReturn only JSON conforming to " + JSON.stringify(schema) },
          { role: "user", content: email },
        ],
      }).pipe(
        Effect.provide(languageModel),
        Effect.provideService(FetchHttpClient.Fetch, send),
      ), signal, "chat");
      return JSON.parse(result.text);
    },
    async embed(input, _purpose, signal, send = globalThis.fetch) {
      if (!model || connection.protocol === "anthropic") throw failure(503, "embedding_model_unconfigured");
      const result = await runProvider(EmbeddingModel.EmbeddingModel.use(service => service.embed(input)).pipe(
        Effect.provide(OpenAiEmbeddingModel.layer({ model })),
        Effect.provide(client),
        Effect.provideService(FetchHttpClient.Fetch, send),
      ), signal, "embedding");
      return result.vector;
    },
  };
  return {
    provider: connection.protocol, model, identity, legacy: false, local: false, native,
    startRequest(_tenant, signal) {
      return AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]);
    },
  };
}
