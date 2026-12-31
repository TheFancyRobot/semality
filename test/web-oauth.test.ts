import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test, type TestContext } from "node:test";
import { ConfigProvider, Effect } from "effect";
import { SqlClient } from "effect/sql";
import { enrollmentDigests, openAccountsDemo, randomKitSecrets } from "../scripts/accounts-demo.ts";
import { historyStartForDays } from "../src/mail-history.ts";
import { authorize, mailboxProviders, refresh, webAuthorizeUrl, webExchange, type Provider } from "../src/providers/oauth.ts";

const actions = "/api/workspace/actions";
const connect = "/api/account/oauth/connect";
const success = "/dashboard/integrations";
const failed = success + "?error=1";
const gmail = "https://www.googleapis.com/auth/gmail.readonly";
const outlook = "https://graph.microsoft.com/Mail.Read offline_access";
const env = {
  GMAIL_WEB_CLIENT_ID: "gmail-web", GMAIL_WEB_CLIENT_SECRET: "secret-google",
  HOTMAIL_WEB_CLIENT_ID: "hotmail-web", HOTMAIL_WEB_CLIENT_SECRET: "secret~ms+&=",
  MICROSOFT365_TENANT_ID: "aa000000-0000-4000-8000-000000000001",
  MICROSOFT365_WEB_CLIENT_ID: "bb000000-0000-4000-8000-000000000002",
  MICROSOFT365_WEB_CLIENT_SECRET: "secret~work+&=",
};
const authority = "https://login.microsoftonline.com/" + env.MICROSOFT365_TENANT_ID + "/oauth2/v2.0/";
const clientId = (p: Provider) => p === "microsoft365" ? env.MICROSOFT365_WEB_CLIENT_ID : p + "-web";

