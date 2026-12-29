import { randomBytes } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { failure } from "../errors.ts";
import { connectMailbox } from "../mailbox-sync.ts";
import { mailboxProviders, webAuthorizeUrl, webExchange, webRedirectUri, type Provider } from "../providers/oauth.ts";
import { scoped, type Runner } from "../workspace/actions.ts";
import type { OwnerScope } from "../workspace/owner.ts";
import { constantTimeEquals, isOpaqueToken, opaqueToken, parseSessionCookie, sha256Digest, type IdentityConfig } from "./auth.ts";
import { confirmMailboxSession, connectionExists } from "./store.ts";

type Pending = {
  digest: Buffer;
  binding: string;
  registration: string;
  scope: OwnerScope;
  verifier: string;
  session: Buffer;
  expires: number;
  exchanging: boolean;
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
  function sweep() {
    const now = Date.now();
    for (const [id, row] of pending)
      if (row.expires <= now) pending.delete(id);
  }
  function connections(tenant: string) {
    const result: Record<string, { active: true }> = {};
    for (const provider of mailboxProviders) {
      const row = pending.get(key(tenant, provider));
      if (row && row.expires > Date.now()) result[provider] = { active: true };
    }
    return result;
  }
  async function start(req: IncomingMessage, res: ServerResponse, scope: OwnerScope, provider: Provider) {
    const session = parseSessionCookie(req, config);
    if (!session) throw failure(401, "account_session_required");
    sweep();
    if (await run(connectionExists(scope.tenant, provider)))
      throw failure(409, "already_connected");
    const state = opaqueToken();
    const verifier = randomBytes(32).toString("base64url");
    const { url, binding: registration } = await run(webAuthorizeUrl(provider, {
      redirectUri: webRedirectUri(provider, config.origin),
      state,
      verifier,
    }));
    const row: Pending = {
      digest: sha256Digest(state),
      binding: opaqueToken(),
      registration,
      scope,
      verifier,
      session,
      expires: Date.now() + 5 * 60_000,
      exchanging: false,
    };
    await run(confirmSession(row));
    const id = key(scope.tenant, provider);
    if (pending.get(id)?.exchanging) throw failure(409, "connection_in_progress");
    pending.set(id, row);
    res.setHeader("set-cookie", bindingCookie(provider, row.binding));
    return { url };
  }
  async function finish(req: IncomingMessage, res: ServerResponse, provider: Provider) {
    sweep();
    const params = new URL(req.url!, config.origin).searchParams;
    const states = params.getAll("state");
    const codes = params.getAll("code");
    const denial = params.has("error");
    if (states.length !== 1 || !isOpaqueToken(states[0]) ||
        (denial ? codes.length !== 0 : codes.length !== 1 || !codes[0]))
      throw failure(400, "invalid_oauth_callback");
    const digest = sha256Digest(states[0]);
    const match = [...pending.values()].find(row => constantTimeEquals(row.digest, digest));
    const prefix = bindingName(provider) + "=";
    const bindings = (req.headers.cookie ?? "").split(/;\s*/).filter(c => c.startsWith(prefix));
    if (!match || pending.get(key(match.scope.tenant, provider)) !== match || match.exchanging ||
        bindings.length !== 1 || bindings[0] !== prefix + match.binding)
      throw failure(400, "invalid_oauth_callback");
    // Consume before the first await. Keep the pending signal until commit.
    match.exchanging = true;
    const id = key(match.scope.tenant, provider);
    try {
      res.setHeader("set-cookie", bindingCookie(provider, ""));
      if (denial) throw failure(400, "oauth_consent_denied");
      const confirm = confirmSession(match);
      await run(confirm);
      const tokens = await run(webExchange(provider, {
        code: codes[0],
        redirectUri: webRedirectUri(provider, config.origin),
        verifier: match.verifier,
        binding: match.registration,
      }));
      await run(confirm);
      await run(scoped(connectMailbox(provider, "inbox", undefined, undefined, "private", undefined,
        { ...tokens, confirm }), match.scope));
    } finally {
      if (pending.get(id) === match) pending.delete(id);
    }
  }
  // Never include a code, provider error, state or token in the redirect.
  const callback = (provider: Provider) => async (req: IncomingMessage, res: ServerResponse) => {
    const failed = await finish(req, res, provider).then(() => false, () => true);
    res.writeHead(302, { location: "/dashboard/integrations" + (failed ? "?error=1" : "") }).end();
  };
  return { start, connections, callback };
}
