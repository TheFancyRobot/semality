import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { Effect } from "effect";
import { parseFolderOptions } from "../scripts/mailbox-folders.ts";
import {
  parseHistoryOptions,
  chooseHistory,
  describeHistory,
} from "../scripts/mailbox-history.ts";
import { failure } from "../src/services.ts";

const now = new Date("2024-03-01T00:01:00Z");
const parse = (
  command: "connect" | "history",
  flags: string[],
  interactive = false,
) => Effect.runPromise(parseHistoryOptions(command, flags, interactive, now));

test("new connections default to 30 UTC calendar days, independent of the folder scope", async () => {
  const allFolders = await parse("connect", ["--all"]);
  assert.deepEqual(allFolders, {
    folderFlags: ["--all"],
    history: { kind: "set", since: "2024-02-01" },
  });
  const oneDay = await parse("connect", [
    "--folder",
    "id1",
    "--days",
    "1",
    "--folder",
    "id2",
  ]);
  assert.deepEqual(oneDay, {
    folderFlags: ["--folder", "id1", "--folder", "id2"],
    history: { kind: "set", since: "2024-03-01" },
  });
  const leap = await parse("connect", ["--since", "2024-02-29", "--none"]);
  assert.deepEqual(leap, {
    folderFlags: ["--none"],
    history: { kind: "set", since: "2024-02-29" },
  });
  const full = await parse("connect", [
    "--folder",
    "id1",
    "--all-history",
    "--folder",
    "id2",
  ]);
  assert.deepEqual(full.history, { kind: "set", since: null });
  assert.deepEqual(
    await Effect.runPromise(
      parseFolderOptions("connect", full.folderFlags, false),
    ),
    { kind: "set", selection: ["id1", "id2"] },
  );
  assert.equal((await parse("connect", ["--all"], true)).history.kind, "pick");
});

test("history edits and reads validate flag groups without widening an invalid range", async () => {
  assert.deepEqual((await parse("history", [])).history, { kind: "show" });
  assert.deepEqual((await parse("history", ["--show"], true)).history, {
    kind: "show",
  });
  assert.deepEqual((await parse("history", ["--edit"], true)).history, {
    kind: "pick",
  });
  await assert.rejects(parse("history", ["--edit"]), {
    code: "interactive_history_edit_required",
  });
  assert.deepEqual((await parse("history", ["--days", "2"])).history, {
    kind: "set",
    since: "2024-02-29",
  });
  for (const value of ["0", "-7", "1.5", "36501", "1x"])
    await assert.rejects(parse("connect", ["--all", "--days", value]), {
      code: "invalid_history_days",
    });
  for (const value of [
    "2024-02-30",
    "2023-02-29",
    "2024-03-02",
    "bad",
    "2024-3-1",
  ])
    await assert.rejects(parse("history", ["--since", value]), {
      code: "invalid_history_date",
    });
  for (const flags of [
    ["--since"],
    ["--days", "--all-history"],
    ["--all-history", "--since", "2024-02-01"],
    ["--all-history", "--all-history"],
    ["--show", "--days", "5"],
    ["--all"],
  ])
    await assert.rejects(parse("history", flags), {
      code: "invalid_history_options",
    });
  await assert.rejects(parse("connect", ["--folder", "--days", "5", "id"]), {
    code: "invalid_folder_options",
  });
});

test("interactive history accepts dates, days and all and preserves the current choice on empty edit", async () => {
  const pick = (
    command: "connect" | "history",
    current: string | null,
    replies: string[],
  ) =>
    Effect.runPromise(
      chooseHistory(
        current,
        command,
        now,
        () =>
          Effect.sync(() => {
            const next = replies.shift();
            assert.notEqual(next, undefined);
            return next!;
          }),
        () => {},
      ),
    );
  assert.equal(await pick("connect", "2024-02-01", [""]), "2024-02-01");
  assert.equal(await pick("connect", "2024-02-01", ["2 days"]), "2024-02-29");
  assert.equal(
    await pick("connect", "2024-02-01", ["2024-02-30", "-2", "2024-02-17"]),
    "2024-02-17",
  );
  assert.equal(await pick("connect", "2024-02-01", ["all"]), null);
  assert.equal(await pick("history", null, [""]), null);
  assert.equal(await pick("history", "2023-02-17", [""]), "2023-02-17");
  await assert.rejects(pick("connect", "2024-02-01", ["cancel"]), {
    code: "history_selection_cancelled",
  });
  await assert.rejects(
    Effect.runPromise(
      chooseHistory(
        null,
        "history",
        now,
        () => failure(400, "history_selection_cancelled"),
        () => {},
      ),
    ),
    { code: "history_selection_cancelled" },
  );
  assert.match(describeHistory("2024-03-01"), /on or after 2024-03-01 UTC/);
  assert.match(describeHistory(null), /all available history/);
});

test("a malformed connect history range stops before a sign-in URL or database access", () => {
  const entry = fileURLToPath(
    new URL("../scripts/mailbox.ts", import.meta.url),
  );
  const run = spawnSync(
    process.execPath,
    [entry, "connect", "hotmail", "--all", "--days", "0"],
    { encoding: "utf8", env: {}, timeout: 10000 },
  );
  assert.equal(run.status, 1, run.stderr);
  assert.match(run.stderr, /invalid_history_days/);
  assert.match(run.stderr, /--all-history/);
  assert.doesNotMatch(run.stdout, /sign-in|https:/);
});
