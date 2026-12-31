import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";
import { PgliteClient } from "@effect/sql-pglite";
import { Cause, Clock, ConfigProvider, Effect } from "effect";
import { openEmbeddedDemo } from "../scripts/embedded-db.ts";
import { watchAccounts } from "../scripts/mailbox-watch.ts";
import { MailboxOwner } from "../src/workspace/owner.ts";
import { connectMailbox } from "../src/mailbox-sync.ts";

test("the local watcher polls both Gmail connections by account", async t => {
  const { openDashboardDemo } = await import("../scripts/dashboard-demo.ts");
  const { run, close } = await openDashboardDemo(0, { background: false });
  t.after(close);
  const other = await run(connectMailbox("gmail", "inbox", undefined, undefined, "private", undefined, undefined, "Second"));
  const seen = new Set<string>(), stop = new AbortController();
  const timeout = setTimeout(() => stop.abort(), 3000);
  t.after(() => clearTimeout(timeout));
  const poll = (provider: string, accountId: string) => Effect.sync(() => {
    assert.equal(provider, "gmail");
    seen.add(accountId);
    if (seen.size === 2) stop.abort();
  });
  await assert.rejects(run(watchAccounts(poll, true).pipe(Effect.scoped), stop.signal));
  assert.equal(seen.size, 2);
  assert.ok(seen.has(other));
});

test("a stalled account does not block the next eligible mailbox or bypass cooldowns", async t => {
  const { db } = await openEmbeddedDemo();
  t.after(() => db.close());
  const tenants: string[] = Array.from({ length: 7 }, () => randomUUID()).sort();
  const owners = tenants.map(() => randomUUID());
  const sibling = randomUUID();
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
    if (i === 5) {
      const other = randomUUID();
      await db.query("INSERT INTO accounts(tenant_id,id,provider) VALUES ($1,$2,'gmail')", [tenant, sibling]);
      await db.query("INSERT INTO collections VALUES ($1,$2,$3)", [tenant, sibling, other]);
      await db.query(`INSERT INTO mailbox_connections(tenant_id,account_id,collection_id,provider,refresh_box,name_box,name_key)
        VALUES ($1,$2,$3,'gmail','fixture','fixture',$4)`, [tenant, sibling, other, randomUUID()]);
    }
  }
  await db.exec("SET ROLE gateway_writer");
  const controller = new AbortController();
  let now = 0, running = 0, peak = 0;
  const calls = tenants.map(() => [] as number[]);
  const siblingCalls: number[] = [];
  const poll = (provider: string, accountId: string) => Effect.gen(function* () {
    const owner = yield* MailboxOwner;
    assert.equal(provider, "gmail");
    const i = tenants.indexOf(owner.tenant);
    assert.equal(owner.principalId, owners[i]);
    if (accountId === sibling) {
      siblingCalls.push(now);
      return;
    }
    calls[i].push(now);
    peak = Math.max(peak, ++running);
    if (i < 3) return yield* Effect.never;
    if (i === 3) return yield* Effect.fail({ code: "not_connected_or_sync_busy", retryAfterSeconds: 97 });
  }).pipe(Effect.ensuring(Effect.sync(() => { if (accountId !== sibling) running--; })));
  const timeout = setTimeout(() => controller.abort(), 4_000);
  t.after(() => clearTimeout(timeout));
  const exit = await Effect.runPromiseExit(Effect.clockWith(clock => {
    const fake: Clock.Clock = Object.assign(Object.create(clock), {
      currentTimeMillis: Effect.sync(() => now),
      sleep: () => Effect.promise(async () => {
        await setImmediate();
        if (calls[5].length && siblingCalls.length && running === 3) {
          if (now === 0) now = 59_000;
          else if (now === 59_000) now = 60_000;
          else if (now === 60_000 && calls[5].length === 2 && siblingCalls.length === 2) now = 96_000;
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
  assert.deepEqual(siblingCalls, [0, 60_000]);
  assert.deepEqual(calls, [[0], [0], [0], [0, 97_000], [0, 60_000], [0, 60_000], []]);
});
