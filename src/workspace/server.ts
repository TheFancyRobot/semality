import { readThreadReviews, readThreadForMessage, processThreadReview, threadReviewLoop } from "./thread-reviews.ts";
import { runMailboxSummary } from "./summaries.ts";
import { trainingCollector, trainingStatus, trainingConsent, messageReceipt, sendTrainingExample } from "./training.ts";
import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { readFile } from "node:fs/promises";
import {
  localhostHostValidation,
  localhostOriginValidation,
} from "@modelcontextprotocol/node";
import { Cause, Effect, Exit, Layer, ManagedRuntime } from "effect";
import { SqlClient } from "effect/sql";
import { Content, Services } from "../services.ts";
import {
  clearedSessionCookie,
  parseIdentityConfig,
  sessionCookie,
  validDashboardHost as managedHost,
  validDashboardOrigin as managedOrigin,
  type IdentityConfig,
} from "../identity/auth.ts";
import {
  RECOVERY_SCRIPT_SRC,
  serveReview,
  type SampleReview,
} from "../review-assets.ts";
import { liveReload } from "../live-reload.ts";
import { dashboardPage, dashboardUi, frontendScript, reviewUi } from "../frontend.ts";
import { failure, GatewayError } from "../errors.ts";
import { readBody } from "../http.ts";
import {
  MailSource, mailboxPreview,
  connectMailbox,
  convertToPrivateReview,
  disconnectMailbox,
  mailboxSyncJobs,
  syncMailbox,
  workspaceMailboxScope,
  updateMailboxScope,
} from "../mailbox-sync.ts";
import { type Provider } from "../providers/oauth.ts";
import * as store from "./store.ts";
import { changeApplication } from "./applications.ts";
import { attachWebOAuth } from "./managed.ts";
import { webClientAvailable } from "../providers/oauth.ts";
import { deliver, type DeliveryRequest } from "./webhooks.ts";

type Env = Content | SqlClient.SqlClient | MailSource;
export type Runner = <A, E>(
  effect: Effect.Effect<A, E, Env>,
  signal?: AbortSignal,
) => Promise<A>;
export function makeRunner(
  runtime: ManagedRuntime.ManagedRuntime<Env, unknown>,
  embedded = false,
): Runner {
  return async (effect, signal) => {
    const work = embedded
      ? Effect.gen(function* () {
          const db = yield* SqlClient.SqlClient;
          return yield* db.withTransaction(
            Effect.gen(function* () {
              yield* db.unsafe("SET LOCAL ROLE gateway_writer");
              return yield* effect;
            }),
          );
        })
      : effect;
    const result = await runtime.runPromiseExit(work, { signal });
    if (Exit.isSuccess(result)) return result.value;
    throw Cause.squash(result.cause);
  };
}
export function ownerConfig(env: NodeJS.ProcessEnv = process.env): store.Owner {
  const tenant = store.identifier(env.OWNER_TENANT_ID),
    token = env.OWNER_TOKEN ?? "",
    key = env.OAUTH_STORAGE_KEY ?? "";
  if (!/^[a-f0-9]{64}$/.test(token) || !/^[a-f0-9]{64}$/.test(key))
    throw failure(500, "invalid_owner_config");
  return { tenant, token, key: Buffer.from(key, "hex") };
}
export const validHost = localhostHostValidation(),
  validOrigin = localhostOriginValidation();
export const uiPages = new Set([
  "overview",
  "review",
  "integrations",
  "tasks",
  "webhooks",
  "account",
  "settings",
  "security",
  "sharing",
  "organizations",
  "administration",
  "inference",
  "inference-models",
]);
export const staticFiles = new Map([
  ["app.js", "text/javascript"],
  ["opaque-worker.js", "text/javascript"],
  ["account.js", "text/javascript"],
  ["dashboard.css", "text/css"],
]);
const reload = liveReload("/dashboard/", [dashboardUi, reviewUi]);
export function json(res: ServerResponse, status: number, data: unknown) {
  res
    .writeHead(status, { "content-type": "application/json; charset=utf-8" })
    .end(JSON.stringify(data));
}
export function fieldObject(value: unknown): store.Fields {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw failure(400, "invalid_request");
  return value as store.Fields;
}
export const classifyError = (err: unknown) =>
  err instanceof GatewayError
    ? err
    : err &&
        typeof err === "object" &&
        "_tag" in err &&
        err._tag === "MailboxError" &&
        "code" in err
      ? failure(502, String(err.code))
      : failure(500, "workspace_unavailable");
