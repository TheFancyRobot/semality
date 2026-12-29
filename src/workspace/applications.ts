import { createHash, randomBytes, randomUUID } from "node:crypto";
import { Effect, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { failure } from "../errors.ts";
import { ensureOwner, unpackSelection } from "../mailbox-sync.ts";
import type { Owner } from "./store.ts";

const id = Schema.String.check(Schema.isUUID());
const version = Schema.Int.check(Schema.isGreaterThan(0));
const edit = Schema.Struct({ id, version });
const save = Schema.Struct({
  action: Schema.Literal("application.save"),
  client: Schema.optionalKey(edit),
  name: Schema.String.check(Schema.isBetweenLength(1, 80), Schema.isPattern(/^[^\x00-\x1f\x7f]+$/u)),
  days: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 365 })),
  readMessages: Schema.Boolean,
  accounts: Schema.Array(Schema.Struct({ id, version: Schema.String })).check(Schema.isBetweenLength(1, 2)),
});
const mutation = Schema.Union([save, Schema.Struct({ action: Schema.Literal("application.revoke"), client: edit })]);

export const applicationGrants = (tenant: string) => Effect.gen(function* () {
  const db = yield* SqlClient.SqlClient;
  return yield* db`SELECT c.id,c.name,c.version,c.expires_at::text,c.expires_at<=now() AS expired,
    coalesce(bool_or(g.read_messages),false) AS read_messages,
    coalesce(json_agg(g.account_id ORDER BY g.account_id) FILTER (WHERE g.account_id IS NOT NULL),'[]') AS accounts
    FROM application_clients c LEFT JOIN access_grants g ON (g.tenant_id,g.principal_id)=(c.tenant_id,c.id)
    WHERE c.tenant_id=${tenant} AND c.revoked_at IS NULL GROUP BY c.tenant_id,c.id ORDER BY lower(c.name),c.id`;
});

export const changeApplication = (o: Owner, input: unknown,
  authorize: Effect.Effect<unknown, unknown, SqlClient.SqlClient>) => Effect.gen(function* () {
  const fields = yield* Schema.decodeUnknownEffect(mutation)(input, { onExcessProperty: "error" })
    .pipe(Effect.mapError(() => failure(400, "invalid_application")));
  const db = yield* SqlClient.SqlClient;
  return yield* db.withTransaction(Effect.gen(function* () {
    yield* authorize;
    const [workspace] = yield* db<{owner_id: string}>`SELECT owner_id FROM workspaces WHERE tenant_id=${o.tenant} FOR UPDATE`;
    if (!workspace || workspace.owner_id !== (yield* ensureOwner)) return yield* failure(403, "owner_mismatch");
    const client = fields.client?.id ?? randomUUID();
    const scope = db`tenant_id=${o.tenant} AND id=${client}`;
    const grants = [];
    if (fields.action === "application.save") {
      const name = fields.name.trim();
      if (!name) return yield* failure(400, "invalid_application");
      const conflicts = yield* db`SELECT id FROM application_clients WHERE tenant_id=${o.tenant}
        AND revoked_at IS NULL AND lower(name)=lower(${name}) AND id<>${client}`;
      if (conflicts.length) return yield* failure(409, "application_name_taken");
      const rows = yield* db<{ account_id: string; collection_id: string; version: string; folder_selection_box: string | null }>`
        SELECT c.account_id,c.collection_id,c.share_scope_version::text AS version,c.folder_selection_box
        FROM mailbox_connections c JOIN accounts a ON (a.tenant_id,a.id)=(c.tenant_id,c.account_id)
        JOIN access_grants g ON (g.tenant_id,g.account_id,g.collection_id)=(c.tenant_id,c.account_id,c.collection_id)
        WHERE c.tenant_id=${o.tenant} AND c.account_id IN ${db.in(fields.accounts.map(a => a.id))}
          AND a.review_principal IS NULL AND g.principal_id=${workspace.owner_id} AND g.read_messages
        ORDER BY c.account_id FOR SHARE OF c,a,g`;
      if (rows.length !== fields.accounts.length || rows.some(row =>
        !fields.accounts.some(a => a.id.toLowerCase() === row.account_id && a.version === row.version) ||
        unpackSelection(o.key, o.tenant, row.account_id, row.folder_selection_box)?.length === 0))
        return yield* failure(409, "application_scope_changed");
      grants.push(...rows);
    }
    if (fields.client) {
      const [active] = yield* db`SELECT id FROM application_clients WHERE ${scope}
        AND version=${fields.client.version} AND revoked_at IS NULL FOR UPDATE`;
      if (!active) return yield* failure(409, "application_changed");
    }
    const credential = "app_" + randomBytes(32).toString("hex");
    const hash = createHash("sha256").update(credential).digest("hex");
    const read = fields.action === "application.save" && fields.readMessages;
    if (fields.client) {
      yield* db`UPDATE principals SET token_hash=${hash} WHERE ${scope}`;
      yield* db`DELETE FROM access_grants WHERE tenant_id=${o.tenant} AND principal_id=${client}`;
    } else {
      yield* db`INSERT INTO principals (tenant_id,id,token_hash) VALUES (${o.tenant},${client},${hash})`;
    }
    if (fields.action === "application.revoke") {
      yield* db`UPDATE application_clients SET revoked_at=now(),version=version+1 WHERE ${scope}`;
    } else {
      yield* db`INSERT INTO application_clients (tenant_id,id,name,expires_at)
        VALUES (${o.tenant},${client},${fields.name.trim()},now()+${fields.days}::int*interval '1 day')
        ON CONFLICT (tenant_id,id) DO UPDATE SET name=excluded.name,expires_at=excluded.expires_at,
          version=application_clients.version+1`;
      for (const row of grants)
        yield* db`INSERT INTO access_grants (tenant_id,principal_id,account_id,collection_id,read_messages)
          VALUES (${o.tenant},${client},${row.account_id},${row.collection_id},${read})`;
    }
    const operation = fields.action === "application.revoke" ? "revoke" : fields.client ? "replace" : "issue";
    yield* db`INSERT INTO application_events (tenant_id,client_id,version,operation,account_ids,read_messages,expires_at)
      SELECT tenant_id,id,version,${operation},ARRAY(SELECT account_id FROM access_grants
        WHERE tenant_id=${o.tenant} AND principal_id=${client}),${read},expires_at FROM application_clients WHERE ${scope}`;
    return fields.action === "application.revoke" ? {} : { id: client, credential };
  }));
});
