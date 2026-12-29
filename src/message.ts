import { queueCacheKey, queueRevision } from "./queue-cache-key.ts";
import { reviewCategories } from "./regex-rules.ts";
import { createHmac } from "node:crypto";
import { Effect, Schema } from "effect";
import { SqlClient } from "effect/sql";
import {
  Classifier,
  ClassificationMethod,
  ClassificationResult,
} from "./classifier.ts";
import { authenticate } from "./search.ts";
import { decrypt, open } from "./privacy.ts";
import { openOriginal } from "./mail-projection.ts";
import { Content, failure, GatewayError } from "./services.ts";
import {
  attentionIdentity,
  indexedAttentionPolicy,
  previousIndexedAttentionPolicy,
} from "./attention-worker.ts";
import { deferredReview } from "./attention.ts";

const id = Schema.String.check(Schema.isUUID());
export const MessageRequest = Schema.Struct({ accountId: id, messageId: id });
export const MessageResult = Schema.Struct({
  accountId: id,
  messageId: id,
  threadId: id,
  receivedAt: Schema.String,
  subject: Schema.String,
  body: Schema.String,
  citation: Schema.optionalKey(Schema.Struct({
    provider: Schema.Literals(["gmail", "hotmail"]),
    url: Schema.String,
  })),
  provenance: Schema.Struct({
    source: Schema.Literal("message"),
    projection: Schema.Literal("redacted"),
  }),
});

export const ReviewSource = Schema.Struct({
  ...MessageResult.fields,
  sourceVersion: Schema.String,
  review: Schema.Struct({
    version: Schema.Number,
    kind: Schema.Literals([
      "information",
      "uncertain",
      "reply",
      "optional_reply",
      "decision",
      "action",
    ]),
    model: Schema.optionalKey(Schema.String),
    assessmentPending: Schema.optionalKey(Schema.Literal(true)),
    missingVerdict: Schema.optionalKey(Schema.Literal(true)),
    headline: Schema.optionalKey(Schema.String),
    condition: Schema.optionalKey(Schema.String),
    copyFingerprint: Schema.optionalKey(Schema.String),
    optionalGoal: Schema.optionalKey(Schema.String),
    field: Schema.String,
    passage: Schema.String,
    hint: Schema.String,
    deadline: Schema.String,
    clipped: Schema.Boolean,
    inputLimit: Schema.optionalKey(Schema.Literals(["source", "provider"])),
    promotion: Schema.optionalKey(Schema.Literal(true)),
    primaryPromotion: Schema.optionalKey(Schema.Literal(true)),
  }),
  providerPromotion: Schema.optionalKey(Schema.Literal(true)),
  categories: Schema.Array(Schema.String),
  humanLabels: Schema.optionalKey(
    Schema.Struct({
      emailType: Schema.String,
      label: Schema.Literals(["attention", "uncertain", "information"]),
      priority: Schema.optionalKey(Schema.String),
      action: Schema.optionalKey(Schema.String),
    }),
  ),
  retentionDeadline: Schema.NullOr(Schema.String),
});

const messageAccess = (token: string, allowReview = false) =>
  Effect.gen(function* () {
    const db = yield* SqlClient.SqlClient;
    const actor = yield* authenticate(token, allowReview);
    yield* db`SELECT set_config('gateway.tenant',${actor.tenant_id},true),
    set_config('gateway.principal',${actor.principal_id},true)`;
    const [scope] = yield* db<{ can_read: boolean }>`SELECT EXISTS(
    SELECT FROM access_grants WHERE read_messages
  ) AS can_read`;
    return { actor, canRead: scope.can_read };
  });

// Bind the identity and check the grant in the same transaction as the read.
export const mayDiscoverMessage = (token: string, allowReview = false) =>
  Effect.gen(function* () {
    const db = yield* SqlClient.SqlClient;
    return yield* db.withTransaction(
      messageAccess(token, allowReview).pipe(
        Effect.map((scope) => scope.canRead),
      ),
    );
  });

const ReviewBatch = Schema.Array(MessageRequest).check(
  Schema.isBetweenLength(1, 100),
);
type StoredMessage = {
  cache_revision: string | null;
  retention_until: string | null;
  account_id: string;
  id: string;
  thread_id: string;
  received: string;
  revision: number;
  payload: string;
  provider: string;
  original_box: string | null;
  category_labels: string[] | null;
  reviewed_labels: string | null;
  attention_box: string | null;
  attention_policy: string | null;
};

