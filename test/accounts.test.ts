import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { Effect } from "effect";
import { SqlClient } from "effect/sql";
import {
  enrollmentDigests,
  openAccountsDemo,
  randomKitSecrets,
} from "../scripts/accounts-demo.ts";
import { decrypt, encrypt } from "../src/privacy.ts";
import { reviewPrincipal } from "../src/review-grant.ts";
import { ensureOwner } from "../src/mailbox-sync.ts";
import { MailboxOwner } from "../src/workspace/owner.ts";
import { changeApplication } from "../src/workspace/applications.ts";
import * as identity from "../src/identity/store.ts";
import { parseIdentityConfig } from "../src/identity/auth.ts";
import { accountProofs } from "./fixtures/account-proofs.ts";
import { verifyPassword } from "../src/identity/auth.ts";
import { request } from "node:http";
import { Agent } from "node:http";
import { portOf } from "../src/workspace/server.ts";
import { detector } from "./fixtures/privacy-detector.ts";
// fetch forbids setting Host, so Host rejection needs a raw client request. A
// non-keep-alive agent keeps pooled sockets from outliving the test file.
const rawAgent = new Agent({ keepAlive: false });
const raw = (
  port: number,
  path: string,
  headers: Record<string, string>,
  method = "GET",
  body?: string,
) =>
  new Promise<{ status: number; body: string }>((resolve) => {
    const req = request(
      { host: "127.0.0.1", port, path, headers, method, agent: rawAgent },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("end", () => {
          req.destroy();
          resolve({
            status: res.statusCode ?? 0,
            body: Buffer.concat(chunks).toString(),
          });
        });
      },
    );
    req.end(body);
  });

const PASSWORD = "correct horse battery staple";
// Digests exactly as the enrollment screen would transmit them.
const kit = () => {
  const secrets = randomKitSecrets();
  return enrollmentDigests(secrets.phraseProof, secrets.resetCode);
};
const token = (cookie: string) => cookie.slice(cookie.indexOf("=") + 1);
const sessionDigest = (
  demo: Demo,
  cookie: string,
) => demo.digest(token(cookie));
// Metering windows persist in the database, so each case clears them first.
const unmetered = (demo: Demo) => demo.run(identity.clearMetering());
type Demo = Awaited<ReturnType<typeof openAccountsDemo>>;

test("signup is refused until the first administrator exists, then a bound invite works", async (t) => {
  const demo = await openAccountsDemo();
  t.after(demo.close);
  await unmetered(demo);
  const session = await demo.call("GET", "/api/account/session");
  assert.equal(session.status, 200);
  assert.deepEqual(await session.json(), {
    authenticated: false,
    publicSignup: false,
  });
  const cold = await demo.call("POST", "/api/account/signup", {
    username: "first.admin",
    password: PASSWORD,
    ...kit(),
  });
  assert.equal(cold.status, 400);
  assert.equal((await cold.json()).code, "signup_unavailable");
  assert.equal(await demo.run(identity.accountCount()), 0);

  const minted = await demo.mintBootstrap("first.admin");
  assert.match(minted.token, /^[A-Za-z0-9_-]{43}$/);
  // A bound invite refuses the wrong username without disclosing it.
  const mismatch = await demo.call("POST", "/api/account/signup", {
    username: "someone.else",
    password: PASSWORD,
    inviteToken: minted.token,
    ...kit(),
  });
  assert.equal(mismatch.status, 400);
  assert.equal((await mismatch.json()).code, "signup_unavailable");
  assert.equal(await demo.run(identity.accountCount()), 0);
  // No arbitrary role, organization or legacy target is honored.
  const created = await demo.call("POST", "/api/account/signup", {
    username: "first.admin",
    password: PASSWORD,
    inviteToken: minted.token,
    role: "superadmin",
    tenantId: randomBytes(16).toString("hex"),
    ...kit(),
  });
  assert.equal(created.status, 201);
  const body = await created.json();
  assert.equal(body.user.role, "superadmin");
  assert.equal(body.publicSignup, false);
  assert.equal((await demo.run(identity.listAccounts())).length, 1);
  // The bootstrap row is consumed, so it cannot enroll a second administrator.
  const replay = await demo.call("POST", "/api/account/signup", {
    username: "attacker",
    password: PASSWORD,
    inviteToken: minted.token,
    ...kit(),
  });
  assert.equal(replay.status, 400);
  assert.equal((await demo.run(identity.listAccounts())).length, 1);
  // A second bootstrap cannot race the first enrollment.
  const again = await demo.mintBootstrap("second.admin").then(
    () => "minted",
    (err: { code?: string }) => err?.code,
  );
  assert.equal(again, "already_initialized");
});

test("password policy is input-specific and never discloses accounts", async (t) => {
  const demo = await openAccountsDemo();
  t.after(demo.close);
  await unmetered(demo);
  const minted = await demo.mintBootstrap("owner.one");
  // Length boundaries are input errors, not account answers.
  for (const password of ["short1", "a".repeat(14), "b".repeat(129)]) {
    const denied = await demo.call("POST", "/api/account/signup", {
      username: "owner.one",
      password,
      inviteToken: minted.token,
      ...kit(),
    });
    assert.equal(denied.status, 400, password);
    assert.equal((await denied.json()).code, "invalid_password", password);
    assert.equal(await demo.run(identity.accountCount()), 0);
  }
  // A whole-password match to the pinned SecLists entry is rejected as weak.
  for (const [username, password] of [
    ["owner.one", "films+pic+galeries"],
  ] as const) {
    const denied = await demo.call("POST", "/api/account/signup", {
      username,
      password,
      inviteToken: minted.token,
      ...kit(),
    });
    assert.equal(denied.status, 400, password);
    assert.equal((await denied.json()).code, "weak_password", password);
    assert.equal(await demo.run(identity.accountCount()), 0);
  }
  const named = await demo.mintBootstrap("very.long.user.name");
  const sameAsName = await demo.call("POST", "/api/account/signup", {
    username: "very.long.user.name",
    password: "very.long.user.name",
    inviteToken: named.token,
    ...kit(),
  });
  assert.equal(sameAsName.status, 400);
  assert.equal((await sameAsName.json()).code, "weak_password");
  // NFC-normalized secrets are the contract: decomposition enrolls, the
  // composed form verifies against the historical hash.
  const decomposed = "cafe\u0301".repeat(5) + "tailpad";
  const composed = decomposed.normalize("NFC");
  assert.notEqual(decomposed, composed);
  const second = await demo.mintBootstrap("owner.two");
  const signed = await demo.call("POST", "/api/account/signup", {
    username: "owner.two",
    password: decomposed,
    inviteToken: second.token,
    ...kit(),
  });
  assert.equal(signed.status, 201);
  const [ghost, wrongPassword] = await Promise.all([
    demo.call("POST", "/api/account/login", {
      username: "nobody.at.all",
      password: PASSWORD,
    }),
    demo.call("POST", "/api/account/login", {
      username: "owner.two",
      password: "totally wrong password",
    }),
  ]);
  assert.equal(ghost.status, 401);
  assert.equal(wrongPassword.status, 401);
  assert.deepEqual(await ghost.json(), await wrongPassword.json());
  const oldAccount = (await demo.run(identity.lookupAccount("owner.two")))!;
  assert.ok(await verifyPassword(composed, oldAccount.password_hash));
  const retired = await demo.call("POST", "/api/account/login", { username: "owner.two", password: composed });
  assert.equal(retired.status, 401);
  assert.equal(retired.headers.has("set-cookie"), false);
});

