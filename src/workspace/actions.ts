import { Effect } from "effect";
import { SqlClient } from "effect/sql";
import { failure } from "../errors.ts";
import { Content } from "../services.ts";
import {
  connectMailbox,
  convertToPrivateReview,
  disconnectMailbox,
  MailSource,
  mailboxPreview,
  type mailboxSyncJobs,
  syncMailbox,
  updateMailboxScope,
  workspaceMailboxScope,
} from "../mailbox-sync.ts";
import { reviewPrincipal, rotateReviewCredential } from "../review-grant.ts";
import { readThreadReviews, readThreadForMessage } from "./thread-reviews.ts";
import { runMailboxSummary } from "./summaries.ts";
import {
  messageReceipt,
  sendTrainingExample,
  trainingConsent,
  type Collector,
} from "./training.ts";
import { MailboxOwner, type OwnerScope } from "./owner.ts";
import * as store from "./store.ts";
import type { DeliveryRequest } from "./webhooks.ts";
import type { Provider } from "../providers/oauth.ts";

// Everything a personal-workspace effect needs beyond the resolved owner scope.
export type WorkspaceEnv = Content | MailSource | SqlClient.SqlClient;
export type Runner = <A, E>(
  effect: Effect.Effect<A, E, WorkspaceEnv>,
  signal?: AbortSignal,
) => Promise<A>;
export type ConnectAttempt = {
  url?: string;
  error?: string;
  active: boolean;
};
const classify = (err: unknown) =>
  err && typeof err === "object" && "code" in err
    ? String(err.code)
    : "workspace_unavailable";
// One resolved owner scope for an authenticated request or a scheduled pass.
export const scoped = <A, E, R>(
  effect: Effect.Effect<A, E, R | MailboxOwner>,
  owner: OwnerScope,
) => Effect.provideService(effect, MailboxOwner, owner);
// Personal workspace actions against one owner scope. The connects map is keyed
// per workspace and provider so a single shared dashboard serves every account
// without a listener or worker per signed-in user.
export function personalActions(deps: {
  o: store.Owner;
  run: Runner;
  owner: OwnerScope;
  collector: Collector | null;
  connects: Map<string, ConnectAttempt>;
  signal: AbortSignal;
  syncJobs: ReturnType<typeof mailboxSyncJobs>;
  extra?: (f: store.Fields, signal: AbortSignal) => Promise<unknown> | undefined;
}) {
  const { o, run, owner, collector, connects, signal } = deps;
  const own = <A, E>(
    effect: Effect.Effect<A, E, WorkspaceEnv | MailboxOwner>,
  ) => run(scoped(effect, owner), signal);
  async function connect(provider: Provider) {
    const key = o.tenant + "/" + provider;
    const existing = connects.get(key);
    if (existing?.active && existing.url) return { url: existing.url };
    if ([...connects.values()].some((c) => c.active))
      throw failure(409, "connection_in_progress");
    const first = Promise.withResolvers<void>();
    const attempt: ConnectAttempt = { active: true };
    connects.set(key, attempt);
    void own(
      connectMailbox(
        provider,
        (folders) => {
          const inbox = folders.find(
            (f) => f.id === "INBOX" || f.name.toLowerCase() === "inbox",
          );
          return inbox
            ? Effect.succeed([inbox.id])
            : failure(400, "inbox_unavailable");
        },
        undefined,
        undefined,
        "private",
        (url) => {
          attempt.url = url;
          first.resolve();
        },
      ),
    )
      .then(() => {
        connects.delete(key);
      })
      .catch((err) => {
        attempt.error = classify(err);
      })
      .finally(() => {
        attempt.active = false;
        delete attempt.url;
        first.resolve();
      });
    await first.promise;
    if (attempt.error) throw failure(400, attempt.error);
    return attempt.url ? { url: attempt.url } : {};
  }
  return async function action(f: store.Fields, request: AbortSignal) {
    const provider = () =>
      store.choice(f.provider, ["gmail", "hotmail"] as const);
    const id = () => store.identifier(f.id);
    const account = () => store.identifier(f.accountId);
    const message = () => store.identifier(f.messageId);
    switch (f.action) {
      case "account.save":
        return run(store.saveSettings(o, "account", f));
      case "workspace.save":
        return run(store.saveSettings(o, "workspace", f));
      case "training.consent":
        return run(trainingConsent(o, collector, f));
      case "thread.reviews":
        return run(scoped(readThreadReviews(o.tenant,account(),f.threadIds),owner),request);
      case "thread.assess":
        return run(scoped(readThreadForMessage(o.tenant, account(), message()),owner),request);
      case "message.summarize":
      case "thread.summarize":
        return own(
          runMailboxSummary(
            o.tenant,
            account(),
            message(),
            f.action === "thread.summarize" ? "thread" : "message",
          ),
        );
      case "message.preview":
        return own(
          mailboxPreview(o.tenant, account(), message()).pipe(
            Effect.map(({ participantNames: _names, ...preview }) => preview),
          ),
        );
      case "training.receipt":
        return run(messageReceipt(o, collector, f));
      case "training.send":
        return run(sendTrainingExample(o, collector, f));
      case "review.grant": {
        const providers = f.providers;
        if (!Array.isArray(providers) || providers.length > 2)
          throw failure(400, "invalid_option");
        const chosen = providers.map((p) =>
          store.choice(p, ["gmail", "hotmail"] as const),
        );
        return own(grantReviewFor(o, owner.principalId, chosen));
      }
      case "mailbox.connect":
        return connect(provider());
      case "mailbox.sync.start":
        return deps.syncJobs.start(provider(), own);
      case "mailbox.sync":
        return own(syncMailbox(provider()));
      case "mailbox.disconnect":
        return own(disconnectMailbox(provider()));
      case "mailbox.private":
        return own(convertToPrivateReview(provider()));
      case "mailbox.scope":
        return own(workspaceMailboxScope(provider()));
      case "mailbox.scope.save": {
        if (
          (f.selection !== null &&
            (!Array.isArray(f.selection) ||
              f.selection.some((x) => typeof x !== "string"))) ||
          (f.since !== null && typeof f.since !== "string") ||
          typeof f.version !== "string"
        )
          throw failure(400, "invalid_mailbox_scope");
        return own(
          updateMailboxScope(
            provider(),
            f.selection as string[] | null,
            f.since,
            f.version,
            f.retentionDays,
          ),
        );
      }
      case "task.save":
        return run(store.saveTask(o, f));
      case "task.run":
        return run(store.runTask(o, id()));
      case "task.delete":
        return run(store.removeTask(o, id()));
      case "webhook.save":
        return run(store.saveHook(o, f));
      case "webhook.test":
        return run(store.hookAction(o, id(), "test"));
      case "webhook.rotate":
        return run(store.hookAction(o, id(), "rotate"));
      case "webhook.delete":
        return run(store.hookAction(o, id(), "delete"));
      case "delivery.retry":
        return run(store.retryDelivery(o, id()));
      default: {
        const handled = deps.extra?.(f, request);
        if (handled) return handled;
        throw failure(400, "unknown_action");
      }
    }
  };
}
// The personal review bearer for one owner scope, stored in the existing
// workspace box with the same encryption context.
const grantReviewFor = (
  o: store.Owner,
  owner: string | null,
  providers: readonly string[],
) =>
  Effect.gen(function* () {
    const db = yield* SqlClient.SqlClient;
    const principal = owner ?? (yield* store.ownerPrincipal(db, o.tenant));
    return yield* db.withTransaction(
      Effect.gen(function* () {
        const credential = yield* rotateReviewCredential(
          o.tenant,
          principal,
          providers.length ? "issue" : "revoke",
          providers,
        );
        yield* db`UPDATE workspaces SET review_box=${
          credential ? store.pack(o, "review", credential) : null
        } WHERE tenant_id=${o.tenant}`;
        return credential ? { granted: providers } : { granted: [] };
      }),
    );
  });
