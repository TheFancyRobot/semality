import { Cause, Clock, Config, Effect, Exit, Redacted } from "effect";
import { failure } from "../src/services.ts";
import * as identity from "../src/identity/store.ts";
import { MailboxOwner } from "../src/workspace/owner.ts";
import type { Provider } from "../src/providers/oauth.ts";

export const safeError = (error: unknown) => {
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

export function retryDelay(provider: Provider, result: Exit.Exit<unknown, unknown>) {
  if (Exit.isSuccess(result)) return 60;
  const error = Cause.squash(result.cause);
  const code = safeError(error);
  if (!["not_connected_or_sync_busy", "review_key_required", "review_grant_required", "workspace_managed"].includes(code))
    console.error(provider, code);
  return error && typeof error === "object" && "retryAfterSeconds" in error &&
    typeof error.retryAfterSeconds === "number"
    ? Math.max(60, error.retryAfterSeconds)
    : 60;
}

// Keep discovery independent of the slowest import. SQL leases still arbitrate
// manual syncs and other processes. The local set bounds in-flight work here.
export const watchAccounts = <E, R>(poll: (provider: Provider) => Effect.Effect<unknown, E, R>) => Effect.gen(function* () {
  const key = Redacted.value(yield* Config.Redacted("OAUTH_STORAGE_KEY"));
  if (!/^[0-9a-f]{64}$/.test(key))
    return yield* failure(500, "invalid_owner_config");
  const storage = Buffer.from(key, "hex");
  const running = new Set<string>();
  const next = new Map<string, number>();
  let offset = 0;
  for (;;) {
    if (running.size === 4) {
      yield* Effect.sleep("1 second");
      continue;
    }
    const due = yield* Effect.result(identity.accountConnections());
    if (due._tag === "Failure") {
      yield* Effect.sleep("5 seconds");
      continue;
    }
    const now = yield* Clock.currentTimeMillis;
    for (const [id, until] of next) if (until <= now) next.delete(id);
    const rows = due.success;
    let started = false;
    for (let n = 0; n < rows.length && running.size < 4; n++) {
      offset %= rows.length;
      const row = rows[offset++];
      const provider = row.provider as Provider;
      const id = row.tenant + "/" + provider;
      if (running.has(id) || next.has(id)) continue;
      const sync = Effect.gen(function* () {
        const live = yield* identity.liveMapping(row.tenant);
        if (!live || live.owner !== row.owner) return;
        yield* poll(provider).pipe(Effect.provideService(
          MailboxOwner, { tenant: row.tenant, principalId: row.owner, key: storage, hash: null },
        ));
      });
      running.add(id);
      started = true;
      yield* Effect.forkScoped(Effect.gen(function* () {
        const result = yield* Effect.exit(sync);
        next.set(id, (yield* Clock.currentTimeMillis) + 1000 * retryDelay(provider, result));
      }).pipe(Effect.ensuring(Effect.sync(() => { running.delete(id); }))));
    }
    yield* Effect.sleep(started ? "1 second" : "15 seconds");
  }
});
