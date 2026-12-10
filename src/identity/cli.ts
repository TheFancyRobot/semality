import { Effect } from "effect";
import { SqlClient } from "effect/sql";
import { Services } from "../services.ts";
import { failure } from "../errors.ts";
import { parseIdentityConfig } from "./auth.ts";
import * as identity from "./store.ts";

// A one-time invite link goes only to an interactive terminal and travels in the
// URL fragment: the token never appears on argv, in the environment, in server
// logs or in a query string, and it cannot be retrieved after display.
function showLink(origin: URL, token: string) {
  console.log("Open this link once; it cannot be shown again:");
  console.log(origin.origin + "/dashboard/#invite=" + token);
}
const legacyEnv = (env: NodeJS.ProcessEnv) => {
  const tenant = env.OWNER_TENANT_ID ?? "";
  const token = env.OWNER_TOKEN ?? "";
  if (!/^[0-9a-fA-F-]{36}$/.test(tenant) || !/^[a-f0-9]{64}$/.test(token))
    throw Error("invite-legacy needs OWNER_TENANT_ID and OWNER_TOKEN");
  return { tenant, token };
};
// Bootstrap and legacy invitation run as the trusted dashboard operator role
// (worker.env + operator.env, plus owner.env only for the legacy claim), the
// same convention as scripts/mailbox-setup.mjs.
function program(args: readonly string[], env: NodeJS.ProcessEnv) {
  const [sub, raw] = args;
  if (sub !== "bootstrap" && sub !== "invite-legacy")
    return Effect.fail(failure(400, "unknown_command"));
  if (typeof raw !== "string")
    return Effect.fail(failure(400, "invalid_username"));
  const username = identity.usernameFor(raw);
  const config = parseIdentityConfig(env);
  return Effect.gen(function* () {
    const db = yield* SqlClient.SqlClient;
    if (sub === "bootstrap") {
      // Only one initial admin enrollment is possible; the CLI cannot set any
      // other global role.
      const minted = yield* identity.mintBootstrapInvite(username);
      yield* Effect.sync(() => showLink(config.origin, minted.token));
      return { purpose: "bootstrap" as const, id: minted.id, username };
    }
    const legacy = legacyEnv(env);
    const taken = yield* identity.lookupAccount(username);
    if (taken) return yield* failure(409, "username_taken");
    const [workspace] = yield* db<{ owner_id: string }>`
    SELECT owner_id FROM workspaces WHERE tenant_id=${legacy.tenant}`;
    if (!workspace) return yield* failure(404, "workspace_missing");
    const claimed = yield* db<{ user_id: string }>`
    SELECT user_id FROM user_workspaces WHERE tenant_id=${legacy.tenant}`;
    if (claimed.length) return yield* failure(409, "workspace_claimed");
    // Confirm the configured owner token really names the workspace owner, so a
    // misconfigured install cannot hand a workspace to the first claimant.
    const [owner] = yield* db<{ id: string }>`SELECT id FROM principals
    WHERE tenant_id=${legacy.tenant} AND token_hash=${identity.tokenHex(legacy.token)}`;
    if (!owner || owner.id !== workspace.owner_id)
      return yield* failure(403, "owner_mismatch");
    // A legacy claim adopts the workspace after the deployment owner has enrolled.
    const minted = yield* identity.mintInvite(
      "legacy",
      username,
      // No account exists yet during provisioning, so the actor is recorded as none.
      null,
      legacy.tenant,
    );
    yield* Effect.sync(() => showLink(config.origin, minted.token));
    return { purpose: "legacy" as const, id: minted.id, username };
  });
}
export async function accountsCommand(
  args: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
) {
  if (["bootstrap", "invite-legacy"].includes(args[0]) && !process.stdout.isTTY) {
    console.error("Run this invite command directly in a terminal so Semality can display the one-time link.");
    process.exitCode = 1;
    return;
  }
  return Effect.runPromise(program(args, env).pipe(Effect.provide(Services)));
}
