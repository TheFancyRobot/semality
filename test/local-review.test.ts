import {
  attentionIdentity,
  previousIndexedAttentionPolicy,
  processIndexedAttention,
  processIndexedAttentionBatch,
} from "../src/attention-worker.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import { Effect, ManagedRuntime } from "effect";
import { Attention, deferredReview } from "../src/attention.ts";
import {
  Client,
  StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import { openEmbeddedDemo } from "../scripts/embedded-db.ts";
import { fixture, seedSyntheticMailbox } from "../src/demo.ts";
import { configureReviewGrant } from "../src/review-grant.ts";
import { encrypt, seal } from "../src/privacy.ts";
import { failure } from "../src/errors.ts";
import { gateway } from "../src/http.ts";

test("local review credentials rotate, revoke and disclose only explicitly redacted readable sources", async (t) => {
  const { db, services } = await openEmbeddedDemo({ fixtureAttention: true });
  const owner = randomBytes(32).toString("hex"),
    key = randomBytes(32);
  process.env.DEMO_TOKEN = process.env.OWNER_TOKEN = owner;
  process.env.OWNER_TENANT_ID = fixture.tenant;
  process.env.CONTENT_KEY = key.toString("hex");
  const runtime = ManagedRuntime.make(services),
    app = gateway(runtime);
  const client = new Client({ name: "review-fixture", version: "1" });
  t.after(async () => {
    await client.close();
    await app.close();
    await db.close();
  });
  await db.exec("SET ROLE gateway_writer");
  await runtime.runPromise(
    seedSyntheticMailbox(
      [
        {
          id: fixture.receipt,
          thread: fixture.thread,
          approved: true,
          subject: "Cover proof",
          body: "Could you approve the proof by Friday?",
        },
      ],
      { embed: false },
    ),
  );
  await db.query(
    "INSERT INTO mailbox_connections (tenant_id,account_id,collection_id,provider,refresh_box) VALUES ($1,$2,$3,'gmail','unused')",
    [fixture.tenant, fixture.account, fixture.collection],
  );
  const issue = () =>
    runtime.runPromise(configureReviewGrant("issue", ["gmail"]));
  const previous = (await issue())!,
    current = (await issue())!;
  await assert.rejects(
    runtime.runPromise(configureReviewGrant("issue", ["hotmail"])),
  );
  await db.exec("RESET ROLE; SET ROLE gateway_api");
  await new Promise<void>((resolve) =>
    app.server.listen(0, "127.0.0.1", resolve),
  );
  const base = "http://127.0.0.1:" + (app.server.address() as AddressInfo).port;
  const headers = (token: string) => ({
    authorization: "Bearer " + token,
    "content-type": "application/json",
  });
  const read =
    "/v1/accounts/" + fixture.account + "/messages/" + fixture.receipt;
  const grant = (token: string, strict = true) =>
    fetch(base + read + (strict ? "?projection=redacted" : ""), {
      headers: headers(token),
    });
  const list = (token: string) =>
    fetch(base + "/v1/messages/list", {
      method: "POST",
      headers: headers(token),
      body: JSON.stringify({
        thread: { accountId: fixture.account, threadId: fixture.thread },
      }),
    });
  const [session, html] = await Promise.all([
    fetch(base + "/review/session"),
    fetch(base + "/review/"),
  ]);
  assert.deepEqual(await session.json(), { sample: false });
  assert.equal(
    (await fetch(base + "/review/sample-original/" + fixture.receipt)).status,
    404,
  );
  assert.match(
    html.headers.get("content-security-policy") ?? "",
    /connect-src 'self'/,
  );
  assert.match(await html.text(), /<h1>Action Items<\/h1>/);
  const result = await (await list(current)).json();
  assert.equal(result.messages.length, 1);
  const first = await (await grant(current)).json();
  assert.equal(first.provenance.projection, "redacted");
  assert.ok(first.sourceVersion);
  assert.equal(first.review.assessmentPending,true);
  await db.exec("RESET ROLE; SET ROLE gateway_writer");
  assert.equal(await runtime.runPromise(processIndexedAttention),"classified");
  assert.equal(await runtime.runPromise(processIndexedAttention),"idle");
  await db.exec("RESET ROLE; SET ROLE gateway_api");
  const cards = (token: string) => fetch(base + "/v1/review/cards", {
    method:"POST",headers:headers(token),body:JSON.stringify([{accountId:fixture.account,messageId:fixture.receipt}]),
  });
  const [card] = await (await cards(current)).json();
  const ref = { accountId: fixture.account, messageId: fixture.receipt };
  const duplicate = await fetch(base + "/v1/review/cards", {
    method: "POST", headers: headers(current),
    body: JSON.stringify([ref, ref, { ...ref, accountId: randomUUID() }]),
  });
  assert.deepEqual(await duplicate.json(), [card]);
  assert.equal(card.review.kind,"decision");
  assert.equal(card.sourceVersion,first.sourceVersion);
  assert.equal(card.body,undefined);
  assert.equal((await cards(previous)).status,401);
  assert.deepEqual((await (await grant(current)).json()).review,card.review);
  const identity = [fixture.tenant, fixture.account, fixture.receipt, 1].join("/");
  await db.exec("RESET ROLE; SET ROLE gateway_writer");
  await db.query("UPDATE messages SET attention_policy=$1, attention_box=$2 WHERE id=$3", [
    previousIndexedAttentionPolicy,
    seal(key, attentionIdentity(identity, previousIndexedAttentionPolicy), Buffer.from(JSON.stringify(card.review))),
    fixture.receipt,
  ]);
  await db.exec("RESET ROLE; SET ROLE gateway_api");
  assert.deepEqual((await (await grant(current)).json()).review, card.review);
  await db.exec("RESET ROLE; SET ROLE gateway_writer");
  assert.equal(await runtime.runPromise(processIndexedAttention.pipe(
    Effect.provideService(Attention, () => Effect.fail(failure(503, "unexpected_inference"))),
  )), "classified");
  await db.exec("RESET ROLE; SET ROLE gateway_api");
  assert.deepEqual((await (await grant(current)).json()).review, card.review);
  assert.equal(first.retentionDeadline, null);
  assert.equal((await list(previous)).status, 401);
  assert.equal((await list(current.slice(7))).status, 401);
  assert.equal((await grant(current, false)).status, 401);
  assert.equal((await grant(owner, false)).status, 200);
  await client.connect(
    new StreamableHTTPClientTransport(new URL("/mcp", base), {
      requestInit: { headers: headers(current) },
    }),
  );
  assert.deepEqual((await client.listTools()).tools.map((t) => t.name).sort(), [
    "get_email",
    "list_emails",
  ]);
  const tool = await client.callTool({
    name: "get_email",
    arguments: { accountId: fixture.account, messageId: fixture.receipt },
  });
  assert.deepEqual(tool.structuredContent, {...first,review:card.review});
  const rewrite = async (redacted: boolean | undefined, body: string, providerPromotion?: true) => {
    const payload = encrypt(
      key,
      [fixture.tenant, fixture.account, fixture.receipt, 1].join("/"),
      {
        subject: "Cover proof",
        body,
        ...(redacted === undefined ? {} : { redacted }),
        ...(providerPromotion && { providerPromotion }),
      },
    );
    await db.transaction(async (tx) => {
      await tx.exec("SET LOCAL ROLE gateway_writer");
      await tx.query("UPDATE messages SET payload=$1 WHERE id=$2", [
        payload,
        fixture.receipt,
      ]);
    });
  };
  for (const body of ["> Already handled.\nPlease review the replacement.", "One of you must approve it before release.",
    "One of you must approve it by Friday. Please confirm receipt."]) {
    await rewrite(true, body);
    await db.exec("RESET ROLE; SET ROLE gateway_writer");
    await db.query("UPDATE messages SET attention_policy=$1, attention_box=$2 WHERE id=$3", [
      previousIndexedAttentionPolicy,
      seal(key, attentionIdentity(identity, previousIndexedAttentionPolicy), Buffer.from(JSON.stringify(card.review))),
      fixture.receipt,
    ]);
    let reread = false;
    assert.equal(await runtime.runPromise(processIndexedAttention.pipe(
      Effect.provideService(Attention, mail => {
        reread = mail.body === body;
        return Effect.succeed({ ...deferredReview("The second reader did not return a verdict."), missingVerdict: true as const });
      }),
    )), "classified");
    assert.ok(reread);
  }
  await db.exec("RESET ROLE; SET ROLE gateway_api");
  const [incomplete] = await (await cards(current)).json();
  assert.equal(incomplete.review.kind, "uncertain");
  assert.equal(incomplete.review.missingVerdict, true);
  await rewrite(true, first.body, true);
  const inPromotions = await (await grant(current)).json();
  assert.equal(inPromotions.providerPromotion, true);
  assert.equal(inPromotions.review.assessmentPending,true);
  assert.notEqual(inPromotions.sourceVersion, first.sourceVersion);
  await rewrite(true, first.body);
  assert.equal((await (await grant(current)).json()).sourceVersion, first.sourceVersion);
  await rewrite(true, "Could you review the new version?");
  assert.notEqual(
    (await (await grant(current)).json()).sourceVersion,
    first.sourceVersion,
  );
  await db.exec("RESET ROLE; SET ROLE gateway_writer");
  const superseded = await runtime.runPromise(processIndexedAttention.pipe(
    Effect.provideService(Attention, () => Effect.promise(async () => {
      await rewrite(true, "Replacement arrived during inference.");
      return deferredReview("Obsolete result");
    })),
  ));
  assert.equal(superseded,"superseded");
  assert.equal(await runtime.runPromise(processIndexedAttention),"classified");
  const saved = await db.query<{attention_box:string}>("SELECT attention_box FROM messages WHERE id=$1",[fixture.receipt]);
  assert.ok(saved.rows[0].attention_box);
  assert.doesNotMatch(saved.rows[0].attention_box,/Replacement|Obsolete|passage/);
  await db.exec("RESET ROLE; SET ROLE gateway_api");
  for (const policy of [false, undefined]) {
    await rewrite(policy, "withheld fixture");
    assert.equal((await grant(current)).status, 404);
    assert.equal((await grant(owner)).status, 404);
    assert.equal((await grant(owner, false)).status, 404);
    assert.deepEqual(await (await cards(current)).json(),[]);
    assert.deepEqual((await (await list(current)).json()).messages, []);
  }
  await rewrite(true, "A verified replacement.");
  await db.exec("RESET ROLE; SET ROLE gateway_writer");
  await runtime.runPromise(configureReviewGrant("revoke", []));
  await db.exec("RESET ROLE; SET ROLE gateway_api");
  assert.equal((await list(current)).status, 401);
  assert.equal((await grant(owner, false)).status, 200);
});


test("a grouped worker commits successful emails and releases failed work for retry", async t => {
  const { db, services } = await openEmbeddedDemo({fixtureAttention:true});
  process.env.DEMO_TOKEN = randomBytes(32).toString("hex");
  process.env.CONTENT_KEY = randomBytes(32).toString("hex");
  const runtime = ManagedRuntime.make(services);
  t.after(async () => { await runtime.dispose(); await db.close(); });
  await db.exec("SET ROLE gateway_writer");
  const rows = ["one","two","three"].map(subject => ({
    id:randomUUID(),thread:fixture.thread,subject,body:"Please send the report.",approved:true,
  }));
  await runtime.runPromise(seedSyntheticMailbox(rows,{embed:false}));
  const outcomes = await runtime.runPromise(processIndexedAttentionBatch(12).pipe(
    Effect.provideService(Attention, source => source.subject === "two"
      ? Effect.fail(failure(503,"attention_model_unavailable"))
      : Effect.succeed(deferredReview("Fixture result"))),
  ));
  assert.deepEqual(outcomes.sort(),["classified","classified","deferred"]);
  const stored = await db.query<{saved:number;leased:number;waiting:number}>(`
    SELECT count(attention_box)::int AS saved,count(attention_lease)::int AS leased,
    count(*) FILTER(WHERE attention_due>now() AND attention_box IS NULL)::int AS waiting FROM messages`);
  assert.deepEqual(stored.rows,[{saved:2,leased:0,waiting:1}]);
  assert.deepEqual(await runtime.runPromise(processIndexedAttentionBatch(12)),[]);
});

test("a queued reader skips an expired source and completes the other message", async t => {
  const { db, services } = await openEmbeddedDemo();
  process.env.DEMO_TOKEN = randomBytes(32).toString("hex");
  process.env.CONTENT_KEY = randomBytes(32).toString("hex");
  const runtime = ManagedRuntime.make(services);
  t.after(async () => { await runtime.dispose(); await db.close(); });
  await db.exec("SET ROLE gateway_writer");
  const rows = ["Lantern", "Orchid"].map(subject => ({
    id: randomUUID(), thread: fixture.thread, subject, body: "An update from the team.", approved: true,
  }));
  await runtime.runPromise(seedSyntheticMailbox(rows, {embed: false}));
  const seen: string[] = [];
  t.mock.method(globalThis, "fetch", async (_url: URL, req: RequestInit) => {
    const source = rows.find(row => String(req.body).includes(row.subject))!;
    seen.push(source.subject);
    if (seen.length === 1) {
      const expired = await db.transaction(async tx => {
        await tx.exec("SET LOCAL ROLE NONE");
        return tx.query("UPDATE messages SET retention_until=now() WHERE id<>$1 AND attention_lease IS NOT NULL RETURNING id", [source.id]);
      });
      assert.equal(expired.rows.length, 1);
    }
    const answer = { headline: "", timing: "", condition: "", reason: "", kind: "information", evidence: 1 };
    return Response.json({ message: { content: JSON.stringify(answer) } });
  });
  const outcomes = await runtime.runPromise(processIndexedAttentionBatch(2));
  assert.equal(new Set(seen).size, 1);
  assert.deepEqual(outcomes.sort(), ["classified", "superseded"]);
  assert.ok(seen.length >= 2);
});

test("a permanent context rejection saves an indexed assessment and leaves the queue", async t => {
  const { db, services } = await openEmbeddedDemo();
  process.env.DEMO_TOKEN = randomBytes(32).toString("hex");
  process.env.CONTENT_KEY = randomBytes(32).toString("hex");
  const runtime = ManagedRuntime.make(services);
  t.after(async () => { await runtime.dispose(); await db.close(); });
  await db.exec("SET ROLE gateway_writer");
  await runtime.runPromise(seedSyntheticMailbox([{
    id: fixture.receipt, thread: fixture.thread, subject: "Space-limited notice",
    body: "Synthetic catalog passage. ".repeat(400), approved:true,
  }], {embed:false}));
  const attempts = t.mock.method(globalThis, "fetch", async () =>
    Response.json({error:{message:"maximum context length exceeded"}}, {status:400}));
  assert.equal(await runtime.runPromise(processIndexedAttention), "classified");
  assert.equal(await runtime.runPromise(processIndexedAttention), "idle");
  assert.equal(attempts.mock.callCount(), 2);
  const result = await db.query("SELECT attention_box IS NOT NULL AS saved, attention_retry, attention_lease FROM messages WHERE id=$1",[fixture.receipt]);
  assert.deepEqual(result.rows,[{saved:true,attention_retry:false,attention_lease:null}]);
});
