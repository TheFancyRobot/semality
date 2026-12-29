import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import test from "node:test";
import { ConfigProvider, Effect, Layer, ManagedRuntime } from "effect";
import { openEmbeddedDemo } from "../scripts/embedded-db.ts";
import { MailSource, connectMailbox, syncMailbox } from "../src/mailbox-sync.ts";
import { decrypt } from "../src/privacy.ts";
import { rotateRefreshKey } from "../src/refresh-key.ts";

const secret = () => randomBytes(32).toString("hex");
test("a fresh dedicated key can rotate before a mailbox establishes the active fingerprint", async t => {
  const { db, services } = await openEmbeddedDemo();
  t.after(() => db.close());
  await db.exec("SET ROLE gateway_writer");
  const config = ConfigProvider.layer(ConfigProvider.fromEnvRecord({
    CONTENT_KEY: secret(), OAUTH_STORAGE_KEY: secret(), MAILBOX_REFRESH_KEY: secret(), MAILBOX_NEXT_REFRESH_KEY: secret(),
  }));
  const rotate = () => Effect.runPromise(rotateRefreshKey.pipe(Effect.provide(services.pipe(Layer.provideMerge(config)))));
  assert.deepEqual(await rotate(), { rotated: 0, alreadyActive: false });
  assert.deepEqual(await rotate(), { rotated: 0, alreadyActive: true });
});

for (const mode of ["legacy", "dedicated"]) {
  test(mode + " refresh keys rotate atomically and fence stale sync processes", async t => {
    const { db, services } = await openEmbeddedDemo();
    const settings: Record<string,string> = {
      CONTENT_KEY: secret(), OWNER_TOKEN: secret(), OWNER_TENANT_ID: randomUUID(),
      OAUTH_STORAGE_KEY: secret(), MAILBOX_NEXT_REFRESH_KEY: secret(),
    };
    if (mode === "dedicated") settings.MAILBOX_REFRESH_KEY = secret();
    const initial = settings.MAILBOX_REFRESH_KEY ?? settings.OAUTH_STORAGE_KEY;
    let refreshes = 0;
    const source = Layer.succeed(MailSource, {
      authorize: provider => Effect.succeed("token-" + provider),
      refresh: (provider, token) => {
        refreshes++;
        assert.equal(token, "token-" + provider);
        return Effect.succeed({ accessToken: "access", refreshToken: "replaced-" + provider });
      },
      listFolders: () => Effect.succeed([]),
      readPage: () => Effect.succeed({ changes: [], complete: true, cursor: "done" }),
      sanitize: (subject, body) => Effect.succeed({ subject, body }),
    });
    const config = ConfigProvider.layer(ConfigProvider.fromEnvRecord(settings));
    const runtime = ManagedRuntime.make(Layer.merge(services,source).pipe(Layer.provideMerge(config)));
    t.after(async () => { await runtime.dispose(); await db.close(); });
    await db.exec("SET ROLE gateway_writer");
    for (const provider of ["gmail","hotmail"] as const)
      await runtime.runPromise(connectMailbox(provider,undefined,null,null,"indexed"));
    const boxes = async () => (await db.query<{ account_id: string; provider: string; refresh_box: string }>(
      "SELECT account_id,provider,refresh_box FROM mailbox_connections ORDER BY account_id",
    )).rows;
    const original = await boxes();
    await assert.rejects(runtime.runPromise(rotateRefreshKey.pipe(Effect.provideService(
      ConfigProvider.ConfigProvider, ConfigProvider.fromEnvRecord({ ...settings, MAILBOX_REFRESH_KEY: secret() })))),
      { code: "refresh_key_mismatch" });
    assert.deepEqual(await boxes(), original);
    const replace = (box: string) => db.query("UPDATE mailbox_connections SET refresh_box=$1 WHERE account_id=$2",
      [box, original[1].account_id]);
    await replace(original[0].refresh_box);
    await assert.rejects(runtime.runPromise(rotateRefreshKey), { code: "refresh_key_rotation_failed" });
    assert.equal((await boxes())[0].refresh_box, original[0].refresh_box);
    await replace(original[1].refresh_box);
    assert.deepEqual(await runtime.runPromise(rotateRefreshKey), { rotated: 2, alreadyActive: false });
    assert.deepEqual(await runtime.runPromise(rotateRefreshKey), { rotated: 0, alreadyActive: true });
    await assert.rejects(runtime.runPromise(syncMailbox("gmail")), { code: /refresh_key/ });
    assert.equal(refreshes, 0);
    const active = settings.MAILBOX_NEXT_REFRESH_KEY;
    await runtime.runPromise(syncMailbox("gmail").pipe(Effect.provideService(
      ConfigProvider.ConfigProvider, ConfigProvider.fromEnvRecord({ ...settings, MAILBOX_REFRESH_KEY: active }))));
    assert.equal(refreshes, 1);
    for (const row of await boxes()) {
      const aad = [settings.OWNER_TENANT_ID, row.account_id, "refresh"].join("/");
      assert.throws(() => decrypt(Buffer.from(initial,"hex"),aad,row.refresh_box));
      const token = decrypt(Buffer.from(active,"hex"),aad,row.refresh_box).body;
      assert.equal(token, row.provider === "gmail" ? "replaced-gmail" : "token-hotmail");
    }
    await db.exec("RESET ROLE; SET ROLE gateway_api");
    await assert.rejects(db.query("SELECT * FROM mailbox_refresh_key"), /permission denied/);
  });
}
