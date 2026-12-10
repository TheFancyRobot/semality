import { createHmac, timingSafeEqual } from "node:crypto";
import { Effect, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { listingEligibility } from "./listing-projection.ts";
import { authenticate } from "./search.ts";
import { Content, failure } from "./services.ts";

const id = Schema.String.check(Schema.isUUID());
const utc = Schema.String.check(
  Schema.isPattern(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,6})?Z$/u),
);
const interval = Schema.Struct({ start: utc, end: utc });
const thread = Schema.Struct({ accountId: id, threadId: id });
export const ListMessagesRequest = Schema.Struct({
  accountIds: Schema.optionalKey(
    Schema.Array(id).check(Schema.isBetweenLength(1, 32)),
  ),
  limit: Schema.optionalKey(
    Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 100 })),
  ),
  cursor: Schema.optionalKey(
    Schema.String.check(Schema.isBetweenLength(1, 512)),
  ),
  receivedRange: Schema.optionalKey(interval),
  thread: Schema.optionalKey(thread),
}).check(
  Schema.makeFilter((r) => Boolean(r.receivedRange || r.thread), {
    expected: "a receivedRange or an account-qualified thread",
    toJsonSchema: () => ({
      anyOf: [{ required: ["receivedRange"] }, { required: ["thread"] }],
    }),
  }),
);
const reference = Schema.Struct({
  accountId: id,
  messageId: id,
  threadId: id,
  receivedAt: utc,
  readState: Schema.Literals(["read", "unread", "unknown"]),
  hasThreadSiblings: Schema.optionalKey(Schema.Literal(true)),
  encryptedReview: Schema.optionalKey(Schema.Literal(true)),
});
const coverageReason = Schema.Literals([
  "history_start_limit",
  "import_in_progress",
  "stale_checkpoint",
  "messages_unavailable",
]);
export const ListMessagesResult = Schema.Struct({
  messages: Schema.Array(reference),
  nextCursor: Schema.NullOr(Schema.String),
  completeForScope: Schema.Boolean,
  coverage: Schema.Array(
    Schema.Struct({
      accountId: id,
      provider: Schema.String,
      storage: Schema.Literals(["private", "indexed"]),
      scope: Schema.Literal("authorized_collection"),
      asOf: Schema.NullOr(utc),
      historyStart: Schema.NullOr(utc),
      requestedRange: Schema.NullOr(interval),
      completeIntervals: Schema.Array(interval),
      reasons: Schema.Array(coverageReason),
    }),
  ),
});

function canonicalUtc(value: string) {
  const [second, fraction = ""] = value.slice(0, -1).split(".");
  const time = Date.parse(second + "Z");
  if (
    second.startsWith("0000") ||
    !Number.isFinite(time) ||
    new Date(time).toISOString().slice(0, 19) !== second
  )
    return null;
  return second + "." + fraction.padEnd(6, "0") + "Z";
}

type Account = {
  id: string;
  provider: string;
  storage: "private" | "indexed";
  as_of: string | null;
  since: string | null;
  gaps: boolean;
  grants: string;
};
function accountCoverage(a: Account, range: typeof interval.Type | null) {
  const historyStart = a.since ? a.since + "T00:00:00.000000Z" : null;
  const reasons: (typeof coverageReason.Type)[] = [];
  if (historyStart && (!range || range.start < historyStart))
    reasons.push("history_start_limit");
  if (!a.as_of) reasons.push("import_in_progress");
  if (a.as_of && range && range.end > a.as_of) reasons.push("stale_checkpoint");
  if (a.gaps) reasons.push("messages_unavailable");
  const start =
    range && historyStart && range.start < historyStart
      ? historyStart
      : range?.start;
  const end =
    range && a.as_of ? (range.end < a.as_of ? range.end : a.as_of) : null;
  return {
    accountId: a.id,
    provider: a.provider,
    storage: a.storage,
    scope: "authorized_collection" as const,
    asOf: a.as_of,
    historyStart,
    requestedRange: range,
    reasons,
    completeIntervals:
      start && end && start < end && !a.gaps ? [{ start, end }] : [],
  };
}

