import { createHash, randomBytes, randomUUID } from "node:crypto";
import { createServer as createNet } from "node:net";
import { Cause, Effect, Layer, ManagedRuntime } from "effect";
import { ConfigProvider } from "effect";
import { SqlClient } from "effect/sql";
import { gateway } from "../src/http.ts";
import {
  MailSource,
  connectMailbox,
  convertToPrivateReview,
  syncMailbox,
  type FolderSelection,
} from "../src/mailbox-sync.ts";
import { MailboxOwner } from "../src/workspace/owner.ts";
import { encrypt } from "../src/privacy.ts";
import type { Provider } from "../src/providers/oauth.ts";
import {
  identityReady,
  parseIdentityConfig,
  sha256Digest,
} from "../src/identity/auth.ts";
import * as identity from "../src/identity/store.ts";
import { createManagedDashboard } from "../src/workspace/managed.ts";
import { listen, portOf } from "../src/workspace/server.ts";
import { openEmbeddedDemo } from "./embedded-db.ts";
// A random loopback port keeps the dashboard Host and Origin checks exact.
async function freePort() {
  const probe = createNet();
  const { promise, resolve } = Promise.withResolvers<number>();
  probe.listen(0, "127.0.0.1", () => {
    const address = probe.address();
    resolve(typeof address === "object" && address ? address.port : 0);
  });
  const port = await promise;
  await new Promise<void>((done) => probe.close(() => done()));
  return port;
}
// Synthetic accounts deployment: ordered embedded migrations (identity schema
// included), a managed dashboard on its own port and the loopback gateway it
// proxies to. Randomized per case; no shared env, ports or live volumes.
export type SyntheticMail = {
  provider: Provider;
  messages: readonly { id: string; subject: string; body: string; hours: number }[];
};
export async function openAccountsDemo(
  options: {
    hostname?: "localhost" | "127.0.0.1";
    publicSignup?: boolean;
    multiTenant?: boolean;
    env?: Record<string, string>;
    embedded?: { fixtureAttention?: boolean };
    // Synthetic provider pages for connect/sync flows; defaults stay offline.
    mail?: SyntheticMail;
  } = {},
) {
  const storageKey = randomBytes(32);
  const port = await freePort();
  const origin = "http://" + (options.hostname ?? "127.0.0.1") + ":" + port;
  const env: Record<string, string> = {
    DASHBOARD_MODE: "accounts",
    DASHBOARD_ORIGIN: origin,
    DASHBOARD_PORT: String(port),
    DASHBOARD_PUBLIC_SIGNUP: String(options.publicSignup ?? false),
    DASHBOARD_MULTI_TENANT: String(options.multiTenant ?? false),
    ...options.env,
  };
  // Native Argon2id must be available or this fails the way startup does.
  const config = parseIdentityConfig(env);
  await Effect.runPromise(identityReady());
  const { db, services } = await openEmbeddedDemo(options.embedded);
  // The loopback gateway must run as gateway_api so its `current_user` check
  // and RLS apply, exactly like the legacy browser fixtures. The dashboard's
  // own runner still escalates to gateway_writer per transaction.
  await db.exec("SET ROLE gateway_api");
  const settings = ConfigProvider.layer(
    ConfigProvider.fromEnvRecord({
      CONTENT_KEY: randomBytes(32).toString("hex"),
      OAUTH_STORAGE_KEY: storageKey.toString("hex"),
      ...env,
    }),
  );
  const mail = options.mail;
  const syntheticSource = mail
    ? Layer.succeed(MailSource, {
        authorize: () => Effect.succeed("synthetic-refresh-" + randomUUID()),
        gmailAddress: token => Effect.succeed(token + "@example.test"),
        refresh: (_, token) =>
          Effect.succeed({
            accessToken: token + "-access",
            refreshToken: undefined,
          }),
        listFolders: (_provider, _token, inboxOnly) =>
          Effect.succeed([
            { id: "INBOX", name: "Inbox" },
            ...inboxOnly ? [] : [{ id: "archive", name: "Archive" }],
          ]),
        readPage: (provider, _token, cursor) =>
          Effect.succeed({
            changes:
              provider === mail.provider && !cursor
                ? mail.messages.map((m) => ({
                    kind: "upsert" as const,
                    subject: m.subject,
                    body: m.body,
                    id: m.id,
                    thread: m.id,
                    receivedAt: new Date(
                      Date.now() - m.hours * 3600_000,
                    ).toISOString(),
                    isRead: false,
                    names: [],
                    folderIds: ["INBOX"],
                  }))
                : [],
            cursor: "synthetic-current",
            complete: true,
          }),
        sanitize: (subject, body) => Effect.succeed({ subject, body }),
      })
    : MailSource.live;
  const runtime = ManagedRuntime.make(
    Layer.mergeAll(services, syntheticSource).pipe(
      Layer.provideMerge(settings),
    ),
  );
  const run = async <A, E>(
    effect: Effect.Effect<A, E, SqlClient.SqlClient>,
    signal?: AbortSignal,
  ) => {
    const exit = await runtime.runPromiseExit(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        return yield* sql.withTransaction(
          Effect.gen(function* () {
            yield* sql.unsafe("SET LOCAL ROLE gateway_dashboard");
            return yield* effect;
          }),
        );
      }),
      { signal },
    );
    if (exit._tag === "Success") return exit.value;
    throw Cause.squash((exit as { cause: Cause.Cause<unknown> }).cause);
  };
  const api = gateway(runtime);
  await listen(api.server, 0);
  await run(identity.identityReadyCheck(config.superadminIds));
  const app = createManagedDashboard({
    config,
    gatewayPort: portOf(api.server),
    run: run as never,
    storageKey,
  });
  await listen(app.server, port);
  const call = (
    method: "GET" | "POST",
    path: string,
    body?: unknown,
    cookie = "",
    extra: Record<string, string> = {},
  ) =>
    fetch(origin + path, {
      method,
      headers: {
        host: new URL(origin).host,
        origin,
        ...(method === "POST"
          ? {
              "content-type": "application/json",
              "x-semality-workspace": "1",
            }
          : {}),
        ...(cookie ? { cookie } : {}),
        ...extra,
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      redirect: "manual",
    });
  const cookieOf = (response: Response) => {
    const value = response.headers.get("set-cookie");
    return value ? value.split(";")[0]! : "";
  };
  const hasAdmin = await run(identity.hasDeploymentOwner());
  return {
    app,
    db,
    run,
    api,
    port,
    origin,
    config,
    storageKey,
    call,
    cookieOf,
    // The stored digest of a session cookie token, for revocation assertions.
    digest: (token: string) => sha256Digest(token),
    hasAdmin,
    mintBootstrap: (username: string) =>
      run(identity.mintBootstrapInvite(username)),
    mintInstance: (username: string) =>
      run(identity.mintInvite("instance", username, null)),
    mintLegacy: (username: string, tenant: string) =>
      run(identity.mintInvite("legacy", username, null, tenant)),
    // Seed a connected mailbox under an account's personal scope, through the
    // same code paths the dashboard uses.
    seedMailbox: async (
      userId: string,
      provider: Provider,
      opts: { privateReview?: boolean; sync?: boolean; indexed?: boolean; name?: string } = {},
    ) => {
      const scopeFor = async (id: string) => {
        const mapping = await run(identity.workspaceMapping(id));
        if (!mapping) throw Error("unmapped account");
        return mapping;
      };
      const scoped = async <A, E, R>(
        mapping: { tenant: string; owner: string },
        effect: Effect.Effect<A, E, R | MailboxOwner>,
      ) =>
        run<A, E>(
          Effect.provideService(effect as Effect.Effect<A, E, R>, MailboxOwner, {
            tenant: mapping.tenant,
            principalId: mapping.owner,
            key: storageKey,
            hash: null,
          }) as never,
        );
      const mapping = await scopeFor(userId);
      const accountId = await scoped(
        mapping,
        connectMailbox(
          provider,
          opts.name ? "inbox" : undefined,
          opts.name ? undefined : ["INBOX"] as FolderSelection,
          undefined,
          opts.indexed ? "indexed" : "private",
          undefined, undefined, opts.name,
        ),
      );
      // A private mailbox needs its review key before the first sync, so the
      // caller decides when to import.
      if (opts.sync !== false) {
        await scoped(mapping, syncMailbox({ provider, accountId }));
        if (opts.privateReview)
          await scoped(mapping, convertToPrivateReview({ provider, accountId }));
      }
      return mapping;
    },
    // Import once the browser has registered the review key and granted access.
    syncMailboxFor: async (userId: string, provider: Provider) => {
      const mapping = await run(identity.workspaceMapping(userId));
      if (!mapping) throw Error("unmapped account");
      return run(
        Effect.provideService(syncMailbox(provider), MailboxOwner, {
          tenant: mapping.tenant,
          principalId: mapping.owner,
          key: storageKey,
          hash: null,
        }) as never,
      );
    },
    // Raw writer-role SQL for fixtures and assertions.
    writer: <A>(effect: Effect.Effect<A, unknown, SqlClient.SqlClient>) =>
      run(effect),
    randomUUID,
    // Deliberate startup ordering for tests: sign up the first admin before
    // public signup is reported as available.
    close: async () => {
      // fetch keep-alive sockets would otherwise hold the listeners open past
      // the end of the test file, so release them before awaiting close.
      api.server.closeAllConnections();
      await app.close();
      await api.close();
      await runtime.dispose();
      await db.close();
    },
  };
}
// The enrollment digests a browser would transmit: SHA-256 over the namespaced
// secret bytes, as unpadded canonical base64url. The secrets never leave here.
const NAMESPACES = {
  phrase: "semality/account-reset/v1:",
  code: "semality/password-code/v1:",
} as const;
export const enrollmentDigests = (
  phraseProof: Buffer,
  resetCode: Buffer,
): { phraseDigest: string; resetCodeDigest: string } => ({
  phraseDigest: sha(
    Buffer.concat([Buffer.from(NAMESPACES.phrase, "utf8"), phraseProof]),
  ),
  resetCodeDigest: sha(
    Buffer.concat([Buffer.from(NAMESPACES.code, "utf8"), resetCode]),
  ),
});
const sha = (bytes: Buffer) =>
  Buffer.from(createHash("sha256").update(bytes).digest()).toString(
    "base64url",
  );
export const randomKitSecrets = () => ({
  phraseProof: randomBytes(32),
  resetCode: randomBytes(32),
});
