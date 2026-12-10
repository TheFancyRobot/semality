import { readdir, readFile } from "node:fs/promises";
import { PGlite } from "@electric-sql/pglite";
import { vector } from "@electric-sql/pglite-pgvector";
import { PgliteClient } from "@effect/sql-pglite";
import { Effect, Layer } from "effect";
import { inferenceProfileLayer } from "../src/inference/profiles.ts";
import { Content } from "../src/services.ts";

import { SummarySelector } from "../src/tasks/summarize.ts";
import { Attention } from "../src/attention.ts";
import { assess, modelReviewVersion } from "../src/review/triage.js";

const dir = new URL("../migrations/", import.meta.url);

export async function applyEmbeddedMigration(db: PGlite, name: string) {
  const migration = await readFile(new URL(name, dir), "utf8");
  // Only the networked deployment needs psql environment bindings.
  await db.exec(
    migration
      .replace(/^\\.*$/gm, "")
      .replace(/:'(?:api|writer)_password'/g, "'embedded-only'"),
  );
}

// Disposable, single-process PostgreSQL for the synthetic demo and integration tests.
export async function openEmbeddedDemo(options: { fixtureAttention?: boolean } = {}) {
  const db = await PGlite.create({ extensions: { vector } });
  try {
    const files = (await readdir(dir))
      .filter((name) => name.endsWith(".sql"))
      .sort();
    for (const name of files) await applyEmbeddedMigration(db, name);
    return {
      db,
      services: Layer.mergeAll(
        options.fixtureAttention ? Layer.succeed(Attention, source =>
          Effect.succeed({ ...assess(source), version: modelReviewVersion })) : Layer.empty,
        options.fixtureAttention ? Layer.succeed(SummarySelector, (_kind, passages) =>
          Effect.succeed(passages.slice(0,2).map((_,passage) => ({role:"update" as const, passage})))) : Layer.empty,
        Content.layer.pipe(
          Layer.provideMerge(inferenceProfileLayer),
          Layer.provideMerge(PgliteClient.layer({ liveClient: db })),
        ),
      ),
    };
  } catch (error) {
    await db.close();
    throw error;
  }
}
