import { Config, Context, Effect, Layer, Redacted, Schema } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import { PgClient } from "@effect/sql-pg";

import { watchConnection } from "./inference/system-provider.ts";
import { systemBackend } from "./inference/effect-ai.ts";
import { inferenceProfileLayer, withIndexedInference } from "./inference/profiles.ts";
import { failure, GatewayError } from "./errors.ts";
import {
  inferenceBackend,
  requestEmbedding,
  type EmbeddingPurpose,
} from "./inference.ts";
export { failure, GatewayError } from "./errors.ts";

/** Check at the HTTP handoff, after any asynchronous provider authentication. */
export function withInferenceCheck<A, R>(
  check: Effect.Effect<unknown, unknown, R>,
  request: (send: typeof fetch) => Effect.Effect<A, GatewayError>,
) {
  return Effect.gen(function* () {
    const db = yield* SqlClient;
    const run = Effect.runPromiseWith(yield* Effect.context<R>());
    let refused: GatewayError | undefined;
    const send: typeof fetch = async (input, init) => {
      if (refused) throw refused;
      const signal = init?.signal ?? (input instanceof Request ? input.signal : undefined);
      const start = Effect.gen(function* () {
        const [settings] = yield* db<{ ready: boolean }>`SELECT public.lock_inference_settings() AS ready`;
        if (!settings?.ready) return yield* failure(409, "inference_destination_changed");
        yield* check;
        signal?.throwIfAborted();
        const response = fetch(input, init);
        // Release locks before waiting. Rejection can precede the commit.
        void response.catch(() => {});
        return { response };
      });
      let started;
      try {
        started = await run(db.withTransaction(start), { signal });
      } catch (error) {
        refused = error instanceof GatewayError ? error : failure(503, "inference_check_unavailable");
        throw refused;
      }
      return started.response;
    };
    const result = yield* Effect.result(request(send));
    // A provider SDK can wrap the error and automatic classification can return a fallback.
    if (refused) return yield* refused;
    if (result._tag === "Failure") return yield* Effect.fail(result.failure);
    return result.success;
  });
}

export const embeddingConfig = Effect.gen(function* () {
  const backend = yield* inferenceBackend("EMBEDDING");
  const dimensions = yield* Config.Int("EMBEDDING_DIMENSIONS").pipe(Config.withDefault(384));
  if (dimensions < 1 || dimensions > 16000)
    return yield* failure(500, "invalid_embedding_dimensions");
  return { backend, dimensions };
});

const vectorSchema = Schema.Array(Schema.Finite);
type ContentService = {
  key: Buffer;
  model: string;
  dimensions: number;
  local?: boolean;
  systemProvider?: boolean;
  embeddingsEnabled?: boolean;
  embed: (
    cleanText: string,
    purpose?: EmbeddingPurpose,
    tenant?: string,
    send?: typeof fetch,
  ) => Effect.Effect<string, GatewayError>;
};
export class Content extends Context.Service<Content, ContentService & { current?: Effect.Effect<ContentService, GatewayError> }>()("semality/Content") {
  static readonly layer = Layer.effect(
    this,
    Effect.gen(function* () {
      const secret = Redacted.value(yield* Config.Redacted("CONTENT_KEY"));
      if (!/^[0-9a-f]{64}$/i.test(secret))
        return yield* failure(500, "invalid_content_key");
      return yield* watchConnection(connection => Effect.gen(function* () {
        const { backend, dimensions } = connection
          ? { backend: systemBackend(connection, connection.embeddingModel, "embedding"), dimensions: connection.dimensions }
          : yield* withIndexedInference(embeddingConfig);
        const model =
          backend.legacy && dimensions === 384
            ? backend.model
            : JSON.stringify([backend.identity, dimensions]);
        const embed = (
          input: string,
          purpose: EmbeddingPurpose = "document",
          tenant?: string,
          send?: typeof fetch,
        ) => {
          const requestVector = (part: string) =>
            Effect.tryPromise({
              try: async (signal) => {
                const vector = Schema.decodeUnknownSync(vectorSchema)(
                  await requestEmbedding(backend, part, purpose, tenant, signal, send),
                );
                if (vector.length !== dimensions || !vector.some((x) => x !== 0))
                  throw Error("invalid vector");
                return vector;
              },
              catch: (error) =>
                error instanceof GatewayError
                  ? error
                  : failure(503, "semantic_index_unavailable"),
            });
          return requestVector(input).pipe(
            Effect.catchIf(
              (e) => e.code === "embedding_input_too_long",
              () => embedInParts(input, requestVector, dimensions),
            ),
            Effect.map((vector) => JSON.stringify(vector)),
          );
        };
        return { key: Buffer.from(secret, "hex"), model, dimensions, embed, local: backend.local, systemProvider: !!connection,
          embeddingsEnabled: connection === null || (connection.protocol !== "anthropic" && !!connection.embeddingModel) };
      }));
    }),
  );
}
export const currentContent = Content.use(content => content.current ?? Effect.succeed(content));

// Only split a sanitized input when the configured model explicitly refuses its length.
// Preserve all text and the existing one-vector-per-message search contract.
export const embedInParts = (
  input: string,
  requestVector: (
    text: string,
  ) => Effect.Effect<readonly number[], GatewayError>,
  dimensions = 384,
) =>
  Effect.gen(function* () {
    const sum = new Array<number>(dimensions).fill(0);
    const pending: string[] = [];
    const split = (text: string) => {
      const chars = Array.from(text);
      if (chars.length < 2) return false;
      const middle = Math.floor(chars.length / 2);
      let at = middle;
      while (at > Math.floor(middle / 2) && !/\s/u.test(chars[at - 1])) at--;
      if (at <= Math.floor(middle / 2)) at = middle;
      pending.push(chars.slice(at).join(""), chars.slice(0, at).join(""));
      return true;
    };
    if (!split(input)) return yield* failure(413, "embedding_input_too_long");
    for (let calls = 0; pending.length; calls++) {
      if (calls >= 256) return yield* failure(413, "embedding_input_too_long");
      const text = pending.pop()!;
      const result = yield* Effect.result(requestVector(text));
      if (result._tag === "Failure") {
        if (result.failure.code === "embedding_input_too_long" && split(text))
          continue;
        return yield* result.failure;
      }
      const vector = result.success;
      const weight = Array.from(text).length / Math.hypot(...vector);
      for (let i = 0; i < sum.length; i++) sum[i] += vector[i] * weight;
    }
    const magnitude = Math.hypot(...sum);
    if (!Number.isFinite(magnitude) || magnitude === 0)
      return yield* failure(503, "semantic_index_unavailable");
    return sum.map((v) => v / magnitude);
  });

export const database = PgClient.layerConfig(Config.all({
  url: Config.Redacted("DATABASE_URL"),
  transactionPooling: Config.Boolean("DATABASE_TRANSACTION_POOLING").pipe(Config.withDefault(false)),
}).pipe(Config.map(({ url, transactionPooling }) => ({
  url,
  maxConnections: 4,
  prepare: !transactionPooling,
  // Migration 029 applies these timeouts on the server for pooled connections.
  startupParameters: transactionPooling ? undefined : {
    statement_timeout: "5s",
    idle_in_transaction_session_timeout: "20s",
  },
}))));
export const Services: Layer.Layer<Content | SqlClient, unknown> = Content.layer.pipe(
  Layer.provideMerge(inferenceProfileLayer),
  Layer.provideMerge(database),
);
