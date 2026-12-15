import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { initialize } from "../src/workspace/store.ts";
import { trainingCollector, trainingConsent, trainingStatus, sendTrainingExample } from "../src/workspace/training.ts";
import type { AddressInfo } from "node:net";
import { chromium, type Page } from "playwright";
import { Effect, Layer, ManagedRuntime } from "effect";
import { SqlClient } from "effect/sql";
import { decodeProtectedHeader } from "jose";
import { openEmbeddedDemo } from "./embedded-db.ts";
import { gateway } from "../src/http.ts";
import {
  connectMailbox,
  convertToPrivateReview,
  disconnectMailbox,
  editMailboxFolders,
  MailSource,
  syncMailbox,
} from "../src/mailbox-sync.ts";
import { configureReviewGrant } from "../src/review-grant.ts";
import type { Content } from "../src/services.ts";
import { MailboxError } from "../src/providers/mailbox.ts";

test("private review enrolls only a wrapped key, imports without body storage, and unlocks only in the browser", async (t) => {
  const { db, services } = await openEmbeddedDemo({ fixtureAttention: true });
  const tenant = randomUUID(),
    owner = randomBytes(32).toString("hex");
  Object.assign(process.env, {
    OWNER_TENANT_ID: tenant,
    OWNER_TOKEN: owner,
    OAUTH_STORAGE_KEY: randomBytes(32).toString("hex"),
    CONTENT_KEY: randomBytes(32).toString("hex"),
  });
  const subject = "Review the cobalt proof";
  const passage = "Could you approve the cobalt proof by Friday";
  const fullPassage = passage + " for these print runs: " + Array.from({ length: 80 }, (_, i) => "P" + (i + 100)).join(", ") + "?";
  const sale = "🎉 30% off lab tests for Cyber Week";
  const tail = "Private unrelated paragraph qzj471";
  const gmailMessage = "18a0000123456789";
  const graphLink =
    "https://outlook.live.com/owa/?ItemID=synthetic-item&viewmodel=ReadMessageItem";
  let pages = 0;
  let providerUnavailable = false;
  const source: typeof MailSource.Service = {
    authorize: () => Effect.succeed("fixture-refresh"),
    refresh: () =>
      Effect.succeed({
        accessToken: "fixture-access",
        refreshToken: undefined,
      }),
    listFolders: () => Effect.succeed([{ id: "inbox", name: "Inbox" }]),
    sanitize: (subject, body) => Effect.succeed({ subject, body }),
    readPage: (provider) => {
      pages++;
      if (providerUnavailable) return Effect.fail(new MailboxError({ code: "provider_unavailable" }));
      return Effect.succeed({
        complete: true,
        cursor: "complete",
        changes: [
          {
            kind: "upsert",
            id: gmailMessage,
            thread: "separate-thread-id",
            receivedAt: new Date(Date.now() - 7200000).toISOString(),
            names: [],
            folderIds: ["inbox"],
            subject: provider === "gmail" ? subject : sale,
            body: provider === "gmail" ? fullPassage + "\n" + tail : "Please choose your bundle by Friday.",
            ...(provider === "hotmail" ? { webLink: graphLink } : {}),
          },
        ],
      });
    },
  };
  const runtime = ManagedRuntime.make(
    Layer.merge(services, Layer.succeed(MailSource, source)),
  );
  const app = gateway(ManagedRuntime.make(services));
  const writer = <A, E>(
    effect: Effect.Effect<A, E, MailSource | SqlClient.SqlClient | Content>,
  ) =>
    runtime.runPromise(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        return yield* sql.withTransaction(
          Effect.gen(function* () {
            yield* sql.unsafe("SET LOCAL ROLE gateway_writer");
            return yield* effect;
          }),
        );
      }),
    );
  t.after(async () => {
    await app.close();
    await runtime.dispose();
    await db.close();
  });
  const account = await writer(connectMailbox("gmail", undefined, null));
  await writer(connectMailbox("hotmail", undefined, null, null, "indexed"));
  await writer(syncMailbox("hotmail"));
  assert.equal((await db.query("SELECT id FROM messages")).rows.length, 1);
  assert.equal(await writer(convertToPrivateReview("hotmail")), true);
  assert.equal(await writer(convertToPrivateReview("hotmail")), false);
  assert.equal((await db.query("SELECT id FROM messages")).rows.length, 0);
  const before = pages;
  await assert.rejects(writer(syncMailbox("gmail")), {
    code: "review_key_required",
  });
  assert.equal(pages, before);
  const credential = (await writer(
    configureReviewGrant("issue", ["gmail", "hotmail"]),
  ))!;
  await db.exec("SET ROLE gateway_api");
  await new Promise<void>((resolve) =>
    app.server.listen(0, "127.0.0.1", resolve),
  );
  const base = "http://127.0.0.1:" + (app.server.address() as AddressInfo).port;
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const context = await browser.newContext();
  const page = await context.newPage();
  const traffic: string[] = [];
  page.on("request", (req) => traffic.push(req.url() + (req.postData() ?? "")));
  const login = async (p: Page, token = credential) => {
    await p.goto(base + "/review/");
    await p.getByLabel("Review credential", { exact: true }).fill(token);
    await p.getByRole("button", { name: "Open Action Items" }).click();
  };
  const call = (path: string, token: string, data?: unknown) =>
    fetch(base + path, {
      headers: {
        authorization: "Bearer " + token,
        "content-type": "application/json",
      },
      method: data === undefined ? "GET" : "POST",
      body: data === undefined ? undefined : JSON.stringify(data),
    });
  await login(page);
  await page.getByRole("heading", { name: "Set up Action Items" }).waitFor();
  const passphrase = await page.getByLabel("Generated unlock secret").inputValue();
  assert.match(passphrase, /^[\da-f-]{36}$/);
  await page.getByLabel("Confirm passphrase").fill(passphrase);
  await page.getByRole("button", { name: "Create encryption key" }).click();
  await page.locator("#workbench").waitFor();
  const profile = await (await call("/v1/review/key", credential)).json();
  assert.deepEqual(Object.keys(profile.key.publicKey).sort(), [
    "e",
    "kty",
    "n",
  ]);
  assert.equal(
    decodeProtectedHeader(profile.key.wrappedPrivateKey).p2c,
    600000,
  );
  const { publicKey, wrappedPrivateKey } = profile.key;
  assert.equal(
    (await call("/v1/review/key", credential, { publicKey, wrappedPrivateKey }))
      .status,
    409,
  );
  assert.equal(
    (
      await call("/v1/review/key", credential, {
        publicKey: { ...publicKey, d: "private" },
        wrappedPrivateKey,
      })
    ).status,
    400,
  );
  assert.equal((await call("/v1/review/key", owner)).status, 403);
  await writer(syncMailbox("gmail"));
  await writer(syncMailbox("hotmail"));
  await page.getByRole("button", { name: "Refresh", exact: true }).click();
  await page.locator("#rows .row").filter({ hasText: subject }).click();
  await page
    .locator("#reader blockquote")
    .filter({ hasText: passage })
    .waitFor();
  assert.match(
    (await page
      .getByRole("link", { name: "Open original" })
      .getAttribute("href")) ?? "",
    /mail\.google\.com\/mail\/#all\/18a0000123456789$/,
  );
  assert.equal(
    await page.getByRole("button", { name: "Full message" }).count(),
    0,
  );
  assert.ok(!(await page.locator("body").innerText()).includes(tail));
  await page.getByRole("button", { name: "Attention 1", exact: true }).waitFor();
  assert.equal(await page.locator("#rows .row").filter({ hasText: sale }).count(), 0);
  await page.getByRole("button", { name: "All mail 2", exact: true }).click();
  await page.reload();
  await page.getByLabel("Review credential", { exact: true }).fill(credential);
  await page.getByRole("button", { name: "Open Action Items" }).click();
  await page.getByLabel("Review passphrase").fill(passphrase);
  await page.getByRole("button", { name: "Unlock Action Items" }).click();
  await page.locator('[data-view="all"][aria-pressed="true"]').waitFor();
  await page.getByRole("button", { name: /Marketing.*30% off lab tests/ }).click();
  await page.locator("#reader .tag").filter({ hasText: /^Marketing$/ }).waitFor();
  assert.equal(await page.getByText(/Timing in source/).count(), 0);
  assert.equal(
    await page
      .getByRole("link", { name: "Open original" })
      .getAttribute("href"),
    graphLink,
  );
  const listed = await (
    await call("/v1/messages/list", credential, {
      receivedRange: {
        start: new Date(Date.now() - 86400000).toISOString(),
        end: new Date().toISOString(),
      },
    })
  ).json();
  assert.equal(listed.messages.length, 2);
  const ref = listed.messages.find(
    (r: { accountId: string }) => r.accountId === account,
  );
  const path = "/v1/review/items/" + account + "/" + ref.messageId;
  const box = await (await call(path, credential)).json();
  assert.deepEqual(Object.keys(box), ["envelope"]);
  assert.equal(decodeProtectedHeader(box.envelope).alg, "RSA-OAEP-256");
  assert.equal(
    (
      await call(
        "/v1/accounts/" +
          account +
          "/messages/" +
          ref.messageId +
          "?projection=redacted",
        credential,
      )
    ).status,
    404,
  );
  assert.equal((await call(path, owner)).status, 403);
  assert.ok(
    traffic.every(
      (entry) =>
        ![passphrase, subject, passage, sale, tail].some((secret) =>
          entry.includes(secret),
        ),
    ),
  );
  await db.exec("RESET ROLE");
  for (const table of ["messages", "embedding_jobs", "mailbox_message_folders"])
    assert.equal(
      (await db.query<{ n: number }>("SELECT count(*)::int n FROM " + table))
        .rows[0].n,
      0,
    );
  await assert.rejects(
    db.query(
      "INSERT INTO messages (tenant_id,account_id,id,thread_id,received_at,revision,payload,terms) VALUES ($1,$2,$3,$4,now(),1,'fixture',''::tsvector)",
      [tenant, account, randomUUID(), randomUUID()],
    ),
    /indexed storage disabled/,
  );
  const other = "review_" + randomBytes(32).toString("hex"),
    otherId = randomUUID();
  await db.query("INSERT INTO principals VALUES ($1,$2,$3)", [
    tenant,
    otherId,
    createHash("sha256").update(other).digest("hex"),
  ]);
  await db.query(
    "INSERT INTO access_grants (tenant_id,principal_id,account_id,collection_id,read_messages) SELECT tenant_id,$1,account_id,collection_id,true FROM mailbox_connections",
    [otherId],
  );
  const rows = (await db.query("SELECT * FROM private_review_items")).rows;
  assert.equal(rows.length, 2);
  for (const sensitive of [
    tail,
    subject,
    passage,
    sale,
    gmailMessage,
    graphLink,
    passphrase,
  ])
    assert.ok(!JSON.stringify(rows).includes(sensitive));
  await db.exec("SET ROLE gateway_api");
  assert.equal((await call(path, other)).status, 404);
  assert.deepEqual(await (await call("/v1/review/key", other)).json(), {
    required: false,
  });
  const workspaceOwner = {tenant, token:owner, key:Buffer.from(process.env.OAUTH_STORAGE_KEY!, "hex")};
  await writer(initialize(workspaceOwner));
  const receiver = createServer((req,res) => {
    req.resume();
    res.writeHead(200,{"x-semality-dataset":"personal:"+tenant}).end();
  });
  await new Promise<void>(resolve => receiver.listen(0,"127.0.0.1",resolve));
  t.after(() => receiver.close());
  const collector = trainingCollector({TRAINING_MODE:"personal",TRAINING_PERSONAL_TENANT_ID:tenant,
    TRAINING_COLLECTOR_URL:"http://127.0.0.1:"+(receiver.address() as AddressInfo).port+"/examples",TRAINING_COLLECTOR_TOKEN:"fixture"})!;
  await writer(trainingConsent(workspaceOwner,collector,{enabled:true,policy:collector.policy}));
  const setting = await writer(trainingStatus(workspaceOwner,collector));
  await writer(sendTrainingExample(workspaceOwner,collector,{source:"mailbox",id:randomUUID(),consent:setting?.consent,
    approved:true,accountId:account,messageId:ref.messageId,input:passage,label:"attention",emailType:"correspondence",
    priority:"high",recommendedAction:"reply"}));
  const annotated = await (await call(path,credential)).json();
  assert.equal(decodeProtectedHeader(annotated.labelEnvelope).typ,"semality-review-labels-v1");
  const checks = await page.evaluate(
    async (input) => {
      const { unlockKey, openReview } = await import(input.module);
      const key = await unlockKey(input.profile, input.passphrase);
      const ref = { accountId: input.account, messageId: input.id };
      const record = await openReview(key, ref, input.envelope, input.labelEnvelope);
      const swapped = await openReview(
        key,
        { ...ref, messageId: input.account },
        input.envelope,
      ).then(
        () => true,
        () => false,
      );
      const parts = input.envelope.split(".");
      parts[4] = (parts[4][0] === "A" ? "B" : "A") + parts[4].slice(1);
      const damaged = await openReview(key, ref, parts.join(".")).then(
        () => true,
        () => false,
      );
      return { contents: JSON.stringify(record), swapped, damaged };
    },
    {
      module: "/review/keyring.js",
      profile,
      passphrase,
      account,
      id: ref.messageId,
      envelope: box.envelope,
      labelEnvelope: annotated.labelEnvelope,
    },
  );
  const savedReview = JSON.parse(checks.contents).review;
  assert.equal(savedReview.passage, fullPassage.slice(0, 320));
  assert.equal(savedReview.clipped, false, "shortening the saved citation leaves the assessment complete");
  assert.ok(!checks.contents.includes(tail));
  assert.deepEqual(JSON.parse(checks.contents).humanLabels,
    {label:"attention",emailType:"correspondence",priority:"high",action:"reply"});
  assert.equal(checks.swapped, false);
  assert.equal(checks.damaged, false);
  await db.exec("RESET ROLE");
  await db.query("UPDATE mailbox_connections SET attention_classifier = 'previous' WHERE account_id=$1", [account]);
  await db.exec("SET ROLE gateway_api");
  providerUnavailable = true;
  await assert.rejects(writer(syncMailbox("gmail")), { code: "provider_unavailable" });
  assert.equal((await (await call(path, credential)).json()).envelope, box.envelope);
  providerUnavailable = false;
  await writer(syncMailbox("gmail"));
  assert.notEqual((await (await call(path, credential)).json()).envelope, box.envelope);
  const second = await browser.newPage();
  await login(second);
  await second.getByLabel("Review passphrase").fill("the wrong password");
  await second.getByRole("button", { name: "Unlock Action Items" }).click();
  await second
    .getByRole("alert")
    .filter({ hasText: "Check the passphrase" })
    .waitFor();
  await second.getByLabel("Review passphrase").fill(passphrase);
  await second.getByRole("button", { name: "Replace review passphrase" }).click();
  const replacement = await second.getByLabel("Generated unlock secret").inputValue();
  assert.notEqual(replacement, passphrase);
  await second.getByLabel("Confirm passphrase").fill(replacement);
  await second.getByRole("button", { name: "Save replacement passphrase" }).click();
  await second.locator("#rows .row").filter({ hasText: subject }).waitFor();
  const changed = await (await call("/v1/review/key", credential)).json();
  assert.equal(changed.key.keyId, profile.key.keyId);
  assert.notEqual(changed.key.wrappedPrivateKey, profile.key.wrappedPrivateKey);
  const rejected = await call("/v1/review/key", credential, {
    publicKey: profile.key.publicKey,
    wrappedPrivateKey: profile.key.wrappedPrivateKey,
    signature: "A".repeat(512),
  });
  assert.equal(rejected.status, 403);
  assert.equal((await (await call("/v1/review/key", credential)).json()).key.wrappedPrivateKey,
    changed.key.wrappedPrivateKey);
  const unchanged = await (await call(path, credential)).json();
  const third = await browser.newPage();
  await login(third);
  await third.getByLabel("Review passphrase").fill(passphrase);
  await third.getByRole("button", { name: "Unlock Action Items" }).click();
  await third.getByRole("alert").filter({ hasText: "Check the passphrase" }).waitFor();
  await third.getByLabel("Review passphrase").fill(replacement);
  await third.getByRole("button", { name: "Unlock Action Items" }).click();
  await third.locator("#rows .row").filter({ hasText: subject }).waitFor();
  assert.deepEqual(await (await call(path, credential)).json(), unchanged);
  await writer(editMailboxFolders("gmail", () => Effect.succeed([]), []));
  assert.equal((await call(path, credential)).status, 404);
  await writer(configureReviewGrant("revoke", []));
  assert.equal((await call("/v1/review/key", credential)).status, 401);
  await writer(disconnectMailbox("hotmail"));
  await db.exec("RESET ROLE");
  assert.equal(
    (await db.query("SELECT key_id FROM review_keys")).rows.length,
    1,
  );
  await writer(disconnectMailbox("gmail"));
  assert.equal(
    (await db.query("SELECT key_id FROM review_keys")).rows.length,
    0,
  );
  assert.equal(
    (await db.query("SELECT id FROM private_review_items")).rows.length,
    0,
  );
});
