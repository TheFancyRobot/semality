import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { Clock, Duration, Effect } from "effect";
import {
  gmailImportPacer,
  listFolders,
  MailboxError,
  readPage,
  type MailboxPage,
} from "../src/providers/mailbox.ts";

const token = "synthetic-access-token";
const json = (value: unknown, status = 200) => Response.json(value, { status });
const data = (value: string) =>
  Buffer.from(value, "utf8").toString("base64url");
function mockProvider(
  t: TestContext,
  handler: (url: URL, headers: Headers) => Response,
) {
  const calls: URL[] = [];
  t.mock.method(
    globalThis,
    "fetch",
    async (input: URL | string | Request, init: RequestInit) => {
      const url = new URL(String(input));
      calls.push(url);
      assert.equal(init.method, "GET");
      assert.equal(init.redirect, "error");
      const headers = new Headers(init.headers);
      assert.equal(headers.get("authorization"), "Bearer " + token);
      assert.ok(!url.toString().includes(token));
      return handler(url, headers);
    },
  );
  return calls;
}
const gm = (id: string) => ({
  id,
  threadId: "thread",
  internalDate: "1293840000000",
  labelIds: ["INBOX"],
  payload: {
    mimeType: "multipart/mixed",
    headers: [
      {
        name: "From",
        value: "=?UTF-8?Q?Morgan_Sample?= <sender@example.invalid>",
      },
      { name: "To", value: "team@example.invalid" },
      { name: "Subject", value: "=?UTF-8?Q?2011_receipt?=" },
    ],
    parts: [
      {
        mimeType: "multipart/alternative",
        parts: [
          {
            mimeType: "text/plain",
            body: { data: data("Stored bicycle receipt"), size: 21 },
          },
          {
            mimeType: "text/html",
            body: { data: data("<p>Duplicated HTML</p>") },
          },
        ],
      },
      {
        mimeType: "text/plain",
        filename: "secret.txt",
        body: { attachmentId: "never-requested" },
      },
      {
        mimeType: "text/plain",
        headers: [{ name: "Content-Disposition", value: "attachment" }],
        body: { data: data("private attachment") },
      },
    ],
  },
});
const read = (p: "gmail" | "hotmail" | "microsoft365", cursor: string | null) =>
  Effect.runPromise(readPage(p, token, cursor));

test("Gmail takes an anchor before listing, fetches historical mail, then reconciles changes and resumes", async (t) => {
  const anchor = "700",
    next = "historic+page",
    nextDelta = "delta+page";
  const html = '<p>Item &amp; total</p><img src="https://tracker.invalid/pixel"><script>tracking script</script>' +
    '<div class="gmail_quote"><blockquote>old quoted reply</blockquote><div>Please confirm the total.</div>' +
    '<blockquote>Earlier</blockquote></div>';
  const calls = mockProvider(t, (url) => {
    assert.equal(url.origin, "https://gmail.googleapis.com");
    const path = url.pathname.replace("/gmail/v1/users/me", "");
    if (path === "/profile") return json({ historyId: anchor });
    if (path === "/messages")
      return url.searchParams.has("pageToken")
        ? (assert.equal(url.searchParams.get("pageToken"), next),
          json({ messages: [{ id: "html", threadId: "thread" }] }))
        : json({
            messages: [{ id: "first", threadId: "thread" }],
            nextPageToken: next,
          });
    if (path === "/messages/first") return json(gm("first"));
    if (path === "/messages/html")
      return json({
        ...gm("html"),
        labelIds: ["INBOX", "CATEGORY_PROMOTIONS"],
        payload: {
          mimeType: "text/html",
          headers: [
            { name: "Content-Type", value: "text/html; charset=utf-8" },
          ],
          body: { attachmentId: "body-part", size: Buffer.byteLength(html) },
        },
      });
    if (path === "/messages/html/attachments/body-part")
      return json({ data: data(html) });
    if (path === "/history") {
      if (url.searchParams.get("startHistoryId") === "704")
        return json({ historyId: "705" });
      assert.equal(url.searchParams.get("startHistoryId"), anchor);
      if (url.searchParams.has("pageToken")) {
        assert.equal(url.searchParams.get("pageToken"), nextDelta);
        return json({
          historyId: "704",
          history: [
            {
              messagesDeleted: [{ message: { id: "gone" } }],
              labelsAdded: [{ message: { id: "spam" } }],
            },
          ],
        });
      }
      return json({
        historyId: "703",
        history: [
          {
            messages: [{ id: "new" }],
            messagesAdded: [{ message: { id: "new" } }],
          },
        ],
        nextPageToken: nextDelta,
      });
    }
    if (path === "/messages/new") return json(gm("new"));
    if (path === "/messages/gone") return json({}, 404);
    if (path === "/messages/spam")
      return json({ ...gm("spam"), labelIds: ["SPAM"] });
    throw Error("unexpected URL");
  });
  const p1 = await read("gmail", null);
  assert.equal(p1.complete, false);
  assert.equal(calls[0].pathname.endsWith("/profile"), true);
  assert.deepEqual(p1.changes, [
    {
      kind: "upsert",
      id: "first",
      thread: "thread",
      subject: "2011 receipt",
      receivedAt: "2011-01-01T00:00:00.000Z",
      body: "Stored bicycle receipt",
      isRead: true,
      folderIds: ["INBOX"],
      names: ["Morgan Sample"],
      sender: ["sender@example.invalid"],
      recipient: ["team@example.invalid"],
    },
  ]);
  const p2 = await read("gmail", p1.cursor);
  assert.equal(p2.complete, false);
  assert.ok(p2.changes[0].kind === "upsert" && p2.changes[0].providerPromotion);
  assert.equal(
    p2.changes[0].kind === "upsert" && p2.changes[0].body,
    "Item & total\n>\nPlease confirm the total.",
  );
  const p3 = await read("gmail", p2.cursor);
  assert.equal(p3.complete, false);
  assert.deepEqual(
    p3.changes.map((m) => m.id),
    ["new"],
  );
  const p4 = await read("gmail", p3.cursor);
  assert.equal(p4.complete, true);
  assert.deepEqual(p4.changes, [
    { kind: "delete", id: "gone" },
    { kind: "delete", id: "spam" },
  ]);
  const p5 = await read("gmail", p4.cursor);
  assert.equal(p5.complete, true);
  assert.deepEqual(p5.changes, []);
});

