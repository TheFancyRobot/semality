import {
  createHash,
  createHmac,
  randomBytes,
  timingSafeEqual,
} from "node:crypto";
import { Effect, Layer, Option, Semaphore } from "effect";
import { Kdf, Password } from "effect/crypto";
import { NodeCrypto } from "@effect/platform-node-shared";
import type { IncomingMessage } from "node:http";
import { failure } from "../errors.ts";

export type DashboardMode = "accounts" | "legacy-local";
export type IdentityConfig = {
  mode: DashboardMode;
  origin: URL;
  publicSignup: boolean;
  multiTenant: boolean;
  superadminIds: ReadonlySet<string>;
  trustProxy: boolean;
  port: number;
  // Host-only session cookie: __Host- prefixed over HTTPS, loopback name on
  // literal loopback http.
  cookie: string;
  secure: boolean;
  // Random PHC initialized at startup so an unknown account costs real work.
  dummyHash: string;
};
const flag = (value: string | undefined, name: string, fallback: boolean) => {
  if (value === undefined || value === "") return fallback;
  if (value === "true") return true;
  if (value === "false") return false;
  throw Error("Invalid " + name + ": expected true or false");
};
// Strict startup validation: unparseable dashboard configuration aborts the
// process instead of silently downgrading authentication.
export function parseIdentityConfig(
  env: NodeJS.ProcessEnv = process.env,
): Omit<IdentityConfig, "dummyHash"> {
  const mode = env.DASHBOARD_MODE ?? "accounts";
  if (mode !== "accounts" && mode !== "legacy-local")
    throw Error("Invalid DASHBOARD_MODE");
  const port = Number(env.DASHBOARD_PORT ?? 3473);
  if (!Number.isInteger(port) || port < 1 || port > 65535)
    throw Error("Invalid DASHBOARD_PORT");
  let origin: URL;
  try {
    origin = new URL(env.DASHBOARD_ORIGIN ?? "http://127.0.0.1:" + port);
  } catch {
    throw Error("Invalid DASHBOARD_ORIGIN");
  }
  if (
    !["http:", "https:"].includes(origin.protocol) ||
    origin.pathname !== "/" ||
    origin.search ||
    origin.hash ||
    origin.username ||
    origin.password
  )
    throw Error("Invalid DASHBOARD_ORIGIN");
  const secure = origin.protocol === "https:";
  const loopback =
    origin.hostname === "127.0.0.1" ||
    origin.hostname === "localhost" ||
    origin.hostname === "[::1]";
  if (!secure && !loopback)
    throw Error(
      "DASHBOARD_ORIGIN may use http only on the loopback dashboard socket",
    );
  const trustProxy = flag(
    env.DASHBOARD_TRUST_PROXY,
    "DASHBOARD_TRUST_PROXY",
    false,
  );
  // Proxy trust is only meaningful when the dashboard itself listens on loopback
  // behind an HTTPS-terminating proxy: the origin must be HTTPS.
  if (trustProxy && !secure)
    throw Error(
      "DASHBOARD_TRUST_PROXY requires an HTTPS public origin served through a loopback proxy",
    );
  const configured = env.DASHBOARD_SUPERADMIN_IDS?.trim();
  const ids = configured ? configured.split(",").map((id) => id.trim().toLowerCase()) : [];
  if (ids.some((id) => !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(id)))
    throw Error("DASHBOARD_SUPERADMIN_IDS must contain comma-separated account UUIDs");
  return {
    superadminIds: new Set(ids),
    mode,
    origin,
    publicSignup: flag(
      env.DASHBOARD_PUBLIC_SIGNUP,
      "DASHBOARD_PUBLIC_SIGNUP",
      false,
    ),
    multiTenant: flag(
      env.DASHBOARD_MULTI_TENANT,
      "DASHBOARD_MULTI_TENANT",
      false,
    ),
    trustProxy,
    port,
    cookie: secure ? "__Host-semality_session" : "semality_loopback_session",
    secure,
  };
}
const hostName = (host: string) => {
  const at = host.lastIndexOf(":");
  return at > 0 && /^\d+$/.test(host.slice(at + 1)) ? host.slice(0, at) : host;
};
export const isLoopbackHost = (host: string | undefined) => {
  if (!host) return false;
  const name = hostName(host);
  return (
    name === "127.0.0.1" ||
    name === "localhost" ||
    name === "[::1]" ||
    name === "::1"
  );
};
// The dashboard serves only its configured Host; anything else is refused.
export const validDashboardHost = (
  req: IncomingMessage,
  config: Pick<IdentityConfig, "origin" | "trustProxy">,
) => {
  const host = req.headers.host;
  if (typeof host !== "string" || !host) return false;
  if (host === config.origin.host) return true;
  // Only with an explicitly trusted loopback proxy may the socket's own
  // loopback Host reach the public origin.
  return config.trustProxy && isLoopbackHost(host);
};
// Browsers omit Origin on same-origin reads and top-level navigations.
export const validDashboardOrigin = (
  req: IncomingMessage,
  config: Pick<IdentityConfig, "origin" | "secure">,
  publicDocument: boolean,
) => {
  const origin = req.headers.origin;
  if (origin !== undefined) return origin === config.origin.origin;
  if (req.method !== "GET" && req.method !== "HEAD") return false;
  if (!config.secure) return isLoopbackHost(req.headers.host);
  return req.headers["sec-fetch-site"] === "same-origin" || (
    publicDocument && req.headers["sec-fetch-mode"] === "navigate" &&
    req.headers["sec-fetch-dest"] === "document"
  );
};
// Default to the socket peer. With a trusted loopback proxy a single validated
// X-Real-IP (overwritten by that proxy) is honored; X-Forwarded-For is never
// parsed and arbitrary headers are never trusted.
export const peerAddress = (
  req: IncomingMessage,
  config: Pick<IdentityConfig, "trustProxy">,
) => {
  if (config.trustProxy) {
    const value = req.headers["x-real-ip"];
    if (
      typeof value === "string" &&
      /^(\d{1,3}\.){3}\d{1,3}$/.test(value)
    )
      return value;
    if (typeof value === "string" && /^[0-9A-Fa-f:]+$/.test(value))
      return value;
  }
  return req.socket.remoteAddress ?? "unknown";
};

