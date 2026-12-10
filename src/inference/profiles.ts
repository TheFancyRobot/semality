import { Config, ConfigProvider, Context, Effect, Layer } from "effect";
import { SqlClient } from "effect/sql";
import { systemInferenceLayer } from "./system-provider.ts";
import { failure } from "../errors.ts";

// Profiles select operator-provisioned connections for the indexed classifier
// and embeddings. Private review inference supplies its own local-only config.
export const inferenceProfiles = Effect.gen(function* () {
  const raw = yield* Config.String("INFERENCE_PROFILES").pipe(Config.withDefault(""));
  const names = raw.split(",").map((name) => name.trim()).filter(Boolean);
  if (names.some((name) => !/^[a-z][a-z0-9_]{0,31}$/.test(name) || name === "default"))
    return yield* failure(500, "invalid_inference_profiles");
  return ["default", ...new Set(names)];
});

export const profileConfig = (name: string) => Effect.gen(function* () {
  const base = yield* ConfigProvider.ConfigProvider;
  if (name === "default") return base;
  if (!(yield* inferenceProfiles).includes(name))
    return yield* failure(400, "unknown_inference_profile");
  const prefix = "INFERENCE_" + name.toUpperCase() + "_";
  // A named profile never inherits another connection's endpoint, task key or model.
  // Host-level proxy and cloud identities stay shared.
  const connectionKey = /^(CLASSIFIER|EMBEDDING)_(PROVIDER|URL|MODEL|API_KEY)$|^CLASSIFIER_OUTPUT$|^EMBEDDING_DIMENSIONS$/;
  const provider = ConfigProvider.mapInput(base, (path) =>
    path.length === 1 && typeof path[0] === "string" && connectionKey.test(path[0])
      ? [prefix + path[0]]
      : path);
  for (const task of ["CLASSIFIER", "EMBEDDING"]) {
    if (!(yield* provider.load([task + "_PROVIDER"]))?.value)
      return yield* failure(400, "invalid_inference_profile");
  }
  return provider;
});

const activeProfile = Context.Reference<string>("semality/IndexedInferenceProfile", {
  defaultValue: () => "default",
});

export const withIndexedInference = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const provider = yield* profileConfig(yield* activeProfile);
    return yield* Effect.provideService(effect, ConfigProvider.ConfigProvider, provider);
  });

const selectedProfile = Layer.effect(activeProfile, Effect.gen(function* () {
  const db = yield* SqlClient.SqlClient;
  const [row] = yield* db<{ inference_profile: string }>`SELECT inference_profile FROM system_settings`;
  if (!row) return yield* failure(500, "system_settings_missing");
  return row.inference_profile;
}));

export const inferenceProfileLayer = Layer.merge(selectedProfile, systemInferenceLayer);
