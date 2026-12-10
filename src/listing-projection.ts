import { Effect } from "effect";
import { SqlClient } from "effect/sql";
import type { Fragment } from "effect/sql/Statement";
import { decrypt } from "./privacy.ts";
import { Content, failure } from "./services.ts";

type StoredProjection = {
  tenant_id: string;
  account_id: string;
  id: string;
  revision: number;
  payload: string;
};

function checkProjection(key: Buffer, row: StoredProjection) {
  return Effect.try({
    try: () =>
      decrypt(
        key,
        [row.tenant_id, row.account_id, row.id, row.revision].join("/"),
        row.payload,
      ).redacted === true,
    catch: () => failure(503, "listing_projection_unavailable"),
  });
}

// Older ciphertext carries its own authenticated provenance. Only a positive
// redaction flag qualifies. Do not infer it from the current operator setting.
export const backfillListingProjections = Effect.gen(function* () {
  const db = yield* SqlClient.SqlClient;
  const { key } = yield* Content;
  let checked = 0;
  while (true) {
    const count = yield* db.withTransaction(
      Effect.gen(function* () {
        const rows =
          yield* db<StoredProjection>`SELECT tenant_id,account_id,id,revision,payload
        FROM messages WHERE projection_revision IS DISTINCT FROM revision
        ORDER BY tenant_id,account_id,id LIMIT 16 FOR UPDATE`;
        for (const row of rows) {
          const redacted = yield* checkProjection(key, row);
          yield* db`UPDATE messages SET projection_revision=revision,projection_redacted=${redacted}
          WHERE tenant_id=${row.tenant_id} AND account_id=${row.account_id} AND id=${row.id}`;
        }
        return rows.length;
      }),
    );
    checked += count;
    if (count < 16) return checked;
  }
});

// The API can start before the writer finishes a schema upgrade. Check just
// the remaining scoped rows, in bounded batches, under the caller's RLS role.
export const listingEligibility = (scope: Fragment) =>
  Effect.gen(function* () {
    const db = yield* SqlClient.SqlClient;
    const { key } = yield* Content;
    const verified = db`(m.projection_revision=m.revision AND m.projection_redacted)`;
    const legacy: [string, string][] = [];
    let after = db``;
    while (true) {
      const rows =
        yield* db<StoredProjection>`SELECT m.tenant_id,m.account_id,m.id,m.revision,m.payload
      FROM messages m WHERE ${scope} AND m.projection_revision IS DISTINCT FROM m.revision ${after}
      ORDER BY m.account_id,m.id LIMIT 16`;
      for (const row of rows) {
        if (yield* checkProjection(key, row))
          legacy.push([row.account_id, row.id]);
      }
      if (rows.length < 16) break;
      const last = rows[rows.length - 1];
      after = db`AND (m.account_id,m.id) > (${last.account_id}::uuid,${last.id}::uuid)`;
    }
    if (!legacy.length) return verified;
    return db`(${verified} OR (m.account_id,m.id) IN (
    SELECT (item->>0)::uuid,(item->>1)::uuid FROM jsonb_array_elements(${JSON.stringify(legacy)}::jsonb) item))`;
  });
