import assert from "node:assert/strict";
import { test } from "node:test";
import { PgliteClient } from "@effect/sql-pglite";
import { Effect } from "effect";
import { SqlClient } from "effect/sql";
import { queueClassification } from "../scripts/classify.ts";
import { openEmbeddedDemo } from "../scripts/embedded-db.ts";
import { fixture } from "../src/demo.ts";

test("reprocessing uses an inclusive received-time cutoff and defaults to all history", async (t) => {
  const { db } = await openEmbeddedDemo();
  t.after(() => db.close());
  await Effect.runPromise(Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql.withTransaction(Effect.gen(function* () {
      // now() is fixed within this transaction, including at the exact cutoff.
      yield* sql`SET LOCAL ROLE gateway_writer`;
      yield* sql`INSERT INTO accounts (tenant_id,id,provider)
        VALUES (${fixture.tenant},${fixture.account},'synthetic')`;
      yield* sql`INSERT INTO messages (tenant_id,account_id,id,thread_id,received_at,revision,payload,terms,
          category_labels,category_source,category_version,projection_revision,projection_redacted)
        SELECT ${fixture.tenant},${fixture.account},gen_random_uuid(),${fixture.thread},now()-age,1,'','',
          ARRAY['payment'],source,version,1,true FROM (VALUES
          (interval '48 hours','rules+model','old'),
          (interval '48 hours 1 microsecond','rules+model','old'),
          (interval '1 hour','rules+model','new'),
          (interval '49 hours','regex-fallback','new'),
          (interval '1 hour','regex','new'),
          (interval '1 hour','llm','new'),
          (interval '50 hours','llm','old'),
          (interval '50 hours','regex','old'),
          (interval '1 hour','owner','old')
        ) AS samples(age,source,version)`;
      const reprocess = (days?: string) =>
        queueClassification("reprocess", fixture.tenant, "new", days);
      for (const value of ["", "-1", "1.5", "abc"]) {
        const result = yield* Effect.result(reprocess(value));
        assert.equal(result._tag, "Failure");
      }
      assert.deepEqual(yield* reprocess("0"), { queued: 0 });
      assert.deepEqual(yield* reprocess("2"), { queued: 1 });
      const [queued] = yield* sql<{ at_cutoff: boolean }>`
        SELECT received_at = now() - interval '48 hours' AS at_cutoff
        FROM messages WHERE category_labels IS NULL`;
      assert.equal(queued.at_cutoff, true);
      assert.deepEqual(yield* reprocess("2"), { queued: 0 });
      assert.deepEqual(yield* reprocess(), { queued: 4 });
      assert.deepEqual(yield* reprocess(), { queued: 0 });
    }));
  }).pipe(Effect.provide(PgliteClient.layer({ liveClient: db }))));
});