async function setup(t: TestContext, environment: Record<string, string> = env) {
  const demo = await openAccountsDemo({ env: environment });
  t.after(demo.close);
  const secrets = randomKitSecrets();
  const username = "mail.owner";
  const created = await demo.call("POST", "/api/account/signup", {
    username, password: "correct horse battery staple",
    inviteToken: (await demo.mintBootstrap(username)).token,
    ...enrollmentDigests(secrets.phraseProof, secrets.resetCode),
  });
  assert.equal(created.status, 201);
  const cookie = demo.cookieOf(created);
  const post = (path: string, provider: Provider, action = "mailbox.connect") =>
    demo.call("POST", path, { action, provider }, cookie);
  const state = async () => (await demo.call("GET", "/api/workspace/state", undefined, cookie)).json();
  const saved = () => demo.run(Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    return yield* sql`SELECT provider, oauth_client_kind FROM mailbox_connections ORDER BY provider`;
  }));
  const start = async (provider: Provider, path = actions, name?: string) => {
    const reply = await demo.call("POST", path, { action: "mailbox.connect", provider, name }, cookie);
    const data = await reply.json();
    assert.equal(reply.status, 200, JSON.stringify(data));
    const url = new URL(data.url);
    const params = url.searchParams;
    const redirect = "/api/account/oauth/" + provider + "/callback";
    assert.equal(params.get("client_id"), clientId(provider));
    if (provider === "microsoft365") assert.equal(url.origin + url.pathname, authority + "authorize");
    if (provider === "hotmail") assert.equal(url.pathname, "/consumers/oauth2/v2.0/authorize");
    assert.equal(params.get("redirect_uri"), demo.origin + redirect);
    assert.equal(params.get("scope"), provider === "gmail" ? gmail : outlook);
    assert.equal(params.get("code_challenge_method"), "S256");
    assert.equal(params.has("client_secret"), false);
    const binding = demo.cookieOf(reply);
    assert.ok(binding.startsWith("semality_oauth_" + provider + "="));
    assert.ok(reply.headers.get("set-cookie")?.includes("Path=" + redirect + "; HttpOnly; SameSite=Lax"));
    const callback = async (query = "code=synthetic", browser = binding) => {
      const res = await demo.call("GET", redirect + "?state=" + params.get("state") + "&" + query, undefined, browser);
      assert.equal(res.status, 302);
      assert.equal(res.headers.get("referrer-policy"), "no-referrer");
      assert.match(res.headers.get("cache-control") ?? "", /no-store/);
      return res.headers.get("location");
    };
    return { params, callback, binding };
  };
  // Intercept only provider traffic. The dashboard and its session checks use real HTTP.
  const real = fetch;
  const requests: URLSearchParams[] = [];
  const reads: string[] = [];
  const behavior = { gmail: "one@example.test", legacyGmail: "", inbox: "AZ+7==", extraScope: false, hide: false, tokenError: "", suberror: "", exchange: async () => {} };
  t.mock.method(globalThis, "fetch", async (input: string | URL, init?: RequestInit) => {
    const url = new URL(input);
    if (url.origin === demo.origin) return real(input, init);
    assert.equal(init?.redirect, "error");
    if (url.href === "https://oauth2.googleapis.com/token" ||
        url.href === authority + "token" ||
        url.href === "https://login.microsoftonline.com/consumers/oauth2/v2.0/token") {
      const params = new URLSearchParams(String(init?.body));
      assert.equal(url.href === authority + "token", params.get("client_id") === clientId("microsoft365"));
      requests.push(params);
      await behavior.exchange();
      if (behavior.tokenError) return Response.json({ error: behavior.tokenError, suberror: behavior.suberror, error_description: "private-marker" }, { status: 400 });
      return Response.json({
        access_token: behavior.legacyGmail && params.get("grant_type") === "refresh_token" ? "legacy" : "token", token_type: "Bearer", refresh_token: "refresh",
        scope: (url.hostname === "oauth2.googleapis.com" ? gmail : outlook) + (behavior.extraScope ? " Mail.Send" : ""),
      });
    }
    const headers = new Headers(init?.headers);
    const legacy = behavior.legacyGmail && headers.get("Authorization") === "Bearer legacy";
    if (!legacy) assert.equal(headers.get("Authorization"), "Bearer token");
    reads.push(url.pathname);
    if (url.href.startsWith("https://gmail.googleapis.com/gmail/v1/users/me/labels?"))
      return Response.json({ labels: [{ id: "custom", name: "Inbox" }, ...behavior.hide ? [] : [{ id: "INBOX", name: "Boîte de réception" }]] });
    if (url.href === "https://gmail.googleapis.com/gmail/v1/users/me/profile?fields=emailAddress")
      return Response.json({ emailAddress: legacy ? behavior.legacyGmail : behavior.gmail });
    assert.equal(url.origin, "https://graph.microsoft.com");
    assert.equal(headers.get("Prefer"), 'IdType="ImmutableId"');
    const folder = { id: behavior.inbox, displayName: "Posteingang", isHidden: behavior.hide };
    if (url.pathname.endsWith("/inbox")) return Response.json(folder);
    if (url.pathname.endsWith("/mailFolders"))
      return Response.json({ value: [folder, { id: "custom", displayName: "Inbox", isHidden: false }]
        .map(item => ({ ...item, childFolderCount: 0, parentFolderId: "root" })) });
    if (/\/(deleteditems|junkemail|searchfolders)$/.test(url.pathname))
      return Response.json({ id: url.pathname.split("/").at(-1) });
    throw Error("Unexpected request");
  });
  return { demo, start, post, state, saved, cookie, requests, reads, behavior, real };
}

test("both dashboard routes bind consent, select the provider's localized Inbox and refresh as web clients", async t => {
  const { demo, start, post, state, saved, requests, reads } = await setup(t);
  for (const provider of mailboxProviders) {
    const { params, callback } = await start(provider, provider === "gmail" ? actions : connect);
    assert.deepEqual((await state()).connections, { [provider]: { active: true } });
    assert.equal(await callback("code=synthetic", ""), failed);
    assert.equal(await callback("code=one&code=two"), failed);
    assert.equal(requests.length, 0);
    assert.equal(await callback(), success);
    assert.equal(await callback(), failed);
    assert.deepEqual(reads, [provider === "gmail" ? "/gmail/v1/users/me/labels" : "/v1.0/me/mailFolders/inbox"]);
    assert.equal(requests.length, 1);
    const initial = requests[0];
    assert.equal(initial.get("redirect_uri"), params.get("redirect_uri"));
    assert.equal(createHash("sha256").update(initial.get("code_verifier")!).digest("base64url"), params.get("code_challenge"));
    const next = await state();
    assert.deepEqual(next.connections, {});
    assert.equal(next.mailboxes.find((m: { provider: string }) => m.provider === provider).storage, "private");
    assert.equal(JSON.stringify(next).includes("secret-google"), false);
    assert.equal(next.microsoft365Configured, true);
    assert.equal(JSON.stringify(next).includes(env.MICROSOFT365_WEB_CLIENT_SECRET), false);
    const scope = await post(actions, provider, "mailbox.scope");
    assert.equal(scope.status, 200);
    const { selection, since } = await scope.json();
    assert.deepEqual(selection, [provider === "gmail" ? "INBOX" : "AZ+7=="]);
    assert.equal(since, historyStartForDays(30));
    assert.deepEqual(requests.map(p => p.get("grant_type")), ["authorization_code", "refresh_token"]);
    for (const params of requests) {
      assert.equal(params.get("client_id"), clientId(provider));
      assert.equal(params.get("client_secret"), provider === "microsoft365" ? env.MICROSOFT365_WEB_CLIENT_SECRET :
        provider === "gmail" ? env.GMAIL_WEB_CLIENT_SECRET : env.HOTMAIL_WEB_CLIENT_SECRET);
    }
    assert.equal(requests[1].get("refresh_token"), "refresh");
    assert.equal((await post(actions, provider)).status, 409);
    requests.length = reads.length = 0;
  }
  assert.deepEqual(await saved(), mailboxProviders.map(provider => ({ provider, oauth_client_kind: "web" })));
  assert.equal((await demo.call("POST", actions, { action: "mailbox.connect", provider: "gmail" })).status, 401);
});