export { reviewPrincipal };
// Shared job pass: bounded task and delivery work for one personal scope.
export async function personalTick(deps: {
  o: store.Owner;
  run: Runner;
  send: (request: DeliveryRequest) => Promise<number>;
  signal: AbortSignal;
  rounds?: number;
}) {
  return scopeTick({
    scope: store.scopeOf(deps.o),
    run: deps.run,
    send: deps.send,
    signal: deps.signal,
    rounds: deps.rounds,
  });
}
// Shared job pass for one workflow scope (personal or organization).
export async function scopeTick(deps: {
  scope: store.WorkflowScope;
  run: Runner;
  send: (request: DeliveryRequest) => Promise<number>;
  signal: AbortSignal;
  rounds?: number;
  // A claimed organization event is revalidated immediately before dispatch, so
  // a revocation observed after the claim means it is never sent.
  recheck?: (row: { id: string; orgSource: string | null }) => Promise<boolean>;
}) {
  const { scope: o, run, send, signal } = deps;
  const rounds = deps.rounds ?? 10;
  for (let n = 0; n < rounds && !signal.aborted; n++)
    if (!(await run(store.runTask(o)))) break;
  for (let n = 0; n < rounds && !signal.aborted; n++) {
    const row = await run(store.claimDelivery(o));
    if (!row) break;
    if (deps.recheck && !(await deps.recheck(row))) {
      await run(store.dropDelivery(o, row.id, row.lease));
      continue;
    }
    let status: number | null = null;
    try {
      status = await send(row.request);
    } catch {
      /* Retry without retaining endpoint or response content. */
    }
    await run(store.finishDelivery(o, row.id, row.lease, row.attempt, status));
  }
}
