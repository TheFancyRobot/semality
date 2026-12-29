import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { test } from "node:test";
import { Effect, Layer, ManagedRuntime } from "effect";
import { openEmbeddedDemo } from "../scripts/embedded-db.ts";
import {
  connectMailbox,
  disconnectMailbox,
  editMailboxHistory,
  getMailboxFolders,
  getMailboxHistory,
  expireMail,
  workspaceMailboxScope,
  updateMailboxScope,
  MailSource,
  syncMailbox,
} from "../src/mailbox-sync.ts";
import { getMessage } from "../src/message.ts";
import { search } from "../src/search.ts";
import type { Provider } from "../src/providers/oauth.ts";

test(
  "mailbox history applies an inclusive UTC cutoff, widens from history and fences a narrower policy",
  { timeout: 20_000 },
  async (t) => {
    const { db, services } = await openEmbeddedDemo();
    const token = randomBytes(32).toString("hex");
    Object.assign(process.env, {
      CONTENT_KEY: randomBytes(32).toString("hex"),
      OAUTH_STORAGE_KEY: randomBytes(32).toString("hex"),
      OWNER_TOKEN: token,
      OWNER_TENANT_ID: randomUUID(),
    });
    const since = "2012-01-02",
      cutoff = since + "T00:00:00.000Z";
    const recent = "2015-01-01T12:00:00.000Z",
      before = "2012-01-01T23:59:59.999Z";
    const start = "2011-01-01T00:00:00.000Z",
      end = "2016-01-01T00:00:00.000Z";
    const selected = "folder-enabled",
      excluded = "folder-disabled";
    const msg = (
      id: string,
      receivedAt: string,
      body: string,
      folder = selected,
    ) => ({
      kind: "upsert" as const,
      id,
      thread: "source-thread",
      receivedAt,
      subject: "Receipt",
      body,
      names: [],
      folderIds: [folder],
    });
    const rows = [
      msg("a", before, "yesterdaytoken"),
      msg("b", cutoff, "midnighttoken"),
      msg("c", recent, "recenttoken"),
      msg("d", recent, "excludedfoldertoken", excluded),
    ];
    const gmailCalls: {
      cursor: string | null;
      folders: readonly string[] | null;
      since: string | null;
    }[] = [];
    const sanitized: string[] = [];
    const anchors: (string | null | undefined)[] = [];
    let hold = false;
    const entered = Promise.withResolvers<void>(),
      release = Promise.withResolvers<void>();
    const source: typeof MailSource.Service = {
      authorize: (p) => Effect.succeed("refresh-" + p),
      refresh: (p) =>
        Effect.succeed({ accessToken: "access-" + p, refreshToken: undefined }),
      listFolders: () =>
        Effect.succeed([
          { id: selected, name: "Receipts" },
          { id: excluded, name: "Drafts" },
        ]),
      // Deliberately returns records outside the requested policy, like an unfiltered
      // change feed. The application must enforce both filters before redaction.
      readPage: (provider, _token, cursor, folders, requestedSince, _batch, cursorSince) =>
        Effect.gen(function* () {
          if (provider === "hotmail")
            return {
              changes: [msg("a", before, "personalarchive")],
              complete: true,
              cursor: "other-final",
            };
          anchors.push(cursorSince);
          gmailCalls.push({
            cursor,
            folders: folders ?? null,
            since: requestedSince ?? null,
          });
          if (hold) {
            entered.resolve();
            yield* Effect.promise(() => release.promise);
          }
          return {
            changes: rows,
            complete: true,
            cursor: "final-" + gmailCalls.length,
          };
        }),
      sanitize: (subject, body) =>
        Effect.sync(() => {
          sanitized.push(body);
          return { subject, body };
        }),
    };
    const runtime = ManagedRuntime.make(
      Layer.merge(services, Layer.succeed(MailSource, source)),
    );
    t.after(async () => {
      release.resolve();
      await runtime.dispose();
      await db.close();
    });
    const role = (name: "gateway_api" | "gateway_writer") =>
      db.exec("RESET ROLE; SET ROLE " + name);
    const sync = (provider: Provider) =>
      runtime.runPromise(syncMailbox(provider));
    const edit = (date: string | null) =>
      runtime.runPromise(editMailboxHistory("gmail", date));
    const find = (
      account: string,
      query: string,
      receivedRange?: { start: string; end: string },
    ) =>
      runtime.runPromise(
        search(token, {
          mode: "keyword",
          accountIds: [account],
          query,
          ...(receivedRange ? { receivedRange } : {}),
        }),
      );
    async function lookup(account: string, body: string) {
      const result = await find(account, body);
      assert.equal(result.hits.length, 1);
      const messageId = result.hits[0].messageId;
      const detail = await runtime.runPromise(
        getMessage(token, { accountId: account, messageId }),
      );
      assert.equal(detail.body, body);
      return messageId;
    }

    await role("gateway_writer");
    const gmail = await runtime.runPromise(
      connectMailbox(
        "gmail",
        () => Effect.succeed([selected]),
        undefined,
        since,
        "indexed",
      ),
    );
    // A pre-history watcher knows the correct folder fence but cannot claim a bounded account.
    const legacyLease = randomUUID();
    await assert.rejects(
      db.query(
        "UPDATE mailbox_connections SET lease_id=$1, scoped_lease_id=$1 WHERE account_id=$2",
        [legacyLease, gmail],
      ),
      { code: "23514" },
    );
    const beforeDefault = new Date();
    await runtime.runPromise(connectMailbox("hotmail"));
    const defaultSince = await runtime.runPromise(getMailboxHistory("hotmail"));
    const defaultAt = (now: Date) => {
      now.setUTCDate(now.getUTCDate() - 29);
      return now.toISOString().slice(0, 10);
    };
    assert.ok(
      [defaultAt(beforeDefault), defaultAt(new Date())].includes(
        defaultSince ?? "",
      ),
    );
    await runtime.runPromise(disconnectMailbox("hotmail"));
    const hotmail = await runtime.runPromise(
      connectMailbox("hotmail", undefined, undefined, null, "indexed"),
    );
    assert.equal(await runtime.runPromise(getMailboxHistory("gmail")), since);
    assert.equal(await runtime.runPromise(getMailboxHistory("hotmail")), null);
    await assert.rejects(edit("2012-02-30"));
    assert.equal(await runtime.runPromise(getMailboxHistory("gmail")), since);
    await sync("gmail");
    assert.deepEqual(gmailCalls, [
      { cursor: null, folders: [selected], since },
    ]);
    assert.deepEqual([...sanitized].sort(), ["midnighttoken", "recenttoken"]);
    await sync("hotmail");
    await role("gateway_api");
    assert.deepEqual((await find(gmail, "yesterdaytoken")).hits, []);
    assert.deepEqual((await find(gmail, "excludedfoldertoken")).hits, []);
    const midnightId = await lookup(gmail, "midnighttoken");
    const recentId = await lookup(gmail, "recenttoken");
    const hotmailId = await lookup(hotmail, "personalarchive");
    const crossing = await find(gmail, "midnighttoken", { start, end });
    assert.equal(crossing.completeForRequestedMode, false);
    assert.equal(crossing.coverage[0].historyStart, cutoff);
    assert.ok(crossing.coverage[0].reasons.includes("history_start_limit"));
    assert.deepEqual(crossing.coverage[0].completeIntervals, [
      { start: cutoff, end },
    ]);
    const whollyEarlier = await find(gmail, "yesterdaytoken", {
      start,
      end: cutoff,
    });
    assert.deepEqual(whollyEarlier.coverage[0].completeIntervals, []);
    assert.equal(whollyEarlier.completeForRequestedMode, false);
    assert.equal(
      (await find(gmail, "recenttoken", { start: cutoff, end }))
        .completeForRequestedMode,
      true,
    );
    assert.equal(
      (await find(hotmail, "personalarchive", { start, end }))
        .completeForRequestedMode,
      true,
    );

    // Keep one previously indexed vector and compare ciphertext after both edits.
    await role("gateway_writer");
    const vector = Array(384).fill(0);
    vector[0] = 1;
    await db.query(
      "UPDATE messages SET embedding=$2::vector,model='all-minilm:latest' WHERE id=$1",
      [recentId, JSON.stringify(vector)],
    );
    const saved = () =>
      db.query(
        "SELECT revision,payload,embedding::text,model FROM messages WHERE account_id=$1 AND id=$2",
        [gmail, recentId],
      );
    const snapshot = (await saved()).rows;
    await edit(null);
    assert.equal(await runtime.runPromise(getMailboxHistory("gmail")), null);
    assert.deepEqual((await saved()).rows, snapshot);
    await role("gateway_api");
    assert.equal(await lookup(gmail, "midnighttoken"), midnightId);
    assert.deepEqual((await find(gmail, "yesterdaytoken")).hits, []);
    assert.equal(
      (await find(gmail, "yesterdaytoken", { start, end }))
        .completeForRequestedMode,
      false,
    );
    await role("gateway_writer");
    await sync("gmail");
    assert.deepEqual(gmailCalls.at(-1), {
      cursor: null,
      folders: [selected],
      since: null,
    });
    await role("gateway_api");
    const olderId = await lookup(gmail, "yesterdaytoken");
    const page = {
      mode: "keyword",
      query: "receipt",
      accountIds: [gmail],
      limit: 1,
    };
    const cursor = (await runtime.runPromise(search(token, page))).nextCursor;
    assert.ok(cursor);
    assert.notEqual(olderId, hotmailId);
    assert.deepEqual((await find(gmail, "excludedfoldertoken")).hits, []);
    assert.equal(
      (await find(gmail, "yesterdaytoken", { start, end }))
        .completeForRequestedMode,
      true,
    );

    await role("gateway_writer");
    hold = true;
    const slow = sync("gmail");
    await entered.promise;
    await edit("2014-01-01");
    release.resolve();
    await assert.rejects(slow);
    hold = false;
    const stale = await db.query(
      `SELECT
      (SELECT count(*)::int FROM messages WHERE id=ANY($1)) AS messages,
      (SELECT count(*)::int FROM members WHERE message_id=ANY($1)) AS members,
      (SELECT count(*)::int FROM embedding_jobs WHERE message_id=ANY($1)) AS jobs,
      (SELECT count(*)::int FROM mailbox_message_folders WHERE message_id=ANY($1)) AS folders`,
      [[olderId, midnightId]],
    );
    assert.deepEqual(stale.rows, [
      { messages: 0, members: 0, jobs: 0, folders: 0 },
    ]);
    assert.deepEqual((await saved()).rows, snapshot);
    assert.deepEqual(
      (await runtime.runPromise(getMailboxFolders("gmail"))).selection,
      [selected],
    );
    await role("gateway_api");
    await assert.rejects(
      runtime.runPromise(search(token, { ...page, cursor })),
      { code: "stale_cursor" },
    );
    for (const [id, word] of [
      [olderId, "yesterdaytoken"],
      [midnightId, "midnighttoken"],
    ]) {
      assert.deepEqual((await find(gmail, word)).hits, []);
      await assert.rejects(
        runtime.runPromise(
          getMessage(token, { accountId: gmail, messageId: id }),
        ),
        { code: "message_unavailable" },
      );
    }
    assert.equal(await lookup(gmail, "recenttoken"), recentId);
    assert.equal(await lookup(hotmail, "personalarchive"), hotmailId);
    await role("gateway_writer");
    await edit(since);
    await sync("gmail");
    assert.deepEqual(gmailCalls.at(-1), {
      cursor: null,
      folders: [selected],
      since,
    });
    await role("gateway_api");
    assert.equal(await lookup(gmail, "midnighttoken"), midnightId);
    assert.deepEqual((await find(gmail, "yesterdaytoken")).hits, []);
    assert.ok(!sanitized.includes("excludedfoldertoken"));

    await role("gateway_writer");
    const scope = () => runtime.runPromise(workspaceMailboxScope("gmail"));
    const savedScope = await scope();
    const retain = (version: string, days: unknown) =>
      runtime.runPromise(updateMailboxScope("gmail", [selected], since, version, days));
    for (const invalid of [0, 36501, 3.5, "2", false])
      await assert.rejects(retain(savedScope.version, invalid), { code: "invalid_retention_days" });
    await retain(savedScope.version, 2);
    await assert.rejects(retain(savedScope.version, null), { code: "folder_selection_changed" });
    assert.equal((await scope()).retentionDays, 2);
    await assert.rejects(db.query(`UPDATE mailbox_connections SET lease_id=$1,scoped_lease_id=$1,
      history_lease_id=$1,review_lease_id=$1 WHERE account_id=$2`, [randomUUID(),gmail]), { code: "23514" });
    const today = new Date();
    today.setUTCHours(0,0,0,0);
    const yesterday = new Date(+today - 86400000).toISOString();
    rows.push(msg("e", yesterday, "rollingtoken"), msg("f", today.toISOString(), "retainedtoken"));
    await sync("gmail");
    assert.equal(gmailCalls.at(-1)?.since, yesterday.slice(0,10));
    await role("gateway_api");
    const current = await lookup(gmail, "rollingtoken");
    assert.equal((await find(gmail, "rollingtoken",{start,end})).coverage[0].historyStart, yesterday);
    assert.deepEqual((await find(gmail, "recenttoken")).hits, []);
    assert.equal(await lookup(hotmail, "personalarchive"), hotmailId);
    await assert.rejects(db.query("SELECT expire_mail($1,$2)",[process.env.OWNER_TENANT_ID,gmail]), {code:"42501"});

    // Simulate midnight with the watcher stopped, then check logical and physical expiry separately.
    await db.exec("RESET ROLE");
    const deadlines = await db.query<{deadline:Date}>("SELECT retention_until AS deadline FROM messages WHERE id=$1",[current]);
    assert.equal(+deadlines.rows[0].deadline,+today + 86400000);
    await db.query("UPDATE messages SET retention_until=statement_timestamp() WHERE id=$1",[current]);
    await role("gateway_api");
    await assert.rejects(runtime.runPromise(getMessage(token,{accountId:gmail,messageId:current})),{code:"message_unavailable"});
    assert.deepEqual((await find(gmail,"rollingtoken")).hits, []);
    const surviving = await lookup(gmail,"retainedtoken");
    await role("gateway_writer");
    assert.deepEqual(await runtime.runPromise(expireMail), {mailboxes:1,removed:1});
    assert.deepEqual(await runtime.runPromise(expireMail), {mailboxes:1,removed:0});
    await db.exec("RESET ROLE");
    const remaining = await db.query(`SELECT id FROM messages WHERE id=$1 UNION ALL
      SELECT message_id FROM members WHERE message_id=$1 UNION ALL
      SELECT message_id FROM embedding_jobs WHERE message_id=$1 UNION ALL
      SELECT message_id FROM mailbox_message_folders WHERE message_id=$1`,[current]);
    assert.deepEqual(remaining.rows,[]);
    // Fail the first mailbox in sweep order. The peer must still be cleaned up.
    await db.query("UPDATE accounts SET retention_days=36500 WHERE id=$1", [hotmail]);
    await db.query("UPDATE messages SET retention_until=statement_timestamp() WHERE id IN ($1,$2)", [surviving, hotmailId]);
    await db.exec(`CREATE FUNCTION block_first_cleanup() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF OLD.account_id=(SELECT id FROM accounts WHERE retention_days IS NOT NULL ORDER BY tenant_id,id LIMIT 1)
          THEN RAISE EXCEPTION 'fixture failure'; END IF;
        RETURN OLD;
      END $$;
      CREATE TRIGGER fixture_failure BEFORE DELETE ON messages FOR EACH ROW EXECUTE FUNCTION block_first_cleanup();`);
    await role("gateway_writer");
    await assert.rejects(runtime.runPromise(expireMail), { code: "retention_cleanup_failed" });
    await db.exec("RESET ROLE");
    const pending = await db.query("SELECT account_id FROM messages WHERE retention_until<=now()");
    assert.deepEqual(pending.rows, [{ account_id: [gmail, hotmail].sort()[0] }]);
    await db.exec("DROP TRIGGER fixture_failure ON messages");
    await role("gateway_writer");
    assert.deepEqual(await runtime.runPromise(expireMail), { mailboxes: 2, removed: 1 });
    await sync("gmail");
    await db.exec("RESET ROLE");
    const reimported = await db.query("UPDATE messages SET retention_until=statement_timestamp() WHERE id=$1 RETURNING id", [surviving]);
    assert.equal(reimported.rows.length, 1);
    await role("gateway_writer");
    await retain((await scope()).version,null);
    assert.equal((await scope()).retentionDays,null);
    await role("gateway_api");
    assert.deepEqual((await find(gmail,"retainedtoken")).hits,[]);

    // Advance only the rolling window in this disposable database, leaving the provider cursor intact.
    await role("gateway_writer");
    await retain((await scope()).version, 2);
    await sync("gmail");
    const checkpoint = "final-" + gmailCalls.length;
    await db.exec("RESET ROLE");
    await db.query("UPDATE messages SET reviewed_labels='owner-note' WHERE id=$1", [surviving]);
    await db.exec(`CREATE OR REPLACE FUNCTION retained_history_start(fixed date, days integer)
      RETURNS date LANGUAGE sql STABLE AS $$
      SELECT greatest(fixed,(statement_timestamp() AT TIME ZONE 'UTC')::date - days + 2) $$`);
    await role("gateway_writer");
    await sync("gmail");
    assert.equal(gmailCalls.at(-1)?.cursor, checkpoint);
    assert.equal(gmailCalls.at(-1)?.since, today.toISOString().slice(0,10));
    assert.equal(anchors.at(-1), yesterday.slice(0,10));
    assert.deepEqual((await db.query("SELECT reviewed_labels FROM messages WHERE id=$1", [surviving])).rows,
      [{ reviewed_labels: "owner-note" }]);
  },
);