// Session digests carry the same namespace the store writes with, so a cookie
// can never collide with an invite or bearer digest.
export const SESSION_NAMESPACE = "semality/session/v1:";
export const sha256Digest = (token: string) =>
  Buffer.from(
    createHash("sha256").update(SESSION_NAMESPACE + token).digest(),
  );
export const hmacSha256 = (key: Buffer, message: string) =>
  Buffer.from(createHmac("sha256", key).update(message).digest());
export const constantTimeEquals = (a: Buffer, b: Buffer) =>
  a.length === b.length && timingSafeEqual(a, b);
// 32 bytes from node:crypto as unpadded canonical base64url.
export const opaqueToken = () => randomBytes(32).toString("base64url");
const TOKEN = /^[A-Za-z0-9_-]{43}$/;
export const isOpaqueToken = (value: unknown) =>
  typeof value === "string" && TOKEN.test(value);
export const SEARCH_SESSION_SCHEME = "SemalitySession ";

// A duplicated or malformed credential cookie is refused, never guessed.
export function parseSessionCookie(
  req: IncomingMessage,
  config: Pick<IdentityConfig, "cookie">,
): Buffer | null {
  const token = sessionCookieToken(req, config);
  return token === null ? null : sha256Digest(token);
}
export function sessionCookieToken(
  req: IncomingMessage,
  config: Pick<IdentityConfig, "cookie">,
): string | null {
  const values = (req.headers.cookie ?? "")
    .split(/;\s*/)
    .filter((entry) => entry.startsWith(config.cookie + "="))
    .map((entry) => entry.slice(config.cookie.length + 1));
  if (values.length === 0) return null;
  if (values.length !== 1 || !TOKEN.test(values[0]!))
    throw failure(401, "invalid_session");
  return values[0]!;
}
export const sessionCookie = (
  config: Pick<IdentityConfig, "cookie" | "secure">,
  token: string,
  maxAge = 8 * 3600,
) =>
  `${config.cookie}=${token}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAge}` +
  (config.secure ? "; Secure" : "");
export const clearedSessionCookie = (
  config: Pick<IdentityConfig, "cookie" | "secure">,
) => sessionCookie(config, "", 0);

// One Argon2id policy. Stored PHC strings keep verifying after a policy change
// and are upgraded only through needsRehash following a successful login.
const passwordLayer = Password.layer({
  algorithm: Kdf.argon2id({ memory: 65536, passes: 3, parallelism: 1 }),
}).pipe(Layer.provide([NodeCrypto.layerKdf, NodeCrypto.layerSecureRandom]));
// Bounded per Node process: excess work is refused with the throttling response
// instead of queueing unbounded CPU behind an attacker.
const argon = Semaphore.makeUnsafe(4);
const gated = <A>(self: Effect.Effect<A, unknown, Password.Password>) =>
  Effect.runPromise(
    Effect.flatMap(
      argon.withPermitsIfAvailable(1)(Effect.provide(self, passwordLayer)),
      (option) =>
        option._tag === "Some"
          ? Effect.succeed((option as Option.Some<A>).value)
          : failure(429, "rate_limited"),
    ),
  );
export const hashPassword = (password: string) =>
  gated(Effect.flatMap(Password.Password, (service) => service.hash(password)));
export const verifyPassword = (password: string, stored: string) =>
  gated(
    Effect.flatMap(Password.Password, (service) => service.verify(password, stored)),
  );
export const needsRehash = (stored: string) =>
  gated(Effect.flatMap(Password.Password, (service) => service.needsRehash(stored)));
// Startup probe: fails when native Argon2id is unavailable and returns one
// random dummy PHC used for unknown or disabled accounts.
export const identityReady = () =>
  Effect.flatMap(
    Effect.provide(
      Effect.gen(function* () {
        const service = yield* Password.Password;
        const dummy = yield* service.hash(opaqueToken());
        const wrong = yield* service.verify("probe-only", dummy);
        return { dummy, wrong };
      }),
      passwordLayer,
    ),
    ({ dummy, wrong }) =>
      wrong ? failure(500, "kdf_unavailable") : Effect.succeed(dummy),
  );
export function identityConfig(
  base: Omit<IdentityConfig, "dummyHash">,
  dummyHash: string,
): IdentityConfig {
  return { ...base, dummyHash };
}
