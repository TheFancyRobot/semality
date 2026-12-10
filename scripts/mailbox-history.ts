import { Effect } from "effect";
import { historyStartForDays, validHistoryDate } from "../src/mail-history.ts";
import { failure, type GatewayError } from "../src/services.ts";
import { readReply } from "./mailbox-folders.ts";

type HistoryInput =
  | { kind: "set"; since: string | null }
  | { kind: "pick" }
  | { kind: "show" };
export type HistoryOptions = { folderFlags: string[]; history: HistoryInput };

function sinceDays(text: string, now: Date) {
  if (!/^\d{1,5}$/.test(text)) return undefined;
  const days = Number(text);
  return days >= 1 && days <= 36500
    ? historyStartForDays(days, now)
    : undefined;
}

export function parseHistoryOptions(
  command: "connect" | "history",
  flags: readonly string[],
  interactive: boolean,
  now = new Date(),
): Effect.Effect<HistoryOptions, GatewayError> {
  const folderFlags: string[] = [];
  if (command === "history") {
    if (flags.length === 0 || (flags.length === 1 && flags[0] === "--show"))
      return Effect.succeed({ folderFlags, history: { kind: "show" } });
    if (flags.length === 1 && flags[0] === "--edit")
      return interactive
        ? Effect.succeed({ folderFlags, history: { kind: "pick" } })
        : failure(400, "interactive_history_edit_required");
  }
  let since: string | null | undefined;
  for (let i = 0; i < flags.length; i++) {
    const flag = flags[i];
    if (command === "connect" && (flag === "--all" || flag === "--none")) {
      folderFlags.push(flag);
      continue;
    }
    if (command === "connect" && flag === "--folder") {
      const id = flags[++i];
      if (!id || id.startsWith("--"))
        return failure(400, "invalid_folder_options");
      folderFlags.push(flag, id);
      continue;
    }
    if (since !== undefined) return failure(400, "invalid_history_options");
    if (flag === "--all-history") since = null;
    else if (flag === "--days" || flag === "--since") {
      const value = flags[++i];
      if (!value || value.startsWith("--"))
        return failure(400, "invalid_history_options");
      if (flag === "--days") {
        since = sinceDays(value, now);
        if (since === undefined) return failure(400, "invalid_history_days");
      } else {
        if (!validHistoryDate(value, now))
          return failure(400, "invalid_history_date");
        since = value;
      }
    } else
      return failure(
        400,
        command === "connect"
          ? "invalid_folder_options"
          : "invalid_history_options",
      );
  }
  if (since !== undefined)
    return Effect.succeed({ folderFlags, history: { kind: "set", since } });
  return Effect.succeed({
    folderFlags,
    history: interactive
      ? { kind: "pick" }
      : { kind: "set", since: historyStartForDays(30, now) },
  });
}

export function describeHistory(since: string | null) {
  return since === null
    ? "all available history"
    : "messages received on or after " + since + " UTC";
}

export function chooseHistory(
  current: string | null,
  command: "connect" | "history",
  now = new Date(),
  ask: (question: string) => Effect.Effect<string, GatewayError> = (q) =>
    readReply(q, "history_selection_cancelled"),
  write: (message: string) => void = console.log,
) {
  return Effect.gen(function* () {
    if (command === "history")
      yield* Effect.sync(() =>
        write(
          "Current history: " +
            describeHistory(current) +
            ". A later start date removes older mail from local search.",
        ),
      );
    const defaultLabel =
      command === "history"
        ? "keeps the current setting"
        : "selects the past 30 UTC calendar days, starting " + current;
    const question =
      "Choose a start date (YYYY-MM-DD), a number of days, all, or cancel. Enter " +
      defaultLabel +
      ". ";
    while (true) {
      const value = (yield* ask(question)).trim().toLowerCase();
      if (!value) return current;
      if (value === "cancel")
        return yield* failure(400, "history_selection_cancelled");
      if (value === "all") return null;
      if (validHistoryDate(value, now)) return value;
      const count = /^(\d+)\s*(?:days?)?$/.exec(value);
      if (count) {
        const since = sinceDays(count[1], now);
        if (since !== undefined) return since;
      }
      yield* Effect.sync(() =>
        write(
          "Use a valid UTC date through today, a count of 1 to 36500 days, all, or cancel.",
        ),
      );
    }
  });
}
