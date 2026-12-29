import { createHash } from "node:crypto";
import { Config, Effect, Redacted } from "effect";
import { SqlClient } from "effect/sql";
import { failure } from "./errors.ts";
import { decrypt, encrypt } from "./privacy.ts";

const fingerprint = (key: Buffer) => createHash("sha256").update(key).digest("hex");
const configured = (name: string) => Effect.gen(function* () {
  const secret = yield* Config.Redacted(name).pipe(Config.withDefault(null));
  if (secret === null) return null;
  const hex = Redacted.value(secret);
  if (!/^[a-f0-9]{64}$/i.test(hex)) return yield* failure(500, "invalid_refresh_key");
  return Buffer.from(hex, "hex");
});

// Hold this lock until the token write or provider refresh commits.
export const refreshKey = (legacy: Buffer, initialize = false) => Effect.gen(function* () {
  const db = yield* SqlClient.SqlClient;
  const key = yield* configured("MAILBOX_REFRESH_KEY");
  const [active] = yield* db<{ fingerprint: string | null }>`SELECT fingerprint FROM mailbox_refresh_key
    ${initialize ? db`FOR UPDATE` : db`FOR SHARE`}`;
  if (!active) return yield* failure(500, "refresh_key_unavailable");
  if (active.fingerprint === null && !key) return legacy;
  if (!key || key.equals(legacy)) return yield* failure(500, "invalid_refresh_key");
  if (active.fingerprint === fingerprint(key)) return key;
  if (initialize && active.fingerprint === null && !(yield* db`SELECT 1 FROM mailbox_connections LIMIT 1`).length) {
    yield* db`UPDATE mailbox_refresh_key SET fingerprint=${fingerprint(key)}`;
    return key;
  }
  return yield* failure(409, "refresh_key_mismatch");
});

export const rotateRefreshKey = Effect.gen(function* () {
  const db = yield* SqlClient.SqlClient;
  const legacy = yield* configured("OAUTH_STORAGE_KEY");
  const next = yield* configured("MAILBOX_NEXT_REFRESH_KEY");
  if (!legacy || !next || legacy.equals(next)) return yield* failure(400, "invalid_refresh_key");
  return yield* db.withTransaction(Effect.gen(function* () {
    const [active] = yield* db<{ fingerprint: string | null }>`SELECT fingerprint FROM mailbox_refresh_key FOR UPDATE`;
    if (!active) return yield* failure(500, "refresh_key_unavailable");
    if (active.fingerprint === fingerprint(next)) return { rotated: 0, alreadyActive: true };
    const current = yield* refreshKey(legacy, true);
    let rotated = 0;
    type Row = { tenant_id: string; account_id: string; refresh_box: string };
    let last: Row | undefined;
    while (true) {
      const rows: readonly Row[] = yield* db<Row>`SELECT tenant_id,account_id,refresh_box FROM mailbox_connections
        ${last ? db`WHERE (tenant_id,account_id)>(${last.tenant_id},${last.account_id})` : db``}
        ORDER BY tenant_id,account_id LIMIT 100 FOR UPDATE`;
      if (!rows.length) break;
      for (const row of rows) {
        const identity = [row.tenant_id, row.account_id, "refresh"].join("/");
        const box = yield* Effect.try({
          try: () => encrypt(next, identity, decrypt(current, identity, row.refresh_box)),
          catch: () => failure(409, "refresh_key_rotation_failed"),
        });
        yield* db`UPDATE mailbox_connections SET refresh_box=${box}
          WHERE tenant_id=${row.tenant_id} AND account_id=${row.account_id}`;
        rotated++;
      }
      last = rows.at(-1);
    }
    yield* db`UPDATE mailbox_refresh_key SET fingerprint=${fingerprint(next)}`;
    return { rotated, alreadyActive: false };
  }));
});
