import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { Effect, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { currentContent, failure, withInferenceCheck } from "./services.ts";
import { Labels } from "./taxonomy.ts";
import { decrypt } from "./privacy.ts";
import { onlyRedactionMarkers, sanitizeMailbox } from "./mail-privacy.ts";
import { isOpaqueToken, sha256Digest } from "./identity/auth.ts";

const id = Schema.String.check(Schema.isUUID());
const timestamp = Schema.String.check(
  Schema.isPattern(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/),
);
export const SearchRequest = Schema.Struct({
  query: Schema.String.check(Schema.isBetweenLength(1, 512)),
  mode: Schema.Literals(["keyword", "semantic", "hybrid"]),
  categories: Schema.optionalKey(Labels),
  receivedRange: Schema.optionalKey(
    Schema.Struct({ start: timestamp, end: timestamp }),
  ),
  accountIds: Schema.optionalKey(
    Schema.Array(id).check(Schema.isBetweenLength(1, 32)),
  ),
  groupBy: Schema.optionalKey(Schema.Literals(["message", "thread"])),
  cursor: Schema.optionalKey(
    Schema.String.check(Schema.isBetweenLength(1, 512)),
  ),
  limit: Schema.optionalKey(
    Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 100 })),
  ),
});

const Mode = Schema.Literals(["keyword", "semantic", "hybrid"]);
const Interval = Schema.Struct({ start: timestamp, end: timestamp });
export const SearchResult = Schema.Struct({
  requestedMode: Mode,
  appliedCategories: Labels,
  completeForRequestedMode: Schema.Boolean,
  hits: Schema.Array(
    Schema.Struct({
      messageId: id,
      accountId: id,
      threadId: id,
      receivedAt: timestamp,
      categories: Schema.NullOr(Labels),
      excerpt: Schema.String,
      provenance: Schema.Struct({
        source: Schema.Literal("message"),
        projection: Schema.Literals(["redacted", "unredacted"]),
      }),
    }),
  ),
  coverage: Schema.Array(
    Schema.Struct({
      accountId: id,
      provider: Schema.String,
      scope: Schema.Literal("authorized_collection"),
      requestedRange: Schema.NullOr(Interval),
      asOf: Schema.NullOr(timestamp),
      historyStart: Schema.NullOr(timestamp),
      effectiveMode: Schema.NullOr(Mode),
      completeIntervals: Schema.Array(Interval),
      reasons: Schema.Array(Schema.String),
      missingEmbeddings: Schema.optionalKey(Schema.Int),
    }),
  ),
  nextCursor: Schema.NullOr(Schema.String),
});

export function authenticate(token: string, allowReview = false) {
  return Effect.gen(function* () {
    if (
      !/^(?:app_)?[a-f0-9]{64}$/.test(token) &&
      !(allowReview && /^review_[a-f0-9]{64}$/.test(token))
    )
      return yield* failure(401, "unauthorized");
    const db = yield* SqlClient.SqlClient;
    const hash = createHash("sha256").update(token).digest("hex");
    const [principal] = yield* db<{
      tenant_id: string;
      principal_id: string;
    }>`SELECT * FROM authenticate(${hash}) WHERE current_user = 'gateway_api'`;
    if (!principal) return yield* failure(401, "unauthorized");
    return { ...principal, ...(token.startsWith("app_") && { credentialDigest: hash }) };
  });
}

// Reserve one data call before inference and revalidate the grant before releasing its result.
export const applicationRequest = <A, E, R>(token: string, operation: Effect.Effect<A, E, R>) => {
  if (!token.startsWith("app_")) return operation;
  return Effect.gen(function* () {
    const db = yield* SqlClient.SqlClient;
    const hash = createHash("sha256").update(token).digest("hex");
    const charge = (expected: number | null, bytes: number) => Effect.gen(function* () {
      const [row] = yield* db<{ version: number }>`SELECT charge_application(${hash},${expected},${bytes}) AS version`;
      if (row.version < 0) return yield* failure(401, "unauthorized");
      if (!row.version) return yield* failure(429, "application_limit_exceeded");
      return row.version;
    });
    const version = yield* charge(null, 0);
    const result = yield* operation;
    yield* charge(version, Buffer.byteLength(JSON.stringify(result)));
    return result;
  });
};

