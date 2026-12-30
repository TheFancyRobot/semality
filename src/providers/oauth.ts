import { createHash, randomBytes } from "node:crypto";
import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { createServer, type ServerResponse } from "node:http";
import { Config, Effect, Redacted, Schema } from "effect";
import { failure } from "../errors.ts";

export const mailboxProviders = ["gmail", "hotmail", "microsoft365"] as const;
export type Provider = typeof mailboxProviders[number];
// Which operator registration a stored refresh token belongs to. Adopting a
// native row must keep refreshing with native config, so the kind is persisted.
export type ClientKind = "native" | "web";

const gmailRead = "https://www.googleapis.com/auth/gmail.readonly";
const graphRead = "https://graph.microsoft.com/Mail.Read";
const google = {
  authorize: "https://accounts.google.com/o/oauth2/v2/auth",
  token: "https://oauth2.googleapis.com/token",
  scope: gmailRead,
};
const microsoft = (directory: string) => {
  const base = "https://login.microsoftonline.com/" + directory + "/oauth2/v2.0/";
  return { authorize: base + "authorize", token: base + "token", scope: graphRead + " offline_access" };
};
const personal = { gmail: google, hotmail: microsoft("consumers") };
const guid = (id: string) => id !== "00000000-0000-0000-0000-000000000000" &&
  /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(id);
const consumerDirectory = "9188040d-6c67-4c5b-b112-36a304b66dad";

const tokenValue = Schema.String.check(Schema.isBetweenLength(1, 32768));
const TokenReply = Schema.Struct({
  access_token: tokenValue,
  token_type: Schema.NonEmptyString,
  scope: Schema.optionalKey(Schema.NonEmptyString),
  refresh_token: Schema.optionalKey(tokenValue),
});

// Release builds can supply public native app identifiers once for all mailbox
// owners. Endpoints, redirects and scopes always come from the adapter itself.
const PublicClientId = Schema.String.check(
  Schema.isPattern(/^[A-Za-z0-9._-]{1,512}$/),
);
const PublicClients = Schema.Struct({
  gmail: Schema.optionalKey(PublicClientId),
  hotmail: Schema.optionalKey(PublicClientId),
});
const publicClientsPath = fileURLToPath(
  new URL("../../deploy/oauth-public-clients.json", import.meta.url),
);
const publishedClient = (provider: keyof typeof personal) =>
  Effect.gen(function* () {
    const path = yield* Config.String("SEMALITY_PUBLIC_CLIENTS_FILE").pipe(
      // Existing deployments may mount their OAuth registration under the old setting.
      Config.orElse(() => Config.String("VERIMAIL_PUBLIC_CLIENTS_FILE")),
      Config.withDefault(publicClientsPath),
    );
    const contents = yield* Effect.tryPromise({
      try: (signal) => readFile(path, { encoding: "utf8", signal }),
      catch: (error) =>
        failure(
          503,
          error instanceof Error && "code" in error && error.code === "ENOENT"
            ? "provider_sign_in_unavailable"
            : "invalid_oauth_app_registration",
        ),
    });
    const clients = yield* Schema.decodeUnknownEffect(
      Schema.fromJsonString(PublicClients),
    )(contents, { onExcessProperty: "error" }).pipe(
      Effect.mapError(() => failure(503, "invalid_oauth_app_registration")),
    );
    return (
      clients[provider] ?? (yield* failure(503, "provider_sign_in_unavailable"))
    );
  });

// An incomplete web registration must never fall back to a native app.
const webClientConfig = (provider: Provider) =>
  Effect.gen(function* () {
    const prefix = provider.toUpperCase();
    const text = (name: string) =>
      Config.String(name).pipe(
        Config.orElse(() => Config.succeed("")),
        Config.map((value) => value.trim()),
      );
    const [id, secret, tenant] = yield* Effect.all([
      text(prefix + "_WEB_CLIENT_ID"),
      text(prefix + "_WEB_CLIENT_SECRET"),
      provider === "microsoft365" ? text("MICROSOFT365_TENANT_ID") : Effect.succeed(""),
    ]).pipe(
      Effect.mapError(() => failure(503, "invalid_oauth_app_registration")),
    );
    if (!id && !secret && !tenant)
      return yield* failure(503, "provider_web_client_unavailable");
    if (!Schema.is(PublicClientId)(id) || !/^[\x21-\x7e]{1,512}$/.test(secret))
      return yield* failure(503, "invalid_oauth_app_registration");
    if (provider === "microsoft365") {
      const directory = tenant.toLowerCase(), clientId = id.toLowerCase();
      if (!guid(directory) || directory === consumerDirectory || !guid(clientId))
        return yield* failure(503, "invalid_oauth_app_registration");
      // Microsoft refresh tokens are not tenant-bound. Keep the registration in the encrypted grant.
      const binding = `microsoft365/${directory}/${clientId}/`;
      return { clientId, secret: Redacted.make(secret), endpoints: microsoft(directory), binding };
    }
    return { clientId: id, secret: Redacted.make(secret), endpoints: personal[provider], binding: "" };
  });
