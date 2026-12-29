import { readFile } from "node:fs/promises";
import { parseEnv } from "node:util";

import { Cause, Config, ConfigProvider, Effect, Exit, Layer, Redacted } from "effect";
import { failure, type GatewayError, Services } from "../src/services.ts";
import {
  connectMailbox,
  convertToPrivateReview,
  disconnectMailbox,
  ensureOwner,
  expireMail,
  editMailboxFolders,
  getMailboxFolders,
  getMailboxHistory,
  editMailboxHistory,
  MailSource,
  mailboxStatus,
  syncMailbox,
} from "../src/mailbox-sync.ts";
import type { Provider } from "../src/providers/oauth.ts";
import { parseIdentityConfig } from "../src/identity/auth.ts";
import * as identity from "../src/identity/store.ts";
import { MailboxOwner } from "../src/workspace/owner.ts";
import {
  type FolderOptions,
  folderChooser,
  parseFolderOptions,
  renderFolderCatalog,
} from "./mailbox-folders.ts";

import {
  chooseHistory,
  describeHistory,
  parseHistoryOptions,
  type HistoryOptions,
} from "./mailbox-history.ts";
import { historyStartForDays } from "../src/mail-history.ts";
import { mailboxRedactionEnabled } from "../src/mail-privacy.ts";

type ParsedOptions = {
  indexed?: boolean;
  folders?: FolderOptions;
  history?: HistoryOptions["history"];
};
const redactionNotice = mailboxRedactionEnabled.pipe(
  Effect.map((enabled) =>
    enabled
      ? "Private reviews use redaction. Redaction is also enabled for local indexed mailboxes."
      : "Private reviews use redaction. Indexed mailboxes have redaction disabled. Only signed-in owners can search raw mail by keyword. Apps and model workers require a redacted reimport.",
  ),
);
const [command, provider, ...options] = process.argv.slice(2);
const accountsMode = (() => {
  try {
    return parseIdentityConfig(process.env).mode === "accounts";
  } catch {
    return false;
  }
})();
const option = options[0];
const known = (p: unknown): p is Provider => p === "gmail" || p === "hotmail";
const safeError = (error: unknown) => {
  if (
    error &&
    typeof error === "object" &&
    "code" in error &&
    typeof error.code === "string" &&
    /^[a-z_]{2,64}$/.test(error.code)
  )
    return error.code;
  return "mailbox_operation_failed";
};
// Snapshot just the OAuth client settings for each poll. Operators can add the
// second client after startup without sharing operator credentials with the API.
const poll = (provider: Provider) =>
  Effect.gen(function* () {
    const clients = yield* Effect.tryPromise({
      try: async () =>
        parseEnv(await readFile(".secrets/mailbox/providers.env", "utf8")),
      catch: () => failure(500, "provider_settings_unavailable"),
    });
    const env = { ...process.env };
    for (const key of [
      "GMAIL_CLIENT_ID",
      "GMAIL_CLIENT_SECRET",
      "HOTMAIL_CLIENT_ID",
      // Account mode refreshes a web-registered credential with its own pair.
      "GMAIL_WEB_CLIENT_ID",
      "GMAIL_WEB_CLIENT_SECRET",
      "HOTMAIL_WEB_CLIENT_ID",
      "HOTMAIL_WEB_CLIENT_SECRET",
    ]) {
      if (key in clients) env[key] = clients[key];
    }
    return yield* syncMailbox(provider).pipe(
      Effect.provideService(
        ConfigProvider.ConfigProvider,
        ConfigProvider.fromEnvRecord(env),
      ),
    );
  });
