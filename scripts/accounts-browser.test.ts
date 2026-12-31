import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer as createHttpServer, request } from "node:http";
import { createServer } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium, type Locator, type Page } from "playwright";
import { Effect } from "effect";
import { SqlClient } from "effect/sql";
import { openAccountsDemo } from "./accounts-demo.ts";
import * as identity from "../src/identity/store.ts";
import { activeRecipient, importRecipient, sealReview } from "../src/private-review.ts";
import { pack } from "../src/workspace/store.ts";

const PASSWORD = "correct horse battery staple";
const NEW_PASSWORD = "a completely different secret";
const SUBJECT = "Quarterly renewal invoice";
const BODY = "Please confirm the renewal terms before Friday.";
// The gate keeps both the sign-in form and the signup/reset forms mounted, so
// every gate interaction is scoped to the visible one.
const signin = (page: Page) => page.locator("#account-signin");
const gate = (page: Page) => page.locator("#gate-view");
const words = async (page: Page) =>
  (await page.locator("#signup-kit .words").innerText()).trim();
// Each list item renders as "<n>. <word>"; take the words in order.
const phraseFrom = (text: string) =>
  text
    .split("\n")
    .map((line) => line.replace(/^\d+\.\s*/, "").trim())
    .filter(Boolean)
    .join(" ");
const resetCode = async (page: Page) =>
  (await page.locator("#signup-kit .secret").first().innerText()).trim();
// Reads the 24-word phrase and the reset code exactly as the browser shows them.
async function captureKit(page: Page) {
  const phrase = phraseFrom(await words(page));
  const code = await resetCode(page);
  return { phrase, code };
}
async function signUp(page: Page, username: string, password = PASSWORD) {
  await signin(page).getByRole("button", { name: "Create account" }).click();
  const view = gate(page);
  await view.getByLabel("Username").fill(username);
  await view.getByLabel("Password", { exact: true }).fill(password);
  await view.getByLabel("Confirm password").fill(password);
  await view.getByRole("button", { name: "Continue", exact: true }).click();
  await page.locator("#signup-kit").waitFor();
  const kit = await captureKit(page);
  await page.getByRole("link", { name: "Download phrase" }).click();
  await view.getByLabel(/saved both separately/i).check();
  await view.getByRole("button", { name: "Create account" }).click();
  await page.getByRole("link", { name: "Overview", exact: true }).waitFor();
  return kit;
}
async function signIn(page: Page, username: string, password: string) {
  const form = signin(page);
  await form.getByLabel("Username").fill(username);
  await form.getByLabel("Password", { exact: true }).fill(password);
  await form.locator("#account-signin-button").click();
  const error = page.locator("#signin-error:not(:empty)");
  await Promise.race([
    page.locator("#shell").waitFor(),
    error.waitFor().then(async () => { throw Error(await error.innerText()); }),
  ]);
}
const storageEmpty = (page: Page) =>
  page.evaluate(() => localStorage.length + sessionStorage.length);

async function httpsProxy(t: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), "semality-https-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const keyPath = join(directory, "key.pem"), certPath = join(directory, "cert.pem");
  execFileSync("openssl", [
    "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1",
    "-subj", "/CN=127.0.0.1", "-addext", "subjectAltName=IP:127.0.0.1",
    "-keyout", keyPath, "-out", certPath,
  ], { stdio: "ignore" });
  const [key, cert] = await Promise.all([readFile(keyPath), readFile(certPath)]);
  let dashboardPort: number;
  const proxy = createServer({ key, cert }, (req, res) => {
    const upstream = request({
      hostname: "127.0.0.1", port: dashboardPort, method: req.method, path: req.url,
      headers: { ...req.headers, "x-real-ip": req.socket.remoteAddress, "x-forwarded-proto": "https" },
    }, (reply) => {
      res.writeHead(reply.statusCode!, reply.headers);
      reply.pipe(res);
    });
    upstream.on("error", () => res.writeHead(502).end());
    req.pipe(upstream);
  });
  proxy.listen(0, "127.0.0.1");
  await once(proxy, "listening");
  t.after(async () => {
    proxy.closeAllConnections();
    await new Promise<void>((resolve) => proxy.close(() => resolve()));
  });
  const address = proxy.address();
  assert.ok(address && typeof address !== "string");
  return { origin: `https://127.0.0.1:${address.port}`, forwardTo: (port: number) => { dashboardPort = port; } };
}

test("dashboard login and review gates work behind an HTTPS reverse proxy", { timeout: 60000 }, async (t) => {
  const { origin, forwardTo } = await httpsProxy(t);
  const demo = await openAccountsDemo({
    env: { DASHBOARD_ORIGIN: origin, DASHBOARD_TRUST_PROXY: "true" },
    mail: { provider: "gmail", messages: [{ id: "https-review", subject: SUBJECT, body: BODY, hours: 3 }] },
  });
  forwardTo(demo.port);
  t.after(demo.close);
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const context = await browser.newContext({ ignoreHTTPSErrors: true });
  const page = await context.newPage();
  const navigation = await page.goto(origin);
  assert.equal(navigation?.status(), 200, await navigation?.text());

  const username = "https.owner";
  const headers = { origin, "x-semality-workspace": "1", "content-type": "application/json; charset=utf-8" };
  const { user } = await page.evaluate(async ({ username, password, inviteToken }) => {
    const sdk = await import(String("/dashboard/account.js"));
    const { phrase, phraseDigest, resetCodeDigest } = await sdk.recoveryKitFor(username);
    return sdk.accountSignup({ username, password, inviteToken, phraseDigest, resetCodeDigest }, phrase);
  }, { username, password: PASSWORD, inviteToken: (await demo.mintBootstrap(username)).token });
  await context.clearCookies();
  const login = page.waitForResponse((response) => new URL(response.url()).pathname === "/api/account/login");
  assert.equal(await signin(page).getByRole("button", { name: /pre-migration/i }).count(), 0);
  await signIn(page, username, PASSWORD);
  const issued = (await (await login).headerValue("set-cookie")) ?? "";
  assert.match(issued, /^__Host-semality_session=[A-Za-z0-9_-]{43};/);
  for (const attribute of ["Path=/", "HttpOnly", "SameSite=Strict", "Max-Age=28800", "Secure"])
    assert.ok(issued.split("; ").includes(attribute), attribute);
  assert.doesNotMatch(issued, /; Domain=/i);
  await page.reload();
  await page.getByRole("link", { name: "Overview", exact: true }).waitFor();

  await demo.seedMailbox(user.id, "gmail", { indexed: true });
  const grant = await page.request.post(`${origin}/api/workspace/actions`, {
    headers, data: { action: "review.grant", providers: ["gmail"] },
  });
  assert.equal(grant.status(), 200, await grant.text());
  const post = (path: string, data: unknown, extra: Record<string, string> = {}) =>
    page.request.post(origin + path, { data, headers: { ...headers, ...extra } });
  const range = { start: new Date(Date.now() - 86400_000).toISOString(), end: new Date().toISOString() };
  const list = await post("/v1/messages/list", { receivedRange: range });
  assert.equal(list.status(), 200, await list.text());
  const { messages } = await list.json();
  assert.equal(messages.length, 1);
  const { accountId, messageId } = messages[0];
  const cards = await post("/v1/review/cards", [{ accountId, messageId }]);
  assert.equal(cards.status(), 200, await cards.text());
  assert.equal((await cards.json())[0].messageId, messageId);

  const detail = `/v1/accounts/${accountId}/messages/${messageId}`;
  const privateItem = `/v1/review/items/${accountId}/${messageId}`;
  const read = (path: string) => page.evaluate(async (url) => {
    const response = await fetch(url);
    return { status: response.status, data: await response.json() };
  }, path);
  const reviewSession = await read("/review/session");
  assert.equal(reviewSession.status, 200);
  assert.equal(reviewSession.data.sample, false);
  assert.equal(Object.hasOwn(reviewSession.data, "credential"), false);
  const redacted = await read(`${detail}?projection=redacted`);
  assert.equal(redacted.status, 200);
  assert.equal(redacted.data.provenance.projection, "redacted");
  assert.equal(redacted.data.body, BODY);
  const indexedAsPrivate = await read(privateItem);
  assert.equal(indexedAsPrivate.status, 404);
  assert.equal(indexedAsPrivate.data.code, "review_unavailable");
  for (const path of [detail, `${detail}?view=compact&projection=redacted`, `${privateItem}?view=compact`, "/v1/messages/list"]) {
    assert.deepEqual(await read(path), { status: 404, data: { code: "not_found" } });
  }
  const extraQuery = await post("/v1/messages/list?limit=10", { receivedRange: range });
  assert.deepEqual(await extraQuery.json(), { code: "not_found" });
  assert.equal(extraQuery.status(), 404);
  const wrongType = await post("/v1/messages/list", { receivedRange: range }, { "content-type": "application/json-seq" });
  assert.equal(wrongType.status(), 403);
  assert.deepEqual(await wrongType.json(), { code: "invalid_workspace_request" });
  const missingWriteHeader = await post("/v1/messages/list", { receivedRange: range }, { "x-semality-workspace": "" });
  assert.equal(missingWriteHeader.status(), 403);
  const missingOrigin = await page.request.post(`${origin}/v1/messages/list`, {
    headers: { "x-semality-workspace": "1" }, data: { receivedRange: range },
  });
  assert.equal(missingOrigin.status(), 400);
  const otherOrigin = await post("/v1/messages/list", { receivedRange: range }, { origin: "https://other.example" });
  assert.equal(otherOrigin.status(), 400);
  const crossOriginRead = await page.request.get(origin + `${detail}?projection=redacted`, {
    headers: { "sec-fetch-site": "cross-site", "sec-fetch-mode": "no-cors" },
  });
  assert.equal(crossOriginRead.status(), 400);
  const linkedDocument = { "sec-fetch-site": "cross-site", "sec-fetch-mode": "navigate", "sec-fetch-dest": "document" };
  assert.equal((await page.request.get(`${origin}/dashboard/integrations`, { headers: linkedDocument })).status(), 200);
  assert.equal((await page.request.get(`${origin}/api/workspace/state`, { headers: linkedDocument })).status(), 400);

  const logout = await post("/api/account/logout", {});
  assert.equal(logout.status(), 200);
  assert.match(logout.headers()["set-cookie"] ?? "", /^__Host-semality_session=;.*Max-Age=0/);
  assert.equal((await read("/api/workspace/state")).status, 401);
});