test("a missing or partial web registration never launches a desktop connection", async t => {
  const { post, state } = await setup(t, { GMAIL_CLIENT_ID: "desktop", HOTMAIL_WEB_CLIENT_ID: "incomplete",
    MICROSOFT365_WEB_CLIENT_ID: env.MICROSOFT365_WEB_CLIENT_ID, MICROSOFT365_WEB_CLIENT_SECRET: "missing-directory" });
  assert.equal((await state()).microsoft365Configured, false);
  for (const path of [actions, connect]) {
    for (const provider of mailboxProviders) {
      const res = await post(path, provider);
      assert.equal(res.status, 503);
      assert.equal((await res.json()).code, provider === "gmail" ? "provider_web_client_unavailable" : "invalid_oauth_app_registration");
      assert.equal(res.headers.has("set-cookie"), false);
    }
  }
  assert.equal((await post(connect, "gmail", "mailbox.sync")).status, 400);
  assert.deepEqual((await state()).connections, {});
});

const connected = success + "?connected=1";
const desktopEnv = { GMAIL_CLIENT_ID: "desktop-google", GMAIL_CLIENT_SECRET: "desktop-secret" };

test("desktop Gmail requires a local start and the signed-in browser, then refreshes with the desktop app", async t => {
  const { demo, cookie, state, real, requests, saved, post } = await setup(t, desktopEnv);
  const begin = () => demo.call("POST", actions, { action: "mailbox.connect", provider: "gmail",
    name: "My inbox", desktop: true }, cookie);
  const local = (url: string) => real(url, { redirect: "manual", signal: AbortSignal.timeout(2000) });
  assert.equal((await state()).gmailDesktop, true);
  const replaced = await (await begin()).json();
  const reply = await begin();
  const binding = demo.cookieOf(reply);
  await assert.rejects(local(replaced.url));
  const { url } = await reply.json();
  assert.match(url, /^http:\/\/127\.0\.0\.1:\d+\/start\/[\w-]{43}$/);
  const launch = await local(url);
  assert.equal(launch.status, 303);
  assert.equal(launch.headers.get("referrer-policy"), "no-referrer");
  assert.equal((await local(url)).status, 404);
  const google = new URL(launch.headers.get("location")!);
  assert.equal(google.origin, "https://accounts.google.com");
  const params = google.searchParams;
  assert.equal(params.get("client_id"), desktopEnv.GMAIL_CLIENT_ID);
  assert.equal(params.get("scope"), gmail);
  assert.equal(params.get("access_type"), "offline");
  assert.equal(params.get("prompt"), "select_account consent");
  assert.equal(params.get("code_challenge_method"), "S256");
  assert.equal(params.has("client_secret"), false);
  const redirect = params.get("redirect_uri")!;
  assert.equal(redirect, new URL(url).origin + "/");
  const stateParam = "state=" + params.get("state");
  const path = "/api/account/oauth/gmail/callback";
  const callback = (query: string, browser = binding) => demo.call("GET", path + "?" + query, undefined, browser);
  assert.equal((await callback(stateParam + "&code=wrong")).headers.get("location"), failed);
  for (const query of ["state=wrong&code=wrong", stateParam + "&code=a&code=b", stateParam + "&error=denied&code=a"])
    assert.equal((await local(redirect + "?" + query)).status, 400);
  const returned = await local(redirect + "?" + stateParam + "&code=fake-code");
  assert.equal(returned.status, 303);
  assert.equal(returned.headers.get("cache-control"), "no-store");
  const ticket = new URL(returned.headers.get("location")!);
  assert.equal(ticket.origin + ticket.pathname, demo.origin + path);
  assert.match(ticket.search, /^\?desktop=[\w-]{43}$/);
  const query = ticket.search.slice(1);
  assert.equal((await callback(query, cookie)).headers.get("location"), failed);
  assert.equal((await callback(query + "&code=other")).headers.get("location"), failed);
  assert.equal(requests.length, 0);
  assert.equal((await callback(query)).headers.get("location"), connected);
  assert.equal((await callback(query)).headers.get("location"), failed);
  await assert.rejects(local(url));
  assert.deepEqual(await saved(), [{ provider: "gmail", oauth_client_kind: "native" }]);
  const current = await state();
  assert.equal(current.mailboxes[0].name, "My inbox");
  assert.doesNotMatch(JSON.stringify(current), /desktop-secret|example\.test|fake-code/);
  assert.equal((await post(actions, "gmail", "mailbox.scope")).status, 200);
  assert.deepEqual(requests.map(p => p.get("grant_type")), ["authorization_code", "refresh_token"]);
  assert.equal(requests[0].get("redirect_uri"), redirect);
  assert.equal(requests[0].get("code"), "fake-code");
  assert.equal(createHash("sha256").update(requests[0].get("code_verifier")!).digest("base64url"), params.get("code_challenge"));
  for (const request of requests) {
    assert.equal(request.get("client_id"), desktopEnv.GMAIL_CLIENT_ID);
    assert.equal(request.get("client_secret"), desktopEnv.GMAIL_CLIENT_SECRET);
  }
});

