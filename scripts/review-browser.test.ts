import { processIndexedAttention } from "../src/attention-worker.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import { Attention } from "../src/attention.ts";
import { Effect, ManagedRuntime } from "effect";
import { openEmbeddedDemo } from "./embedded-db.ts";
import { reviewSamples } from "./review-samples.ts";
import {
  fixture,
  seedSyntheticMailbox,
  type SyntheticMessage,
} from "../src/demo.ts";
import { gateway } from "../src/http.ts";
import { encrypt } from "../src/privacy.ts";

test("the sample review opens the selected fictional original in another tab", { timeout: 45_000 }, async (t) => {
  const demo = spawn(process.execPath, [fileURLToPath(new URL("./review-demo.ts", import.meta.url)), "--fixture-attention"], {
    env: { ...process.env, PORT: "0" },
    stdio: ["ignore", "pipe", "inherit"],
  });
  const stopped = once(demo, "exit");
  t.after(async () => {
    demo.kill("SIGTERM");
    await stopped;
  });
  let address = "";
  for await (const line of createInterface({ input: demo.stdout })) {
    const ready = /^Open the sample review at (http:\/\/127\.0\.0\.1:\d+\/review\/)$/u.exec(line);
    if (ready) {
      address = ready[1]!;
      break;
    }
  }
  assert.ok(address, "The demo must publish its review URL");
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const page = await context.newPage();
  await page.goto(address);
  const toggle = page.getByRole("button", { name: "Dark mode" });
  await page.emulateMedia({ colorScheme: "light" });
  await toggle.click();
  assert.equal(await toggle.getAttribute("aria-pressed"), "true");
  const passphrase = randomBytes(18).toString("hex");
  await page.getByLabel("Review passphrase", { exact: true }).fill(passphrase);
  await page.getByLabel("Confirm passphrase").fill(passphrase);
  const firstListing = page.waitForResponse(async response =>
    new URL(response.url()).pathname === "/v1/messages/list" &&
    response.request().postDataJSON()?.queueCache === true &&
    response.request().postDataJSON()?.receivedRange &&
    response.ok() && (await response.json()).messages.length >= 2);
  await page.getByRole("button", { name: "Create encryption key" }).click();
  const missing = (await (await firstListing).json()).messages[1];
  const missedId = missing.messageId;
  await page.getByRole("button", { name: "Uncertain 1", exact: true }).waitFor();
  await page.setViewportSize({ width: 320, height: 640 });
  await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
  assert.ok(await toggle.evaluate(button => {
    const rect = button.getBoundingClientRect();
    return rect.left >= 0 && rect.right <= innerWidth && rect.top >= 0 && rect.bottom <= innerHeight
      && button.contains(document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2));
  }), "The theme toggle stays visible and reachable on a narrow screen");
  await page.setViewportSize({ width: 390, height: 844 });
  assert.equal(await page.locator("#rows .row").filter({ hasText: "Photography handoff" }).count(), 0);
  await page.getByRole("button", { name: "Uncertain 1", exact: true }).click();
  await page.getByRole("button", { name: /To review.*Photography handoff/ }).click();
  await page.getByRole("button", { name: "Add to Attention", exact: true }).click();
  await page.getByRole("button", { name: "Uncertain 0", exact: true }).waitFor();
  await page.getByRole("button", { name: "Undo", exact: true }).click();
  await page.getByRole("button", { name: "Uncertain 1", exact: true }).waitFor();
  await page.getByRole("button", { name: /^Attention \d/ }).click();
  for (const [subject, body] of reviewSamples.slice(0, 2)) {
    await page.locator("#rows").getByRole("button", { name: new RegExp(subject) }).click();
    const reader = page.getByRole("region", { name: "Selected message" });
    await reader.getByRole("heading", { name: subject, exact: true }).waitFor();
    assert.ok(!(await reader.innerText()).includes(body.split("\n\n")[0]!));
    const conversation = reader.getByRole("region", { name: "Conversation", exact:true });
    if (subject === "Field guide cover approval") {
      await conversation.getByText(/2 available messages/).waitFor();
      await conversation.getByRole("button", { name: /First proofs for the field guide/ }).click();
      await reader.getByRole("heading", {name:"First proofs for the field guide", exact:true}).waitFor();
      await conversation.getByRole("button", {name:new RegExp(subject)}).click();
      await reader.getByRole("heading", {name:subject, exact:true}).waitFor();
    } else await conversation.getByText(/1 available message/).waitFor();
    const [original] = await Promise.all([
      page.waitForEvent("popup"),
      reader.getByRole("link", { name: "Open original", exact: true }).click(),
    ]);
    await original.getByRole("heading", { name: subject, exact: true }).waitFor();
    await original.getByText("Sample mailbox · Fictional email", { exact: true }).waitFor();
    assert.equal(await original.locator("article .original-body").textContent(), body);
    if (subject === "Field guide cover approval") {
      await original.getByRole("button", { name: "Dark mode", pressed: true }).click();
      await page.getByRole("button", { name: "Dark mode", pressed: false }).waitFor();
    }
    assert.equal(await original.evaluate(() => window.opener === null), true);
    await original.close();
    await page.getByRole("button", { name: "Back to messages", exact: true }).click();
  }
  const subject = "Field guide cover approval";
  await page.locator("#rows").getByRole("button", { name: new RegExp(subject) }).click();
  const draft = page.getByRole("textbox", { name: "Reply draft" });
  const initial = await draft.inputValue();
  assert.equal(await draft.getAttribute("aria-describedby"), "review-retention");
  await page.getByText(/Completed and dismissed items are remembered in this browser/).waitFor();
  await draft.fill("A draft for this browser tab.");
  const editLabels = page.getByRole("button", { name: "Edit labels", exact: true });
  const labels = page.getByRole("dialog", { name: "Edit labels", exact: true });
  const topic = labels.getByRole("combobox", { name: "Topic" });
  const attention = labels.getByRole("combobox", { name: "Attention" });
  const apply = labels.getByRole("button", { name: "Apply labels" });
  await editLabels.focus();
  await page.keyboard.press("Enter");
  await labels.waitFor();
  assert.ok(await topic.evaluate(el => el.matches(":focus")));
  await page.keyboard.press("Escape");
  assert.ok(await editLabels.evaluate(el => el.matches(":focus")));
  await page.setViewportSize({ width: 320, height: 640 });
  await editLabels.click();
  await topic.selectOption("invoice");
  await attention.selectOption("uncertain");
  assert.ok(await labels.evaluate(el => el.scrollWidth <= el.clientWidth));
  await apply.click();
  await page.getByRole("button", { name: "Uncertain 2", exact: true }).click();
  await page.locator("#rows").getByRole("button", { name: new RegExp(subject) }).click();
  await page.getByText("Edited in this tab · Invoice").waitFor();
  assert.equal(await page.locator("#reader").getByText(/Timing in source/).count(), 0);
  await page.locator("blockquote.evidence").filter({ hasText: "by tomorrow" }).waitFor();
  assert.equal(await draft.inputValue(), "A draft for this browser tab.");
  await editLabels.click();
  assert.equal(await topic.inputValue(), "invoice");
  assert.equal(await attention.inputValue(), "uncertain");
  await topic.selectOption("");
  await attention.selectOption("");
  await apply.click();
  await page.getByText("Original labels restored.").waitFor();
  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByRole("button", { name: /^Attention \d/ }).click();
  await page.locator("#rows").getByRole("button", { name: new RegExp(subject) }).click();
  await page.locator("#reader").getByText(/Timing in source/).waitFor();
  await page.getByRole("button", { name: "Remove from Attention" }).click();
  await page.getByText("Removed from Attention. Find it in All mail.").waitFor();
  assert.equal(await page.locator("#rows").getByRole("button", { name: new RegExp(subject) }).count(), 0);
  await page.getByRole("button", { name: "Undo", exact: true }).click();
  await page.getByText("Restored to Attention.").waitFor();
  await page.getByRole("button", { name: new RegExp("Decision.*" + subject) }).click();
  assert.equal(await draft.inputValue(), "A draft for this browser tab.");
  await page.getByRole("button", { name: "Remove from Attention" }).click();
  await page.getByText("Removed from Attention. Find it in All mail.").waitFor();
  await page.getByRole("button", { name: /^All mail/ }).click();
  await page.getByRole("button", { name: new RegExp("No action needed.*" + subject) }).click();
  assert.equal(await draft.inputValue(), "A draft for this browser tab.");
  // Evict one private cache entry to model a partially saved earlier visit.
  // Verify the lookup uses a digest and that the stored legacy card is still encrypted.
  await page.locator('#rows[aria-busy="false"]').waitFor({state:"attached"});
  await page.evaluate(async key => {
    const address = new Uint8Array(await crypto.subtle.digest("SHA-256",new TextEncoder().encode("queue-slot/v1/" + key)));
    await new Promise<void>((resolve,reject) => {
      const open = indexedDB.open("semality-review-queue");
      open.onerror = () => reject(open.error);
      open.onsuccess = () => {
        const db = open.result, tx = db.transaction("cards","readwrite"), cards = tx.objectStore("cards");
        const read = cards.get(address);
        read.onsuccess = () => {
          if (typeof read.result?.envelope !== "string" || read.result.subject) { tx.abort(); return; }
          cards.delete(address);
        };
        tx.onabort = () => {db.close(); reject(new Error("Expected an encrypted saved review"));};
        tx.oncomplete = () => {db.close(); resolve();};
      };
    });
  },missing.cacheKey);
  const release = Promise.withResolvers<void>(), held = Promise.withResolvers<void>();
  const listing = Promise.withResolvers<void>();
  await page.route("**/v1/messages/list", async route => {
    if (route.request().postDataJSON().receivedRange) await listing.promise;
    await route.continue();
  });
  const fetched: string[] = [];
  await page.route("**/v1/review/items/**", async route => {
    if (route.request().headers()["x-semality-queue-cache"] === "1") {
      const id = new URL(route.request().url()).pathname.split("/").at(-1)!;
      fetched.push(id);
      if (id === missedId) { held.resolve(); await release.promise; }
    }
    await route.continue();
  });
  await page.reload();
  await page.getByLabel("Review passphrase", { exact: true }).fill(passphrase);
  await page.getByRole("button", { name: "Unlock Action Items" }).click();
  const mounted = page.locator("#rows").getByRole("button", {name:new RegExp(subject)});
  try {
    await mounted.waitFor();
    // A slow chronological query must not conceal the previously saved queue.
    listing.resolve();
    await held.promise;
    assert.equal(await page.locator("#rows").getAttribute("aria-busy"),"true");
    const previous = await mounted.evaluateHandle(row => ({row,icon:row.querySelector(".type-icon svg")}));
    release.resolve();
    await page.locator('#rows[aria-busy="false"]').waitFor({state:"attached"});
    assert(await previous.evaluate(({row,icon}) => row.isConnected && row.querySelector(".type-icon svg") === icon));
    await previous.dispose();
    assert.deepEqual(fetched,[missedId]);
  } finally { listing.resolve(); release.resolve(); }
  await page.unroute("**/v1/review/items/**");
  await page.unroute("**/v1/messages/list");
  // The inverse ordering must also work. A stalled bookmark lookup cannot
  // prevent a chronological cache hit from mounting in a new document.
  const bookmarkLookup = Promise.withResolvers<void>(), releaseBookmarks = Promise.withResolvers<void>();
  await page.route("**/v1/messages/list", async route => {
    if (route.request().postDataJSON().messageIds) {
      bookmarkLookup.resolve();
      await releaseBookmarks.promise;
    }
    await route.continue();
  });
  try {
    await page.reload();
    await page.getByLabel("Review passphrase", { exact:true }).fill(passphrase);
    await page.getByRole("button", {name:"Unlock Action Items"}).click();
    await bookmarkLookup.promise;
    await mounted.waitFor({timeout:5000});
  } finally { releaseBookmarks.resolve(); }
  await page.locator('#rows[aria-busy="false"]').waitFor({state:"attached"});
  await page.unroute("**/v1/messages/list");
  const refreshStarted = Promise.withResolvers<void>(), refreshDone = Promise.withResolvers<void>();
  await page.route("**/v1/messages/list", async route => {
    refreshStarted.resolve();
    await refreshDone.promise;
    await route.continue();
  });
  const existing = await mounted.evaluateHandle(row => ({row,icon:row.querySelector(".type-icon svg")}));
  try {
    await page.locator("#refresh").click();
    await refreshStarted.promise;
    assert.equal(await page.locator("#rows").getAttribute("aria-busy"),"true");
    assert(await existing.evaluate(({row,icon}) => row.isConnected && row.querySelector(".type-icon svg") === icon));
  } finally { refreshDone.resolve(); }
  await page.locator('#rows[aria-busy="false"]').waitFor({state:"attached"});
  assert(await existing.evaluate(({row,icon}) => row.isConnected && row.querySelector(".type-icon svg") === icon));
  await existing.dispose();
  await page.unroute("**/v1/messages/list");
  await page.getByRole("button", { name: new RegExp("Decision.*" + subject) }).click();
  assert.equal(await draft.inputValue(), initial);
  await draft.fill("Keep this draft through a metadata update.");
  const editor = await draft.elementHandle();
  const readState = page.locator("#reader .read-state");
  const state = (await readState.innerText()) === "Read" ? "unread" : "read";
  await page.route("**/v1/messages/list", async route => {
    const response = await route.fetch();
    const body = await response.json();
    if (route.request().postDataJSON().receivedRange) {
      for (const ref of body.messages) ref.readState = state;
    }
    await route.fulfill({response,json:body});
  });
  await page.locator("#refresh").click();
  await readState.filter({hasText:state === "read" ? /^Read$/ : /^Unread$/}).waitFor();
  await page.locator('#rows[aria-busy="false"]').waitFor({state:"attached"});
  assert.equal(await draft.inputValue(),"Keep this draft through a metadata update.");
  assert.ok(await editor!.evaluate(node => node.isConnected));
  await editor!.dispose();
  await page.unroute("**/v1/messages/list");
  await page.setViewportSize({width:1280,height:900});
  // Model an earlier visit that cached its cards but failed to save bookmarks.
  const enableWrites = await page.evaluateHandle(async () => {
    await new Promise<void>((resolve,reject) => {
      const request = indexedDB.open("semality-follow-ups");
      request.onerror = () => reject(request.error);
      request.onsuccess = () => {
        const db = request.result, tx = db.transaction("items","readwrite");
        tx.objectStore("items").clear();
        tx.oncomplete = () => { db.close(); resolve(); };
        tx.onabort = () => { db.close(); reject(tx.error); };
      };
    });
    const transaction = IDBDatabase.prototype.transaction;
    IDBDatabase.prototype.transaction = function (...args) {
      if (this.name === "semality-follow-ups" && args[1] === "readwrite") throw Error("Storage full");
      return transaction.apply(this,args);
    };
    return () => { IDBDatabase.prototype.transaction = transaction; };
  });
  try {
    await page.locator("#refresh").click();
    await page.locator('#rows[aria-busy="false"]').waitFor({state:"attached"});
    await page.getByText("This browser could not save follow-ups.",{exact:false}).waitFor();
  } finally {
    await enableWrites.evaluate(restore => restore());
    await enableWrites.dispose();
  }
  await page.getByRole("button",{name:"Retry",exact:true}).click();
  await page.locator('#rows[aria-busy="false"]').waitFor({state:"attached"});
  assert.equal(await page.getByRole("button",{name:"Retry",exact:true}).count(),0);
  const savedCount = await page.evaluate(() => new Promise<number>((resolve,reject) => {
    const request = indexedDB.open("semality-follow-ups");
    request.onerror = () => reject(request.error);
    request.onsuccess = () => {
      const db = request.result, tx = db.transaction("items");
      const count = tx.objectStore("items").count();
      tx.oncomplete = () => { db.close(); resolve(count.result); };
      tx.onabort = () => { db.close(); reject(tx.error); };
    };
  }));
  assert.ok(savedCount > 0);
  // Hold delivery of a completed bookmark snapshot while the owner saves a
  // decision. The underlying IndexedDB transaction has already released its lock.
  const bookmarkRead = await page.evaluateHandle(() => {
    const started = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>();
    const getAll = IDBObjectStore.prototype.getAll;
    IDBObjectStore.prototype.getAll = function (...args) {
      const tx = this.transaction;
      if (tx.db.name === "semality-follow-ups" && this.name === "items") {
        IDBObjectStore.prototype.getAll = getAll;
        tx.addEventListener("complete", event => {
          event.stopImmediatePropagation();
          started.resolve();
          void resume.promise.then(() => tx.dispatchEvent(new Event("complete")));
        }, {once:true});
      }
      return getAll.apply(this,args);
    };
    return {started:started.promise, resume:() => { IDBObjectStore.prototype.getAll = getAll; resume.resolve(); }};
  });
  try {
    await page.locator("#refresh").click();
    await bookmarkRead.evaluate(gate => gate.started);
    await page.getByRole("button", {name:"Mark done",exact:true}).click();
    await page.getByText("Marked done.", {exact:true}).waitFor();
  } finally {
    await bookmarkRead.evaluate(gate => gate.resume());
    await bookmarkRead.dispose();
  }
  await page.locator('#rows[aria-busy="false"]').waitFor({state:"attached"});
  await page.getByRole("button",{name:"Reviewed 1",exact:true}).waitFor({timeout:5000});
  const reopened = await page.context().newPage();
  await page.close();
  await reopened.goto(address);
  await reopened.getByLabel("Review passphrase",{exact:true}).fill(passphrase);
  await reopened.getByRole("button",{name:"Unlock Action Items"}).click();
  await reopened.getByRole("button",{name:"Reviewed 1"}).click();
  await reopened.getByRole("button",{name:new RegExp(subject)}).click();
  await reopened.getByRole("button",{name:"Reopen",exact:true}).click();
  await reopened.getByText("Item reopened.",{exact:true}).waitFor();
  assert.equal((await fetch(new URL("sample-original/unknown", address))).status, 404);
});

