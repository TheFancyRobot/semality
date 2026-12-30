import { randomBytes } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { failure, GatewayError } from "../errors.ts";
import { checkConnection, connectMailbox } from "../mailbox-sync.ts";
import { gmailDesktopStart, gmailDesktopExchange, mailboxProviders, webAuthorizeUrl, webExchange, webRedirectUri, type Provider } from "../providers/oauth.ts";
import { scoped, type Runner } from "../workspace/actions.ts";
import type { OwnerScope } from "../workspace/owner.ts";
import { constantTimeEquals, isOpaqueToken, opaqueToken, parseSessionCookie, sha256Digest, type IdentityConfig } from "./auth.ts";
import { confirmMailboxSession } from "./store.ts";

type Pending = {
  digest: Buffer;
  binding: string;
  registration: string;
  scope: OwnerScope;
  verifier: string;
  session: Buffer;
  expires: number;
  exchanging: boolean;
  name?: string;
  desktop?: { redirectUri: string; close: () => void };
  code?: string | null;
  timer?: NodeJS.Timeout;
};

const confirmSession = (row: Pending) =>
  confirmMailboxSession(row.session, row.scope.tenant, row.scope.principalId, row.expires);

export function createWebOAuth(config: IdentityConfig, run: Runner) {
  const pending = new Map<string, Pending>();
  const key = (tenant: string, provider: Provider) => tenant + "/" + provider;
  const bindingName = (provider: Provider) => "semality_oauth_" + provider;
  const bindingCookie = (provider: Provider, value: string) =>
    `${bindingName(provider)}=${value}; Path=/api/account/oauth/${provider}/callback; HttpOnly; SameSite=Lax; Max-Age=${value ? 300 : 0}` +
    (config.secure ? "; Secure" : "");
  let closed = false;
  function remove(id: string, row: Pending) {
    clearTimeout(row.timer);
    row.desktop?.close();
    if (pending.get(id) === row) pending.delete(id);
  }
  function sweep() {
    const now = Date.now();
    for (const [id, row] of pending)
      if (row.expires <= now) remove(id, row);
  }
  function connections(tenant: string) {
    const result: Record<string, { active: true }> = {};
    for (const provider of mailboxProviders) {
      const row = pending.get(key(tenant, provider));
      if (row && row.expires > Date.now()) result[provider] = { active: true };
    }
    return result;
  }
  async function start(req: IncomingMessage, res: ServerResponse, scope: OwnerScope, provider: Provider,
    name?: string, desktop = false) {
    const session = parseSessionCookie(req, config);
    if (!session) throw failure(401, "account_session_required");
    sweep();
    if (desktop && provider !== "gmail") throw failure(400, "invalid_option");
    await run(scoped(checkConnection(provider, name), scope));
    const state = opaqueToken();
    const verifier = randomBytes(32).toString("base64url");
    const redirectUri = webRedirectUri(provider, config.origin);
    const row: Pending = {
      digest: sha256Digest(state),
      binding: opaqueToken(),
      registration: "",
      name,
      scope,
      verifier,
      session,
      expires: Date.now() + 5 * 60_000,
      exchanging: false,
    };
    await run(confirmSession(row));
    const id = key(scope.tenant, provider);
    let flow: { url: string; binding: string };
    if (desktop) {
      const local = await run(gmailDesktopStart(state, verifier, code => {
        // Keep the Google code and state out of the dashboard URL.
        const ticket = opaqueToken();
        row.digest = sha256Digest(ticket);
        row.code = code;
        return redirectUri + "?desktop=" + ticket;
      }));
      row.desktop = local;
      flow = local;
    } else flow = await run(webAuthorizeUrl(provider, { redirectUri, state, verifier }));
    const previous = pending.get(id);
    if (closed || previous?.exchanging) {
      row.desktop?.close();
      throw failure(409, "connection_in_progress");
    }
    if (previous) remove(id, previous);
    row.registration = flow.binding;
    pending.set(id, row);
    row.timer = setTimeout(() => remove(id, row), row.expires - Date.now()).unref();
    res.setHeader("set-cookie", bindingCookie(provider, row.binding));
    return { url: flow.url };
  }
  async function finish(req: IncomingMessage, res: ServerResponse, provider: Provider) {
    sweep();
    const params = new URL(req.url!, config.origin).searchParams;
    const desktop = params.has("desktop");
    const states = params.getAll(desktop ? "desktop" : "state");
    const codes = params.getAll("code");
    const denial = params.has("error");
    if (states.length !== 1 || !isOpaqueToken(states[0]) ||
        (desktop ? params.size !== 1 :
          denial ? codes.length !== 0 || params.getAll("error").length !== 1 :
          codes.length !== 1 || !codes[0] || codes[0].length > 8192))
      throw failure(400, "invalid_oauth_callback");
    const digest = sha256Digest(states[0]);
    const match = [...pending.values()].find(row => constantTimeEquals(row.digest, digest));
    const prefix = bindingName(provider) + "=";
    const bindings = (req.headers.cookie ?? "").split(/;\s*/).filter(c => c.startsWith(prefix));
    if (!match || pending.get(key(match.scope.tenant, provider)) !== match || match.exchanging ||
        desktop !== !!match.desktop || (desktop && match.code === undefined) ||
        bindings.length !== 1 || bindings[0] !== prefix + match.binding)
      throw failure(400, "invalid_oauth_callback");
    // Consume before the first await. Keep the pending signal until commit.
    match.exchanging = true;
    const id = key(match.scope.tenant, provider);
    try {
      res.setHeader("set-cookie", bindingCookie(provider, ""));
      if (denial || match.code === null) throw failure(400, "oauth_consent_denied");
      const confirm = confirmSession(match);
      await run(confirm);
      const opts = {
        code: match.code ?? codes[0],
        redirectUri: match.desktop?.redirectUri ?? webRedirectUri(provider, config.origin),
        verifier: match.verifier,
        binding: match.registration,
      };
      const tokens = await run(match.desktop ? gmailDesktopExchange(opts) : webExchange(provider, opts));
      await run(confirm);
      await run(scoped(connectMailbox(provider, "inbox", undefined, undefined, "private", undefined,
        { ...tokens, confirm, kind: desktop ? "native" : "web" }, match.name), match.scope));
      return match.name ? "?connected=1" : "";
    } finally {
      remove(id, match);
    }
  }
  // Never include a code, provider error, state or token in the redirect.
  const callback = (provider: Provider) => async (req: IncomingMessage, res: ServerResponse) => {
    const result = await finish(req, res, provider).catch(error =>
      error instanceof GatewayError && error.code === "already_connected" ? "?error=duplicate" : "?error=1");
    res.writeHead(302, { location: "/dashboard/integrations" + result }).end();
  };
  function cancel(session: Buffer | null) {
    for (const [id, row] of pending)
      if (session && constantTimeEquals(session, row.session)) remove(id, row);
  }
  function close() {
    closed = true;
    for (const [id, row] of pending) remove(id, row);
  }
  return { start, connections, callback, cancel, close };
}
