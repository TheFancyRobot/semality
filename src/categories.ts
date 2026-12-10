import { Effect, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { authenticate } from "./search.ts";
import { definitions, Label } from "./taxonomy.ts";

export const CategoryCatalog = Schema.Struct({
  categories: Schema.Array(
    Schema.Struct({ label: Label, description: Schema.NullOr(Schema.String) }),
  ),
});
export const categoryCatalog = (token: string) =>
  Effect.gen(function* () {
    const db = yield* SqlClient.SqlClient;
    return yield* db.withTransaction(
      Effect.gen(function* () {
        const actor = yield* authenticate(token);
        yield* db`SELECT set_config('gateway.tenant',${actor.tenant_id},true),set_config('gateway.principal',${actor.principal_id},true)`;
        // Only reveal custom label names already present on messages visible to this principal.
        const used = yield* db<{
          label: string;
        }>`SELECT DISTINCT unnest(category_labels) AS label FROM messages
        WHERE category_labels IS NOT NULL AND projection_redacted AND projection_revision=revision`;
        const labels = [
          ...new Set([
            ...Object.keys(definitions),
            ...used.map((r) => r.label),
          ]),
        ].sort();
        return {
          categories: labels.map((label) => ({
            label,
            description: Object.hasOwn(definitions, label)
              ? definitions[label]
              : null,
          })),
        };
      }),
    );
  });