// Accounts-mode watch: one shared loop discovers active (tenant, provider)
// connections from the database, supplies the stored owner scope per connection,
// keeps per-connection backoff including provider retry delay, and runs at most
// four due connections concurrently in round-robin order.
type Backoff = { next: number; delay: number };
const retries = new Map<string, Backoff>();
let roundRobin = 0;
const watchAccounts = Effect.gen(function* () {
  const key = Redacted.value(yield* Config.Redacted("OAUTH_STORAGE_KEY"));
  if (!/^[0-9a-f]{64}$/.test(key))
    return yield* failure(500, "invalid_owner_config");
  const storage = Buffer.from(key, "hex");
  for (;;) {
    const due = yield* Effect.result(identity.accountConnections());
    if (due._tag === "Failure") {
      yield* Effect.sleep("5 seconds");
      continue;
    }
    const now = Date.now();
    const ready = due.success.filter(
      (row) => (retries.get(row.tenant + "/" + row.provider)?.next ?? 0) <= now,
    );
    const slice: typeof ready = [];
    for (let n = 0; n < ready.length && slice.length < 4; n++)
      slice.push(ready[(roundRobin + n) % ready.length]!);
    roundRobin = slice.length ? (roundRobin + slice.length) % Math.max(ready.length, 1) : 0;
    yield* Effect.forEach(
      slice,
      (row) =>
        Effect.gen(function* () {
          // Re-read the mapping so a disabled or unmapped account gains no new
          // provider work, and keep the existing SQL leases for fencing.
          const live = yield* identity.liveMapping(row.tenant);
          if (!live || live.owner !== row.owner) {
            retries.delete(row.tenant + "/" + row.provider);
            return;
          }
          const outcome = yield* Effect.result(
            poll(row.provider as Provider).pipe(
              Effect.provideService(
                MailboxOwner,
                { tenant: row.tenant, principalId: row.owner, key: storage, hash: null },
              ),
            ),
          );
          const id = row.tenant + "/" + row.provider;
          let delay = 60;
          if (outcome._tag === "Failure") {
            const error = outcome.failure,
              code = safeError(error);
            if (
              code !== "not_connected_or_sync_busy" &&
              code !== "review_key_required" &&
              code !== "workspace_managed"
            )
              console.error(row.provider, code);
            if (
              error &&
              typeof error === "object" &&
              "retryAfterSeconds" in error &&
              typeof error.retryAfterSeconds === "number"
            )
              delay = Math.max(delay, error.retryAfterSeconds);
          }
          // A success also schedules the next pass. Deleting the entry would make
          // the connection due again immediately, so it would re-import from the
          // provider every poll and burn its quota far past the legacy 60s floor.
          retries.set(id, { next: Date.now() + delay * 1000, delay });
        }),
      { concurrency: 4, discard: true },
    );
    // Discovery is cheap but not free: back off to the legacy floor when nothing
    // is due, and stay responsive while work remains.
    yield* Effect.sleep((slice.length ? 1 : 15) * 1000);
  }
});
const program = ({
  folders: optionsForFolders,
  history,
  indexed,
}: ParsedOptions) =>
  Effect.gen(function* () {
    if (command === "watch" && !provider) {
      yield* Effect.forkScoped(Effect.forever(Effect.gen(function* () {
        const outcome = yield* Effect.result(expireMail);
        if (outcome._tag === "Failure") console.error("retention_cleanup_failed");
        yield* Effect.sleep("1 minute");
      })));
    }
    if (command === "expire" && !provider) {
      console.log(yield* expireMail);
    } else if (command === "status" && !provider) {
      console.log(yield* redactionNotice);
      const accounts = yield* mailboxStatus;
      if (accounts.length) console.table(accounts);
      else console.log("No mailboxes connected.");
    } else if (command === "watch" && accountsMode) {
      yield* watchAccounts;
    } else if (command === "watch" && !provider) {
      // Legacy watch stays available only with an explicit legacy-local mode.
      yield* ensureOwner;
      // A slow initial import or unavailable provider must not stall its sibling.
      yield* Effect.forEach(
        ["gmail", "hotmail"] as const,
        (p) =>
          Effect.forever(
            Effect.gen(function* () {
              const outcome = yield* Effect.result(poll(p));
              let delay = 60;
              if (outcome._tag === "Failure") {
                const error = outcome.failure,
                  code = safeError(error);
                if (
                  code !== "not_connected_or_sync_busy" &&
                  code !== "review_key_required"
                )
                  console.error(p, code);
                if (
                  error &&
                  typeof error === "object" &&
                  "retryAfterSeconds" in error &&
                  typeof error.retryAfterSeconds === "number"
                )
                  delay = Math.max(delay, error.retryAfterSeconds);
              }
              yield* Effect.sleep(delay * 1000);
            }),
          ),
        { concurrency: 2, discard: true },
      );
    } else if (known(provider) && command === "history" && history) {
      if (history.kind === "show") {
        console.log(
          "Current history: " +
            describeHistory(yield* getMailboxHistory(provider)) +
            ".",
        );
        return;
      }
      const since =
        history.kind === "set"
          ? history.since
          : yield* chooseHistory(yield* getMailboxHistory(provider), "history");
      const changed = yield* editMailboxHistory(provider, since);
      console.log(
        (changed ? "Saved history: " : "Current history: ") +
          describeHistory(since) +
          ".",
      );
      if (changed)
        console.log(
          "A running watcher will reconcile this range. To sync now run `npm run mailbox -- sync " +
            provider +
            "`.",
        );
    } else if (
      known(provider) &&
      (command === "connect" || command === "folders") &&
      optionsForFolders
    ) {
      if (optionsForFolders.kind === "list") {
        const { folders, selection } = yield* getMailboxFolders(provider);
        console.log(renderFolderCatalog(folders, selection, "folders"));
        return;
      }
      const choose = folderChooser(command, optionsForFolders);
      if (command === "folders") {
        const changed = yield* editMailboxFolders(
          provider,
          choose,
          optionsForFolders.kind === "set"
            ? optionsForFolders.selection
            : undefined,
        );
        if (changed)
          console.log(
            "Folder selection saved. A running watcher will apply it. To sync now run `npm run mailbox -- sync " +
              provider +
              "`.",
          );
        else console.log("The current folder selection is already saved.");
        return;
      }
      console.log(
        indexed
          ? "Indexed self-hosted storage saves searchable copies of selected mail."
          : "Private review keeps original mail with your provider. Your browser will create the key for saved reviews.",
      );
      console.log(yield* redactionNotice);
      if (!history || history.kind === "show")
        return yield* failure(400, "invalid_history_options");
      const now = new Date();
      const since =
        history.kind === "set"
          ? history.since
          : yield* chooseHistory(historyStartForDays(30, now), "connect", now);
      console.log(
        "Selected import range: " +
          describeHistory(since) +
          (since === null
            ? "."
            : ". This UTC start date stays fixed until you edit it."),
      );
      const directSelection =
        optionsForFolders.kind === "set" && !optionsForFolders.selection?.length
          ? optionsForFolders.selection
          : undefined;
      let selection =
        optionsForFolders.kind === "set" ? optionsForFolders.selection : [];
      const account = yield* connectMailbox(
        provider,
        (folders, current) =>
          choose(folders, current).pipe(
            Effect.tap((ids) =>
              Effect.sync(() => {
                selection = ids;
              }),
            ),
          ),
        directSelection,
        since,
        indexed ? "indexed" : "private",
      );
      console.log("Connected", provider, account);
      if (!indexed)
        console.log(
          "Open /review/ and enter a review credential from npm run mailbox:review -- issue " +
            provider +
            " to set up private review.",
        );
      if (selection?.length === 0) {
        console.log(
          "No folders selected. You can select folders later with npm run mailbox -- folders " +
            provider +
            ".",
        );
        return;
      }
      console.log("Checking mailbox sync.");
      const result = yield* Effect.result(syncMailbox(provider));
      if (result._tag === "Success") console.log(result.success);
      else if (safeError(result.failure) === "review_key_required")
        console.log(
          "Sync will begin after your browser registers the review key.",
        );
      else if (safeError(result.failure) === "not_connected_or_sync_busy")
        console.log(
          "Another worker has claimed this mailbox. Use status to follow the import.",
        );
      else return yield* Effect.fail(result.failure);
    } else if (
      known(provider) &&
      command === "rescan" &&
      options.length === 1 &&
      option === "--rebuild-local"
    ) {
      console.log(yield* syncMailbox(provider, true));
    } else if (
      known(provider) &&
      command === "private-review" &&
      options.length === 1 &&
      option === "--replace-local-index"
    ) {
      const converted = yield* convertToPrivateReview(provider);
      console.log(
        converted
          ? "The local index was removed. Open the review page to set up the recipient key."
          : "This mailbox already uses private review.",
      );
    } else if (known(provider) && command === "sync" && options.length === 0) {
      console.log(yield* syncMailbox(provider));
    } else if (
      known(provider) &&
      command === "disconnect" &&
      options.length === 1 &&
      option === "--purge-local"
    ) {
      yield* disconnectMailbox(provider);
      console.log(
        "Removed the local mailbox, indexes, grants and saved OAuth credential.",
      );
    } else {
      console.error(
        "Usage: npm run mailbox -- connect <gmail|hotmail> [--local-index] [--all | --none | --folder ID ...] [--since YYYY-MM-DD | --days N | --all-history] | history <gmail|hotmail> [--show | --edit | --since YYYY-MM-DD | --days N | --all-history] | folders <gmail|hotmail> [--list | --all | --none | --folder ID ...] | sync <gmail|hotmail> | status | expire | watch | rescan <gmail|hotmail> --rebuild-local | disconnect <gmail|hotmail> --purge-local",
      );
      process.exitCode = 2;
    }
  });
