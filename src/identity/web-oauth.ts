import { randomBytes } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { Effect } from "effect";
import { failure } from "../errors.ts";
import { readBody } from "../http.ts";
import {
  webAuthorizeUrl,
  webExchange,
  webRedirectUri,
  type Provider,
} from "../providers/oauth.ts";
import { connectMailbox } from "../mailbox-sync.ts";
import * as store from "../workspace/store.ts";
import { scoped, type WorkspaceEnv } from "../workspace/actions.ts";
import { MailboxOwner, type OwnerScope } from "../workspace/owner.ts";
import { opaqueToken, sha256Digest } from "./auth.ts";
import type { IdentityConfig } from "./auth.ts";
import type { Principal } from "./routes.ts";
import * as identity from "./store.ts";

// The dashboard runner provides services, the mail source and SQL; mailbox code
// needs all three.
type DashboardRunner = <A, E>(
  effect: Effect.Effect<A, E, WorkspaceEnv>,
  signal?: AbortSignal,
) => Promise<A>;
// Only one pending attempt per workspace and provider. The provider's state
// parameter carries a random single-use token; a separate random value binds the
// exchange to the browser that started it, so a copied state cannot be redeemed.
type Pending = {
  digest: Buffer;
  binding: string;
  user: string;
  tenant: string;
  scope: OwnerScope;
  provider: Provider;
  verifier: string;
  session: Buffer;
  expires: number;
};
export type WebOAuth = {
  start: (
    req: IncomingMessage,
    res: ServerResponse,
    principal: Principal,
  ) => Promise<void>;
  callback: (req: IncomingMessage, res: ServerResponse) => Promise<void>;
  pending: <A>(provider: Provider, tenant: string, run: (p: Pending) => A) => A | undefined;
};
const bindingName = (provider: Provider) =>
  "semality_oauth_" + provider;
// Path is scoped to the exact callback route so the nonce only travels there.
const bindingCookie = (
  config: IdentityConfig,
  provider: Provider,
  value: string,
) =>
  `${bindingName(provider)}=${value}; Path=/api/account/oauth/${provider}/callback; HttpOnly; SameSite=Lax; Max-Age=300` +
  (config.secure ? "; Secure" : "");
const bindingOf = (req: IncomingMessage, provider: Provider) =>
  (req.headers.cookie ?? "")
    .split(/;\s*/)
    .filter((entry) => entry.startsWith(bindingName(provider) + "="))
    .map((entry) => entry.slice(bindingName(provider).length + 1));
