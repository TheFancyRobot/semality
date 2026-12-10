import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { get } from "node:http";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { ConfigProvider, Effect, Fiber } from "effect";
import { TestClock } from "effect/testing";
import { authorize, refresh, type Provider } from "../src/providers/oauth.ts";

const gmailScope = "https://www.googleapis.com/auth/gmail.readonly";
const graphScope = "https://graph.microsoft.com/Mail.Read offline_access";
const realFetch = globalThis.fetch;
const keys = [
  "GMAIL_CLIENT_ID",
  "GMAIL_CLIENT_SECRET",
  "HOTMAIL_CLIENT_ID",
  "OAUTH_CALLBACK_PORT",
  "SEMALITY_PUBLIC_CLIENTS_FILE",
];
const original = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
beforeEach(() => {
  Object.assign(process.env, {
    GMAIL_CLIENT_ID: "synthetic-google-client",
    GMAIL_CLIENT_SECRET: "google-client-secret",
    HOTMAIL_CLIENT_ID: "synthetic-hotmail-client",
  });
  delete process.env.OAUTH_CALLBACK_PORT;
});
afterEach(() => {
  globalThis.fetch = realFetch;
  for (const k of keys) {
    if (original[k] === undefined) delete process.env[k];
    else process.env[k] = original[k];
  }
});

function tokenResponse(
  scope: string,
  refreshToken: string | undefined = "synthetic-refresh",
) {
  return Response.json({
    access_token: "synthetic-access",
    token_type: "Bearer",
    scope,
    refresh_token: refreshToken,
  });
}

function begin(provider: Provider, signal?: AbortSignal) {
  const prompted = Promise.withResolvers<URL>();
  const finished = Effect.runPromise(
    authorize(provider, (url) => prompted.resolve(new URL(url))).pipe(
      Effect.provideService(
        ConfigProvider.ConfigProvider,
        ConfigProvider.fromEnvRecord({ ...process.env }),
      ),
    ),
    { signal },
  );
  // Propagate startup errors to the caller even if it is still waiting for the prompt.
  void finished.catch((error) => prompted.reject(error));
  return { url: prompted.promise, finished };
}

async function callback(url: URL, params: URLSearchParams, host?: string) {
  const target = new URL(url.searchParams.get("redirect_uri")!);
  const expectedHost = target.host;
  target.hostname = "127.0.0.1";
  target.search = params.toString();
  return new Promise<Response>((resolve, reject) => {
    const req = get(
      target,
      {
        headers: { host: host ?? expectedHost },
        signal: AbortSignal.timeout(2000),
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.once("error", reject);
        res.on("end", () =>
          resolve(
            new Response(Buffer.concat(chunks), { status: res.statusCode }),
          ),
        );
      },
    );
    req.once("error", reject);
  });
}

