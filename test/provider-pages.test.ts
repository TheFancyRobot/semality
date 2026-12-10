import assert from "node:assert/strict";
import { test } from "node:test";
import { Effect } from "effect";
import {
  decodeGmailHistory,
  decodeGraphHistory,
  gmailHistoryRequest,
  graphHistoryRequest,
} from "../src/providers/history-pages.ts";

test("Gmail history enumeration preserves opaque tokens and finishes without inventing a checkpoint", async () => {
  await assert.rejects(
    Effect.runPromise(
      decodeGmailHistory({ error: { message: "provider unavailable" } }),
    ),
    { code: "invalid_page" },
  );
  const page = await Effect.runPromise(
    decodeGmailHistory({
      messages: [{ id: "historical", threadId: "thread" }],
      nextPageToken: "opaque+/=%",
    }),
  );
  assert.deepEqual(page.changes, [{ kind: "fetch", sourceId: "historical" }]);
  const req = await Effect.runPromise(gmailHistoryRequest(page.next!));
  const url = new URL(req.url);
  assert.equal(req.method, "GET");
  assert.equal(req.redirect, "error");
  assert.equal(url.origin, "https://gmail.googleapis.com");
  assert.equal(url.searchParams.get("pageToken"), "opaque+/=%");
  assert.equal(url.searchParams.has("q"), false);
  assert.deepEqual(
    await Effect.runPromise(decodeGmailHistory({ resultSizeEstimate: 0 })),
    { changes: [], next: null, checkpoint: null },
  );
  await assert.rejects(
    Effect.runPromise(
      decodeGmailHistory({ messages: [{ subject: "untrusted subject" }] }),
    ),
    { code: "invalid_page" },
  );
});

test("Graph tracks the authorized folder through next and delta links and preserves scoped removals", async () => {
  const folder = "AQMkExample==";
  const base = "https://graph.microsoft.com/v1.0/me/mailFolders";
  const next =
    base + "('" + folder + "')/messages/delta?$skiptoken=opaque%2Btoken";
  const checkpoint = base + "/" + folder + "/messages/delta?$deltatoken=next";
  const page = await Effect.runPromise(
    decodeGraphHistory(folder, {
      value: [{ id: "old", "@removed": { reason: "deleted" } }, { id: "new" }],
      "@odata.nextLink": next,
    }),
  );
  assert.deepEqual(page.changes, [
    { kind: "remove_from_scope", sourceId: "old" },
    { kind: "fetch", sourceId: "new" },
  ]);
  assert.equal(page.checkpoint, null);
  for (const link of [undefined, page.next!, checkpoint]) {
    const request = await Effect.runPromise(graphHistoryRequest(folder, link));
    assert.match(request.headers.Prefer, /ImmutableId/);
    assert.equal(request.redirect, "error");
    if (link) assert.equal(request.url, link);
  }
  assert.deepEqual(
    await Effect.runPromise(
      decodeGraphHistory(folder, { value: [], "@odata.deltaLink": checkpoint }),
    ),
    { changes: [], next: null, checkpoint },
  );
  for (const bad of [
    next.replace("graph.microsoft.com", "example.org"),
    next.replace(folder, "other"),
    next.replace("https:", "http:"),
    next.replace("/messages/delta", "/contacts"),
  ]) {
    await assert.rejects(
      Effect.runPromise(
        decodeGraphHistory(folder, { value: [], "@odata.nextLink": bad }),
      ),
      { code: "invalid_cursor" },
    );
    await assert.rejects(Effect.runPromise(graphHistoryRequest(folder, bad)), {
      code: "invalid_cursor",
    });
  }
  await assert.rejects(
    Effect.runPromise(decodeGraphHistory(folder, { value: [] })),
    { code: "invalid_page" },
  );
  await assert.rejects(
    Effect.runPromise(
      decodeGraphHistory(folder, {
        value: [],
        "@odata.nextLink": next,
        "@odata.deltaLink": checkpoint,
      }),
    ),
    { code: "invalid_page" },
  );
});