const graphOrigin = "https://graph.microsoft.com";
const rootPath = "/v1.0/me/mailFolders";
const folderRow = (
  id: string,
  parentFolderId = "root",
  childFolderCount = 0,
) => ({ id, parentFolderId, childFolderCount, isHidden: false });
const defaults = ["deleteditems", "junkemail", "searchfolders"];
async function graphRound(cursor: string | null, provider: "hotmail" | "microsoft365" = "hotmail") {
  const changes = [];
  for (let i = 0; i < 50; i++) {
    const page = await read(provider, cursor);
    changes.push(...page.changes);
    cursor = page.cursor;
    if (page.complete) return { cursor, changes };
  }
  throw Error("Graph scan did not finish");
}

for (const provider of ["hotmail", "microsoft365"] as const)
test(provider + " inventories eligible folders, resumes their deltas, follows moves, and rediscovers folders", async (t) => {
  let phase = 0;
  const runs = new Map<string, string[]>();
  const calls = mockProvider(t, (url, h) => {
    assert.equal(url.origin, graphOrigin);
    assert.match(h.get("prefer") ?? "", /ImmutableId/);
    const path = decodeURIComponent(url.pathname);
    const alias = defaults.find((x) => path === rootPath + "/" + x);
    if (alias) return json({ id: alias.toUpperCase() });
    if (path === rootPath) {
      if (url.searchParams.has("$skiptoken"))
        return json({
          value: [
            folderRow("JUNKEMAIL", "root", 5),
            folderRow("DELETEDITEMS", "root", 2),
            folderRow("SEARCHFOLDERS", "root", 1),
            {
              ...folderRow("virtual", "root", 2),
              "@odata.type": "#microsoft.graph.mailSearchFolder",
            },
            { ...folderRow("invisible", "root", 2), isHidden: true },
            ...(phase === 1 ? [folderRow("new")] : []),
          ],
        });
      return json({
        value: [folderRow("inbox"), folderRow("archive", "root", 1)],
        "@odata.nextLink":
          graphOrigin + rootPath + "?$skiptoken=more%2Bfolders",
      });
    }
    if (path === rootPath + "/archive/childFolders")
      return json({
        value: phase === 2 ? [] : [folderRow("custom", "archive")],
      });
    const delta = /^\/v1\.0\/me\/mailFolders\/([^/]+)\/messages\/delta$/.exec(
      path,
    );
    if (delta) {
      const f = delta[1];
      const state =
        url.searchParams.get("$deltatoken") ??
        url.searchParams.get("$skiptoken") ??
        "initial";
      runs.set(f, [...(runs.get(f) ?? []), state]);
      const base = graphOrigin + path;
      if (f === "archive" && state === "initial")
        return json({
          value: [],
          "@odata.nextLink": base + "?$skiptoken=intermediate",
        });
      const ids =
        phase === 0 && f === "custom"
          ? ["historic"]
          : phase === 1 && f === "custom"
            ? ["historic", "junk", "gone"]
            : phase === 1 && f === "new"
              ? ["recent"]
              : [];
      return json({
        value: ids.map((id) =>
          phase === 1 && f === "custom"
            ? { id, "@removed": { reason: "deleted" } }
            : { id },
        ),
        "@odata.deltaLink": base + "?$deltatoken=checkpoint" + phase,
      });
    }
    if (path.startsWith("/v1.0/me/messages/")) {
      assert.equal(url.searchParams.get("$select"), "id,parentFolderId");
      const id = path.split("/").at(-1);
      if (id === "gone") return json({}, 404);
      return json({
        id,
        parentFolderId:
          id === "junk"
            ? "JUNKEMAIL"
            : id === "recent"
              ? "new"
              : phase === 0
                ? "custom"
                : "archive",
      });
    }
    const msg = /^\/v1\.0\/me\/mailFolders\/([^/]+)\/messages\/([^/]+)$/.exec(
      path,
    );
    if (msg) {
      assert.ok(["archive", "custom", "new"].includes(msg[1]));
      assert.match(h.get("prefer") ?? "", /outlook.body-content-type="text"/);
      assert.ok(url.searchParams.get("$select")?.split(",").includes("isRead"));
      return json({
        id: msg[2],
        conversationId: "thread",
        isRead: false,
        parentFolderId: msg[1],
        receivedDateTime: "2011-01-01T00:00:00Z",
        subject: "Trip",
        body: { contentType: "html", content: "<p>Train ticket</p>" },
        from: {
          emailAddress: {
            name: "Morgan Sample",
            address: "sender@example.invalid",
          },
        },
        bccRecipients: [{ emailAddress: { address: "team@example.invalid" } }],
      });
    }
    throw Error("unexpected URL");
  });
  const first = await graphRound(null, provider);
  const previous = calls.length;
  await assert.rejects(read(provider === "hotmail" ? "microsoft365" : "hotmail", first.cursor), { code: "reset_required" });
  assert.equal(calls.length, previous);
  assert.deepEqual(first.changes, [
    {
      kind: "upsert",
      id: "historic",
      thread: "thread",
      receivedAt: "2011-01-01T00:00:00.000Z",
      subject: "Trip",
      body: "Train ticket",
      isRead: false,
      folderIds: ["custom"],
      names: ["Morgan Sample"],
      sender: ["sender@example.invalid"],
      recipient: ["team@example.invalid"],
    },
  ]);
  assert.deepEqual(runs.get("archive"), ["initial", "intermediate"]);
  phase = 1;
  const second = await graphRound(first.cursor, provider);
  assert.deepEqual(
    second.changes.map((m) => [m.id, m.kind]),
    [
      ["historic", "upsert"],
      ["junk", "delete"],
      ["gone", "delete"],
      ["recent", "upsert"],
    ],
  );
  for (const f of ["archive", "custom", "inbox"])
    assert.equal(runs.get(f)?.at(-1), "checkpoint0");
  assert.deepEqual(runs.get("new"), ["initial"]);
  assert.ok(
    calls.every(
      (u) =>
        ![
          "JUNKEMAIL",
          "DELETEDITEMS",
          "SEARCHFOLDERS",
          "invisible",
          "virtual",
        ].some((x) => u.pathname.includes("/" + x + "/")),
    ),
  );
  phase = 2;
  await assert.rejects(graphRound(second.cursor, provider), { code: "reset_required" });
});