for (const provider of ["gmail", "hotmail"] as const) {
  test(
    provider +
      " native sign-in binds state and PKCE to a single read-only exchange",
    { timeout: 5000 },
    async () => {
      const flow = begin(provider);
      const url = await flow.url;
      assert.equal(url.protocol, "https:");
      assert.equal(
        url.searchParams.get("scope"),
        provider === "gmail" ? gmailScope : graphScope,
      );
      assert.equal(url.searchParams.get("response_type"), "code");
      assert.equal(url.searchParams.get("code_challenge_method"), "S256");
      assert.ok(!url.searchParams.has("client_secret"));
      if (provider === "hotmail") assert.match(url.pathname, /^\/consumers\//);
      const state = url.searchParams.get("state")!;
      assert.ok(state.length >= 43);
      let calls = 0;
      globalThis.fetch = async (input, init) => {
        calls++;
        assert.equal(
          String(input),
          provider === "gmail"
            ? "https://oauth2.googleapis.com/token"
            : "https://login.microsoftonline.com/consumers/oauth2/v2.0/token",
        );
        assert.equal(init?.redirect, "error");
        assert.equal(init?.method, "POST");
        const body = init?.body;
        assert.ok(body instanceof URLSearchParams);
        assert.equal(body.get("code"), "synthetic-code");
        assert.equal(
          body.get("redirect_uri"),
          url.searchParams.get("redirect_uri"),
        );
        assert.equal(
          createHash("sha256")
            .update(body.get("code_verifier")!)
            .digest("base64url"),
          url.searchParams.get("code_challenge"),
        );
        assert.equal(body.has("client_secret"), provider === "gmail");
        return tokenResponse(provider === "gmail" ? gmailScope : "Mail.Read");
      };
      assert.equal(
        (
          await callback(
            url,
            new URLSearchParams({ state: "wrong", code: "synthetic-code" }),
          )
        ).status,
        400,
      );
      assert.equal(
        (
          await callback(
            url,
            new URLSearchParams({ state, code: "synthetic-code" }),
            "untrusted.test",
          )
        ).status,
        404,
      );
      const duplicate = new URLSearchParams({ state, code: "synthetic-code" });
      duplicate.append("state", state);
      assert.equal((await callback(url, duplicate)).status, 400);
      assert.equal(calls, 0);
      const res = await callback(
        url,
        new URLSearchParams({ code: "synthetic-code", state }),
      );
      assert.equal(res.status, 200);
      assert.doesNotMatch(
        await res.text(),
        /synthetic-code|synthetic-refresh|synthetic-access/,
      );
      assert.equal(await flow.finished, "synthetic-refresh");
      assert.equal(calls, 1);
      await assert.rejects(
        callback(url, new URLSearchParams({ code: "synthetic-code", state })),
      );
    },
  );
}

test(
  "callback denial and interrupt release the listener",
  { timeout: 5000 },
  async () => {
    const flow = begin("gmail");
    const url = await flow.url;
    const state = url.searchParams.get("state")!;
    await callback(
      url,
      new URLSearchParams({
        state,
        error: "access_denied",
        error_description: "SECRET",
      }),
    );
    await assert.rejects(flow.finished, { code: "oauth_consent_denied" });
    const abort = new AbortController();
    const cancelled = begin("hotmail", abort.signal);
    const next = await cancelled.url;
    abort.abort();
    await assert.rejects(cancelled.finished);
    await assert.rejects(
      callback(next, new URLSearchParams({ state: "unused", code: "unused" })),
    );
  },
);

test(
  "an unavailable callback port fails before presenting a sign-in URL",
  { timeout: 5000 },
  async () => {
    const abort = new AbortController();
    const first = begin("gmail", abort.signal);
    const url = await first.url;
    process.env.OAUTH_CALLBACK_PORT = new URL(
      url.searchParams.get("redirect_uri")!,
    ).port;
    try {
      await assert.rejects(
        Effect.runPromise(
          Effect.provide(
            authorize("gmail", () => assert.fail("unexpected prompt")),
            ConfigProvider.layer(
              ConfigProvider.fromEnvRecord({ ...process.env }),
            ),
          ),
        ),
        { code: "oauth_loopback_unavailable" },
      );
    } finally {
      abort.abort();
      await assert.rejects(first.finished);
    }
  },
);

test("the native callback deadline closes the loopback listener", { timeout: 5000 }, async () => {
  const prompted = Promise.withResolvers<URL>();
  const program = Effect.gen(function* () {
    const pending = yield* authorize("gmail", (url) => prompted.resolve(new URL(url))).pipe(Effect.forkChild);
    const url = yield* Effect.promise(() => prompted.promise);
    yield* TestClock.adjust("5 minutes");
    const result = yield* Effect.result(Fiber.join(pending));
    assert.equal(result._tag, "Failure");
    if (result._tag === "Failure") assert.equal(result.failure.code, "oauth_callback_timeout");
    return url;
  }).pipe(
    Effect.provide(TestClock.layer()),
    Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromEnvRecord(process.env)),
  );
  const url = await Effect.runPromise(program);
  await assert.rejects(callback(url, new URLSearchParams({ state: "unused", code: "unused" })));
});

test("refresh supports rotating or unchanged tokens and checks the granted read scope", async () => {
  let reply = Response.json({
    access_token: "synthetic-access",
    token_type: "bearer",
    scope: "Mail.Read",
  });
  globalThis.fetch = async (_url, init) => {
    const params = init?.body;
    assert.ok(params instanceof URLSearchParams);
    assert.equal(params.get("grant_type"), "refresh_token");
    assert.equal(params.get("refresh_token"), "synthetic-old");
    return reply;
  };
  assert.deepEqual(
    await Effect.runPromise(refresh("hotmail", "synthetic-old")),
    { accessToken: "synthetic-access", refreshToken: undefined },
  );
  reply = tokenResponse(
    encodeURIComponent("https://graph.microsoft.com/Mail.Read"),
  );
  assert.equal(
    (await Effect.runPromise(refresh("hotmail", "synthetic-old"))).accessToken,
    "synthetic-access",
  );
  reply = tokenResponse(gmailScope, "new");
  assert.deepEqual(await Effect.runPromise(refresh("gmail", "synthetic-old")), {
    accessToken: "synthetic-access",
    refreshToken: "new",
  });
  for (const [provider, scope] of [
    ["gmail", gmailScope + " https://mail.google.com/"],
    ["hotmail", "Mail.Read Mail.Send"],
    ["hotmail", "offline_access"],
  ] as const) {
    reply = tokenResponse(scope);
    await assert.rejects(
      Effect.runPromise(refresh(provider, "synthetic-old")),
      { code: "read_only_scope_required" },
    );
  }
  reply = Response.json({
    access_token: "synthetic-access",
    token_type: "Bearer",
  });
  assert.equal(
    (await Effect.runPromise(refresh("hotmail", "synthetic-old"))).accessToken,
    "synthetic-access",
  );
  reply = Response.json({ error: "invalid_client" }, { status: 401 });
  await assert.rejects(Effect.runPromise(refresh("gmail", "synthetic-old")), {
    code: "invalid_oauth_app_registration",
  });
  reply = Response.json(
    { error: "invalid_grant", error_description: "secret-provider-diagnostic" },
    { status: 400 },
  );
  await assert.rejects(Effect.runPromise(refresh("gmail", "synthetic-old")), {
    code: "oauth_grant_invalid",
  });
});