export const search = (token: string, input: unknown) =>
  scopedSearch(authenticate(token), input);

export const searchForSession = (token: string, input: unknown) => {
  const actor = Effect.gen(function* () {
    if (!isOpaqueToken(token)) return yield* failure(401, "account_session_required");
    const db = yield* SqlClient.SqlClient;
    const [principal] = yield* db<{ tenant_id: string; principal_id: string }>`
      SELECT * FROM account_search_actor(${sha256Digest(token)}) WHERE current_user = 'gateway_api'`;
    if (!principal) return yield* failure(401, "account_session_required");
    return principal;
  });
  // Recheck outside the search snapshot as well, so a revoked session cannot
  // receive a response from a query it started while still signed in.
  return scopedSearch(actor, input, "owner").pipe(Effect.tap(() => actor));
};

export type ReportSearchScope = {
  tenantId: string;
  ownerId: string;
  accountId: string;
  collectionId: string;
  folderKeys: readonly string[] | null;
  historyStart: string | null;
};
export type ReportExecution = ReportSearchScope & {
  beforeInference: Effect.Effect<void, unknown, SqlClient.SqlClient>;
};

// The worker role has broader database privileges than the API role. Build
// both candidate sets and their coverage from the explicit report grant.
export const reportMessageScope = (db: SqlClient.SqlClient, scope: ReportSearchScope) => db`
  m.tenant_id=${scope.tenantId} AND m.account_id=${scope.accountId}
  AND m.projection_redacted AND m.projection_revision=m.revision
  ${scope.historyStart ? db`AND m.received_at >= ${scope.historyStart + "T00:00:00Z"}::timestamptz` : db``}
  AND EXISTS (
    SELECT FROM members b JOIN access_grants g USING (tenant_id,account_id,collection_id)
    WHERE (b.tenant_id,b.account_id,b.message_id)=(m.tenant_id,m.account_id,m.id)
      AND b.collection_id=${scope.collectionId} AND g.principal_id=${scope.ownerId} AND g.read_messages
  )
  ${scope.folderKeys === null ? db`` : db`AND EXISTS (
    SELECT FROM mailbox_message_folders f WHERE (f.tenant_id,f.account_id,f.message_id)=(m.tenant_id,m.account_id,m.id)
      AND f.folder_keys && ARRAY(SELECT jsonb_array_elements_text(${JSON.stringify(scope.folderKeys)}::jsonb)::uuid)
  )`}`;

export const searchForReport = (scope: ReportExecution, input: Omit<typeof SearchRequest.Type, "cursor" | "accountIds">) =>
  scopedSearch(
    Effect.succeed({ tenant_id: scope.tenantId, principal_id: scope.ownerId }),
    { ...input, accountIds: [scope.accountId] },
    scope,
  );