// All previews and full reads use the caller's current read grants. A batch
// omits inaccessible references, including records with unverified provenance.
const readMessages = (
  token: string,
  refs: typeof ReviewBatch.Type,
  review: boolean,
  expected?: { tenant: string; sealed: string },
  cache = false,
) =>
  Effect.gen(function* () {
    const db = yield* SqlClient.SqlClient;
    const { key } = yield* Content;
    return yield* db.withTransaction(
      Effect.gen(function* () {
        const { actor, canRead } = yield* messageAccess(token, review);
        if (!canRead) return yield* failure(403, "missing_capability");
        // Start with the bounded references even before PostgreSQL has import statistics.
        const rows = yield* db<StoredMessage>`
        SELECT ${cache ? queueRevision(db,false) : db`NULL`} AS cache_revision,m.account_id,m.id,m.thread_id,m.received_at::text AS received,m.revision,m.payload,m.category_labels,
          a.provider,m.original_box,m.retention_until::text,m.attention_box,m.attention_policy,CASE WHEN m.label_principal=${actor.principal_id} THEN m.reviewed_labels END AS reviewed_labels
        FROM (SELECT DISTINCT (r->>'accountId')::uuid AS account_id,(r->>'messageId')::uuid AS id
              FROM jsonb_array_elements(${JSON.stringify(refs)}::jsonb) r) requested
        CROSS JOIN LATERAL (
          SELECT * FROM messages m
          WHERE (m.tenant_id,m.account_id,m.id)=(${actor.tenant_id},requested.account_id,requested.id)
            AND EXISTS (SELECT FROM members x JOIN access_grants g USING (tenant_id,account_id,collection_id)
              WHERE (x.tenant_id,x.account_id,x.message_id)=(m.tenant_id,m.account_id,m.id)
              AND g.principal_id=${actor.principal_id} AND g.read_messages)
          LIMIT 1
        ) m JOIN accounts a ON (a.tenant_id,a.id)=(m.tenant_id,m.account_id)`;
        const sources = [];
        for (const row of rows) {
          const identity = [
            actor.tenant_id,
            row.account_id,
            row.id,
            row.revision,
          ].join("/");
          const payload = decrypt(key, identity, row.payload);
          if (payload.redacted !== true) continue;
          if (expected && (expected.tenant !== actor.tenant_id || expected.sealed !== row.payload))
            return yield* failure(409, "source_changed");
          const message = {
            accountId: row.account_id,
            messageId: row.id,
            threadId: row.thread_id,
            receivedAt: new Date(row.received).toISOString(),
            subject: payload.subject,
            body: payload.body,
            provenance: {
              source: "message" as const,
              projection: "redacted" as const,
            },
          };
          const humanLabels =
            review && row.reviewed_labels
              ? JSON.parse(
                  open(
                    key,
                    [
                      "review-labels",
                      actor.tenant_id,
                      actor.principal_id,
                      row.account_id,
                      row.id,
                    ].join("/"),
                    row.reviewed_labels,
                  ).toString(),
                )
              : undefined;
          const sourceVersion = review
            ? createHmac("sha256", key)
                .update(
                  JSON.stringify([
                    "review-source/v1",
                    identity,
                    row.thread_id,
                    message.receivedAt,
                    payload.subject,
                    payload.body,
                    ...(humanLabels ? [humanLabels] : []),
                    ...(payload.providerPromotion
                      ? ["CATEGORY_PROMOTIONS"]
                      : []),
                  ]),
                )
                .digest("base64url")
            : undefined;
          const assessment =
            review &&
            row.attention_box &&
            (row.attention_policy === indexedAttentionPolicy ||
              row.attention_policy === previousIndexedAttentionPolicy)
              ? JSON.parse(
                  open(
                    key,
                    attentionIdentity(identity, row.attention_policy),
                    row.attention_box,
                  ).toString(),
                )
              : {
                  ...deferredReview("Waiting for background classification."),
                  assessmentPending: true,
                };
          sources.push({
            message,
            provider: row.provider,
            retentionDeadline: row.retention_until && new Date(row.retention_until).toISOString(),
            original: row.original_box,
            identity,
            payload,
            sealed: row.payload,
            cacheKey: row.cache_revision && queueCacheKey(key,token,row.account_id,row.id,row.cache_revision),
            tenant: actor.tenant_id,
            sourceVersion,
            review: assessment,
            humanLabels,
            categories: row.category_labels,
          });
        }
        if (sources.length && !expected)
          yield* db`INSERT INTO disclosures (tenant_id,principal_id,message_ids,operation)
        VALUES (${actor.tenant_id},${actor.principal_id},ARRAY(SELECT jsonb_array_elements_text(${JSON.stringify(sources.map((s) => s.message.messageId))}::jsonb))::uuid[],'messages.read')`;
        return sources;
      }),
    );
  });

