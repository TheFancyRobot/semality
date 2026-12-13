import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { CompactEncrypt, importJWK } from "jose";
import { createServer } from "node:http";
import { test } from "node:test";
import { chromium, firefox, webkit } from "playwright";
import { serveReview } from "../src/review-assets.ts";
import { sealHybridRecord } from "../src/review-hpke.ts";
import type { AddressInfo } from "node:net";

const types = ["semality-review-v1", "semality-review-labels-v1", "semality-thread-review-v1", "semality-report-v1"];

for (const browserType of [chromium, firefox, webkit]) {
  test(`a fresh ${browserType.name()} profile opens all four hybrid review types`, async (t) => {
    const server = createServer(async (req, res) => {
      if (req.url === "/") {
        res.writeHead(200, { "content-type": "text/html", "content-security-policy": "default-src 'self'; script-src 'self'" }).end("<!doctype html><title>Reviews</title>");
      } else if (!await serveReview(req.url!, res)) res.writeHead(404).end();
    });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    t.after(() => server.close());
    const origin = "http://127.0.0.1:" + (server.address() as AddressInfo).port;
    const browser = await browserType.launch();
    t.after(() => browser.close());
    const first = await browser.newContext();
    const page = await first.newPage();
    await page.goto(origin);
    // Supply the same synthetic vault root to two clean contexts. The OPAQUE
    // tests exercise acquiring that root through registration and sign-in.
    const secret = [...randomBytes(32)];
    const card = await page.evaluate(async (bytes) => {
      const url = "/review/hybrid.js";
      const { createHybridRecipient } = await import(url);
      const key = await crypto.subtle.importKey("raw", new Uint8Array(bytes), "AES-GCM", false, ["encrypt","decrypt"]);
      const recipient = await createHybridRecipient(key, "tenant", "reader");
      recipient.clear();
      return recipient.card;
    }, secret);
    await first.close();
    const publicKey = Buffer.from(card.publicKey, "base64url");
    assert.equal(publicKey.length, 1216);
    assert.equal(card.keyId, "pq1-" + createHash("sha256").update(publicKey).digest("base64url"));
    const envelopes = await Promise.all(types.map((type, index) => sealHybridRecord(card.keyId,
      publicKey, "tenant", "reader", "mailbox", "object", type, { index })));
    const second = await browser.newContext({ viewport:{width:390,height:844} });
    const fresh = await second.newPage();
    await fresh.goto(origin);
    const archiveKeys = await fresh.evaluateHandle(async () => crypto.subtle.generateKey(
      {name:"RSA-OAEP", hash:"SHA-256", modulusLength:3072, publicExponent:Uint8Array.of(1,0,1)},
      false, ["encrypt","decrypt"]));
    const publicJwk = await archiveKeys.evaluate(keys => crypto.subtle.exportKey("jwk",keys.publicKey));
    const archivePublicKey = await importJWK(publicJwk,"RSA-OAEP-256");
    const archives = await Promise.all(types.map(async (type,index) => {
      const ticket = randomBytes(32).toString("base64url");
      const jwe = await new CompactEncrypt(Buffer.from(JSON.stringify({index})))
        .setProtectedHeader({alg:"RSA-OAEP-256",enc:"A256GCM",typ:type,kid:"fixture-archive",rid:"tenant/reader/mailbox/object"})
        .encrypt(archivePublicKey);
      const wrap = (inner:string) => sealHybridRecord(card.keyId,publicKey,"tenant","reader","mailbox","object",
        type+"/archive-v1",{jwe:inner,ticket},"srev2a");
      const parts = jwe.split(".");
      const tag = Buffer.from(parts[4],"base64url");
      tag[0] ^= 1;
      parts[4] = tag.toString("base64url");
      return {type,box:await wrap(jwe),damaged:await wrap(parts.join(".")),
        proof:createHash("sha256").update(ticket).update("\0").update(jwe).digest("hex")};
    }));
    const result = await fresh.evaluate(async ({ card, secret, envelopes, archives, archiveKeys }) => {
      const module = "/review/hybrid.js", keyring = "/review/keyring.js";
      const { restoreHybridRecipient, confirmArchive, InvalidArchivedReview } = await import(module);
      const { openReview, openThreadReview, openTaskReport } = await import(keyring);
      const vaultKey = await crypto.subtle.importKey("raw", new Uint8Array(secret), "AES-GCM", false, ["decrypt"]);
      const hybrid = await restoreHybridRecipient(vaultKey, "tenant", "reader", card);
      const vault = { tenant:"tenant", recipient:"reader", hybrid };
      const rsa = await crypto.subtle.generateKey({name:"RSA-OAEP",hash:"SHA-256",modulusLength:3072,publicExponent:Uint8Array.of(1,0,1)},false,["encrypt","decrypt"]);
      const profile = {key:{publicKey:await crypto.subtle.exportKey("jwk",rsa.publicKey)}};
      const followupUrl = "/review/follow-ups.js", {openFollowUps} = await import(followupUrl);
      const oldVault = {tenant:vault.tenant,recipient:vault.recipient,keyId:"fixture-rsa",key:rsa.privateKey};
      const oldStore = await openFollowUps("",profile,oldVault);
      const bookmark = {accountId:"mailbox",messageId:"subject",threadId:"thread",receivedAt:"2026-12-01"};
      await oldStore.save(bookmark,"later");
      const newStore = await openFollowUps("",profile,{...oldVault,hybrid,hybridActive:true});
      const original = await oldStore.records();
      const upgraded = await newStore.records(true);
      const reloaded = await newStore.records();
      const oldRead = await Promise.allSettled([oldStore.records()]);
      const legacyBookmark = { ...bookmark, messageId: "legacy-only" };
      await oldStore.save(legacyBookmark,"later");
      const mixed = await oldStore.records();
      if (mixed.length !== 1 || mixed[0].ref.messageId !== "legacy-only") throw Error("Legacy follow-up unavailable");
      const localMigration = JSON.stringify(original)===JSON.stringify(upgraded) && JSON.stringify(reloaded)===JSON.stringify(original) && oldRead[0].status==="rejected";
      const ref = { accountId:"mailbox", messageId:"object", threadId:"object" };
      const mail = await openReview(vault, ref, envelopes[0], envelopes[1]);
      const thread = await openThreadReview(vault, ref, envelopes[2]);
      const report = await openTaskReport(vault, { accountId:"mailbox", reportId:"object", envelope:envelopes[3] });
      const archiveVault = {...vault, keyId:"fixture-archive", key:archiveKeys.privateKey};
      const archiveMail = await openReview(archiveVault,ref,archives[0].box,archives[1].box);
      const archiveThread = await openThreadReview(archiveVault,ref,archives[2].box);
      const archiveReport = await openTaskReport(archiveVault,{accountId:"mailbox",reportId:"object",envelope:archives[3].box});
      for (const item of archives) {
        const stage = {account:"mailbox",object:"object",type:item.type,envelope:item.box};
        if (await confirmArchive(archiveVault,stage) !== item.proof) throw Error("Incorrect archive proof");
        try { await confirmArchive(archiveVault,{...stage,envelope:item.damaged}); }
        catch (error) { if (error instanceof InvalidArchivedReview) continue; throw error; }
        throw Error("Damaged archive accepted");
      }
      const archived = [archiveMail.index,archiveMail.humanLabels.index,archiveThread.index,archiveReport.index];
      const failures = await Promise.allSettled([
        openReview(vault, {...ref, messageId:"other"}, envelopes[0]),
        openReview(vault, ref, envelopes[2]),
        restoreHybridRecipient(vaultKey, "another-tenant", "reader", card),
        openTaskReport(vault, { accountId:"mailbox", reportId:"object", envelope:envelopes[3].slice(0, -7) }),
      ]);
      const start = performance.now();
      const group = await Promise.all(Array.from({length:25},()=>openReview(vault,ref,envelopes[0],envelopes[1])));
      const list = document.createElement("ul");
      for (const row of group) { const entry = document.createElement("li"); entry.textContent=String(row.index); list.appendChild(entry); }
      document.body.appendChild(list);
      await new Promise(requestAnimationFrame);
      const milliseconds = Math.ceil(performance.now()-start);
      const pendingOpen = openReview(vault,ref,envelopes[0],envelopes[1]);
      hybrid.clear();
      const [cancelled] = await Promise.allSettled([pendingOpen]);
      if (cancelled.status !== "rejected") throw Error("A locked recipient released a review");
      return { archived, localMigration, rows:list.childElementCount,milliseconds,values:[mail.index,mail.humanLabels.index,thread.index,report.index], failures: failures.map(r => r.status) };
    }, { card, secret, envelopes, archives, archiveKeys });
    assert.ok(result.localMigration,"browser-local follow-ups survive verified conversion");
    assert.equal(result.rows,25);
    t.diagnostic("25 rendered synthetic message-and-label pairs at 390 × 844: "+result.milliseconds+" ms, warm worker");
    assert.deepEqual(result.archived,[0,1,2,3]);
    assert.deepEqual(result.values, [0, 1, 2, 3]);
    assert.ok(result.failures.every(s => s === "rejected"));
    await second.close();
  });
}
