import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { test } from "node:test";
import { chromium } from "playwright";
import { recoveryImportMap, serveReview } from "../src/review-assets.ts";

// Frozen at the commit identified in the fixture. Its wrapped recipient key
// came from createKey + wrapPrivateKey, the four JWEs from sealReview, and
// the IndexedDB entry from openFollowUps().save(). All data is fictional.
const fixture = JSON.parse(await readFile(new URL("../test/fixtures/legacy-review-v1.json", import.meta.url), "utf8"));
const browserPassphrase = "fictional legacy fixture only";
// Public BIP39 test vector for 32 zero bytes.
const recoveryPhrase = Array(23).fill("abandon").concat("art").join(" ");

test("historical reviews open in fresh browser profiles with the original owner keys", async (t) => {
  const server = createServer(async (req, res) => {
    if (req.url === "/fixture") {
      res.writeHead(200, { "content-type": "text/html" }).end(recoveryImportMap());
    } else if (!await serveReview(req.url, res)) {
      res.writeHead(404).end();
    }
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const url = "http://127.0.0.1:" + server.address().port + "/fixture";

  for (const route of ["standalone passphrase", "managed recovery"]) {
    await t.test(route, async () => {
      const context = await browser.newContext();
      try {
        const page = await context.newPage();
        await page.goto(url);
        if (route === "managed recovery") {
          const restored = await page.evaluate(async ({ profile, phrase }) => {
            const { rememberedKey, restoreKey } = await import("/review/device-key.js");
            const previous = await rememberedKey(profile);
            const { key, remembered } = await restoreKey(profile, phrase, "fixture.owner");
            return { previous: Boolean(previous), remembered, extractable: key.extractable };
          }, { profile: fixture.profile, phrase: recoveryPhrase });
          assert.deepEqual(restored, { previous: false, remembered: true, extractable: false });
          await page.reload();
        }

        const records = await page.evaluate(async ({ f, route, passphrase }) => {
          const { unlockKey, openReview, openThreadReview, openTaskReport } = await import("/review/keyring.js");
          const { rememberedKey } = await import("/review/device-key.js");
          const { openFollowUps } = await import("/review/follow-ups.js");
          const { profile, ref } = f;
          const vault = route === "managed recovery"
            ? { key: await rememberedKey(profile), tenant: profile.tenant, recipient: profile.recipient, keyId: profile.key.keyId }
            : await unlockKey(profile, passphrase);
          // Restore the captured v1 IndexedDB row exactly as a browser profile
          // backup would. Calling today's writer here could mask a format change.
          const db = await new Promise((resolve, reject) => {
            const req = indexedDB.open("semality-follow-ups", 1);
            req.onupgradeneeded = () => req.result.createObjectStore("items");
            req.onerror = () => reject(req.error);
            req.onsuccess = () => resolve(req.result);
          });
          try {
            await new Promise((resolve, reject) => {
              const tx = db.transaction("items", "readwrite");
              tx.objectStore("items").put(f.followUp.box, f.followUp.slot);
              tx.oncomplete = resolve;
              tx.onabort = () => reject(tx.error);
            });
          } finally {
            db.close();
          }
          const followUps = await openFollowUps("", profile, vault);
          return {
            message: await openReview(vault, ref, f.message, f.labels),
            thread: await openThreadReview(vault, ref, f.thread),
            report: await openTaskReport(vault, { accountId: ref.accountId, reportId: f.reportId, envelope: f.report }),
            followUps: await followUps.records(),
          };
        }, { f: fixture, route, passphrase: browserPassphrase });
        assert.equal(records.message.subject, "Fictional paper order");
        assert.equal(records.message.review.passage, "Please approve the paper order.");
        assert.equal(records.message.humanLabels.action, "approve");
        assert.equal(records.thread.passage, "The paper order awaits approval.");
        assert.deepEqual(records.report.reasons, ["Fictional missing invoice"]);
        assert.deepEqual(records.followUps, [{ ref: fixture.ref, status: "done" }]);
      } finally {
        await context.close();
      }
    });
  }

  await t.test("rejects a wrong key, recipient, type, report snapshot and recovery kit", async () => {
    const page = await browser.newPage();
    try {
      await page.goto(url);
      const failures = await page.evaluate(async ({ f, passphrase, phrase }) => {
        const { unlockKey, openReview, openTaskReport } = await import("/review/keyring.js");
        const { restoreKey } = await import("/review/device-key.js");
        const vault = await unlockKey(f.profile, passphrase);
        const wrongPair = await crypto.subtle.generateKey(
          { name: "RSA-OAEP", modulusLength: 3072, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
          false, ["decrypt", "encrypt"],
        );
        const attempts = {
          passphrase: unlockKey(f.profile, "a different fixture passphrase"),
          privateKey: openReview({ ...vault, key: wrongPair.privateKey }, f.ref, f.message),
          recipient: openReview({ ...vault, recipient: "different" }, f.ref, f.message),
          message: openReview(vault, { ...f.ref, messageId: "different" }, f.message),
          labelType: openReview(vault, f.ref, f.message, f.message),
          reportSnapshot: openTaskReport(vault, { accountId: f.ref.accountId, reportId: f.reportId + "0", envelope: f.report }),
          recoveryKit: restoreKey({ ...f.profile, kitVersion: "2" }, phrase, "fixture.owner"),
        };
        const results = await Promise.allSettled(Object.values(attempts));
        return Object.keys(attempts).filter((_, i) => results[i].status !== "rejected");
      }, { f: fixture, passphrase: browserPassphrase, phrase: recoveryPhrase });
      assert.deepEqual(failures, [], "unexpectedly accepted one or more invalid credentials or bindings");
    } finally {
      await page.close();
    }
  });
});