test("Graph folder inventory rejects foreign and cross-folder pagination links before token use", async (t) => {
  let hostile = "https://tracker.invalid/p";
  const calls = mockProvider(t, (url) => {
    const alias = defaults.find((x) => url.pathname === rootPath + "/" + x);
    if (alias) return json({ id: alias.toUpperCase() });
    if (url.pathname === rootPath)
      return json({ value: [folderRow("custom", "root", 1)] });
    if (url.pathname === rootPath + "/custom/childFolders")
      return json({ value: [], "@odata.nextLink": hostile });
    throw Error("unexpected request");
  });
  for (const link of [
    "https://tracker.invalid/p",
    graphOrigin + rootPath + "/other/childFolders?$skiptoken=bad",
    graphOrigin + rootPath + "/custom/childFolders?$expand=messages",
  ]) {
    hostile = link;
    await assert.rejects(graphRound(null), { code: "invalid_page" });
  }
  assert.ok(
    !calls.some(
      (u) => u.origin !== graphOrigin || u.pathname.includes("/other/"),
    ),
  );
});
test("expired checkpoints require reconciliation; invalid Graph link cannot receive provider credentials", async (t) => {
  const calls = mockProvider(t, (url) =>
    url.hostname === "graph.microsoft.com"
      ? json({ error: { code: "syncStateNotFound" } }, 400)
      : json({}, 404),
  );
  const gmail = JSON.stringify({
    provider: "gmail",
    stage: "delta",
    page: null,
    history: "987",
  });
  const microsoft = (link: string) =>
    JSON.stringify({
      provider: "hotmail",
      v: 2,
      stage: "messages",
      records: [{ id: "F", link }],
      index: 0,
      inventory: null,
    });
  await assert.rejects(read("gmail", gmail), { code: "reset_required" });
  await assert.rejects(
    read(
      "hotmail",
      microsoft(
        "https://graph.microsoft.com/v1.0/me/mailFolders/F/messages/delta?$deltatoken=x",
      ),
    ),
    { code: "reset_required" },
  );
  await assert.rejects(
    read("hotmail", microsoft("https://tracker.invalid/email")),
    { code: "reset_required" },
  );
  assert.equal(calls.length, 2);
});

test("a permission denial from either provider stops the page without disclosing its error body", async t => {
  const calls = mockProvider(t, () => json({
    error: { code: "ErrorAccessDenied", errors: [{ reason: "insufficientPermissions" }], message: "private-marker" },
  }, 403));
  for (const provider of ["gmail", "hotmail"] as const) {
    await assert.rejects(read(provider, null), error => {
      assert.ok(error instanceof MailboxError && error.code === "reauthorize");
      assert.doesNotMatch(JSON.stringify(error), /private-marker/);
      return true;
    });
  }
  // Graph checks the three excluded folders concurrently before listing any mail.
  assert.equal(calls[0].hostname, "gmail.googleapis.com");
  assert.deepEqual(calls.slice(1).map(url => url.host + url.pathname).sort(),
    ["deleteditems", "junkemail", "searchfolders"].map(name => "graph.microsoft.com/v1.0/me/mailFolders/" + name));
});

test("message hydration is bounded and restartable even when a change record contains many IDs", async (t) => {
  const ids = Array.from({ length: 19 }, (_, i) => String(i));
  const calls = mockProvider(t, (url) => {
    if (url.pathname.endsWith("/history"))
      return json({
        historyId: "102",
        history: [{ messages: ids.map((id) => ({ id })) }],
      });
    return json(gm(url.pathname.split("/").at(-1)!));
  });
  let cursor = JSON.stringify({
    provider: "gmail",
    stage: "delta",
    page: null,
    history: "100",
  });
  const seen: string[] = [];
  // A private sync can resume an existing larger checkpoint one message at a time.
  for (const [batch, count] of [[8, 8], [2, 2], [1, 1], [8, 8]] as const) {
    const page = await Effect.runPromise(readPage("gmail", token, cursor, null, null, batch));
    assert.equal(page.changes.length, count);
    seen.push(...page.changes.map((m) => m.id));
    assert.equal(page.complete, seen.length === ids.length);
    cursor = page.cursor;
  }
  assert.deepEqual(seen, ids);
  assert.equal(calls.filter((u) => u.pathname.endsWith("/history")).length, 1);
});

