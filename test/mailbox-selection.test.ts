import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { test } from "node:test";
import { Effect, Layer, ManagedRuntime } from "effect";
import { openEmbeddedDemo } from "../scripts/embedded-db.ts";
import {
  connectMailbox,
  editMailboxFolders,
  getMailboxFolders,
  MailSource,
  mailboxStatus,
  syncMailbox,
} from "../src/mailbox-sync.ts";
import { failure } from "../src/services.ts";
import { getMessage } from "../src/message.ts";
import { search } from "../src/search.ts";
import { sanitize, seal } from "../src/privacy.ts";
import { openOriginal } from "../src/mail-projection.ts";
import { providerOriginal } from "../src/review/original.js";
import type { Provider } from "../src/providers/oauth.ts";

test("original links require an authenticated revision and the matching mail provider", () => {
  const key = randomBytes(32);
  const url = "https://outlook.live.com/owa/?ItemID=example";
  const box = seal(key, "original/T/A/M/1", Buffer.from(url));
  assert.equal(openOriginal(key, "hotmail", "T/A/M/1", box), url);
  assert.equal(openOriginal(key, "gmail", "T/A/M/1", box), null);
  assert.equal(openOriginal(key, "hotmail", "T/A/M/2", box), null);
  assert.equal(openOriginal(key, "hotmail", "T/A/M/1", null), null);
  for (const host of ["outlook.office.com", "outlook.office365.com"]) {
    const work = "https://" + host + "/owa/?ItemID=sample";
    assert.equal(providerOriginal("microsoft365", "id", work), work);
  }
  for (const link of [url, "https://outlook.office.com.example/owa/", "http://outlook.office.com/mail/",
    "https://user@outlook.office.com/mail/", "https://outlook.office.com/redirect", "https://outlook.office.com:8443/mail/"])
    assert.equal(providerOriginal("microsoft365", "id", link), null);
  assert.equal(providerOriginal("gmail", "id/?#"), "https://mail.google.com/mail/#all/id%2F%3F%23");
  for (const link of [undefined, "http://outlook.live.com/owa/", "https://outlook.live.com.example/owa/",
    "https://user@outlook.live.com/owa/", "https://outlook.live.com:8080/owa/", "https://outlook.live.com/redirect"])
    assert.equal(providerOriginal("hotmail", "id", link), null);
});

