import { createHash } from "node:crypto";
import {
  Config,
  Context,
  Effect,
  Layer,
  Option,
  Redacted,
} from "effect";
import { failure, type GatewayError } from "../errors.ts";
import type { SqlClient } from "effect/sql/SqlClient";

// Unclaimed installations have no user_workspaces row and remain eligible.
export const disabledWorkspaces = (db: SqlClient) =>
  db`SELECT w.tenant_id FROM user_workspaces w JOIN user_accounts u ON u.id=w.user_id WHERE u.disabled_at IS NOT NULL`;

// Work mail needs a separate owner grant even when another mailbox already has a review key.
export const workAwaitingReview = (db: SqlClient) =>
  db`SELECT c.tenant_id,c.account_id FROM mailbox_connections c
    JOIN accounts a ON (a.tenant_id,a.id)=(c.tenant_id,c.account_id)
    WHERE c.provider='microsoft365' AND NOT EXISTS (SELECT FROM access_grants g WHERE g.read_messages AND
      (g.tenant_id,g.account_id,g.collection_id,g.principal_id)=(c.tenant_id,c.account_id,c.collection_id,a.review_principal))`;

const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
// The mailbox actor for one execution. Account mode provides it per request from
// stored workspace ownership (principalId set, hash null); the operator CLI, the
// worker and unclaimed installs read the environment (hash set, principalId
// null), where the owner principal is found by token hash.
export type OwnerScope = {
  tenant: string;
  principalId: string | null;
  key: Buffer;
  hash: string | null;
};
export class MailboxOwner extends Context.Service<
  MailboxOwner,
  OwnerScope
>()("semality/MailboxOwner") {
  // Account-mode deployments have no operator owner environment. The runtime
  // installs this invalid sentinel and every real execution provides its own
  // stored scope, so a missing mapping can never fall through to env config.
  static readonly none = Layer.succeed(MailboxOwner, {
    tenant: "",
    principalId: null,
    key: Buffer.alloc(0),
    hash: null,
  });
}
// Scoped ownership for one authenticated request or scheduled pass; always
// derived from stored mappings, never from a browser payload.
export const scopedOwner = (scope: {
  tenant: string;
  principalId: string;
  key: Buffer;
}) => Layer.succeed(MailboxOwner, { ...scope, hash: null });
const fromEnvironment: Effect.Effect<OwnerScope, unknown> = Effect.gen(
  function* () {
    const tenant = yield* Config.NonEmptyString("OWNER_TENANT_ID");
    const token = Redacted.value(yield* Config.Redacted("OWNER_TOKEN"));
    const key = Redacted.value(yield* Config.Redacted("OAUTH_STORAGE_KEY"));
    if (
      !UUID.test(tenant) ||
      !/^[0-9a-f]{64}$/.test(token) ||
      !/^[0-9a-f]{64}$/.test(key)
    )
      return yield* failure(500, "invalid_owner_config");
    // A malformed environment never produces an untyped ConfigError here.
    return {
      tenant,
      principalId: null,
      key: Buffer.from(key, "hex"),
      hash: createHash("sha256").update(token).digest("hex"),
    };
  },
);
// One resolver for both paths so no mailbox function branches on the mode.
// Exactly one identity path is populated: an inconsistent scope fails closed
// instead of falling back to a default owner.
export const resolveOwner: Effect.Effect<OwnerScope, GatewayError> = Effect.gen(
  function* () {
    const provided = yield* Effect.serviceOption(MailboxOwner);
    if (Option.isNone(provided))
      return yield* fromEnvironment.pipe(
        Effect.mapError(() => failure(500, "invalid_owner_config")),
      );
    const scope = provided.value;
    const shaped =
      UUID.test(scope.tenant) &&
      scope.key.length === 32 &&
      (scope.principalId === null) !== (scope.hash === null);
    if (!shaped) return yield* failure(500, "invalid_owner_scope");
    return scope;
  },
);
