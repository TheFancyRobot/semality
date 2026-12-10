import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { readdir } from "node:fs/promises";
import { PGlite } from "@electric-sql/pglite";
import { vector } from "@electric-sql/pglite-pgvector";
import { applyEmbeddedMigration } from "../scripts/embedded-db.ts";
import { PgliteClient } from "@effect/sql-pglite";
import { Effect, Layer, ManagedRuntime } from "effect";
import { Content } from "../src/services.ts";
import { encrypt } from "../src/privacy.ts";
import { backfillListingProjections } from "../src/listing-projection.ts";

test("upgrades preserve grants and restore general message embedding jobs", async (t) => {
  const db = await PGlite.create({ extensions: { vector } });
  t.after(() => db.close());
  await applyEmbeddedMigration(db, "001-foundation.sql");
  const tenant = randomUUID(),
    account = randomUUID(),
    message = randomUUID(),
    principal = randomUUID(),
    collection = randomUUID();
  await db.query("INSERT INTO accounts VALUES ($1,$2,'synthetic',now())", [
    tenant,
    account,
  ]);
  await db.query(
    "INSERT INTO principals VALUES ($1,$2,'synthetic-token-digest')",
    [tenant, principal],
  );
  await db.query("INSERT INTO collections VALUES ($1,$2,$3)", [
    tenant,
    account,
    collection,
  ]);
  await db.query("INSERT INTO access_grants VALUES ($1,$2,$3,$4)", [
    tenant,
    principal,
    account,
    collection,
  ]);
  await db.query(
    "INSERT INTO messages VALUES ($1,$2,$3,$3,now(),1,'fixture',''::tsvector,NULL,NULL)",
    [tenant, account, message],
  );
  await applyEmbeddedMigration(db, "002-embedding-jobs.sql");
  await applyEmbeddedMigration(db, "003-message-read.sql");
  assert.deepEqual(
    (await db.query("SELECT read_messages FROM access_grants")).rows,
    [{ read_messages: false }],
  );
  const job = async () =>
    (await db.query("SELECT attempts,lease_id,revision FROM embedding_jobs"))
      .rows;
  assert.deepEqual(await job(), [{ attempts: 0, lease_id: null, revision: 1 }]);
  const lease = randomUUID();
  await db.query(
    "UPDATE embedding_jobs SET lease_id=$1, lease_until=now()+interval '1 minute', attempts=2",
    [lease],
  );
  await db.exec("UPDATE messages SET embedding=NULL");
  assert.deepEqual(await job(), [
    { attempts: 2, lease_id: lease, revision: 1 },
  ]);
  await db.exec("UPDATE messages SET revision=2,embedding=NULL");
  assert.deepEqual(await job(), [{ attempts: 0, lease_id: null, revision: 2 }]);
  // An existing index must survive the dimension migration without re-embedding.
  await db.query("UPDATE messages SET embedding=$1::vector, model='legacy'", [
    JSON.stringify(Array(384).fill(1)),
  ]);
  await applyEmbeddedMigration(db, "009-embedding-dimensions.sql");
  assert.deepEqual(
    (
      await db.query(
        "SELECT model, vector_dims(embedding) AS dims FROM messages",
      )
    ).rows,
    [{ model: "legacy", dims: 384 }],
  );
  assert.deepEqual(await job(), []);
  await applyEmbeddedMigration(db, "010-purchase-search.sql");
  assert.deepEqual(await job(), [{ attempts: 0, lease_id: null, revision: 2 }]);
  await db.exec(
    "UPDATE messages SET purchase_embedding=embedding, purchase_index_pending=false",
  );
  assert.deepEqual(await job(), []);
  await applyEmbeddedMigration(db, "011-purchase-items.sql");
  assert.deepEqual(await job(), [{ attempts: 0, lease_id: null, revision: 2 }]);
  await db.exec(
    "UPDATE messages SET purchase_item_embeddings=ARRAY[embedding], purchase_index_pending=false",
  );
  assert.deepEqual(await job(), []);
  // A previous local build may have queued a purchase-only second indexing pass.
  await db.exec("UPDATE messages SET purchase_index_pending=true");
  await applyEmbeddedMigration(db, "012-remove-purchase-search.sql");
  assert.deepEqual(
    (
      await db.query(
        "SELECT count(*)::int AS count FROM information_schema.columns WHERE table_schema='public' AND table_name='messages' AND column_name IN ('purchase_embedding','purchase_item_embeddings','purchase_index_pending')",
      )
    ).rows,
    [{ count: 0 }],
  );
  assert.deepEqual(
    (
      await db.query(
        "SELECT model,vector_dims(embedding) AS dims FROM messages",
      )
    ).rows,
    [{ model: "legacy", dims: 384 }],
  );
  assert.deepEqual(await job(), []);
  await applyEmbeddedMigration(db, "013-message-listing.sql");
  const listing = await db.query(
    "SELECT is_read,projection_redacted,projection_revision,model,vector_dims(embedding) AS dims FROM messages",
  );
  assert.deepEqual(listing.rows, [
    {
      is_read: null,
      projection_redacted: null,
      projection_revision: null,
      model: "legacy",
      dims: 384,
    },
  ]);
  assert.deepEqual(await job(), []);
  await db.exec("UPDATE messages SET embedding=NULL, model=NULL");
  assert.deepEqual(await job(), [{ attempts: 0, lease_id: null, revision: 2 }]);
});

