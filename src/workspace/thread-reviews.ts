import { randomUUID } from "node:crypto";
import { Effect } from "effect";
import { SqlClient } from "effect/sql";
import { Content } from "../services.ts";
import { failure } from "../errors.ts";
import { listingEligibility } from "../listing-projection.ts";
import { open, seal } from "../privacy.ts";
import { activeRecipient, sealReview, type Recipient } from "../private-review.ts";
import type { ReviewPublicKey } from "../review-keys.ts";
import { reviewPrincipal } from "../review-grant.ts";
import { threadPolicy } from "../thread-attention.ts";
import { runThreadAttention } from "./summaries.ts";
import { identifier } from "./store.ts";

type Scope = { account: string; threads?: string[]; message?: string; lock?: boolean };
type Row = {
  account_id: string;
  thread_id: string;
  anchor: string;
  fingerprint: string;
  principal: string;
  key_id: string | null;
  box: string | null;
  size: number;
};
type Assessment = Effect.Success<ReturnType<typeof runThreadAttention>>;

// Both the worker and the read path identify the same authorized source set.
// Only metadata is needed here, including a generation for same-revision edits.
const threads = (tenant: string, scope?: Scope) =>
  Effect.gen(function* () {
    const db = yield* SqlClient.SqlClient;
    const [workspace] = yield* db<{
      owner_id: string;
    }>`SELECT owner_id FROM workspaces WHERE tenant_id=${tenant}`;
    if (!workspace) return [];
    const principal = reviewPrincipal(tenant, workspace.owner_id);
    const filter = scope?.threads
      ? db`AND m.thread_id IN ${db.in(scope.threads)}`
      : db``;
    const eligible =
      yield* listingEligibility(db`m.tenant_id=${tenant} ${scope ? db`AND m.account_id=${scope.account}` : db``} ${filter} AND EXISTS (
    SELECT FROM members b JOIN access_grants g USING(tenant_id,account_id,collection_id)
    WHERE (b.tenant_id,b.account_id,b.message_id)=(m.tenant_id,m.account_id,m.id)
    AND g.principal_id=${principal} AND g.read_messages)`);
    return yield* db<Row>`WITH permitted AS (
    SELECT c.account_id,c.collection_id,c.folder_version,a.review_principal,k.key_id,p.token_hash
    FROM mailbox_connections c JOIN accounts a ON (a.tenant_id,a.id)=(c.tenant_id,c.account_id)
    JOIN access_grants g ON (g.tenant_id,g.account_id,g.collection_id)=(c.tenant_id,c.account_id,c.collection_id)
    JOIN principals p ON (p.tenant_id,p.id)=(g.tenant_id,g.principal_id)
    LEFT JOIN review_keys k ON (k.tenant_id,k.principal_id)=(a.tenant_id,a.review_principal)
    WHERE c.tenant_id=${tenant} AND g.principal_id=${principal} AND g.read_messages
    ${scope ? db`AND c.account_id=${scope.account}` : db``}
    ${scope?.lock ? db`FOR SHARE OF c,a,g` : db``}
  ), sources AS (
    SELECT m.id,m.thread_id,m.received_at,m.revision,m.thread_generation,p.* FROM permitted p
    JOIN members b ON b.tenant_id=${tenant} AND (b.account_id,b.collection_id)=(p.account_id,p.collection_id)
    JOIN messages m ON (m.tenant_id,m.account_id,m.id)=(b.tenant_id,b.account_id,b.message_id)
    WHERE p.review_principal IS NULL AND ${eligible} ${filter}
    UNION ALL
    SELECT m.id,m.thread_id,m.received_at,m.revision,m.thread_generation,p.* FROM permitted p
    JOIN private_review_items m ON m.tenant_id=${tenant} AND (m.account_id,m.collection_id)=(p.account_id,p.collection_id)
    WHERE p.review_principal=${principal} AND m.principal_id=p.review_principal AND m.key_id=p.key_id ${filter}
  ), grouped AS (
    SELECT account_id,thread_id,key_id,count(*)::int AS size,max(received_at) AS newest,
      (array_agg(id ORDER BY received_at DESC,id DESC))[1] AS anchor,
      encode(sha256(convert_to(concat_ws('/',${threadPolicy}::text,${principal}::text,key_id,collection_id,folder_version,token_hash,
        string_agg(concat_ws(':',id,revision,thread_generation,extract(epoch from received_at)),',' ORDER BY id)), 'UTF8')),'hex') AS fingerprint
    FROM sources GROUP BY account_id,thread_id,key_id,collection_id,folder_version,token_hash
    HAVING count(*)>1 ${scope?.message ? db`AND bool_or(id=${scope.message})` : db``}
  ) SELECT g.*, ${principal}::text AS principal,s.result_box AS box FROM grouped g
    LEFT JOIN thread_assessments s ON s.tenant_id=${tenant} AND (s.account_id,s.thread_id,s.fingerprint)=(g.account_id,g.thread_id,g.fingerprint)
    ${scope ? db`` : db`WHERE s.result_box IS NULL AND (s.due IS NULL OR s.due <= now())`}
    ORDER BY newest DESC,account_id,thread_id ${scope ? db`` : db`LIMIT 1`}`;
  });

