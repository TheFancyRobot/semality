import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { test } from "node:test";
import { client, ready } from "@serenity-kit/opaque";
import { enrollmentDigests, openAccountsDemo, randomKitSecrets } from "../scripts/accounts-demo.ts";
import { accountProofs } from "./fixtures/account-proofs.ts";

const startPath = "/api/account/opaque/start";
const loginPath = "/api/account/login";
const signupPath = "/api/account/signup";
const unlockPath = "/api/account/vault/unlock";
const password = "a dedicated synthetic password";
const username = "protocol.owner";
const frame = () => randomBytes(60).toString("base64url");

test("OPAQUE challenges bind the operation and session, expire and can be used once", async (t) => {
  const demo = await openAccountsDemo();
  t.after(demo.close);
  const post = (path: string, body: unknown, cookie?: string) => demo.call("POST", path, body, cookie);
  const credentialsClient = accountProofs(demo, username, password);
  const { proof } = credentialsClient;
  const registrationRecord = await credentialsClient.registrationRecord();
  const { phraseProof, resetCode } = randomKitSecrets();
  const credentials = {
    username,
    inviteToken: (await demo.mintBootstrap(username)).token,
    ...enrollmentDigests(phraseProof, resetCode),
    vault: { vaultId: randomUUID(), passwordWrap: frame(), recoveryWrap: frame() },
  };
  const other = await proof("register", { registrationRecord, target: "/api/account/password/reset" });
  assert.equal((await post(signupPath, { ...credentials, registrationProof: other })).status, 401);
  const registrationProof = await proof("register", { registrationRecord, target: signupPath });
  const created = await post(signupPath, { ...credentials, registrationProof });
  assert.equal(created.status, 201);
  const original = demo.cookieOf(created);
  const loginProof = await proof("login");
  const login = await post(loginPath, { username, loginProof });
  assert.equal(login.status, 200);
  assert.equal((await post(loginPath, { username, loginProof })).status, 401);
  const second = demo.cookieOf(login);
  const fromSecond = await proof("step", { target: unlockPath }, second);
  assert.equal((await post(unlockPath, { currentPassword: fromSecond }, original)).status, 401);
  const forBilling = await proof("step", { target: "/api/account/billing" }, original);
  assert.equal((await post(unlockPath, { currentPassword: forBilling }, original)).status, 401);
  const own = await proof("step", { target: unlockPath }, original);
  assert.equal((await post(unlockPath, { currentPassword: own }, original)).status, 200);
  const expired = await proof("login");
  await demo.db.exec(
    "BEGIN; SET LOCAL ROLE NONE; UPDATE opaque_login_challenges SET expires_at=now()-interval '1 second'; COMMIT",
  );
  assert.equal((await post(loginPath, { username, loginProof: expired })).status, 401);
  assert.equal((await post(loginPath, { username, password })).status, 401);
});

test("unauthenticated OPRF blind evaluations are bounded across registration and login", async (t) => {
  const demo = await openAccountsDemo();
  t.after(demo.close);
  await ready;
  const { startLoginRequest } = client.startLogin({ password });
  const { registrationRequest } = client.startRegistration({ password });
  for (let i = 0; i < 10; i++) {
    const body =
      i % 2 ? { purpose: "login", startLoginRequest } : { purpose: "registration", registrationRequest };
    assert.equal((await demo.call("POST", startPath, { username, ...body })).status, 200);
  }
  const limited = await demo.call("POST", startPath, {
    username,
    purpose: "registration",
    registrationRequest,
  });
  assert.equal(limited.status, 429);
  assert.ok(limited.headers.has("retry-after"));
});
