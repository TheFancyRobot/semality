import { Config, Context, Effect, Layer, Redacted, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { failure, type GatewayError } from "../errors.ts";
import { open, seal } from "../privacy.ts";

export const modelId = Schema.String.check(Schema.isBetweenLength(1, 256), Schema.isPattern(/^[^\s\x00-\x1f]+$/u));
const endpointSchema = Schema.Struct({
  protocol: Schema.Literals(["openai-compatible", "anthropic"]),
  baseUrl: Schema.String.check(Schema.isBetweenLength(1, 2048)),
  apiKey: Schema.String.check(Schema.isMaxLength(4096), Schema.isPattern(/^[\x21-\x7e]*$/u)),
});
export type ProviderEndpoint = typeof endpointSchema.Type;
const connectionSchema = Schema.Struct({
  ...endpointSchema.fields,
  chatModel: Schema.Union([Schema.Literal(""), modelId]),
  reviewerModel: Schema.Union([Schema.Literal(""), modelId]),
  embeddingModel: Schema.Union([Schema.Literal(""), modelId]),
  dimensions: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 16000 })),
});
export type Connection = typeof connectionSchema.Type;
export function publicConnection({ apiKey, ...settings }: Connection) {
  return { ...settings, hasApiKey: !!apiKey };
}

const contentKey = Effect.gen(function* () {
  const hex = Redacted.value(yield* Config.Redacted("CONTENT_KEY"));
  if (!/^[a-f\d]{64}$/i.test(hex)) return yield* failure(500, "invalid_content_key");
  return Buffer.from(hex, "hex");
});
const aad = "semality/system-inference/v1";
const readConnection = Effect.gen(function* () {
  const db = yield* SqlClient.SqlClient;
  const [row] = yield* db<{ inference_connection: string | null }>`SELECT inference_connection FROM system_settings`;
  if (!row) return yield* failure(500, "system_settings_missing");
  return row.inference_connection;
});
const decodeConnection = (box: string) => Effect.gen(function* () {
  const key = yield* contentKey;
  return yield* Effect.try({
    try: () => Schema.decodeUnknownSync(connectionSchema)(JSON.parse(open(key, aad, box).toString())),
    catch: () => failure(500, "invalid_saved_inference_connection"),
  });
});
export const savedConnection = readConnection.pipe(Effect.flatMap(box =>
  box === null ? Effect.succeed(null) : decodeConnection(box)));

export const resolveEndpoint = (fields: Record<string, unknown>, previous: Connection | null) => Effect.gen(function* () {
  const url = typeof fields.baseUrl === "string" ? URL.parse(fields.baseUrl.trim()) : null;
  if (!url || !["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash)
    return yield* failure(400, "invalid_provider_url");
  const baseUrl = url.href.replace(/\/+$/, "");
  // A write-only key can be retained only for exactly the same destination.
  const sameDestination = previous?.baseUrl === baseUrl && previous.protocol === fields.protocol;
  const apiKey = fields.apiKey ?? (sameDestination ? previous.apiKey : "");
  return yield* Schema.decodeUnknownEffect(endpointSchema)({ protocol: fields.protocol, baseUrl, apiKey })
    .pipe(Effect.mapError(() => failure(400, "invalid_provider_endpoint")));
});

export const writeConnection = (input: unknown, section: "all" | "connection" | "models" = "all") => Effect.gen(function* () {
  const db = yield* SqlClient.SqlClient;
  if (input === null && section !== "models") {
    yield* db`UPDATE system_settings SET inference_connection=NULL`;
    return;
  }
  if (!input || typeof input !== "object" || Array.isArray(input))
    return yield* failure(400, "invalid_provider_settings");
  const submitted = input as Record<string, unknown>;
  const previous = yield* savedConnection;
  if (section === "models" && (!previous || previous.protocol !== submitted.protocol || previous.baseUrl !== submitted.baseUrl))
    return yield* failure(409, "inference_destination_changed");
  let fields = submitted;
  if (section === "connection") {
    fields = {
      protocol: submitted.protocol, baseUrl: submitted.baseUrl, apiKey: submitted.apiKey,
      chatModel: previous?.chatModel ?? "", reviewerModel: previous?.reviewerModel ?? "",
      embeddingModel: previous?.embeddingModel ?? "", dimensions: previous?.dimensions ?? 384,
    };
  } else if (section === "models") {
    fields = { ...previous };
    for (const name of ["chatModel", "reviewerModel", "embeddingModel", "dimensions"]) {
      if (Object.hasOwn(submitted, name)) fields[name] = submitted[name];
    }
  }
  const endpoint = yield* resolveEndpoint(fields, previous);
  const connection = yield* Schema.decodeUnknownEffect(connectionSchema)({ ...fields, ...endpoint })
    .pipe(Effect.mapError(() => failure(400, "invalid_provider_settings")));
  if (connection.protocol === "anthropic" && connection.embeddingModel && previous?.embeddingModel !== connection.embeddingModel)
    return yield* failure(400, "invalid_provider_settings");
  const key = yield* contentKey;
  const box = seal(key, aad, Buffer.from(JSON.stringify(connection)));
  yield* db`UPDATE system_settings SET inference_connection=${box}`;
});

export const SystemInference = Context.Reference<Effect.Effect<Connection | null, GatewayError>>(
  "semality/SystemInference", { defaultValue: () => Effect.succeed(null) },
);
export const currentConnection = Effect.flatten(SystemInference);
export const systemInferenceLayer = Layer.effect(SystemInference, Effect.gen(function* () {
  const db = yield* SqlClient.SqlClient;
  let cachedBox: string | null = null;
  let connection: Connection | null = null;
  return Effect.gen(function* () {
    const box = yield* readConnection.pipe(Effect.provideService(SqlClient.SqlClient, db));
    if (box !== cachedBox) {
      connection = box === null ? null : yield* decodeConnection(box);
      cachedBox = box;
    }
    return connection;
  }).pipe(Effect.mapError(() => failure(503, "inference_settings_unavailable")));
}));

// Keep the backend and its index identity together for the duration of each
// operation. Long-lived API and worker processes pick up the next saved config.
export const watchConnection = <A, E>(build: (c: Connection | null) => Effect.Effect<A, E>) =>
  Effect.gen(function* () {
    let connection = yield* currentConnection;
    let value = yield* build(connection);
    const current = Effect.gen(function* () {
      const next = yield* currentConnection;
      if (next !== connection) {
        const updated = yield* build(next);
        value = updated;
        connection = next;
      }
      return value;
    }).pipe(Effect.mapError(() => failure(503, "inference_settings_unavailable")));
    return { ...value, current };
  });
