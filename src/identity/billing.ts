import { Effect } from "effect";
import { SqlClient } from "effect/sql";
import { failure } from "../errors.ts";
import { audit } from "./store.ts";

export const personalBilling = (userId: string) => Effect.gen(function* () {
  const db = yield* SqlClient.SqlClient;
  const [row] = yield* db<{ email: string | null; scope: string }>`
    SELECT w.tenant_id AS scope,b.email FROM user_workspaces w
    LEFT JOIN billing_contacts b ON b.scope_id=w.tenant_id WHERE w.user_id=${userId}`;
  if (!row) return yield* failure(404, "workspace_missing");
  return row;
});

// Called with the resolved personal workspace or the locked organization membership.
export const saveBillingContact = (scope: string, email: unknown, actor: string, org?: string) =>
  Effect.gen(function* () {
    if (typeof email !== "string") return yield* failure(400, "invalid_billing_email");
    const contact = email.trim();
    if (contact && (contact.length > 254 || !/^[^\s@\p{Cc}]+@[^\s@\p{Cc}]+\.[^\s@\p{Cc}]+$/u.test(contact)))
      return yield* failure(400, "invalid_billing_email");
    const db = yield* SqlClient.SqlClient;
    if (contact)
      yield* db`INSERT INTO billing_contacts(scope_id,email) VALUES (${scope},${contact})
        ON CONFLICT(scope_id) DO UPDATE SET email=excluded.email`;
    else yield* db`DELETE FROM billing_contacts WHERE scope_id=${scope}`;
    yield* audit("billing.contact.write", { actor, org });
    return { email: contact || null };
  });
