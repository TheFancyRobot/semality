import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { Effect } from "effect";
import {
  folderChooser,
  parseFolderOptions,
  renderFolderCatalog,
} from "../scripts/mailbox-folders.ts";
import { failure } from "../src/services.ts";

const folders = [
  { id: "system", name: "Inbox" },
  { id: "label-2", name: "Statements" },
];

test("unattended CLI selection must be explicit and preserves opaque IDs", async () => {
  const parse = (command: "connect" | "folders", flags: string[]) =>
    Effect.runPromise(parseFolderOptions(command, flags, false));
  for (const command of ["connect", "folders"] as const) {
    await assert.rejects(parse(command, []), {
      code: "explicit_folder_selection_required",
    });
    assert.deepEqual(await parse(command, ["--all"]), {
      kind: "set",
      selection: null,
    });
    assert.deepEqual(await parse(command, ["--none"]), {
      kind: "set",
      selection: [],
    });
    assert.deepEqual(
      await parse(command, [
        "--folder",
        "Label_A",
        "--folder",
        "Ab+/=",
        "--folder",
        "Label_A",
      ]),
      { kind: "set", selection: ["Label_A", "Ab+/="] },
    );
    for (const flags of [
      ["--all", "--none"],
      ["--folder", "--all"],
      ["--folder"],
      ["--folder", ""],
      ["--folder", "x", "other"],
      ["--list", "--folder", "x"],
    ])
      await assert.rejects(parse(command, flags), {
        code: "invalid_folder_options",
      });
  }
  await assert.rejects(parse("connect", ["--list"]), {
    code: "invalid_folder_options",
  });
  assert.deepEqual(await parse("folders", ["--list"]), { kind: "list" });
});

test("picker numbers refer to displayed rows and invalid input cannot authorize folders", async () => {
  const replies = ["3", "2, 0", "Inbox", "2, 1, 2"];
  const lines: string[] = [];
  const choose = folderChooser(
    "connect",
    { kind: "pick" },
    () =>
      Effect.sync(() => {
        const reply = replies.shift();
        assert.notEqual(reply, undefined);
        return reply!;
      }),
    (line) => lines.push(line),
  );
  assert.deepEqual(await Effect.runPromise(choose(folders, null)), [
    "label-2",
    "system",
  ]);
  assert.match(lines[0], /1\. \[ \] Inbox/);
  assert.match(lines[0], /2\. \[ \] Statements/);
  assert.doesNotMatch(lines[0], /\[x\]/);
  assert.equal(lines.filter((l) => l.includes("not recognized")).length, 3);
});

test("initial empty input or cancellation stops sign-in; blank edit retains the complete saved selection", async () => {
  const pick = (
    command: "connect" | "folders",
    reply: string,
    current: readonly string[] | null,
  ) =>
    Effect.runPromise(
      folderChooser(
        command,
        { kind: "pick" },
        () => Effect.succeed(reply),
        () => {},
      )(folders, current),
    );
  for (const reply of ["cancel", "", "   "])
    await assert.rejects(pick("connect", reply, null), {
      code: "folder_selection_cancelled",
    });
  await assert.rejects(pick("folders", "cancel", ["system"]), {
    code: "folder_selection_cancelled",
  });
  await assert.rejects(
    Effect.runPromise(
      folderChooser(
        "connect",
        { kind: "pick" },
        () => failure(400, "folder_selection_cancelled"),
        () => {},
      )(folders, null),
    ),
    { code: "folder_selection_cancelled" },
  );
  assert.deepEqual(await pick("folders", "", ["system", "departed"]), [
    "system",
    "departed",
  ]);
  assert.equal(await pick("folders", "", null), null);
  assert.equal(await pick("connect", "all", null), null);
  assert.deepEqual(await pick("connect", "none", null), []);
});

test("terminal output neutralizes control sequences, line breaks and direction overrides in names and IDs", () => {
  const catalog = renderFolderCatalog(
    [
      { id: "a\x1b[33m", name: "In\nbox\x1b[2J\u202e" },
      { id: "b", name: "Other\u0085\u2066\u2028x" },
    ],
    ["a\x1b[33m", "missing\r\x1b[0m"],
    "folders",
  );
  assert.ok(
    catalog.split("\n").every((s) => !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(s)),
  );
  assert.equal(catalog.split("\n").length, 4);
  assert.match(catalog, /1\. \[x\] In box/);
  assert.match(catalog, /Unavailable in the current catalog/);
  assert.match(
    renderFolderCatalog([], null, "folders"),
    /including future folders/,
  );
  assert.match(renderFolderCatalog([], [], "folders"), /none/);
});

test("noninteractive connect exits with selection guidance before loading services", () => {
  const entry = fileURLToPath(
    new URL("../scripts/mailbox.ts", import.meta.url),
  );
  const run = spawnSync(process.execPath, [entry, "connect", "hotmail"], {
    encoding: "utf8",
    env: {},
    timeout: 10000,
  });
  assert.equal(run.status, 1, run.stderr);
  assert.match(run.stderr, /explicit_folder_selection_required/);
  assert.match(run.stderr, /--all, --none, or repeat --folder/);
  assert.doesNotMatch(run.stdout, /sign-in|https:/);
});