export const webClientAvailable = (provider: Provider) => Effect.isSuccess(webClientConfig(provider));
export const microsoft365Configured = webClientAvailable("microsoft365");

const clientConfig = (provider: Provider, kind: ClientKind = "native") =>
  Effect.gen(function* () {
    if (kind === "web") return yield* webClientConfig(provider);
    if (provider === "microsoft365") return yield* failure(400, "web_client_required");
    const configured = (yield* Config.String(
      provider === "gmail" ? "GMAIL_CLIENT_ID" : "HOTMAIL_CLIENT_ID",
    ).pipe(Config.withDefault(""))).trim();
    const secret =
      configured && provider === "gmail"
        ? yield* Config.Redacted("GMAIL_CLIENT_SECRET").pipe(
            Config.withDefault(Redacted.make("")),
          )
        : undefined;
    return {
      clientId: configured || (yield* publishedClient(provider)),
      secret: secret && Redacted.value(secret) ? secret : undefined,
      endpoints: personal[provider],
      binding: "",
    };
  }).pipe(
    Effect.catchTag("ConfigError", () =>
      Effect.fail(failure(503, "invalid_oauth_app_registration")),
    ),
  );

function showConsent(url: string) {
  console.log(
    "Open this URL on this computer to approve read-only mailbox access:\n" +
      url,
  );
  if (
    !process.stdin.isTTY ||
    !process.stdout.isTTY ||
    process.env.SSH_CONNECTION
  )
    return;
  const launcher =
    process.platform === "darwin"
      ? "open"
      : process.platform === "linux"
        ? "xdg-open"
        : null;
  if (launcher) execFile(launcher, [url], { timeout: 5000 }, () => {});
}

function isReadOnly(provider: Provider, scope: string) {
  const scopes = scope.trim().split(/\s+/);
  if (provider === "gmail") return scopes.every((s) => s === gmailRead);
  const normalized = scopes.map((s) => s.toLowerCase());
  const mail = (s: string) =>
    s === "mail.read" ||
    s === graphRead.toLowerCase() ||
    s === encodeURIComponent(graphRead).toLowerCase();
  return (
    normalized.some(mail) &&
    normalized.every((s) => mail(s) || s === "offline_access")
  );
}

