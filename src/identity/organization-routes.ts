import { Effect } from "effect";
import type { IncomingMessage, ServerResponse } from "node:http";
import { failure } from "../errors.ts";
import { readBody } from "../http.ts";
import { SqlClient } from "effect/sql";
import { identifier } from "../workspace/store.ts";
import { systemSettings } from "./system-settings.ts";
import * as org from "./organizations.ts";
import type { IdentityConfig } from "./auth.ts";
import type { Principal, RouteMap, StepUp } from "./routes.ts";

const json = (res: ServerResponse, status: number, data: unknown) => {
  res
    .writeHead(status, { "content-type": "application/json; charset=utf-8" })
    .end(JSON.stringify(data));
};
const fields = async (req: IncomingMessage) => {
  const value = await readBody(req);
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw failure(400, "invalid_request");
  return value as Record<string, unknown>;
};
export type OrgDeps = {
  config: IdentityConfig;
  run: <A, E>(
    effect: Effect.Effect<A, E, SqlClient.SqlClient>,
    signal?: AbortSignal,
  ) => Promise<A>;
  storageKey: Buffer;
  authenticate: (req: IncomingMessage, touch?: boolean) => Promise<Principal | null>;
  stepUp: (
    req: IncomingMessage,
    res: ServerResponse,
    value: unknown,
  ) => Promise<StepUp | null>;
};
// Organization routes exist only in multi-tenant mode. With organizations
// disabled every endpoint answers 404 and organization jobs stop, while
// organization rows are preserved for a later re-enable.
export function createOrganizationRoutes(deps: OrgDeps) {
  async function requireOrganizations() {
    if (!(await deps.run(systemSettings(deps.config))).multiTenant)
      throw failure(404, "organization_unavailable");
  }
  const scopeOf = (route: string) => {
    const match = /^\/api\/organizations\/([\da-f-]{36})(\/actions)?$/.exec(route);
    if (!match) return null;
    return { orgId: match[1]!, actions: match[2] === "/actions" };
  };
  async function list(req: IncomingMessage, res: ServerResponse) {
    await requireOrganizations();
    const principal = await deps.authenticate(req, false);
    if (!principal) throw failure(401, "account_session_required");
    const rows = await deps.run(org.myOrganizations(principal.id));
    return json(
      res,
      200,
      rows.map((row) => ({ id: row.id, name: row.name, role: row.role })),
    );
  }
  // The organization is resolved from the route and live membership only: never
  // global state and never a mutable active-organization cookie.
  async function state(req: IncomingMessage, res: ServerResponse, orgId: string) {
    await requireOrganizations();
    const principal = await deps.authenticate(req, true);
    if (!principal) throw failure(401, "account_session_required");
    const membership = await deps.run(org.membership(orgId, principal.id));
    if (!membership) throw failure(404, "organization_unavailable");
    return json(
      res,
      200,
      await deps.run(
        org.organizationState(membership, principal, deps.storageKey),
      ),
    );
  }
  async function accept(req: IncomingMessage, res: ServerResponse) {
    await requireOrganizations();
    const principal = await deps.authenticate(req, true);
    if (!principal) throw failure(401, "account_session_required");
    const body = await fields(req);
    if (typeof body.token !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(body.token))
      throw failure(400, "invite_unavailable");
    return json(
      res,
      200,
      await deps.run(org.acceptOrgInvite(body.token, principal)),
    );
  }
  async function actions(req: IncomingMessage, res: ServerResponse, orgId: string) {
    await requireOrganizations();
    const body = await fields(req);
    const stepped = await deps.stepUp(req, res, body.currentPassword);
    if (!stepped) return;
    const caller = stepped.principal;
    // Membership and role are re-read inside the effecting transaction path, and
    // again before results are released.
    const membership = await deps.run(org.membership(orgId, caller.id));
    if (!membership) throw failure(404, "organization_unavailable");
    const result = await deps.run(
      org.orgAction(membership, caller, body, deps.storageKey),
    );
    const live = await deps.run(org.membership(orgId, caller.id));
    // Losing membership is the expected result of leaving or removing yourself;
    // anything else that changed the caller's role withholds the result.
    const selfRemoval =
      body.action === "member.leave" ||
      (body.action === "member.remove" && identifier(body.userId) === caller.id);
    if (!live ? !selfRemoval : live.role !== membership.role)
      throw failure(403, "forbidden");
    return json(res, 200, result ?? {});
  }
  const routes: RouteMap = {
    GET: {
      "/api/organizations": list,
      "/api/account/sharing": async (req, res) => {
        await requireOrganizations();
        const principal = await deps.authenticate(req, false);
        if (!principal) throw failure(401, "account_session_required");
        const rows = await deps.run(org.mySharedSources(principal));
        return json(
          res,
          200,
          rows.map((row) => ({
            orgId: row.orgId,
            orgName: row.orgName,
            taskId: row.taskId,
            taskName: row.taskName,
            provider: row.provider,
          })),
        );
      },
    },
    POST: {
      "/api/organizations/invitations/accept": accept,
      "/api/account/sharing/revoke": async (req, res) => {
        await requireOrganizations();
        const body = await fields(req);
        const stepped = await deps.stepUp(req, res, body.currentPassword);
        if (!stepped) return;
        await deps.run(
          org.revokeOwnSource(
            stepped.principal,
            identifier(body.orgId),
            identifier(body.taskId),
          ),
        );
        return json(res, 200, { revoked: true });
      },
    },
  };
  return {
    routes,
    // Scoped sub-paths stay explicit instead of relying on a route table key.
    organizationState: (req: IncomingMessage, res: ServerResponse, route: string) => {
      const parsed = scopeOf(route);
      if (!parsed) return Promise.reject(failure(404, "not_found"));
      return parsed.actions
        ? actions(req, res, parsed.orgId)
        : state(req, res, parsed.orgId);
    },
    matches: (route: string) => scopeOf(route) !== null,
  };
}