const scopedSearch = <E>(
  resolveActor: Effect.Effect<{
    tenant_id: string;
    principal_id: string;
  }, E, SqlClient.SqlClient>,
  input: unknown,
  access?: "owner" | ReportExecution,
) =>
  Effect.gen(function* () {
    const actor = yield* resolveActor;
    const req = yield* Schema.decodeUnknownEffect(SearchRequest)(input, {
      onExcessProperty: "error",
    }).pipe(Effect.mapError(() => failure(400, "invalid_request")));
    const query = req.query.trim();
    const report = access === "owner" ? undefined : access;
    const allowRawKeyword = access === "owner" && req.mode === "keyword";
    const categories = [...new Set(req.categories)].sort();
    const range = req.receivedRange ?? null;
    if (
      !query ||
      query.includes("\0") ||
      (range && !(Date.parse(range.start) < Date.parse(range.end)))
    )
      return yield* failure(400, "invalid_request");
    const content = yield* currentContent;
    if (report && !content.local && !content.systemProvider) return yield* failure(409, "local_embedding_endpoint_required");
    const embeddingQuery = req.mode === "keyword" || content.embeddingsEnabled === false
      ? null
      : yield* sanitizeMailbox("", query).pipe(
          Effect.map(({ body }) => body.trim() || null),
          Effect.catchTag("GatewayError", () => Effect.succeed(null)),
        );
    const db = yield* SqlClient.SqlClient;
    let vector: string | null = null;
    const masked = embeddingQuery !== null && onlyRedactionMarkers(embeddingQuery);
    if (embeddingQuery !== null && !masked) {
      const check = Effect.gen(function* () {
        const current = yield* resolveActor;
        if (current.tenant_id !== actor.tenant_id || current.principal_id !== actor.principal_id)
          return yield* failure(401, "unauthorized");
        if (report) yield* report.beforeInference;
        if (content !== (yield* currentContent))
          return yield* failure(409, "inference_destination_changed");
      });
      vector = yield* withInferenceCheck(check,
        send => content.embed(embeddingQuery, "query", actor.tenant_id, send),
      ).pipe(
        Effect.catchIf(error => ["semantic_index_unavailable", "embedding_input_too_long", "embedding_model_unconfigured"].includes(error.code),
          () => Effect.succeed(null)),
      );
    }
    return yield* db.withTransaction(
      Effect.gen(function* () {
        yield* db`SET TRANSACTION ISOLATION LEVEL REPEATABLE READ`;
        const actor = yield* resolveActor;
        if (!report) yield* db`SELECT set_config('gateway.tenant',${actor.tenant_id},true), set_config('gateway.principal',${actor.principal_id},true)`;
        const ids = req.accountIds
          ? db`AND a.id IN ${db.in(req.accountIds)}`
          : db``;
        const dates = range
          ? db`AND m.received_at >= ${range.start}::timestamptz AND m.received_at < ${range.end}::timestamptz`
          : db``;
        const reportScope = report ? db`AND ${reportMessageScope(db, report)}` : db``;
        const tenantScope = report ? db`AND m.tenant_id=${report.tenantId}` : db``;
        const redacted = allowRawKeyword ? db`` : db`AND m.projection_redacted AND m.projection_revision=m.revision`;
        const accounts = yield* db<{
          id: string;
          provider: string;
          synced: string | null;
          since: string | null;
          epoch: string;
          gaps: boolean;
          ready: boolean;
          vectors: number;
          partial: boolean;
          category_state: string | null;
          missing: number;
        }>`SELECT a.id,a.provider,to_char(retained_history_start(a.history_since,a.retention_days),'YYYY-MM-DD') AS since,a.synced_at::text AS synced,a.index_epoch::text AS epoch,
       EXISTS (SELECT FROM mailbox_gaps g WHERE g.tenant_id=a.tenant_id AND g.account_id=a.id) AS gaps,
       v.vectors,v.total=v.vectors AS ready,v.partial,v.category_state,(v.total-v.vectors)::int AS missing
       FROM accounts a CROSS JOIN LATERAL (
         SELECT ${
           categories.length
             ? db`count(*) FILTER (WHERE m.category_labels IS NULL)>0 AS partial,
           bit_xor(hashtextextended(m.id::text || m.category_updated::text,0))::text AS category_state`
             : db`false AS partial,NULL::text AS category_state`
         },
           count(*) AS total,count(*) FILTER (WHERE m.embedding IS NOT NULL AND m.model=${content.model})::int AS vectors
         FROM messages m WHERE m.account_id=a.id AND m.tenant_id=a.tenant_id ${redacted}
           ${report ? db`${reportScope} ${dates}` : db``}
       ) v WHERE a.review_principal IS NULL ${ids}
         ${report ? db`AND a.tenant_id=${report.tenantId} AND EXISTS (
           SELECT FROM access_grants g WHERE (g.tenant_id,g.account_id)=(a.tenant_id,a.id)
             AND g.collection_id=${report.collectionId} AND g.principal_id=${report.ownerId} AND g.read_messages
         )` : db``} ORDER BY a.id`;
        if (req.accountIds && accounts.length !== new Set(req.accountIds).size)
          return yield* failure(404, "unavailable_account");
        if (accounts.length && req.mode === "semantic" && masked)
          return yield* failure(422, "semantic_query_redacted");
        if (
          accounts.length &&
          req.mode === "semantic" &&
          (!vector || accounts.every((a) => !a.ready && !a.vectors))
        ) {
          return yield* failure(503, "semantic_index_unavailable");
        }
        const coverage = accounts.map((a) => {
          const usable = vector !== null && (a.ready || a.vectors > 0);
          const mode =
            req.mode === "keyword" || usable
              ? req.mode
              : req.mode === "hybrid"
                ? "keyword"
                : null;
          const asOf = a.synced ? new Date(a.synced).toISOString() : null;
          const historyStart = a.since ? a.since + "T00:00:00.000Z" : null;
          const beforeHistory =
            historyStart !== null &&
            (!range || Date.parse(range.start) < Date.parse(historyStart));
          const start = beforeHistory ? historyStart : range?.start;
          const end =
            range && asOf
              ? new Date(
                  Math.min(Date.parse(range.end), Date.parse(asOf)),
                ).toISOString()
              : null;
          const reasons =
            mode === req.mode ? [] : [masked ? "semantic_query_redacted" : "semantic_index_unavailable"];
          if (mode && mode !== "keyword" && !a.ready)
            reasons.push("semantic_index_partial");
          if (a.partial) reasons.push("category_index_partial");
          if (a.gaps) reasons.push("messages_unavailable");
          if (beforeHistory) reasons.push("history_start_limit");
          if (!asOf) reasons.push("import_in_progress");
          if (range && asOf && Date.parse(range.end) > Date.parse(asOf))
            reasons.push("stale_checkpoint");
          return {
            accountId: a.id,
            provider: a.provider,
            requestedRange: range,
            scope: "authorized_collection",
            asOf,
            historyStart,
            effectiveMode: mode,
            completeIntervals:
              start &&
              end &&
              mode &&
              (mode === "keyword" || a.ready) &&
              !a.partial &&
              !a.gaps &&
              Date.parse(end) > Date.parse(start)
                ? [{ start, end }]
                : [],
            reasons,
            ...(report && { missingEmbeddings: a.missing }),
          };
        });
        // Bind each page to the caller, query, mode availability, and visible account generations.
        const state = JSON.stringify([
          actor,
          allowRawKeyword,
          { ...req, cursor: undefined },
          coverage,
          req.mode === "keyword" ? null : [content.model, embeddingQuery],
          accounts.map((a) => [
            a.epoch,
            a.category_state,
            req.mode === "keyword" ? null : a.vectors,
          ]),
        ]);
        const sign = (offset: number) =>
          createHmac("sha256", content.key)
            .update("cursor/")
            .update(state)
            .update("/" + offset)
            .digest("hex");
        let offset = 0;
        if (req.cursor) {
          const match = /^(\d{1,9})\.([0-9a-f]{64})$/.exec(req.cursor);
          if (
            !match ||
            !timingSafeEqual(
              Buffer.from(match[2], "hex"),
              Buffer.from(sign(Number(match[1])), "hex"),
            )
          ) {
            return yield* failure(409, "stale_cursor");
          }
          offset = Number(match[1]);
        }
        const pageSize = req.limit ?? 25;
        const lexical = coverage
          .filter((c) => c.effectiveMode && c.effectiveMode !== "semantic")
          .map((c) => c.accountId);
        const semantic = coverage
          .filter((c) => c.effectiveMode && c.effectiveMode !== "keyword")
          .map((c) => c.accountId);
        const lexicalScope = lexical.length
          ? db`account_id IN ${db.in(lexical)}`
          : db`false`;
        const semanticScope = semantic.length
          ? db`account_id IN ${db.in(semantic)}`
          : db`false`;
        const distance = db`embedding <=> ${vector}::vector`;
        const categoryFilter = categories.length
          ? db`AND category_labels @> ARRAY(SELECT jsonb_array_elements_text(${JSON.stringify(categories)}::jsonb))`
          : db``;
        // RLS has already reduced each candidate set to messages in the principal's explicitly granted collections.
        const rows = yield* db<{
          id: string;
          account_id: string;
          thread_id: string;
          received: string;
          revision: number;
          category_labels: string[] | null;
          payload: string;
        }>`WITH lex AS (
          SELECT account_id,id,row_number() OVER (ORDER BY ts_rank(terms,q) DESC,account_id,id) AS pos
          FROM messages m, websearch_to_tsquery('english',${query}) q WHERE ${lexicalScope} AND terms @@ q ${redacted} ${dates} ${categoryFilter} ${reportScope}
        ), sem AS (
          SELECT account_id,id,row_number() OVER semantic_order AS pos
          FROM messages m WHERE ${semanticScope} AND model=${content.model} AND embedding IS NOT NULL ${redacted} ${dates} ${categoryFilter} ${reportScope}
          WINDOW semantic_order AS (ORDER BY ${distance},account_id,id)
        ), fused AS (
          SELECT account_id,id,sum(1.0/(60+pos)) AS score FROM (SELECT * FROM lex UNION ALL SELECT * FROM sem) ranked GROUP BY account_id,id
        ), candidates AS (
          SELECT m.account_id,m.id,m.thread_id,f.score AS score FROM messages m JOIN fused f USING(account_id,id) WHERE true ${tenantScope}
        ), scored AS (
          SELECT m.* FROM candidates m
        ), grouped AS (
          SELECT *,row_number() OVER (PARTITION BY account_id, CASE WHEN ${req.groupBy === "thread"}::boolean THEN thread_id ELSE id END
            ORDER BY score DESC,id) AS member_rank FROM scored
        ), page AS (
          SELECT account_id,id,score FROM grouped WHERE member_rank=1
          ORDER BY score DESC,account_id,id LIMIT ${pageSize + 1} OFFSET ${offset}
        )
        SELECT m.id,m.account_id,m.thread_id,m.received_at::text AS received,m.revision,m.payload,to_json(m.category_labels) AS category_labels
        FROM page p JOIN messages m USING(account_id,id) WHERE true ${tenantScope} ORDER BY p.score DESC,p.account_id,p.id`;
        const hits = [];
        for (const r of rows.slice(0, pageSize)) {
          const boxId = [actor.tenant_id, r.account_id, r.id, r.revision].join(
            "/",
          );
          const payload = decrypt(content.key, boxId, r.payload);
          if (!allowRawKeyword && payload.redacted !== true)
            return yield* failure(503, "search_projection_unavailable");
          hits.push({
            messageId: r.id,
            categories: r.category_labels,
            threadId: r.thread_id,
            accountId: r.account_id,
            receivedAt: new Date(r.received).toISOString(),
            excerpt: payload.body.slice(0, 300),
            provenance: {
              source: "message",
              projection:
                payload.redacted === true ? "redacted" : "unredacted",
            },
          });
        }
        if (!report) yield* db`INSERT INTO disclosures (tenant_id,principal_id,message_ids) VALUES
      (${actor.tenant_id},${actor.principal_id},ARRAY(SELECT jsonb_array_elements_text(${JSON.stringify(hits.map((h) => h.messageId))}::jsonb)::uuid))`;
        return yield* Schema.decodeUnknownEffect(SearchResult)({
          requestedMode: req.mode,
          appliedCategories: categories,
          completeForRequestedMode: coverage.every((c) => !c.reasons.length),
          hits,
          coverage,
          nextCursor:
            rows.length > pageSize
              ? offset + pageSize + "." + sign(offset + pageSize)
              : null,
        });
      }),
    );
  });
