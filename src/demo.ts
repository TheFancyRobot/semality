import { createHash } from "node:crypto";
import { Config, Effect, Redacted } from "effect";
import { SqlClient } from "effect/sql";
import { processEmbedding } from "./embedding-worker.ts";
import { currentContent } from "./services.ts";
import { encrypt, sanitize } from "./privacy.ts";

export const fixture = {
  tenant: "03000000-0000-4000-8000-000000000001",
  principal: "03000000-0000-4000-8000-000000000002",
  account: "03000000-0000-4000-8000-000000000003",
  collection: "03000000-0000-4000-8000-000000000004",
  thread: "03000000-0000-4000-8000-000000000005",
  receipt: "03000000-0000-4000-8000-000000000006",
  privateReply: "03000000-0000-4000-8000-000000000007",
  other: "03000000-0000-4000-8000-000000000008",
};
export const digest = (token: string) =>
  createHash("sha256").update(token).digest("hex");
export interface SyntheticMessage {
  id: string;
  approved: boolean;
  subject: string;
  body: string;
  thread: string;
  receivedAt?: string;
  isRead?: boolean;
}

const demoMessages: SyntheticMessage[] = [
  {
    id: fixture.receipt,
    approved: true,
    subject: "Workshop receipt",
    body: "Replacement chainring, cassette and derailleur purchased for $68 by Dana Example. dana@example.test code 123456.\n> Private medical reply",
    thread: fixture.thread,
  },
  {
    id: fixture.privateReply,
    approved: false,
    subject: "Private reply",
    body: "Confidential clinic appointment, marker Juniper.",
    thread: fixture.thread,
  },
  {
    id: fixture.other,
    approved: true,
    subject: "Workshop receipt",
    body: "Paper napkins for a dinner party, $12.",
    thread: fixture.other,
  },
];

export const seedSyntheticMailbox = (
  rows: readonly SyntheticMessage[],
  options: { embed?: boolean } = {},
) =>
  Effect.gen(function* () {
    const db = yield* SqlClient.SqlClient;
    const content = yield* currentContent;
    const token = Redacted.value(yield* Config.Redacted("DEMO_TOKEN"));
    const f = fixture;
    yield* db.withTransaction(
      Effect.gen(function* () {
        // Only a newly created principal receives the initial grant. Reindexing must preserve revocation.
        const created =
          yield* db`INSERT INTO principals VALUES (${f.tenant},${f.principal},${digest(token)})
      ON CONFLICT (tenant_id,id) DO NOTHING RETURNING id`;
        yield* db`INSERT INTO accounts VALUES (${f.tenant},${f.account},'synthetic',now())
      ON CONFLICT (tenant_id,id) DO UPDATE SET synced_at=excluded.synced_at`;
        yield* db`INSERT INTO collections VALUES (${f.tenant},${f.account},${f.collection}) ON CONFLICT DO NOTHING`;
        if (created.length)
          yield* db`INSERT INTO access_grants (tenant_id,principal_id,account_id,collection_id,read_messages) VALUES (${f.tenant},${f.principal},${f.account},${f.collection},true)`;
        for (const row of rows) {
          const payload = {
            redacted: true,
            subject: sanitize(row.subject),
            body: sanitize(row.body, ["Dana Example"]),
          };
          const text = payload.subject + "\n" + payload.body;
          const box = encrypt(
            content.key,
            [f.tenant, f.account, row.id, 1].join("/"),
            payload,
          );
          yield* db`INSERT INTO messages (tenant_id,account_id,id,thread_id,received_at,revision,payload,terms,projection_revision,projection_redacted,is_read)
          VALUES (${f.tenant},${f.account},${row.id},${row.thread},${row.receivedAt ?? "2025-09-08T14:00:00Z"},1,${box},to_tsvector('english',${text}),1,true,${row.isRead ?? null})
          ON CONFLICT (tenant_id,account_id,id) DO NOTHING`;
          if (row.approved)
            yield* db`INSERT INTO members VALUES (${f.tenant},${f.account},${f.collection},${row.id}) ON CONFLICT DO NOTHING`;
        }
      }),
    );
    // Exercise the worker immediately in the demo; a separate process can recover unfinished jobs.
    if (options.embed !== false)
      yield* Effect.forEach(
        rows,
        (row) =>
          processEmbedding({
            tenant: f.tenant,
            account: f.account,
            message: row.id,
          }),
        { concurrency: 2 },
      );
    const [result] = yield* db<{
      embedded: number;
    }>`SELECT count(*)::integer AS embedded FROM messages
    WHERE tenant_id=${f.tenant} AND account_id=${f.account} AND id IN ${db.in(rows.map((row) => row.id))}
    AND embedding IS NOT NULL AND model=${content.model}`;
    return { imported: rows.length, embedded: result.embedded };
  });
export const seed = seedSyntheticMailbox(demoMessages);
export const revoke = Effect.gen(function* () {
  const db = yield* SqlClient.SqlClient;
  yield* db`DELETE FROM access_grants WHERE principal_id=${fixture.principal} AND tenant_id=${fixture.tenant} AND collection_id=${fixture.collection}`;
});