test("Action Items exercises real paged reads, drafts, mobile navigation and loss of access", {timeout:120_000}, async (t) => {
  const { db, services } = await openEmbeddedDemo({ fixtureAttention: true }),
    runtime = ManagedRuntime.make(services);
  const key = randomBytes(32),
    token = "review_" + randomBytes(32).toString("hex");
  process.env.DEMO_TOKEN = token;
  process.env.CONTENT_KEY = key.toString("hex");
  const reviewTime = new Date();
  const receivedAt = new Date(reviewTime.getTime() - 60 * 60_000).toISOString();
  const primary = {
    id: fixture.receipt,
    thread: fixture.thread,
    approved: true,
    subject: "Choose the cover",
    body: "Could you approve the cover by Friday?",
    receivedAt,
    isRead: true,
  };
  const olderSibling = randomUUID();
  const rows: SyntheticMessage[] = [
    primary,
    {
      id: olderSibling,
      thread: fixture.thread,
      approved: true,
      subject: "Archived print reference",
      body: "For reference, the archived edition used blue ink.",
      receivedAt: new Date(+reviewTime - 10 * 86400000).toISOString(),
      isRead: true,
    },
    {
      id: fixture.other,
      thread: fixture.thread,
      approved: true,
      subject: "Earlier cover details",
      body: "For reference, the cover is printed on linen.",
      receivedAt: new Date(Date.parse(receivedAt) + 1000).toISOString(),
      isRead: false,
    },
    {
      id: fixture.privateReply,
      thread: fixture.thread,
      approved: false,
      subject: "Invisible reply",
      body: "Withheld fixture line.",
      receivedAt,
    },
    {
      id: randomUUID(),
      thread: randomUUID(),
      approved: true,
      subject: "A weekend offer on supplies",
      body: "Save 30% on studio supplies. Could you choose your bundle before Friday?",
      receivedAt,
      isRead: true,
    },
    {
      id: randomUUID(),
      thread: randomUUID(),
      approved: true,
      subject: "Council releases revised transit plan",
      body: "Can you believe the latest figures? Read the full story. Unsubscribe.",
      receivedAt,
      isRead: true,
    },
  ];
  for (let i = 0; i < 30; i++)
    rows.push({
      id: randomUUID(),
      thread: randomUUID(),
      approved: true,
      subject: i === 0 ? "Studio visit invitation" : "Studio note " + i,
      body: i === 0 ? "If you want to see the studio, reply to arrange a visit." : "For reference, a studio update.",
      receivedAt,
      isRead: true,
    });
  await db.exec("SET ROLE gateway_writer");
  await runtime.runPromise(seedSyntheticMailbox(rows, { embed: false }));
  const classify = Effect.gen(function* () {
    const fallback = yield* Attention;
    return yield* processIndexedAttention.pipe(Effect.provideService(Attention, source =>
      source.subject === "Studio visit invitation"
        ? Effect.succeed({ version: 4, kind: "optional_reply", headline: "Reply to arrange a studio visit",
          optionalGoal: "see the studio", condition: "", passage: source.body, field: "Message", deadline: "", hint: "", clipped: false })
        : fallback(source)));
  });
  while (await runtime.runPromise(classify) === "classified") {}
  await db.exec("RESET ROLE; SET ROLE gateway_api");
  const app = gateway(runtime);
  await new Promise<void>((resolve) =>
    app.server.listen(0, "127.0.0.1", resolve),
  );
  t.after(async () => {
    await app.close();
    await db.close();
  });
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const base = "http://127.0.0.1:" + (app.server.address() as AddressInfo).port;
  const context = await browser.newContext({
    viewport: { width: 1280, height: 900 },
    permissions: ["clipboard-read", "clipboard-write"],
  });
  const page = await context.newPage(),
    external: string[] = [],
    jsErrors: string[] = [];
  page.setDefaultTimeout(8000);
  // The fixture's sync checkpoint covers this instant on every refresh, even
  // when the wall clock crosses a minute during the browser workflow.
  await page.clock.setFixedTime(reviewTime);
  const sourceReads: string[] = [],
    listingArgs: Record<string, unknown>[] = [];
  const draftMarker = randomBytes(16).toString("hex");
  let draftDisclosed = false;
  page.on("console", (message) => { draftDisclosed ||= message.text().includes(draftMarker); });
  page.on("pageerror", (e) => jsErrors.push(e.message));
  page.on("request", (r) => {
    draftDisclosed ||= [r.url(), r.postData(), ...Object.values(r.headers())].some(value => value?.includes(draftMarker));
    const u = new URL(r.url());
    if (u.origin !== base) external.push(u.origin);
    if (u.pathname.startsWith("/v1/accounts/")) sourceReads.push(u.search);
    if (u.pathname === "/v1/messages/list") listingArgs.push(r.postDataJSON());
  });
  let restarted = false;
  await page.route("**/v1/messages/list", async (route) => {
    if (!restarted && route.request().postDataJSON().cursor) {
      restarted = true;
      await route.fulfill({ status: 409, json: { code: "stale_cursor" } });
    } else {
      const args = route.request().postDataJSON();
      await route.continue({ postData: JSON.stringify({...args,limit:Math.min(args.limit,32)}) });
    }
  });
  await page.goto(base + "/review/");
  await page.getByLabel("Review credential").fill(token);
  await page.getByRole("button", { name: "Open Action Items", exact: true }).click();
  const ready = () =>
    page.getByRole("button", { name: /Window covered/ }).waitFor();
  const selected = () =>
    page.getByRole("heading", { name: "Choose the cover" }).waitFor();
  await ready();
  await selected();
  await page.getByRole("button", { name: "Optional replies 1" }).click();
  const optional = page.locator('#rows .row');
  assert.equal(await optional.count(), 1);
  assert.equal(await optional.locator(".row-content > :first-child").innerText(), "Reply to arrange a studio visit");
  await page.getByRole("heading", {name: "Reply to arrange a studio visit"}).waitFor();
  assert.match(await page.locator("#reader .ask-condition").innerText(), /Only if you want to see the studio/);
  assert.match(await page.locator("#reader .source-subject").innerText(), /Studio visit invitation/);
  await page.getByRole("button", {name:"Attention 1",exact:true}).click();
  assert.equal(await page.locator("#rows .row[data-kind=optional_reply]").count(), 0);
  // Let the database and an already open reader cross the same simulated deadline.
  const expiring = await browser.newPage();
  try {
    const deadline = +reviewTime + 90_000;
    await db.transaction(async tx => {
      await tx.exec("SET LOCAL ROLE gateway_writer");
      await tx.query("UPDATE messages SET retention_until=$1 WHERE id=$2", [new Date(deadline + 180_000).toISOString(),fixture.receipt]);
      await tx.query("UPDATE messages SET retention_until=$1 WHERE id=$2", [new Date(+reviewTime + 40_000).toISOString(),olderSibling]);
    });
    await expiring.clock.install({time: reviewTime});
    await expiring.goto(base + "/review/");
    await expiring.getByLabel("Review credential").fill(token);
    await expiring.getByRole("button",{name:"Open Action Items",exact:true}).click();
    const visible = expiring.getByRole("heading",{name:"Choose the cover"});
    await visible.waitFor();
    const outside = expiring.getByRole("button", {name:/Archived print reference/});
    await outside.waitFor();
    await expiring.getByLabel("Reply draft").fill("Retain this while a sibling expires.");
    const setDeadline = async (id: string, when: Date) => db.transaction(async tx => {
      await tx.exec("SET LOCAL ROLE NONE");
      await tx.query("UPDATE messages SET retention_until=$1 WHERE id=$2", [when.toISOString(), id]);
    });
    await setDeadline(olderSibling, new Date(0));
    const refreshed = () => expiring.waitForResponse(r =>
      r.url().endsWith("/v1/messages/list") && r.request().postDataJSON().receivedRange, { timeout: 5000 });
    const afterSibling = refreshed();
    await expiring.clock.fastForward(41000);
    await afterSibling;
    await visible.waitFor();
    await outside.waitFor({ state: "hidden" });
    assert.equal(await expiring.getByLabel("Reply draft").inputValue(), "Retain this while a sibling expires.");
    // The message version stays unchanged when a policy edit shortens its lifetime.
    await setDeadline(fixture.receipt, new Date(deadline));
    await expiring.getByRole("button", { name: "Full message" }).click();
    await expiring.getByRole("button", { name: "Hide message" }).waitFor();
    await expiring.getByLabel("Reply draft").focus();
    await db.transaction(async tx => {
      await tx.exec("SET LOCAL ROLE NONE");
      await tx.query("UPDATE messages SET retention_until=statement_timestamp() WHERE id=$1", [fixture.receipt]);
    });
    const reloaded = refreshed();
    await expiring.clock.fastForward(50000);
    await reloaded;
    await visible.waitFor({state:"hidden"});
    assert.equal(await expiring.getByLabel("Reply draft").count(),0);
  } finally {
    await expiring.close();
    await db.transaction(async tx => {
      await tx.exec("SET LOCAL ROLE NONE");
      await tx.query("UPDATE messages SET retention_until=NULL WHERE id IN ($1,$2)", [fixture.receipt,olderSibling]);
    });
  }
  // Keep the real gateway cards unchanged and replace only the saved thread
  // assessment. Its condition can change independently of the card and title.
  const assessed = await browser.newPage();
  await assessed.clock.setFixedTime(reviewTime);
  let condition = "Before the first printing.";
  let secondPassage = "Check the paper stock.";
  let previewUnavailable = true;
  await assessed.route("**/review/session", route => route.fulfill({json:{workspace:true,credential:token}}));
  await assessed.route("**/api/workspace/actions", route => {
    const body = route.request().postDataJSON();
    if (body.action === "message.preview") {
      if (previewUnavailable) return route.fulfill({status:503,json:{}});
      return route.fulfill({json:{subject:primary.subject, sender:"Studio", text:"A\n> B\n".repeat(10_000) + "C"}});
    }
    assert.equal(body.action,"thread.reviews");
    const requests = [
      {kind:"decision", headline:"Approve the cover", messageId:fixture.receipt, condition, field:"Message", passage:primary.body},
      {kind:"action", headline:"Check paper stock", messageId:fixture.receipt, condition:"", field:"Message", passage:secondPassage},
    ];
    const result = {complete:true, members:[fixture.receipt,fixture.other], requests};
    return route.fulfill({json:condition && body.threadIds.includes(fixture.thread)
      ? [{threadId:fixture.thread, version:"fixture-thread", result}] : []});
  });
  await assessed.goto(base + "/review/");
  const assessedRows = assessed.locator('#rows[aria-busy="false"]');
  await assessedRows.getByRole("button",{name:/Approve the cover/}).click();
  const preview = assessed.getByRole("region",{name:"Original message preview"});
  await preview.getByText("The original is temporarily unavailable.").waitFor({timeout:5000});
  previewUnavailable = false;
  await preview.getByRole("button",{name:"Retry preview"}).click();
  await preview.getByText(/too complex to preview/).waitFor({timeout:5000});
  await preview.getByText(primary.body,{exact:true}).waitFor({timeout:5000});
  assert.equal(await preview.getByRole("button",{name:"Retry preview"}).count(),0);
  await assessed.getByText("From Studio",{exact:true}).waitFor({timeout:5000});
  const applies = assessed.locator("#reader .ask-condition dd");
  await applies.filter({hasText:condition}).waitFor({timeout:5000});
  const assessedDraft = assessed.getByLabel("Reply draft");
  await assessedDraft.fill("Keep my draft.");
  const originalEditor = await assessedDraft.elementHandle();
  const refreshAssessment = async () => {
    await assessed.locator("#refresh").click();
    await assessedRows.waitFor({state:"attached"});
  };
  await refreshAssessment();
  assert.ok(await originalEditor!.evaluate(editor => editor.isConnected));
  await originalEditor!.dispose();
  condition = "After checking the revised proof.";
  await refreshAssessment();
  await applies.filter({hasText:condition}).waitFor({timeout:5000});
  assert.equal(await assessedDraft.inputValue(),"Keep my draft.");
  secondPassage = "Check the paper stock against the proof.";
  await refreshAssessment();
  await assessed.locator("#reader blockquote").filter({hasText:secondPassage}).waitFor({timeout:5000});
  condition = "";
  await refreshAssessment();
  await assessed.locator("#reader .source-subject").filter({hasText:primary.subject}).waitFor();
  await applies.filter({hasText:"After checking the revised proof."}).waitFor({state:"hidden",timeout:5000});
  // Let the chronological lookup publish a ready assessment while the older
  // bookmark lookup is in flight. Keep pagination open until both replies arrive.
  condition = "Ready for the printer.";
  const warmStarted = Promise.withResolvers<void>(), releaseWarm = Promise.withResolvers<void>();
  const lastPageStarted = Promise.withResolvers<void>(), finishListing = Promise.withResolvers<void>();
  const pendingThread = [{threadId:fixture.thread,version:"fixture-thread",result:{pending:true}}];
  let holdWarm = true;
  await assessed.route("**/api/workspace/actions", async route => {
    const body = route.request().postDataJSON();
    if (!holdWarm || body.action !== "thread.reviews") return route.fallback();
    holdWarm = false;
    warmStarted.resolve();
    await releaseWarm.promise;
    await route.fulfill({headers:{"x-fixture-snapshot":"bookmark"},json:pendingThread});
  });
  await assessed.route("**/v1/messages/list", async route => {
    const body = route.request().postDataJSON();
    if (!body.receivedRange) return route.continue();
    if (body.cursor) { lastPageStarted.resolve(); await finishListing.promise; }
    else await warmStarted.promise;
    await route.continue({postData:JSON.stringify({...body,limit:33})});
  });
  try {
    await assessed.reload();
    await lastPageStarted.promise;
    await applies.filter({hasText:condition}).waitFor({timeout:5000});
    const warmResponse = assessed.waitForResponse(r => r.headers()["x-fixture-snapshot"] === "bookmark");
    releaseWarm.resolve();
    await (await warmResponse).finished();
  } finally { releaseWarm.resolve(); finishListing.resolve(); }
  await assessedRows.waitFor({state:"attached"});
  await assessedRows.getByRole("button",{name:/Approve the cover/}).waitFor({timeout:5000});
  await applies.filter({hasText:condition}).waitFor({timeout:5000});
  // A ready bookmark result also survives a pending chronological response
  // for the same fingerprint.
  const releaseChronology = Promise.withResolvers<void>();
  let chronologicallyPending = false, sentPending = false;
  await assessed.route("**/v1/messages/list", async route => {
    if (route.request().postDataJSON().receivedRange) await releaseChronology.promise;
    await route.fallback();
  });
  await assessed.route("**/api/workspace/actions", route => {
    if (!chronologicallyPending || route.request().postDataJSON().action !== "thread.reviews") return route.fallback();
    sentPending = true;
    return route.fulfill({json:pendingThread});
  });
  try {
    await assessed.reload();
    await applies.filter({hasText:condition}).waitFor({timeout:5000});
    chronologicallyPending = true;
  } finally { releaseChronology.resolve(); }
  await assessedRows.waitFor({state:"attached"});
  assert.ok(sentPending);
  await applies.filter({hasText:condition}).waitFor({timeout:5000});
  await assessed.close();
  // Replay two individual review cards for the same underlying email. This
  // exercises the per-message fallback through the actual header, tab and row.
  const copies = await browser.newPage();
  await copies.clock.setFixedTime(reviewTime);
  const laterCards = Promise.withResolvers<void>();
  await copies.route("**/v1/messages/list", route => {
    const args = route.request().postDataJSON();
    return args.thread ? route.continue() : route.continue({postData:JSON.stringify({...args, limit:1})});
  });
  await copies.route("**/v1/review/cards", async route => {
    if (route.request().postDataJSON()[0].messageId !== fixture.other) await laterCards.promise;
    const response = await route.fetch();
    const cards = await response.json() as {messageId:string;subject:string;review:object}[];
    for (const card of cards.filter(c => c.messageId === fixture.receipt || c.messageId === fixture.other)) {
      card.subject = primary.subject;
      card.review = {version:4,kind:card.messageId === fixture.other ? "reply" : "decision",field:"Message",passage:primary.body,deadline:"",clipped:false,
        hint:"",headline:"Approve the cover",copyFingerprint:"fictional-identical-copies"};
    }
    for (const card of cards) {
      if (card.subject === "Studio note 1") card.review = { ...card.review, clipped: true, inputLimit: "source" };
      if (card.subject === "Studio note 2") card.review = { ...card.review, clipped: true, inputLimit: "provider" };
      if (card.subject === "Studio note 3") card.review = { ...card.review, clipped: true };
    }
    await route.fulfill({response,json:cards});
  });
  await copies.goto(base + "/review/");
  await copies.getByLabel("Review credential").fill(token);
  await copies.getByRole("button",{name:"Open Action Items",exact:true}).click();
  // The newer copy appears first. Its conversation button keeps focus when the
  // older source becomes the representative and supplies a different icon.
  const copyRow = copies.locator("#rows .row");
  let rowIdentity;
  try {
    await copyRow.focus();
    assert.equal(await copyRow.getAttribute("data-key"), fixture.account + "/" + fixture.other);
    rowIdentity = await copyRow.evaluateHandle(row => ({row, use:row.querySelector("use")!}));
    assert.match(await rowIdentity.evaluate(({use}) => use.getAttribute("href")!), /#reply$/);
  } finally {
    laterCards.resolve();
  }
  await copies.locator("#summary:not([data-loading])").filter({hasText: /1 open request/}).waitFor();
  const limits = copies.locator("#progress");
  await limits.filter({hasText: "1 older review has limited detail"}).waitFor();
  assert.match(await limits.innerText(), /HTML processing limit for 1 message/);
  assert.match(await limits.innerText(), /provider rejected the request size for 1 message/);
  await copies.getByRole("button",{name:"Attention 1",exact:true}).waitFor();
  assert.match(await copies.locator("#summary").innerText(), /1 open request\b/);
  assert.equal(await copies.locator("#rows .row-members").innerText(), "2 messages · 1 open request");
  assert.equal(await rowIdentity.evaluate(({row, use}) =>
    document.activeElement === row && row.querySelector("use") === use && use.getAttribute("href")?.endsWith("#list-checks")), true);
  const opened = copies.waitForRequest(request => new URL(request.url()).pathname.endsWith("/messages/" + fixture.receipt));
  await copyRow.press("Enter");
  await opened;
  await rowIdentity.dispose();
  await copies.close();
  const tomorrow = await context.newPage();
  await tomorrow.clock.setFixedTime(new Date(+reviewTime + 8 * 86400000));
  await tomorrow.goto(base + "/review/");
  await tomorrow.getByLabel("Review credential").fill(token);
  await tomorrow.getByRole("button",{name:"Open Action Items",exact:true}).click();
  await tomorrow.getByRole("button",{name:/Decision.*Choose the cover/}).waitFor();
  await tomorrow.clock.setFixedTime(reviewTime);
  await tomorrow.close();
  await page.bringToFront();
  await ready();
  assert.ok(restarted);
  assert.ok(listingArgs.some((a) => a.cursor));
  assert.ok(
    await page.getByRole("button", { name: "All mail 34" }).isVisible(),
  );
  assert.ok(
    await page.getByRole("button", { name: "Attention 1" }).isVisible(),
  );
  const secondTab = await context.newPage();
  await secondTab.clock.setFixedTime(reviewTime);
  await secondTab.goto(base + "/review/");
  await secondTab.getByLabel("Review credential").fill(token);
  await secondTab.getByRole("button",{name:"Open Action Items",exact:true}).click();
  await secondTab.getByRole("button",{name:"Mark done",exact:true}).waitFor();
  await page.bringToFront();
  await page.getByRole("button", {name:"All mail 34"}).click();
  await page.locator("#rows .row").filter({hasText:"2 messages"}).click();
  const timeline = page.locator("#reader .conversation-panel");
  await timeline.getByRole("button",{name:/Choose the cover/}).click();
  const pinnedDraft = page.getByLabel("Reply draft");
  await pinnedDraft.fill("Cross-tab draft.");
  const pinnedEditor = await pinnedDraft.elementHandle();
  await secondTab.getByRole("button",{name:"Mark done",exact:true}).click();
  await secondTab.getByText("Marked done.",{exact:true}).waitFor();
  const listingStarted = Promise.withResolvers<void>(), delayedListing = Promise.withResolvers<void>();
  const listPattern = "**/v1/messages/list";
  const holdChronology = async (route: import("playwright").Route) => {
    if (route.request().postDataJSON().receivedRange) {
      listingStarted.resolve();
      await delayedListing.promise;
    }
    await route.fallback();
  };
  await page.route(listPattern, holdChronology);
  const member = timeline.getByRole("button",{name:/Choose the cover/}).locator("small");
  try {
    await page.locator("#refresh").click();
    await listingStarted.promise;
    await member.waitFor();
    assert.doesNotMatch(await member.innerText(), /Completed/);
  } finally { delayedListing.resolve(); }
  await page.unroute(listPattern, holdChronology);
  await page.locator("#reader .reader-top").getByText("Completed",{exact:true}).waitFor();
  await member.filter({hasText:"Selected · Completed"}).waitFor();
  await page.getByRole("button",{name:"Reopen",exact:true}).waitFor();
  assert.equal(await pinnedDraft.inputValue(),"Cross-tab draft.");
  assert.ok(await pinnedEditor!.evaluate(node => node.isConnected));
  await secondTab.getByRole("button",{name:"Reviewed 1"}).click();
  // This time the conversation itself discovers a changed source. Keep the
  // saved disposition, but never show the previous version's text or draft.
  const sourcePattern = "**/messages/" + fixture.receipt + "?*";
  const withoutCacheKey = async (route: import("playwright").Route) => {
    if (!route.request().postDataJSON().thread) return route.fallback();
    const response = await route.fetch(), list = await response.json();
    for (const ref of list.messages) if (ref.messageId === fixture.receipt) delete ref.cacheKey;
    await route.fulfill({ response, json: list });
  };
  await secondTab.getByLabel("Reply draft").fill("Old version only");
  await secondTab.getByRole("button",{name:"Full message"}).click();
  await secondTab.getByRole("button",{name:"Hide message"}).waitFor();
  await secondTab.route(listPattern, withoutCacheKey);
  const revisedSubject = "A replacement cover";
  await secondTab.route(sourcePattern, async route => {
    const response = await route.fetch();
    await route.fulfill({response,json:{...await response.json(),sourceVersion:"replacement",subject:revisedSubject}});
  });
  await secondTab.getByRole("button",{name:"Refresh",exact:true}).click();
  const changed = secondTab.getByRole("region",{name:"Conversation",exact:true});
  await changed.getByRole("button",{name:/A replacement cover.*Completed/}).waitFor({timeout:5000});
  await secondTab.getByRole("heading",{name:revisedSubject,exact:true}).waitFor({timeout:5000});
  assert.notEqual(await secondTab.getByLabel("Reply draft").inputValue(),"Old version only");
  assert.equal(await secondTab.getByRole("button",{name:"Hide message"}).count(),0);
  await secondTab.getByRole("button",{name:"Reopen",exact:true}).click();
  await secondTab.getByText("Item reopened.",{exact:true}).waitFor();
  await secondTab.close();
  await page.bringToFront();
  await page.clock.setFixedTime(new Date(+reviewTime + 8 * 86400000));
  await page.locator("#refresh").click();
  await page.getByRole("button",{name:"Attention 1",exact:true}).waitFor();
  await selected();
  await page.getByRole("button",{name:"Mark done",exact:true}).waitFor();
  await member.waitFor();
  assert.doesNotMatch(await member.innerText(),/Completed/);
  assert.ok(await pinnedEditor!.evaluate(node => node.isConnected));
  await pinnedEditor!.dispose();
  await page.getByRole("button",{name:"Attention 1",exact:true}).click();
  await page.clock.setFixedTime(reviewTime);
  await page.locator("#refresh").click();
  await ready();
  await timeline.getByRole("button", {name:/Archived print reference/}).click();
  await page.getByRole("heading", {name:"Archived print reference",exact:true}).waitFor();
  await db.transaction(async tx => {
    await tx.exec("SET LOCAL ROLE gateway_writer");
    await tx.query("DELETE FROM members WHERE message_id=$1", [olderSibling]);
  });
  await page.locator("#refresh").click();
  await selected();
  await timeline.getByRole("button", {name:/Earlier cover details/}).waitFor();
  assert.doesNotMatch(await page.locator("#reader").innerText(), /Archived print reference|blue ink/);

  const pending = Promise.withResolvers<void>(), releaseOpening = Promise.withResolvers<void>();
  let holdOpening = true;
  await page.route(sourcePattern,async route => {
    if (holdOpening) {
      holdOpening = false;
      pending.resolve();
      await releaseOpening.promise;
    }
    await route.continue();
  });
  try {
    await page.locator("#rows").getByRole("button",{name:/Choose the cover/}).click();
    await pending.promise;
    await page.getByRole("heading",{name:"Opening message"}).waitFor();
    await page.locator("#refresh").click();
    await selected();
  } finally { releaseOpening.resolve(); }
  await page.unroute(sourcePattern);
  await timeline.getByRole("button", {name:/Earlier cover details/}).click();
  await page.getByRole("heading", {name:"Earlier cover details",exact:true}).waitFor();
  assert.doesNotMatch(await timeline.innerText(), /Invisible reply|Withheld fixture/);
  await page.getByRole("button", {name:"Mark done",exact:true}).click();
  await page.getByRole("button", {name:"Reviewed 1",exact:true}).click();
  await page.getByRole("button", {name:"Reopen",exact:true}).click();
  await page.getByRole("button", {name:"Attention 1",exact:true}).click();
  await selected();
  await page.getByRole("button", { name: "Full message" }).click();
  await page.getByRole("button", { name: "Hide message" }).click();
  const edit = "I will check the print proof. Private note " + draftMarker;
  await page.getByLabel("Reply draft").fill(edit);
  await page.getByRole("button", { name: "Copy reply" }).click();
  await page.getByText("Reply copied. Your follow-up stays open.").waitFor();
  assert.equal(await page.evaluate(() => navigator.clipboard.readText()), edit);
  const persisted = await context.storageState({ indexedDB: true });
  assert.equal(JSON.stringify(persisted).includes(draftMarker), false);
  assert.equal(await page.evaluate(marker => JSON.stringify(sessionStorage).includes(marker), draftMarker), false);
  await page.getByRole("button", { name: "Mark done" }).click();
  await page.getByRole("button", { name: "Reviewed 1" }).click();
  await page.getByRole("button", { name: "Reopen" }).waitFor();
  assert.equal(await page.getByLabel("Reply draft").inputValue(), edit);
  await page.getByRole("button", { name: "Reopen" }).click();
  await page.getByRole("button", { name: "Attention 1" }).click();
  await selected();
  await page.getByRole("button", { name: "Dismiss", exact: true }).click();
  await page.getByRole("button", { name: "Reviewed 1" }).click();
  await page.getByRole("button", { name: "Reopen" }).click();
  await page.getByRole("button", { name: "Attention 1" }).click();
  await selected();
  await page
    .getByRole("button", { name: "Remove from Attention", exact: true })
    .click();
  await page.getByRole("button", { name: "Attention 0" }).waitFor();
  await page.getByRole("button", { name: "All mail 34" }).click();
  await page.getByRole("button", { name: /No action needed.*Council releases/ }).waitFor();
  await page.getByRole("button", { name: /Marketing.*weekend offer/ }).click();
  assert.equal(await page.getByText(/Timing in source/).count(), 0);
  await page.locator("#rows .row").filter({hasText:"2 messages"}).click();
  await timeline.getByRole("button", {name:/Choose the cover/}).click();
  await page
    .getByRole("button", { name: "Add to Attention", exact: true })
    .click();
  await page.getByRole("button", { name: "Attention 1" }).click();
  await selected();
  await page.getByRole("button", { name: /Decision.*Choose the cover/ }).waitFor();
  await page.getByLabel("Mailbox scope").selectOption(fixture.account);
  await ready();
  await selected();
  assert.ok(listingArgs.some((a) => Array.isArray(a.accountIds)));
  await page.setViewportSize({ width: 390, height: 844 });
  await page.locator("#rows").getByRole("button", { name: /Choose the cover/ }).click();
  await selected();
  assert.ok(!(await page.locator("#queue").isVisible()));
  assert.ok(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= innerWidth,
    ),
  );
  await page.getByRole("button", { name: "Back to messages", exact: true }).click();
  assert.ok(
    await page.getByRole("heading", { name: "Conversations", exact: true }).isVisible(),
  );
  await page.locator("#rows").getByRole("button", { name: /Choose the cover/ }).click();
  await selected();
  // Hold a real conversation response across a source replacement and a new label edit.
  const oldRead = Promise.withResolvers<void>(), deliver = Promise.withResolvers<void>();
  let captured = false;
  await page.route(listPattern, withoutCacheKey);
  await page.route(sourcePattern, async route => {
    if (captured || route.request().headers()["x-semality-queue-cache"] === "1") return route.continue();
    captured = true;
    const response = await route.fetch();
    oldRead.resolve();
    await deliver.promise;
    await route.fulfill({ response });
  });
  t.after(() => deliver.resolve());
  await page.locator("#refresh").click();
  await ready();
  await oldRead.promise;
  await page.unroute(listPattern, withoutCacheKey);
  const localLabels = page.getByRole("button", { name: "Edit labels", exact: true });
  await localLabels.click();
  await page.getByRole("combobox", { name: "Topic" }).selectOption("development");
  await page.getByRole("button", { name: "Apply labels" }).click();
  await page.getByText("Edited in this tab · Software development").waitFor();
  assert.ok(await localLabels.evaluate(el => el.matches(":focus")));
  const replacement = encrypt(
    key,
    [fixture.tenant, fixture.account, fixture.receipt, 1].join("/"),
    {
      redacted: true,
      subject: "Choose the revised cover",
      body: "Could you approve the new cover by Monday?",
    },
  );
  await db.transaction(async (tx) => {
    await tx.exec("SET LOCAL ROLE gateway_writer");
    await tx.query("UPDATE messages SET payload=$1 WHERE id=$2", [
      replacement,
      fixture.receipt,
    ]);
  });
  await db.exec("RESET ROLE; SET ROLE gateway_writer");
  assert.equal(await runtime.runPromise(processIndexedAttention), "classified");
  await db.exec("RESET ROLE; SET ROLE gateway_api");
  await page.getByRole("button", { name: "Copy reply" }).click();
  await page
    .getByText("The source changed. Review the updated passage.")
    .waitFor();
  assert.notEqual(await page.getByLabel("Reply draft").inputValue(), edit);
  assert.equal(await page.getByText(/Edited in this tab/).count(), 0);
  await localLabels.click();
  const topic = page.getByRole("combobox", { name: "Topic" });
  const attention = page.getByRole("combobox", { name: "Attention" });
  await topic.selectOption("invoice");
  await attention.selectOption("action");
  await page.getByRole("button", { name: "Apply labels" }).click();
  await page.getByText("Edited in this tab · Invoice").waitFor();
  deliver.resolve();
  await timeline.getByText(/2 available messages/).waitFor();
  await page.unroute(sourcePattern);
  await localLabels.click();
  assert.equal(await topic.inputValue(), "invoice");
  assert.equal(await attention.inputValue(), "action");
  await page.keyboard.press("Escape");
  await timeline.getByRole("button", { name: /Choose the revised cover/ }).waitFor();

  const allowReads = (enabled: boolean) => db.transaction(async (tx) => {
    await tx.exec("SET LOCAL ROLE gateway_writer");
    await tx.query("UPDATE access_grants SET read_messages=$1 WHERE principal_id=$2", [enabled, fixture.principal]);
  });
  const blocked = "Do not copy this private edit " + draftMarker;
  await page.getByLabel("Reply draft").fill(blocked);
  await page.route(sourcePattern, async route => {
    await allowReads(false);
    await route.continue();
  }, { times: 1 });
  await page.getByRole("button", { name: "Copy reply" }).click();
  await page.getByRole("heading", { name: "Review incomplete" }).waitFor();
  assert.equal(await page.getByLabel("Reply draft").count(), 0);
  assert.equal(await page.evaluate(() => navigator.clipboard.readText()), edit);
  await allowReads(true);
  await page.locator("#refresh").click();
  await ready();
  await page.locator(`#rows .row[data-key="${fixture.account}/${fixture.receipt}"]`).click();
  await page.getByLabel("Reply draft").waitFor();
  assert.notEqual(await page.getByLabel("Reply draft").inputValue(), blocked);
  assert.equal(JSON.stringify(await context.storageState({ indexedDB: true })).includes(draftMarker), false);
  await localLabels.click();
  assert.equal(await page.getByRole("combobox", { name: "Topic" }).inputValue(), "");
  await page.getByRole("combobox", { name: "Topic" }).selectOption("travel");
  await allowReads(false);
  await page.getByRole("button", { name: "Apply labels" }).click();
  await page.getByRole("heading", { name: "Review incomplete" }).waitFor();
  assert.equal(await page.getByText(/Edited in this tab/).count(), 0);
  assert.equal(await page.getByLabel("Reply draft").count(), 0);
  assert.doesNotMatch(
    await page.locator("main").innerText(),
    /Choose the cover/,
  );
  await db.transaction(async (tx) => {
    await tx.exec("SET LOCAL ROLE gateway_writer");
    await tx.query("DELETE FROM members WHERE tenant_id=$1", [fixture.tenant]);
  });
  await page.getByRole("button", { name: "Refresh", exact: true }).click();
  await ready();
  await page.getByRole("heading", { name: "No requests surfaced" }).waitFor();
  await page.getByRole("button", { name: "All mail 0", exact: true }).click();
  await page.getByRole("heading", { name: "No mail in this window" }).waitFor();
  assert.equal(await page.getByText("Loading action items…", { exact: true }).count(), 0);
  await db.transaction(async (tx) => {
    await tx.exec("SET LOCAL ROLE gateway_writer");
    await tx.query("UPDATE accounts SET synced_at=NULL WHERE id=$1", [
      fixture.account,
    ]);
  });
  await page.getByRole("button", { name: "Refresh", exact: true }).click();
  await page.getByRole("heading", { name: "Review incomplete" }).waitFor();
  assert.ok(
    await page.getByRole("button", { name: /Partial coverage/ }).isVisible(),
  );
  await page.getByRole("button", { name: "Local workspace" }).click();
  await page.getByRole("button", { name: "Lock Action Items" }).click();
  assert.ok(await page.getByLabel("Review credential").isVisible());
  assert.equal(
    await page.evaluate(() => localStorage.length + sessionStorage.length),
    0,
  );
  assert.deepEqual(external, []);
  assert.equal(draftDisclosed, false, "Draft edit appeared in a browser request or console message");
  assert.deepEqual(jsErrors, []);
  assert.ok(
    sourceReads.length > 0 &&
      sourceReads.every((q) => q === "?projection=redacted"),
  );
});
