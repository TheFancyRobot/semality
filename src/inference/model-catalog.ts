import { AnthropicClient } from "@effect/ai-anthropic";
import { OpenAiClient } from "@effect/ai-openai-compat";
import { Effect, Schema } from "effect";
import { FetchHttpClient, HttpClient, HttpClientResponse } from "effect/http";
import { failure } from "../errors.ts";
import { clientOptions } from "./effect-ai.ts";
import { type ProviderEndpoint, modelId } from "./system-provider.ts";

const modelList = Schema.Struct({ data: Schema.Array(Schema.Struct({ id: modelId })) });

function transportIssue(cause: unknown) {
  const detail = cause instanceof Error ? cause.cause ?? cause : cause;
  const code = detail && typeof detail === "object" && "code" in detail ? detail.code : undefined;
  if (code === "ECONNREFUSED") return "catalog_refused";
  if (code === "ENOTFOUND" || code === "EAI_AGAIN") return "catalog_dns";
  if (typeof code === "string" && /CERT|SELF_SIGNED|UNABLE_TO_VERIFY_LEAF_SIGNATURE/.test(code))
    return "catalog_certificate";
  return "catalog_unreachable";
}

export function providerModels(connection: ProviderEndpoint) {
  const options = clientOptions(connection);
  const openai = OpenAiClient.OpenAiClient.use(({ client }) =>
    HttpClient.filterStatusOk(client).get("/models").pipe(
      Effect.flatMap(HttpClientResponse.schemaBodyJson(modelList)),
      Effect.map(page => page.data.map(model => model.id)),
    )).pipe(Effect.provide(OpenAiClient.layer(options)));
  const anthropic = AnthropicClient.AnthropicClient.use(({ client }) => Effect.gen(function* () {
    const ids: string[] = [];
    const cursors = new Set<string>();
    let after: string | undefined;
    for (;;) {
      const page = yield* client.modelsList({ params: { limit: 1000, after_id: after } });
      ids.push(...page.data.map(model => model.id));
      if (!page.has_more) return ids;
      if (!page.last_id || cursors.has(page.last_id)) return yield* failure(502, "catalog_invalid_response");
      after = page.last_id;
      cursors.add(after);
    }
  })).pipe(Effect.provide(AnthropicClient.layer({ ...options, transformClient: HttpClient.filterStatusOk })));
  return (connection.protocol === "anthropic" ? anthropic : openai).pipe(
    Effect.map(ids => [...new Set(ids)].sort()),
    Effect.mapError(error => {
      if (error._tag === "GatewayError") return error;
      const status = "response" in error ? error.response?.status : undefined;
      if (status && status >= 400) return failure(502, "catalog_http_" + status);
      if (error._tag === "HttpClientError" && error.reason._tag === "TransportError")
        return failure(502, transportIssue(error.reason.cause));
      return failure(502, "catalog_invalid_response");
    }),
    Effect.timeoutOrElse({ duration: "10 seconds", orElse: () => Effect.fail(failure(504, "catalog_timeout")) }),
    Effect.provide(FetchHttpClient.layer),
    Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error", cache: "no-store" }),
    Effect.withTracerEnabled(false),
  );
}