test("desktop consent denial and logout release the listener and leave no grant", async t => {
  const { demo, cookie, real, requests, saved } = await setup(t, desktopEnv);
  const begin = (provider = "gmail") => demo.call("POST", actions,
    { action: "mailbox.connect", provider, name: "Mail", desktop: true }, cookie);
  assert.equal((await begin("microsoft365")).status, 400);
  const response = await begin(), { url } = await response.json();
  const google = new URL((await real(url, { redirect: "manual" })).headers.get("location")!);
  const denied = google.searchParams.get("redirect_uri") + "?error=access_denied&state=" + google.searchParams.get("state");
  const ticket = new URL((await real(denied, { redirect: "manual" })).headers.get("location")!);
  const result = await demo.call("GET", ticket.pathname + ticket.search, undefined, demo.cookieOf(response));
  assert.equal(result.headers.get("location"), failed);
  const retry = await (await begin()).json();
  assert.equal((await demo.call("POST", "/api/account/logout", {}, cookie)).status, 200);
  await assert.rejects(real(retry.url, { redirect: "manual" }));
  assert.equal(requests.length, 0);
  assert.deepEqual(await saved(), []);
});

test("a partial web configuration never enables the desktop path", async t => {
  const { demo, cookie, state } = await setup(t, { ...desktopEnv, GMAIL_WEB_CLIENT_ID: "incomplete" });
  assert.equal((await state()).gmailDesktop, false);
  assert.equal((await demo.call("POST", actions,
    { action: "mailbox.connect", provider: "gmail", desktop: true }, cookie)).status, 503);
});

