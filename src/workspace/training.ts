import { emailTypes } from "../review/email-types.js";
import { priorities, actions } from "../review/training-labels.js";
import { seal } from "../privacy.ts";
import { Content } from "../services.ts";
import { activeRecipient, sealReview } from "../private-review.ts";
import type { ReviewPublicKey } from "../review-keys.ts";
import { createHash } from "node:crypto";
import { Effect } from "effect";
import { SqlClient } from "effect/sql";
import { failure } from "../errors.ts";
import { localId } from "../mail-projection.ts";
import { trainingScope } from "../training-scope.ts";
import { reviewPrincipal } from "../review-grant.ts";
import { identifier, type Fields, type Owner } from "./store.ts";

export type Collector = {
  scope: string;
  url: string;
  destination: string;
  policy: string;
  token: string;
};
export function trainingCollector(env: NodeJS.ProcessEnv): Collector | null {
  if (!env.TRAINING_COLLECTOR_URL) return null;
  const url = new URL(env.TRAINING_COLLECTOR_URL);
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if ((url.protocol !== "https:" && !(local && url.protocol === "http:")) ||
      url.username || url.password || url.hash || url.search || !env.TRAINING_COLLECTOR_TOKEN)
    throw Error("Invalid training collector configuration");
  const scope = trainingScope(env);
  if (scope !== "shared" && !local) throw Error("Personal training requires a loopback collector.");
  const policy = createHash("sha256").update("specific-ai-routing/v2/" + scope + "/" + url.href).digest("hex");
  return { scope, url: url.href, destination: url.origin, policy, token: env.TRAINING_COLLECTOR_TOKEN };
}
function available(o: Owner, c: Collector | null): c is Collector {
  return !!c && (c.scope === "shared" || c.scope === "personal:" + o.tenant);
}
export const trainingStatus = (o: Owner, c: Collector | null) => Effect.gen(function* () {
  if (!available(o,c)) return null;
  const db = yield* SqlClient.SqlClient;
  const [row] = yield* db<{ consent: string | null }>`SELECT training_consent_id AS consent FROM workspaces
    WHERE tenant_id=${o.tenant} AND training_destination=${c.policy}`;
  return { personal: c.scope !== "shared", destination: c.destination, policy: c.policy, consent: row?.consent ?? null };
});
export const trainingConsent = (o: Owner, c: Collector | null, f: Fields) => Effect.gen(function* () {
  if (!available(o,c) || f.policy !== c.policy || typeof f.enabled !== "boolean") return yield* failure(409, "training_settings_changed");
  const db = yield* SqlClient.SqlClient;
  if (!f.enabled) yield* db`UPDATE workspaces SET training_consent_id=NULL, training_destination=NULL WHERE tenant_id=${o.tenant}`;
  else yield* db`UPDATE workspaces SET training_consent_id=CASE WHEN training_destination=${c.policy}
    THEN training_consent_id ELSE gen_random_uuid() END, training_destination=${c.policy} WHERE tenant_id=${o.tenant}`;
});
export const sendTrainingExample = (o: Owner, c: Collector | null, f: Fields) => Effect.gen(function* () {
  if (!available(o,c) || f.approved !== true || (f.source !== "independent" && f.source !== "mailbox")) return yield* failure(403, "training_approval_required");
  const requestId = identifier(f.id);
  let id = requestId;
  if ((f.replace !== true && (typeof f.input !== "string" || !f.input.trim() || f.input.length > 7000)) ||
      typeof f.label !== "string" || !["attention", "uncertain", "information"].includes(f.label) ||
      typeof f.priority !== "string" || !Object.hasOwn(priorities, f.priority) ||
      typeof f.recommendedAction !== "string" || !Object.hasOwn(actions, f.recommendedAction) ||
      typeof f.emailType !== "string" || !Object.hasOwn(emailTypes, f.emailType) ||
      f.replace !== undefined && typeof f.replace !== "boolean" ||
      f.replace === true && (f.source !== "mailbox" || typeof f.receipt !== "string"))
    return yield* failure(400, "invalid_training_example");
  if (f.replace === true) identifier(f.receipt);
  const annotation = {emailType:f.emailType as string, label:f.label, priority:f.priority as string, action:f.recommendedAction as string};
  const labels = ["category:" + annotation.emailType, "priority:" + annotation.priority, "action:" + annotation.action];
  let group: string | undefined;
  const db = yield* SqlClient.SqlClient;
  // Commit the owner’s encrypted labels and receipt only after delivery, serialized with withdrawal.
  return yield* db.withTransaction(Effect.gen(function* () {
    const [row] = yield* db<{ consent: string | null; owner_id: string }>`SELECT training_consent_id AS consent,owner_id FROM workspaces
      WHERE tenant_id=${o.tenant} AND training_destination=${c.policy} FOR UPDATE`;
    if (!row?.consent || f.consent !== row.consent) return yield* failure(403, "training_approval_required");
    if (f.source === "independent") {
      if (f.permission !== true || f.accountId !== undefined || f.messageId !== undefined)
        return yield* failure(403, "training_source_ineligible");
    } else {
      const account = identifier(f.accountId), message = identifier(f.messageId);
      const principal = reviewPrincipal(o.tenant, row.owner_id);
      const [allowed] = yield* db`SELECT 1 FROM mailbox_connections c JOIN access_grants g
        ON (c.tenant_id,c.account_id,c.collection_id)=(g.tenant_id,g.account_id,g.collection_id)
        WHERE c.tenant_id=${o.tenant} AND c.account_id=${account} AND (c.provider='hotmail' OR (c.provider='gmail' AND ${c.scope !== "shared"}::boolean))
        AND g.principal_id=${principal} AND g.read_messages AND (
          EXISTS (SELECT 1 FROM private_review_items i WHERE i.tenant_id=c.tenant_id AND i.account_id=c.account_id AND i.principal_id=${principal} AND i.id=${message})
          OR EXISTS (SELECT 1 FROM members m WHERE m.tenant_id=c.tenant_id AND m.account_id=c.account_id AND m.collection_id=c.collection_id AND m.message_id=${message}))`;
      if (!allowed) return yield* failure(403, "training_source_ineligible");
      // An opaque conversation key lets the dataset benchmark keep one thread
      // together without sending provider identifiers to the collector.
      const [thread] = yield* db<{thread_id:string | null}>`SELECT COALESCE(
        (SELECT thread_id FROM private_review_items i WHERE i.tenant_id=${o.tenant} AND i.account_id=${account}
          AND i.id=${message} AND i.principal_id=${principal}),
        (SELECT thread_id FROM messages m WHERE m.tenant_id=${o.tenant} AND m.account_id=${account} AND m.id=${message})
      ) AS thread_id`;
      if (thread?.thread_id) group = localId(o.key, account, "thread", thread.thread_id);
      const [sent] = yield* db<{receipt:string}>`SELECT receipt FROM training_message_receipts
        WHERE tenant_id=${o.tenant} AND account_id=${account} AND message_id=${message} AND destination=${c.policy}`;
      if (sent && f.replace !== true) return {receipt:sent.receipt, alreadySent:true};
      if (sent && f.receipt !== sent.receipt) return yield* failure(409, "training_receipt_changed");
      if (!sent && f.replace === true) return yield* failure(409, "training_receipt_changed");
      if (sent) id = sent.receipt;
      // The collector also deduplicates a retry after a lost response or a gateway crash.
      if (!sent) id = localId(o.key, account, "message", "training/"+c.policy+"/"+message);
    }
    if (f.source === "mailbox" && annotation) {
      const account = identifier(f.accountId), message = identifier(f.messageId);
      const principal = reviewPrincipal(o.tenant, row.owner_id);
      const [privateKey] = yield* db<{key_id:string;public_key:ReviewPublicKey}>`SELECT k.key_id,k.public_key
        FROM private_review_items i JOIN review_keys k USING (tenant_id,principal_id,key_id)
        WHERE i.tenant_id=${o.tenant} AND i.account_id=${account} AND i.id=${message} AND i.principal_id=${principal}`;
      if (privateKey) {
        const recipient = yield* activeRecipient(o.tenant,principal,privateKey.key_id,privateKey.public_key);
        const envelope = yield* sealReview(o.tenant,account,message,recipient,"semality-review-labels-v1",annotation);
        yield* db`UPDATE private_review_items SET label_envelope=${envelope} WHERE tenant_id=${o.tenant}
          AND account_id=${account} AND id=${message} AND principal_id=${principal}`;
      } else {
        const identity = ["review-labels",o.tenant,principal,account,message].join("/");
        const box = seal((yield* Content).key,identity,Buffer.from(JSON.stringify(annotation)));
        yield* db`UPDATE messages SET reviewed_labels=${box},label_principal=${principal}
          WHERE tenant_id=${o.tenant} AND account_id=${account} AND id=${message}`;
      }
    }
    const body = JSON.stringify({ ...(f.replace !== true && { input: f.input }), label: f.label, emailType:annotation.emailType,
      priority:annotation.priority, action:annotation.action, labels, ...(group && {group}) });
    yield* Effect.tryPromise({
      try: async (signal) => {
        const options = { redirect: "error" as const, signal: AbortSignal.any([signal, AbortSignal.timeout(8000)]) };
        const headers: Record<string, string> = { authorization: "Bearer " + c.token, "x-semality-dataset": c.scope };
        if (c.scope !== "shared") {
          const identity = await fetch(c.url, { ...options, method: "HEAD", headers });
          if (!identity.ok || identity.headers.get("x-semality-dataset") !== c.scope)
            throw Error("Personal collector identity mismatch");
        }
        // The same mailbox message has a stable collector key. Allow explicit
        // owner-approved resubmission to replace older rows, including rows
        // sent before receipt tracking was added.
        if (f.source === "mailbox") headers["x-semality-replace"] = "true";
        if (f.replace === true) headers["x-semality-preserve-input"] = "true";
        const response = await fetch(c.url, { ...options, method: "POST",
          headers: { ...headers, "content-type": "application/json", "idempotency-key": id }, body });
        await response.body?.cancel();
        if (!response.ok) throw Error();
      },
      catch: () => failure(502, "training_delivery_unconfirmed"),
    });
    if (f.source === "mailbox") yield* db`INSERT INTO training_message_receipts (tenant_id,account_id,message_id,destination,receipt)
      VALUES (${o.tenant},${identifier(f.accountId)},${identifier(f.messageId)},${c.policy},${id})
      ON CONFLICT (tenant_id,account_id,message_id,destination) DO UPDATE SET receipt=EXCLUDED.receipt`;
    return {receipt:id, alreadySent:false};
  }));
});

export const messageReceipt = (o: Owner, c: Collector | null, f: Fields) => Effect.gen(function* () {
  if (!available(o,c)) return {receipt:null};
  const db = yield* SqlClient.SqlClient;
  const [workspace] = yield* db<{owner_id:string}>`SELECT owner_id FROM workspaces WHERE tenant_id=${o.tenant}`;
  if (!workspace) return {receipt:null};
  const [row] = yield* db<{receipt:string}>`SELECT r.receipt FROM training_message_receipts r
    JOIN mailbox_connections m ON (m.tenant_id,m.account_id)=(r.tenant_id,r.account_id)
    JOIN access_grants g ON (g.tenant_id,g.account_id,g.collection_id)=(m.tenant_id,m.account_id,m.collection_id)
    WHERE r.tenant_id=${o.tenant} AND r.account_id=${identifier(f.accountId)} AND r.message_id=${identifier(f.messageId)}
    AND r.destination=${c.policy} AND g.read_messages AND g.principal_id=${reviewPrincipal(o.tenant,workspace.owner_id)}`;
  return {receipt:row?.receipt ?? null};
});