// The managed dashboard allows its pinned recovery import map.
export const dashboardCsp =
  "default-src 'none'; " +
  RECOVERY_SCRIPT_SRC +
  "; style-src 'self'; font-src 'self'; img-src 'self'; connect-src 'self'; frame-src 'self'; frame-ancestors 'none'; form-action 'none'; base-uri 'none'";
const legacyDashboardCsp = dashboardCsp.replace(RECOVERY_SCRIPT_SRC, "script-src 'self'");
export async function serveDashboard(
  path: string,
  res: ServerResponse,
  reloadEnabled: boolean,
  csp = dashboardCsp,
) {
  if (await reload.serve(path, res, reloadEnabled)) return true;
  const name = path.slice("/dashboard/".length),
    file = !name || uiPages.has(name) ? "index.html" : name;
  const mime = file === "index.html" ? "text/html" : staticFiles.get(file);
  if (!mime) return false;
  const tag = file === "index.html" && reloadEnabled ? await reload.scriptTag() : "";
  const url = new URL(file, dashboardUi);
  const bytes = file === "index.html"
    ? (await dashboardPage(await readFile(url, "utf8"))).replace("</head>", `${tag}\n  </head>`)
    : file === "account.js" ? await frontendScript("dashboard/account")
    : file === "opaque-worker.js" ? await frontendScript("dashboard/opaque-worker")
    : file === "app.js" ? await frontendScript("dashboard/app") : await readFile(url);
  res.setHeader("content-security-policy", file === "opaque-worker.js" ? "default-src 'none'; script-src 'self' 'wasm-unsafe-eval'" : csp);
  res
    .writeHead(200, { "content-type": mime + "; charset=utf-8" })
    .end(bytes);
  return true;
}
export function dashboardHeaders(res: ServerResponse) {
  res.setHeader("cache-control", "private, no-store");
  res.setHeader("x-content-type-options", "nosniff");
  res.setHeader("referrer-policy", "no-referrer");
}
// OAuth callbacks use their own browser binding. Top-level links and redirects
// may also open the public page shells before making same-origin API calls.
export function validDashboardGate(
  req: IncomingMessage,
  config: IdentityConfig,
  path = (req.url ?? "").split("?")[0] ?? "",
): boolean {
  if (!managedHost(req, config)) return false;
  if (/^\/api\/account\/oauth\/(?:gmail|hotmail)\/callback$/.test(path))
    return req.method === "GET";
  const publicDocument = path === "/" || path === "/dashboard" ||
    path === "/review/" || path === "/review/index.html" ||
    (path.startsWith("/dashboard/") &&
      (path === "/dashboard/" || path === "/dashboard/index.html" ||
        uiPages.has(path.slice("/dashboard/".length))));
  return managedOrigin(req, config, publicDocument);
}
export function requireWorkspaceWrite(req: {
  headers: IncomingMessage["headers"];
}) {
  const mediaType = req.headers["content-type"]
    ?.split(";", 1)[0]
    ?.trim()
    .toLowerCase();
  if (
    mediaType !== "application/json" ||
    req.headers["x-semality-workspace"] !== "1"
  )
    throw failure(403, "invalid_workspace_request");
}