const positionSchema = Schema.Struct({
  receivedAt: utc,
  accountId: id,
  messageId: id,
});
function cursorPosition(cursor: string, sign: (position: string) => Buffer) {
  const match = /^([a-zA-Z0-9_-]+)\.([0-9a-f]{64})$/.exec(cursor);
  if (!match || !timingSafeEqual(sign(match[1]), Buffer.from(match[2], "hex")))
    return null;
  try {
    return Schema.decodeUnknownSync(positionSchema)(
      JSON.parse(Buffer.from(match[1], "base64url").toString("utf8")),
    );
  } catch {
    return null;
  }
}

export const listMessages = (token: string, input: unknown) =>
  Effect.gen(function* () {
    const db = yield* SqlClient.SqlClient;
    const { key } = yield* Content;
    return yield* db.withTransaction(
      Effect.gen(function* () {
        yield* db`SET TRANSACTION ISOLATION LEVEL REPEATABLE READ`;
        const actor = yield* authenticate(token, true);
        yield* db`SELECT set_config('gateway.tenant',${actor.tenant_id},true),
      set_config('gateway.principal',${actor.principal_id},true)`;
        const req = yield* Schema.decodeUnknownEffect(ListMessagesRequest)(
          input,
          { onExcessProperty: "error" },
        ).pipe(Effect.mapError(() => failure(400, "invalid_request")));
        let range: typeof interval.Type | null = null;
        if (req.receivedRange) {
          const start = canonicalUtc(req.receivedRange.start),
            end = canonicalUtc(req.receivedRange.end);
          if (!start || !end || start >= end)
            return yield* failure(400, "invalid_request");
          range = { start, end };
        }
        const accountIds =
          req.accountIds &&
          [...new Set(req.accountIds.map((s) => s.toLowerCase()))].sort();
        const selectedThread = req.thread && {
          accountId: req.thread.accountId.toLowerCase(),
          threadId: req.thread.threadId.toLowerCase(),
        };
        if (
          selectedThread &&
          accountIds &&
          (accountIds.length !== 1 ||
            accountIds[0] !== selectedThread.accountId)
        )
          return yield* failure(400, "invalid_request");
        const requested = selectedThread
          ? [selectedThread.accountId]
          : accountIds;
        const accounts =
          yield* db<Account>`SELECT a.id,a.provider,CASE WHEN a.review_principal IS NULL THEN 'indexed' ELSE 'private' END AS storage,
      to_char(a.synced_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS as_of,
      to_char(a.history_since,'YYYY-MM-DD') AS since,
      EXISTS (SELECT FROM mailbox_gaps g WHERE (g.tenant_id,g.account_id)=(a.tenant_id,a.id)) AS gaps,
      (SELECT jsonb_agg(jsonb_build_array(g.collection_id,g.read_messages) ORDER BY g.collection_id)::text
        FROM access_grants g WHERE (g.tenant_id,g.account_id)=(a.tenant_id,a.id)) AS grants
      FROM accounts a WHERE a.tenant_id=${actor.tenant_id} AND (a.review_principal IS NULL OR
        (a.review_principal=${actor.principal_id} AND ${token.startsWith("review_")}::boolean AND EXISTS
        (SELECT FROM access_grants g WHERE g.tenant_id=a.tenant_id AND g.account_id=a.id AND g.read_messages)))
      ${requested ? db`AND a.id IN ${db.in(requested)}` : db``} ORDER BY a.id`;
        if (requested && accounts.length !== requested.length)
          return yield* failure(404, "unavailable_account");
        const scope = db`m.tenant_id=${actor.tenant_id}
      ${requested ? db`AND m.account_id IN ${db.in(requested)}` : db``}
      ${range ? db`AND m.received_at>=${range.start}::timestamptz AND m.received_at<${range.end}::timestamptz` : db``}
      ${selectedThread ? db`AND m.thread_id=${selectedThread.threadId}` : db``}`;
        const eligible = yield* listingEligibility(scope);
        const candidates = db`(SELECT m.account_id,m.id,m.thread_id,m.received_at,m.revision,m.is_read,false AS encrypted_review
          FROM messages m WHERE ${scope} AND ${eligible}
          UNION ALL SELECT m.account_id,m.id,m.thread_id,m.received_at,m.revision,m.is_read,true
          FROM private_review_items m WHERE ${scope} AND m.principal_id=${actor.principal_id} AND ${token.startsWith("review_")}::boolean) m`;
        // An account-wide index epoch also changes for private rows. Bind this
        // cursor exclusively to the permitted references, their state and grants.
        const [generation] = yield* db<{
          total: string;
          version: string | null;
        }>`
      SELECT count(*)::text AS total,bit_xor(hashtextextended(jsonb_build_array(
        m.account_id,m.id,m.thread_id,m.received_at AT TIME ZONE 'UTC',m.revision,m.is_read)::text,0))::text AS version
      FROM ${candidates}`;
        const limit = req.limit ?? 25;
        const binding = JSON.stringify([
          actor.tenant_id,
          actor.principal_id,
          requested ?? null,
          range,
          selectedThread ?? null,
          limit,
          accounts.map((a) => [a.id, a.grants]),
          generation.total,
          generation.version,
        ]);
        const sign = (encoded: string) =>
          createHmac("sha256", key)
            .update("list-emails/v1\0")
            .update(binding)
            .update("\0")
            .update(encoded)
            .digest();
        const after = req.cursor ? cursorPosition(req.cursor, sign) : null;
        if (req.cursor && !after) return yield* failure(409, "stale_cursor");
        const rows = yield* db<{
          account_id: string;
          id: string;
          thread_id: string;
          received: string;
          is_read: boolean | null;
          encrypted_review: boolean;
          has_siblings: boolean;
        }>`
      SELECT m.account_id,m.id,m.thread_id,m.is_read,m.encrypted_review,
        CASE WHEN m.encrypted_review THEN EXISTS (
          SELECT FROM private_review_items x WHERE x.tenant_id=${actor.tenant_id} AND x.principal_id=${actor.principal_id}
            AND x.account_id=m.account_id AND x.thread_id=m.thread_id AND x.id<>m.id)
        ELSE EXISTS (SELECT FROM messages x WHERE x.tenant_id=${actor.tenant_id} AND x.account_id=m.account_id
            AND x.thread_id=m.thread_id AND x.id<>m.id AND x.projection_redacted AND x.projection_revision=x.revision)
        END AS has_siblings,
        to_char(m.received_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS received
      FROM ${candidates}
      ${after ? db`WHERE (m.received_at,m.account_id,m.id)<(${after.receivedAt}::timestamptz,${after.accountId}::uuid,${after.messageId}::uuid)` : db``}
      ORDER BY m.received_at DESC,m.account_id DESC,m.id DESC LIMIT ${limit + 1}`;
        const messages = rows
          .slice(0, limit)
          .map((r): typeof reference.Type => ({
            accountId: r.account_id,
            ...(r.encrypted_review ? { encryptedReview: true as const } : {}),
            ...(r.has_siblings ? { hasThreadSiblings: true as const } : {}),
            messageId: r.id,
            threadId: r.thread_id,
            receivedAt: r.received,
            readState:
              r.is_read === null ? "unknown" : r.is_read ? "read" : "unread",
          }));
        let nextCursor: string | null = null;
        if (rows.length > limit) {
          const { receivedAt, accountId, messageId } =
            messages[messages.length - 1];
          const encoded = Buffer.from(
            JSON.stringify({ receivedAt, accountId, messageId }),
          ).toString("base64url");
          nextCursor = encoded + "." + sign(encoded).toString("hex");
        }
        const coverage = accounts.map((a) => accountCoverage(a, range));
        const result = yield* Schema.decodeUnknownEffect(ListMessagesResult)({
          messages,
          nextCursor,
          coverage,
          completeForScope:
            coverage.length > 0 &&
            coverage.every((a) => a.reasons.length === 0),
        });
        yield* db`INSERT INTO disclosures (tenant_id,principal_id,message_ids,operation)
      VALUES (${actor.tenant_id},${actor.principal_id},ARRAY(SELECT jsonb_array_elements_text(${JSON.stringify(messages.map((m) => m.messageId))}::jsonb))::uuid[],'messages.list')`;
        return result;
      }),
    );
  });
