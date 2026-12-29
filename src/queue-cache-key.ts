import { createHmac } from "node:crypto";
import type { SqlClient } from "effect/sql/SqlClient";
import { indexedAttentionPolicy, previousIndexedAttentionPolicy } from "./attention-worker.ts";

// Both the listing and the source read compute this in their own authorized
// transaction. A write racing the two requests must produce a cache miss.
export function queueRevision(db: SqlClient, privateReview: boolean) {
  const fields = privateReview
    ? db`m.envelope, m.label_envelope`
    : db`m.payload, m.attention_box, m.attention_policy, m.category_labels, m.label_principal, m.reviewed_labels`;
  return db`encode(sha256(convert_to(jsonb_build_array(m.revision, m.thread_id, m.received_at AT TIME ZONE 'UTC', m.retention_until AT TIME ZONE 'UTC', ${fields})::text,'UTF8')),'hex')`;
}

export function queueCacheKey(key: Buffer, credential: string, account: string, message: string, revision: string) {
  return createHmac("sha256", key).update(JSON.stringify([
    "review-queue/v1", credential, account, message, revision, indexedAttentionPolicy, previousIndexedAttentionPolicy,
  ])).digest("hex");
}
