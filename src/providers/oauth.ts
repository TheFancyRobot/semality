import { createHash, randomBytes } from "node:crypto";
import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { createServer, type ServerResponse } from "node:http";
import { Config, Effect, Redacted, Schema } from "effect";
import { failure } from "../services.ts";

export type Provider = "gmail" | "hotmail";
// Which operator registration a stored refresh token belongs to. Adopting a
// native row must keep refreshing with native config, so the kind is persisted.
export type ClientKind = "native" | "web";

const gmailRead = "https://www.googleapis.com/auth/gmail.readonly";
const graphRead = "https://graph.microsoft.com/Mail.Read";
const endpoints = {
  gmail: {
    authorize: "https://accounts.google.com/o/oauth2/v2/auth",
    token: "https://oauth2.googleapis.com/token",
    scope: gmailRead,
  },
  hotmail: {
    authorize:
      "https://login.microsoftonline.com/consumers/oauth2/v2.0/authorize",
    token: "https://login.microsoftonline.com/consumers/oauth2/v2.0/token",
    scope: graphRead + " offline_access",
  },
} as const;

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
const publishedClient = (provider: Provider) =>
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

// First-party web clients are configured as pairs (id plus secret) and are never
// mixed with the native desktop identifiers. A missing or half-configured pair
// leaves that connector unavailable with actionable text; the deployment never
// downgrades to someone else's client.
const webClientConfig = (provider: Provider) =>
  Effect.gen(function* () {
    const prefix = provider === "gmail" ? "GMAIL" : "HOTMAIL";
    const text = (name: string) =>
      Config.String(name).pipe(
        Config.orElse(() => Config.succeed("")),
        Config.map((value) => value.trim()),
      );
    const [id, secret] = yield* Effect.all([
      text(prefix + "_WEB_CLIENT_ID"),
      text(prefix + "_WEB_CLIENT_SECRET"),
    ]).pipe(
      Effect.mapError(() => failure(503, "invalid_oauth_app_registration")),
    );
    if (!id && !secret)
      return yield* failure(503, "provider_web_client_unavailable");
    // An incomplete pair is unusable rather than silently native.
    if (!id || !secret)
      return yield* failure(503, "invalid_oauth_app_registration");
    const valid = Schema.decodeUnknownSync(PublicClientId);
    try {
      valid(id);
      valid(secret);
    } catch {
      return yield* failure(503, "invalid_oauth_app_registration");
    }
    return { clientId: id, secret: Redacted.make(secret) };
  });
export const webClientAvailable = (provider: Provider) =>
  webClientConfig(provider).pipe(
    Effect.as(true),
    Effect.catch(() => Effect.succeed(false)),
  );
