import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test } from "node:test";
import { Effect, Layer, ManagedRuntime } from "effect";
import { openEmbeddedDemo } from "../scripts/embedded-db.ts";
import { Content } from "../src/services.ts";
import { fixture, seed, seedSyntheticMailbox } from "../src/demo.ts";
import { processIndexedAttention } from "../src/attention-worker.ts";
import { Classifier } from "../src/classifier.ts";
import { processClassification } from "../src/classification-worker.ts";
import { queueClassification } from "../scripts/classify.ts";
import {
  embeddingStatus,
  processEmbedding,
  retryEmbedding,
} from "../src/embedding-worker.ts";

test(
  "embedding jobs recover from an outage and fence expired workers",
  { timeout: 15_000 },
  async (t) => {
    process.env.CONTENT_KEY = randomBytes(32).toString("hex");
    process.env.DEMO_TOKEN = randomBytes(32).toString("hex");
    const { db, services } = await openEmbeddedDemo();
    const runtime = ManagedRuntime.make(services);
    const fetch = globalThis.fetch;
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let offline = true;
    let pause = false;
    let requests = 0;
    globalThis.fetch = async (input, init) => {
      assert.equal(new URL(String(input)).hostname, "127.0.0.1");
      const clean = JSON.parse(String(init?.body)).input;
      assert.doesNotMatch(
        clean,
        /Dana Example|dana@example|123456|Private medical reply/i,
      );
      requests++;
      if (offline) return new Response(null, { status: 503 });
      const vector = Array<number>(384).fill(0);
      if (pause) {
        pause = false;
        started.resolve();
        await release.promise;
        vector[1] = 1;
      } else {
        vector[0] = 1;
      }
      return Response.json({ data: [{ embedding: vector }] });
    };
    t.after(async () => {
      release.resolve();
      globalThis.fetch = fetch;
      await runtime.dispose();
      await db.close();
    });
    await db.exec("SET ROLE gateway_writer");
    assert.deepEqual(await runtime.runPromise(seed), {
      imported: 3,
      embedded: 0,
    });
    const status = () => runtime.runPromise(embeddingStatus);
    const jobs = await status();
    assert.equal(jobs.length, 3);
    assert.ok(
      jobs.every(
        (j) =>
          j.status === "delayed" &&
          j.attempts === 1 &&
          j.last_error === "inference_unavailable",
      ),
    );
    const target = (message: string) =>
      processEmbedding({
        tenant: fixture.tenant,
        account: fixture.account,
        message,
      });
    const run = (message: string) => runtime.runPromise(target(message));
    const due = (message: string) =>
      db.query(
        "UPDATE embedding_jobs SET available_at=now() WHERE message_id=$1",
        [message],
      );
    const jobId = async (message: string) =>
      (
        await db.query<{ id: string }>(
          "SELECT id FROM embedding_jobs WHERE message_id=$1",
          [message],
        )
      ).rows[0].id;
    assert.equal(await runtime.runPromise(retryEmbedding(jobs[0].id)), false);
    await db.exec("RESET ROLE; SET ROLE gateway_api");
    await assert.rejects(
      db.query("SELECT id FROM embedding_jobs"),
      /permission denied/,
    );
    await db.exec("RESET ROLE; SET ROLE gateway_writer");

    await due(fixture.receipt);
    offline = false;
    pause = true;
    const slow = run(fixture.receipt);
    await started.promise;
    assert.equal(await run(fixture.receipt), "idle");
    await db.query(
      "UPDATE embedding_jobs SET lease_until=now()-interval '1 second' WHERE message_id=$1",
      [fixture.receipt],
    );
    assert.equal(await run(fixture.receipt), "indexed");
    release.resolve();
    assert.equal(await slow, "superseded");
    const stored = await db.query<{ vector: string }>(
      "SELECT embedding::text AS vector FROM messages WHERE id=$1",
      [fixture.receipt],
    );
    assert.deepEqual(JSON.parse(stored.rows[0].vector).slice(0, 2), [1, 0]);

    offline = true;
    const id = await jobId(fixture.other);
    for (let attempt = 2; attempt <= 5; attempt++) {
      await due(fixture.other);
      assert.equal(
        await run(fixture.other),
        attempt === 5 ? "failed" : "deferred",
      );
    }
    assert.equal(await run(fixture.other), "idle");
    assert.equal(await runtime.runPromise(retryEmbedding(id)), true);
    offline = false;
    assert.equal(await run(fixture.other), "indexed");

    await due(fixture.privateReply);
    await db.query("UPDATE messages SET payload='damaged',revision=revision+1,projection_revision=revision+1 WHERE id=$1", [
      fixture.privateReply,
    ]);
    const before = requests;
    assert.equal(await run(fixture.privateReply), "failed");
    assert.equal(requests, before);
    const [damaged] = await status();
    assert.equal(damaged.status, "failed");
    assert.equal(damaged.last_error, "invalid_payload");
    await db.query("DELETE FROM messages WHERE id=$1", [fixture.privateReply]);
    assert.deepEqual(await status(), []);
  },
);