test("sessions: no fixation, idle and absolute expiry, revocation, reset ordering", async (t) => {
  const demo = await openAccountsDemo();
  t.after(demo.close);
  await unmetered(demo);
  const username = "session.owner";
  const client = accountProofs(demo, username, PASSWORD);
  const next = accountProofs(demo, username, "another good passphrase");
  const vaultId = randomUUID();
  const frame = () => randomBytes(60).toString("base64url");
  const signupPath = "/api/account/signup";
  const registrationRecord = await client.registrationRecord();
  const signup = await demo.call("POST", signupPath, {
    username, inviteToken: (await demo.mintBootstrap(username)).token, ...kit(),
    vault: { vaultId, passwordWrap: frame(), recoveryWrap: frame() },
    registrationProof: await client.proof("register", { registrationRecord, target: signupPath }),
  });
  assert.equal(signup.status, 201);
  const first = demo.cookieOf(signup);
  const signIn = async (credential: typeof client, cookie = "") =>
    demo.call("POST", "/api/account/login", { username, loginProof: await credential.proof("login") }, cookie);
  const login = await signIn(client, first);
  assert.equal(login.status, 200);
  const issued = login.headers.get("set-cookie")!;
  const cookie = demo.cookieOf(login);
  assert.match(issued, /^semality_loopback_session=[A-Za-z0-9_-]{43}/);
  assert.match(issued, /HttpOnly/);
  assert.match(issued, /SameSite=Strict/);
  assert.match(issued, /Path=\//);
  assert.match(issued, /Max-Age=28800/);
  assert.ok(!issued.includes("Domain="));
  assert.ok(!issued.includes("Secure"), "loopback http sets no Secure flag");
  // Login issues a fresh session and revokes the incoming one: no fixation.
  assert.equal(
    await demo.run(identity.sessionAlive(sessionDigest(demo, first))),
    false,
  );
  assert.equal(
    (await demo.call("GET", "/api/workspace/state", undefined, first)).status,
    401,
  );
  const anonymous = await (
    await demo.call("GET", "/api/account/session", undefined, first)
  ).json();
  assert.equal(anonymous.authenticated, false);
  const mine = await (
    await demo.call("GET", "/api/account/session", undefined, cookie)
  ).json();
  assert.equal(mine.authenticated, true);
  assert.equal(mine.user.role, "superadmin");
  assert.ok(mine.workspace);
  // Ambiguous credentials are refused rather than guessed.
  assert.equal(
    (
      await demo.call(
        "GET",
        "/api/workspace/state",
        undefined,
        [cookie, cookie].join("; "),
      )
    ).status,
    401,
  );
  const id = mine.user.id as string;
  // Idle window closes inside the absolute 8 hour cap.
  await demo.run(identity.forceIdle(id, 31));
  assert.equal(
    (await demo.call("GET", "/api/workspace/state", undefined, cookie)).status,
    401,
  );
  const second = await signIn(client);
  const fresh = demo.cookieOf(second);
  // A polling read leaves last_seen_at alone; a deliberate action moves it.
  await demo.run(identity.forceIdle(id, 3));
  const before = await demo.run(identity.sessionLastSeen(token(fresh)));
  for (const path of [
    "/api/account/session",
    "/api/workspace/state",
    "/api/admin/state",
  ])
    await demo.call("GET", path, undefined, fresh);
  assert.equal(
    await demo.run(identity.sessionLastSeen(token(fresh))),
    before,
    "polling must not extend the idle window",
  );
  await demo.call(
    "POST",
    "/api/workspace/actions",
    { action: "workspace.save", name: "Renamed workspace" },
    fresh,
  );
  assert.notEqual(
    await demo.run(identity.sessionLastSeen(token(fresh))),
    before,
    "a deliberate action refreshes the idle window",
  );
  await demo.call("POST", "/api/account/logout", {}, fresh);
  assert.equal(
    (await demo.call("GET", "/api/workspace/state", undefined, fresh)).status,
    401,
  );
  // Absolute expiry wins over recent activity.
  const third = await signIn(client);
  const doomed = demo.cookieOf(third);
  await demo.run(identity.forceAbsolute(token(doomed), 9));
  assert.equal(
    (await demo.call("GET", "/api/workspace/state", undefined, doomed)).status,
    401,
  );
  // A password change revokes every session and issues none.
  const survivor = await signIn(client);
  const admin = demo.cookieOf(survivor);
  const other = await signIn(client);
  const oldProof = await client.proof("login");
  const target = "/api/account/password/change";
  const changed = await demo.call(
    "POST",
    "/api/account/password/change",
    {
      currentPassword: await client.proof("step", { target }, admin),
      registrationProof: await next.proof("register", { target, registrationRecord: await next.registrationRecord() }, admin),
      vaultId, revision: "1", passwordWrap: frame(),
    },
    admin,
  );
  assert.equal(changed.status, 200);
  assert.equal(
    (await demo.call("GET", "/api/workspace/state", undefined, admin)).status,
    401,
  );
  assert.equal(
    (
      await demo.call(
        "GET",
        "/api/workspace/state",
        undefined,
        demo.cookieOf(other),
      )
    ).status,
    401,
  );
  assert.match(changed.headers.get("set-cookie")!, /Max-Age=0/);
  // Old credentials stop working, the new one logs in.
  assert.equal(
    (
      await demo.call("POST", "/api/account/login", { username, loginProof: oldProof })
    ).status,
    401,
  );
  assert.equal(
    (
      await signIn(next)
    ).status,
    200,
  );
  // Logout is idempotent and clears the cookie even when already expired.
  const stale =
    "semality_loopback_session=" + randomBytes(32).toString("base64url");
  const logout = await demo.call("POST", "/api/account/logout", {}, stale);
  assert.equal(logout.status, 200);
  assert.match(logout.headers.get("set-cookie")!, /Max-Age=0/);
  // A restart keeps sessions durable: identity lives in PostgreSQL only.
  const durable = await signIn(next);
  const held = demo.cookieOf(durable);
  assert.equal(
    await demo.run(identity.sessionAlive(sessionDigest(demo, held))),
    true,
  );
});

test("public signup grants an account admin role and one private workspace", async (t) => {
  const demo = await openAccountsDemo({ publicSignup: true });
  t.after(demo.close);
  await unmetered(demo);
  // Before the first administrator enrolls, public signup stays unavailable.
  const early = await demo.call("POST", "/api/account/signup", {
    username: "early.adopter",
    password: PASSWORD,
    ...kit(),
  });
  assert.equal((await early.json()).code, "signup_unavailable");
  const boot = await demo.mintBootstrap("root.admin");
  const admin = await demo.call("POST", "/api/account/signup", {
    username: "root.admin",
    password: PASSWORD,
    inviteToken: boot.token,
    ...kit(),
  });
  assert.equal(admin.status, 201);
  assert.equal(
    (await (await demo.call("GET", "/api/account/session")).json()).publicSignup,
    true,
  );
  const joined = await demo.call("POST", "/api/account/signup", {
    username: "late.user",
    password: PASSWORD,
    role: "superadmin",
    ...kit(),
  });
  assert.equal(joined.status, 201);
  const body = await joined.json();
  assert.equal(body.user.role, "admin");
  const userCookie = demo.cookieOf(joined);
  const state = await (
    await demo.call("GET", "/api/workspace/state", undefined, userCookie)
  ).json();
  assert.equal(state.account.role, "admin");
  assert.equal(state.sample, false);
  assert.ok(state.workspace);
  assert.ok(!JSON.stringify(state).includes("review_"));
  const second = await demo.call("POST", "/api/account/signup", {
    username: "second.user",
    password: PASSWORD,
    ...kit(),
  });
  const first = await demo.run(identity.workspaceMapping(body.user.id));
  const other = await demo.run(
    identity.workspaceMapping((await second.json()).user.id),
  );
  assert.notEqual(first!.tenant, other!.tenant);
  assert.notEqual(first!.review_principal, other!.review_principal);
  // A deployment user has no instance administration.
  const denied = await demo.call("GET", "/api/admin/state", undefined, userCookie);
  assert.equal(denied.status, 403);
  assert.equal((await denied.json()).code, "forbidden");
  const action = await demo.call(
    "POST",
    "/api/admin/actions",
    { action: "invite.create", username: "self.promote", currentPassword: PASSWORD },
    userCookie,
  );
  assert.equal(action.status, 403);
});

test("superadmins control runtime flags and configured inference profiles across account scopes", async (t) => {
  const demo = await openAccountsDemo({ env: {
    INFERENCE_PROFILES: "studio,incomplete",
    INFERENCE_STUDIO_CLASSIFIER_PROVIDER: "lmstudio",
    INFERENCE_STUDIO_CLASSIFIER_MODEL: "local-chat",
    INFERENCE_STUDIO_EMBEDDING_PROVIDER: "lmstudio",
    INFERENCE_STUDIO_EMBEDDING_MODEL: "local-embed",
    INFERENCE_STUDIO_EMBEDDING_API_KEY: "profile-secret",
  } });
  t.after(demo.close);
  const signup = (username: string, inviteToken?: string) =>
    demo.call("POST", "/api/account/signup", { username, password: PASSWORD, inviteToken, ...kit() });
  const admin = await signup("bootstrap.owner", (await demo.mintBootstrap("bootstrap.owner")).token);
  const root = demo.cookieOf(admin);
  const action = (cookie: string, body: object) =>
    demo.call("POST", "/api/admin/actions", { currentPassword: PASSWORD, ...body }, cookie);
  const flag = (cookie: string, name: string, value: boolean | null) =>
    action(cookie, { action: "flag.set", name, value });

  assert.equal((await action("", { action: "inference.select", profile: "studio" })).status, 401);
  assert.equal((await flag(root, "publicSignup", true)).status, 200);
  const ordinary = await signup("tenant.owner");
  assert.equal(ordinary.status, 201);
  const owner = demo.cookieOf(ordinary);
  const { user } = await ordinary.json();
  assert.equal((await flag(owner, "multiTenant", true)).status, 403);
  assert.equal((await flag(root, "multiTenant", true)).status, 200);
  const created = await action(root, { action: "org.create", name: "Design", ownerUserId: user.id });
  assert.equal(created.status, 201);
  const { id } = await created.json();
  assert.equal((await demo.call("GET", "/api/organizations/" + id, undefined, owner)).status, 200);
  assert.equal((await demo.call("GET", "/api/admin/state", undefined, owner)).status, 403);
  assert.equal((await action(owner, { action: "inference.select", profile: "studio" })).status, 403);
  assert.equal((await flag(owner, "publicSignup", false)).status, 403);

  await unmetered(demo);
  assert.equal((await action(root, { action: "inference.select", profile: "studio", currentPassword: "" })).status, 401);
  assert.equal((await action(root, { action: "inference.select", profile: "guess" })).status, 400);
  assert.equal((await action(root, { action: "inference.select", profile: "incomplete" })).status, 400);
  assert.equal((await action(root, { action: "inference.select", profile: "studio" })).status, 200);
  const state = await (await demo.call("GET", "/api/admin/state", undefined, root)).json();
  assert.equal(state.settings.inferenceProfile, "studio");
  assert.doesNotMatch(JSON.stringify(state), /profile-secret/);
  const connection = { protocol: "openai-compatible", baseUrl: "http://inference.lan:8080/v1", chatModel: "reader",
    reviewerModel: "", embeddingModel: "", dimensions: 384, apiKey: "private-provider-key" };
  const configure = (cookie: string, settings: unknown, password = PASSWORD) =>
    action(cookie, { action: "inference.configure", connection: settings, currentPassword: password });
  const readProvider = async () => {
    const metadata = await (await demo.call("GET", "/api/admin/state", undefined, root)).json();
    assert.doesNotMatch(JSON.stringify(metadata), /private-provider-key|"apiKey":/);
    return metadata.settings.inferenceConnection;
  };
  await unmetered(demo);
  assert.equal((await configure("", connection)).status, 401);
  assert.equal((await configure(owner, connection)).status, 403);
  assert.equal((await configure(root, connection, "wrong-password")).status, 401);
  assert.equal(await readProvider(), null);
  const probe = "/api/admin/inference/test";
  assert.equal((await demo.call("POST", probe, {})).status, 401);
  assert.equal((await demo.call("POST", probe, {}, owner)).status, 403);
  const badEndpoint = await demo.call("POST", probe, { protocol: "anthropic", baseUrl: "file:///local" }, root);
  assert.equal(badEndpoint.status, 400);
  assert.equal((await badEndpoint.json()).code, "invalid_provider_url");
  const catalog = "/api/admin/inference/models";
  assert.equal((await demo.call("GET", catalog)).status, 401);
  assert.equal((await demo.call("GET", catalog, undefined, owner)).status, 403);
  assert.equal((await demo.call("GET", catalog, undefined, root)).status, 409);
  const { protocol, baseUrl, apiKey } = connection;
  const saveProvider = (settings: object) => action(root, { action: "inference.connection", connection: settings });
  const models = { protocol, baseUrl, chatModel: "first", reviewerModel: "", embeddingModel: "", dimensions: 384 };
  assert.equal((await saveProvider({ protocol, baseUrl, apiKey })).status, 200);
  assert.equal((await readProvider()).chatModel, "");
  assert.equal((await action(owner, { action: "inference.models", models })).status, 403);
  assert.equal((await action(root, { action: "inference.models", models })).status, 200);
  assert.equal((await action(root, { action: "inference.models", models: { protocol, baseUrl, reviewerModel: "second" } })).status, 200);
  assert.equal((await saveProvider({ protocol, baseUrl, tenants: [] })).status, 200);
  assert.equal(Object.hasOwn(await readProvider(), "tenants"), false);
  assert.equal((await readProvider()).reviewerModel, "second");
  assert.equal((await readProvider()).chatModel, "first");
  assert.equal((await readProvider()).hasApiKey, true);
  assert.equal((await action(root, { action: "inference.models", models: { ...models, baseUrl: "http://different.lan" } })).status, 409);
  await unmetered(demo);
  assert.equal((await configure(root, connection)).status, 200);
  assert.equal((await readProvider()).hasApiKey, true);
  assert.equal((await configure(root, { ...connection, dimensions: -1 })).status, 400);
  assert.equal((await configure(root, { ...connection, baseUrl: "file:///tmp/model" })).status, 400);
  assert.equal((await configure(root, { ...connection, apiKey: undefined, chatModel: "new-reader" })).status, 200);
  assert.equal((await readProvider()).hasApiKey, true);
  assert.equal((await configure(root, { ...connection, apiKey: undefined, baseUrl: "http://other.lan/v1" })).status, 200);
  assert.equal((await readProvider()).hasApiKey, false);
  assert.equal((await configure(root, null)).status, 200);
  assert.equal(await readProvider(), null);
  await unmetered(demo);
  assert.equal((await flag(root, "multiTenant", null)).status, 200);
  assert.equal((await demo.call("GET", "/api/organizations/" + id, undefined, owner)).status, 404);
  assert.equal((await flag(root, "publicSignup", null)).status, 200);
  assert.equal((await signup("later.user")).status, 400);
  // A restored NULL inherits the deployment setting; explicit false always wins.
  demo.config.publicSignup = true;
  assert.equal((await (await demo.call("GET", "/api/account/session")).json()).publicSignup, true);
  assert.equal((await flag(root, "publicSignup", false)).status, 200);
  assert.equal((await signup("later.user")).status, 400);
});

test("a live invite reserves its username against public signup", async (t) => {
  const demo = await openAccountsDemo({ publicSignup: true });
  t.after(demo.close);
  await unmetered(demo);
  const boot = await demo.mintBootstrap("reserve.root");
  const admin = await demo.call("POST", "/api/account/signup", {
    username: "reserve.root",
    password: PASSWORD,
    inviteToken: boot.token,
    ...kit(),
  });
  const adminCookie = demo.cookieOf(admin);
  const minted = await demo.call(
    "POST",
    "/api/admin/actions",
    {
      action: "invite.create",
      username: "pending.person",
      currentPassword: PASSWORD,
    },
    adminCookie,
  );
  assert.equal(minted.status, 201);
  const created = await minted.json();
  assert.match(created.token, /^[A-Za-z0-9_-]{43}$/);
  const grabbed = await demo.call("POST", "/api/account/signup", {
    username: "pending.person",
    password: PASSWORD,
    ...kit(),
  });
  assert.equal(grabbed.status, 400);
  assert.equal((await grabbed.json()).code, "signup_unavailable");
  // The refusal preserved the reservation, so the invite still claims.
  const claimed = await demo.call("POST", "/api/account/signup", {
    username: "pending.person",
    password: PASSWORD,
    inviteToken: created.token,
    ...kit(),
  });
  assert.equal(claimed.status, 201);
  // Replaying a consumed invite is the same generic refusal.
  const replay = await demo.call("POST", "/api/account/signup", {
    username: "pending.person",
    password: PASSWORD,
    inviteToken: created.token,
    ...kit(),
  });
  assert.equal(replay.status, 400);
  // Minting for a registered username conflicts, and the list exposes only safe
  // metadata: never a token.
  const duplicate = await demo.call(
    "POST",
    "/api/admin/actions",
    {
      action: "invite.create",
      username: "pending.person",
      currentPassword: PASSWORD,
    },
    adminCookie,
  );
  assert.equal(duplicate.status, 409);
  const listed = await (
    await demo.call("GET", "/api/admin/state", undefined, adminCookie)
  ).json();
  assert.equal(
    JSON.stringify(listed).includes(created.token),
    false,
    "stored invite tokens are never listed",
  );
  assert.deepEqual(
    Object.keys(listed.invites[0]!).sort(),
    ["expiresAt", "id", "purpose", "status", "username"],
  );
  // Revoking a consumed invite is not found, and leaves the account intact.
  const revoke = await demo.call(
    "POST",
    "/api/admin/actions",
    { action: "invite.revoke", id: created.id, currentPassword: PASSWORD },
    adminCookie,
  );
  assert.equal(revoke.status, 404);
  assert.equal((await demo.run(identity.listAccounts())).length, 2);
});

test("only the first account and server-configured account IDs receive deployment access", async (t) => {
  const demo = await openAccountsDemo({ publicSignup: true });
  t.after(demo.close);
  const signup = (username: string, inviteToken?: string) => demo.call("POST", "/api/account/signup", {
    username, inviteToken, role: "superadmin", password: PASSWORD, ...kit(),
  });
  const root = await signup("primary.owner", (await demo.mintBootstrap("primary.owner")).token);
  const rootId = (await root.json()).user.id;
  const cookie = demo.cookieOf(root);
  const member = await signup("account.owner");
  const memberCookie = demo.cookieOf(member);
  const { user } = await member.json();
  assert.equal(user.role, "admin");
  const action = (as: string, fields: object) =>
    demo.call("POST", "/api/admin/actions", { currentPassword: PASSWORD, ...fields }, as);
  const state = (as: string) => demo.call("GET", "/api/admin/state", undefined, as);
  for (const as of [cookie, memberCookie]) {
    assert.equal((await action(as, { action: "user.role", userId: user.id, role: "superadmin" })).status, 400);
  }
  assert.equal((await state(memberCookie)).status, 403);
  // Simulate reloading the dashboard configuration against the same database and session.
  demo.config.superadminIds = parseIdentityConfig({ DASHBOARD_SUPERADMIN_IDS: user.id }).superadminIds;
  await demo.run(identity.identityReadyCheck(demo.config.superadminIds));
  const listing = await state(memberCookie);
  assert.equal(listing.status, 200);
  const { accounts } = await listing.json();
  assert.deepEqual(accounts.find((a: { id: string }) => a.id === user.id), {
    id: user.id, username: "account.owner", role: "superadmin", primaryOwner: false, disabled: false,
  });
  assert.equal((await (await demo.call("GET", "/api/account/session", undefined, memberCookie)).json()).user.role, "superadmin");
  assert.equal((await action(memberCookie, { action: "invite.create", username: "new.account" })).status, 201);
  const audit = await demo.run(Effect.gen(function* () {
    const db = yield* SqlClient.SqlClient;
    return yield* db`SELECT actor_user_id FROM identity_events WHERE action='instance.invite.mint'`;
  }));
  assert.deepEqual(audit, [{ actor_user_id: user.id }]);
  const selfDisable = await action(memberCookie, { action: "user.status", userId: user.id.toUpperCase(), disabled: true });
  assert.equal(selfDisable.status, 409);
  assert.equal((await selfDisable.json()).code, "cannot_disable_self");
  assert.equal((await action(memberCookie, { action: "user.status", userId: rootId, disabled: true })).status, 409);
  assert.equal((await demo.run(identity.accountById(user.id)))!.global_role, "admin");
  demo.config.superadminIds = parseIdentityConfig({}).superadminIds;
  assert.equal((await state(memberCookie)).status, 403);
  assert.equal((await action(memberCookie, { action: "invite.create", username: "forbidden" })).status, 403);
  assert.equal((await action(cookie, { action: "user.status", userId: user.id, disabled: true, currentPassword: "" })).status, 401);
  demo.config.superadminIds = new Set([user.id]);
  assert.equal((await action(cookie, { action: "user.status", userId: user.id, disabled: true })).status, 200);
  assert.equal(await demo.run(identity.sessionAlive(demo.digest(token(memberCookie)))), false);
  assert.equal((await state(memberCookie)).status, 401);
  assert.equal((await state(cookie)).status, 200);
});

test("account admins manage only their own billing contact and password", async (t) => {
  const demo = await openAccountsDemo({ publicSignup: true });
  t.after(demo.close);
  const root = await demo.call("POST", "/api/account/signup", { username: "billing.owner", password: PASSWORD,
    inviteToken: (await demo.mintBootstrap("billing.owner")).token, ...kit() });
  const owner = await root.json();
  const rootCookie = demo.cookieOf(root);
  const rootTenant = (await demo.run(identity.workspaceMapping(owner.user.id)))!.tenant;
  const account = await demo.call("POST", "/api/account/signup", { username: "billing.admin", password: PASSWORD, ...kit() });
  const cookie = demo.cookieOf(account);
  const read = (as: string) => demo.call("GET", "/api/account/billing", undefined, as);
  const write = (email: string, currentPassword: string) => demo.call("POST", "/api/account/billing",
    { email, currentPassword, userId: owner.user.id, tenantId: rootTenant }, cookie);
  assert.equal((await read("")).status, 401);
  assert.equal((await write("pay@example.org", "")).status, 401);
  assert.equal((await write("invalid", PASSWORD)).status, 400);
  assert.equal((await write("pay@example.org", PASSWORD)).status, 200);
  assert.deepEqual(await (await read(cookie)).json(), { email: "pay@example.org" });
  assert.deepEqual(await (await read(rootCookie)).json(), { email: null });
  assert.equal((await write("", PASSWORD)).status, 200);
  assert.deepEqual(await (await read(cookie)).json(), { email: null });
  const change = await demo.call("POST", "/api/account/password/change", {
    userId: owner.user.id, currentPassword: PASSWORD, newPassword: "another long account password",
  }, cookie);
  assert.equal(change.status, 200);
  assert.equal((await read(cookie)).status, 401);
  assert.equal((await read(rootCookie)).status, 200);
  assert.ok(await verifyPassword(PASSWORD, (await demo.run(identity.lookupAccount("billing.owner")))!.password_hash));
});
test("login proof submissions share the per-peer proof budget", async (t) => {
  const demo = await openAccountsDemo();
  t.after(demo.close);
  let last: Response | undefined;
  for (let n = 0; n < 51; n++)
    last = await demo.call("POST", "/api/account/login", { username: "meter.owner" });
  assert.equal(last!.status, 429);
  assert.equal((await last!.json()).code, "rate_limited");
  assert.match(last!.headers.get("retry-after")!, /^\d+$/);
  assert.equal((await demo.call("POST", "/api/account/login", { username: "other.name" })).status, 429);
  // Metering survives a restart because it lives in PostgreSQL.
  const hits = await demo.run(identity.meterHits());
  assert.ok(hits > 0, "windows persist across processes");
});

test("the dashboard answers only its own Host and Origin", async (t) => {
  const demo = await openAccountsDemo();
  t.after(demo.close);
  await unmetered(demo);
  const host = new URL(demo.origin).host;
  const badHost = await raw(demo.port, "/api/account/session", {
    host: "evil.example",
    origin: demo.origin,
  });
  assert.equal(badHost.status, 400, badHost.body);
  const badOrigin = await raw(demo.port, "/api/account/session", {
    host,
    origin: "http://evil.example",
  });
  // A wrong Origin gets the same rejection as a wrong Host, with a body so no
  // client hangs; CORS headers are never served.
  assert.equal(badOrigin.status, 400, badOrigin.body);
  assert.equal(JSON.parse(badOrigin.body).code, "different_origin");
  assert.equal(
    badOrigin.body.includes("access-control"),
    false,
    "no CORS is served",
  );
  // A POST without the exact Origin never reaches the handler.
  const noOriginPost = await raw(
    demo.port,
    "/api/account/login",
    {
      host,
      "content-type": "application/json",
      "x-semality-workspace": "1",
    },
    "POST",
    JSON.stringify({ username: "a.b", password: PASSWORD }),
  );
  assert.equal(noOriginPost.status, 400, noOriginPost.body);
  const missingHeader = await demo.call(
    "POST",
    "/api/account/login",
    { username: "aaa", password: PASSWORD },
    "",
    { "x-semality-workspace": "" },
  );
  assert.equal(missingHeader.status, 403);
  for (const mediaType of ["text/plain", "application/json-seq"]) {
    const wrongType = await demo.call("POST", "/api/account/login", {}, "", {
      "content-type": mediaType,
    });
    assert.equal(wrongType.status, 403, mediaType);
  }
  const valid = await demo.call(
    "POST",
    "/api/account/login",
    { username: "aaa.bbb", password: PASSWORD },
    "",
    { "content-type": "application/json; charset=utf-8" },
  );
  assert.equal(valid.status, 401);
  const cache = await demo.call("GET", "/api/account/session");
  assert.match(cache.headers.get("cache-control")!, /no-store/);
  assert.equal(cache.headers.get("x-content-type-options"), "nosniff");
  assert.equal(cache.headers.get("referrer-policy"), "no-referrer");
});

test("the managed review proxy admits only its supported methods and query strings", async (t) => {
  const demo = await openAccountsDemo();
  t.after(demo.close);
  const signup = await demo.call("POST", "/api/account/signup", {
    username: "proxy.owner",
    password: PASSWORD,
    inviteToken: (await demo.mintBootstrap("proxy.owner")).token,
    ...kit(),
  });
  assert.equal(signup.status, 201);
  const cookie = demo.cookieOf(signup);
  const account = randomUUID();
  const message = randomUUID();
  const item = `/v1/review/items/${account}/${message}`;
  const detail = `/v1/accounts/${account}/messages/${message}`;

  // With no mailbox grant, eligible routes stop at the grant check. Other
  // requests must be rejected by the dashboard before that check.
  for (const [method, path] of [
    ["POST", "/v1/messages/list"],
    ["POST", "/v1/review/cards"],
    ["GET", item],
    ["GET", `${detail}?projection=redacted`],
  ] as const) {
    const response = await demo.call(method, path, undefined, cookie);
    assert.equal(response.status, 403, `${method} ${path}`);
    assert.deepEqual(await response.json(), { code: "private_mailbox_required" });
  }
  for (const [method, path] of [
    ["GET", "/v1/messages/list"],
    ["POST", "/v1/messages/list?limit=10"],
    ["POST", "/v1/review/cards?limit=10"],
    ["GET", `${item}?view=compact`],
    ["GET", detail],
    ["GET", `${detail}?view=compact&projection=redacted`],
  ] as const) {
    const response = await demo.call(method, path, undefined, cookie);
    assert.equal(response.status, 404, `${method} ${path}`);
    assert.deepEqual(await response.json(), { code: "not_found" });
  }
});

test("startup configuration is validated strictly and never silently downgrades", () => {
  const parse = (env: Record<string, string>) => {
    try {
      return parseIdentityConfig(env);
    } catch (error) {
      return (error as Error).message;
    }
  };
  assert.match(String(parse({ DASHBOARD_MODE: "trusted-proxy" })), /Invalid DASHBOARD_MODE/);
  assert.match(String(parse({ DASHBOARD_ORIGIN: "not a url" })), /Invalid DASHBOARD_ORIGIN/);
  // http is allowed only on the loopback dashboard socket.
  assert.match(
    String(parse({ DASHBOARD_ORIGIN: "http://mail.example.org" })),
    /loopback/,
  );
  assert.equal(
    typeof parse({ DASHBOARD_ORIGIN: "https://mail.example.org" }),
    "object",
  );
  assert.match(String(parse({ DASHBOARD_TRUST_PROXY: "yes" })), /DASHBOARD_TRUST_PROXY/);
  assert.match(
    String(
      parse({
        DASHBOARD_TRUST_PROXY: "true",
        DASHBOARD_ORIGIN: "http://127.0.0.1:3473",
      }),
    ),
    /HTTPS public origin/,
  );
  assert.match(String(parse({ DASHBOARD_PORT: "0" })), /Invalid DASHBOARD_PORT/);
  assert.match(String(parse({ DASHBOARD_PUBLIC_SIGNUP: "maybe" })), /DASHBOARD_PUBLIC_SIGNUP/);
  assert.throws(() => parseIdentityConfig({ DASHBOARD_SUPERADMIN_IDS: "a.username" }), /account UUIDs/);
  const https = parseIdentityConfig({
    DASHBOARD_ORIGIN: "https://mail.example.org",
    DASHBOARD_TRUST_PROXY: "true",
  });
  assert.equal(https.cookie, "__Host-semality_session");
  assert.equal(https.secure, true);
  assert.equal(https.mode, "accounts");
  assert.equal(https.publicSignup, false);
  assert.equal(https.multiTenant, false);
});

test("an existing local installation is adopted without losing any data", async (t) => {
  // Mirrors an unclaimed personal deployment: one workspace, an owner principal,
  // its review principal, a connected mailbox with imported mail, a task and a
  // review credential. Nothing may move when an account claims it.
  const contentKey = randomBytes(32);
  const { url } = await detector(t);
  const demo = await openAccountsDemo({ mail: { provider: "gmail", messages: [] }, env: {
    CONTENT_KEY: contentKey.toString("hex"),
    PRESIDIO_URL: url,
    EMBEDDING_URL: "http://127.0.0.1:1/v1/embeddings",
  } });
  t.after(demo.close);
  await unmetered(demo);
  const ownerToken = randomBytes(32).toString("hex");
  const reviewBearer = "review_" + randomBytes(32).toString("hex");
  const tenant = randomUUID(),
    owner = randomUUID(),
    account = randomUUID(),
    collection = randomUUID(),
    message = randomUUID(),
    task = randomUUID();
  const recipient = reviewPrincipal(tenant, owner);
  await demo.run(
    Effect.gen(function* () {
      const db = yield* SqlClient.SqlClient;
      yield* db`INSERT INTO principals (tenant_id,id,token_hash)
      VALUES (${tenant},${owner},${identity.tokenHex(ownerToken)})`;
      yield* db`INSERT INTO principals (tenant_id,id,token_hash)
      VALUES (${tenant},${recipient},${identity.tokenHex(reviewBearer)})`;
      yield* db`INSERT INTO workspaces (tenant_id,owner_id,name,review_box)
      VALUES (${tenant},${owner},'Existing workspace',${encrypt(
        demo.storageKey,
        tenant + "/workspace/review",
        { subject: "", body: reviewBearer },
      )})`;
      // Indexed storage: review_principal is NULL, so imported message rows are
      // allowed and the trigger for private review does not apply.
      yield* db`INSERT INTO accounts (tenant_id,id,provider,synced_at)
      VALUES (${tenant},${account},'gmail',now())`;
      yield* db`INSERT INTO collections VALUES (${tenant},${account},${collection})`;
      yield* db`INSERT INTO mailbox_connections (tenant_id,account_id,collection_id,provider,refresh_box)
      VALUES (${tenant},${account},${collection},'gmail',${encrypt(
        demo.storageKey,
        [tenant, account, "refresh"].join("/"),
        { subject: "", body: "synthetic-refresh" },
      )})`;
      yield* db`INSERT INTO access_grants (tenant_id,principal_id,account_id,collection_id,read_messages)
      VALUES (${tenant},${owner},${account},${collection},true),
             (${tenant},${recipient},${account},${collection},true)`;
      yield* db`INSERT INTO messages (tenant_id,account_id,id,thread_id,received_at,revision,payload,terms,projection_revision,projection_redacted)
      VALUES (${tenant},${account},${message},${message},now(),1,${encrypt(
        contentKey,
        [tenant, account, message, 1].join("/"),
        { subject: "Invoice", body: "The invoice is ready.", redacted: false },
      )},to_tsvector('english','invoice'),1,false)`;
      yield* db`INSERT INTO members (tenant_id,account_id,collection_id,message_id)
      VALUES (${tenant},${account},${collection},${message})`;
      yield* db`INSERT INTO workspace_tasks (tenant_id,id,name,provider,read_filter,days,cadence,enabled)
      VALUES (${tenant},${task},'Existing task','any','any',7,'manual',false)`;
    }),
  );
  const snapshot = () =>
    demo.run(
      Effect.gen(function* () {
        const db = yield* SqlClient.SqlClient;
        const [row] = yield* db<{
          messages: string;
          members: string;
          grants: string;
          tasks: string;
          name: string;
          review_box: string;
          owner_hash: string;
          review_hash: string;
        }>`
        SELECT (SELECT count(*)::text FROM messages WHERE tenant_id=${tenant}) AS messages,
          (SELECT count(*)::text FROM members WHERE tenant_id=${tenant}) AS members,
          (SELECT count(*)::text FROM access_grants WHERE tenant_id=${tenant}) AS grants,
          (SELECT count(*)::text FROM workspace_tasks WHERE tenant_id=${tenant}) AS tasks,
          (SELECT name FROM workspaces WHERE tenant_id=${tenant}) AS name,
          (SELECT review_box FROM workspaces WHERE tenant_id=${tenant}) AS review_box,
          (SELECT token_hash FROM principals WHERE (tenant_id,id)=(${tenant},${owner})) AS owner_hash,
          (SELECT token_hash FROM principals WHERE (tenant_id,id)=(${tenant},${recipient})) AS review_hash`;
        return row;
      }),
    );
  const before = await snapshot();
  const access = { action: "application.save", name: "Fixture", days: 7, readMessages: true,
    accounts: [{ id: account, version: "1" }] };
  const legacy = await demo.run(Effect.provideService(
    changeApplication({ tenant, key: demo.storageKey, token: ownerToken }, access, Effect.void),
    MailboxOwner, { tenant, principalId: null, key: demo.storageKey, hash: identity.tokenHex(ownerToken) },
  ));
  assert.ok(legacy.credential);
  // The claim link verifies the configured owner token against the stored owner.
  const invite = await demo.mintLegacy("existing.owner", tenant);
  const premature = await demo.call("POST", "/api/account/signup", {
    username: "existing.owner", password: PASSWORD, inviteToken: invite.token, ...kit(),
  });
  assert.equal(premature.status, 400);
  const root = await demo.call("POST", "/api/account/signup", { username: "deployment.owner", password: PASSWORD,
    inviteToken: (await demo.mintBootstrap("deployment.owner")).token, ...kit() });
  assert.equal(root.status, 201);
  const signup = await demo.call("POST", "/api/account/signup", {
    username: "existing.owner",
    password: PASSWORD,
    inviteToken: invite.token,
    ...kit(),
  });
  const created = await signup.json();
  assert.equal(signup.status, 201, JSON.stringify(created));
  assert.equal(created.user.role, "admin");
  const mapping = await demo.run(identity.workspaceMapping(created.user.id));
  assert.equal(mapping!.tenant, tenant, "the existing tenant is reused");
  assert.equal(mapping!.owner, owner, "the stored owner principal is kept");
  assert.equal(mapping!.review_principal, recipient, "the review recipient is stable");
  const after = await snapshot();
  // Mail, membership, grants, tasks and settings are untouched.
  assert.equal(after.messages, before.messages);
  assert.equal(after.members, before.members);
  assert.equal(after.grants, before.grants, "access grants are preserved");
  assert.equal(after.tasks, before.tasks);
  assert.equal(after.name, "Existing workspace");
  // Both disclosed credentials stop working: neither hash matches its old value.
  assert.notEqual(after.owner_hash, before.owner_hash);
  assert.notEqual(after.review_hash, before.review_hash);
  assert.notEqual(after.review_hash, identity.tokenHex(reviewBearer));
  // The review box is resealed with a new independent bearer.
  assert.notEqual(after.review_box, before.review_box);
  const revealed = decrypt(
    demo.storageKey,
    tenant + "/workspace/review",
    after.review_box,
  ).body;
  assert.match(revealed, /^review_[\da-f]{64}$/);
  assert.notEqual(revealed, reviewBearer);
  assert.equal(after.review_hash, identity.tokenHex(revealed));
  // The workspace is claimed, so a second claim is refused.
  const second = await demo.call("POST", "/api/account/signup", {
    username: "another.owner",
    password: PASSWORD,
    inviteToken: (await demo.mintLegacy("another.owner", tenant)).token,
    ...kit(),
  });
  assert.equal(second.status, 409);
  assert.equal((await second.json()).code, "workspace_claimed");
  // The legacy owner path refuses the managed workspace instead of recreating
  // the principal behind the revoked credential.
  await assert.rejects(
    demo.run(
      Effect.provideService(
        ensureOwner,
        MailboxOwner,
        { tenant, principalId: null, key: demo.storageKey, hash: identity.tokenHex(ownerToken) },
      ),
    ),
    (error: { code?: string }) => error.code === "workspace_managed",
  );
  // The claimed account sees its workspace, including the preserved task.
  const state = await (
    await demo.call("GET", "/api/workspace/state", undefined, demo.cookieOf(signup))
  ).json();
  assert.equal(state.profile.name, "Existing workspace");
  assert.deepEqual(state.applications, []);
  assert.equal(state.tasks.length, 1);
  assert.ok(!JSON.stringify(state).includes(revealed), "no bearer in state");

  const cookie = demo.cookieOf(signup);
  const query = { query: "invoice", mode: "keyword", limit: 10 };
  const rawSearch = (authorization: string, path = "/v1/search") =>
    fetch(`http://127.0.0.1:${portOf(demo.api.server)}${path}`, {
      method: "POST",
      headers: { authorization, "content-type": "application/json" },
      body: JSON.stringify(query),
    });
  assert.equal((await rawSearch(`Bearer ${ownerToken}`)).status, 401);
  assert.equal((await rawSearch(`Bearer ${legacy.credential}`)).status, 401);
  assert.equal((await rawSearch(`Bearer ${revealed}`)).status, 401);
  assert.equal((await demo.call("POST", "/v1/search", query)).status, 401);
  assert.equal((await demo.call("POST", "/v1/search", query, cookie, {
    origin: "http://localhost:9999",
  })).status, 400);
  const search = await demo.call("POST", "/v1/search", query, cookie);
  const result = await search.json();
  assert.equal(search.status, 200, JSON.stringify(result));
  assert.deepEqual(result.hits.map((hit: { messageId: string }) => hit.messageId), [message]);
  assert.equal(result.hits[0].excerpt, "The invoice is ready.");
  assert.equal(result.hits[0].provenance.projection, "unredacted");
  const hybrid = await demo.call("POST", "/v1/search", { ...query, mode: "hybrid" }, cookie);
  assert.equal(hybrid.status, 200);
  const hybridResult = await hybrid.json();
  assert.deepEqual(hybridResult.hits, []);
  assert.equal(hybridResult.coverage[0].effectiveMode, "keyword");

  const save = (session: string) => demo.call("POST", "/api/workspace/actions", { ...access, currentPassword: PASSWORD }, session);
  const issued = await save(cookie);
  assert.equal(issued.status, 200);
  const { credential: appToken } = await issued.json();
  const appSearch = await rawSearch(`Bearer ${appToken}`);
  assert.equal(appSearch.status, 200);
  assert.deepEqual((await appSearch.json()).hits, []);

  const neighbor = await demo.call("POST", "/api/account/signup", {
    username: "search.neighbor",
    password: PASSWORD,
    inviteToken: (await demo.mintInstance("search.neighbor")).token,
    ...kit(),
  });
  assert.equal(neighbor.status, 201);
  const otherCookie = demo.cookieOf(neighbor);
  assert.equal((await save(otherCookie)).status, 409);
  const unscoped = await demo.call("POST", "/v1/search", query, otherCookie);
  assert.equal(unscoped.status, 200);
  assert.deepEqual((await unscoped.json()).hits, []);
  assert.equal((await demo.call("POST", "/v1/search", { ...query, accountIds: [account] }, otherCookie)).status, 404);
  assert.equal((await rawSearch(`SemalitySession ${token(cookie)}`, "/v1/messages/list")).status, 401);
  await demo.call("POST", "/api/account/logout", {}, cookie);
  assert.equal((await demo.call("POST", "/v1/search", query, cookie)).status, 401);
  assert.equal((await rawSearch(`SemalitySession ${token(cookie)}`)).status, 401);
  assert.equal((await rawSearch(`Bearer ${appToken}`)).status, 200);
  const admin = (await root.json()).user.id;
  for (const disabled of [true, false]) {
    await demo.run(identity.setStatus(created.user.id, admin, disabled));
    const attempt = demo.syncMailboxFor(created.user.id, "gmail");
    if (disabled) await assert.rejects(attempt, { code: "not_connected_or_sync_busy" });
    else await assert.doesNotReject(attempt);
    assert.equal((await rawSearch(`Bearer ${appToken}`)).status, 401);
  }
});
