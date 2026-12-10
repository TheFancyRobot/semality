import { randomBytes, randomUUID } from "node:crypto";
import { Effect, ManagedRuntime } from "effect";
import { SqlClient } from "effect/sql";
import {
  fixture,
  seedSyntheticMailbox,
  type SyntheticMessage,
} from "../src/demo.ts";
import { importRecipient, storePrivateReview } from "../src/private-review.ts";
import type { ReviewPublicKey } from "../src/review-keys.ts";
import { gateway } from "../src/http.ts";
import { openEmbeddedDemo } from "./embedded-db.ts";
import { reviewSamples } from "./review-samples.ts";

const records: SyntheticMessage[] = reviewSamples.map(
  ([subject, body, hours, isRead, thread]) => ({
    id: randomUUID(),
    thread: thread ?? randomUUID(),
    approved: true,
    subject,
    body,
    isRead,
    receivedAt: new Date(Date.now() - hours * 3600_000).toISOString(),
  }),
);
const token = "review_" + randomBytes(32).toString("hex");
process.env.DEMO_TOKEN = token;
process.env.CONTENT_KEY = randomBytes(32).toString("hex");
const { db, services } = await openEmbeddedDemo({ fixtureAttention: process.argv.includes("--fixture-attention") });
const runtime = ManagedRuntime.make(services);
const app = gateway(runtime, {
  sampleReview: {
    credential: token,
    asOf: new Date().toISOString(),
    originals: new Map(records.map((message) => [message.id, message])),
  },
});
try {
  await db.exec("SET ROLE gateway_writer");
  await runtime.runPromise(seedSyntheticMailbox([], { embed: false }));
  await db.query(
    "UPDATE accounts SET review_principal=$1,synced_at=NULL WHERE tenant_id=$2 AND id=$3",
    [fixture.principal, fixture.tenant, fixture.account],
  );
  await db.exec("RESET ROLE; SET ROLE gateway_api");
  const port = Number(process.env.PORT ?? 3483);
  await new Promise<void>((resolve, reject) => {
    app.server.once("error", reject);
    app.server.listen(port, "127.0.0.1", resolve);
  });
  const address = app.server.address();
  if (address && typeof address !== "string")
    console.log(
      "Open the sample review at http://127.0.0.1:" + address.port + "/review/",
    );
  // The fixture worker has only the browser's public key. Each role switch
  // is transaction-local on the disposable, single-session demo database.
  const importSample = Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    return yield* sql.withTransaction(
      Effect.gen(function* () {
        yield* sql.unsafe("SET LOCAL ROLE gateway_writer");
        const [profile] = yield* sql<{
          key_id: string;
          public_key: ReviewPublicKey;
        }>`SELECT key_id,public_key FROM review_keys
        WHERE tenant_id=${fixture.tenant} AND principal_id=${fixture.principal}`;
        if (!profile) return false;
        const key = yield* importRecipient(
          fixture.principal,
          profile.key_id,
          profile.public_key,
        );
        for (const message of records) {
          yield* storePrivateReview(
            fixture.tenant,
            fixture.account,
            fixture.collection,
            "synthetic",
            key,
            {
              kind: "upsert",
              id: message.id,
              thread: message.thread,
              providerMessage: message.id,
              webLink: undefined,
              received: message.receivedAt!,
              isRead: message.isRead ?? null,
              folders: [],
              clean: {
                subject: message.subject,
                body: message.body,
                redacted: true,
              },
            },
            "0",
          );
        }
        yield* sql`UPDATE accounts SET synced_at=now() WHERE tenant_id=${fixture.tenant} AND id=${fixture.account}`;
        return true;
      }),
    );
  });
  let importing = false;
  const timer = setInterval(async () => {
    if (importing) return;
    importing = true;
    try {
      if (await runtime.runPromise(importSample)) clearInterval(timer);
    } catch {
      console.error("Could not prepare the encrypted sample review.");
    } finally {
      importing = false;
    }
  }, 500);
  let stopping = false;
  const stop = async () => {
    if (stopping) return;
    stopping = true;
    clearInterval(timer);
    await app.close();
    await db.close();
  };
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
} catch {
  await runtime.dispose();
  await db.close();
  console.error("Could not start the sample review. Check the local port.");
  process.exitCode = 1;
}