test("concurrent Gmail import reads share a quota clock and idle time permits an immediate next request", async () => {
  const pace = gmailImportPacer(6000);
  const base = "https://gmail.googleapis.com/gmail/v1/users/me";
  const waits: number[] = [];
  let now = 0;
  await Effect.runPromise(Effect.clockWith(clock => {
    const fake: Clock.Clock = Object.assign(Object.create(clock), {
      monotonicTimeNanosUnsafe: () => BigInt(now) * 1_000_000n,
      sleep: (duration: Duration.Duration) => Effect.sync(() => {
        const ms = Duration.toMillis(duration);
        waits.push(ms);
        now += ms;
      }),
    });
    return Effect.gen(function* () {
      yield* Effect.forEach(["/messages/a?format=metadata", "/messages/a?format=full",
        "/messages/a/attachments/part", "/history", "/messages", "/profile"], path => pace(base + path),
        { concurrency: 2 });
      now += 1000;
      yield* pace(base + "/labels");
    }).pipe(Effect.provideService(Clock.Clock, fake));
  }));
  assert.deepEqual(waits, [200, 600, 200, 20, 50]);
});

test("per-message gaps are explicit while transient failures preserve the checkpoint", async (t) => {
  let mode = "size";
  mockProvider(t, (url) => {
    if (url.pathname.endsWith("/history"))
      return json({ historyId: "101", history: [{ messages: [{ id: "m" }] }] });
    if (mode === "size")
      return json({
        ...gm("m"),
        payload: { mimeType: "text/plain", body: { size: 1024 * 1024 + 1 } },
      });
    if (mode === "html") {
      const html = "<p>" + "Fictional receipt text. ".repeat(13000) + "</p>";
      return json({ ...gm("m"), payload: {
        mimeType: "text/html", body: { size: Buffer.byteLength(html), data: Buffer.from(html).toString("base64url") },
      } });
    }
    if (mode === "malformed") return json({ id: "m" });
    if (mode === "outage") return json({}, 502);
    if (mode === "rate")
      return Response.json(
        { error: { errors: [{ reason: "userRateLimitExceeded" }] } },
        { status: 403, headers: { "retry-after": "97" } },
      );
    return json(gm("m"));
  });
  const cursor = JSON.stringify({
    provider: "gmail",
    stage: "delta",
    page: null,
    history: "100",
  });
  assert.deepEqual((await read("gmail", cursor)).changes, [
    { kind: "unavailable", id: "m", reason: "message_too_large" },
  ]);
  mode = "html";
  const oversizedHtml = await read("gmail", cursor);
  assert.deepEqual(oversizedHtml.changes, [
    { kind: "unavailable", id: "m", reason: "message_too_large" },
  ]);
  assert.notEqual(oversizedHtml.cursor, cursor);
  mode = "malformed";
  assert.deepEqual((await read("gmail", cursor)).changes, [
    { kind: "unavailable", id: "m", reason: "unsupported_message" },
  ]);
  mode = "outage";
  await assert.rejects(read("gmail", cursor), { code: "provider_unavailable" });
  mode = "rate";
  await assert.rejects(read("gmail", cursor), { code: "rate_limited", retryAfterSeconds: 97 });
  mode = "ok";
  assert.equal((await read("gmail", cursor)).changes.length, 1);
});

test("oversized Graph folder trees stop before any message retrieval", async (t) => {
  const calls = mockProvider(t, (url) => {
    const alias = defaults.find((x) => url.pathname === rootPath + "/" + x);
    if (alias) return json({ id: alias.toUpperCase() });
    return json({
      value: Array.from({ length: 513 }, (_, i) => folderRow("folder" + i)),
    });
  });
  await assert.rejects(read("hotmail", null), { code: "folder_limit" });
  assert.ok(calls.every((u) => !u.pathname.includes("/messages")));
});