test("the privacy upgrade retires unproven derivatives and requeues authenticated legacy redacted mail", async (t) => {
  const db = await PGlite.create({ extensions: { vector } });
  const key = randomBytes(32);
  const runtime = ManagedRuntime.make(Layer.merge(
    PgliteClient.layer({ liveClient: db }),
    Layer.succeed(Content, { key, model: "fixture", dimensions: 2, embed: () => Effect.succeed("[1,0]") }),
  ));
  t.after(async () => {
    await runtime.dispose();
    await db.close();
  });
  for (const migration of ["001-foundation", "002-embedding-jobs", "003-message-read", "008-classification", "009-embedding-dimensions", "013-message-listing"]) {
    await applyEmbeddedMigration(db, migration + ".sql");
  }
  const tenant = randomUUID(), account = randomUUID();
  await db.query("INSERT INTO accounts VALUES ($1,$2,'synthetic',now())", [tenant, account]);
  const verified = randomUUID(), raw = randomUUID(), legacy = randomUUID(), leased = randomUUID();
  const boxes = new Map<string, string>();
  for (const [id, proof, index, source] of [
    [verified, true, "[1,0]", "llm"],
    [raw, false, "[1,0]", "llm"],
    [legacy, null, "[1,0]", "llm"],
    [leased, false, null, "owner"],
  ] as const) {
    const box = encrypt(key, [tenant, account, id, 1].join("/"), {
      subject: "Release fixture", body: "Keyword canary", redacted: proof !== false,
    });
    boxes.set(id, box);
    await db.query(`INSERT INTO messages (tenant_id,account_id,id,thread_id,received_at,revision,
      payload,terms,embedding,model,category_labels,category_source,projection_redacted,projection_revision)
      VALUES ($1,$2,$3,$3,now(),1,$4,'canary'::tsvector,$5::vector,
        CASE WHEN $5::text IS NOT NULL THEN 'fixture' END,ARRAY['payment'],$6,$7::boolean,
        CASE WHEN $7::boolean IS NOT NULL THEN 1 END)`, [tenant, account, id, box, index, source, proof]);
  }
  await db.query("UPDATE embedding_jobs SET lease_id=$1,lease_until=now()+interval '5 minutes'", [randomUUID()]);
  await applyEmbeddedMigration(db, "030-redacted-document-inference.sql");
  const { rows } = await db.query<{
    id: string; payload: string; terms: string; vector: string | null; category_labels: string[] | null;
  }>("SELECT id,payload,terms::text AS terms,embedding::text AS vector,category_labels FROM messages");
  for (const row of rows) {
    assert.equal(row.payload, boxes.get(row.id));
    assert.equal(row.terms, "'canary'");
    assert.equal(row.vector, row.id === verified ? "[1,0]" : null);
    assert.deepEqual(row.category_labels, row.id === verified || row.id === leased ? ["payment"] : null);
  }
  assert.deepEqual((await db.query("SELECT message_id FROM embedding_jobs")).rows, []);
  assert.equal(await runtime.runPromise(backfillListingProjections), 1);
  assert.deepEqual((await db.query("SELECT message_id,attempts FROM embedding_jobs")).rows, [{ message_id: legacy, attempts: 0 }]);
});

test("upgrading global roles retains only the first owner and preserves disabled status", async (t) => {
  const db = await PGlite.create({ extensions: { vector } });
  t.after(() => db.close());
  const files = await readdir(new URL("../migrations/", import.meta.url));
  for (const file of files.filter((file) => file.endsWith(".sql") && file < "034").sort())
    await applyEmbeddedMigration(db, file);
  await db.exec(`INSERT INTO user_accounts (id,username,password_hash,global_role,disabled_at,created_at)
    VALUES (gen_random_uuid(),'owner','fixture','instance_admin',NULL,'2026-01-01'),
           (gen_random_uuid(),'retired','fixture','instance_admin',now(),'2026-01-02'),
           (gen_random_uuid(),'member','fixture','user',NULL,'2026-01-03'),
           (gen_random_uuid(),'promoted','fixture','instance_admin',NULL,'2026-01-04')`);
  await applyEmbeddedMigration(db, "034-system-rbac.sql");
  await applyEmbeddedMigration(db, "035-owner-and-account-admin.sql");
  assert.deepEqual((await db.query(`SELECT username,global_role,disabled_at IS NOT NULL AS disabled
    FROM user_accounts ORDER BY username`)).rows, [
    { username: "member", global_role: "admin", disabled: false },
    { username: "owner", global_role: "superadmin", disabled: false },
    { username: "promoted", global_role: "admin", disabled: false },
    { username: "retired", global_role: "admin", disabled: true },
  ]);
});