test("two Gmail connections keep separate grants, settings and revocation across a legacy upgrade", async t => {
  const { demo, start, cookie, state, behavior } = await setup(t);
  const act = (action: string, fields: Record<string, unknown>) => demo.call("POST", actions, { action, ...fields }, cookie);
  const connect = (name?: string) => start("gmail", actions, name).then(flow => flow.callback());
  assert.equal(await connect(), success);
  const first = (await state()).mailboxes[0].account_id;
  assert.equal((await act("review.grant", { providers: ["gmail"] })).status, 200);
  assert.equal(await connect("Duplicate"), success + "?error=duplicate");
  behavior.legacyGmail = behavior.gmail;
  behavior.gmail = "two@example.test";
  assert.equal(await connect("Family"), connected);
  const mailboxes = await state();
  const second = mailboxes.mailboxes.find((m: { name: string }) => m.name === "Family").account_id;
  assert.equal(mailboxes.mailboxes.length, 2);
  assert.notEqual(first, second);
  assert.deepEqual(mailboxes.reviewAccounts, [first]);
  const family = { provider: "gmail", accountId: second };
  assert.equal((await act("mailbox.connect", { provider: "gmail", name: " gmail " })).status, 409);
  assert.equal((await act("mailbox.connect", { provider: "gmail", name: " FAMILY " })).status, 409);
  for (const name of ["", "bad\nname", "a".repeat(65), "bad\u202ename"])
    assert.equal((await act("mailbox.connect", { provider: "gmail", name })).status, 400);
  assert.equal((await act("mailbox.disconnect", { provider: "gmail" })).status, 409);
  assert.equal((await act("mailbox.scope", { provider: "hotmail", accountId: second })).status, 404);
  assert.equal((await act("review.grant", { providers: ["gmail"] })).status, 404);
  assert.equal((await act("review.grant", { providers: ["gmail"], accountIds: [second] })).status, 400);
  assert.deepEqual((await state()).reviewAccounts, [first]);
  assert.equal((await act("review.grant", { accountIds: [second] })).status, 200);
  assert.deepEqual((await state()).reviewAccounts, [second]);
  const scope = await (await act("mailbox.scope", family)).json();
  const edit = { ...family, selection: scope.selection, version: scope.version, since: scope.since, name: "FAMILY" };
  assert.equal((await act("mailbox.scope.save", { ...edit, name: "Gmail" })).status, 409);
  assert.equal((await act("mailbox.scope.save", edit)).status, 200);
  assert.equal((await act("mailbox.scope.save", { ...edit, selection: [] })).status, 409);
  const renamed = await (await act("mailbox.scope", family)).json();
  assert.equal(renamed.name, "FAMILY");
  assert.equal((await act("mailbox.scope.save", { ...edit, version: renamed.version, selection: [] })).status, 200);
  const after = await state();
  assert.equal(after.mailboxes.find((m: {account_id:string}) => m.account_id === second).sync_state, "paused");
  assert.notEqual(after.mailboxes.find((m: {account_id:string}) => m.account_id === first).sync_state, "paused");
  const rows = await demo.run(Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    return yield* sql`SELECT name_box,source_key FROM mailbox_connections`;
  }));
  assert.doesNotMatch(JSON.stringify(rows), /family|example\.test/i);
  assert.equal(new Set(rows.map(r => r.source_key)).size, 2);
  assert.ok(rows.every(r => r.source_key));
  assert.equal((await act("mailbox.disconnect", { ...family, accountId: first })).status, 200);
  assert.deepEqual((await state()).reviewAccounts, [second]);
  assert.equal((await state()).mailboxes[0].account_id, second);
  assert.equal((await act("mailbox.disconnect", family)).status, 200);
  assert.deepEqual((await state()).reviewAccounts, []);
});

test("each Outlook account type allows multiple Inboxes without sharing review permission", async t => {
  const { demo, start, cookie, state, behavior } = await setup(t);
  for (const provider of ["hotmail", "microsoft365"] as const) {
    const add = (label: string) => start(provider, actions, provider + label).then(flow => flow.callback());
    behavior.inbox = "inbox-1";
    assert.equal(await add(" one"), connected);
    assert.equal(await add(" duplicate"), success + "?error=duplicate");
    behavior.inbox = "inbox-2";
    assert.equal(await add(" two"), connected);
  }
  const before = await state();
  assert.equal(before.mailboxes.length, 4);
  const work = before.mailboxes.find((m: { name: string }) => m.name === "microsoft365 one");
  const grant = (accountIds: string[]) => demo.call("POST", actions, { action: "review.grant", accountIds }, cookie);
  assert.equal((await grant([work.account_id])).status, 200);
  const after = await state();
  assert.deepEqual(after.reviewAccounts, [work.account_id]);
  assert.equal(after.mailboxes.find((m: {name:string}) => m.name === "microsoft365 two").sync_state, "awaiting_access");
  assert.equal((await grant(before.mailboxes.map((m: {account_id:string}) => m.account_id))).status, 200);
  assert.equal((await state()).reviewAccounts.length, 4);
});