test("Gmail selects a union of labels before fetching bodies and checks label changes", async (t) => {
  const selection = ["Label_12", "INBOX"];
  let phase = 0;
  const labels = (id: string) => {
    if (id === "multi")
      return phase ? ["Label_12", "STARRED"] : ["INBOX", "Label_12"];
    if (id === "in") return phase ? [] : ["INBOX"];
    if (id === "race") return ["INBOX"];
    if (id === "spam") return ["INBOX", "SPAM"];
    return ["Label_other"];
  };
  const selectedBodyReads: string[] = [];
  const calls = mockProvider(t, (url) => {
    const p = url.pathname.split("/").at(-1)!;
    if (p === "labels")
      return json({
        labels: ["INBOX", "Label_12", "Label_other", "TRASH", "SPAM"].map(
          (id) => ({ id, name: id === "Label_12" ? "Custom/Orders" : id }),
        ),
      });
    if (p === "profile") return json({ historyId: "100" });
    if (p === "messages") {
      const requested = url.searchParams.getAll("labelIds");
      assert.ok(requested.length === 1 && selection.includes(requested[0]));
      const ids =
        requested[0] === "INBOX" ? ["in", "multi", "spam"] : ["multi"];
      return json({ messages: ids.map((id) => ({ id, threadId: "thread" })) });
    }
    if (p === "history")
      return json({
        historyId: phase ? "102" : "101",
        history: phase
          ? [
              {
                messages: ["multi", "in", "other", "race"].map((id) => ({
                  id,
                })),
              },
            ]
          : [],
      });
    if (url.searchParams.get("format") === "minimal")
      return json({ id: p, labelIds: labels(p) });
    assert.equal(url.searchParams.get("format"), "full");
    assert.ok(["multi", "race", "in"].includes(p));
    assert.ok(!(phase && p === "in"));
    selectedBodyReads.push(p);
    return json({ ...gm(p), labelIds: p === "race" ? ["other"] : labels(p) });
  });
  assert.deepEqual(await Effect.runPromise(listFolders("gmail", token)), [
    { id: "INBOX", name: "INBOX" },
    { id: "Label_12", name: "Custom/Orders" },
    { id: "Label_other", name: "Label_other" },
  ]);
  let cursor: string | null = null;
  const indexed = new Set<string>();
  for (let i = 0; i < 5; i++) {
    const page: MailboxPage = await Effect.runPromise(
      readPage("gmail", token, cursor, selection),
    );
    for (const c of page.changes) if (c.kind === "upsert") indexed.add(c.id);
    cursor = page.cursor;
    if (page.complete) break;
  }
  assert.deepEqual([...indexed].sort(), ["in", "multi"]);
  const deniedCalls = calls.length;
  await assert.rejects(
    Effect.runPromise(readPage("gmail", token, cursor, ["other"])),
    { code: "reset_required" },
  );
  await assert.rejects(read("gmail", cursor), { code: "reset_required" });
  const empty = await Effect.runPromise(readPage("gmail", token, null, []));
  assert.equal(empty.complete, true);
  assert.deepEqual(empty.changes, []);
  assert.equal(calls.length, deniedCalls);
  phase = 1;
  const delta = await Effect.runPromise(
    readPage("gmail", token, cursor, [...selection].reverse()),
  );
  assert.equal(delta.complete, true);
  assert.deepEqual(
    delta.changes.map((c) => [c.id, c.kind]),
    [
      ["multi", "upsert"],
      ["in", "delete"],
      ["other", "delete"],
      ["race", "delete"],
    ],
  );
  const multi = delta.changes[0];
  assert.ok(multi.kind === "upsert");
  assert.deepEqual(multi.folderIds, ["Label_12", "STARRED"]);
  assert.ok(
    !selectedBodyReads.includes("spam") && !selectedBodyReads.includes("other"),
  );
});

test("Hotmail catalog uses nested display paths; an exact child selection never reads sibling or parent content", async (t) => {
  const bodyReads: string[] = [],
    deltas: string[] = [];
  const row = (id: string, name: string, parent = "root", children = 0) => ({
    ...folderRow(id, parent, children),
    displayName: name,
  });
  mockProvider(t, (url) => {
    const path = decodeURIComponent(url.pathname);
    const alias = defaults.find((x) => path === rootPath + "/" + x);
    if (alias) return json({ id: alias });
    if (path === rootPath) {
      if (url.searchParams.has("$skiptoken"))
        return json({
          value: [
            row("inbox", "Posteingang"),
            row("deleteditems", "Papierkorb", "root", 2),
          ],
        });
      return json({
        value: [row("archive", "Archiv", "root", 1)],
        "@odata.nextLink": graphOrigin + rootPath + "?$skiptoken=last",
      });
    }
    if (path === rootPath + "/archive/childFolders")
      return json({ value: [row("tax", "Steuern", "archive")] });
    if (path.endsWith("/delta")) {
      const f = path.split("/").at(-3)!;
      deltas.push(f);
      return json({
        value: ["kept", "moved", "sibling"].map((id) => ({ id })),
        "@odata.deltaLink": graphOrigin + path + "?$deltatoken=ready",
      });
    }
    if (path.startsWith("/v1.0/me/messages/")) {
      const id = path.split("/").at(-1);
      return json({
        id,
        parentFolderId:
          id === "kept" ? "tax" : id === "moved" ? "archive" : "inbox",
      });
    }
    if (path.includes("/messages/")) {
      bodyReads.push(path);
      return json({
        id: "kept",
        conversationId: "t",
        parentFolderId: "tax",
        subject: "2014",
        receivedDateTime: "2014-01-10T12:00:00Z",
        body: { contentType: "text", content: "retained" },
      });
    }
    throw Error("Unexpected path");
  });
  const folders = await Effect.runPromise(listFolders("hotmail", token));
  assert.deepEqual(folders, [
    { id: "archive", name: "Archiv" },
    { id: "tax", name: "Archiv/Steuern" },
    { id: "inbox", name: "Posteingang" },
  ]);
  const changes = [];
  let cursor: string | null = null;
  for (let i = 0; i < 10; i++) {
    const page: MailboxPage = await Effect.runPromise(
      readPage("hotmail", token, cursor, ["tax"]),
    );
    changes.push(...page.changes);
    cursor = page.cursor;
    if (page.complete) break;
  }
  assert.deepEqual(deltas, ["tax"]);
  assert.deepEqual(bodyReads, [rootPath + "/tax/messages/kept"]);
  assert.deepEqual(
    changes.map((c) => [c.id, c.kind]),
    [
      ["kept", "upsert"],
      ["moved", "delete"],
      ["sibling", "delete"],
    ],
  );
  assert.ok(changes[0].kind === "upsert");
  assert.deepEqual(changes[0].folderIds, ["tax"]);
});

