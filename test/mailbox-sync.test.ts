import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { test } from "node:test";
import { Clock, Duration, Effect, Layer, ManagedRuntime } from "effect";
import { openEmbeddedDemo } from "../scripts/embedded-db.ts";
import {
  connectMailbox,
  disconnectMailbox,
  MailSource,
  mailboxStatus,
  mailboxSyncJobs,
  editMailboxFolders,
  syncMailbox,
} from "../src/mailbox-sync.ts";
import { MailboxError, type MailboxPage } from "../src/providers/mailbox.ts";
import { failure } from "../src/services.ts";
import { search } from "../src/search.ts";
import { sanitize } from "../src/privacy.ts";

test("personal mail resumes after a failed page, enforces owner grants, reconciles changes and revocation", async (t) => {
  const { db, services } = await openEmbeddedDemo();
  const token = randomBytes(32).toString("hex");
  Object.assign(process.env, {
    CONTENT_KEY: randomBytes(32).toString("hex"),
    OAUTH_STORAGE_KEY: randomBytes(32).toString("hex"),
    OWNER_TOKEN: token,
    OWNER_TENANT_ID: randomUUID(),
  });
  const receivedAt = "2016-04-01T00:00:00Z";
  const item = (id: string, body: string) => ({
    kind: "upsert" as const,
    id,
    thread: "source-thread",
    subject: "Receipt",
    body,
    names: [],
    receivedAt,
  });
  const first = item(
    "opaque-source-1",
    "historical sprocket testuser@example.test",
  );
  const later = item("opaque-source-2", "second invoice");
  let detectorDown = true,
    reset = false,
    tokenRevoked = false,
    approvalMissing = false,
    withhold = false,
    gap = false;
  let quotaReplies: number[] = [];
  let sanitizations = 0;
  const cursors: (string | null)[] = [];
  let pending = Promise.withResolvers<void>(),
    entered = Promise.withResolvers<void>();
  const dependency: typeof MailSource.Service = {
    listFolders: () => Effect.succeed([]),
    authorize: () => Effect.succeed("private-refresh"),
    refresh: (_p, refreshToken) =>
      Effect.gen(function* () {
        assert.ok(
          ["private-refresh", "rotated-refresh"].includes(refreshToken),
        );
        if (tokenRevoked) return yield* failure(401, "oauth_grant_invalid");
        return {
          accessToken: "scoped-access",
          refreshToken: "rotated-refresh",
        };
      }),
    readPage: (_p, access, cursor) =>
      Effect.gen(function* () {
        assert.equal(access, "scoped-access");
        cursors.push(cursor);
        if (approvalMissing) return yield* new MailboxError({ code: "reauthorize" });
        if (quotaReplies.length)
          return yield* new MailboxError({ code: "rate_limited", retryAfterSeconds: quotaReplies.shift() });
        if (withhold) {
          entered.resolve();
          yield* Effect.promise(() => pending.promise);
        }
        if (reset && cursor === "cursor3") {
          reset = false;
          return yield* new MailboxError({ code: "reset_required" });
        }
        const page: MailboxPage =
          cursor === null
            ? { changes: [first], complete: false, cursor: "cursor1" }
            : cursor === "cursor1"
              ? {
                  changes: [
                    { ...first, providerPromotion: true },
                    later,
                    ...(gap
                      ? [
                          {
                            kind: "unavailable" as const,
                            id: "big-source",
                            reason: "message_too_large" as const,
                          },
                        ]
                      : []),
                  ],
                  complete: true,
                  cursor: "cursor2",
                }
              : {
                  changes: [
                    { kind: "delete", id: first.id },
                    item(later.id, "revised brass pulley"),
                  ],
                  complete: true,
                  cursor: "cursor3",
                };
        return page;
      }),
    sanitize: (subject, body) => {
      sanitizations++;
      return detectorDown && body === later.body
        ? Effect.fail(failure(503, "detector_offline"))
        : Effect.succeed({ subject, body: sanitize(body) });
    },
  };
  const runtime = ManagedRuntime.make(
    Layer.merge(services, Layer.succeed(MailSource, dependency)),
  );
  t.after(async () => {
    pending.resolve();
    await runtime.dispose();
    await db.close();
  });
  const role = async (name: "gateway_api" | "gateway_writer") =>
    db.exec("RESET ROLE; SET ROLE " + name);
  await role("gateway_writer");
  const gmail = await runtime.runPromise(
    connectMailbox("gmail", undefined, undefined, null, "indexed"),
  );
  assert.equal(
    (await runtime.runPromise(mailboxStatus))[0].sync_state,
    "pending",
  );
  await assert.rejects(
    runtime.runPromise(connectMailbox("gmail", undefined, undefined, null, "indexed")),
    {
      code: "already_connected",
    },
  );
  await assert.rejects(runtime.runPromise(syncMailbox("gmail")), {
    code: "detector_offline",
  });
  const [interrupted] = await runtime.runPromise(mailboxStatus);
  assert.equal(interrupted.messages, 1);
  assert.equal(interrupted.sync_state, "pending");
  assert.equal(interrupted.last_sync_error, "detector_offline");
  const rows = await db.query(
    "SELECT refresh_box,cursor_box FROM mailbox_connections",
  );
  assert.doesNotMatch(
    JSON.stringify(rows.rows),
    /rotated-refresh|private-refresh|cursor1/,
  );
  await role("gateway_api");
  await assert.rejects(
    db.query("SELECT * FROM mailbox_connections"),
    /permission denied/,
  );
  const query = (q: string) =>
    runtime.runPromise(search(token, { mode: "keyword", query: q }));
  const partial = await query("sprocket");
  assert.equal(partial.coverage[0].asOf, null);
  assert.equal(partial.completeForRequestedMode, false);
  assert.deepEqual(partial.coverage[0].reasons, ["import_in_progress"]);
  assert.equal(partial.hits[0].accountId, gmail);
  assert.doesNotMatch(JSON.stringify(partial), /testuser|opaque-source/);
  const messageId = partial.hits[0].messageId;
  await role("gateway_writer");
  await db.query("UPDATE messages SET category_labels=ARRAY['order'],category_source='regex' WHERE id=$1", [messageId]);
  detectorDown = false;
  quotaReplies = [80, 1];
  const delays: number[] = [];
  await runtime.runPromise(Effect.clockWith(clock => {
    const immediate: Clock.Clock = Object.assign(Object.create(clock), {
      sleep: (duration: Duration.Duration) => Effect.sync(() => { delays.push(Duration.toSeconds(duration)); }),
    });
    return syncMailbox("gmail").pipe(Effect.provideService(Clock.Clock, immediate));
  }));
  assert.deepEqual(cursors, [null, "cursor1", "cursor1", "cursor1", "cursor1"]);
  assert.equal(delays.length, 2);
  assert.ok(delays[0] >= 80 && delays[0] <= 85);
  assert.ok(delays[1] >= 120 && delays[1] <= 125);
  const [recovered] = await runtime.runPromise(mailboxStatus);
  assert.equal(recovered.sync_state, "idle");
  assert.equal(recovered.last_sync_error, null);
  assert.deepEqual(
    (
      await db.query<{ revision: number; category_labels: string[] | null }>(
        "SELECT revision,category_labels FROM messages WHERE id=$1",
        [messageId],
      )
    ).rows[0],
    { revision: 1, category_labels: null },
  );
  const checkpoint = async () => (await db.query("SELECT cursor_box FROM mailbox_connections")).rows;
  const beforeDenial = await checkpoint(), count = sanitizations, attemptsBefore = cursors.length;
  approvalMissing = true;
  await assert.rejects(runtime.runPromise(syncMailbox("gmail")), { code: "reauthorize" });
  assert.deepEqual(cursors.slice(attemptsBefore), ["cursor2", "cursor2"]);
  assert.equal(sanitizations, count);
  assert.deepEqual(await checkpoint(), beforeDenial);
  assert.equal((await runtime.runPromise(mailboxStatus))[0].last_sync_error, "reauthorize");
  approvalMissing = false;
  await runtime.runPromise(syncMailbox("gmail"));
  assert.equal(cursors.at(-1), "cursor2");
  assert.equal((await runtime.runPromise(mailboxStatus))[0].last_sync_error, null);
  await role("gateway_api");
  assert.deepEqual((await query("sprocket")).hits, []);
  assert.equal((await query("pulley")).hits.length, 1);
  await role("gateway_writer");
  reset = true;
  await runtime.runPromise(syncMailbox("gmail"));
  await role("gateway_api");
  assert.equal((await query("sprocket")).hits[0].messageId, messageId);
  assert.deepEqual((await query("pulley")).hits, []);
  await role("gateway_writer");
  gap = true;
  await runtime.runPromise(syncMailbox("gmail", true));
  assert.equal((await runtime.runPromise(mailboxStatus))[0].unavailable, 1);
  await role("gateway_api");
  const withGap = await query("sprocket");
  assert.equal(withGap.hits[0].messageId, messageId);
  assert.equal(withGap.completeForRequestedMode, false);
  assert.deepEqual(withGap.coverage[0].reasons, ["messages_unavailable"]);
  await role("gateway_writer");
  gap = false;
  await runtime.runPromise(syncMailbox("gmail", true));
  assert.equal((await runtime.runPromise(mailboxStatus))[0].unavailable, 0);
  const hotmail = await runtime.runPromise(
    connectMailbox("hotmail", undefined, undefined, null, "indexed"),
  );
  withhold = true;
  let syncing: Promise<unknown> | undefined;
  const jobs = mailboxSyncJobs();
  const accepted = await jobs.start("hotmail", effect => {
    const result = runtime.runPromise(effect);
    syncing = result;
    return result;
  });
  assert.deepEqual(accepted, { status: "syncing" });
  assert.ok(syncing);
  await entered.promise;
  assert.deepEqual(
    (await runtime.runPromise(mailboxStatus)).map((s) => [
      s.provider,
      s.sync_state,
    ]),
    [
      ["gmail", "idle"],
      ["hotmail", "syncing"],
    ],
  );
  assert.deepEqual(await jobs.start("hotmail", effect => runtime.runPromise(effect)), { status: "syncing" });
  await assert.rejects(runtime.runPromise(syncMailbox("hotmail")), {
    code: "not_connected_or_sync_busy",
  });
  let drained = false;
  const draining = jobs.drain().then(() => { drained = true; });
  const beforeDisconnect = sanitizations;
  await runtime.runPromise(disconnectMailbox("hotmail"));
  assert.equal(drained, false);
  withhold = false;
  pending.resolve();
  await assert.rejects(syncing, { code: "sync_lease_expired" });
  await draining;
  assert.equal(drained, true);
  assert.equal(sanitizations, beforeDisconnect);
  await assert.rejects(jobs.start("hotmail", effect => runtime.runPromise(effect)), { code: "not_connected_or_sync_busy" });
  assert.ok(
    !(await runtime.runPromise(mailboxStatus)).some(
      (x) => x.account_id === hotmail,
    ),
  );

  await runtime.runPromise(editMailboxFolders("gmail", () => Effect.succeed([]), []));
  assert.deepEqual(await jobs.start("gmail", effect => runtime.runPromise(effect)), { status: "paused" });
  await runtime.runPromise(editMailboxFolders("gmail", () => Effect.succeed(null), null));
  let attempts = 0;
  assert.deepEqual(await jobs.start("gmail", effect => {
    if (++attempts === 1) return Promise.reject(failure(409, "not_connected_or_sync_busy"));
    return runtime.runPromise(effect);
  }), { status: "syncing" });
  await jobs.drain();
  assert.equal(attempts, 3);
  tokenRevoked = true;
  await assert.rejects(runtime.runPromise(syncMailbox("gmail")), {
    code: "oauth_grant_invalid",
  });
  assert.deepEqual(await runtime.runPromise(mailboxStatus), []);
  await role("gateway_api");
  assert.deepEqual((await query("sprocket")).hits, []);
});
