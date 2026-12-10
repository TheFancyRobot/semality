import { createInterface } from "node:readline/promises";
import { stripVTControlCharacters } from "node:util";
import { Effect } from "effect";
import { failure, type GatewayError } from "../src/services.ts";
import type { FolderChooser } from "../src/mailbox-sync.ts";

type Folder = { id: string; name: string };
type Selection = readonly string[] | null;
type Command = "connect" | "folders";
type Input = { kind: "pick" } | { kind: "set"; selection: Selection };
export type FolderOptions = Input | { kind: "list" };

export function parseFolderOptions(
  command: Command,
  flags: readonly string[],
  interactive: boolean,
): Effect.Effect<FolderOptions, GatewayError> {
  if (flags.length === 0) {
    return interactive
      ? Effect.succeed({ kind: "pick" })
      : failure(400, "explicit_folder_selection_required");
  }
  if (flags.length === 1) {
    if (flags[0] === "--list" && command === "folders")
      return Effect.succeed({ kind: "list" });
    if (flags[0] === "--all")
      return Effect.succeed({ kind: "set", selection: null });
    if (flags[0] === "--none")
      return Effect.succeed({ kind: "set", selection: [] });
  }
  const ids = new Set<string>();
  for (let i = 0; i < flags.length; i += 2) {
    const id = flags[i + 1];
    if (
      flags[i] !== "--folder" ||
      !id ||
      id.startsWith("--") ||
      !id.trim() ||
      id.length > 2048 ||
      /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(id)
    ) {
      return failure(400, "invalid_folder_options");
    }
    ids.add(id);
  }
  return Effect.succeed({ kind: "set", selection: [...ids] });
}

function printable(value: string) {
  return stripVTControlCharacters(value).replace(
    /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu,
    " ",
  );
}

// Both names and identifiers come from outside the gateway. Render each as a single terminal line.
export function renderFolderCatalog(
  folders: readonly Folder[],
  current: Selection,
  command: Command,
) {
  const selected = new Set(current ?? []),
    active = command === "folders";
  const lines = [
    active
      ? current === null
        ? "Current selection: all eligible folders, including future folders."
        : "Current selection: " +
          (selected.size === 0 ? "none." : selected.size + " selected.")
      : "Choose the folders Semality may import. Choosing all includes eligible folders added later.",
  ];
  if (folders.length === 0)
    lines.push("The provider returned no eligible folders.");
  const visible = new Set<string>();
  for (const [index, folder] of folders.entries()) {
    visible.add(folder.id);
    const checked = active && (current === null || selected.has(folder.id));
    lines.push(
      index +
        1 +
        ". " +
        (checked ? "[x] " : "[ ] ") +
        printable(folder.name) +
        "  (ID " +
        printable(folder.id) +
        ")",
    );
  }
  if (active)
    for (const id of selected) {
      if (!visible.has(id))
        lines.push(
          "[x] Unavailable in the current catalog  (ID " + printable(id) + ")",
        );
    }
  return lines.join("\n");
}

export function readReply(
  question: string,
  cancellationCode = "folder_selection_cancelled",
): Effect.Effect<string, GatewayError> {
  return Effect.tryPromise({
    try: async (signal) => {
      const rl = createInterface({
        input: process.stdin,
        output: process.stdout,
      });
      const closed = new AbortController();
      const cancel = () => closed.abort();
      rl.once("close", cancel);
      rl.once("SIGINT", cancel);
      try {
        return await rl.question(question, {
          signal: AbortSignal.any([signal, closed.signal]),
        });
      } finally {
        rl.off("SIGINT", cancel);
        rl.off("close", cancel);
        rl.close();
      }
    },
    catch: () => failure(400, cancellationCode),
  });
}

export function folderChooser(
  command: Command,
  input: Input,
  ask = readReply,
  write: (message: string) => void = console.log,
): FolderChooser {
  return (folders: readonly Folder[], current: Selection) =>
    Effect.gen(function* () {
      if (input.kind === "set") return input.selection;
      yield* Effect.sync(() =>
        write(renderFolderCatalog(folders, current, command)),
      );
      if (command === "folders")
        yield* Effect.sync(() =>
          write(
            "Removing folders also removes mail kept only by those folders from the local index.",
          ),
        );
      const question =
        "Enter folder numbers separated by commas, all, none, or cancel. " +
        (command === "folders"
          ? "Enter keeps the current selection. "
          : "Enter cancels. ");
      while (true) {
        const answer = (yield* ask(question)).trim().toLowerCase();
        if (!answer && command === "folders") return current;
        if (!answer || answer === "cancel")
          return yield* failure(400, "folder_selection_cancelled");
        if (answer === "all") return null;
        if (answer === "none") return [];
        if (/^\d+(?:(?:\s*,\s*|\s+)\d+)*$/.test(answer)) {
          const numbers = [...new Set(answer.split(/[\s,]+/).map(Number))];
          if (
            numbers.every(
              (n) => Number.isSafeInteger(n) && n >= 1 && n <= folders.length,
            )
          ) {
            return numbers.map((n) => folders[n - 1].id);
          }
        }
        yield* Effect.sync(() =>
          write(
            "Selection not recognized. Choose numbers from the list, all, none, or cancel.",
          ),
        );
      }
    });
}