test("single Gmail label survives renames and a vanished label settles to an empty scope", async (t) => {
  let label: "Old" | "Renamed" | null = "Old";
  let listing = 0;
  const calls = mockProvider(t, (url) => {
    const part = url.pathname.split("/").at(-1);
    if (part === "labels")
      return json({ labels: label ? [{ id: "Label_A", name: label }] : [] });
    if (part === "profile") return json({ historyId: "77" });
    if (part === "messages") {
      assert.equal(url.searchParams.get("labelIds"), "Label_A");
      listing++;
      if (!label)
        return json({ error: { errors: [{ reason: "badRequest" }] } }, 400);
      return json({
        messages: [],
        ...(url.searchParams.has("pageToken") ? {} : { nextPageToken: "more" }),
      });
    }
    if (part === "history") return json({ historyId: "78" });
    throw Error("unexpected");
  });
  const readSelected = (cursor: string | null) =>
    Effect.runPromise(readPage("gmail", token, cursor, ["Label_A"]));
  const first = await readSelected(null);
  label = "Renamed";
  const second = await readSelected(first.cursor);
  const anchored = await readSelected(second.cursor);
  assert.equal(anchored.complete, true);
  label = null;
  await assert.rejects(readSelected(anchored.cursor), {
    code: "reset_required",
  });
  await assert.rejects(readSelected(first.cursor), { code: "reset_required" });
  const recovered = await readSelected(null);
  assert.equal(recovered.complete, true);
  assert.deepEqual(recovered.changes, []);
  assert.equal((await readSelected(recovered.cursor)).complete, true);
  assert.equal(listing, 3);
  assert.ok(
    calls.every((u) => !u.pathname.startsWith("/gmail/v1/users/me/messages/")),
  );
});

test("Gmail uses an overlap in epoch seconds and enforces the inclusive UTC boundary in metadata and full responses", async (t) => {
  const since = "2024-03-10",
    midnight = Date.parse(since + "T00:00:00Z");
  const fullReads: string[] = [];
  const dateFallbacks: string[] = [];
  let phase = 0;
  const calls = mockProvider(t, (url) => {
    const id = url.pathname.split("/").at(-1)!;
    if (id === "profile") return json({ historyId: "100" });
    if (id === "messages") {
      assert.equal(url.searchParams.get("q"), "after:" + (midnight / 1000 - 1));
      return json({
        messages: ["before", "start", "changed", "spam"].map((id) => ({
          id,
          threadId: "thread",
        })),
      });
    }
    if (id === "history")
      return json({
        historyId: "101",
        ...(phase
          ? { history: [{ messages: [{ id: "start" }, { id: "new" }] }] }
          : {}),
      });
    const at =
      id === "before" ||
      (id === "start" && phase) ||
      (id === "changed" && !url.searchParams.has("fields"))
        ? midnight - 1
        : midnight;
    if (url.searchParams.has("fields")) {
      assert.equal(url.searchParams.get("fields"), "id,labelIds,internalDate");
      const format = url.searchParams.get("format");
      if (id === "spam") {
        assert.equal(format, "metadata");
        return json({ id, labelIds: ["SPAM"] });
      }
      if (id === "changed" && format === "metadata")
        return json({ id, labelIds: ["INBOX"] });
      if (id === "changed") {
        assert.equal(format, "full");
        dateFallbacks.push(id);
      } else {
        assert.equal(format, "metadata");
      }
      return json({ id, labelIds: ["INBOX"], internalDate: String(at) });
    }
    assert.equal(url.searchParams.get("format"), "full");
    fullReads.push(id);
    return json({ ...gm(id), internalDate: String(at) });
  });
  const window = (cursor: string | null, date = since) =>
    Effect.runPromise(readPage("gmail", token, cursor, null, date));
  for (const date of ["2024-02-30", "2024-3-10", "2024-03-10T00:00:00Z"])
    await assert.rejects(window(null, date), { code: "invalid_since" });
  assert.equal(calls.length, 0);
  const baseline = await window(null);
  assert.deepEqual(
    baseline.changes.map((c) => [c.id, c.kind]),
    [
      ["before", "delete"],
      ["start", "upsert"],
      ["changed", "delete"],
      ["spam", "delete"],
    ],
  );
  assert.deepEqual(fullReads, ["start", "changed"]);
  assert.deepEqual(dateFallbacks, ["changed"]);
  const landed = await window(baseline.cursor);
  assert.ok(landed.complete);
  const count = calls.length;
  await assert.rejects(window(landed.cursor, "2024-03-11"), {
    code: "reset_required",
  });
  await assert.rejects(read("gmail", landed.cursor), {
    code: "reset_required",
  });
  assert.equal(count, calls.length);
  phase = 1;
  const delta = await window(landed.cursor);
  assert.deepEqual(
    delta.changes.map((c) => [c.id, c.kind]),
    [
      ["start", "delete"],
      ["new", "upsert"],
    ],
  );
  assert.deepEqual(fullReads, ["start", "changed", "new"]);
  const rolled = await Effect.runPromise(readPage("gmail", token, landed.cursor, null, "2024-03-11", 8, since));
  assert.ok(rolled.complete);
  assert.deepEqual(rolled.changes.map(c => c.kind), ["delete", "delete"]);
  assert.deepEqual(fullReads, ["start", "changed", "new"]);
  await assert.rejects(Effect.runPromise(readPage("gmail", token, landed.cursor, null, since, 8, "2024-03-11")),
    { code: "invalid_since" });
});