test("initial authorization requires an offline credential and rejects excessive Gmail scopes", async () => {
  for (const [scope, refresh_token, error] of [
    [gmailScope, undefined, "offline_consent_required"],
    [
      gmailScope + " https://www.googleapis.com/auth/gmail.modify",
      "synthetic-refresh",
      "read_only_scope_required",
    ],
  ] as const) {
    const flow = begin("gmail");
    const url = await flow.url;
    globalThis.fetch = async () =>
      Response.json({
        access_token: "access",
        token_type: "Bearer",
        scope,
        refresh_token,
      });
    await callback(
      url,
      new URLSearchParams({
        state: url.searchParams.get("state")!,
        code: "synthetic-code",
      }),
    );
    await assert.rejects(flow.finished, { code: error });
  }
});

test(
  "publisher registrations enable consent and refresh with empty installation settings",
  { timeout: 5000 },
  async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "semality-client-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const path = join(dir, "public.json");
    process.env.SEMALITY_PUBLIC_CLIENTS_FILE = path;
    process.env.GMAIL_CLIENT_ID = "";
    process.env.HOTMAIL_CLIENT_ID = "";
    // An unrelated operator secret must never accompany a published client ID.
    process.env.GMAIL_CLIENT_SECRET = "orphan-secret";
    const settings = ConfigProvider.layer(
      ConfigProvider.fromEnvRecord({ ...process.env }),
    );
    const prompt = () => assert.fail("Unexpected browser prompt");
    await assert.rejects(
      Effect.runPromise(Effect.provide(authorize("gmail", prompt), settings)),
      {
        code: "provider_sign_in_unavailable",
      },
    );
    await writeFile(
      path,
      JSON.stringify({
        gmail: "registered-gmail",
        client_secret: "wrong-file",
      }),
    );
    await assert.rejects(
      Effect.runPromise(Effect.provide(authorize("gmail", prompt), settings)),
      {
        code: "invalid_oauth_app_registration",
      },
    );
    await writeFile(
      path,
      JSON.stringify({
        gmail: "registered-gmail",
        hotmail: "registered-hotmail",
      }),
    );
    for (const provider of ["gmail", "hotmail"] as const) {
      const expected = "registered-" + provider;
      const flow = begin(provider);
      const url = await flow.url;
      assert.equal(url.searchParams.get("client_id"), expected);
      const calls: (string | null)[] = [];
      globalThis.fetch = async (_url, init) => {
        const body = init?.body;
        assert.ok(body instanceof URLSearchParams);
        assert.equal(body.get("client_id"), expected);
        assert.equal(body.has("client_secret"), false);
        calls.push(body.get("grant_type"));
        return tokenResponse(provider === "gmail" ? gmailScope : "Mail.Read");
      };
      await callback(
        url,
        new URLSearchParams({
          state: url.searchParams.get("state")!,
          code: "authorized",
        }),
      );
      const grant = await flow.finished;
      await Effect.runPromise(
        Effect.provide(refresh(provider, grant), settings),
      );
      assert.deepEqual(calls, ["authorization_code", "refresh_token"]);
    }
    // Upgraded installations can refresh with the original file setting. When
    // both settings exist, the Semality registration takes precedence.
    for (const config of [
      { VERIMAIL_PUBLIC_CLIENTS_FILE: path },
      {
        VERIMAIL_PUBLIC_CLIENTS_FILE: join(dir, "missing.json"),
        SEMALITY_PUBLIC_CLIENTS_FILE: path,
      },
    ]) {
      await Effect.runPromise(
        refresh("hotmail", "synthetic-grant").pipe(
          Effect.provideService(
            ConfigProvider.ConfigProvider,
            ConfigProvider.fromEnvRecord(config),
          ),
        ),
      );
    }
    globalThis.fetch = async () =>
      Response.json(
        {
          error: "invalid_request",
          error_description: "client_secret is missing.",
        },
        { status: 400 },
      );
    await assert.rejects(
      Effect.runPromise(
        Effect.provide(refresh("gmail", "synthetic-grant"), settings),
      ),
      { code: "gmail_app_secret_required" },
    );
  },
);