test("disabled workspaces pause indexing and a lost lease stops further embedding chunks", async t => {
  process.env.CONTENT_KEY = randomBytes(32).toString("hex");
  process.env.DEMO_TOKEN = randomBytes(32).toString("hex");
  const { db, services } = await openEmbeddedDemo();
  const runtime = ManagedRuntime.make(Classifier.layer.pipe(Layer.provideMerge(services)));
  t.after(async () => { await runtime.dispose(); await db.close(); });
  const fetch = t.mock.method(globalThis, "fetch", async () => {
    await db.exec("UPDATE embedding_jobs SET lease_until=now()-interval '1 second'");
    return new Response(null, { status: 413 });
  });
  await runtime.runPromise(seedSyntheticMailbox([{
    id: fixture.receipt, thread: fixture.thread, subject: "Notice", body: "A synthetic document.", approved: true,
  }], {embed: false}));
  await db.query("INSERT INTO workspaces(tenant_id,owner_id) VALUES ($1,$2)", [fixture.tenant, fixture.principal]);
  await db.exec(`INSERT INTO user_accounts(id,username,password_hash,global_role,disabled_at)
    VALUES (gen_random_uuid(),'inactive.user','test','user',now())`);
  await db.query("INSERT INTO user_workspaces SELECT id,$1,gen_random_uuid() FROM user_accounts", [fixture.tenant]);
  await db.exec("SET ROLE gateway_writer");
  assert.equal(await runtime.runPromise(processEmbedding()), "idle");
  assert.equal(await runtime.runPromise(processIndexedAttention), "idle");
  assert.equal(await runtime.runPromise(processClassification()), "idle");
  assert.equal(fetch.mock.callCount(), 0);
  const disable = () => db.exec("SET ROLE gateway_dashboard; UPDATE user_accounts SET disabled_at=now(); SET ROLE gateway_writer");
  const content = await runtime.runPromise(Content);
  const pauseEmbedding = (pause: () => Promise<unknown>) => runtime.runPromise(processEmbedding().pipe(
    Effect.provideService(Content, {
      ...content, current: undefined,
      embed: (...args) => Effect.andThen(Effect.promise(pause), content.embed(...args)),
    }),
  ));
  await db.exec("RESET ROLE; UPDATE user_accounts SET disabled_at=NULL; SET ROLE gateway_writer");
  assert.equal(await pauseEmbedding(disable), "superseded");
  assert.equal(fetch.mock.callCount(), 0, "owner disabled after claim and before initial embedding");
  await db.exec("RESET ROLE; UPDATE user_accounts SET disabled_at=NULL; SET ROLE gateway_writer");
  assert.equal(await pauseEmbedding(() => db.exec("UPDATE embedding_jobs SET lease_until=now()-interval '1 second'")), "superseded");
  assert.equal(fetch.mock.callCount(), 0, "expired document lease before initial embedding");
  await db.exec("UPDATE embedding_jobs SET attempts=4,lease_id=NULL,lease_until=NULL");
  let destinations = 0;
  assert.equal(await runtime.runPromise(processEmbedding().pipe(Effect.provideService(Content, {
    ...content,
    current: Effect.sync(() => ++destinations === 1 ? content : { ...content, model: "replacement" }),
  }))), "deferred");
  assert.equal(fetch.mock.callCount(), 0, "destination changed before embedding");
  assert.equal((await runtime.runPromise(embeddingStatus))[0].attempts, 4);
  await db.exec("UPDATE embedding_jobs SET available_at=now()");
  const breakCheck = () => db.exec(
    "RESET ROLE; REVOKE EXECUTE ON FUNCTION public.lock_index_owner(uuid) FROM gateway_writer; SET ROLE gateway_writer",
  );
  const restoreCheck = () => db.exec(
    "RESET ROLE; GRANT EXECUTE ON FUNCTION public.lock_index_owner(uuid) TO gateway_writer; SET ROLE gateway_writer",
  );
  assert.equal(await pauseEmbedding(breakCheck), "failed");
  assert.equal(fetch.mock.callCount(), 0);
  const [blocked] = await runtime.runPromise(embeddingStatus);
  assert.equal(blocked.attempts, 5);
  assert.equal(blocked.last_error, "embedding_check_unavailable");
  await restoreCheck();
  await db.exec("UPDATE embedding_jobs SET available_at=now()");
  assert.equal(await runtime.runPromise(processEmbedding()), "idle");
  assert.equal(await runtime.runPromise(retryEmbedding(blocked.id)), true);
  assert.equal(await runtime.runPromise(processEmbedding()), "superseded");
  assert.equal(fetch.mock.callCount(), 1);
  await db.exec("UPDATE embedding_jobs SET attempts=4");
  fetch.mock.mockImplementation(async () => {
    await disable();
    return new Response(null, { status: 413 });
  });
  assert.equal(await runtime.runPromise(processEmbedding()), "superseded");
  assert.equal(fetch.mock.callCount(), 2);
  const [paused] = await runtime.runPromise(embeddingStatus);
  assert.equal(paused.last_error, "embedding_source_changed");
  assert.equal(paused.attempts, 4);
  assert.equal(await runtime.runPromise(processEmbedding()), "idle");

  await db.exec("RESET ROLE; UPDATE user_accounts SET disabled_at=NULL; SET ROLE gateway_writer; UPDATE messages SET category_attempts=4");
  fetch.mock.mockImplementation(async () => Response.json({ data: [{ embedding: Array(384).fill(1) }] }));
  assert.equal(await runtime.runPromise(processEmbedding()), "indexed");
  assert.equal(fetch.mock.callCount(), 3);
  const classify = processClassification({ tenant: fixture.tenant, method: "regex" });
  const service = await runtime.runPromise(Classifier);
  destinations = 0;
  assert.equal(await runtime.runPromise(processClassification({ tenant: fixture.tenant, method: "auto" }).pipe(
    Effect.provideService(Classifier, {
      ...service,
      current: Effect.sync(() => ++destinations === 1 ? service : { ...service, version: "replacement" }),
    }),
  )), "deferred");
  assert.equal(fetch.mock.callCount(), 3, "destination changed before classification");
  assert.deepEqual((await db.query("SELECT category_attempts,category_labels FROM messages")).rows,
    [{ category_attempts: 4, category_labels: null }]);
  await db.exec("UPDATE messages SET category_due=now()");
  // An owner can withdraw access or a lease can expire after the claim, before dispatch.
  const attempt = (method: "auto" | "llm", pause: () => Promise<unknown>) =>
    runtime.runPromise(processClassification({ tenant: fixture.tenant, method }).pipe(
      Effect.provideService(Classifier, {
        ...service, current: undefined,
        classify: (...args) => Effect.andThen(Effect.promise(pause), service.classify(...args)),
      }),
    ));
  for (const method of ["auto", "llm"] as const) {
    assert.equal(await attempt(method, disable), "superseded");
    assert.equal(fetch.mock.callCount(), 3);
    await db.exec("RESET ROLE; UPDATE user_accounts SET disabled_at=NULL; SET ROLE gateway_writer; UPDATE messages SET category_due=now()");
    assert.equal(await attempt(method, () => db.exec("UPDATE messages SET category_due=now()-interval '1 second'")), "superseded");
    assert.equal(fetch.mock.callCount(), 3);
    await db.exec("UPDATE messages SET category_attempts=4, category_lease=NULL");
  }
  for (const change of ["projection_redacted=false", "category_labels=ARRAY['order'],category_source='owner'"]) {
    assert.equal(await attempt("auto", () => db.exec("UPDATE messages SET " + change)), "superseded");
    assert.equal(fetch.mock.callCount(), 3);
    await db.exec(`UPDATE messages SET projection_redacted=true,category_labels=NULL,category_source=NULL,
      category_attempts=4,category_lease=NULL,category_due=now()`);
  }
  assert.equal(await attempt("auto", breakCheck), "deferred");
  assert.equal(fetch.mock.callCount(), 3);
  assert.deepEqual((await db.query("SELECT category_attempts,category_labels,category_lease FROM messages")).rows,
    [{ category_attempts: 5, category_labels: null, category_lease: null }]);
  await restoreCheck();
  await db.exec("UPDATE messages SET category_due=now()");
  assert.equal(await runtime.runPromise(classify), "idle");
  const retry = queueClassification("retry", fixture.tenant, service.version, undefined);
  assert.equal((await runtime.runPromise(retry)).queued, 1);
  await db.exec("UPDATE messages SET category_attempts=4");
  fetch.mock.mockImplementation(async () => {
    await disable();
    return Response.json({ choices: [{ message: { content: JSON.stringify({ findings: [] }) } }] });
  });
  assert.equal(await runtime.runPromise(processClassification({ tenant: fixture.tenant, method: "llm" })), "superseded");
  assert.equal(fetch.mock.callCount(), 4);
  await db.exec("RESET ROLE; UPDATE user_accounts SET disabled_at=NULL; SET ROLE gateway_writer; UPDATE messages SET category_due=now()");
  const interrupted = classify.pipe(Effect.provideService(Classifier, {
    ...service, current: undefined,
    classify: (...args) => Effect.andThen(Effect.promise(disable), service.classify(...args)),
  }));
  assert.equal(await runtime.runPromise(interrupted), "superseded");
  assert.deepEqual((await db.query("SELECT category_attempts,category_lease FROM messages")).rows,
    [{ category_attempts: 4, category_lease: null }]);
  await db.exec("RESET ROLE; UPDATE user_accounts SET disabled_at=NULL; SET ROLE gateway_writer");
  assert.equal(await runtime.runPromise(classify), "idle");
  await db.exec("UPDATE messages SET category_due=now()-interval '1 second'");
  assert.equal(await runtime.runPromise(classify), "classified");
  await db.exec("UPDATE messages SET category_labels=NULL,category_due=now()-interval '1 second'");
  assert.equal(await runtime.runPromise(classify), "idle");

  await db.exec("UPDATE messages SET category_attempts=4");
  const expired = classify.pipe(Effect.provideService(Classifier, {
    ...service, current: undefined,
    classify: (...args) => Effect.gen(function* () {
      assert.equal((yield* Effect.promise(() => runtime.runPromise(retry))).queued, 0);
      yield* Effect.promise(() => db.exec("UPDATE messages SET category_due=now()-interval '1 second'"));
      return yield* service.classify(...args);
    }),
  }));
  assert.equal(await runtime.runPromise(expired), "superseded");
  assert.equal(await runtime.runPromise(classify), "idle");
  await disable();
  await db.exec("RESET ROLE; UPDATE user_accounts SET disabled_at=NULL; SET ROLE gateway_writer");
  assert.equal(await runtime.runPromise(classify), "idle");
  assert.equal((await runtime.runPromise(retry)).queued, 1);
  assert.equal(await runtime.runPromise(classify), "classified");
});