test("denial, supersession, a broader grant and an unavailable Inbox never link a mailbox", async t => {
  const { start, state, saved, requests, reads, behavior } = await setup(t);
  const old = await start("gmail");
  const live = await start("gmail");
  assert.equal(await old.callback(), failed);
  assert.equal(await live.callback("error=access_denied"), failed);
  assert.equal(await live.callback(), failed);
  assert.equal(requests.length, 0);
  behavior.extraScope = true;
  assert.equal(await (await start("hotmail")).callback(), failed);
  assert.equal(await (await start("microsoft365")).callback(), failed);
  assert.equal(reads.length, 0);
  behavior.extraScope = false;
  behavior.hide = true;
  for (const provider of mailboxProviders)
    assert.equal(await (await start(provider)).callback(), failed);
  assert.equal(reads.length, 3);
  assert.deepEqual((await state()).connections, {});
  assert.deepEqual(await saved(), []);
});

test("expiry during token exchange prevents even the Inbox lookup", async t => {
  const { start, saved, requests, reads, behavior } = await setup(t);
  const { callback } = await start("hotmail");
  const expired = Date.now() + 301_000;
  behavior.exchange = async () => { t.mock.method(Date, "now", () => expired); };
  assert.equal(await callback(), failed);
  assert.equal(requests.length, 1);
  assert.equal(reads.length, 0);
  assert.deepEqual(await saved(), []);
});

test("a replay during token exchange cannot spend the code twice", async t => {
  const { start, requests, behavior } = await setup(t);
  const waiting = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  behavior.exchange = async () => { waiting.resolve(); await resume.promise; };
  const { callback } = await start("gmail");
  const first = callback();
  try {
    await Promise.race([waiting.promise, first.then(() => assert.fail("exchange never started"))]);
    assert.equal(await callback(), failed);
  } finally {
    resume.resolve();
  }
  assert.equal(await first, success);
  assert.equal(requests.length, 1);
});

test("sign-out cancels a pending consent before any provider access", async t => {
  const { demo, start, cookie, saved, requests } = await setup(t);
  const { callback } = await start("gmail");
  assert.equal((await demo.call("POST", "/api/account/logout", {}, cookie)).status, 200);
  assert.equal(await callback(), failed);
  assert.equal(requests.length, 0);
  assert.deepEqual(await saved(), []);
});

test("work grants require the original directory and app, including after token or secret rotation", async t => {
  const options = { redirectUri: "https://example.invalid/api/account/oauth/microsoft365/callback",
    state: "test", verifier: "test", code: "fictional" };
  const run = <A, E>(effect: Effect.Effect<A, E>, overrides: Record<string, string> = {}) =>
    Effect.runPromise(effect.pipe(Effect.provideService(
      ConfigProvider.ConfigProvider, ConfigProvider.fromEnvRecord({ ...env, ...overrides }))));
  const work = "microsoft365";
  const begin = webAuthorizeUrl(work, options);
  const calls: URLSearchParams[] = [];
  let scope = "Mail.Read";
  t.mock.method(globalThis, "fetch", async (input: string, init: RequestInit) => {
    assert.equal(input, authority + "token");
    assert.equal(init.redirect, "error");
    calls.push(new URLSearchParams(String(init.body)));
    return Response.json({ access_token: "test", token_type: "Bearer", scope, refresh_token: "raw/" + calls.length });
  });
  for (const id of ["common", "organizations", "consumers", "00000000-0000-0000-0000-000000000000", "9188040d-6c67-4c5b-b112-36a304b66dad",
    "example.com", "../consumers", env.MICROSOFT365_TENANT_ID + "/token"]) {
    await assert.rejects(run(begin, { MICROSOFT365_TENANT_ID: id }), { code: "invalid_oauth_app_registration" });
  }
  await assert.rejects(run(begin, { MICROSOFT365_WEB_CLIENT_ID: "personal" }), { code: "invalid_oauth_app_registration" });
  await assert.rejects(run(authorize(work)), { code: "web_client_required" });
  await assert.rejects(run(refresh(work, "raw")), { code: "web_client_required" });
  const { binding } = await run(begin, { MICROSOFT365_TENANT_ID: env.MICROSOFT365_TENANT_ID.toUpperCase() });
  const exchange = webExchange(work, { ...options, binding });
  const changes: Record<string, string>[] = [{ MICROSOFT365_TENANT_ID: env.MICROSOFT365_WEB_CLIENT_ID },
    { MICROSOFT365_WEB_CLIENT_ID: env.MICROSOFT365_TENANT_ID }];
  for (const change of changes)
    await assert.rejects(run(exchange, change), { code: "oauth_registration_changed" });
  await assert.rejects(run(refresh(work, "raw", "web")), { code: "oauth_registration_changed" });
  assert.equal(calls.length, 0);
  const first = await run(exchange);
  const rotated = await run(refresh(work, first.refreshToken, "web"), { MICROSOFT365_WEB_CLIENT_SECRET: "new-secret" });
  assert.equal(calls[1].get("client_secret"), "new-secret");
  assert.equal(calls[1].get("refresh_token"), "raw/1");
  assert.equal(calls[1].get("scope"), outlook);
  assert.ok(rotated.refreshToken);
  await assert.rejects(run(refresh("hotmail", rotated.refreshToken, "web")), { code: "oauth_registration_changed" });
  for (const change of changes)
    await assert.rejects(run(refresh(work, rotated.refreshToken, "web"), change), { code: "oauth_registration_changed" });
  assert.equal(calls.length, 2);
  await run(refresh(work, rotated.refreshToken, "web"));
  assert.equal(calls[2].get("refresh_token"), "raw/2");
  for (scope of ["Mail.ReadWrite", "Mail.Read User.Read", "Mail.Read Mail.Read.Shared", "Mail.Read Mail.Send"])
    await assert.rejects(run(exchange), { code: "read_only_scope_required" });
});