const clientConfig = (provider: Provider, kind: ClientKind = "native") =>
  Effect.gen(function* () {
    if (kind === "web") return yield* webClientConfig(provider);
    const configured = (yield* Config.String(
      provider === "gmail" ? "GMAIL_CLIENT_ID" : "HOTMAIL_CLIENT_ID",
    ).pipe(Config.withDefault(""))).trim();
    if (!configured)
      return { clientId: yield* publishedClient(provider), secret: undefined };
    const secret =
      provider === "gmail"
        ? yield* Config.Redacted("GMAIL_CLIENT_SECRET").pipe(
            Config.withDefault(Redacted.make("")),
          )
        : undefined;
    return {
      clientId: configured,
      secret: secret && Redacted.value(secret) ? secret : undefined,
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

const exchange = (provider: Provider, params: URLSearchParams) =>
  Effect.gen(function* () {
    const response = yield* Effect.tryPromise({
      try: async (signal) => {
        const res = await fetch(endpoints[provider].token, {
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
      const providerError =
        typeof response.body === "object" &&
        response.body !== null &&
        "error" in response.body
          ? response.body.error
          : undefined;
      if (
        provider === "gmail" &&
        !params.has("client_secret") &&
        typeof response.body === "object" &&
        response.body !== null &&
        "error_description" in response.body &&
        typeof response.body.error_description === "string" &&
        /client_secret is missing\b/i.test(response.body.error_description)
      )
        return yield* failure(503, "gmail_app_secret_required");
      if (
        providerError === "invalid_client" ||
        providerError === "unauthorized_client"
      )
        return yield* failure(503, "invalid_oauth_app_registration");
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
      refreshToken: reply.refresh_token,
    };
  });

export const refresh = (
  provider: Provider,
  refreshToken: string,
  kind: ClientKind = "native",
) =>
  Effect.gen(function* () {
    const { clientId, secret } = yield* clientConfig(provider, kind);
    const params = new URLSearchParams({
      grant_type: "refresh_token",
      client_id: clientId,
      refresh_token: refreshToken,
    });
    if (secret) params.set("client_secret", Redacted.value(secret));
    if (provider === "hotmail") params.set("scope", endpoints.hotmail.scope);
    return yield* exchange(provider, params);
  });

function answer(res: ServerResponse, status: number, message: string) {
  res.writeHead(status, {
    "content-type": "text/plain; charset=utf-8",
    "cache-control": "no-store",
    "referrer-policy": "no-referrer",
    "content-security-policy": "default-src 'none'; frame-ancestors 'none'",
    "x-content-type-options": "nosniff",
    connection: "close",
  });
  res.end(message);
}

// Account mode redirects the user's own browser, so the callback is a dashboard
// route rather than a loopback listener. The same fixed endpoints, read-only
// scopes and PKCE S256 rules apply; pending state lives in the dashboard process.
export const webRedirectUri = (provider: Provider, origin: URL) =>
  origin.origin + "/api/account/oauth/" + provider + "/callback";
export const webAuthorizeUrl = (
  provider: Provider,
  opts: { redirectUri: string; state: string; verifier: string },
) =>
  Effect.gen(function* () {
    const { clientId } = yield* webClientConfig(provider);
    const url = new URL(endpoints[provider].authorize);
    url.search = new URLSearchParams({
      client_id: clientId,
      response_type: "code",
      redirect_uri: opts.redirectUri,
      scope: endpoints[provider].scope,
      state: opts.state,
      code_challenge_method: "S256",
      code_challenge: createHash("sha256")
        .update(opts.verifier)
        .digest("base64url"),
    }).toString();
    if (provider === "gmail") {
      url.searchParams.set("access_type", "offline");
      url.searchParams.set("prompt", "consent");
    } else {
      url.searchParams.set("prompt", "select_account");
      url.searchParams.set("response_mode", "query");
    }
    return url.href;
  });
// The initial web grant must yield a refresh token under the checked read-only
// scope, exactly as the native flow requires.
export const webExchange = (
  provider: Provider,
  opts: {
    code: string;
    redirectUri: string;
    verifier: string;
  },
) =>
  Effect.gen(function* () {
    const { clientId, secret } = yield* webClientConfig(provider);
    const params = new URLSearchParams({
      grant_type: "authorization_code",
      client_id: clientId,
      code: opts.code,
      redirect_uri: opts.redirectUri,
      code_verifier: opts.verifier,
    });
    if (secret) params.set("client_secret", Redacted.value(secret));
    const reply = yield* exchange(provider, params);
    if (!reply.refreshToken)
      return yield* failure(403, "offline_consent_required");
    return reply;
  });

/** Local operator flow. The prompt receives only the provider's authorization URL. */
export const authorize = (
  provider: Provider,
  prompt: (url: string) => void = showConsent,
) =>
  Effect.scoped(
    Effect.gen(function* () {
      const { clientId, secret } = yield* clientConfig(provider);
      const state = randomBytes(32).toString("base64url");
      const verifier = randomBytes(32).toString("base64url");
      const port = yield* Config.Int("OAUTH_CALLBACK_PORT").pipe(
        Config.withDefault(0),
        Effect.mapError(() => failure(400, "invalid_callback_port")),
      );
      if (port < 0 || port > 65535)
        return yield* failure(400, "invalid_callback_port");
      // Google desktop clients use the loopback root. Microsoft mobile/desktop
      // applications can register HTTP localhost directly in the Entra portal.
      const host = provider === "gmail" ? "127.0.0.1" : "localhost";
      const path = provider === "gmail" ? "/" : "/callback";
      const callback = Promise.withResolvers<string | null>();
      let redirect: URL;
      let consumed = false;
      const server = yield* Effect.acquireRelease(
        Effect.sync(() =>
          createServer(
            {
              maxHeaderSize: 16384,
              requestTimeout: 10000,
              headersTimeout: 10000,
            },
            (req, res) => {
              if (
                !redirect ||
                req.method !== "GET" ||
                req.headers.host !== redirect.host ||
                !req.url?.startsWith(path + "?")
              ) {
                return answer(res, 404, "Unknown callback.");
              }
              const params = new URLSearchParams(
                req.url.slice(path.length + 1),
              );
              if (
                consumed ||
                params.getAll("state").length !== 1 ||
                params.get("state") !== state
              ) {
                return answer(res, 400, "Invalid or expired sign-in.");
              }
              if (params.has("error")) {
                consumed = true;
                answer(res, 400, "Sign-in was declined. Return to Semality.");
                callback.resolve(null);
                return;
              }
              const code = params.get("code");
              if (
                !code ||
                code.length > 8192 ||
                params.getAll("code").length !== 1
              )
                return answer(res, 400, "Invalid callback.");
              consumed = true;
              answer(
                res,
                200,
                "The sign-in response was received. Return to Semality.",
              );
              callback.resolve(code);
            },
          ),
        ),
        (server) =>
          Effect.promise(
            () =>
              new Promise<void>((resolve) => {
                server.close(() => resolve());
                server.closeAllConnections();
              }),
          ),
      );
      server.maxConnections = 12;
      yield* Effect.tryPromise({
        try: (signal) =>
          new Promise<void>((resolve, reject) => {
            server.once("error", reject);
            server.listen({ port, host: "127.0.0.1", signal }, () => {
              server.off("error", reject);
              resolve();
            });
          }),
        catch: () => failure(409, "oauth_loopback_unavailable"),
      });
      const address = server.address();
      if (!address || typeof address === "string")
        return yield* failure(500, "oauth_loopback_unavailable");
      redirect = new URL("http://" + host + ":" + address.port + path);
      const url = new URL(endpoints[provider].authorize);
      url.search = new URLSearchParams({
        client_id: clientId,
        response_type: "code",
        redirect_uri: redirect.href,
        scope: endpoints[provider].scope,
        state,
        code_challenge_method: "S256",
        code_challenge: createHash("sha256")
          .update(verifier)
          .digest("base64url"),
      }).toString();
      if (provider === "gmail") {
        url.searchParams.set("access_type", "offline");
        url.searchParams.set("prompt", "consent");
      } else {
        url.searchParams.set("prompt", "select_account");
        url.searchParams.set("response_mode", "query");
      }
      yield* Effect.sync(() => prompt(url.href));
      const code = yield* Effect.promise(() => callback.promise).pipe(
        Effect.timeoutOrElse({
          duration: "5 minutes",
          orElse: () => failure(408, "oauth_callback_timeout"),
        }),
      );
      if (!code) return yield* failure(403, "oauth_consent_denied");
      const params = new URLSearchParams({
        grant_type: "authorization_code",
        client_id: clientId,
        code,
        redirect_uri: redirect.href,
        code_verifier: verifier,
      });
      if (secret) params.set("client_secret", Redacted.value(secret));
      const reply = yield* exchange(provider, params);
      if (!reply.refreshToken)
        return yield* failure(403, "offline_consent_required");
      return reply.refreshToken;
    }),
  );