const readMessage = (token: string, input: unknown, review = false) =>
  Effect.gen(function* () {
    const ref = yield* Schema.decodeUnknownEffect(MessageRequest)(input, {
      onExcessProperty: "error",
    }).pipe(Effect.mapError(() => failure(400, "invalid_request")));
    const [source] = yield* readMessages(token, [ref], review);
    if (!source) return yield* failure(404, "message_unavailable");
    return source;
  });

export const getMessage = (token: string, input: unknown) =>
  Effect.gen(function* () {
    const { message, provider, original, identity } = yield* readMessage(token, input);
    if (!original || (provider !== "gmail" && provider !== "hotmail")) return message;
    const { key } = yield* Content;
    const url = openOriginal(key, provider, identity, original);
    return url ? { ...message, citation: { provider, url } } : message;
  });

const reviewSource = ({
  message,
  payload,
  sourceVersion,
  categories,
  humanLabels,
  retentionDeadline,
  review,
}: Effect.Success<ReturnType<typeof readMessage>>) =>
  Schema.decodeUnknownEffect(ReviewSource)({
    ...message,
    categories: categories ?? reviewCategories(payload),
    ...(humanLabels && { humanLabels }),
    review,
    ...(payload.providerPromotion && { providerPromotion: true }),
    sourceVersion,
    retentionDeadline,
  });

export const getReviewSource = (token: string, input: unknown) =>
  readMessage(token, input, true).pipe(Effect.flatMap(reviewSource));

export const getReviewCards = (token: string, input: unknown, cache = false) =>
  Effect.gen(function* () {
    const refs = yield* Schema.decodeUnknownEffect(ReviewBatch)(input, {
      onExcessProperty: "error",
    }).pipe(Effect.mapError(() => failure(400, "invalid_request")));
    const sources = yield* readMessages(token, refs, true, undefined, cache);
    return yield* Effect.forEach(sources, (s) =>
      reviewSource(s).pipe(Effect.map(({ body: _body, ...card }) => s.cacheKey ? { ...card, cacheKey:s.cacheKey } : card)),
    );
  });

export const ClassifyRequest = Schema.Struct({
  ...MessageRequest.fields,
  method: Schema.optionalKey(ClassificationMethod),
});
export const ClassifyMessageResult = Schema.Struct({
  ...ClassificationResult.fields,
  provenance: MessageResult.fields.provenance,
});
/**
 * Classify one readable message for a REST or MCP caller. The authorized read
 * and its disclosure audit commit before inference starts. Stored assignments
 * are managed separately by the worker and owner correction command.
 */
export const classifyMessage = (token: string, input: unknown) =>
  Effect.gen(function* () {
    const { accountId, messageId, method } = yield* Schema.decodeUnknownEffect(
      ClassifyRequest,
    )(input, { onExcessProperty: "error" }).pipe(
      Effect.mapError(() => failure(400, "invalid_request")),
    );
    const ref = { accountId, messageId };
    const { payload, tenant, sealed } = yield* readMessage(token, ref);
    const check = Effect.gen(function* () {
      const [current] = yield* readMessages(token, [ref], false, { tenant, sealed });
      if (!current) return yield* failure(404, "message_unavailable");
      return current.message.provenance;
    });
    const run = Effect.runPromiseWith(yield* Effect.context<Content | SqlClient.SqlClient>());
    let refused: GatewayError | undefined;
    const send: typeof fetch = async (input, init) => {
      const signal = init?.signal ?? (input instanceof Request ? input.signal : undefined);
      try {
        await run(check, { signal });
      } catch (error) {
        // Native SDKs can wrap the error and automatic classification can fall back to rules.
        refused = error instanceof GatewayError ? error : failure(503, "classification_unavailable");
        throw refused;
      }
      signal?.throwIfAborted();
      return fetch(input, init);
    };
    const result = yield* Effect.flatMap(Classifier, (c) =>
      c.classify(payload, method, tenant, send),
    ).pipe(Effect.provide(Classifier.layer), Effect.result);
    if (refused) return yield* refused;
    if (result._tag === "Failure") return yield* Effect.fail(result.failure);
    return yield* Schema.decodeUnknownEffect(ClassifyMessageResult)({
      ...result.success,
      provenance: yield* check,
    });
  });