const identity = (tenant: string, row: Row) =>
  [
    "thread-review",
    tenant,
    row.principal,
    row.account_id,
    row.thread_id,
    row.fingerprint,
  ].join("/");
const readResult = (tenant: string, row: Row) =>
  Effect.gen(function* () {
    if (!row.box) return { pending: true };
    if (row.key_id) return { envelope: row.box };
    const { key } = yield* Content;
    return JSON.parse(
      open(key, identity(tenant, row), row.box).toString(),
    ) as Assessment;
  });

export const readThreadReviews = (
  tenant: string,
  account: string,
  ids: unknown,
  lock = false,
) =>
  Effect.gen(function* () {
    if (!Array.isArray(ids) || !ids.length || ids.length > 100)
      return yield* failure(400, "invalid_thread_list");
    const rows = yield* threads(tenant, {
      account,
      threads: ids.map(identifier),
      lock,
    });
    return yield* Effect.forEach(rows, (row) =>
      Effect.map(readResult(tenant, row), (result) => ({
        threadId: row.thread_id,
        version: row.fingerprint,
        result,
      })),
    );
  });
export const readThreadForMessage = (
  tenant: string,
  account: string,
  message: string,
) =>
  Effect.gen(function* () {
    const [row] = yield* threads(tenant, { account, message });
    if (!row) return yield* failure(404, "thread_unavailable");
    return yield* readResult(tenant, row);
  });

// Claim before fetching any mail. New input can supersede a lease. Readers and
// writers independently check the source fingerprint so stale results stay invisible.
export const processThreadReview = (tenant: string) =>
  Effect.gen(function* () {
    const db = yield* SqlClient.SqlClient;
    const [row] = yield* threads(tenant);
    if (!row) return false;
    const lease = randomUUID();
    const claimed =
      yield* db`INSERT INTO thread_assessments AS s (tenant_id,account_id,thread_id,fingerprint,lease,due)
    VALUES (${tenant},${row.account_id},${row.thread_id},${row.fingerprint},${lease},now()+interval '5 minutes')
    ON CONFLICT (tenant_id,account_id,thread_id) DO UPDATE SET fingerprint=excluded.fingerprint,lease=excluded.lease,
      due=excluded.due,result_box=NULL WHERE s.fingerprint<>excluded.fingerprint OR (s.result_box IS NULL AND s.due<=now())
    RETURNING lease`;
    if (!claimed.length) return false;
    const own = db`tenant_id=${tenant} AND account_id=${row.account_id} AND thread_id=${row.thread_id} AND lease=${lease}`;
    const work = Effect.gen(function* () {
      let recipient: Recipient | undefined;
      if (row.key_id) {
        const [k] = yield* db<{
          public_key: ReviewPublicKey;
        }>`SELECT public_key FROM review_keys WHERE tenant_id=${tenant}
        AND principal_id=${row.principal} AND key_id=${row.key_id}`;
        if (!k) return yield* failure(409, "thread_key_changed");
        recipient = yield* activeRecipient(
          tenant, row.principal,
          row.key_id,
          k.public_key,
        );
      }
      const result =
        row.size > 8
          ? { complete: false, requests: [], members: [], older: true }
          : yield* runThreadAttention(tenant, row.account_id, row.anchor);
      // A transient provider failure for an accessible sibling needs another pass.
      if ("unavailable" in result && result.unavailable)
        return yield* failure(503, "thread_source_unavailable");
      const [latest] = yield* threads(tenant, {
        account: row.account_id,
        threads: [row.thread_id],
      });
      if (latest?.fingerprint !== row.fingerprint) {
        yield* db`DELETE FROM thread_assessments WHERE ${own}`;
        return;
      }
      let box: string;
      if (recipient) {
        box = yield* sealReview(
          tenant,
          row.account_id,
          row.thread_id,
          recipient,
          "semality-thread-review-v1",
          result,
        );
      } else {
        box = seal(
          (yield* Content).key,
          identity(tenant, row),
          Buffer.from(JSON.stringify(result)),
        );
      }
      yield* db`UPDATE thread_assessments SET result_box=${box},lease=NULL WHERE ${own}`;
    });
    yield* work.pipe(
      Effect.catch(
        () =>
          db`UPDATE thread_assessments SET lease=NULL,due=now()+interval '1 minute' WHERE ${own}`,
      ),
      Effect.onInterrupt(() =>
        db`UPDATE thread_assessments SET lease=NULL,due=now() WHERE ${own}`.pipe(Effect.ignore),
      ),
    );
    return true;
  });

// Independent of HTTP sessions and task/webhook delivery. Never overlap passes.
export function threadReviewLoop(pass: () => Promise<unknown>, message = "Background thread review pass unavailable.") {
  let timer: NodeJS.Timeout | undefined, running: Promise<void> | undefined;
  return {
    start() {
      timer ??= setInterval(() => {
        running ??= pass()
          .then(
            () => {},
            () => console.error(message),
          )
          .finally(() => {
            running = undefined;
          });
      }, 2000);
    },
    async close() {
      clearInterval(timer);
      await running;
    },
  };
}
