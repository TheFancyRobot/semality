import { decrypt } from "../privacy.ts";
import { AttentionSourceCheck } from "../attention.ts";
import { Content } from "../services.ts";
import { assessConversation } from "../thread-attention.ts";
import { Effect } from "effect";
import { SqlClient } from "effect/sql";
import { MailSource, mailboxPreview } from "../mailbox-sync.ts";
import { failure } from "../errors.ts";
import { listingEligibility } from "../listing-projection.ts";
import { disabledWorkspaces } from "./owner.ts";
import { reviewPrincipal } from "../review-grant.ts";
import {
  summarize,
  type SummaryInput,
  type SummaryKind,
} from "../tasks/summarize.ts";

type SourceRow = {
  id: string;
  received: string;
  revision: string;
  payload: string | null;
  scope: string;
  credential: string;
  since: string | null;
  incomplete: boolean;
};
// Resolve the anchor and every sibling through the same readable collection. Re-run this
// snapshot after inference to fence source changes, deletion, grant rotation and revocation.
const withMailboxMessages = <A extends object, E, R>(
  tenant: string,
  account: string,
  message: string,
  kind: SummaryKind,
  indexedText: boolean,
  assess: (messages: SummaryInput[], truncated: boolean) => Effect.Effect<A,E,R>,
) =>
  Effect.gen(function* () {
    const db = yield* SqlClient.SqlClient;
    const source = yield* MailSource;
    const [workspace] = yield* db<{
      owner_id: string;
    }>`SELECT owner_id FROM workspaces WHERE tenant_id=${tenant}`;
    if (!workspace) return yield* failure(404, "summary_source_unavailable");
    const principal = reviewPrincipal(tenant, workspace.owner_id);
    const indexed =
      yield* listingEligibility(db`m.tenant_id=${tenant} AND m.account_id=${account}
    AND EXISTS (SELECT FROM members b JOIN access_grants g USING (tenant_id,account_id,collection_id)
      WHERE (b.tenant_id,b.account_id,b.message_id)=(m.tenant_id,m.account_id,m.id) AND g.read_messages AND g.principal_id=${principal})`);
    const snapshot = db<SourceRow>`WITH permitted AS (
    SELECT c.collection_id, c.folder_version::text AS scope, p.token_hash AS credential,
      retained_history_start(a.history_since,a.retention_days) AS since, a.synced_at IS NULL OR c.round_started_at IS NOT NULL OR c.cursor_box IS NULL OR EXISTS(SELECT FROM mailbox_gaps gap WHERE
        (gap.tenant_id,gap.account_id)=(c.tenant_id,c.account_id)) AS incomplete
    FROM mailbox_connections c JOIN accounts a ON (a.tenant_id,a.id)=(c.tenant_id,c.account_id)
    JOIN access_grants g ON (g.tenant_id,g.account_id,g.collection_id)=(c.tenant_id,c.account_id,c.collection_id)
    JOIN principals p ON (p.tenant_id,p.id)=(g.tenant_id,g.principal_id)
    WHERE c.tenant_id=${tenant} AND c.account_id=${account} AND g.principal_id=${principal} AND g.read_messages
      AND c.tenant_id NOT IN (${disabledWorkspaces(db)})
  ), readable AS NOT MATERIALIZED (
    SELECT i.id,i.thread_id,i.received_at,i.revision,NULL::text AS payload,p.* FROM private_review_items i
    JOIN permitted p USING(collection_id) WHERE i.tenant_id=${tenant} AND i.account_id=${account} AND i.principal_id=${principal}
    UNION ALL
    SELECT m.id,m.thread_id,m.received_at,m.revision,
      ${indexedText ? db`m.payload` : db`NULL::text`} AS payload,p.* FROM messages m
    JOIN members b ON (b.tenant_id,b.account_id,b.message_id)=(m.tenant_id,m.account_id,m.id)
    JOIN permitted p USING(collection_id) WHERE m.tenant_id=${tenant} AND m.account_id=${account} AND ${indexed}
  ) SELECT DISTINCT id,(id=${message}) AS anchor,received_at::text AS received,revision::text,payload,scope,credential,since::text,incomplete
    FROM readable WHERE ${kind === "thread" ? db`thread_id=(SELECT DISTINCT thread_id FROM readable WHERE id=${message})` : db`id=${message}`}
    ORDER BY anchor DESC,received DESC,id DESC LIMIT 9`;
    const before = yield* snapshot;
    if (!before.length)
      return yield* failure(404, "summary_source_unavailable");
    const messages: SummaryInput[] = [];
    let unavailable = 0;
    for (const row of before
      .slice(0, 8)
      .sort(
        (a, b) =>
          Date.parse(a.received) - Date.parse(b.received) ||
          a.id.localeCompare(b.id),
      )) {
      if (row.payload) {
        const {key} = yield* Content;
        const payload = decrypt(key,[tenant,account,row.id,row.revision].join("/"),row.payload);
        if (payload.redacted !== true) return yield* failure(403,"redacted_source_required");
        messages.push({messageId:row.id,subject:payload.subject,body:payload.body,receivedAt:new Date(row.received).toISOString()});
        continue;
      }
      const fetched = yield* Effect.result(
        mailboxPreview(tenant, account, row.id),
      );
      if (fetched._tag === "Failure") {
        if (
          row.id === message ||
          !("code" in fetched.failure) ||
          !["not_found", "preview_unavailable"].includes(
            String(fetched.failure.code),
          )
        )
          return yield* Effect.fail(fetched.failure);
        unavailable++;
        continue;
      }
      const preview = fetched.success;
      const clean = yield* source.sanitize(
        preview.subject,
        preview.text,
        preview.participantNames,
      );
      messages.push({
        messageId: row.id,
        receivedAt: new Date(row.received).toISOString(),
        subject: clean.subject,
        body: clean.body,
      });
    }
    if (!messages.length)
      return yield* failure(404, "summary_source_unavailable");
    const current = Effect.gen(function* () {
      const rows = yield* snapshot.pipe(Effect.mapError(() => failure(503, "summary_source_unavailable")));
      if (JSON.stringify(rows) !== JSON.stringify(before))
        return yield* failure(409, "summary_sources_changed");
    });
    yield* current;
    const result = yield* assess(messages, before.length > 8 || unavailable > 0)
      .pipe(Effect.provideService(AttentionSourceCheck, current));
    yield* current;
    return {
      ...result,
      count: messages.length,
      older: before.length > 8,
      unavailable,
      limitedHistory: kind === "thread" && !!before[0].since,
      incomplete: before.some((r) => r.incomplete),
    };
  });

export const runMailboxSummary = (tenant:string,account:string,message:string,kind:SummaryKind) =>
  withMailboxMessages(tenant,account,message,kind,false,(messages,truncated) => summarize(kind,messages,truncated));

export const runThreadAttention = (tenant:string,account:string,message:string) =>
  withMailboxMessages(tenant,account,message,"thread",true,(messages,truncated) => Effect.gen(function* () {
    const members = messages.map(m => m.messageId);
    if (truncated || members.length < 2) return {complete:false,requests:[],members};
    const assessment = yield* assessConversation(messages).pipe(
      Effect.catchTag("GatewayError", err => err.code === "thread_assessment_invalid"
        ? Effect.succeed({complete:false,requests:[]})
        : Effect.fail(err)),
    );
    return {...assessment,members};
  }));