test("an interrupted final attempt can be retried after its lease expires", async (t) => {
  process.env.CONTENT_KEY = randomBytes(32).toString("hex");
  process.env.DEMO_TOKEN = randomBytes(32).toString("hex");
  const { db, services } = await openEmbeddedDemo();
  const runtime = ManagedRuntime.make(services);
  const fetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(null, { status: 503 });
  t.after(async () => {
    globalThis.fetch = fetch;
    await runtime.dispose();
    await db.close();
  });
  await db.exec("SET ROLE gateway_writer");
  await runtime.runPromise(seed);
  const {
    rows: [job],
  } = await db.query<{ id: string }>(
    "UPDATE embedding_jobs SET attempts=5, lease_id=gen_random_uuid(), lease_until=now()+interval '1 minute' WHERE message_id=$1 RETURNING id",
    [fixture.receipt],
  );
  assert.equal(await runtime.runPromise(retryEmbedding(job.id)), false);
  await db.query(
    "UPDATE embedding_jobs SET lease_until=now()-interval '1 second' WHERE id=$1",
    [job.id],
  );
  assert.equal(
    (await runtime.runPromise(embeddingStatus)).find((j) => j.id === job.id)
      ?.status,
    "failed",
  );
  assert.equal(await runtime.runPromise(retryEmbedding(job.id)), true);
  const [fresh] = (await runtime.runPromise(embeddingStatus)).filter(
    (j) => j.id === job.id,
  );
  assert.equal(fresh.attempts, 0);
  assert.equal(fresh.status, "ready");
});