test("Graph date window pages beyond 5,000 in one folder; old baseline and incremental mail never request bodies", async (t) => {
  const since = "2024-01-01",
    start = since + "T00:00:00Z",
    old = "2023-12-31T23:59:59.999Z";
  const initialPages = 251,
    pageSize = 20,
    metaReads: string[] = [],
    fullReads: string[] = [];
  let phase = 0;
  const calls = mockProvider(t, (url) => {
    const path = url.pathname;
    const alias = defaults.find((a) => path === rootPath + "/" + a);
    if (alias) return json({ id: alias });
    if (path === rootPath) return json({ value: [folderRow("Folder")] });
    if (path === rootPath + "/Folder/messages/delta") {
      assert.equal(url.searchParams.has("$filter"), false);
      if (
        !url.searchParams.has("$deltatoken") &&
        !url.searchParams.has("$skiptoken")
      )
        assert.equal(url.searchParams.get("$select"), "id,receivedDateTime");
      const page = Number(url.searchParams.get("$skiptoken") ?? 0);
      if (!phase) {
        const count = page === 250 ? 1 : pageSize;
        const value = Array.from({ length: count }, (_, n) => ({
          id: "old" + (page * pageSize + n),
          receivedDateTime: old,
        }));
        if (page === 250)
          value.push({ id: "on-boundary", receivedDateTime: start });
        return page + 1 < initialPages
          ? json({
              value,
              "@odata.nextLink":
                graphOrigin + path + "?$skiptoken=" + (page + 1),
            })
          : json({
              value,
              "@odata.deltaLink": graphOrigin + path + "?$deltatoken=check",
            });
      }
      return json({
        value: [
          { id: "old-update" },
          { id: "on-boundary", "@removed": { reason: "deleted" } },
          { id: "racing-date" },
        ],
        "@odata.deltaLink": graphOrigin + path + "?$deltatoken=updated",
      });
    }
    const id = path.split("/").at(-1)!;
    if (path.startsWith("/v1.0/me/messages/")) {
      assert.equal(
        url.searchParams.get("$select"),
        "id,parentFolderId,receivedDateTime",
      );
      metaReads.push(id);
      if (phase && id === "on-boundary") return json({}, 404);
      return json({
        id,
        parentFolderId: "Folder",
        receivedDateTime: id === "old-update" ? old : start,
      });
    }
    if (path === rootPath + "/Folder/messages/" + id) {
      fullReads.push(id);
      return json({
        id,
        parentFolderId: "Folder",
        conversationId: "t",
        subject: "body",
        receivedDateTime: id === "racing-date" ? old : start,
        body: { contentType: "text", content: "indexed" },
      });
    }
    throw Error("unexpected request");
  });
  const window = async (cursor: string | null, cutoff = since) => {
    const changes = [];
    for (let i = 0; i < 260; i++) {
      const page: MailboxPage = await Effect.runPromise(
        readPage("hotmail", token, cursor, null, cutoff, 8, since),
      );
      changes.push(...page.changes);
      cursor = page.cursor;
      if (page.complete) return { changes, cursor };
    }
    throw Error("premature paging loop");
  };
  const baseline = await window(null);
  assert.deepEqual(
    baseline.changes.map((c) => [c.id, c.kind]),
    [["on-boundary", "upsert"]],
  );
  assert.deepEqual(metaReads, ["on-boundary"]);
  assert.deepEqual(fullReads, ["on-boundary"]);
  assert.equal(
    calls.filter((u) => u.pathname.endsWith("/delta")).length,
    initialPages,
  );
  phase = 1;
  const delta = await window(baseline.cursor);
  assert.deepEqual(
    delta.changes.map((c) => [c.id, c.kind]),
    [
      ["old-update", "delete"],
      ["on-boundary", "delete"],
      ["racing-date", "delete"],
    ],
  );
  assert.deepEqual(fullReads, ["on-boundary", "racing-date"]);
  const rolled = await window(delta.cursor, "2024-01-02");
  assert.ok(rolled.changes.length > 0 && rolled.changes.every(c => c.kind === "delete"));
  assert.deepEqual(fullReads, ["on-boundary", "racing-date"]);
});

test("Graph returns all 5,003 eligible messages from one date-bounded folder", async (t) => {
  const total = 5003,
    receivedDateTime = "2025-06-01T13:00:00Z";
  let deltaPages = 0,
    bodyReads = 0;
  mockProvider(t, (url) => {
    const path = url.pathname;
    const alias = defaults.find((a) => path === rootPath + "/" + a);
    if (alias) return json({ id: alias });
    if (path === rootPath) return json({ value: [folderRow("Archive")] });
    if (path.endsWith("/delta")) {
      assert.equal(url.searchParams.has("$filter"), false);
      const offset = Number(url.searchParams.get("$skiptoken") ?? "0");
      const count = Math.min(20, total - offset),
        last = offset + count === total;
      deltaPages++;
      return json({
        value: Array.from({ length: count }, (_, i) => ({
          id: "m" + (offset + i),
          receivedDateTime,
        })),
        [last ? "@odata.deltaLink" : "@odata.nextLink"]:
          graphOrigin +
          path +
          (last ? "?$deltatoken=done" : "?$skiptoken=" + (offset + count)),
      });
    }
    const id = path.split("/").at(-1)!;
    if (path.startsWith("/v1.0/me/messages/"))
      return json({ id, parentFolderId: "Archive", receivedDateTime });
    if (path.startsWith(rootPath + "/Archive/messages/")) {
      bodyReads++;
      return json({
        id,
        parentFolderId: "Archive",
        receivedDateTime,
        conversationId: "t",
        subject: "receipt",
        body: { contentType: "text", content: "purchased" },
      });
    }
    throw Error("unexpected request");
  });
  const indexed = new Set<string>();
  let cursor: string | null = null;
  let complete = false;
  for (let i = 0; i < 800; i++) {
    const page: MailboxPage = await Effect.runPromise(
      readPage("hotmail", token, cursor, null, "2025-06-01"),
    );
    for (const c of page.changes) {
      assert.equal(c.kind, "upsert");
      indexed.add(c.id);
    }
    cursor = page.cursor;
    if (page.complete) {
      complete = true;
      break;
    }
  }
  assert.ok(complete);
  assert.equal(deltaPages, Math.ceil(total / 20));
  assert.equal(bodyReads, total);
  assert.equal(indexed.size, total);
  assert.ok(indexed.has("m5002"));
});