async function tokenBody(res: Response) {
  const reader = res.body?.getReader();
  if (!reader) throw Error();
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      bytes += value.length;
      if (bytes > 65536) {
        await reader.cancel();
        throw Error();
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
}

const exchange = (
  provider: Provider,
  client: { endpoints: typeof google; binding: string },
  params: URLSearchParams,
) =>
  Effect.gen(function* () {
    const response = yield* Effect.tryPromise({
      try: async (signal) => {
        const res = await fetch(client.endpoints.token, {
          method: "POST",
          body: params,
          redirect: "error",
          signal: AbortSignal.any([signal, AbortSignal.timeout(15000)]),
        });
        return { ok: res.ok, body: await tokenBody(res) };
      },
      catch: () => failure(503, "oauth_endpoint_unavailable"),
    });
    if (!response.ok) {
      const body = typeof response.body === "object" && response.body !== null ? response.body : {};
      const providerError = "error" in body ? body.error : undefined;
      if (
        provider === "gmail" &&
        !params.has("client_secret") &&
        "error_description" in body &&
        typeof body.error_description === "string" &&
        /client_secret is missing\b/i.test(body.error_description)
      )
        return yield* failure(503, "gmail_app_secret_required");
      if (
        providerError === "invalid_client" ||
        providerError === "unauthorized_client"
      )
        return yield* failure(503, "invalid_oauth_app_registration");
      if (provider === "microsoft365") {
        // Entra can signal an interactive step under invalid_grant. Preserve the saved reviews.
        const action = providerError === "invalid_grant" && "suberror" in body && typeof body.suberror === "string" &&
          ["basic_action", "additional_action", "message_only", "user_password_expired", "consent_required",
            "ui_not_allowed", "interrupted_user"].includes(body.suberror);
        if (action || providerError === "interaction_required" || providerError === "login_required" || providerError === "consent_required")
          return yield* failure(409, "work_sign_in_required");
      }
      const revoked = providerError === "invalid_grant";
      return yield* failure(
        revoked ? 401 : 502,
        revoked ? "oauth_grant_invalid" : "oauth_exchange_failed",
      );
    }
    const reply = yield* Schema.decodeUnknownEffect(TokenReply)(
      response.body,
    ).pipe(Effect.mapError(() => failure(502, "invalid_oauth_token_response")));
    if (
      reply.token_type.toLowerCase() !== "bearer" ||
      // RFC 6749 permits a refresh reply to omit unchanged scopes. Only refresh
      // tokens from an explicitly checked initial grant enter the credential store.
      (reply.scope === undefined
        ? params.get("grant_type") !== "refresh_token"
        : !isReadOnly(provider, reply.scope))
    ) {
      return yield* failure(403, "read_only_scope_required");
    }
    return {
      accessToken: reply.access_token,
      refreshToken: reply.refresh_token && client.binding + reply.refresh_token,
    };
  });

export const refresh = (
  provider: Provider,
  refreshToken: string,
  kind: ClientKind = "native",
) =>
  Effect.gen(function* () {
    const client = yield* clientConfig(provider, kind);
    const { clientId, secret, binding } = client;
    if (binding ? !refreshToken.startsWith(binding) || refreshToken.length <= binding.length
      : refreshToken.startsWith("microsoft365/"))
      return yield* failure(409, "oauth_registration_changed");
    const params = new URLSearchParams({
      grant_type: "refresh_token",
      client_id: clientId,
      refresh_token: refreshToken.slice(binding.length),
    });
    if (secret) params.set("client_secret", Redacted.value(secret));
    if (provider !== "gmail") params.set("scope", client.endpoints.scope);
    return yield* exchange(provider, client, params);
  });

function answer(res: ServerResponse, status: number, message: string, location?: string) {
  res.writeHead(status, {
    "content-type": "text/plain; charset=utf-8",
    "cache-control": "no-store",
    "referrer-policy": "no-referrer",
    "content-security-policy": "default-src 'none'; frame-ancestors 'none'",
    "x-content-type-options": "nosniff",
    connection: "close",
    ...(location && { location }),
  });
  res.end(message);
}

// Both dashboard flows finish at the registered origin with the browser binding.
export const webRedirectUri = (provider: Provider, origin: URL) =>
  origin.origin + "/api/account/oauth/" + provider + "/callback";
type Client = Effect.Success<ReturnType<typeof clientConfig>>;
type Authorization = { redirectUri: string; state: string; verifier: string };

function authorizationUrl(provider: Provider, { clientId, endpoints }: Client, opts: Authorization) {
  const url = new URL(endpoints.authorize);
  url.search = new URLSearchParams({
    client_id: clientId,
    response_type: "code",
    redirect_uri: opts.redirectUri,
    scope: endpoints.scope,
    state: opts.state,
    code_challenge_method: "S256",
    code_challenge: createHash("sha256")
      .update(opts.verifier)
      .digest("base64url"),
  }).toString();
  if (provider === "gmail") {
    url.searchParams.set("access_type", "offline");
    url.searchParams.set("prompt", "select_account consent");
  } else {
    url.searchParams.set("prompt", "select_account");
    url.searchParams.set("response_mode", "query");
  }
  return url.href;
}
export const webAuthorizeUrl = (provider: Provider, opts: Authorization) =>
  Effect.map(webClientConfig(provider), client => ({
    url: authorizationUrl(provider, client, opts), binding: client.binding,
  }));

type Exchange = { code: string; redirectUri: string; verifier: string };
const redeem = (provider: Provider, client: Client, opts: Exchange) =>
  Effect.gen(function* () {
    const { clientId, secret } = client;
    const params = new URLSearchParams({
      grant_type: "authorization_code",
      client_id: clientId,
      code: opts.code,
      redirect_uri: opts.redirectUri,
      code_verifier: opts.verifier,
    });
    if (secret) params.set("client_secret", Redacted.value(secret));
    const reply = yield* exchange(provider, client, params);
    if (!reply.refreshToken)
      return yield* failure(403, "offline_consent_required");
    return { accessToken: reply.accessToken, refreshToken: reply.refreshToken };
  });

export const webExchange = (provider: Provider, opts: Exchange & { binding: string }) =>
  Effect.gen(function* () {
    const client = yield* webClientConfig(provider);
    if (opts.binding !== client.binding)
      return yield* failure(409, "oauth_registration_changed");
    return yield* redeem(provider, client, opts);
  });

// A dashboard may explicitly offer a locally configured Google desktop app
// only in the absence of both web settings. Never downgrade a broken web setup.
const desktopClient = Effect.gen(function* () {
  const web = yield* Effect.result(webClientConfig("gmail"));
  const id = (yield* Config.String("GMAIL_CLIENT_ID").pipe(Config.withDefault(""))).trim();
  if (web._tag !== "Failure" || web.failure.code !== "provider_web_client_unavailable" ||
      !Schema.is(PublicClientId)(id)) return yield* failure(503, "gmail_desktop_unavailable");
  return yield* clientConfig("gmail");
});
export const gmailDesktopConfigured = Effect.isSuccess(desktopClient);
export const gmailDesktopExchange = (opts: Exchange & { binding: string }) =>
  Effect.gen(function* () {
    const client = yield* desktopClient;
    if (opts.binding !== client.clientId) return yield* failure(409, "oauth_registration_changed");
    return yield* redeem("gmail", client, opts);
  });

const loopback = (
  provider: Provider, client: Client, port: number, state: string, verifier: string,
  received: (code: string | null) => string | void, localStart = false,
) => Effect.gen(function* () {
  const path = provider === "gmail" ? "/" : "/callback";
  const host = provider === "gmail" ? "127.0.0.1" : "localhost";
  const start = "/start/" + randomBytes(32).toString("base64url");
  let redirect: URL, consent: string;
  let started = !localStart, consumed = false;
  const server = createServer({
    maxHeaderSize: 16384, requestTimeout: 10000, headersTimeout: 10000,
  }, (req, res) => {
    if (!redirect || req.method !== "GET" || req.headers.host !== redirect.host)
      return answer(res, 404, "Unknown callback.");
    if (!started && req.url === start) {
      started = true;
      return answer(res, 303, "", consent);
    }
    if (!started || !req.url?.startsWith(path + "?"))
      return answer(res, 404, "Unknown callback.");
    const params = new URLSearchParams(req.url.slice(path.length + 1));
    const codes = params.getAll("code"), errors = params.getAll("error");
    if (consumed || params.getAll("state").length !== 1 || params.get("state") !== state ||
        (errors.length ? errors.length !== 1 || codes.length : codes.length !== 1 || !codes[0] || codes[0].length > 8192))
      return answer(res, 400, "Invalid or expired sign-in.");
    consumed = true;
    const location = received(codes[0] ?? null);
    server.close();
    if (location) return answer(res, 303, "", location);
    if (errors.length) return answer(res, 400, "Sign-in was declined. Return to Semality.");
    answer(res, 200, "The sign-in response was received. Return to Semality.");
  });
  server.maxConnections = 12;
  const close = () => {
    server.close();
    server.closeAllConnections();
  };
  yield* Effect.tryPromise({
    try: (signal) => new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen({ port, host: "127.0.0.1", signal }, () => {
        server.off("error", reject);
        resolve();
      });
    }),
    catch: () => failure(409, "oauth_loopback_unavailable"),
  });
  const address = server.address();
  if (!address || typeof address === "string") {
    close();
    return yield* failure(500, "oauth_loopback_unavailable");
  }
  redirect = new URL("http://" + host + ":" + address.port + path);
  consent = authorizationUrl(provider, client, { redirectUri: redirect.href, state, verifier });
  return { url: localStart ? redirect.origin + start : consent, redirectUri: redirect.href,
    binding: client.clientId, close };
});