test("personal and work attempts cannot trade callbacks, review grants or revocation", async t => {
  const { demo, start, cookie, state, requests, reads, post, behavior } = await setup(t);
  const personal = await start("hotmail");
  const work = await start("microsoft365");
  const swapped = await demo.call("GET", "/api/account/oauth/hotmail/callback?code=swap&state=" +
    work.params.get("state"), undefined, personal.binding);
  assert.equal(swapped.headers.get("location"), failed);
  assert.equal(requests.length, 0);
  assert.equal(await personal.callback(), success);
  const grant = (providers: readonly string[]) => demo.call("POST", actions, { action: "review.grant", providers }, cookie);
  assert.equal((await grant(["hotmail"])).status, 200);
  assert.equal(await work.callback(), success);
  const pending = await state();
  assert.deepEqual(pending.reviewProviders, ["hotmail"]);
  assert.equal(pending.mailboxes.find((m: { provider: string }) => m.provider === "microsoft365").sync_state, "awaiting_access");
  const blocked = await post(actions, "microsoft365", "mailbox.sync");
  assert.equal((await blocked.json()).code, "review_grant_required");
  assert.equal(requests.length, 2);
  assert.equal(reads.length, 2);
  assert.equal(await (await start("gmail")).callback(), success);
  assert.equal((await grant(mailboxProviders)).status, 200);
  assert.deepEqual((await state()).reviewProviders, mailboxProviders);
  assert.equal((await grant(["gmail", "hotmail"])).status, 200);
  assert.equal((await post(actions, "microsoft365", "mailbox.sync.start")).status, 409);
  assert.equal((await post(actions, "microsoft365", "mailbox.disconnect")).status, 200);
  assert.deepEqual((await state()).reviewProviders, ["gmail", "hotmail"]);
  assert.equal(await (await start("microsoft365")).callback(), success);
  for (const [error, suberror, code] of [
    ["interaction_required", "", "work_sign_in_required"],
    ["consent_required", "", "work_sign_in_required"],
    ["login_required", "", "work_sign_in_required"],
    ["invalid_grant", "basic_action", "work_sign_in_required"],
    ["invalid_grant", "additional_action", "work_sign_in_required"],
    ["invalid_grant", "user_password_expired", "work_sign_in_required"],
    ["invalid_grant", "bad_token", "reauthorize"],
    ["invalid_grant", "", "reauthorize"],
  ]) {
    behavior.tokenError = error;
    behavior.suberror = suberror;
    const denied = await post(actions, "microsoft365", "mailbox.scope");
    assert.equal(denied.status, 409);
    assert.deepEqual(await denied.json(), { code });
  }
  // The embedded HTTP runner wraps the entire request in a transaction.
  // The networked PostgreSQL test checks that the purge commits on this error.
  assert.equal(reads.length, 4);
  behavior.tokenError = "";
  assert.equal((await post(actions, "hotmail", "mailbox.scope")).status, 200);
});