test("selected Gmail original resolves its keyed ID and prefers the formatted alternative", async t => {
  const {readOriginalPreview} = await import("../src/providers/mailbox.ts");
  let oversized = false;
  mockProvider(t,url => {
    if(url.pathname.endsWith("/messages")) return json({messages:[{id:"different"},{id:"selected"}]});
    assert.ok(url.pathname.endsWith("/messages/selected"));
    const message = gm("selected");
    if (!oversized) return json(message);
    const alternative = message.payload.parts[0]!;
    return json({ ...message, payload: { ...message.payload, parts: [{ ...alternative, parts: [
      ...alternative.parts!.filter((part) => part.mimeType === "text/plain"),
      { mimeType: "text/html", body: { size: 300 * 1024, attachmentId: "oversized-html" } },
    ] }] } });
  });
  const result = await Effect.runPromise(readOriginalPreview("gmail",token,"2011-01-01T00:00:00Z",
    id=>id==="selected",["INBOX"],()=>true,null));
  assert.match(result.sender,/Morgan Sample/);
  assert.equal(result.subject,"2011 receipt");
  assert.deepEqual(result.formatted,[{tag:"p",children:["Duplicated HTML"]}]);
  oversized = true;
  const fallback = await Effect.runPromise(readOriginalPreview("gmail",token,"2011-01-01T00:00:00Z",
    id=>id==="selected",["INBOX"],()=>true,null));
  assert.equal(fallback.formatted, null);
  assert.ok(fallback.text.length > 0);
});

test("formatted preview keeps layout and drops active markup and external resources", async () => {
  const {previewTree} = await import("../src/providers/preview-format.ts");
  const {MailHtmlLimit} = await import("../src/providers/visible-mail-text.ts");
  assert.throws(() => previewTree("<p>" + "x".repeat(256 * 1024) + "</p>"), MailHtmlLimit);
  assert.deepEqual(previewTree('<blockquote>Excerpt</blockquote><blockquote type="cite">Reply</blockquote>'), [
    { tag: "blockquote", children: ["Excerpt"] }, { tag: "blockquote", children: ["Reply"], quoted: true },
  ]);
  const tree = previewTree('<table><tr><td bgcolor="#ffeecc" style="font-weight:bold">A <a href="https://example.invalid">link</a><img src="https://example.invalid/pixel" alt="Company"><script>discard me</script></td></tr></table>');
  const serialized = JSON.stringify(tree);
  for (const value of ["table","#ffeecc","bold","Company","link"]) assert.ok(serialized.includes(value));
  for (const value of ["https","script","discard me","href"]) assert.ok(!serialized.includes(value));
});

test("Outlook preview checks the parent before requesting HTML from the folder", async t => {
  const {readOriginalPreview} = await import("../src/providers/mailbox.ts");
  let folder="selected", bodyReads=0;
  mockProvider(t,(url,headers)=>{
    assert.match(headers.get("prefer")!,/ImmutableId/);
    if(url.pathname.endsWith("/me/messages")) return json({value:[{id:"source-id"}]});
    if(url.pathname.endsWith("/me/messages/source-id")) return json({id:"source-id",parentFolderId:folder});
    assert.ok(url.pathname.endsWith("/mailFolders/selected/messages/source-id"));
    assert.match(headers.get("prefer")!,/body-content-type="html"/); bodyReads++;
    return json({id:"source-id",parentFolderId:folder,conversationId:"thread",subject:"Proof",
      from:{emailAddress:{address:"artist@example.invalid",name:"Artist"}},
      receivedDateTime:"2026-01-01T12:00:00Z",body:{contentType:"html",content:"<strong>Proof</strong>"}});
  });
  const preview = ()=>Effect.runPromise(readOriginalPreview("hotmail",token,"2026-01-01T12:00:00Z",
    id=>id==="source-id",["selected"],f=>f==="selected",null));
  assert.deepEqual((await preview()).formatted,[{tag:"strong",children:["Proof"]}]);
  folder="outside";
  await assert.rejects(preview());
  assert.equal(bodyReads,1);
});

test("Gmail preview recovers an empty 204 search and verifies identity on later pages", async t => {
  const {readOriginalPreview} = await import("../src/providers/mailbox.ts");
  let lists = 0;
  mockProvider(t, url => {
    if (url.pathname.endsWith("/messages")) {
      lists++;
      if (lists === 1) return new Response(null, {status:204});
      if (!url.searchParams.has("pageToken")) return json({messages:[{id:"other"}],nextPageToken:"next"});
      return json({messages:[{id:"selected"}]});
    }
    assert.ok(url.pathname.endsWith("/messages/selected"));
    return json(gm("selected"));
  });
  const result = await Effect.runPromise(readOriginalPreview("gmail",token,"2011-01-01T00:00:00Z",
    id => id === "selected", ["INBOX"], () => true, null));
  assert.ok(result.formatted?.length);
  assert.equal(lists,3);
});
