import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";
import { PgliteClient } from "@effect/sql-pglite";
import { Cause, Clock, ConfigProvider, Effect } from "effect";
import { openEmbeddedDemo } from "../scripts/embedded-db.ts";
import { watchAccounts } from "../scripts/mailbox-watch.ts";
import { MailboxOwner } from "../src/workspace/owner.ts";

test("a stalled account does not block the next eligible mailbox or bypass cooldowns", async t => {
  const { db } = await openEmbeddedDemo();
  t.after(() => db.close());
  const tenants: string[] = Array.from({ length: 7 }, () => randomUUID()).sort();
  const owners = tenants.map(() => randomUUID());
  for (const [i, tenant] of tenants.entries()) {
    const owner = owners[i], user = randomUUID(), account = randomUUID(), collection = randomUUID();
    await db.query("INSERT INTO principals VALUES ($1,$2,$3)", [tenant, owner, randomUUID()]);
    await db.query("INSERT INTO workspaces(tenant_id,owner_id) VALUES ($1,$2)", [tenant, owner]);
    await db.query(`INSERT INTO user_accounts(id,username,password_hash,global_role,disabled_at)
      VALUES ($1,$2,'fixture','user',$3)`, [user, "watch." + i, i === 6 ? new Date().toISOString() : null]);
    await db.query("INSERT INTO user_workspaces VALUES ($1,$2,$3)", [user, tenant, randomUUID()]);
    await db.query("INSERT INTO accounts(tenant_id,id,provider) VALUES ($1,$2,'gmail')", [tenant, account]);
    await db.query("INSERT INTO collections VALUES ($1,$2,$3)", [tenant, account, collection]);
    await db.query(`INSERT INTO mailbox_connections(tenant_id,account_id,collection_id,provider,refresh_box)
      VALUES ($1,$2,$3,'gmail','fixture')`, [tenant, account, collection]);
  }
  await db.exec("SET ROLE gateway_writer");
  const controller = new AbortController();
  let now = 0, running = 0, peak = 0;
  const calls = tenants.map(() => [] as number[]);
  const poll = () => Effect.gen(function* () {
    const owner = yield* MailboxOwner;
    const i = tenants.indexOf(owner.tenant);
    assert.equal(owner.principalId, owners[i]);
    calls[i].push(now);
    peak = Math.max(peak, ++running);
    if (i < 3) return yield* Effect.never;
    if (i === 3) return yield* Effect.fail({ code: "not_connected_or_sync_busy", retryAfterSeconds: 97 });
  }).pipe(Effect.ensuring(Effect.sync(() => { running--; })));
  const timeout = setTimeout(() => controller.abort(), 4_000);
  t.after(() => clearTimeout(timeout));
  const exit = await Effect.runPromiseExit(Effect.clockWith(clock => {
    const fake: Clock.Clock = Object.assign(Object.create(clock), {
      currentTimeMillis: Effect.sync(() => now),
      sleep: () => Effect.promise(async () => {
        await setImmediate();
        if (calls[5].length && running === 3) {
          if (now === 0) now = 59_000;
          else if (now === 59_000) now = 60_000;
          else if (now === 60_000 && calls[5].length === 2) now = 96_000;
          else if (now === 96_000) now = 97_000;
          else if (now === 97_000 && calls[3].length > 1) controller.abort();
        }
      }),
    });
    return watchAccounts(poll).pipe(Effect.provideService(Clock.Clock, fake));
  }).pipe(
    Effect.scoped,
    Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromEnvRecord({ OAUTH_STORAGE_KEY: "ab".repeat(32) })),
    Effect.provide(PgliteClient.layer({ liveClient: db })),
  ), { signal: controller.signal });
  assert.equal(exit._tag, "Failure");
  assert.ok(Cause.hasInterruptsOnly(exit.cause), Cause.pretty(exit.cause));
  assert.equal(running, 0);
  assert.equal(peak, 4);
  assert.deepEqual(calls, [[0], [0], [0], [0, 97_000], [0, 60_000], [0, 60_000], []]);
});
