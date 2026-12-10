import { ConfigProvider, Effect } from "effect";
import { SqlClient } from "effect/sql";
import { failure } from "../errors.ts";
import { classifierConfig } from "../classifier.ts";
import { inferenceProfiles, profileConfig } from "../inference/profiles.ts";
import { embeddingConfig } from "../services.ts";
import type { IdentityConfig } from "./auth.ts";
import { audit } from "./store.ts";

export const systemSettings = (defaults: Pick<IdentityConfig, "publicSignup" | "multiTenant">) =>
  Effect.gen(function* () {
    const db = yield* SqlClient.SqlClient;
    const [row] = yield* db<{
      public_signup: boolean | null;
      multi_tenant: boolean | null;
      inference_profile: string;
    }>`SELECT public_signup,multi_tenant,inference_profile FROM system_settings`;
    if (!row) return yield* failure(500, "system_settings_missing");
    return {
      publicSignup: row.public_signup ?? defaults.publicSignup,
      multiTenant: row.multi_tenant ?? defaults.multiTenant,
      overrides: { publicSignup: row.public_signup, multiTenant: row.multi_tenant },
      inferenceProfile: row.inference_profile,
    };
  });

export const setFeatureFlag = (name: unknown, value: unknown, actor: string) =>
  Effect.gen(function* () {
    if ((name !== "publicSignup" && name !== "multiTenant") || (value !== null && typeof value !== "boolean"))
      return yield* failure(400, "invalid_option");
    const db = yield* SqlClient.SqlClient;
    const column = name === "publicSignup" ? db`public_signup` : db`multi_tenant`;
    yield* db`UPDATE system_settings SET ${column}=${value}`;
    yield* audit("flag." + name + ".write", { actor });
    return { name, value };
  });

export const setInferenceProfile = (name: unknown, actor: string) =>
  Effect.gen(function* () {
    if (typeof name !== "string" || !(yield* inferenceProfiles).includes(name))
      return yield* failure(400, "unknown_inference_profile");
    const provider = yield* profileConfig(name);
    yield* Effect.all([classifierConfig, embeddingConfig]).pipe(
      Effect.provideService(ConfigProvider.ConfigProvider, provider),
      Effect.mapError(() => failure(400, "invalid_inference_profile")),
    );
    const db = yield* SqlClient.SqlClient;
    yield* db`UPDATE system_settings SET inference_profile=${name}`;
    yield* audit("inference.profile.write", { actor });
    return { inferenceProfile: name };
  });