export function createWorkspace(
  o: store.Owner,
  run: Runner,
  opts: {
    gatewayPort: number;
    secure?: boolean;
    sample?: {
      originals: SampleReview["originals"];
      asOf: string;
      send: (d: DeliveryRequest) => Promise<number>;
    };
  },
) {
  const reloadEnabled = process.env.DASHBOARD_LIVE_RELOAD === "1";
  if (
    !Number.isInteger(opts.gatewayPort) ||
    opts.gatewayPort < 1 ||
    opts.gatewayPort > 65535
  )
    throw Error("Invalid local gateway port");
  const sessions = new Map<string, number>(),
    stop = new AbortController();
  const syncJobs = mailboxSyncJobs();
  const connects = new Map<
    Provider,
    { url?: string; error?: string; active: boolean }
  >();
  const sample = opts.sample;
  const collector = sample ? null : trainingCollector(process.env);
  let ticking: Promise<void> | undefined;
  const tick = () => {
    if (!ticking)
      ticking = (async () => {
        for (let n = 0; n < 10 && !stop.signal.aborted; n++)
          if (!(await run(store.runTask(o)))) break;
        for (let n = 0; n < 10 && !stop.signal.aborted; n++) {
          const row = await run(store.claimDelivery(o));
          if (!row) break;
          let status: number | null = null;
          try {
            status = sample
              ? await sample.send(row.request)
              : await deliver(row.request);
          } catch {
            /* Retry without retaining endpoint or response content. */
          }
          await run(
            store.finishDelivery(o, row.id, row.lease, row.attempt, status),
          );
        }
      })().finally(() => {
        ticking = undefined;
      });
    return ticking;
  };
  let timer: NodeJS.Timeout | undefined;
  const threadJobs = threadReviewLoop(() => run(processThreadReview(o.tenant),stop.signal));
  const startJobs = () => {
    if (!sample) threadJobs.start();
    timer ??= setInterval(() => {
      void tick().catch(() =>
        console.error("Workspace scheduler could not complete a pass."),
      );
    }, 2000);
  };
  async function connect(provider: Provider) {
    const existing = connects.get(provider);
    if (existing?.active && existing.url) return { url: existing.url };
    if ([...connects.values()].some((c) => c.active))
      throw failure(409, "connection_in_progress");
    const first = Promise.withResolvers<void>(),
      attempt: { url?: string; error?: string; active: boolean } = {
        active: true,
      };
    connects.set(provider, attempt);
    void run(
      connectMailbox(
        provider,
        (folders) => {
          const inbox = folders.find(
            (f) => f.id === "INBOX" || f.name.toLowerCase() === "inbox",
          );
          return inbox
            ? Effect.succeed([inbox.id])
            : failure(400, "inbox_unavailable");
        },
        undefined,
        undefined,
        "private",
        (url) => {
          attempt.url = url;
          first.resolve();
        },
      ),
      stop.signal,
    )
      .then(
        () => {
          connects.delete(provider);
        },
        (err) => {
          attempt.error = classifyError(err).code;
        },
      )
      .finally(() => {
        attempt.active = false;
        delete attempt.url;
        first.resolve();
      });
    await first.promise;
    if (attempt.error) throw failure(400, attempt.error);
    return attempt.url ? { url: attempt.url } : {};
  }
  async function action(f: store.Fields, signal: AbortSignal) {
    const provider = () =>
      store.choice(f.provider, ["gmail", "hotmail"] as const);
    const id = () => store.identifier(f.id);
    switch (f.action) {
      case "account.save":
        return run(store.saveSettings(o, "account", f));
      case "workspace.save":
        return run(store.saveSettings(o, "workspace", f));
      case "training.consent":
        return run(trainingConsent(o, collector, f));
      case "thread.reviews":
        return run(readThreadReviews(o.tenant,store.identifier(f.accountId),f.threadIds),signal);
      case "thread.assess":
        return run(readThreadForMessage(o.tenant,store.identifier(f.accountId),store.identifier(f.messageId)),signal);
      case "message.summarize":
      case "thread.summarize":
        return run(runMailboxSummary(o.tenant, store.identifier(f.accountId), store.identifier(f.messageId),
          f.action === "thread.summarize" ? "thread" : "message"), signal);
      case "message.preview":
        return run(mailboxPreview(o.tenant, store.identifier(f.accountId), store.identifier(f.messageId)).pipe(
          Effect.map(({participantNames: _names, ...preview}) => preview)));
      case "training.receipt":
        return run(messageReceipt(o,collector,f));
      case "training.send":
        return run(sendTrainingExample(o, collector, f));
      case "review.grant":
        return run(store.grantReview(o, f.providers));
      case "application.save":
      case "application.revoke":
        return run(changeApplication(o, f, Effect.void), signal);
      case "mailbox.connect":
        return connect(provider());
      case "mailbox.sync.start":
        return syncJobs.start(provider(), effect => run(effect, stop.signal));
      case "mailbox.sync":
        return run(syncMailbox(provider()));
      case "mailbox.disconnect":
        return run(disconnectMailbox(provider()));
      case "mailbox.private":
        return run(convertToPrivateReview(provider()));
      case "mailbox.scope":
        return run(workspaceMailboxScope(provider()));
      case "mailbox.scope.save": {
        if (
          (f.selection !== null &&
            (!Array.isArray(f.selection) ||
              f.selection.some((x) => typeof x !== "string"))) ||
          (f.since !== null && typeof f.since !== "string") ||
          typeof f.version !== "string"
        )
          throw failure(400, "invalid_mailbox_scope");
        return run(
          updateMailboxScope(
            provider(),
            f.selection as string[] | null,
            f.since,
            f.version,
            f.retentionDays,
          ),
        );
      }
      case "task.save":
        return run(store.saveTask(o, f));
      case "task.run":
        return run(store.runTask(o, id()));
      case "task.delete":
        return run(store.removeTask(o, id()));
      case "webhook.save":
        return run(store.saveHook(o, f));
      case "webhook.test":
        return run(store.hookAction(o, id(), "test"));
      case "webhook.rotate":
        return run(store.hookAction(o, id(), "rotate"));
      case "webhook.delete":
        return run(store.hookAction(o, id(), "delete"));
      case "delivery.retry":
        return run(store.retryDelivery(o, id()));
      default:
        throw failure(400, "unknown_action");
    }
  }
  async function reviewProxy(
    req: IncomingMessage,
    res: ServerResponse,
    path: string,
  ) {
    if (!/^Bearer review_[\da-f]{64}$/.test(req.headers.authorization ?? ""))
      throw failure(401, "invalid_review_credential");
    const body =
      req.method === "POST" ? JSON.stringify(await readBody(req)) : undefined;
    const upstream = await fetch(
      "http://127.0.0.1:" + opts.gatewayPort + path,
      {
        method: req.method,
        body,
        headers: {
          authorization: req.headers.authorization!,
          ...(req.headers["x-semality-queue-cache"] === "1" && {"x-semality-queue-cache":"1"}),
          "content-type": "application/json",
        },
        redirect: "error",
        signal: AbortSignal.timeout(path.endsWith("?projection=redacted") ? 120000 : 20000),
      },
    );
    res
      .writeHead(upstream.status, { "content-type": "application/json" })
      .end(Buffer.from(await upstream.arrayBuffer()));
  }
  const server = createServer(
    { requestTimeout: 15000, headersTimeout: 10000 },
    async (req, res) => {
      res.setHeader("cache-control", "private, no-store");
      res.setHeader("x-content-type-options", "nosniff");
      res.setHeader("referrer-policy", "no-referrer");
      try {
        if (!validHost(req, res) || !validOrigin(req, res)) return;
        const path = req.url ?? "",
          assetPath = path.split("?", 1)[0]!,
          ownerCookie = { cookie: "semality_owner_" + req.socket.localPort, secure: opts.secure ?? false };
        const cookie =
          req.headers.cookie
            ?.split(/;\s*/)
            .find((s) => s.startsWith(ownerCookie.cookie + "="))
            ?.slice(ownerCookie.cookie.length + 1) ?? "";
        const authenticated = (sessions.get(cookie) ?? 0) > Date.now();
        if (
          req.headers.origin !== undefined &&
          req.headers.origin !== "http://" + req.headers.host
        )
          throw failure(403, "different_origin");
        if (req.method === "GET" && (path === "/" || path === "/dashboard")) {
          res.writeHead(302, { location: "/dashboard/" }).end();
          return;
        }
        if (req.method === "GET" && path.startsWith("/dashboard/")) {
          if (await serveDashboard(assetPath, res, reloadEnabled, legacyDashboardCsp)) return;
          throw failure(404, "not_found");
        }
        if (req.method === "GET" && assetPath === "/review/session") {
          const access = authenticated
            ? await run(store.reviewAccess(o))
            : null;
          return json(res, 200, {
            workspace: authenticated,
            training: authenticated && access?.credential ? await run(trainingStatus(o, collector)) : null,
            sample: !!sample,
            asOf: sample?.asOf,
            credential: access?.credential ?? null,
          });
        }
        if (
          req.method === "GET" &&
          path.startsWith("/review/") &&
          (await serveReview(
            assetPath,
            res,
            sample && authenticated
              ? {
                  originals: sample.originals,
                  asOf: sample.asOf,
                  credential: "",
                }
              : undefined,
            reloadEnabled,
          ))
        )
          return;
        if (
          (path === "/v1/review/key" &&
            ["POST", "GET"].includes(req.method ?? "")) ||
          (["/v1/messages/list", "/v1/review/cards"].includes(path) && req.method === "POST") ||
          (req.method === "GET" &&
            (/^\/v1\/review\/items\/[\da-f-]{36}\/[\da-f-]{36}$/.test(path) ||
              /^\/v1\/accounts\/[\da-f-]{36}\/messages\/[\da-f-]{36}\?projection=redacted$/.test(
                path,
              )))
        )
          return await reviewProxy(req, res, path);
        if (path === "/api/workspace/session" && req.method === "GET")
          return json(res, 200, { authenticated, sample: !!sample });
        if (req.method === "POST") {
          if (
            !req.headers["content-type"]?.startsWith("application/json") ||
            req.headers["x-semality-workspace"] !== "1"
          )
            throw failure(403, "invalid_workspace_request");
          if (path === "/api/workspace/session") {
            const f = fieldObject(await readBody(req)),
              token = f.token;
            if (
              !sample &&
              (typeof token !== "string" ||
                !/^[a-f0-9]{64}$/.test(token) ||
                !/^[a-f0-9]{64}$/.test(o.token) ||
                !timingSafeEqual(Buffer.from(o.token), Buffer.from(token)))
            )
              throw failure(401, "owner_credential_required");
            for (const [key, expiry] of sessions)
              if (expiry <= Date.now()) sessions.delete(key);
            const next = randomBytes(32).toString("hex");
            sessions.delete(cookie);
            sessions.set(next, Date.now() + 8 * 3600_000);
            res.setHeader(
              "set-cookie",
              sessionCookie(ownerCookie, next),
            );
            return json(res, 200, { authenticated: true });
          }
        }
        if (!authenticated) throw failure(401, "owner_session_required");
        if (req.method === "POST" && path === "/api/workspace/logout") {
          sessions.delete(cookie);
          res.setHeader(
            "set-cookie",
            clearedSessionCookie(ownerCookie),
          );
          return json(res, 200, { authenticated: false });
        }
        if (req.method === "GET" && path === "/api/workspace/state")
          return json(res, 200, {
            ...(await run(store.workspaceState(o))),
            training: await run(trainingStatus(o, collector)),
            sample: !!sample,
            connections: Object.fromEntries(
              [...connects].map(([p, c]) => [
                p,
                { active: c.active, error: c.error },
              ]),
            ),
          });
        if (req.method === "POST" && path === "/api/workspace/actions") {
          const disconnected = new AbortController();
          const cancel = () => disconnected.abort();
          res.once("close", cancel);
          try {
            const data = await action(fieldObject(await readBody(req)), AbortSignal.any([disconnected.signal, stop.signal]));
            if ((sessions.get(cookie) ?? 0) <= Date.now()) throw failure(401, "owner_session_required");
            return json(res, 200, data ?? {});
          } finally { res.off("close", cancel); }
        }
        throw failure(404, "not_found");
      } catch (err) {
        const problem = classifyError(err);
        if (!res.headersSent) json(res, problem.status, { code: problem.code });
        else res.end();
      }
    },
  );
  return {
    server,
    startJobs,
    tick,
    close: async () => {
      clearInterval(timer);
      stop.abort();
      if (server.listening)
        await new Promise<void>((resolve) => server.close(() => resolve()));
      await syncJobs.drain();
      await threadJobs.close();
      await ticking?.catch(() => {});
    },
  };
}
export async function startPersonalDashboard() {
  const config = parseIdentityConfig();
  // The default dashboard startup is accounts; legacy-local remains explicit.
  if (config.mode === "accounts") {
    const { openDashboardRuntime, createManagedDashboard } = await import(
      "./managed.ts"
    );
    const { runtime, run } = await openDashboardRuntime();
    const { identityReadyCheck } = await import("../identity/store.ts");
    await run(identityReadyCheck(config.superadminIds));
    const storage = process.env.OAUTH_STORAGE_KEY ?? "";
    if (!/^[a-f0-9]{64}$/.test(storage)) {
      await runtime.dispose();
      throw Error("OAUTH_STORAGE_KEY is required in accounts mode");
    }
    const app = createManagedDashboard({
      config,
      gatewayPort: Number(process.env.PORT ?? 3472),
      run: run as never,
      storageKey: Buffer.from(storage, "hex"),
    });
    // Account-mode mailbox sign-in needs operator-registered web clients; when a
    // pair is absent that connector stays unavailable instead of falling back.
    const webReady = (
      await Promise.all(
        ["gmail", "hotmail"].map((provider) =>
          run(webClientAvailable(provider as never) as never),
        ),
      )
    ).some(Boolean);
    if (webReady)
      attachWebOAuth(app, {
        config,
        run: run as never,
        gatewayPort: Number(process.env.PORT ?? 3472),
        storageKey: Buffer.from(storage, "hex"),
      });
    try {
      await listen(app.server, config.port);
      app.startJobs();
    } catch (err) {
      await app.close();
      await runtime.dispose();
      throw err;
    }
    const stopAccounts = () => {
      void app.close().then(() => runtime.dispose());
    };
    process.once("SIGINT", stopAccounts);
    process.once("SIGTERM", stopAccounts);
    console.log(
      "Semality accounts dashboard at " +
        config.origin.origin +
        "/dashboard/",
    );
    return;
  }
  // Legacy local mode serves only an unclaimed installation and never handles
  // authenticated accounts.
  const o = ownerConfig(),
    runtime = ManagedRuntime.make(Layer.merge(Services, MailSource.live)),
    run = makeRunner(runtime);
  const app = createWorkspace(o, run, {
    gatewayPort: Number(process.env.PORT ?? 3472),
    secure: config.secure,
  });
  try {
    await run(store.initialize(o));
    await listen(app.server, Number(process.env.DASHBOARD_PORT ?? 3473));
    app.startJobs();
  } catch (err) {
    await runtime.dispose();
    throw err;
  }
  const shutdown = () => {
    void app.close().then(() => runtime.dispose());
  };
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
  console.log(
    "Semality workspace at http://127.0.0.1:" +
      portOf(app.server) +
      "/dashboard/",
  );
}
export async function listen(
  server: ReturnType<typeof createServer>,
  port: number,
) {
  await new Promise<void>((resolve, reject) => {
    const error = (err: Error) => reject(err);
    server.once("error", error).listen(port, "127.0.0.1", () => {
      server.off("error", error);
      resolve();
    });
  });
}
export function portOf(server: ReturnType<typeof createServer>) {
  const addr = server.address();
  if (!addr || typeof addr === "string")
    throw Error("Workspace is not listening");
  return addr.port;
}