test(
  "folder choices fence first import, historical backfill, immediate removal and in-flight writes",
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
    const alpha = "Folder_A",
      adjacent = "Folder_AA",
      later = "Folder_C";
    const folders = [
      { id: alpha, name: "Sensitive Display Name" },
      { id: adjacent, name: "Archive" },
      { id: later, name: "Old Bills" },
    ];
    let catalog = folders;
    const message = (id: string, marker: string, folderIds: string[]) => ({
      kind: "upsert" as const,
      id,
      thread: "source-thread",
      subject: "Historical receipt",
      body: marker,
      names: [],
      receivedAt: "2010-01-01T00:00:00Z",
      folderIds,
    });
    const gmailRows = [
      message("provider-1", "sundial", [alpha]),
      message("provider-2", "compass", [alpha, adjacent]),
      message("provider-3", "tripod", [adjacent]),
      message("provider-4", "telescope", [later]),
    ];
    const hotmailRows = [message("provider-1", "sextant", [alpha])];
    const entered = Promise.withResolvers<void>(),
      release = Promise.withResolvers<void>();
    let hold = false,
      incorrect = false;
    const pageCalls: {
      provider: Provider;
      cursor: string | null;
      selection: readonly string[] | null;
    }[] = [];
    const refreshes: Provider[] = [];
    const projected: string[] = [];
    const dependency: typeof MailSource.Service = {
      authorize: (p) => Effect.succeed("refresh-" + p),
      refresh: (p) =>
        Effect.sync(() => {
          refreshes.push(p);
          return { accessToken: "access-" + p, refreshToken: undefined };
        }),
      listFolders: () => Effect.succeed(catalog),
      sanitize: (subject, body) =>
        Effect.sync(() => {
          projected.push(body);
          return { subject, body: sanitize(body) };
        }),
      readPage: (provider, _token, cursor, selection) =>
        Effect.gen(function* () {
          pageCalls.push({
            provider,
            cursor,
            selection: selection ? [...selection] : null,
          });
          if (hold) {
            entered.resolve();
            yield* Effect.promise(() => release.promise);
          }
          const records = provider === "gmail" ? gmailRows : hotmailRows;
          const changes = records.filter(
            (m) =>
              selection == null ||
              m.folderIds.some((id) => selection.includes(id)),
          );
          if (incorrect)
            changes.push(
              message("bad-provider-result", "forbiddenmarker", [later]),
            );
          return {
            changes,
            cursor: "page-" + pageCalls.length,
            complete: true,
          };
        }),
    };
    const runtime = ManagedRuntime.make(
      Layer.merge(services, Layer.succeed(MailSource, dependency)),
    );
    t.after(async () => {
      release.resolve();
      await runtime.dispose();
      await db.close();
    });
    async function role(name: "gateway_api" | "gateway_writer") {
      await db.exec("RESET ROLE; SET ROLE " + name);
    }
    function query(q: string) {
      return runtime.runPromise(search(token, { query: q, mode: "keyword" }));
    }
    async function readAllowed(q: string, account: string) {
      const { hits } = await query(q);
      assert.equal(hits.length, 1);
      assert.equal(hits[0].accountId, account);
      const result = await runtime.runPromise(
        getMessage(token, { accountId: account, messageId: hits[0].messageId }),
      );
      assert.equal(result.body, q);
      return hits[0].messageId;
    }
    const edit = (ids: readonly string[]) =>
      runtime.runPromise(
        editMailboxFolders("gmail", () => Effect.succeed(ids)),
      );
    const sync = (p: Provider) => runtime.runPromise(syncMailbox(p));
    await role("gateway_writer");
    await assert.rejects(
      runtime.runPromise(
        connectMailbox("gmail", () =>
          Effect.fail(failure(400, "selection_cancelled")),
        ),
      ),
      { code: "selection_cancelled" },
    );
    assert.deepEqual((await db.query("SELECT id FROM accounts")).rows, []);
    assert.deepEqual(
      (await db.query("SELECT account_id FROM access_grants")).rows,
      [],
    );
    let chose = false;
    const gmail = await runtime.runPromise(
      connectMailbox(
        "gmail",
        (choices) => {
          assert.deepEqual(
            choices.map((f) => f.id).sort(),
            [alpha, adjacent, later].sort(),
          );
          assert.equal(pageCalls.length, 0);
          chose = true;
          return Effect.succeed([alpha]);
        },
        undefined,
        null,
        "indexed",
      ),
    );
    assert.ok(chose);
    assert.equal(pageCalls.length, 0);
    assert.deepEqual(await runtime.runPromise(getMailboxFolders("gmail")), {
      folders,
      selection: [alpha],
    });
    catalog = folders.filter((folder) => folder.id !== alpha);
    assert.equal(
      await runtime.runPromise(
        editMailboxFolders("gmail", (_folders, current) =>
          Effect.succeed(current),
        ),
      ),
      false,
    );
    await assert.rejects(edit([alpha, "unknown"]), {
      code: "unknown_sync_folder",
    });
    catalog = folders;
    await sync("gmail");
    assert.deepEqual(pageCalls[0], {
      provider: "gmail",
      cursor: null,
      selection: [alpha],
    });
    // A previously connected default/all mailbox remains searchable independently.
    const hotmail = await runtime.runPromise(
      connectMailbox("hotmail", undefined, undefined, null, "indexed"),
    );
    await sync("hotmail");
    assert.equal(pageCalls.at(-1)?.selection, null);
    await role("gateway_api");
    await assert.rejects(
      db.query("SELECT folder_keys FROM mailbox_message_folders"),
      /permission denied/,
    );
    const original = await readAllowed("sundial", gmail);
    const shared = await readAllowed("compass", gmail);
    const other = await readAllowed("sextant", hotmail);
    const source = () => runtime.runPromise(getMessage(token, { accountId: gmail, messageId: original }));
    const cited = await source();
    assert.ok("citation" in cited);
    assert.deepEqual(cited.citation, { provider: "gmail", url: "https://mail.google.com/mail/#all/provider-1" });
    assert.equal("citation" in await runtime.runPromise(getMessage(token, { accountId: hotmail, messageId: other })), false);
    assert.notEqual(other, original);
    assert.deepEqual((await query("tripod")).hits, []);
    assert.deepEqual((await query("telescope")).hits, []);

    await role("gateway_writer");
    const projection = () => db.query("SELECT revision,payload,terms::text FROM messages WHERE id=$1", [original]);
    const beforeLink = await projection();
    const link = await db.query<{ original_box: string }>("SELECT original_box FROM messages WHERE id=$1", [original]);
    assert.doesNotMatch(JSON.stringify([link.rows, beforeLink.rows]), /mail\.google|provider-1/);
    await db.query("UPDATE messages SET original_box=NULL WHERE id=$1", [original]);
    await role("gateway_api");
    assert.equal("citation" in await source(), false);
    await role("gateway_writer");
    await sync("gmail");
    assert.deepEqual((await projection()).rows, beforeLink.rows);
    await role("gateway_api");
    assert.deepEqual(await source(), cited);
    await role("gateway_writer");
    const settings = await db.query<{ folder_selection_box: string | null }>(
      "SELECT folder_selection_box FROM mailbox_connections WHERE account_id=$1",
      [gmail],
    );
    const encryptedSelection = settings.rows[0].folder_selection_box;
    assert.ok(encryptedSelection);
    assert.doesNotMatch(encryptedSelection, /Folder_A|Sensitive Display Name/);
    const tagged = await db.query<{ folder_keys: string[] }>(
      "SELECT folder_keys FROM mailbox_message_folders WHERE message_id IN ($1,$2) ORDER BY account_id",
      [original, other],
    );
    assert.equal(tagged.rows.length, 2);
    assert.notDeepEqual(tagged.rows[0].folder_keys, tagged.rows[1].folder_keys);
    incorrect = true;
    await runtime.runPromise(Effect.result(syncMailbox("gmail")));
    incorrect = false;
    assert.ok(!projected.includes("forbiddenmarker"));
    await role("gateway_api");
    assert.deepEqual((await query("forbiddenmarker")).hits, []);

    await role("gateway_writer");
    await edit([adjacent]);
    const removal = await db.query(
      `SELECT
    (SELECT count(*)::int FROM messages WHERE id=$1) AS messages,
    (SELECT count(*)::int FROM members WHERE message_id=$1) AS members,
    (SELECT count(*)::int FROM embedding_jobs WHERE message_id=$1) AS jobs`,
      [original],
    );
    assert.deepEqual(removal.rows, [{ messages: 0, members: 0, jobs: 0 }]);
    await role("gateway_api");
    const lost = await query("sundial");
    assert.deepEqual(lost.hits, []);
    assert.ok(
      !lost.coverage.some((c) => c.accountId === gmail && c.asOf !== null),
    );
    await assert.rejects(
      runtime.runPromise(
        getMessage(token, { accountId: gmail, messageId: original }),
      ),
      { code: "message_unavailable" },
    );
    assert.equal(await readAllowed("compass", gmail), shared);
    assert.equal(await readAllowed("sextant", hotmail), other);
    assert.deepEqual((await query("tripod")).hits, []);
    await role("gateway_writer");
    await sync("gmail");
    assert.deepEqual(pageCalls.at(-1), {
      provider: "gmail",
      cursor: null,
      selection: [adjacent],
    });
    await role("gateway_api");
    await readAllowed("tripod", gmail);
    assert.equal(await readAllowed("compass", gmail), shared);

    // An older worker has an allowed page in memory when its folder is deselected.
    await role("gateway_writer");
    hold = true;
    const pending = sync("gmail");
    await entered.promise;
    await edit([]);
    release.resolve();
    await assert.rejects(pending);
    hold = false;
    const callCount = pageCalls.length,
      refreshCount = refreshes.length;
    await sync("gmail");
    assert.equal(pageCalls.length, callCount);
    assert.equal(refreshes.length, refreshCount);
    const status = await runtime.runPromise(mailboxStatus);
    assert.deepEqual(
      status.map((s) => [s.provider, s.sync_state]),
      [
        ["gmail", "paused"],
        ["hotmail", "idle"],
      ],
    );
    assert.doesNotMatch(
      JSON.stringify(status),
      /folder_selection_box|Folder_A|Sensitive Display Name/,
    );
    await role("gateway_api");
    const empty = await query("compass");
    assert.deepEqual(empty.hits, []);
    await assert.rejects(
      runtime.runPromise(
        getMessage(token, { accountId: gmail, messageId: shared }),
      ),
    );
    assert.equal(await readAllowed("sextant", hotmail), other);
    await role("gateway_writer");
    await edit([alpha, later]);
    await sync("gmail");
    assert.equal(pageCalls.at(-1)?.cursor, null);
    await role("gateway_api");
    assert.equal(await readAllowed("sundial", gmail), original);
    await readAllowed("telescope", gmail);
    // Rows imported before per-message folder provenance existed must become
    // inaccessible as soon as an all-folders owner narrows their selection.
    await role("gateway_writer");
    await db.query("DELETE FROM mailbox_message_folders WHERE account_id=$1", [
      hotmail,
    ]);
    await runtime.runPromise(
      editMailboxFolders("hotmail", () => Effect.succeed([alpha])),
    );
    await role("gateway_api");
    assert.deepEqual((await query("sextant")).hits, []);
    assert.equal(await readAllowed("sundial", gmail), original);
    await role("gateway_writer");
    await sync("hotmail");
    assert.deepEqual(pageCalls.at(-1), {
      provider: "hotmail",
      cursor: null,
      selection: [alpha],
    });
    await role("gateway_api");
    assert.equal(await readAllowed("sextant", hotmail), other);
    const output = JSON.stringify(await query("sundial"));
    assert.doesNotMatch(
      output,
      /Folder_A|Folder_C|Sensitive Display Name|provider-1/,
    );
  },
);