test("overlength inputs cover every code point and combine chunk vectors, while ordinary outages fail once", async (t) => {
  process.env.CONTENT_KEY = randomBytes(32).toString("hex");
  const runtime = ManagedRuntime.make(Content.layer);
  const original = globalThis.fetch;
  t.after(async () => {
    globalThis.fetch = original;
    await runtime.dispose();
  });
  const content = await runtime.runPromise(Content);
  const text = "🙂A🙂B🙂C🙂D";
  const parts: string[] = [];
  globalThis.fetch = async (_url, init) => {
    const part: string = JSON.parse(String(init?.body)).input;
    if (Array.from(part).length > 2)
      return Response.json(
        { error: { message: "input length exceeds the context length" } },
        { status: 400 },
      );
    parts.push(part);
    const vector = new Array(384).fill(0);
    vector[part === "🙂D" ? 1 : 0] = 1;
    return Response.json({ data: [{ embedding: vector }] });
  };
  const combined = JSON.parse(await runtime.runPromise(content.embed(text)));
  assert.equal(parts.join(""), text);
  assert.ok(parts.every((part) => Array.from(part).length === 2));
  assert.ok(Math.abs(combined[0] - 3 / Math.sqrt(10)) < 1e-9);
  assert.ok(Math.abs(combined[1] - 1 / Math.sqrt(10)) < 1e-9);
  let calls = 0;
  globalThis.fetch = async () => {
    calls++;
    return new Response(null, { status: 503 });
  };
  await assert.rejects(runtime.runPromise(content.embed(text)), {
    code: "semantic_index_unavailable",
  });
  assert.equal(calls, 1);
});
