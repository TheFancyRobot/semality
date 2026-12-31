import { createHash, randomBytes } from "node:crypto";
import { Config, Effect, Redacted } from "effect";
import { SqlClient } from "effect/sql";
import { failure } from "./errors.ts";
import { mailboxProviders } from "./providers/oauth.ts";

export function reviewPrincipal(tenant: string, principal: string) {
  const hex = createHash("sha256")
    .update("local-review/v1/" + tenant + "/" + principal)
    .digest("hex");
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    "8" + hex.slice(13, 16),
    "a" + hex.slice(17, 20),
    hex.slice(20, 32),
  ].join("-");
}

// Issue or revoke the one independent local review bearer of a workspace owner.
// The owner principal comes from the caller: account mode resolves stored
// ownership, the operator CLI resolves its configured owner token below.
export const rotateReviewCredential = (
  tenant: string,
  owner: string,
  action: "issue" | "revoke",
  selection: readonly string[],
  byAccount = false,
) =>
  Effect.gen(function* () {
    const db = yield* SqlClient.SqlClient;
    const digest = (input: string) =>
      createHash("sha256").update(input).digest("hex");
    const allowed = [...new Set(selection)];
    if (
      action === "issue" &&
      (!allowed.length ||
        (!byAccount && allowed.some((p) => !mailboxProviders.some(provider => provider === p))))
    )
      return yield* failure(400, "choose_connected_providers");
    return yield* db.withTransaction(
      Effect.gen(function* () {
        const [principal] = yield* db<{ id: string }>`SELECT id FROM principals
        WHERE tenant_id=${tenant} AND id=${owner} FOR UPDATE`;
        if (!principal) return yield* failure(403, "owner_mismatch");
        const app = reviewPrincipal(tenant, principal.id);
        const credential = "review_" + randomBytes(32).toString("hex");
        if (action === "revoke") {
          yield* db`DELETE FROM access_grants WHERE tenant_id=${tenant} AND principal_id=${app}`;
          yield* db`UPDATE principals SET token_hash=${digest(credential)} WHERE tenant_id=${tenant} AND id=${app}`;
          return null;
        }
        const grants = yield* db<{
          provider: string;
          account_id: string;
          collection_id: string;
        }>`
        SELECT c.provider,g.account_id,g.collection_id FROM mailbox_connections c
        JOIN access_grants g USING (tenant_id,account_id,collection_id)
        WHERE c.tenant_id=${tenant} AND g.principal_id=${principal.id} AND g.read_messages
        AND ${byAccount ? db`c.account_id IN ${db.in(allowed)}` : db`c.provider IN ${db.in(allowed)}`}`;
        if (grants.length !== allowed.length || (!byAccount && new Set(grants.map(g => g.provider)).size !== allowed.length))
          return yield* failure(404, "mailbox_read_grant_unavailable");
        yield* db`INSERT INTO principals (tenant_id,id,token_hash) VALUES (${tenant},${app},${digest(credential)})
        ON CONFLICT (tenant_id,id) DO UPDATE SET token_hash=excluded.token_hash`;
        yield* db`DELETE FROM access_grants WHERE tenant_id=${tenant} AND principal_id=${app}`;
        for (const grant of grants)
          yield* db`INSERT INTO access_grants (tenant_id,principal_id,account_id,collection_id,read_messages)
           VALUES (${tenant},${app},${grant.account_id},${grant.collection_id},true)`;
        return credential;
      }),
    );
  });

// One independently revocable local review principal per mailbox owner. The
// operator can rotate its credential without losing the historical audit identity.
export const configureReviewGrant = (
  action: "issue" | "revoke",
  providers: readonly string[],
) =>
  Effect.gen(function* () {
    const db = yield* SqlClient.SqlClient;
    const tenant = yield* Config.NonEmptyString("OWNER_TENANT_ID");
    const owner = Redacted.value(yield* Config.Redacted("OWNER_TOKEN"));
    const [principal] = yield* db<{ id: string }>`SELECT id FROM principals
    WHERE tenant_id=${tenant} AND token_hash=${createHash("sha256").update(owner).digest("hex")}`;
    if (!principal) return yield* failure(403, "owner_mismatch");
    // A workspace claimed by an account is managed: its review bearer is rotated
    // only through the dashboard session, never through the disclosed credential.
    const managed =
      yield* db<{ user_id: string }>`SELECT user_id FROM user_workspaces WHERE tenant_id=${tenant}`;
    if (managed.length) return yield* failure(409, "workspace_managed");
    return yield* rotateReviewCredential(tenant, principal.id, action, providers);
  });