test(
  "accounts enroll, reset, recover keys and share counts end to end in the browser",
  { timeout: 240000 },
  async (t) => {
    const browser = await chromium.launch();
    t.after(() => browser.close());
    const demo = await openAccountsDemo({
      publicSignup: true,
      multiTenant: true,
      // The private importer assesses each message; the fixture model keeps the
      // scenario offline and deterministic.
      embedded: { fixtureAttention: true },
      mail: {
        provider: "gmail",
        messages: [{ id: "m1", subject: SUBJECT, body: BODY, hours: 3 }],
      },
    });
    t.after(demo.close);
    const base = demo.origin;

    // ── Administrator enrolls through the out-of-band bootstrap invite. ──
    const adminCtx = await browser.newContext();
    t.after(() => adminCtx.close());
    const admin = await adminCtx.newPage();
    admin.setDefaultTimeout(20000);
    const invite = await demo.mintBootstrap("root.admin");
    await admin.goto(base + "/dashboard/#invite=" + invite.token);
    // The fragment is stripped before any application fetch.
    await admin.waitForFunction(() => !location.hash);
    // The invite opens enrollment on its own after checking the link, and the
    // bound username arrives prefilled and locked rather than typed.
    const adminView = gate(admin);
    await adminView.getByRole("button", { name: "Continue", exact: true }).waitFor();
    const adminUsername = adminView.getByLabel("Username");
    assert.equal(await adminUsername.inputValue(), "root.admin");
    assert.equal(
      await adminUsername.evaluate((el: HTMLInputElement) => el.readOnly),
      true,
    );
    await adminView.getByLabel("Password", { exact: true }).fill(PASSWORD);
    // A reveal toggle lets the typed secret be checked before submitting.
    const reveal = adminView.locator('[data-reveal="signup-password"]');
    await reveal.click();
    assert.equal(
      await adminView.locator("#signup-password").getAttribute("type"),
      "text",
    );
    assert.equal(await reveal.getAttribute("aria-pressed"), "true");
    await reveal.click();
    assert.equal(
      await adminView.locator("#signup-password").getAttribute("type"),
      "password",
    );
    // Password managers must not be offered for either box.
    assert.equal(
      await adminView.locator("#signup-confirm").getAttribute("data-bwignore"),
      "true",
    );
    // Live validation flags a mismatch while it is typed, before any submit.
    await adminView.getByLabel("Confirm password").fill("wrong password value");
    await adminView.getByText("The passwords do not match.").waitFor();
    await adminView.getByLabel("Confirm password").fill("");
    await admin
      .locator("#signup-confirm-error")
      .waitFor({ state: "hidden" });
    // A password that merely contains the username is allowed: the server
    // rejects only an exact match, so the client must not over-block.
    await adminView.getByLabel("Password", { exact: true }).fill("root.admin-correct-horse");
    await adminView.getByLabel("Confirm password").fill("root.admin-correct-horse");
    assert.equal(
      await adminView.locator("#signup-password-error").innerText(),
      "",
    );
    // Common passwords are rejected before generating a backup or contacting the OPRF.
    const blindRequests: string[] = [];
    admin.on("request",request => { if (request.url().endsWith("/api/account/opaque/start")) blindRequests.push(request.url()); });
    await adminView.getByLabel("Password", { exact: true }).fill("films+pic+galeries");
    await adminView.getByLabel("Confirm password").fill("films+pic+galeries");
    await adminView.getByRole("button", { name:"Continue", exact:true }).click();
    await adminView.getByText("Choose a less common password.").waitFor();
    assert.equal(await admin.locator("#signup-kit").isVisible(),false);
    assert.equal(blindRequests.length,0);
    // Too-short passwords are counted as they are entered.
    await adminView.getByLabel("Password", { exact: true }).fill("short");
    await adminView.getByText(/Use at least 15 characters — 5 so far/).waitFor();
    await adminView.getByLabel("Password", { exact: true }).fill(PASSWORD);
    // An untouched confirm box is reported inline, once, not also in the banner.
    await adminView.getByLabel("Confirm password").fill("");
    await adminView.getByRole("button", { name: "Continue", exact: true }).click();
    await adminView.getByText("Enter the same password in both fields.").waitFor();
    assert.equal(await admin.locator("#signin-error").innerText(), "");
    assert.equal(await admin.locator("#signup-kit").isVisible(), false);
    await adminView.getByLabel("Confirm password").fill(PASSWORD);
    await adminView.getByRole("button", { name: "Continue", exact: true }).click();
    const adminKit = await captureKit(admin);
    await admin.getByRole("link", { name: "Download phrase" }).click();
    await adminView.getByLabel(/saved both separately/i).check();
    await adminView.getByRole("button", { name: "Create account" }).click();
    await admin.getByRole("link", { name: "Overview", exact: true }).waitFor();
    assert.equal(new URL(admin.url()).hash, "");
    assert.ok(adminKit.phrase.split(" ").length === 24);
    assert.match(adminKit.code, /^smr1_[A-Za-z0-9_-]{43}$/);

    // ── The mailbox owner enrolls and stores one encrypted review. ──
    const ownerCtx = await browser.newContext();
    t.after(() => ownerCtx.close());
    const owner = await ownerCtx.newPage();
    owner.setDefaultTimeout(20000);
    const leaked: string[] = [];
    owner.on("request", (request) =>
      leaked.push(request.url() + (request.postData() ?? "")),
    );
    await owner.goto(base + "/dashboard/");
    const ownerKit = await signUp(owner, "mailbox.owner");
    const ownerId = (await demo.run(identity.lookupAccount("mailbox.owner")))!.id;
    // The browser registers the recovery-protected key during account creation.
    const enrolled = await demo.run(identity.recoveryProfile(ownerId));
    assert.ok(enrolled.hasKey && enrolled.recoverable);
    await demo.seedMailbox(ownerId, "gmail", { sync: false });
    await owner.reload();
    await owner.getByRole("link", { name: "Overview", exact: true }).waitFor();
    await owner.getByRole("link", { name: "Workspace settings", exact: true }).click();
    await owner.getByLabel("Gmail").check();
    await owner.getByRole("button", { name: "Save mailbox access" }).click();
    await owner.getByRole("dialog").waitFor();
    await owner.getByRole("dialog").getByRole("button", { name: "Update access" }).click();
    await owner.locator("#notice").filter({ hasText: /updated/i }).waitFor();
    await owner.getByRole("link", { name: "Action Items", exact: true }).click();
    const frame = owner.locator("#review-pane");
    await frame.getByRole("heading", { name: "Conversations" }).waitFor();
    await demo.syncMailboxFor(ownerId, "gmail");

    // A failed bootstrap fetch on refresh keeps the account session and can
    // be retried in place. The next request reuses the browser's key.
    const sessionURL = base + "/review/session";
    await owner.route(sessionURL, (route) => route.fulfill({ status: 503 }));
    await owner.reload();
    const frame2 = owner.locator("#review-pane");
    await frame2.getByRole("heading", { name: "Action Items unavailable" }).waitFor();
    assert.equal(await frame2.getByText("Get a local review credential").isVisible(), false);
    assert.equal(await frame2.getByRole("heading", { name: "Signed out" }).isVisible(), false);
    await owner.unroute(sessionURL);
    await frame2.getByRole("button", { name: "Try again" }).click();
    await frame2.getByRole("heading", { name: "Conversations" }).waitFor();
    const subjectRow = frame2.getByRole("button", { name: new RegExp(SUBJECT.replace(/ /g, "[^]*?")) });
    await subjectRow.first().waitFor({ timeout: 30000 });
    await subjectRow.first().click();
    // The decrypted body renders inside the reader's evidence quote.
    await frame2.locator("blockquote.evidence").filter({ hasText: BODY }).waitFor();
    // Exactly one encrypted review exists; capture its identity and digest.
    const stored = await demo.run(
      Effect.flatMap(SqlClient.SqlClient, (db) =>
        db`SELECT key_id, md5(envelope) AS digest FROM private_review_items LIMIT 1`,
      ),
    );
    assert.equal(stored.length, 1);
    const keyId = stored[0]!.key_id;
    const archiveTab = await ownerCtx.newPage();
    const archiveStarted = Promise.withResolvers<void>();
    const finishPage = Promise.withResolvers<void>();
    let archiveRequests = 0;
    try {
      await archiveTab.goto(base + "/dashboard/security");
      const lockObserved = await archiveTab.evaluateHandle(async () =>
        (await import(String("/review/portable-vault.js"))).vaultLockSignal());
      await archiveTab.route("**/api/workspace/actions", async route => {
        if (route.request().postDataJSON().action !== "review.protect-history") return route.continue();
        archiveRequests++;
        if (archiveRequests === 1) {
          archiveStarted.resolve();
          await finishPage.promise;
        }
        await route.fulfill({json:{prepared:[],upgraded:0,next:archiveRequests === 1 ? "next" : null}});
      });
      await archiveTab.getByRole("button",{name:"Upgrade saved review encryption"}).click();
      await archiveStarted.promise;
      await owner.evaluate(async () =>
        (await import(String("/review/portable-vault.js"))).forgetPortableVault({explicit:true}));
      await archiveTab.waitForFunction(signal => signal.aborted, lockObserved);
      finishPage.resolve();
      await archiveTab.locator("#notice").waitFor({state:"visible"});
      assert.equal(archiveRequests,1);
      assert.doesNotMatch(await archiveTab.locator("#notice").innerText(), /Upgraded [0-9]+ saved review/);
    } finally {
      finishPage.resolve();
      await archiveTab.close();
    }

    const envelope = stored[0]!.digest;
    const profile = await demo.run(identity.recoveryProfile(ownerId));
    assert.equal(profile.hasKey, true);
    assert.equal(profile.keyId, keyId);
    assert.equal(profile.recoverable, true);

    const oldReviewPassphrase = "fixture legacy review passphrase";
    const legacyWrap = await owner.evaluate(async ({ phrase, password, passphrase }) => {
      const recovery = await import(String("/review/recovery.js"));
      const keyring = await import(String("/review/keyring.js"));
      const path = "/api/account/recovery/review-key";
      const key = await (await fetch(path)).json();
      const material = await recovery.phraseProof(phrase, "mailbox.owner");
      const jwk = await recovery.unwrapPrivateKey(key.recoveryWrap, material.wrapKey, {
        tenant: key.tenant, recipient: key.recipient, keyId: key.key.keyId, kitVersion: key.kitVersion,
      }, key.key.publicKey);
      const { wrappedPrivateKey } = await keyring.rewrapKey(jwk, passphrase);
      const account = await import(String("/dashboard/account.js"));
      await account.accountReviewKey({ currentPassword: password, keyId: key.key.keyId,
        kitVersion: key.kitVersion, wrapVersion: key.key.wrapVersion, wrappedPrivateKey });
      return { wrappedPrivateKey, recoveryWrap: key.recoveryWrap };
    }, { phrase: ownerKit.phrase, password: PASSWORD, passphrase: oldReviewPassphrase });
    assert.ok(legacyWrap.wrappedPrivateKey);

    await demo.run(identity.clearMetering());
    // ── Phrase password reset from a fresh context; old credentials die. ──
    const resetCtx = await browser.newContext();
    t.after(() => resetCtx.close());
    const resetPage = await resetCtx.newPage();
    resetPage.setDefaultTimeout(20000);
    const resetTraffic: string[] = [];
    resetPage.on("request", (request) =>
      resetTraffic.push(request.url() + (request.postData() ?? "")),
    );
    await resetPage.goto(base + "/dashboard/");
    await signin(resetPage).getByRole("button", { name: "Forgot password" }).click();
    const resetView = gate(resetPage);
    await resetView.getByLabel("Username").fill("mailbox.owner");
    await resetView.getByRole("textbox", { name: "Recovery phrase", exact: true }).fill(ownerKit.phrase);
    await resetView.getByRole("textbox", { name: "New password", exact: true }).fill(NEW_PASSWORD);
    await resetView.getByRole("textbox", { name: "Confirm new password", exact: true }).fill(NEW_PASSWORD);
    await resetView.getByRole("button", { name: "Reset password" }).click();
    // Reset issues no session: the actionable copy explains what the phrase can
    // and cannot do, and every secret field is cleared.
    await resetPage.getByRole("heading", { name: "Password changed" }).waitFor();
    await resetPage
      .getByText("Sign in with your new password to open your saved reviews.")
      .first()
      .waitFor();
    // A five-word run cannot coincide with ordinary page text the way a single
    // short word can.
    const phraseRun = ownerKit.phrase.split(" ").slice(0, 5).join(" ");
    // The gate view is replaced entirely, so no secret remains in the document.
    assert.ok(
      !(await resetPage.locator("#gate-view").innerHTML()).includes(phraseRun),
      "the phrase is not left in the DOM",
    );
    await resetPage.getByRole("button", { name: "Sign in" }).click();
    await signin(resetPage).waitFor({ state: "visible" });
    // The words never left the browser; only the derived proof did.
    assert.ok(
      !resetTraffic.some((entry) => entry.includes(phraseRun)),
      "recovery words reached the server",
    );
    assert.ok(
      resetTraffic.some((entry) => entry.includes("/api/account/password/reset")),
    );
    // The old password is dead; every session is revoked.
    assert.equal(
      (
        await demo.call("POST", "/api/account/login", {
          username: "mailbox.owner",
          password: PASSWORD,
        })
      ).status,
      401,
    );
    const downgrade = await demo.call("POST","/api/account/login",{username:"mailbox.owner",password:NEW_PASSWORD});
    assert.equal(downgrade.status,401);
    assert.ok(!resetTraffic.some(entry => entry.includes(NEW_PASSWORD)));
    // The consumed phrase no longer resets, but the code still can.
    const replay = await demo.call("POST", "/api/account/password/reset", {
      username: "mailbox.owner",
      method: "phrase",
      proof: ownerKit.phrase.split(" ")[0]!,
      newPassword: "should not apply",
    });
    assert.equal(replay.status, 400);

    await demo.run(identity.clearMetering());
    // A fresh browser reopens the same historical review from the password.
    await signIn(resetPage, "mailbox.owner", NEW_PASSWORD);
    await resetPage.getByRole("link", { name: "Action Items", exact: true }).click();
    const resetFrame = resetPage.locator("#review-pane");
    await resetFrame.getByRole("heading", { name: "Conversations" }).waitFor();
    assert.equal(await resetFrame.getByLabel("Recovery phrase",{exact:true}).isVisible(),false);

    const afterRestore = await demo.run(
      Effect.flatMap(SqlClient.SqlClient, (db) =>
        db`SELECT key_id, md5(envelope) AS digest FROM private_review_items LIMIT 1`,
      ),
    );
    assert.equal(afterRestore[0]!.key_id, keyId);
    assert.equal(afterRestore[0]!.digest, envelope);
    await resetFrame.locator("blockquote.evidence").filter({ hasText: BODY }).waitFor();
    await resetPage.reload();
    await resetFrame.getByRole("heading", { name: "Conversations" }).waitFor();
    await resetFrame.locator("blockquote.evidence").filter({ hasText: BODY }).waitFor();
    const otherTab = await resetCtx.newPage();
    await otherTab.goto(base + "/review/");
    await otherTab.locator("blockquote.evidence").filter({ hasText: BODY }).waitFor();
    await resetFrame.getByRole("button", { name: "Lock Action Items" }).click();
    await otherTab.getByLabel("Account password", { exact:true }).waitFor();
    await otherTab.close();
    await resetFrame.getByLabel("Account password", { exact: true }).waitFor();
    await resetPage.reload();
    await resetFrame.getByLabel("Account password", { exact: true }).fill(NEW_PASSWORD);
    await resetFrame.getByRole("button", {name: "Unlock Action Items"}).click();
    await resetFrame.locator("blockquote.evidence").filter({ hasText: BODY }).waitFor();

    await resetPage.getByRole("link", { name: "Security", exact: true }).click();
    await resetPage.getByRole("button", { name: "Retire old review passphrase" }).click();
    const retire = resetPage.getByRole("dialog");
    await retire.getByLabel("Recovery phrase", { exact: true }).fill(ownerKit.phrase);
    await retire.getByLabel("Sign-in password", { exact: true }).fill(NEW_PASSWORD);
    await retire.getByRole("button", { name: "Retire passphrase" }).click();
    await resetPage.locator("#notice").filter({ hasText: "The old review passphrase was retired" }).waitFor();
    const retired = await (await resetPage.request.get(base + "/api/account/recovery/review-key")).json();
    assert.equal(retired.key.keyId, keyId);
    assert.notEqual(retired.key.wrappedPrivateKey, legacyWrap.wrappedPrivateKey);
    assert.equal(retired.recoveryWrap, legacyWrap.recoveryWrap);

    // ── No secret ever crossed to the server; no web storage holds one. ──
    // The sign-in password is intentionally transmitted (it is the credential);
    // what must never leave the browser is the phrase, the derived wrap key, the
    // private JWK and any decrypted content.
    const forbidden = [
      ownerKit.phrase.split(" ").slice(0, 5).join(" "),
      ownerKit.phrase.split(" ").slice(5, 10).join(" "),
      ownerKit.code,
      BODY,
      SUBJECT,
    ];
    // The public key is transmitted by design; a private JWK component never is.
    const privateJwkFragment = [
      '"d":',
      '"p":',
      '"q":',
      '"dp":',
      '"dq":',
      '"qi":',
    ];
    for (const entry of [...leaked, ...resetTraffic]) {
      for (const secret of forbidden)
        assert.ok(!entry.includes(secret), "secret left the browser: " + secret.slice(0, 8));
      for (const fragment of privateJwkFragment)
        assert.ok(
          !entry.includes(fragment),
          "a private JWK component left the browser: " + fragment,
        );
    }
    for (const page of [owner, resetPage])
      assert.equal(await storageEmpty(page), 0);

    await demo.run(identity.clearMetering());
    // ── Cross-tab sign-out within one browser profile. ──
    // The password reset revoked the owner's earlier session, so it signs in
    // again before the two-tab check.
    // Step-up checks are metered per peer and username, so a long scenario
    // clears its windows the same way a fresh 15-minute window would.
    await demo.run(identity.clearMetering());
    await owner.goto(base + "/dashboard/");
    await signIn(owner, "mailbox.owner", NEW_PASSWORD);
    const twin = await ownerCtx.newPage();
    await twin.goto(base + "/dashboard/");
    await twin.getByRole("link", { name: "Overview", exact: true }).waitFor();
    await twin.getByRole("link", { name: "Action Items", exact: true }).click();
    const twinFrame = twin.locator("#review-pane");
    await twinFrame.getByRole("heading", { name: "Conversations" }).waitFor();
    await owner.getByRole("link", { name: "My account", exact: true }).click();
    await owner.getByRole("button", { name: "Edit billing contact" }).click();
    const billingDialog = owner.getByRole("dialog");
    await billingDialog.getByLabel("Billing email").fill("personal@example.org");
    await billingDialog.getByLabel("Sign-in password").fill(NEW_PASSWORD);
    await billingDialog.getByRole("button", { name: "Save billing contact" }).click();
    await owner.getByText("personal@example.org", { exact: true }).waitFor();
    await owner.getByRole("button", { name: "Sign out" }).click();
    await owner.getByRole("dialog").getByRole("button", { name: "Sign out" }).click();
    // Only the sign-out signal crosses tabs: no secret, no payload beyond type.
    await twin.getByRole("heading", { name: "Sign in" }).waitFor();
    await twin.getByText(/signed out in another tab/i).waitFor();
    await twinFrame
      .getByRole("heading", { name: "Conversations" })
      .waitFor({ state: "detached" });

    await demo.run(identity.clearMetering());
    // ── Organizations: owner consents a count source; teammate sees counts only. ──
    await admin.getByRole("link", { name: "Administration", exact: true }).click();
    await admin.getByRole("heading", { name: "System settings" }).waitFor();
    assert.equal(await admin.getByRole("button", { name: "Change role" }).count(), 0);
    await admin.getByRole("button", { name: "Edit public signup" }).click();
    const settingsDialog = admin.getByRole("dialog");
    await settingsDialog.getByLabel("Public signup").selectOption("true");
    await settingsDialog.getByLabel("Sign-in password").fill(PASSWORD);
    await settingsDialog.getByRole("button", { name: "Save setting" }).click();
    await settingsDialog.waitFor({ state: "hidden" });
    assert.equal(await settingsDialog.locator("semality-appearance").count(), 0);
    let available = ["lan-reader", "alternate"], catalogStatus = 200;
    let holdCatalog: Promise<void> | undefined;
    const provider = createHttpServer(async (req, res) => {
      if (req.url === "/other/models") {
        res.writeHead(req.headers.authorization ? 403 : 200).end(JSON.stringify({ data: [] }));
        return;
      }
      if (req.url !== "/v1/models") return res.writeHead(404).end();
      await holdCatalog;
      if (req.headers.authorization !== "Bearer fixture-key") return res.writeHead(401).end();
      res.writeHead(catalogStatus, { "content-type": "application/json" });
      res.end(JSON.stringify({ data: available.map(id => ({ id })) }));
    }).listen(0, "127.0.0.1");
    await once(provider, "listening");
    t.after(() => new Promise<void>(resolve => provider.close(() => resolve())));
    const endpoint = provider.address();
    assert.ok(endpoint && typeof endpoint !== "string");
    await admin.emulateMedia({ colorScheme: "light", reducedMotion: "reduce" });
    await admin.getByRole("link", { name: "Configure provider" }).click();
    const connectionForm = admin.locator('form[data-form="inference-connection"]');
    const saveConnection = connectionForm.getByRole("button", { name: "Save connection" });
    const protocol = connectionForm.getByLabel("API protocol", { exact: true });
    const baseUrl = connectionForm.getByLabel("API base URL", { exact: true });
    const apiKey = connectionForm.getByLabel("API key", { exact: true });
    const fixtureUrl = `http://127.0.0.1:${endpoint.port}/v1`;
    assert.equal(new URL(admin.url()).pathname, "/dashboard/inference");
    await protocol.waitFor();
    assert.ok(await saveConnection.isDisabled());
    assert.equal(await connectionForm.locator("select").count(), 1);
    assert.equal(await apiKey.getAttribute("type"), "password");
    await protocol.selectOption("anthropic");
    assert.equal(await baseUrl.inputValue(), "https://api.anthropic.com");
    assert.equal(await baseUrl.getAttribute("list"), "anthropic-urls");
    await protocol.selectOption("openai-compatible");
    assert.equal(await baseUrl.inputValue(), "");
    const testButton = connectionForm.getByRole("button", { name: "Test connection", exact: true });
    const connected = connectionForm.getByRole("button", { name: "Connected", exact: true });
    const assertGreen = async () => {
      const rgb = await connected.evaluate(el => getComputedStyle(el).backgroundColor.match(/\d+/g)?.map(Number));
      assert.ok(rgb && rgb[1] > rgb[0] && rgb[1] > rgb[2], "successful connection button is green");
    };
    const testStatus = connectionForm.getByRole("status");
    const urlBounds = await baseUrl.boundingBox(), buttonBounds = await testButton.boundingBox();
    assert.ok(urlBounds && buttonBounds && buttonBounds.x >= urlBounds.x + urlBounds.width &&
      buttonBounds.y < urlBounds.y + urlBounds.height);
    await testButton.click();
    await testStatus.filter({ hasText: /Enter a valid API base URL/ }).waitFor();
    await baseUrl.fill(fixtureUrl);
    await apiKey.fill("wrong-fixture-key");
    await testButton.click();
    await testStatus.filter({ hasText: /HTTP 401/ }).waitFor();
    assert.ok(await saveConnection.isDisabled());
    assert.doesNotMatch(await testStatus.innerText(), /wrong-fixture-key/);
    await apiKey.fill("fixture-key");
    await testButton.click();
    await testStatus.filter({ hasText: "Connected. The provider returned 2 models." }).waitFor();
    await assertGreen();
    assert.ok(await saveConnection.isEnabled());
    await apiKey.fill("replacement-key");
    await testButton.waitFor();
    assert.ok(await saveConnection.isDisabled());
    assert.equal(await testStatus.innerText(), "Test the connection before saving.");
    await apiKey.fill("fixture-key");
    await testButton.click();
    await connected.waitFor();
    await protocol.selectOption("anthropic");
    await testButton.waitFor();
    await protocol.selectOption("openai-compatible");
    assert.ok(await saveConnection.isDisabled(), "reverting an edit still requires a new test");
    await connectionForm.getByLabel("Sign-in password").fill(PASSWORD);
    await connectionForm.evaluate(form => (form as HTMLFormElement).requestSubmit());
    const stateBeforeSave = await (await admin.request.get(demo.origin + "/api/admin/state")).json();
    assert.equal(stateBeforeSave.settings.inferenceConnection, null);
    await testButton.click();
    await connected.waitFor();
    await connectionForm.getByLabel("Sign-in password").fill(PASSWORD);
    await saveConnection.click();
    const removeKey = connectionForm.getByLabel("Remove saved key");
    await removeKey.waitFor();
    assert.ok(await saveConnection.isDisabled());
    assert.equal(await testStatus.innerText(), "");
    assert.equal(await apiKey.inputValue(), "");
    await connectionForm.getByText(/A key is saved/).waitFor();
    await testButton.click();
    await connected.waitFor();
    assert.ok(await saveConnection.isDisabled(), "testing saved settings does not enable Save");
    let connectionWrites = 0;
    admin.on("request", request => {
      if (request.url() === demo.origin + "/api/admin/actions" && request.postDataJSON()?.action === "inference.connection") connectionWrites++;
    });
    await connectionForm.getByLabel("Sign-in password").fill(PASSWORD);
    await connectionForm.evaluate(form => (form as HTMLFormElement).requestSubmit());
    await apiKey.fill("replacement-key");
    await apiKey.fill("");
    await baseUrl.fill(fixtureUrl + "/");
    await testButton.click();
    await connected.waitFor();
    assert.ok(await saveConnection.isDisabled(), "clearing a replacement key and adding a trailing slash retain the saved settings");
    assert.equal(connectionWrites, 0);
    await removeKey.check();
    await testButton.waitFor();
    assert.ok(await saveConnection.isDisabled());
    assert.equal(await apiKey.isDisabled(), true);
    const heldTest = Promise.withResolvers<void>();
    holdCatalog = heldTest.promise;
    try {
      await testButton.click();
      await testStatus.filter({ hasText: "Requesting the provider’s model list" }).waitFor();
      for (const control of await connectionForm.locator("input, select, button").all()) {
        assert.ok(await control.isDisabled(), "connection controls are locked during the test");
      }
    } finally {
      holdCatalog = undefined;
      heldTest.resolve();
    }
    await testStatus.filter({ hasText: /HTTP 401/ }).waitFor();
    assert.ok(await apiKey.isDisabled(), "removing the saved key still disables key entry after testing");
    assert.ok(await saveConnection.isDisabled());
    await removeKey.uncheck();
    assert.equal(await apiKey.isEnabled(), true);
    await baseUrl.fill(`http://127.0.0.1:${endpoint.port}/other`);
    assert.equal(await removeKey.isVisible(), false);
    await connectionForm.getByText(/key for the new destination/).waitFor();
    await testButton.click();
    await testStatus.filter({ hasText: "Connected. The provider returned 0 models." }).waitFor();
    await connected.waitFor();
    assert.ok(await saveConnection.isEnabled(), "a reachable provider can have an empty model list");
    await baseUrl.fill(fixtureUrl + "/");
    assert.ok(await saveConnection.isDisabled());
    await testButton.waitFor();
    await testButton.click();
    await testStatus.filter({ hasText: "Connected. The provider returned 2 models." }).waitFor();
    await removeKey.waitFor();
    assert.equal(await apiKey.inputValue(), "");
    await admin.setViewportSize({ width: 375, height: 812 });
    await admin.emulateMedia({ colorScheme: "dark", reducedMotion: "reduce" });
    await assertGreen();
    assert.equal(await connectionForm.getByRole("group", { name: "Approved workspaces" }).count(), 0);
    assert.ok(await saveConnection.isDisabled());
    assert.ok(await admin.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    const keyBox = await apiKey.boundingBox(), urlBox = await baseUrl.boundingBox();
    assert.ok(keyBox && urlBox && keyBox.y + keyBox.height <= urlBox.y && Math.abs(keyBox.width - urlBox.width) < 1);
    await admin.setViewportSize({ width: 1280, height: 800 });
    await admin.getByRole("link", { name: "Model selections" }).click();
    const chat = admin.getByLabel("Chat model", { exact: true });
    const reviewer = admin.getByLabel("Second review model", { exact: true });
    const embeddings = admin.getByLabel("Embedding model", { exact: true });
    const dimensions = admin.getByLabel("Embedding dimensions", { exact: false });
    const saveModels = admin.getByRole("button", { name: "Save model selections" });
    await admin.getByText("2 models available").waitFor();
    await admin.getByLabel("Sign-in password").fill(PASSWORD);
    assert.ok(await saveModels.isDisabled());
    assert.equal(await dimensions.isVisible(), false);
    await embeddings.selectOption("alternate");
    assert.ok(await saveModels.isEnabled());
    await dimensions.fill("768");
    await embeddings.selectOption("");
    assert.ok(await saveModels.isDisabled(), "hidden dimensions do not count as a change");
    await embeddings.selectOption("alternate");
    await chat.selectOption("lan-reader");
    await saveModels.click();
    await admin.getByText("Model selections saved.", { exact: true }).waitFor();
    await admin.reload();
    await admin.getByText("2 models available").waitFor();
    assert.ok(await saveModels.isDisabled());
    assert.equal(await chat.inputValue(), "lan-reader");
    const chatRow = admin.locator(".model-field").filter({ has: chat });
    const desktopLabel = await chatRow.locator("label").boundingBox(), desktopSelect = await chat.boundingBox();
    assert.ok(desktopLabel && desktopSelect && desktopSelect.x >= desktopLabel.x + desktopLabel.width);
    assert.equal(await dimensions.inputValue(), "768");
    await dimensions.fill("1024");
    assert.ok(await saveModels.isEnabled());
    await dimensions.fill("0768");
    assert.ok(await saveModels.isDisabled(), "dimensions compare numerically");
    await reviewer.selectOption("alternate");
    assert.ok(await saveModels.isEnabled());
    await chat.selectOption("alternate");
    await reviewer.selectOption("");
    assert.ok(await saveModels.isEnabled(), "a chat model edit remains");
    await chat.selectOption("lan-reader");
    assert.ok(await saveModels.isDisabled());
    available = ["alternate"];
    await admin.getByRole("button", { name: "Refresh models" }).click();
    const issue = chatRow.locator("#chatModel-issue");
    await issue.getByText("This model is no longer available from this provider.").waitFor();
    assert.ok(await saveModels.isDisabled(), "catalog availability is independent of saved selections");
    assert.equal(await admin.locator(".model-warning:visible").count(), 1);
    assert.match(await chat.getAttribute("aria-describedby") ?? "", /chatModel-notice/);
    await admin.emulateMedia({ colorScheme: "dark", reducedMotion: "reduce" });
    await admin.setViewportSize({ width: 375, height: 812 });
    const mobileLabel = await chatRow.locator("label").boundingBox(), mobileSelect = await chat.boundingBox();
    assert.ok(mobileLabel && mobileSelect && mobileSelect.y >= mobileLabel.y + mobileLabel.height);
    await issue.getByText("View details").click();
    assert.match(await issue.innerText(), /does not include “lan-reader”/);
    assert.equal(await chat.inputValue(), "lan-reader");
    assert.match(await chat.locator("option:checked").innerText(), /Unavailable/);
    assert.ok(await admin.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    catalogStatus = 401;
    await admin.getByRole("button", { name: "Refresh models" }).click();
    await admin.locator("[data-catalog-status]").filter({ hasText: /denied access/ }).waitFor();
    assert.equal(await issue.isVisible(), false);
    assert.match(await chat.locator("option:checked").innerText(), /Unverified/);
    assert.match(await chat.getAttribute("aria-describedby") ?? "", /model-catalog-status/);
    assert.equal(await chat.inputValue(), "lan-reader");
    available.push("lan-reader");
    catalogStatus = 200;
    await admin.getByRole("button", { name: "Refresh models" }).click();
    await admin.getByText("2 models available").waitFor();
    assert.equal(await issue.isVisible(), false);
    assert.equal(await chat.locator("option:checked").innerText(), "lan-reader");
    await admin.setViewportSize({ width: 812, height: 375 });
    await admin.getByRole("link", { name: "Connection", exact: true }).click();
    await admin.getByRole("button", { name: "Restore deployment settings" }).click();
    await settingsDialog.getByLabel("Sign-in password").fill(PASSWORD);
    await settingsDialog.getByRole("button", { name: "Restore settings" }).click();
    await settingsDialog.waitFor({ state: "hidden" });
    await admin.setViewportSize({ width: 1280, height: 800 });
    await admin.getByRole("link", { name: "Administration", exact: true }).click();
    await admin.getByText("Using deployment settings").waitFor();
    await admin.getByRole("button", { name: "Change profile" }).click();
    assert.equal(await settingsDialog.getByLabel("Inference profile").inputValue(), "default");
    await settingsDialog.getByRole("button", { name: "Cancel" }).click();
    await admin.getByRole("button", { name: "Create organization" }).click();
    await admin.getByRole("dialog").getByRole("textbox", { name: "Name", exact: true }).fill("Renewals");
    await admin.getByRole("dialog").getByLabel("Owner").selectOption({ label: "mailbox.owner" });
    await admin.getByRole("dialog").getByLabel("Sign-in password").fill(PASSWORD);
    await admin.getByRole("dialog").getByRole("button", { name: "Create organization" }).click();
    await admin.getByText("Renewals").waitFor();
    const orgRow = await demo.run(
      Effect.flatMap(SqlClient.SqlClient, (db) =>
        db`SELECT id::text FROM organizations WHERE name='Renewals'`,
      ),
    );
    assert.equal(orgRow.length, 1, "the administrator provisioned the organization");
    // The owner signs back in and invites the teammate.
    await signIn(owner, "mailbox.owner", NEW_PASSWORD);
    const teammateCtx = await browser.newContext();
    t.after(() => teammateCtx.close());
    const teammate = await teammateCtx.newPage();
    teammate.setDefaultTimeout(20000);
    await teammate.goto(base + "/dashboard/");
    await signUp(teammate, "count.teammate");
    await owner.getByRole("link", { name: "Organizations", exact: true }).click();
    await owner.getByRole("button", { name: "Open" }).click();
    await owner.getByRole("heading", { name: "Renewals" }).waitFor();
    const desktopSize = owner.viewportSize()!;
    await owner.setViewportSize({ width: 360, height: 800 });
    assert.equal(await owner.locator("#org-select").inputValue(), orgRow[0]!.id);
    assert.equal(await owner.locator("#org-select").isVisible(), true);
    assert.equal(await owner.locator("#crumb").isVisible(), false);
    await owner.setViewportSize(desktopSize);
    await owner.getByRole("button", { name: "Edit billing contact" }).click();
    await billingDialog.getByLabel("Billing email").fill("org@example.org");
    await billingDialog.getByLabel("Sign-in password").fill(NEW_PASSWORD);
    await billingDialog.getByRole("button", { name: "Save billing contact" }).click();
    await owner.getByText("org@example.org", { exact: true }).waitFor();
    await owner.getByRole("button", { name: "Invite member" }).click();
    await owner.getByRole("dialog").getByLabel("Username").fill("count.teammate");
    await owner.getByRole("dialog").getByLabel("Sign-in password").fill(NEW_PASSWORD);
    await owner.getByRole("dialog").getByRole("button", { name: "Create invite" }).click();
    await owner.locator("#invite-link").waitFor();
    const orgInvite = new URL((await owner.locator("#invite-link").innerText()).trim());
    assert.equal(orgInvite.hash.startsWith("#organization-invite="), true);
    await owner.getByRole("button", { name: "Done" }).click();
    // The teammate accepts via the fragment link in their own context.
    await teammate.goto(orgInvite.href);
    await teammate.getByRole("link", { name: "Overview", exact: true }).waitFor();
    await teammate.getByText(/joined the organization/i).waitFor();
    await teammate.getByRole("link", { name: "Organizations", exact: true }).click();
    await teammate.getByRole("button", { name: "Open" }).click();
    await teammate.getByRole("heading", { name: "Renewals" }).waitFor();
    // The owner creates a count task and consents their own mailbox.
    await owner.getByRole("button", { name: "Create task" }).click();
    await owner.getByRole("dialog").getByLabel("Task name").fill("Unread renewals");
    await owner.getByRole("dialog").getByLabel("Mailbox").selectOption("gmail");
    await owner.getByRole("dialog").getByLabel("Messages to count").selectOption("unread");
    await owner.getByRole("dialog").getByLabel("Schedule").selectOption("manual");
    await owner.getByRole("dialog").getByLabel("Sign-in password").fill(NEW_PASSWORD);
    await owner.getByRole("dialog").getByRole("button", { name: "Create task" }).click();
    await owner.getByText("Unread renewals").waitFor();
    await owner.getByRole("button", { name: "Approve mailbox" }).click();
    await owner.getByText(/Members can see only the count and coverage/).waitFor();
    await owner.getByRole("dialog").getByLabel("Sign-in password").fill(NEW_PASSWORD);
    await owner.getByRole("dialog").getByRole("button", { name: "Approve mailbox" }).click();
    await owner.getByText(/Mailbox approved/).waitFor();
    // Running is a step-up action, so it asks for the password again.
    await owner.getByRole("button", { name: "Run now" }).click();
    await owner.getByRole("dialog").getByLabel("Sign-in password").fill(NEW_PASSWORD);
    await owner.getByRole("dialog").getByRole("button", { name: "Run task" }).click();
    await owner
      .locator("#notice")
      .filter({ hasText: /Task finished\. 1 match/i })
      .waitFor();
    // Crossing a minute boundary after the last sync can make coverage partial.
    const sharedResult = owner.getByText(/^1 match · (Synced scope|Partial coverage)$/);
    await sharedResult.waitFor();
    const resultText = await sharedResult.innerText();
    // The teammate sees counts and coverage only: no subject, body, or members.
    await teammate.reload();
    await teammate.getByRole("link", { name: "Organizations", exact: true }).click();
    await teammate.getByRole("button", { name: "Open" }).click();
    await teammate.getByText(resultText, { exact: true }).waitFor();
    const screen = await teammate.locator("#screen").innerText();
    assert.ok(!screen.includes(SUBJECT), "mail subject reached a member");
    assert.ok(!screen.includes(BODY), "mail body reached a member");
    assert.ok(!screen.includes("Invite member"), "member sees owner controls");
    assert.ok(!screen.includes("Create task"), "member sees management controls");
    // The source owner withdraws from Personal → Shared access.
    await owner.getByRole("link", { name: "Shared access", exact: true }).click();
    await owner.getByText("Unread renewals").first().waitFor();
    await owner.getByRole("button", { name: "Stop sharing" }).first().click();
    await owner.getByRole("dialog").getByLabel("Sign-in password").fill(NEW_PASSWORD);
    await owner.getByRole("dialog").getByRole("button", { name: "Stop sharing" }).click();
    // The durable outcome: the grant is gone from the caller's own list.
    await owner
      .getByText("No mailbox data is shared with any organization.")
      .waitFor();
    // The teammate sees the paused approval requirement, not a zero-count lie.
    await teammate.reload();
    await teammate.getByRole("link", { name: "Organizations", exact: true }).click();
    await teammate.getByRole("button", { name: "Open" }).click();
    await teammate.getByText("Unread renewals").first().waitFor();
    const afterRevoke = await teammate.locator("#screen").innerText();
    assert.ok(
      !/Latest [^\n]*1 match/.test(afterRevoke),
      "old aggregate counts still visible after revocation",
    );
    void demo;
  },
);

test("an interrupted initial review enrollment resumes without asking for a backup", async (t) => {
  const demo = await openAccountsDemo({ mail: { provider: "gmail", messages: [] } });
  t.after(demo.close);
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage();
  const { origin } = demo;
  await page.goto(origin + "/review/");
  await page.getByRole("heading", { name: "Signed out" }).waitFor();
  assert.equal(await page.getByText("Get a local review credential").isVisible(), false);

  const invite = await demo.mintBootstrap("existing.owner");
  const registration = origin + "/v1/review/key";
  // Interrupt review recipient creation after account and vault enrollment.
  await page.route(registration, (route) => route.fulfill({ status: 503 }));
  await page.goto(origin + "/dashboard/#invite=" + invite.token);
  const signup = gate(page);
  await signup.getByLabel("Password", { exact: true }).fill(PASSWORD);
  await signup.getByLabel("Confirm password").fill(PASSWORD);
  await signup.getByRole("button", { name: "Continue", exact: true }).click();
  assert.equal(await signup.getByLabel(/saved both separately/i).isChecked(), false);
  await signup.getByRole("button", { name: "Create account" }).click();
  await page.getByRole("link", { name: "Overview", exact: true }).waitFor();
  await page.unroute(registration);

  await page.goto(origin + "/review/");
  await page.getByRole("heading", { name: "Choose a mailbox" }).waitFor();
  const ownerId = (await demo.run(identity.lookupAccount("existing.owner")))!.id;
  assert.equal((await demo.run(identity.recoveryProfile(ownerId))).hasKey, false);
  await demo.seedMailbox(ownerId, "gmail", { sync: false });
  const grant = await page.request.post(origin + "/api/workspace/actions", {
    headers: { origin, "x-semality-workspace": "1" },
    data: { action: "review.grant", providers: ["gmail"] },
  });
  assert.equal(grant.status(), 200);
  // An unavailable encryption worker can interrupt either the initial setup or
  // a later open using a saved recipient. Both paths must leave a usable retry.
  const errors: string[] = [];
  page.on("pageerror", error => errors.push(error.message));
  await page.route(origin + "/api/account/recovery/hybrid/begin",
    route => route.fulfill({ status: 503, json: { code: "workspace_unavailable" } }),
    { times: 2 });
  await page.setViewportSize({ width: 412, height: 850 });
  await page.goto(origin + "/dashboard/review");
  const review = page.locator("#review-pane");
  for (let attempt = 0; attempt < 2; attempt++) {
    await review.getByRole("heading", { name: "Action Items unavailable" }).waitFor({ timeout: 8000 });
    assert.equal(await review.locator("#summary").getAttribute("data-loading"), null);
    await review.getByRole("button", { name: "Try again" }).click();
  }
  await review.getByRole("heading", { name: "Conversations" }).waitFor();
  // A worker can start successfully but never answer. After the deadline,
  // retry must create a new worker and reopen the existing recipient.
  await page.clock.install();
  const worker = origin + "/review/hpke-worker.js";
  await page.route(worker, route => route.fulfill({
    contentType: "text/javascript", body: "self.onmessage = () => {};",
  }), { times: 1 });
  await Promise.all([page.waitForRequest(worker), page.reload()]);
  await page.clock.fastForward(30_001);
  await review.getByRole("heading", { name: "Action Items unavailable" }).waitFor({ timeout: 8000 });
  await review.getByRole("button", { name: "Try again" }).click();
  await review.getByRole("heading", { name: "Conversations" }).waitFor();
  const opaqueWorker = origin + "/dashboard/opaque-worker.js";
  await page.route(opaqueWorker, route => route.fulfill({
    contentType: "text/javascript", body: "self.onmessage = () => {};",
  }), { times: 1 });
  const observed = page.waitForRequest(opaqueWorker);
  const pending = page.evaluate(async password => {
    const sdk = await import(String("/dashboard/account.js"));
    try { await sdk.unlockWithPassword(password); return "opened"; }
    catch (error) { return (error as {code?: string}).code; }
  }, PASSWORD);
  await observed;
  await page.clock.fastForward(30_001);
  assert.equal(await pending, "opaque_unavailable");
  await page.evaluate(async password => {
    const sdk = await import(String("/dashboard/account.js"));
    await sdk.unlockWithPassword(password);
  }, PASSWORD);
  assert.deepEqual(errors, []);
  assert.equal(await page.locator("#mode").isVisible(), false);
  assert.equal(await page.locator(".top semality-appearance").isVisible(), false);
  await page.goto(origin + "/review/");

  await page.getByRole("heading", { name: "Conversations" }).waitFor();
  await page.reload();
  await page.getByRole("heading", { name: "Conversations" }).waitFor();
});

test("the indexed Tasks editor previews a weekly report and opens it after browser restart", { timeout: 90000 }, async (t) => {
  const previous = process.env.SELF_HOSTED_GMAIL_TASKS;
  process.env.SELF_HOSTED_GMAIL_TASKS = "true";
  t.after(() => {
    if (previous === undefined) delete process.env.SELF_HOSTED_GMAIL_TASKS;
    else process.env.SELF_HOSTED_GMAIL_TASKS = previous;
  });
  const folder = await mkdtemp(join(tmpdir(), "semality-report-browser-"));
  const demo = await openAccountsDemo({
    mail: { provider: "gmail", messages: [{
      id: "bill-1", subject: "Cedar Water invoice", body: "Payment scheduled for December 3, 2026.", hours: 3,
    }] },
  });
  let browser = await chromium.launchPersistentContext(folder, { headless: true });
  t.after(async () => {
    await browser.close();
    await demo.close();
    await rm(folder, { recursive: true, force: true });
  });
  const admin = await demo.mintBootstrap("report.admin");
  let page = browser.pages()[0];
  await page.goto(demo.origin + "/dashboard/#invite=" + admin.token);
  await gate(page).getByLabel("Password", { exact: true }).fill(PASSWORD);
  await gate(page).getByLabel("Confirm password").fill(PASSWORD);
  await gate(page).getByRole("button", { name: "Continue", exact: true }).click();
  await page.getByRole("link", { name: "Download phrase" }).click();
  await gate(page).getByLabel(/saved both separately/i).check();
  await gate(page).getByRole("button", { name: "Create account" }).click();
  await page.getByRole("link", { name: "Overview", exact: true }).waitFor();

  const user = await demo.run(identity.lookupAccount("report.admin"));
  assert.ok(user);
  const mapping = await demo.seedMailbox(user.id, "gmail", { indexed: true });
  await demo.seedMailbox(user.id, "gmail", { indexed: true, name: "Studio", sync: false });
  const profile = await (await page.request.get(demo.origin + "/api/account/recovery/review-key")).json();
  assert.ok(profile.key?.keyId);
  await page.goto(demo.origin + "/dashboard/tasks");
  await page.getByRole("button", { name: "New task", exact: true }).click();
  await page.getByRole("button", { name: "Weekly bills", exact: true }).click();
  const mailbox = page.getByLabel("Indexed Gmail mailbox");
  assert.equal(await mailbox.inputValue(), "");
  await mailbox.selectOption({ label: "Studio" });
  await page.getByLabel("Gmail labels", { exact: true }).fill("INBOX");
  await page.getByLabel(/Allow this task to search/).check();
  await mailbox.selectOption({ label: "Gmail" });
  const selected = await mailbox.inputValue();
  assert.equal(await page.getByLabel("Gmail labels", { exact: true }).inputValue(), "");
  assert.equal(await page.getByLabel(/Allow this task to search/).isChecked(), false);
  await page.getByLabel("Step 1 · Find bills").fill("Find bills from {{ run.week.monday }} to {{ run.week.sunday }}");
  const preview = page.locator("[data-report-preview]");
  const previewReady = Promise.withResolvers<void>(), releasePreview = Promise.withResolvers<void>();
  await page.route("**/api/workspace/actions", async route => {
    const response = await route.fetch();
    previewReady.resolve();
    await releasePreview.promise;
    await route.fulfill({ response });
  }, { times: 1 });
  await page.getByLabel("Gmail labels", { exact: true }).fill("INBOX");
  const previewButton = page.getByRole("button", { name: "Preview", exact: true });
  await previewButton.click();
  await previewReady.promise;
  try {
    await mailbox.selectOption({ label: "Studio" });
    await mailbox.selectOption({ label: "Gmail" });
  } finally {
    releasePreview.resolve();
  }
  await page.locator('[data-act="report-preview"]:enabled').waitFor();
  assert.equal(await preview.innerText(), "");
  await previewButton.click();
  await preview.getByText("Report period").waitFor();
  await preview.getByText("Next scheduled run", { exact: true }).waitFor();
  assert.match(await preview.innerText(), /Find bills from \d{4}-\d{2}-\d{2} to \d{4}-\d{2}-\d{2}/);
  await page.getByLabel(/Allow this task to search/).check();
  await page.getByRole("button", { name: "Save task", exact: true }).click();
  await page.getByRole("button", { name: "Run once", exact: true }).click();
  await page.getByText("Queued", { exact: true }).waitFor();

  await demo.run(Effect.gen(function* () {
    const db = yield* SqlClient.SqlClient;
    const [job] = yield* db<{ id: string; calendar: { received: { start: string; end: string } }; account_id: string }>`
      SELECT r.id,r.calendar,t.account_id FROM report_runs r JOIN report_tasks t
        ON (r.tenant_id,r.task_id)=(t.tenant_id,t.id) WHERE r.tenant_id=${mapping.tenant}`;
    assert.equal(job.account_id, selected);
    const recipient = yield* activeRecipient(mapping.tenant, profile.recipient, profile.key.keyId, profile.key.publicKey);
    assert.ok(recipient.hybrid, "the new account has a hybrid recipient before the report is written");
    assert.equal(recipient.hybrid.id, profile.hybrid.keyId);
    const [message] = yield* db<{ id: string; revision: number; payload: string; received: string }>`
      SELECT id,revision,payload,received_at::text AS received FROM messages WHERE tenant_id=${mapping.tenant}`;
    const snapshot = {
      sources: [{ id: message.id, revision: message.revision, digest: createHash("sha256").update(message.payload).digest("hex") }],
      cited: [message.id],
    };
    const hash = createHash("sha256").update(JSON.stringify(snapshot)).digest("hex");
    const envelope = yield* sealReview(mapping.tenant, job.account_id, job.id + "/" + hash, recipient, "semality-report-v1", {
      calendar: job.calendar, reasons: ["history_start_limit"], checkedUpdates: true,
      bills: [{
        biller: "Cedar Water", amount: "$48.27", due: "2026-12-03", status: "scheduled",
        notice: { id: message.id, subject: "Cedar Water invoice", quote: "Payment scheduled for December 3, 2026.",
          receivedAt: new Date(message.received).toISOString() },
      }],
    });
    const o = { tenant: mapping.tenant, key: demo.storageKey, token: "" };
    yield* db`UPDATE report_runs SET state='partial',key_id=${profile.key.keyId},envelope=${envelope},
      snapshot_box=${pack(o, "report-snapshot/" + job.id, JSON.stringify(snapshot))}
      WHERE tenant_id=${mapping.tenant} AND id=${job.id}`;
  }));

  await browser.close();
  browser = await chromium.launchPersistentContext(folder, { headless: true });
  page = browser.pages()[0];
  await page.goto(demo.origin + "/dashboard/tasks");
  await page.getByRole("button", { name: "Open report", exact: true }).click();
  await page.getByRole("heading", { name: "Weekly report", exact: true }).waitFor();
  await page.getByText("Cedar Water · $48.27", { exact: true }).waitFor();
  await page.getByText("The mailbox import starts after the requested lookback", { exact: true }).waitFor();
  await page.getByRole("button", { name: "Close", exact: true }).click();
  const other = await browser.newPage();
  await other.goto(demo.origin + "/dashboard/security");
  const forget = () => other.evaluate(async () =>
    (await import(String("/review/portable-vault.js"))).forgetPortableVault());
  await forget();
  const path = "**/api/account/vault/unlock";
  const release = Promise.withResolvers<void>();
  await page.route(path, async route => {
    const response = await route.fetch();
    await release.promise;
    await route.fulfill({ response });
  }, { times: 1 });
  const pending = page.evaluate(async password => {
    const sdk = await import(String("/dashboard/account.js"));
    try { await sdk.unlockWithPassword(password); return "opened"; }
    catch (error) { return (error as Error).name; }
  }, PASSWORD);
  try {
    await page.waitForRequest(path);
    await forget();
  } finally { release.resolve(); }
  assert.equal(await pending, "AbortError");
  await page.reload();
  assert.equal(await page.evaluate(async () =>
    !!await (await import(String("/review/portable-vault.js"))).unlockedVaultKey()), false);
  await page.getByRole("button", { name: "Open report", exact: true }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByLabel("Account password").fill(PASSWORD);
  await dialog.getByRole("button", { name: "Unlock", exact: true }).click();
  await page.getByText("Cedar Water · $48.27", { exact: true }).waitFor();
  await forget();
  await other.reload();
  await other.getByRole("button", { name: "Rotate recovery phrase", exact: true }).click();
  const rotation = other.getByRole("dialog");
  assert.equal(await rotation.getByLabel("Current recovery phrase").count(), 0);
  assert.equal(await rotation.getByLabel("Existing review passphrase").count(), 0);
  await rotation.getByLabel("Sign-in password").fill(PASSWORD);
  await rotation.getByLabel("I saved this new phrase separately.").check();
  await rotation.getByRole("button", { name: "Replace phrase" }).click();
  await other.getByText("Recovery phrase replaced. Keep the new phrase offline.").waitFor();
});

test(
  "a legacy owner transfers the original recipient and restores the same review after a code-only reset",
  { timeout: 90000 },
  async (t) => {
    const demo = await openAccountsDemo({mail: {provider: "gmail", messages: []}});
    t.after(demo.close);
    const browser = await chromium.launch();
    t.after(() => browser.close());
    const desktop = await browser.newPage();
    const phone = await browser.newPage({ viewport: { width: 393, height: 852 } });
    const username = "transfer.owner";
    const invitation = await demo.mintBootstrap(username);
    await desktop.goto(demo.origin + "/dashboard/");
    const fixture = await desktop.evaluate(
      async ({ username, token, password }) => {
        const sdk = await import(String("/dashboard/account.js"));
        const device = await import(String("/review/device-key.js"));
        const kit = await sdk.recoveryKitFor(username);
        // The old dashboard passed an already-encoded namespace to TextEncoder.
        const prefix = new TextEncoder().encode(String(new TextEncoder().encode("semality/password-code/v1:")));
        const bytes = new Uint8Array(prefix.length+kit.resetSecret.length);
        bytes.set(prefix);
        bytes.set(kit.resetSecret,prefix.length);
        const previousDigest = btoa(String.fromCharCode(...new Uint8Array(await crypto.subtle.digest("SHA-256",bytes)))).replaceAll("+","-").replaceAll("/","_").replaceAll("=","");
        if (previousDigest === kit.resetCodeDigest) throw Error("New browser generated a legacy reset digest");
        await sdk.accountCall("/api/account/signup", {
          username,
          password,
          inviteToken: token,
          phraseDigest: kit.phraseDigest,
          resetCodeDigest: previousDigest,
        });
        const profile = await sdk.accountReviewKey();
        await device.enrollKey(profile, kit.phrase, username, (body: unknown) =>
          sdk.accountCall("/v1/review/key", body),
        );
        return { recipient: await sdk.accountReviewKey(), phrase: kit.phrase, code: kit.resetCode };
      },
      { username, token: invitation.token, password: PASSWORD },
    );
    const old = fixture.recipient;
    const owner = (await demo.run(identity.lookupAccount(username)))!;
    await demo.seedMailbox(owner.id, "gmail", {sync: false});
    const grant = await desktop.request.post(demo.origin + "/api/workspace/actions", {
      headers: {origin: demo.origin, "x-semality-workspace": "1"},
      data: {action: "review.grant", providers: ["gmail"]},
    });
    assert.equal(grant.status(), 200);
    const [mailbox] = await demo.run(Effect.flatMap(SqlClient.SqlClient, db =>
      db<{account_id:string; collection_id:string}>`SELECT account_id,collection_id FROM mailbox_connections WHERE tenant_id=${old.tenant}`));
    const ref = {accountId: mailbox.account_id, messageId: randomUUID()};
    const recipient = await Effect.runPromise(importRecipient(old.recipient, old.key.keyId, old.key.publicKey));
    const originalEnvelope = await Effect.runPromise(sealReview(old.tenant, ref.accountId, ref.messageId, recipient,
      "semality-review-v1", {subject:"Saved before enrollment"}));
    await demo.run(Effect.flatMap(SqlClient.SqlClient, db =>
      db`INSERT INTO private_review_items(tenant_id,account_id,collection_id,id,principal_id,key_id,thread_id,received_at,folder_keys,seen_version,envelope)
        VALUES (${old.tenant},${ref.accountId},${mailbox.collection_id},${ref.messageId},${old.recipient},${old.key.keyId},
          ${ref.messageId},now(),'{}',1,${originalEnvelope})`));
    const checkOriginal = async (page: Page) => {
      const response = await page.request.get(demo.origin + "/v1/review/items/" + ref.accountId + "/" + ref.messageId);
      assert.equal(response.status(), 200);
      const { envelope } = await response.json();
      assert.equal(envelope, originalEnvelope);
      const content = await page.evaluate(
        async ({ envelope, keyId, ref }) => {
          const account = await import(String("/dashboard/account.js"));
          const portable = await import(String("/review/portable-vault.js"));
          const keyring = await import(String("/review/keyring.js"));
          const profile = await account.accountReviewKey();
          const key = await portable.openLegacyRecipient(profile);
          if (!key || profile.key.keyId !== keyId) return null;
          return (await keyring.openReview({ ...profile, key, keyId }, ref, envelope)).subject;
        },
        { envelope, keyId: old.key.keyId, ref },
      );
      assert.equal(content, "Saved before enrollment");
    };
    // Neither a cached device handle nor an incorrect phrase may replace the archive key.
    const incomplete = await desktop.evaluate(
      async ({ current, next, username }) => {
        const sdk = await import(String("/dashboard/account.js"));
        const wrong = await sdk.recoveryKitFor(username);
        try {
          await sdk.adoptVault(current, next, wrong.phrase, "");
          return true;
        } catch {
          return false;
        }
      },
      { current: PASSWORD, next: NEW_PASSWORD, username },
    );
    assert.equal(incomplete, false);
    assert.ok(!(await demo.run(identity.lookupAccount(username)))!.password_hash.startsWith("opaque-"));
    const wire: string[] = [];
    for (const page of [desktop, phone])
      page.on("request", (req) => wire.push(req.url() + (req.postData() ?? "")));
    await desktop.evaluate(
      async ({ current, next, phrase }) => {
        const sdk = await import(String("/dashboard/account.js"));
        await sdk.adoptVault(current, next, phrase, "");
      },
      { current: PASSWORD, next: NEW_PASSWORD, phrase: fixture.phrase },
    );
    await checkOriginal(desktop);
    await phone.goto(demo.origin + "/dashboard/");
    const wrongPassword = "a deliberately incorrect password";
    await phone.evaluate(
      async ({ username, wrongPassword }) => {
        const sdk = await import(String("/dashboard/account.js"));
        try {
          await sdk.accountLogin(username, wrongPassword);
        } catch (error) {
          if ((error as Error).message === "invalid_credentials") return;
          throw error;
        }
        throw Error("Expected authentication to fail");
      },
      { username, wrongPassword },
    );
    await signIn(phone, username, NEW_PASSWORD);
    await checkOriginal(phone);
    const resetPassword = "a newly recovered one password";
    await phone.evaluate(
      async ({ username, proof, newPassword }) => {
        const sdk = await import(String("/dashboard/account.js"));
        await sdk.accountPasswordReset({ username, method: "code", proof, newPassword });
      },
      { username, proof: fixture.code, newPassword: resetPassword },
    );
    assert.equal(
      await desktop.evaluate(async () => {
        const sdk = await import(String("/dashboard/account.js"));
        return (await sdk.accountSession()).authenticated;
      }),
      false,
    );
    await desktop.reload();
    await signIn(desktop, username, resetPassword);
    assert.equal(
      await desktop.evaluate(async () => {
        const sdk = await import(String("/dashboard/account.js"));
        const portable = await import(String("/review/portable-vault.js"));
        return (await portable.openLegacyRecipient(await sdk.accountReviewKey())) === null;
      }),
      true,
    );
    await desktop.evaluate(
      async ({ password, phrase }) => {
        const sdk = await import(String("/dashboard/account.js"));
        await sdk.restoreVault(password, phrase);
      },
      { password: resetPassword, phrase: fixture.phrase },
    );
    await checkOriginal(desktop);
    await phone.reload();
    await signIn(phone, username, resetPassword);
    await checkOriginal(phone);
    for (const secret of [NEW_PASSWORD, resetPassword, wrongPassword, fixture.phrase]) {
      assert.ok(
        wire.every((req) => !req.includes(secret)),
        "client-only secret in a request",
      );
    }
  },
);
async function passkeySignup(t: import("node:test").TestContext, hasPrf = true, interruptEnrollment = false, portable = false) {
  const demo = await openAccountsDemo({hostname:"localhost", mail:{provider:"gmail", messages:[]}});
  t.after(demo.close);
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const context = await browser.newContext();
  const page = await context.newPage();
  page.setDefaultTimeout(15000);
  const cdp = await context.newCDPSession(page);
  await cdp.send("WebAuthn.enable");
  const {authenticatorId} = await cdp.send("WebAuthn.addVirtualAuthenticator",{options:{
    protocol:"ctap2", ctap2Version:"ctap2_1", transport:"internal", hasResidentKey:true,
    hasUserVerification:true, isUserVerified:true, automaticPresenceSimulation:true, hasPrf,
  }});
  const username = "passkey.owner";
  const invite = await demo.mintBootstrap(username);
  await page.goto(demo.origin + "/dashboard/#invite=" + invite.token);
  const signup = gate(page);
  await signup.getByLabel("Password",{exact:true}).fill(PASSWORD);
  await signup.getByLabel("Confirm password").fill(PASSWORD);
  await signup.getByRole("button",{name:"Continue",exact:true}).click();
  const {phrase} = await captureKit(page);
  await signup.getByLabel("Set up a passkey after signup").check();
  await signup.getByLabel(/saved both separately/i).check();
  if (interruptEnrollment)
    await page.route("**/v1/review/key", route => route.fulfill({ status: 503 }), { times: 1 });
  if (!portable) {
    // Replay the pre-OPAQUE signup contract to exercise the original PRF
    // recipient, local remember prompt and legacy recovery tests below.
    await page.route("**/api/account/signup", route => {
      const {username, inviteToken, phraseDigest, resetCodeDigest} = route.request().postDataJSON();
      return route.continue({postData:JSON.stringify({username, inviteToken, phraseDigest, resetCodeDigest, password:PASSWORD})});
    }, {times:1});
  }
  await signup.getByRole("button",{name:"Create account"}).click();
  const modal = page.getByRole("dialog");
  await modal.getByRole("button", { name: "Create passkey" }).waitFor();
  return { demo, context, page, cdp, authenticatorId, username, phrase, modal };
}

test("expired and consumed signup passkey options require a fresh password confirmation", async t => {
  const { demo, page, modal } = await passkeySignup(t, false);
  const create = modal.getByRole("button", { name: "Create passkey" });
  const password = modal.getByLabel("Sign-in password");
  const options: string[] = [];
  page.on("response", async response => {
    if (response.url().endsWith("/passkeys/options"))
      options.push((await response.json()).challenge);
  });
  await page.clock.setFixedTime(new Date(Date.now() + 301_000));
  await create.click();
  await modal.getByText(/setup expired/).waitFor();
  assert.equal(await password.inputValue(), "");
  assert.equal(options.length, 0);
  await password.fill(PASSWORD);
  // Consume the next challenge before the authenticator finishes.
  await page.route("**/api/account/passkeys/finish", async route => {
    await demo.run(Effect.flatMap(SqlClient.SqlClient, db => db`DELETE FROM passkey_challenges`));
    await route.continue();
  }, { times: 1 });
  await create.click();
  await modal.getByText(/could not be verified/).waitFor();
  await password.fill(PASSWORD);
  await create.click();
  await page.getByText(/already remembers your review key/).waitFor();
  assert.equal(new Set(options).size, 3); // two registrations, one linking assertion
  assert.equal(await modal.isVisible(), false);
  const status = await (await page.request.get(demo.origin + "/api/account/recovery")).json();
  assert.deepEqual(status.passkeys.map((k: {key_id:string|null}) => k.key_id), [null]);
  await page.getByRole("link", { name: "Security", exact: true }).click();
  await page.getByText("This browser remembers your review key", { exact: true }).waitFor();
  // A replacement recipient can have the same wrap version. Simulate a poll
  // after another tab has replaced it, leaving only the original key here.
  const profile = await (await page.request.get(demo.origin + "/api/account/recovery/review-key")).json();
  const replacement = "replacement-recipient";
  await page.route("**/api/account/recovery", route =>
    route.fulfill({ json: { ...status, reviewKeyId: replacement } }));
  await page.route("**/api/account/recovery/review-key", route =>
    route.fulfill({ json: { ...profile, key: { ...profile.key, keyId: replacement } } }));
  await page.getByText("No review key saved in this browser", { exact: true }).waitFor();
});

test("passkey registration rolls back with its audit and retries reuse the committed review key", async t => {
  const { demo, page, modal } = await passkeySignup(t, false, true);
  const create = modal.getByRole("button", { name: "Create passkey" });
  let writes = 0;
  page.on("request", request => {
    if (request.method() === "POST" && request.url().endsWith("/v1/review/key")) writes++;
  });
  // The private, disposable test database rejects only this audit event.
  await demo.db.exec(`RESET ROLE;
    ALTER TABLE identity_events ADD CONSTRAINT reject_registration CHECK (action <> 'passkey.register');
    SET ROLE gateway_api;`);
  const [failed] = await Promise.all([page.waitForResponse("**/api/account/passkeys/finish"), create.click()]);
  assert.ok(failed.status() >= 500);
  const status = async () => (await page.request.get(demo.origin + "/api/account/recovery")).json();
  const before = await status();
  assert.ok(before.reviewKeyId);
  assert.deepEqual(before.passkeys, []);
  await demo.db.exec("RESET ROLE; ALTER TABLE identity_events DROP CONSTRAINT reject_registration; SET ROLE gateway_api;");
  await modal.getByLabel("Sign-in password").fill(PASSWORD);
  await create.click();
  await modal.getByRole("button", { name: "Remember this browser" }).waitFor();
  await modal.getByRole("button", { name: "Cancel" }).click();
  const after = await status();
  assert.equal(after.reviewKeyId, before.reviewKeyId);
  assert.equal(writes, 1);
  assert.equal(after.passkeys.length, 1);
  await page.goto(demo.origin + "/dashboard/security");
  await page.getByText("No review key saved in this browser", { exact: true }).waitFor();
});

test("locking defeats delayed passkey links and unlocks, and a failed save never reports restoration", async t => {
  const { demo, context, page, modal, phrase, username } = await passkeySignup(t);
  // Simulate signup on a provider that signs in without sharing PRF output.
  await page.evaluate(() => { PublicKeyCredential.prototype.getClientExtensionResults = () => ({}); });
  await modal.getByRole("button", { name: "Create passkey" }).click();
  await page.getByText(/already remembers your review key/).waitFor();
  const owner = (await demo.run(identity.lookupAccount(username)))!;
  await demo.seedMailbox(owner.id, "gmail", { sync: false });
  const grant = await page.request.post(demo.origin + "/api/workspace/actions", {
    headers: { origin: demo.origin, "x-semality-workspace": "1" },
    data: { action: "review.grant", providers: ["gmail"] },
  });
  assert.equal(grant.status(), 200);
  const other = await context.newPage();
  await other.goto(demo.origin + "/dashboard/review");
  const lock = (tab: Page) => tab.locator("#review-pane").getByRole("button", { name: "Lock Action Items" });
  await lock(other).waitFor();
  await page.goto(demo.origin + "/dashboard/security");
  await page.getByRole("button", { name: "Link passkey to reviews" }).click();
  await modal.getByLabel("Backup recovery phrase").fill(phrase);

  // Hold the already-verified server response while the user clicks Lock.
  async function delayFinish(start: Locator, whilePending: () => Promise<void>) {
    const release = Promise.withResolvers<void>();
    const path = "**/api/account/passkeys/finish";
    await page.route(path, async route => {
      const response = await route.fetch();
      await release.promise;
      await route.fulfill({ response });
    }, { times: 1 });
    try {
      await Promise.all([page.waitForRequest(path), start.click()]);
      await whilePending();
    } finally { release.resolve(); }
  }
  await delayFinish(modal.getByRole("button", { name: "Enable review unlock" }), async () => {
    await lock(other).click();
    await other.locator("#review-pane #vault").waitFor();
  });
  await page.getByText("Passkey linked. Action Items is still locked.").waitFor();
  await other.close();
  await page.getByRole("link", { name: "Action Items", exact: true }).click();
  const reader = page.locator("#review-pane");
  const unlock = reader.getByRole("button", { name: "Unlock with a passkey" });
  await unlock.waitFor();
  await delayFinish(unlock, async () => {
    await reader.getByRole("button", { name: "Use recovery phrase instead" }).click();
    await reader.getByLabel("Recovery phrase", { exact: true }).fill(phrase);
    await reader.getByRole("button", { name: "Open Action Items", exact: true }).click();
    await lock(page).click();
    await unlock.waitFor();
  });
  await reader.locator("#vault-passkey:enabled").waitFor();
  await page.reload();
  await unlock.waitFor();

  await page.getByRole("link", { name: "Security", exact: true }).click();
  await page.evaluate(() => { Object.defineProperty(window, "indexedDB", { value: undefined }); });
  await page.getByRole("button", { name: "Restore saved reviews" }).click();
  await page.getByText(/This browser could not save the key/).waitFor();
  await page.getByRole("link", { name: "Action Items", exact: true }).click();
  await unlock.click();
  await lock(page).waitFor();
  await page.reload();
  await unlock.waitFor();
});

test("a verified passkey signs in and opens the original review key after local storage is cleared", async t => {
  const { demo, context, page, cdp, authenticatorId, username, phrase, modal } = await passkeySignup(t);
  const bodies: Record<string, unknown>[] = [];
  page.on("request",req => {
    if (req.url().endsWith("/passkeys/finish")) bodies.push(req.postDataJSON());
  });
  await modal.getByRole("button",{name:"Create passkey"}).click();
  await page.getByText("Passkey ready for sign-in and review unlock.",{exact:true}).waitFor();
  const encrypted = await page.evaluate(async () => {
    const profile = await (await fetch("/api/account/recovery/review-key")).json();
    if (profile.unlockPasskeys.length !== 1) throw Error("Missing review-capable passkey");
    const key = await crypto.subtle.importKey("jwk",profile.key.publicKey,{name:"RSA-OAEP",hash:"SHA-256"},false,["encrypt"]);
    const ciphertext = await crypto.subtle.encrypt({name:"RSA-OAEP"},key,new TextEncoder().encode("existing saved review"));
    const path = "/review/device-key.js";
    await (await import(path)).forgetKey(profile);
    return Array.from(new Uint8Array(ciphertext));
  });
  await context.clearCookies();
  await page.reload();
  const login = page.getByRole("button",{name:"Sign in with a passkey"});
  await login.click();
  await page.getByRole("link",{name:"Overview",exact:true}).waitFor();
  const plaintext = await page.evaluate(async ({encrypted,phrase,username}) => {
    const profile = await (await fetch("/api/account/recovery/review-key")).json();
    const path = "/review/device-key.js";
    const {rememberedKey,restoreKey,forgetKey} = await import(path);
    const decrypt = async (key:CryptoKey) => new TextDecoder().decode(
      await crypto.subtle.decrypt({name:"RSA-OAEP"},key,Uint8Array.from(encrypted)));
    const first = await decrypt(await rememberedKey(profile));
    await forgetKey(profile);
    const passkeys = "/review/passkeys.js";
    const second = await decrypt(await (await import(passkeys)).unlockWithPasskey(profile));
    const backup = await decrypt((await restoreKey(profile,phrase,username)).key);
    return [first,second,backup];
  },{encrypted,phrase,username});
  assert.deepEqual(plaintext,Array(3).fill("existing saved review"));
  assert.ok(bodies.length >= 4);
  for (const body of bodies) {
    assert.deepEqual((body.credential as {clientExtensionResults:object}).clientExtensionResults,{});
    assert.ok(!JSON.stringify(body).includes(phrase));
  }
  const replay = await page.request.post(demo.origin + "/api/account/passkeys/finish", {
    headers:{origin:demo.origin,"x-semality-workspace":"1"},data:bodies.at(-1),
  });
  assert.equal(replay.status(),401);

  // A synced credential may sign in through a provider without PRF support.
  await context.clearCookies();
  await page.reload();
  await page.evaluate(() => { PublicKeyCredential.prototype.getClientExtensionResults = () => ({}); });
  await login.click();
  await page.getByText("Signed in. Use your recovery phrase to open saved reviews on this device.").waitFor();

  // A retired binding must neither advertise unlock nor prevent sign-in.
  await demo.run(Effect.flatMap(SqlClient.SqlClient, db =>
    db`UPDATE account_passkeys SET review_key_id='retired-key'`));
  const stale = await (await page.request.get(demo.origin + "/api/account/recovery")).json();
  assert.ok(stale.reviewKeyId);
  assert.equal(stale.passkeys[0].key_id, null);
  await context.clearCookies();
  await page.reload();
  await login.click();
  await page.getByRole("link",{name:"Overview",exact:true}).waitFor();
  await page.goto(demo.origin + "/dashboard/security");
  await page.getByText("Sign-in only", { exact:true }).waitFor();
  await page.getByRole("button",{name:"Remove",exact:true}).click();
  await modal.getByLabel("Sign-in password").fill(PASSWORD);
  await modal.getByRole("button",{name:"Remove passkey"}).click();
  await page.getByText("Passkey removed.",{exact:true}).waitFor();
  const existingSession = await context.cookies(demo.origin);
  await context.clearCookies();
  await page.goto(demo.origin + "/dashboard/");
  await login.click();
  await page.getByText("This passkey could not be verified. Try again or use your password.").waitFor();
  // Resume the still-valid historical session to exercise replacement enrollment.
  await context.addCookies(existingSession);
  await page.goto(demo.origin + "/dashboard/security");
  await page.getByRole("button",{name:"Add a passkey"}).click();
  await modal.getByLabel("Sign-in password").fill(PASSWORD);
  const backup = modal.getByLabel("Backup recovery phrase");
  assert.equal(await backup.evaluate(el => el.hasAttribute("required")), true);
  assert.equal(await backup.getAttribute("type"), "password");
  await backup.evaluate(el => {
    const clipboardData = new DataTransfer();
    clipboardData.setData("text/plain", "first\nsecond");
    el.dispatchEvent(new ClipboardEvent("paste", { clipboardData, bubbles:true, cancelable:true }));
  });
  assert.equal(await backup.inputValue(), "first second");
  await backup.fill("incorrect phrase");
  await modal.getByRole("button",{name:"Create passkey"}).click();
  await page.getByText(/That phrase could not open your review key/).waitFor();
  assert.equal((await (await page.request.get(demo.origin + "/api/account/recovery")).json()).passkeys.length, 0);
  await modal.getByLabel("Use this passkey for sign-in only").check();
  await modal.getByRole("button",{name:"Create passkey"}).click();
  await page.getByText("Sign-in only",{exact:true}).waitFor();

  const owner = (await demo.run(identity.lookupAccount(username)))!;
  await demo.seedMailbox(owner.id, "gmail", {sync:false});
  const grant = await page.request.post(demo.origin + "/api/workspace/actions", {
    headers:{origin:demo.origin,"x-semality-workspace":"1"}, data:{action:"review.grant",providers:["gmail"]},
  });
  assert.equal(grant.status(), 200);
  await page.evaluate(async () => {
    const profile = await (await fetch("/api/account/recovery/review-key")).json();
    const path = "/review/device-key.js";
    await (await import(path)).forgetKey(profile);
  });
  const actionItems = page.getByRole("link",{name:"Action Items",exact:true});
  await actionItems.click();
  await page.getByRole("link",{name:"Enable review unlock in Security"}).click();
  await page.getByRole("button",{name:"Enable review unlock"}).click();
  await modal.getByLabel("Backup recovery phrase").fill(phrase);
  await modal.getByRole("button",{name:"Enable review unlock"}).click();
  await page.getByText("Sign-in and review unlock",{exact:true}).waitFor();
  await actionItems.click();
  const reader = page.locator("#review-pane");
  await reader.getByRole("heading",{name:"Conversations"}).waitFor();
  await reader.getByRole("button",{name:"Lock Action Items"}).click();
  const unlock = reader.getByRole("button",{name:"Unlock with a passkey"});
  await unlock.waitFor();
  assert.equal(await reader.getByLabel("Recovery phrase",{exact:true}).isVisible(), false);
  await reader.getByRole("button",{name:"Use recovery phrase instead"}).click();
  await reader.getByLabel("Recovery phrase",{exact:true}).waitFor();
  await unlock.click();
  await reader.getByRole("heading",{name:"Conversations"}).waitFor();

  await cdp.send("WebAuthn.removeVirtualAuthenticator",{authenticatorId});
  await cdp.send("WebAuthn.addVirtualAuthenticator",{options:{
    protocol:"ctap2", transport:"internal", hasResidentKey:true, hasUserVerification:true,
    isUserVerified:true, automaticPresenceSimulation:true, hasPrf:false,
  }});
  const hasRememberedKey = (forget = false) => page.evaluate(async forget => {
    const profile = await (await fetch("/api/account/recovery/review-key")).json();
    const path = "/review/device-key.js";
    const { forgetKey, rememberedKey } = await import(path);
    if (forget) await forgetKey(profile);
    return !!await rememberedKey(profile);
  }, forget);
  assert.equal(await hasRememberedKey(true), false);
  await page.goto(demo.origin + "/dashboard/security");
  await page.getByRole("button",{name:"Add a passkey"}).click();
  await modal.getByLabel("Sign-in password").fill(PASSWORD);
  await modal.getByLabel("Backup recovery phrase").fill(phrase);
  await modal.getByRole("button",{name:"Create passkey"}).click();
  await modal.getByRole("button",{name:"Remember this browser"}).waitFor();
  assert.equal(await modal.getByLabel("Backup recovery phrase").count(), 0);
  await modal.getByRole("button",{name:"Cancel"}).click();
  assert.equal(await hasRememberedKey(), false);
  await page.getByText("No review key saved in this browser", {exact:true}).waitFor();
  await page.getByText("Sign-in only",{exact:true}).waitFor();
  await page.getByRole("button",{name:"Enable review unlock", exact:true}).click();
  await modal.getByLabel("Backup recovery phrase").fill(phrase);
  await modal.getByRole("button",{name:"Enable review unlock"}).click();
  await modal.getByRole("button",{name:"Remember this browser"}).click();
  await page.getByText("Reviews unlocked in this browser. Your passkey is set up for sign-in only.").waitFor();
  assert.equal(await hasRememberedKey(), true);
  await page.reload();
  await page.getByText("This browser remembers your review key", {exact:true}).waitFor();
  await page.getByText("Sign-in only", {exact:true}).waitFor();
  await page.getByRole("button", {name:"Link passkey to reviews"}).waitFor();
  await page.getByRole("link", {name:"Open Action Items"}).click();
  await reader.getByRole("heading",{name:"Conversations"}).waitFor();
  assert.ok(bodies.every(body => !JSON.stringify(body).includes(phrase)));
  await context.clearCookies();
  await page.goto(demo.origin + "/dashboard/");
  await login.click();
  await page.getByRole("link",{name:"Overview",exact:true}).waitFor();
  await actionItems.click();
  await reader.getByRole("heading",{name:"Conversations"}).waitFor();
  await reader.getByRole("button",{name:"Lock Action Items"}).click();
  await reader.getByRole("heading",{name:"Unlock Action Items"}).waitFor();
  assert.equal(await hasRememberedKey(), false);
  await page.getByRole("link",{name:"Security",exact:true}).click();
  await page.getByText("No review key saved in this browser", {exact:true}).waitFor();
  assert.equal(await page.getByRole("link", {name:"Open Action Items"}).count(), 0);
});

test("password-first accounts can reopen hybrid reviews with a linked passkey or backup phrase", async t => {
  const { page, context, username, phrase, modal, demo } = await passkeySignup(t, true, false, true);
  const {sealHybridRecord} = await import("../src/review-hpke.ts");
  await modal.getByRole("button", {name:"Create passkey"}).click();
  await page.getByText("Passkey ready for sign-in and review unlock.", {exact:true}).waitFor();
  const profile = await (await page.request.get(demo.origin + "/api/account/recovery/review-key")).json();
  assert.equal(profile.unlockPasskeys.length, 1);
  const envelope = await sealHybridRecord(profile.hybrid.keyId, Buffer.from(profile.hybrid.publicKey, "base64url"),
    profile.tenant, profile.recipient, "mailbox", "message", "semality-review-v1", {subject:"Original hybrid message"});
  await page.evaluate(async () => {
    const api = await import(String("/review/portable-vault.js"));
    await api.forgetPortableVault();
  });
  await context.clearCookies();
  await page.reload();
  const password = page.locator("#account-signin-button");
  assert.equal(await password.getAttribute("class"), "btn primary");
  const login = page.getByRole("button", {name:"Sign in with a passkey"});
  await login.click();
  await page.getByRole("link", {name:"Overview",exact:true}).waitFor();
  const check = () => page.evaluate(async ({username, envelope}) => {
    const sdk = await import(String("/dashboard/account.js"));
    const portable = await import(String("/review/portable-vault.js"));
    const hybrid = await import(String("/review/hybrid.js"));
    const profile = await sdk.accountReviewKey();
    const key = await portable.unlockedVaultKey(username);
    if (!key) return null;
    const reader = await hybrid.restoreHybridRecipient(key.key, profile.tenant, profile.recipient, profile.hybrid);
    try {
      const value = await hybrid.openHybridRecord({...profile, hybrid:reader}, {accountId:"mailbox",messageId:"message"},
        envelope, "semality-review-v1");
      return value.subject;
    } finally { reader.clear(); }
  }, {username,envelope});
  assert.equal(await check(), "Original hybrid message");
  const other = await context.newPage();
  await other.goto(demo.origin + "/dashboard/security");
  const lock = () => other.evaluate(async () =>
    (await import(String("/review/portable-vault.js"))).forgetPortableVault({ explicit: true }));
  await lock();
  const release = Promise.withResolvers<void>();
  const path = "**/api/account/passkeys/finish";
  await page.route(path, async route => {
    const response = await route.fetch();
    await release.promise;
    await route.fulfill({response});
  }, { times: 1 });
  const observed = page.waitForRequest(path);
  const opening = page.evaluate(async () => {
    const sdk = await import(String("/dashboard/account.js"));
    const passkeys = await import(String("/review/passkeys.js"));
    try { await passkeys.unlockWithPasskey(await sdk.accountReviewKey()); return "opened"; }
    catch (error) { return (error as Error).name; }
  });
  try {
    await observed;
    await lock();
  } finally { release.resolve(); }
  assert.equal(await opening, "AbortError");
  assert.equal(await check(), null);
  await context.clearCookies();
  await page.reload();
  await signIn(page, username, PASSWORD);
  assert.equal(await check(), "Original hybrid message");
  const owner = (await demo.run(identity.lookupAccount(username)))!;
  await demo.seedMailbox(owner.id,"gmail",{sync:false});
  const grant = await page.request.post(demo.origin + "/api/workspace/actions", {
    headers:{origin:demo.origin,"x-semality-workspace":"1"},data:{action:"review.grant",providers:["gmail"]},
  });
  assert.equal(grant.status(),200);
  await page.goto(demo.origin + "/dashboard/review");
  const reader = page.locator("#review-pane");
  await reader.getByRole("button",{name:"Lock Action Items"}).click();
  await reader.getByRole("button",{name:"Use recovery phrase instead"}).click();
  await reader.getByLabel("Recovery phrase",{exact:true}).fill(phrase);
  await reader.getByRole("button",{name:"Open Action Items",exact:true}).click();
  await reader.getByRole("heading",{name:"Conversations"}).waitFor();
  assert.equal(await check(), "Original hybrid message");
});

test("an owner confirms each app grant and can replace or revoke the one-time credential", { timeout: 60000 }, async t => {
  const demo = await openAccountsDemo({ mail: { provider: "gmail", messages: [] } });
  t.after(demo.close);
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(8000);
  const username = "app.owner";
  await page.goto(demo.origin);
  const { user } = await page.evaluate(async ({ username, password, inviteToken }) => {
    const sdk = await import(String("/dashboard/account.js"));
    const { phrase, phraseDigest, resetCodeDigest } = await sdk.recoveryKitFor(username);
    return sdk.accountSignup({ username, password, inviteToken, phraseDigest, resetCodeDigest }, phrase);
  }, { username, password: PASSWORD, inviteToken: (await demo.mintBootstrap(username)).token });
  const mapping = await demo.seedMailbox(user.id, "gmail", { indexed: true });
  await demo.seedMailbox(user.id, "hotmail", { sync: false });
  await page.goto(demo.origin + "/dashboard/integrations");
  const dialog = page.getByRole("dialog");
  const add = page.getByRole("button", { name: "Add app" });
  const save = dialog.getByRole("button", { name: "Create credential" });
  const edit = page.getByRole("button", { name: "Edit access" });
  const fill = async () => {
    await add.click();
    await dialog.getByLabel("App name").fill("Studio <reader>");
    await dialog.getByLabel(/Gmail/).check();
    assert.equal(await dialog.getByLabel(/Outlook/).count(), 0);
    assert.equal(await dialog.getByLabel(/Also read/).isChecked(), false);
    await dialog.getByLabel("Sign-in password").fill(PASSWORD);
  };
  const path = demo.origin + "/api/workspace/actions";
  const headers = { origin: demo.origin, "x-semality-workspace": "1" };
  const missing = await page.request.post(path, { headers, data: { action: "application.save" } });
  assert.equal(missing.status(), 401);
  await fill();
  // Another tab changes the collection after the user opens the consent form.
  await demo.writer(Effect.gen(function* () {
    const db = yield* SqlClient.SqlClient;
    yield* db`UPDATE mailbox_connections SET share_scope_version=share_scope_version+1
      WHERE tenant_id=${mapping.tenant} AND provider='gmail'`;
  }));
  await save.click();
  await dialog.getByText(/Mailbox access changed/).waitFor();
  await page.reload();
  await fill();
  const posted = page.waitForRequest(path);
  await save.click();
  const request = await posted;
  assert.equal(typeof request.postDataJSON().currentPassword, "object");
  assert.ok(!request.postData()!.includes(PASSWORD));
  const reveal = async () => {
    const token = await dialog.locator("code").innerText();
    assert.match(token, /^app_[a-f0-9]{64}$/);
    assert.ok(!await page.evaluate(t => JSON.stringify([localStorage,sessionStorage,history.state,location.href]).includes(t), token));
    await dialog.getByRole("button", { name: "Done" }).click();
    await dialog.locator("code").waitFor({ state: "detached" });
    return token;
  };
  const first = await reveal();
  await page.getByText("Studio <reader>", { exact: true }).waitFor();
  await page.setViewportSize({ width: 375, height: 812 });
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await edit.click();
  await dialog.getByLabel(/Also read/).check();
  await dialog.getByLabel("Sign-in password").fill(PASSWORD);
  await dialog.getByRole("button", { name: "Replace credential" }).click();
  const replacement = await reveal();
  assert.notEqual(replacement, first);
  await page.getByText(/Gmail · Search and read/).waitFor();
  await page.getByRole("button", { name: "Revoke", exact: true }).click();
  await dialog.getByLabel("Sign-in password").fill(PASSWORD);
  await dialog.getByRole("button", { name: "Revoke access" }).click();
  await edit.waitFor({ state: "detached" });
  assert.equal((await (await page.request.get(demo.origin + "/api/workspace/state")).json()).applications.length, 0);
});

for (const providerName of ["Gmail", "Gmail desktop", "Outlook.com", "Microsoft 365"])
test(providerName + " managed onboarding from browser consent through the first cited Action Item", { timeout: 90_000 }, async t => {
  const work = providerName === "Microsoft 365", desktop = providerName === "Gmail desktop";
  const personal = providerName === "Outlook.com", outlook = personal || work;
  const proxy = desktop ? await httpsProxy(t) : null;
  const directory = work ? randomUUID() : "consumers", client = randomUUID();
  const authority = "https://login.microsoftonline.com/" + directory + "/oauth2/v2.0/";
  const webLink = "https://" + (work ? "outlook.office365.com" : "outlook.live.com") + "/owa/?ItemID=fictional&viewmodel=ReadMessageItem";
  const scope = outlook ? "https://graph.microsoft.com/Mail.Read offline_access" : "https://www.googleapis.com/auth/gmail.readonly";
  let analyzed = 0;
  const detector = createHttpServer((req, res) => {
    assert.equal(req.url, "/analyze");
    req.resume();
    analyzed++;
    res.writeHead(200, { "content-type": "application/json" }).end("[]");
  }).listen(0, "127.0.0.1");
  await once(detector, "listening");
  t.after(() => detector.close());
  const endpoint = detector.address();
  assert.ok(endpoint && typeof endpoint === "object");
  const demo = await openAccountsDemo({
    env: work ? { MICROSOFT365_TENANT_ID: directory, MICROSOFT365_WEB_CLIENT_ID: client,
      MICROSOFT365_WEB_CLIENT_SECRET: "synthetic-work", PRESIDIO_URL: "http://127.0.0.1:" + endpoint.port + "/analyze" }
      : personal ? { HOTMAIL_WEB_CLIENT_ID: client, HOTMAIL_WEB_CLIENT_SECRET: "synthetic-personal",
        PRESIDIO_URL: "http://127.0.0.1:" + endpoint.port + "/analyze" }
      : proxy ? { GMAIL_CLIENT_ID: "synthetic-desktop", GMAIL_CLIENT_SECRET: "synthetic-secret",
        DASHBOARD_ORIGIN: proxy.origin, DASHBOARD_TRUST_PROXY: "true" }
      : { GMAIL_WEB_CLIENT_ID: "synthetic-google", GMAIL_WEB_CLIENT_SECRET: "synthetic-secret" },
    mail: outlook ? undefined : { provider: "gmail", messages: [{ id: "18a0000123456789", subject: SUBJECT, body: BODY, hours: 3 }] },
    embedded: { fixtureAttention: true },
  });
  t.after(demo.close);
  proxy?.forwardTo(demo.port);
  const origin = proxy?.origin ?? demo.origin;
  const real = fetch;
  let exchanges = 0, refreshes = 0;
  const receivedDateTime = new Date(Date.now() - 3 * 3600_000).toISOString();
  t.mock.method(globalThis, "fetch", async (input: string | URL, init?: RequestInit) => {
    const url = new URL(input);
    if (url.hostname === "127.0.0.1") return real(input, init);
    if (outlook && url.origin === "https://graph.microsoft.com") {
      assert.equal(init?.method, "GET");
      assert.equal(new Headers(init.headers).get("authorization"), "Bearer synthetic-access");
      const inbox = { id: "box", displayName: "Posteingang", isHidden: false };
      const message = { id: "fictional", parentFolderId: "box", receivedDateTime };
      const path = url.pathname;
      if (path === "/v1.0/me/mailFolders/inbox") return Response.json(inbox);
      if (/^\/v1\.0\/me\/mailFolders\/(deleteditems|junkemail|searchfolders)$/.test(path))
        return Response.json({ id: path.split("/").at(-1) });
      if (path === "/v1.0/me/mailFolders") return Response.json({ value: [{ ...inbox, parentFolderId: "root", childFolderCount: 0 }] });
      if (path === "/v1.0/me/mailFolders/box/messages/delta")
        return Response.json({ value: [message], "@odata.deltaLink": url.origin + path + "?$deltatoken=checkpoint" });
      if (path === "/v1.0/me/messages") {
        assert.equal(url.searchParams.get("$select"), "id");
        return Response.json({ value: [{ id: message.id }] });
      }
      if (path === "/v1.0/me/messages/fictional") return Response.json(message);
      assert.equal(path, "/v1.0/me/mailFolders/box/messages/fictional");
      return Response.json({ ...message, conversationId: "thread", isRead: false, webLink,
        subject: SUBJECT, body: { contentType: "text", content: BODY } });
    }
    assert.equal(url.href, outlook ? authority + "token" : "https://oauth2.googleapis.com/token");
    const params = new URLSearchParams(String(init?.body));
    if (desktop) assert.equal(params.get("client_id"), "synthetic-desktop");
    if (outlook && params.get("grant_type") === "refresh_token") {
      assert.equal(params.get("refresh_token"), "synthetic-refresh");
      refreshes++;
    } else {
      assert.equal(params.get("code"), "fictional");
      exchanges++;
    }
    return Response.json({
      access_token: "synthetic-access", refresh_token: "synthetic-refresh", token_type: "Bearer",
      scope,
    });
  });
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const context = await browser.newContext({ ignoreHTTPSErrors: desktop });
  context.setDefaultTimeout(12_000);
  const errors: string[] = [];
  context.on("page", p => p.on("pageerror", error => errors.push(error.message)));
  await context.route("**/*", async route => {
    let url = new URL(route.request().url());
    if (url.origin === origin) return route.continue();
    if (desktop && url.hostname === "127.0.0.1") {
      if (url.pathname === "/") return route.continue();
      assert.match(url.pathname, /^\/start\/[\w-]{43}$/);
      // Exercise the actual start redirect but serve consent locally.
      const start = await route.fetch({ maxRedirects: 0 });
      assert.equal(start.status(), 303);
      url = new URL(start.headers().location);
    }
    if (outlook ? url.origin + url.pathname !== authority + "authorize" : url.origin !== "https://accounts.google.com") {
      errors.push("Unexpected browser request");
      return route.abort();
    }
    const redirect = new URL(url.searchParams.get("redirect_uri")!);
    if (desktop) assert.match(redirect.href, /^http:\/\/127\.0\.0\.1:\d+\/$/);
    else assert.equal(redirect.href, demo.origin + "/api/account/oauth/" + (work ? "microsoft365" : personal ? "hotmail" : "gmail") + "/callback");
    assert.equal(url.searchParams.get("scope"), scope);
    const state = url.searchParams.get("state")!;
    assert.match(state, /^[A-Za-z0-9_-]{43}$/);
    await route.fulfill({
      contentType: "text/html",
      body: `<a href="${redirect}?state=${state}&amp;code=fictional">Approve</a>
        <a href="${redirect}?state=${state}&amp;error=access_denied">Deny</a>`,
    });
  });
  const invite = await demo.mintBootstrap("consent.owner");
  const page = await context.newPage();
  const start = performance.now();
  await page.goto(origin + "/dashboard/#invite=" + invite.token);
  const signup = gate(page);
  await signup.getByLabel("Password", { exact: true }).fill(PASSWORD);
  await signup.getByLabel("Confirm password").fill(PASSWORD);
  await signup.getByRole("button", { name: "Continue", exact: true }).click();
  await page.getByRole("link", { name: "Download phrase" }).click();
  await signup.getByLabel(/saved both separately/i).check();
  await signup.getByRole("button", { name: "Create account" }).click();
  const link = (name: string) => page.getByRole("link", { name, exact: true }).click();
  const button = (name: string) => page.getByRole("button", { name, exact: true }).click();
  await page.getByRole("link", { name: /Connect a mailbox/ }).click();
  const add = page.getByRole("button", { name: "Add connection", exact: true });
  await add.waitFor();
  assert.equal(await page.getByRole("article").count(), 0);
  if (work) await page.setViewportSize({ width: 375, height: 812 });
  const enrolled = performance.now();
  const consent = async (decision: "Approve" | "Deny") => {
    await add.click();
    const modal = page.getByRole("dialog");
    assert.equal(await modal.getByRole("radio", { name: "Outlook", exact: true }).count(), 1);
    await modal.getByRole("radio", { name: "Outlook" }).check();
    await modal.getByRole("radio", { name: "Work or school" }).check();
    assert.equal(await modal.getByRole("button", { name: "Continue with Microsoft" }).isEnabled(), work);
    if (personal) await modal.getByRole("radio", { name: "Personal" }).check();
    if (!outlook) await modal.getByRole("radio", { name: "Gmail" }).check();
    if (desktop) await modal.getByText(/computer running Semality/).waitFor();
    await modal.getByLabel("Connection name").fill(providerName);
    await modal.getByText(/last 30 days of your Inbox/).waitFor();
    if (work) await modal.getByText(/organization approves/).waitFor();
    assert.ok(await modal.evaluate(element => element.scrollWidth <= element.clientWidth));
    await modal.getByRole("button", { name: outlook ? "Continue with Microsoft" : "Continue with Google" }).click();
    const approve = page.getByRole("link", { name: decision });
    await approve.waitFor();
    const submitted = performance.now();
    await approve.click();
    if (decision === "Deny") await page.locator("#notice").filter({ hasText: /could not be completed/ }).waitFor();
    else await page.getByRole("button", { name: "Configure", exact: true }).waitFor();
    assert.equal(page.url(), origin + "/dashboard/integrations");
    return submitted;
  };
  await consent("Deny");
  await page.locator("#notice").filter({ hasText: /could not be completed/ }).waitFor();
  assert.equal(exchanges, 0);
  const retry = performance.now();
  const approved = await consent("Approve");
  await page.getByText(/Private reviews/).waitFor();
  assert.equal(exchanges, 1);
  const sync = async () => {
    await button("Sync now");
    await page.locator("#notice").filter({ hasText: /sync (completed|is running)/ }).waitFor();
  };
  if (work) {
    assert.equal(await page.getByRole("button", { name: "Sync now" }).count(), 0);
    assert.equal(refreshes, 0);
    await link("Set up Action Items");
    await page.setViewportSize({ width: 1280, height: 900 });
  } else {
    await sync();
    await link("Set up Action Items");
  }
  await page.getByRole("checkbox", { name: providerName, exact: true }).check();
  await button("Save mailbox access");
  if (work) await page.getByRole("dialog").getByText(/configured model can see selected work mail/).waitFor();
  await button("Update access");
  await page.locator("#notice").filter({ hasText: /updated/i }).waitFor();
  if (work) {
    await link("Integrations");
    await sync();
  }
  await link("Action Items");
  const review = page.locator("#review-pane");
  await review.locator("#rows .row").filter({ hasText: SUBJECT }).click();
  await review.locator("blockquote.evidence").filter({ hasText: BODY }).waitFor();
  if (outlook) await review.locator(".mail-preview .full-body").filter({ hasText: BODY }).waitFor();
  const source = await review.getByRole("link", { name: "Open original" }).getAttribute("href");
  assert.equal(source, outlook ? webLink : "https://mail.google.com/mail/#all/18a0000123456789");
  if (outlook) {
    assert.equal(refreshes, 2, "one sync and one owner-requested preview");
    assert.equal(analyzed, 2);
  }
  const cited = performance.now();
  assert.deepEqual(errors, []);
  t.diagnostic(JSON.stringify({ engine: browser.browserType().name(), version: browser.version(), messages: 1, simulatedProvider: true,
    enrollmentMs: Math.round(enrolled - start), retryToEvidenceMs: Math.round(cited - retry),
    consentToEvidenceMs: Math.round(cited - approved), includingDenialMs: Math.round(cited - start) }));
});
