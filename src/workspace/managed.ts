import { createHmac, timingSafeEqual } from "node:crypto";
import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import { Cause, Effect, Exit, Layer, ManagedRuntime, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { failure, GatewayError } from "../errors.ts";
import { readBody } from "../http.ts";
import { Content, Services } from "../services.ts";
import { MailSource, mailboxSyncJobs } from "../mailbox-sync.ts";
import { serveReview } from "../review-assets.ts";
import { passkeyRoutes } from "../identity/passkeys.ts";
import { createRecoveryRoutes } from "../identity/recovery-routes.ts";
import {
  ReviewKeyRegistration,
  verifiedKeyId,
  verifiedRecoveryWrap,
} from "../review-keys.ts";
import {
  identityReady,
  parseSessionCookie as sessionDigest,
  SEARCH_SESSION_SCHEME,
  sessionCookieToken,
  type IdentityConfig,
} from "../identity/auth.ts";
import {
  createIdentityRoutes,
  type IdentityDeps,
  type RouteMap,
} from "../identity/routes.ts";
import * as identity from "../identity/store.ts";
import { createOrganizationRoutes } from "../identity/organization-routes.ts";
import { systemSettings } from "../identity/system-settings.ts";
import {
  organizationScope,
  organizationScopes,
  sourceStillCurrent,
} from "../identity/organizations.ts";
import { createWebOAuth, oauthRoutes, type WebOAuth } from "../identity/web-oauth.ts";
import { reviewPrincipal } from "../review-grant.ts";
import * as store from "./store.ts";
import { changeApplication } from "./applications.ts";
import {
  previewReportTask,
  queueReportRun,
  removeReportTask,
  reportPilotEnabled,
  reportTasksState,
  revokeReportTask,
  saveReportTask,
} from "../tasks/report-store.ts";
import { protectReviewHistory } from "./review-history.ts";
import { openReportCitation, openReportRun } from "../tasks/report-runner.ts";
import { MailboxOwner, type OwnerScope } from "./owner.ts";
import { processThreadReview, threadReviewLoop } from "./thread-reviews.ts";
import { personalActions, personalTick, scoped, scopeTick } from "./actions.ts";
import { trainingCollector, trainingStatus } from "./training.ts";
import { deliver, type DeliveryRequest } from "./webhooks.ts";
import {
  dashboardHeaders,
  fieldObject,
  json,
  requireWorkspaceWrite,
  serveDashboard,
  validDashboardGate,
} from "./server.ts";

export type Runner = <A, E>(
  effect: Effect.Effect<A, E, SqlClient.SqlClient>,
  signal?: AbortSignal,
) => Promise<A>;
export type DashboardRuntime = {
  runtime: ManagedRuntime.ManagedRuntime<
    Content | MailSource | SqlClient.SqlClient,
    unknown
  >;
  run: <A, E>(
    effect: Effect.Effect<A, E, Content | MailSource | SqlClient.SqlClient>,
    signal?: AbortSignal,
  ) => Promise<A>;
};
// The identity schema is a startup requirement: a deployment that cannot load
// it fails instead of downgrading to an unauthenticated dashboard.
export async function openDashboardRuntime(embedded = false) {
  const runtime = ManagedRuntime.make(
    Layer.mergeAll(Services, MailSource.live),
  );
  const run = <A, E>(
    effect: Effect.Effect<A, E, Content | MailSource | SqlClient.SqlClient>,
    signal?: AbortSignal,
  ) => runDashboard(runtime, embedded, effect, signal);
  await runtime.runPromise(identityReady());
  return { runtime, run };
}
async function runDashboard<A, E>(
  runtime: ManagedRuntime.ManagedRuntime<
    Content | MailSource | SqlClient.SqlClient,
    unknown
  >,
  embedded: boolean,
  effect: Effect.Effect<A, E, Content | MailSource | SqlClient.SqlClient>,
  signal?: AbortSignal,
) {
  const work = embedded
    ? Effect.gen(function* () {
        const db = yield* SqlClient.SqlClient;
        return yield* db.withTransaction(
          Effect.gen(function* () {
            yield* db.unsafe("SET LOCAL ROLE gateway_dashboard");
            return yield* effect;
          }),
        );
      })
    : effect;
  const result = await runtime.runPromiseExit(work, { signal });
  if (Exit.isSuccess(result)) return result.value;
  throw Cause.squash(result.cause);
}
export type ManagedOptions = {
  config: IdentityConfig;
  gatewayPort: number;
  run: <A, E>(
    effect: Effect.Effect<A, E, Content | MailSource | SqlClient.SqlClient>,
    signal?: AbortSignal,
  ) => Promise<A>;
  // The shared storage key encrypts workspace boxes; no account password or
  // recovery secret is ever used for it.
  storageKey: Buffer;
  sampleSend?: (request: DeliveryRequest) => Promise<number>;
  extraRoutes?: RouteMap;
  extraActions?: (
    f: store.Fields,
    signal: AbortSignal,
  ) => Promise<unknown> | undefined;
  identityDeps?: IdentityDeps;
  // Account-mode provider sign-in through operator-registered web clients.
  oauth?: { start: WebOAuth["start"] };
};
const decimal = (value: unknown) => {
  if (typeof value !== "string" || !/^\d{1,19}$/.test(value))
    throw failure(400, "invalid_version");
  return value;
};
// A first registration needs a private account with an active read grant for the
// stable review recipient, checked through the writer role.
const privateGrant = (tenant: string, recipient: string) =>
  Effect.gen(function* () {
    const db = yield* SqlClient.SqlClient;
    return yield* db`SELECT 1 FROM accounts a
    JOIN access_grants g ON (g.tenant_id,g.account_id)=(a.tenant_id,a.id)
    WHERE a.tenant_id=${tenant} AND a.review_principal=${recipient}
    AND g.principal_id=${recipient} AND g.read_messages LIMIT 1`;
  });
const ownerScope = (
  mapping: { tenant: string; owner: string },
  key: Buffer,
): OwnerScope => ({
  tenant: mapping.tenant,
  principalId: mapping.owner,
  key,
  hash: null,
});
export function createManagedDashboard(opts: ManagedOptions) {
  if (
    !Number.isInteger(opts.gatewayPort) ||
    opts.gatewayPort < 1 ||
    opts.gatewayPort > 65535
  )
    throw Error("Invalid local gateway port");
  const { config, run } = opts;
  const reloadEnabled = !config.secure && process.env.DASHBOARD_LIVE_RELOAD === "1";
  const collector = trainingCollector(process.env);
  // Legacy indexed follow-up identity, derived server-side from the stored
  // bearer so the bearer itself never reaches the browser.
  const followUpSeed = (bearer: string) =>
    Buffer.from(
      createHmac("sha256", bearer)
        .update("semality/indexed-follow-ups/v1")
        .digest(),
    ).toString("base64url");
  // Attaching the web connector happens after construction, so the request path
  // reads the live binding rather than the construction options.
  // Attaching happens after construction, so the request path reads the live
  // binding rather than the construction-time options.
  let webOAuth: { start: WebOAuth["start"] } | undefined = opts.oauth;
  // Per workspace and provider, so one shared dashboard serves every account.
  const connects = new Map<string, { url?: string; error?: string; active: boolean }>();
  const stop = new AbortController();
  const syncJobs = mailboxSyncJobs();
  const routes = createIdentityRoutes(run, config, {
    storageKey: opts.storageKey,
    ...opts.identityDeps,
  });
  // Organization endpoints and jobs exist only while multi-tenant mode is on;
  // disabling them stops deliveries but preserves organization rows.
  const organizations = createOrganizationRoutes({
        config,
        run: run as never,
        storageKey: opts.storageKey,
        authenticate: (req, touch) => routes.authenticate(req, touch),
        stepUp: routes.stepUp,
      });
  const mounted: RouteMap = {
    GET: { ...routes.routes.GET },
    POST: { ...routes.routes.POST },
  };
  // Organization endpoints mount in both modes so a disabled deployment answers
  // organization_unavailable rather than not_found.
  mounted.GET["/api/organizations"] =
    organizations.routes.GET["/api/organizations"];
  mounted.GET["/api/account/sharing"] =
    organizations.routes.GET["/api/account/sharing"];
  mounted.POST["/api/organizations/invitations/accept"] =
    organizations.routes.POST["/api/organizations/invitations/accept"];
  mounted.POST["/api/account/sharing/revoke"] =
    organizations.routes.POST["/api/account/sharing/revoke"];
  Object.assign(mounted.POST, passkeyRoutes(run, config, routes).POST);
  // Recovery endpoints ride the same session and step-up guards as the rest of
  // the account surface.
  for (const method of ["GET", "POST"] as const)
    for (const [path, handler] of Object.entries(
      createRecoveryRoutes({
        exchange: routes.exchange,
        run: run as never,
        config,
        authenticate: (req, touch) => routes.authenticate(req, touch),
        stepUp: routes.stepUp,
        meter: routes.meter,
        sessionDigest: (req) => sessionDigest(req, config),
      })[method] ?? {},
    ))
      mounted[method][path] = handler;
  for (const method of ["GET", "POST"] as const)
    for (const [path, handler] of Object.entries(
      opts.extraRoutes?.[method] ?? {},
    ))
      mounted[method][path] = handler;
  // A missing or mismatched mapping is a workspace error; the dashboard never
  // chooses a default owner from environment or request input.
  const personal = async (userId: string) => {
    const mapping = await run(identity.workspaceMapping(userId));
    if (!mapping) throw failure(404, "workspace_unavailable");
    return {
      mapping,
      o: { tenant: mapping.tenant, key: opts.storageKey, token: "" },
      scope: ownerScope(mapping, opts.storageKey),
    };
  };
  async function workspaceState(req: IncomingMessage, res: ServerResponse) {
    const principal = await routes.authenticate(req, false);
    if (!principal) throw failure(401, "account_session_required");
    const { mapping, o, scope } = await personal(principal.id);
    const state = await run(scoped(store.workspaceState(o), scope));
    return json(res, 200, {
      ...state,
      ...(reportPilotEnabled() && { reports: await run(reportTasksState(o)) }),
      training: await run(scoped(trainingStatus(o, collector), scope)),
      sample: false,
      account: { username: principal.username, role: principal.role },
      workspace: mapping.tenant,
      connections: Object.fromEntries(
        [...connects]
          .filter(([key]) => key.startsWith(mapping.tenant + "/"))
          .map(([key, c]) => [
            key.slice(mapping.tenant.length + 1),
            { active: c.active, error: c.error },
          ]),
      ),
    });
  }
  async function workspaceActions(req: IncomingMessage, res: ServerResponse) {
    const principal = await routes.authenticate(req, true);
    if (!principal) throw failure(401, "account_session_required");
    const body = fieldObject(await readBody(req));
    const { o, scope, mapping } = await personal(principal.id);
    const disconnected = new AbortController();
    const cancel = () => disconnected.abort();
    res.once("close", cancel);
    try {
      // Account-mode provider sign-in redirects the user's own browser through
      // the operator-registered web client, so it is handled here rather than by
      // the native loopback listener.
      if (body.action === "mailbox.connect" && webOAuth) {
        const data = await webOAuth.start(req, res, principal);
        const digest = sessionDigest(req, config);
        if (!digest || !(await run(identity.sessionAlive(digest))))
          throw failure(401, "account_session_required");
        return data;
      }
      const dispatch = personalActions({
        o,
        run,
        owner: scope,
        collector,
        connects,
        syncJobs,
        signal: stop.signal,
        extra: opts.extraActions,
      });
      const signal = AbortSignal.any([disconnected.signal, stop.signal]);
      const handleApplication = async () => {
        const { currentPassword, ...input } = body;
        const stepped = await routes.stepUp(req, res, currentPassword);
        if (!stepped) return;
        const digest = sessionDigest(req, config);
        if (!digest || stepped.principal.id !== principal.id) throw failure(401, "account_session_required");
        const authorize = Effect.gen(function* () {
          const db = yield* SqlClient.SqlClient;
          yield* db`SELECT id FROM user_accounts WHERE id=${principal.id} FOR SHARE`;
          if (!(yield* identity.verifiedSessionRole(digest, principal.id, stepped.stored)))
            return yield* failure(401, "invalid_credentials");
        });
        return run(scoped(changeApplication(o, input, authorize), scope), signal);
      };
      const handleReport = () => {
        if (!reportPilotEnabled()) throw failure(404, "report_tasks_unavailable");
        const id = () => store.identifier(body.id);
        switch (body.action) {
          case "report.preview":
            return run(previewReportTask(o, body.definition), signal);
          case "report.save":
            return run(saveReportTask(o, body.id ? id() : null, body.definition, body.authorized === true), signal);
          case "report.run":
            return run(queueReportRun(o, id()), signal);
          case "report.delete":
            return run(removeReportTask(o, id()), signal);
          case "report.revoke":
            return run(revokeReportTask(o, id()), signal);
          case "report.open":
            return run(openReportRun(o, id(), store.identifier(body.taskId)), signal);
          case "report.citation":
            return run(scoped(openReportCitation(o, id(), store.identifier(body.taskId),
              store.identifier(body.messageId)), scope), signal);
          default:
            throw failure(400, "unknown_action");
        }
      };
      const data = await (body.action === "application.save" || body.action === "application.revoke"
        ? handleApplication()
        : typeof body.action === "string" && body.action.startsWith("report.")
        ? handleReport()
        : body.action === "review.protect-history"
          ? run(protectReviewHistory(o,mapping.review_principal,sessionDigest(req,config)!,body.cursor,body.confirmations),signal)
          : dispatch(body, signal));
      if (res.writableEnded) return;
      // Role loss or revocation during slow work releases nothing.
      const digest = sessionDigest(req, config);
      if (!digest || !(await run(identity.sessionAlive(digest))))
        throw failure(401, "account_session_required");
      return json(res, 200, data ?? {});
    } finally {
      res.off("close", cancel);
    }
  }
  // Account mode hands the browser no bearer at all: the stored credential is
  // injected server-side into the loopback gateway call.
  async function reviewSession(req: IncomingMessage, res: ServerResponse) {
    const principal = await routes.authenticate(req, false);
    if (!principal)
      throw failure(401, "account_session_required");
    const { mapping, o, scope } = await personal(principal.id);
    const access = await run(scoped(store.reviewAccess(o), scope));
    const hasPrivateAccess = !!access.credential &&
      (await run(privateGrant(mapping.tenant, mapping.review_principal))).length > 0;
    return json(res, 200, {
      managed: true,
      account: { id: principal.id, username: principal.username },
      workspace: true,
      training: access.credential
        ? await run(scoped(trainingStatus(o, collector), scope))
        : null,
      sample: false,
      hasReviewAccess: !!access.credential,
      hasPrivateAccess,
      indexedFollowUpSeed: access.credential ? followUpSeed(access.credential) : null,
    });
  }
  // Server-side allowlist for the injected loopback call. The key route is
  // handled as a dashboard path; nothing here accepts a browser bearer.
  const reviewPosts = new Set([
    "/v1/messages/list",
    "/v1/review/cards",
  ]);
  // Managed key registration and reads are dashboard-session paths on the
  // authenticated personal scope, never the bearer proxy. The recipient is the
  // workspace's stable review principal. Enrollment with the account recovery
  // kit can provision the key before a mailbox is connected.
  async function managedKey(req: IncomingMessage, res: ServerResponse) {
    const principal = await routes.authenticate(req, true);
    if (!principal) throw failure(401, "account_session_required");
    const digest = sessionDigest(req, config);
    if (!digest) throw failure(401, "invalid_session");
    if (req.method === "GET") {
      const profile = await run(identity.managedKey(digest));
      return json(res, 200, {
        required: true,
        tenant: profile.tenant,
        recipient: profile.recipient,
        key: profile.key,
        kitVersion: profile.kitVersion,
        hasRecoveryWrap: profile.recoverable,
      });
    }
    const body = fieldObject(await readBody(req));
    const registration = {
      publicKey: body.publicKey,
      wrappedPrivateKey: body.wrappedPrivateKey,
    };
    const keyId = await run(
      Schema.decodeUnknownEffect(ReviewKeyRegistration)(registration, {
        onExcessProperty: "error",
      }).pipe(
        Effect.mapError(() => failure(400, "invalid_review_key")),
        Effect.flatMap((valid) => verifiedKeyId(valid)),
      ),
    );
    const recoveryWrap =
      body.recoveryWrap === undefined ? null : String(body.recoveryWrap);
    const written = await run(
      Effect.gen(function* () {
        const db = yield* SqlClient.SqlClient;
        return yield* db.withTransaction(Effect.gen(function* () {
          yield* db`SELECT id FROM user_accounts WHERE id=${principal.id} FOR UPDATE`;
          const profile = yield* identity.managedKey(digest);
          if (profile.key) return yield* failure(409, "review_key_already_exists");
          const kit = yield* identity.recoveryRow(principal.id);
          if (!kit) return yield* failure(409, "recovery_required");
          const [vault] = yield* db<{vault_id:string}>`SELECT vault_id FROM account_vaults WHERE user_id=${principal.id} FOR UPDATE`;
          let phraseDigest;
          if (recoveryWrap === null && !vault) {
            const [granted] = yield* privateGrant(profile.tenant, profile.recipient);
            if (!granted) return yield* failure(403, "private_mailbox_required");
          } else if (recoveryWrap !== null) {
            if (body.kitVersion !== kit.version)
              return yield* failure(409, "recovery_changed");
            const proof = identity.digestBytes(body.phraseDigest);
            if (!kit.phrase_digest || !timingSafeEqual(kit.phrase_digest, proof))
              return yield* failure(400, "invalid_recovery");
            phraseDigest = proof.toString("base64url");
            yield* verifiedRecoveryWrap(recoveryWrap, { ...profile, keyId });
          }
          if (vault || recoveryWrap !== null) {
            // The recipient can exist before grants. Its undisclosed token is
            // replaced by the normal review credential when access is granted.
            yield* db`INSERT INTO principals (tenant_id,id,token_hash)
              VALUES (${profile.tenant},${profile.recipient},${identity.tokenHex(identity.newToken())})
              ON CONFLICT (tenant_id,id) DO NOTHING`;
          }
          if (vault) {
            if (typeof body.vaultRecipientWrap !== "string" || !/^[A-Za-z0-9_-]{500,16000}$/.test(body.vaultRecipientWrap)
                || body.vaultId !== vault.vault_id) return yield* failure(409,"vault_unlock_required");
            const saved = yield* db`UPDATE account_vaults SET recipient_id=${keyId}, recipient_wrap=${body.vaultRecipientWrap},revision=revision+1
              WHERE user_id=${principal.id} AND recipient_id IS NULL AND revision::text=${String(body.vaultRevision)} RETURNING user_id`;
            if (!saved.length) return yield* failure(409,"recovery_changed");
          }
          return yield* identity.writeManagedKey(digest, {
            op: "register",
            keyId,
            publicKey: JSON.stringify(body.publicKey),
            wrappedPrivateKey: registration.wrappedPrivateKey,
            ...(phraseDigest ? { recoveryWrap, kitVersion: kit.version, phraseDigest } : {}),
          });
        }));
      }),
    );
    return json(res, 201, written);
  }
  async function gatewayProxy(req: IncomingMessage, res: ServerResponse) {
    const principal = await routes.authenticate(req, true);
    if (!principal) throw failure(401, "account_session_required");
    if (req.headers.authorization)
      throw failure(400, "invalid_review_credential");
    const url = req.url ?? "";
    const post = req.method === "POST";
    const accountSearch = post && url === "/v1/search";
    const item = /^\/v1\/review\/items\/[\da-f-]{36}\/[\da-f-]{36}$/.test(url);
    const redacted =
      /^\/v1\/accounts\/[\da-f-]{36}\/messages\/[\da-f-]{36}\?projection=redacted$/.test(url);
    if (
      !accountSearch && !(post && reviewPosts.has(url)) &&
      !(req.method === "GET" && (item || redacted))
    )
      throw failure(404, "not_found");
    let authorization;
    if (accountSearch) {
      const token = sessionCookieToken(req, config);
      if (!token) throw failure(401, "account_session_required");
      authorization = SEARCH_SESSION_SCHEME + token;
    } else {
      const { o, scope } = await personal(principal.id);
      const access = await run(scoped(store.reviewAccess(o), scope));
      if (!access.credential) throw failure(403, "private_mailbox_required");
      authorization = "Bearer " + access.credential;
    }
    const body = post ? JSON.stringify(await readBody(req)) : undefined;
    const upstream = await fetch("http://127.0.0.1:" + opts.gatewayPort + url, {
      method: req.method,
      body,
      headers: {
        authorization,
        ...(req.headers["x-semality-queue-cache"] === "1" && {"x-semality-queue-cache":"1"}),
        "content-type": "application/json",
      },
      redirect: "error",
      signal: AbortSignal.timeout(redacted ? 120000 : 20000),
    });
    const payload = Buffer.from(await upstream.arrayBuffer());
    // Recheck the session after a long response before releasing content.
    const digest = sessionDigest(req, config);
    if (!digest || !(await run(identity.sessionAlive(digest))))
      throw failure(401, "account_session_required");
    if (!accountSearch && upstream.status === 401) throw failure(502, "review_gateway_unavailable");
    res
      .writeHead(upstream.status, { "content-type": "application/json" })
      .end(payload);
  }
  const server = createServer(
    { requestTimeout: 15000, headersTimeout: 10000 },
    async (req, res) => {
      dashboardHeaders(res);
      try {
        const path = (req.url ?? "").split("?")[0] ?? "";
        // A rejected Host/Origin still gets an answer; leaving the response open
        // would hang well-behaved clients waiting on a foreign origin.
        if (!validDashboardGate(req, config, path))
          return json(res, 400, { code: "different_origin" });
        if (req.method === "GET" && (path === "/" || path === "/dashboard")) {
          res.writeHead(302, { location: "/dashboard/" }).end();
          return;
        }
        if (req.method === "GET" && path.startsWith("/dashboard/")) {
          if (await serveDashboard(path, res, reloadEnabled)) return;
          throw failure(404, "not_found");
        }
        if (req.method === "GET" && path.startsWith("/review/")) {
          if (path === "/review/session") return await reviewSession(req, res);
          if (await serveReview(path, res, undefined, reloadEnabled)) return;
          throw failure(404, "not_found");
        }
        if (req.method === "POST") requireWorkspaceWrite(req);
        if (path === "/api/workspace/state" && req.method === "GET")
          return await workspaceState(req, res);
        if (path === "/api/workspace/actions" && req.method === "POST")
          return await workspaceActions(req, res);
        const method = req.method === "GET" ? "GET" : req.method === "POST" ? "POST" : null;
        const handler = method ? mounted[method][path] : undefined;
        if (handler) return void (await handler(req, res));
        if (path === "/v1/review/key" && (req.method === "GET" || req.method === "POST"))
          return await managedKey(req, res);
        // An organization path without multi-tenant mode is a 404, never a
        // fallback to personal scope.
        if (path.startsWith("/api/organizations")) {
          if (organizations.matches(path))
            return void (await organizations.organizationState(req, res, path));
        }
        if (
          path.startsWith("/v1/review/") ||
          path.startsWith("/v1/accounts/") ||
          (path === "/v1/search" && req.method === "POST") ||
          path === "/v1/messages/list" ||
          path === "/v1/review/cards"
        )
          return await gatewayProxy(req, res);
        throw failure(404, "not_found");
      } catch (err) {
        const problem =
          err instanceof GatewayError
            ? err
            : err &&
                typeof err === "object" &&
                "_tag" in err &&
                err._tag === "MailboxError" &&
                "code" in err
              ? failure(502, String(err.code))
              : failure(500, "workspace_unavailable");
        if (!res.headersSent) json(res, problem.status, { code: problem.code });
        else res.end();
      }
    },
  );
  // Shared scheduler, separate from opening HTTP: managed sync and job passes
  // never depend on a logged-in browser. Mappings and account state are re-read
  // for every pass, work is one task/delivery round per eligible scope, and the
  // round-robin cursor over stable scope ids keeps concurrency bounded at 4.
  let cursor = 0;
  let orgCursor = 0;
  let ticking: Promise<void> | undefined;
  const tick = () => {
    if (!ticking)
      ticking = (async () => {
        // mappedOwners already excludes disabled accounts; the round-robin cursor
        // over stable tenant ids bounds concurrent scopes to 4.
        const eligible = await run(identity.mappedOwners());
        const slice = [
          ...eligible.slice(cursor, cursor + 4),
          ...eligible.slice(0, Math.max(0, cursor + 4 - eligible.length)),
        ];
        cursor = eligible.length ? (cursor + 4) % eligible.length : 0;
        for (const row of slice) {
          if (stop.signal.aborted) break;
          const live = await run(identity.liveMapping(row.tenant));
          if (!live) continue;
          await personalTick({
            o: { tenant: live.tenant, key: opts.storageKey, token: "" },
            run: run as never,
            send: opts.sampleSend ?? deliver,
            signal: stop.signal,
            rounds: 1,
          });
        }
        // Organization count workflows run shared here, never per browser.
        if ((await run(systemSettings(config))).multiTenant) {
          const orgs = await run(organizationScopes());
          for (const org of orgs.slice(orgCursor, orgCursor + 4)) {
            if (stop.signal.aborted) break;
            // Organization work runs under its own scope kind: its AAD namespace,
            // consent requirements and identifier-only events.
            const scope = organizationScope(org, opts.storageKey);
            await scopeTick({
              scope,
              run: run as never,
              send: opts.sampleSend ?? deliver,
              signal: stop.signal,
              rounds: 1,
              // Revocation seen after a claim means the event is never dispatched.
              recheck: (row: { id: string; orgSource: string | null }) =>
                row.orgSource
                  ? run(sourceStillCurrent(scope, row.orgSource))
                  : Promise.resolve(true),
            });
          }
          orgCursor = orgs.length ? (orgCursor + 4) % orgs.length : 0;
        }
      })().finally(() => {
        ticking = undefined;
      });
    return ticking;
  };
  let timer: NodeJS.Timeout | undefined;
  let prune: NodeJS.Timeout | undefined;
  let threadCursor = 0;
  const threadJobs = threadReviewLoop(async () => {
    const scopes = await run(identity.mappedOwners(),stop.signal);
    if (!scopes.length) return;
    threadCursor %= scopes.length;
    const live = await run(identity.liveMapping(scopes[threadCursor++].tenant),stop.signal);
    if (live) await (run as DashboardRuntime["run"])(scoped(processThreadReview(live.tenant),
      ownerScope(live,opts.storageKey)),stop.signal);
  });
  const built = {
    server,
    routes,
    mounted,
    get oauth() {
      return webOAuth;
    },
    set oauth(value) {
      webOAuth = value;
    },
    reviewProxy: gatewayProxy,
    personal,
    connects,
    tick,
    startJobs: () => {
      threadJobs.start();
      timer ??= setInterval(() => {
        void tick().catch(() =>
          console.error("Workspace scheduler could not complete a pass."),
        );
      }, 2000);
      // Expired metering windows and dead sessions are reaped in the background.
      prune ??= setInterval(() => {
        void run(identity.pruneRateLimits()).catch(() => undefined);
      }, 300_000);
    },
    close: async () => {
      clearInterval(timer);
      clearInterval(prune);
      stop.abort();
      if (server.listening) {
        const { promise, resolve } = Promise.withResolvers<void>();
        server.close(() => resolve());
        // Keep-alive clients are not part of the session guarantee, so release
        // them instead of waiting out their idle timeout.
        server.closeAllConnections();
        await promise;
      }
      await syncJobs.drain();
      await threadJobs.close();
      await ticking?.catch(() => {});
    },
  };
  return built;
}
export { reviewPrincipal, MailboxOwner };
// Account-mode provider sign-in glue: the dashboard process holds the pending
// attempts, so a restart invalidates them and one backend serves start+callback.
export function attachWebOAuth(
  app: ReturnType<typeof createManagedDashboard>,
  opts: {
    config: IdentityConfig;
    run: <A, E>(
      effect: Parameters<Runner>[0] extends never ? never : SqlEffectOf<A, E>,
      signal?: AbortSignal,
    ) => Promise<A>;
    gatewayPort: number;
    storageKey: Buffer;
  },
) {
  const oauth = createWebOAuth({
    config: opts.config,
    run: opts.run as never,
    gatewayPort: opts.gatewayPort,
    storageKey: opts.storageKey,
    personal: async (userId) => {
      const mapping = await opts.run(identity.workspaceMapping(userId));
      if (!mapping) throw failure(404, "workspace_unavailable");
      return { ...mapping, key: opts.storageKey };
    },
  });
  const mountedRoutes = oauthRoutes(oauth, (req) =>
    app.routes.authenticate(req, false),
  );
  for (const method of ["GET", "POST"] as const)
    for (const [path, handler] of Object.entries(mountedRoutes[method] ?? {}))
      app.mounted[method][path] = wrap(handler);
  app.oauth = oauth;
  return oauth;
}
type SqlEffectOf<A, E> = Effect.Effect<A, E, SqlClient.SqlClient>;
// Callback errors must never echo a code, state or token: a redirect carries no
// query values, and a failure answers with a bare code field.
const wrap = (
  handler: (req: IncomingMessage, res: ServerResponse) => Promise<unknown>,
) =>
  async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    try {
      await handler(req, res);
    } catch (err) {
      if (res.headersSent) {
        res.end();
        return;
      }
      const code =
        err instanceof GatewayError && req.url?.includes("/callback")
          ? "invalid_oauth_callback"
          : err instanceof GatewayError
            ? err.code
            : "oauth_exchange_failed";
      if (req.url?.includes("/callback")) {
        res
          .writeHead(302, {
            location: "/dashboard/integrations?error=1",
            "cache-control": "no-store",
          })
          .end();
        return;
      }
      json(res, err instanceof GatewayError ? err.status : 500, { code });
    }
  };