export const gmailDesktopStart = (state: string, verifier: string, received: (code: string | null) => string) =>
  Effect.flatMap(desktopClient, client => loopback("gmail", client, 0, state, verifier, received, true));

/** Local operator flow. The prompt receives only the provider's authorization URL. */
export const authorize = (
  provider: Provider,
  prompt: (url: string) => void = showConsent,
) =>
  Effect.scoped(
    Effect.gen(function* () {
      const client = yield* clientConfig(provider);
      const state = randomBytes(32).toString("base64url");
      const verifier = randomBytes(32).toString("base64url");
      const port = yield* Config.Int("OAUTH_CALLBACK_PORT").pipe(
        Config.withDefault(0),
        Effect.mapError(() => failure(400, "invalid_callback_port")),
      );
      if (port < 0 || port > 65535)
        return yield* failure(400, "invalid_callback_port");
      const callback = Promise.withResolvers<string | null>();
      const local = yield* Effect.acquireRelease(
        loopback(provider, client, port, state, verifier, callback.resolve),
        ({ close }) => Effect.sync(close),
      );
      yield* Effect.sync(() => prompt(local.url));
      const code = yield* Effect.promise(() => callback.promise).pipe(
        Effect.timeoutOrElse({
          duration: "5 minutes",
          orElse: () => failure(408, "oauth_callback_timeout"),
        }),
      );
      if (!code) return yield* failure(403, "oauth_consent_denied");
      const reply = yield* redeem(provider, client, { code, redirectUri: local.redirectUri, verifier });
      return reply.refreshToken;
    }),
  );