const abort = new AbortController();
const stop = () => abort.abort();
process.once("SIGINT", stop);
process.once("SIGTERM", stop);
try {
  // Validate the choice before opening a database connection or requesting OAuth consent.
  const tty = Boolean(process.stdin.isTTY && process.stdout.isTTY);
  const preflight: Effect.Effect<ParsedOptions, GatewayError> = Effect.gen(
    function* () {
      if (!known(provider)) return {};
      if (command === "connect" || command === "history") {
        const { history, folderFlags } = yield* parseHistoryOptions(
          command,
          command === "connect"
            ? options.filter((v) => v !== "--local-index")
            : options,
          tty,
        );
        if (command === "history") return { history };
        return {
          history,
          indexed: options.includes("--local-index"),
          folders: yield* parseFolderOptions("connect", folderFlags, tty),
        };
      }
      if (command === "folders")
        return { folders: yield* parseFolderOptions("folders", options, tty) };
      return {};
    },
  );
  const result = await Effect.runPromiseExit(
    preflight.pipe(
      Effect.flatMap((parsed) =>
        program(parsed).pipe(
          Effect.scoped,
          Effect.provide(Layer.merge(Services, MailSource.live)),
        ),
      ),
    ),
    { signal: abort.signal },
  );
  if (abort.signal.aborted) process.exitCode = 130;
  else if (Exit.isFailure(result)) {
    const code = safeError(Cause.squash(result.cause));
    if (code === "gmail_app_secret_required") {
      console.error(
        "Set GMAIL_CLIENT_SECRET to the matching Google desktop client secret in .secrets/mailbox/providers.env, then retry sign-in.",
      );
    } else if (
      code === "provider_sign_in_unavailable" ||
      code === "invalid_oauth_app_registration"
    ) {
      console.error(
        provider === "gmail"
          ? "Set GMAIL_CLIENT_ID and its matching secret in .secrets/mailbox/providers.env. Use a Google Desktop app client with Gmail read-only access."
          : "Set HOTMAIL_CLIENT_ID in .secrets/mailbox/providers.env for the registered Microsoft public client.",
      );
    } else if (code === "oauth_loopback_unavailable") {
      console.error("Semality could not open the local OAuth callback port. Close the app using it or set an available OAUTH_CALLBACK_PORT in .secrets/mailbox/providers.env, then retry sign-in.");
    } else if (code === "local_privacy_analysis_failed") {
      console.error("Presidio could not redact the mailbox page. Wait for npm run mailbox:up to finish, then retry sync. Use npm run mailbox -- status to check for an active import lease.");
    } else console.error(code);
    if (code === "invalid_pii_redaction_setting")
      console.error(
        "Set PII_REDACTION_ENABLED to true or false in the private worker settings. Removing the setting enables redaction.",
      );
    if (
      code === "invalid_folder_options" ||
      code === "explicit_folder_selection_required"
    ) {
      console.error(
        "Choose --all, --none, or repeat --folder ID for each folder. Run folders <provider> --list to view IDs on an existing connection.",
      );
    }
    if (
      [
        "invalid_history_options",
        "invalid_history_days",
        "invalid_history_date",
        "interactive_history_edit_required",
      ].includes(code)
    ) {
      console.error(
        "Use --since YYYY-MM-DD (through today UTC), --days 1..36500, or --all-history. `history <provider>` shows the current setting.",
      );
    }
    process.exitCode = 1;
  }
} finally {
  process.off("SIGINT", stop);
  process.off("SIGTERM", stop);
}