export function createWebOAuth(deps: {
  config: IdentityConfig;
  run: DashboardRunner;
  gatewayPort: number;
  personal: (
    userId: string,
  ) => Promise<{ tenant: string; owner: string; key: Buffer }>;
  storageKey: Buffer;
}): WebOAuth {
  const { config, run } = deps;
  const pending = new Map<string, Pending>();
  const key = (tenant: string, provider: Provider) => tenant + "/" + provider;
  const sweep = () => {
    const now = Date.now();
    for (const [id, row] of pending)
      if (row.expires <= now) pending.delete(id);
  };
  async function start(req: IncomingMessage, res: ServerResponse, principal: Principal) {
    const body = await readBody(req);
    if (!body || typeof body !== "object" || Array.isArray(body))
      throw failure(400, "invalid_request");
    const f = body as Record<string, unknown>;
    if (f.action !== "mailbox.connect") throw failure(400, "unknown_action");
    const provider = store.choice(f.provider, ["gmail", "hotmail"] as const);
    sweep();
    const mapping = await deps.personal(principal.id);
    // At most one pending attempt per workspace and provider; a new start
    // replaces an abandoned one instead of queueing it.
    pending.delete(key(mapping.tenant, provider));
    if (await run(identity.connectionExists(mapping.tenant, provider)))
      throw failure(409, "already_connected");
    const state = opaqueToken();
    const binding = opaqueToken();
    const verifier = randomBytes(32).toString("base64url");
    const row: Pending = {
      digest: sha256Digest(state),
      binding,
      user: principal.id,
      tenant: mapping.tenant,
      scope: {
        tenant: mapping.tenant,
        principalId: mapping.owner,
        key: deps.storageKey,
        hash: null,
      },
      provider,
      verifier,
      session: sha256Digest(
        (req.headers.cookie ?? "").match(
          new RegExp(config.cookie + "=([A-Za-z0-9_-]{43})"),
        )?.[1] ?? "",
      ),
      expires: Date.now() + 5 * 60_000,
    };
    pending.set(key(mapping.tenant, provider), row);
    const url = await run(
      webAuthorizeUrl(provider, {
        redirectUri: webRedirectUri(provider, config.origin),
        state,
        verifier,
      }),
    );
    res.setHeader("set-cookie", bindingCookie(config, provider, binding));
    return json(res, { url });
  }
  async function callback(req: IncomingMessage, res: ServerResponse) {
    sweep();
    const path = (req.url ?? "").split("?")[0] ?? "";
    const provider: Provider = path.endsWith("/gmail/callback")
      ? "gmail"
      : path.endsWith("/hotmail/callback")
        ? "hotmail"
        : ("" as Provider);
    const route = "/api/account/oauth/" + provider + "/callback";
    // Exact route and Host, or nothing is consumed.
    if (!provider || path !== route) throw failure(404, "not_found");
    const params = new URLSearchParams((req.url ?? "").slice(route.length + 1));
    const states = params.getAll("state");
    const codes = params.getAll("code");
    const denial = params.has("error");
    if (states.length !== 1 || (codes.length !== 1 && !denial) || (codes.length === 1 && denial))
      throw failure(400, "invalid_oauth_callback");
    const digest = sha256Digest(states[0]!);
    const match = [...pending.values()].find((row) =>
      row.digest.length === digest.length &&
      row.digest.every((byte, i) => byte === digest[i]) &&
      row.provider === provider,
    );
    const bindings = bindingOf(req, provider);
    // The nonce cookie must accompany state: state alone can be copied to
    // another browser, and clearing it only happens after valid browser binding.
    if (
      !match ||
      bindings.length !== 1 ||
      bindings[0] !== match.binding ||
      match.expires <= Date.now()
    ) {
      if (match) pending.delete(key(match.tenant, provider));
      throw failure(400, "invalid_oauth_callback");
    }
    // Revalidate the bound session before exchange.
    const live = await run(identity.sessionAlive(match.session));
    if (!live) {
      pending.delete(key(match.tenant, provider));
      throw failure(401, "account_session_required");
    }
    pending.delete(key(match.tenant, provider));
    clearBinding(res, config, provider);
    if (denial) throw failure(400, "oauth_consent_denied");
    const reply = await run(
      webExchange(provider, {
        code: codes[0]!,
        redirectUri: webRedirectUri(provider, config.origin),
        verifier: match.verifier,
      }),
    );
    // Scope and user are rechecked, and the connection write happens under the
    // same stored owner scope, so a changed mapping cannot be linked.
    const mapping = await deps.personal(match.user);
    if (mapping.tenant !== match.tenant || mapping.owner !== match.scope.principalId)
      throw failure(409, "workspace_changed");
    if (!(await run(identity.sessionAlive(match.session))))
      throw failure(401, "account_session_required");
    await run(
      scoped(
        connectMailbox(
          provider,
          undefined,
          ["INBOX"],
          undefined,
          "private",
          undefined,
          "web",
          reply.refreshToken,
        ),
        match.scope,
      ),
    );
    // The redirect carries no code, state or token, only the destination.
    res
      .writeHead(302, {
        location: "/dashboard/integrations",
        "cache-control": "no-store",
        "referrer-policy": "no-referrer",
      })
      .end();
  }
  return {
    start,
    callback,
    pending: (provider, tenant, use) => {
      const row = pending.get(key(tenant, provider));
      return row && row.expires > Date.now() ? use(row) : undefined;
    },
  };
}
const json = (res: ServerResponse, data: unknown) => {
  res
    .writeHead(200, { "content-type": "application/json; charset=utf-8" })
    .end(JSON.stringify(data));
};
const clearBinding = (
  res: ServerResponse,
  config: IdentityConfig,
  provider: Provider,
) => {
  res.appendHeader(
    "set-cookie",
    `${bindingName(provider)}=; Path=/api/account/oauth/${provider}/callback; HttpOnly; SameSite=Lax; Max-Age=0` +
      (config.secure ? "; Secure" : ""),
  );
};
export const oauthRoutes = (
  oauth: WebOAuth,
  authenticate: (req: IncomingMessage) => Promise<Principal | null>,
): Record<string, Record<string, (req: IncomingMessage, res: ServerResponse) => Promise<void>>> => ({
  GET: {
    "/api/account/oauth/gmail/callback": oauth.callback,
    "/api/account/oauth/hotmail/callback": oauth.callback,
  },
  POST: {
    "/api/account/oauth/connect": async (req, res) => {
      const principal = await authenticate(req);
      if (!principal) throw failure(401, "account_session_required");
      return oauth.start(req, res, principal);
    },
  },
});
export type { OwnerScope };
