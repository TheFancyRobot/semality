import { reviewCategories } from "./regex-rules.ts";
import { calculateJwkThumbprint, CompactEncrypt, importJWK } from "jose";
import { Effect } from "effect";
import { SqlClient } from "effect/sql";
import { failure } from "./errors.ts";
import type { LocalChange } from "./mail-projection.ts";
import type { ReviewPublicKey } from "./review-keys.ts";
import { Attention } from "./attention.ts";
import type { ReviewAssessment } from "./review/triage.js";
import type { Provider } from "./providers/oauth.ts";

export type Recipient = { principal: string; keyId: string; key: CryptoKey };
export const importRecipient = (
  principal: string,
  keyId: string,
  jwk: ReviewPublicKey,
) =>
  Effect.tryPromise({
    try: async (): Promise<Recipient> => {
      if ((await calculateJwkThumbprint(jwk)) !== keyId)
        throw new Error("Recipient key identity mismatch");
      const key = await importJWK(jwk, "RSA-OAEP-256");
      if (key instanceof Uint8Array || key.type !== "public") throw new Error();
      return { principal, keyId, key };
    },
    catch: () => failure(503, "invalid_recipient_key"),
  });

export const sealReview = (tenant: string, account: string, message: string, recipient: Recipient,
  type: "semality-review-v1" | "semality-review-labels-v1" | "semality-thread-review-v1" | "semality-report-v1", value: unknown) =>
  Effect.tryPromise({
      try: () =>
        new CompactEncrypt(new TextEncoder().encode(JSON.stringify(value)))
          .setProtectedHeader({
            alg: "RSA-OAEP-256",
            enc: "A256GCM",
            typ: type,
            kid: recipient.keyId,
            rid: [tenant, recipient.principal, account, message].join("/"),
          })
          .encrypt(recipient.key),
      catch: () => failure(503, "review_encryption_failed"),
    });

export const storePrivateReview = (
  tenant: string,
  account: string,
  collection: string,
  provider: Provider | "synthetic",
  recipient: Recipient,
  change: LocalChange,
  version: string,
  preparedReview?: ReviewAssessment,
) =>
  Effect.gen(function* () {
    const db = yield* SqlClient.SqlClient;
    const scope = db`tenant_id=${tenant} AND account_id=${account}`;
    if (change.kind === "unavailable") {
      yield* db`INSERT INTO mailbox_gaps (tenant_id,account_id,collection_id,message_id,reason)
      VALUES (${tenant},${account},${collection},${change.id},${change.reason})
      ON CONFLICT (tenant_id,account_id,message_id) DO UPDATE SET reason=excluded.reason`;
    } else {
      yield* db`DELETE FROM mailbox_gaps WHERE ${scope} AND message_id=${change.id}`;
    }
    if (change.kind !== "upsert") {
      yield* db`DELETE FROM private_review_items WHERE ${scope} AND id=${change.id}`;
      return;
    }
    const review = preparedReview ?? (yield* (yield* Attention)(change.clean));
    if (review.marketingPending) return yield* failure(503,"attention_model_unavailable");
    const subject = change.clean.subject.slice(0, 256);
    const original =
      provider === "gmail"
        ? "https://mail.google.com/mail/#all/" +
          encodeURIComponent(change.providerMessage)
        : (change.webLink ?? null);
    const record = {
      subject,
      categories: reviewCategories(change.clean),
      ...(change.clean.providerPromotion && {providerPromotion:true}),
      review: {
        ...review,
        passage: review.passage.slice(0, 320),
      },
      original,
      provider,
    };
    const envelope = yield* sealReview(tenant, account, change.id, recipient, "semality-review-v1", record);
    yield* db`INSERT INTO private_review_items (tenant_id,account_id,collection_id,id,principal_id,key_id,
    thread_id,received_at,is_read,folder_keys,seen_version,envelope)
    VALUES (${tenant},${account},${collection},${change.id},${recipient.principal},${recipient.keyId},
    ${change.thread},${change.received},${change.isRead},ARRAY(SELECT jsonb_array_elements_text(${JSON.stringify(change.folders)}::jsonb)::uuid),${version},${envelope})
    ON CONFLICT (tenant_id,account_id,id) DO UPDATE SET thread_id=excluded.thread_id,received_at=excluded.received_at,
    is_read=excluded.is_read,folder_keys=excluded.folder_keys,seen_version=excluded.seen_version,envelope=excluded.envelope,
    revision=private_review_items.revision+1`;
  });
