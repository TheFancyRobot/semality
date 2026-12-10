import { test } from "node:test";
import assert from "node:assert/strict";
import { createHmac, randomUUID } from "node:crypto";
import { Effect } from "effect";
import { SqlClient } from "effect/sql";
import {
  enrollmentDigests,
  openAccountsDemo,
  randomKitSecrets,
} from "../scripts/accounts-demo.ts";
import { encrypt } from "../src/privacy.ts";
import * as identity from "../src/identity/store.ts";
import * as org from "../src/identity/organizations.ts";
import * as store from "../src/workspace/store.ts";
import { signedRequest } from "../src/workspace/webhooks.ts";

const PASSWORD = "correct horse battery staple";
const kit = () => {
  const secrets = randomKitSecrets();
  return enrollmentDigests(secrets.phraseProof, secrets.resetCode);
};
type Demo = Awaited<ReturnType<typeof openAccountsDemo>>;
type Person = { id: string; cookie: string; tenant: string };
// Enroll the instance administrator, then ordinary users through public signup.
async function seed(demo: Demo, users: readonly string[]) {
  const boot = await demo.mintBootstrap("root.owner");
  const admin = await demo.call("POST", "/api/account/signup", {
    username: "root.owner",
    password: PASSWORD,
    inviteToken: boot.token,
    ...kit(),
  });
  assert.equal(admin.status, 201);
  const joined: Record<string, Person> = {};
  for (const name of users) {
    const created = await demo.call("POST", "/api/account/signup", {
      username: name,
      password: PASSWORD,
      ...kit(),
    });
    assert.equal(created.status, 201, name);
    const body = await created.json();
    const mapping = await demo.run(identity.workspaceMapping(body.user.id));
    joined[name] = {
      id: body.user.id,
      cookie: demo.cookieOf(created),
      tenant: mapping!.tenant,
    };
  }
  return {
    adminCookie: demo.cookieOf(admin),
    adminId: (await admin.json()).user.id as string,
    joined,
  };
}
const createOrg = async (
  demo: Demo,
  adminCookie: string,
  name: string,
  ownerUserId: string,
) => {
  const created = await demo.call(
    "POST",
    "/api/admin/actions",
    { action: "org.create", name, ownerUserId, currentPassword: PASSWORD },
    adminCookie,
  );
  assert.equal(created.status, 201);
  return (await created.json()).id as string;
};
// Synthetic indexed mailbox under one account's personal workspace, holding
// exactly two unread messages inside a seven-day window.
const insertMailbox = (demo: Demo, tenant: string, provider = "gmail") =>
  demo.run(
    Effect.gen(function* () {
      const db = yield* SqlClient.SqlClient;
      const [workspace] = yield* db<{ owner_id: string }>`
      SELECT owner_id::text AS owner_id FROM workspaces WHERE tenant_id=${tenant}`;
      const account = randomUUID(),
        collection = randomUUID(),
        thread = randomUUID(),
        now = new Date(),
        at = (hours: number) => new Date(+now - hours * 3600_000).toISOString();
      const selection = encrypt(
        demo.storageKey,
        [tenant, account, "folders"].join("/"),
        { subject: "", body: JSON.stringify(["INBOX"]) },
      );
      // Coverage is deterministic only when the certified history starts before
      // the window and synced_at stays ahead of the minute-truncated window end.
      yield* db`INSERT INTO accounts (tenant_id,id,provider,history_since,synced_at)
      VALUES (${tenant},${account},${provider},${at(24 * 120).slice(0, 10)}::date,now() + interval '1 hour')`;
      yield* db`INSERT INTO collections VALUES (${tenant},${account},${collection})`;
      yield* db`INSERT INTO mailbox_connections (tenant_id,account_id,collection_id,provider,refresh_box,folder_selection_box,folder_version)
      VALUES (${tenant},${account},${collection},${provider},${encrypt(demo.storageKey, [tenant, account, "refresh"].join("/"), { subject: "", body: "synthetic" })},${selection},1)`;
      yield* db`INSERT INTO access_grants (tenant_id,principal_id,account_id,collection_id,read_messages)
      VALUES (${tenant},${workspace.owner_id},${account},${collection},true)`;
      for (const hours of [2, 5]) {
        const message = randomUUID();
        yield* db`INSERT INTO messages (tenant_id,account_id,id,thread_id,received_at,revision,payload,terms,projection_revision,projection_redacted)
        VALUES (${tenant},${account},${message},${thread},${at(hours)}::timestamptz,1,${"{}"}::text,$$invoice$$::tsvector,1,true)`;
        yield* db`INSERT INTO members (tenant_id,account_id,collection_id,message_id)
        VALUES (${tenant},${account},${collection},${message})`;
        yield* db`UPDATE messages SET is_read=false WHERE tenant_id=${tenant} AND id=${message}`;
      }
      return { account, collection };
    }),
  );
// Step-up calls are metered per peer and username, so a long case clears its
// windows between phases the same way a fresh 15-minute window would.
const clear = (demo: Demo) => demo.run(identity.clearMetering());
const runCounts = (demo: Demo, orgId: string, taskId: string, cookie: string) =>
  demo.call(
    "POST",
    `/api/organizations/${orgId}/actions`,
    { action: "task.run", id: taskId, currentPassword: PASSWORD },
    cookie,
  );
const countRows = (demo: Demo, orgId: string, table: "workspace_runs" | "workspace_deliveries" | "org_task_sources") =>
  demo.run(
    Effect.gen(function* () {
      const db = yield* SqlClient.SqlClient;
      if (table === "workspace_runs")
        return yield* db<{ n: string }>`SELECT count(*)::text AS n FROM workspace_runs WHERE tenant_id=${orgId}`;
      if (table === "workspace_deliveries")
        return yield* db<{ n: string }>`SELECT count(*)::text AS n FROM workspace_deliveries WHERE tenant_id=${orgId}`;
      return yield* db<{ n: string }>`SELECT count(*)::text AS n FROM org_task_sources WHERE org_id=${orgId}`;
    }),
  );
test("organization membership, roles and invites stay scoped to the organization", async (t) => {
  const demo = await openAccountsDemo({ multiTenant: true, publicSignup: true });
  t.after(demo.close);
  const { adminCookie, joined } = await seed(demo, ["member.one", "member.two"]);
  const owner = joined["member.one"]!,
    other = joined["member.two"]!;
  const orgId = await createOrg(demo, adminCookie, "Studio", owner.id);
  // The creator does not join automatically; only the nominated owner does.
  assert.deepEqual(
    await (await demo.call("GET", "/api/organizations", undefined, adminCookie)).json(),
    [],
  );
  const view = await demo.call(
    "GET",
    "/api/organizations/" + orgId,
    undefined,
    owner.cookie,
  );
  assert.equal(view.status, 200);
  const state = await view.json();
  assert.equal(state.role, "owner");
  assert.deepEqual(
    state.members.map((m: { username: string; role: string }) => [m.username, m.role]),
    [["member.one", "owner"]],
  );
  // An instance admin without membership gets 404, never a peek.
  assert.equal(
    (await demo.call("GET", "/api/organizations/" + orgId, undefined, adminCookie)).status,
    404,
  );
  assert.equal(
    (
      await demo.call(
        "POST",
        `/api/organizations/${orgId}/actions`,
        { action: "task.save", name: "x", provider: "any", read: "any", days: 7, cadence: "manual", enabled: false, currentPassword: PASSWORD },
        adminCookie,
      )
    ).status,
    404,
  );
  const invited = await demo.call(
    "POST",
    `/api/organizations/${orgId}/actions`,
    { action: "member.invite", username: "member.two", currentPassword: PASSWORD },
    owner.cookie,
  );
  assert.equal(invited.status, 200);
  const invite = await invited.json();
  assert.match(invite.token, /^[A-Za-z0-9_-]{43}$/);
  // Only the matched signed-in user may accept.
  assert.equal(
    (
      await demo.call(
        "POST",
        "/api/organizations/invitations/accept",
        { token: invite.token },
        adminCookie,
      )
    ).status,
    400,
  );
  const accepted = await demo.call(
    "POST",
    "/api/organizations/invitations/accept",
    { token: invite.token },
    other.cookie,
  );
  assert.equal(accepted.status, 200);
  assert.equal(
    (
      await demo.call(
        "POST",
        "/api/organizations/invitations/accept",
        { token: invite.token },
        other.cookie,
      )
    ).status,
    400,
    "a consumed link cannot replay",
  );
  const memberState = await (
    await demo.call("GET", "/api/organizations/" + orgId, undefined, other.cookie)
  ).json();
  assert.equal(memberState.role, "member");
  // A member sees org name, tasks and run counts, never the member list,
  // invites, hooks or deliveries.
  for (const hidden of ["members", "invites", "hooks", "deliveries", "billingEmail"])
    assert.equal(memberState[hidden], undefined, hidden);
  for (const action of ["member.invite", "task.save", "webhook.save", "billing.contact"]) {
    const denied = await demo.call(
      "POST",
      `/api/organizations/${orgId}/actions`,
      { action, username: "root.owner", name: "n", provider: "any", read: "any", days: 7, cadence: "manual", enabled: false, url: "https://receiver.example.org/e", currentPassword: PASSWORD },
      other.cookie,
    );
    assert.equal(denied.status, 403, action);
    assert.equal((await denied.json()).code, "forbidden", action);
  }
  // Promote to admin: management rights, still no power over the owner.
  assert.equal(
    (
      await demo.call(
        "POST",
        `/api/organizations/${orgId}/actions`,
        { action: "member.role", userId: other.id, role: "admin", currentPassword: PASSWORD },
        owner.cookie,
      )
    ).status,
    200,
  );
  const adminView = await (
    await demo.call("GET", "/api/organizations/" + orgId, undefined, other.cookie)
  ).json();
  assert.equal(adminView.role, "admin");
  assert.equal(adminView.members.length, 2);
  await clear(demo);
  const billing = (cookie: string, email: string) => demo.call("POST", `/api/organizations/${orgId}/actions`,
    { action: "billing.contact", email, currentPassword: PASSWORD }, cookie);
  assert.equal((await billing(adminCookie, "foreign@example.org")).status, 404);
  assert.equal((await billing(owner.cookie, "owner@example.org")).status, 200);
  assert.equal((await billing(other.cookie, "finance@example.org")).status, 200);
  assert.equal((await (await demo.call("GET", "/api/organizations/" + orgId, undefined, owner.cookie)).json()).billingEmail,
    "finance@example.org");
  assert.deepEqual(await (await demo.call("GET", "/api/account/billing", undefined, other.cookie)).json(), { email: null });
  await clear(demo);
  assert.equal(
    (
      await demo.call(
        "POST",
        `/api/organizations/${orgId}/actions`,
        { action: "member.remove", userId: owner.id, currentPassword: PASSWORD },
        other.cookie,
      )
    ).status,
    403,
  );
  assert.equal(
    (
      await demo.call(
        "POST",
        `/api/organizations/${orgId}/actions`,
        { action: "member.invite", username: "member.two", currentPassword: PASSWORD },
        owner.cookie,
      )
    ).status,
    409,
    "inviting an existing member conflicts",
  );
  // The sole owner cannot leave, and cannot be disabled globally either.
  assert.equal(
    (
      await demo.call(
        "POST",
        `/api/organizations/${orgId}/actions`,
        { action: "member.leave", currentPassword: PASSWORD },
        owner.cookie,
      )
    ).status,
    409,
  );
  assert.equal(
    (
      await demo.call(
        "POST",
        "/api/admin/actions",
        { action: "user.status", userId: owner.id, disabled: true, currentPassword: PASSWORD },
        adminCookie,
      )
    ).status,
    409,
  );
  // Hand ownership over, then the former owner may leave and be disabled.
  assert.equal(
    (
      await demo.call(
        "POST",
        `/api/organizations/${orgId}/actions`,
        { action: "member.role", userId: other.id, role: "owner", currentPassword: PASSWORD },
        owner.cookie,
      )
    ).status,
    200,
  );
  assert.equal(
    (
      await demo.call(
        "POST",
        `/api/organizations/${orgId}/actions`,
        { action: "member.leave", currentPassword: PASSWORD },
        owner.cookie,
      )
    ).status,
    200,
  );
  assert.equal(
    (
      await demo.call("GET", "/api/organizations/" + orgId, undefined, owner.cookie)
    ).status,
    404,
  );
  assert.equal(
    (
      await demo.call(
        "POST",
        "/api/admin/actions",
        { action: "user.status", userId: owner.id, disabled: true, currentPassword: PASSWORD },
        adminCookie,
      )
    ).status,
    200,
  );
  assert.equal(
    (
      await demo.call(
        "POST",
        "/api/admin/actions",
        { action: "user.status", userId: other.id, disabled: true, currentPassword: PASSWORD },
        adminCookie,
      )
    ).status,
    409,
  );
});

test("organizations disabled answers 404 everywhere and preserves rows", async (t) => {
  const demo = await openAccountsDemo({ publicSignup: false });
  t.after(demo.close);
  const boot = await demo.mintBootstrap("root.owner");
  const admin = await demo.call("POST", "/api/account/signup", {
    username: "root.owner",
    password: PASSWORD,
    inviteToken: boot.token,
    ...kit(),
  });
  const adminCookie = demo.cookieOf(admin);
  // Rows created while the mode was on stay intact for a later re-enable.
  const id = randomUUID();
  await demo.run(
    Effect.gen(function* () {
      const db = yield* SqlClient.SqlClient;
      yield* db`INSERT INTO organizations (id,name) VALUES (${id},'Preserved')`;
      yield* db`INSERT INTO workflow_scopes (id,org_id,capped) VALUES (${id},${id},true)
      ON CONFLICT (id) DO NOTHING`;
    }),
  );
  for (const [method, path] of [
    ["GET", "/api/organizations"],
    ["GET", "/api/organizations/" + id],
    ["POST", "/api/organizations/invitations/accept"],
    ["POST", `/api/organizations/${id}/actions`],
    ["GET", "/api/account/sharing"],
    ["POST", "/api/account/sharing/revoke"],
  ] as const) {
    const refused = await demo.call(
      method,
      path,
      method === "POST" ? { token: "x".repeat(43), currentPassword: PASSWORD } : undefined,
      adminCookie,
    );
    assert.equal(refused.status, 404, path);
    assert.equal((await refused.json()).code, "organization_unavailable", path);
  }
  // org.create through the administrator is the same refusal.
  assert.equal(
    (
      await demo.call(
        "POST",
        "/api/admin/actions",
        {
          action: "org.create",
          name: "Nope",
          ownerUserId: (await admin.json()).user.id,
          currentPassword: PASSWORD,
        },
        adminCookie,
      )
    ).status,
    404,
  );
  const kept = await demo.run(
    Effect.gen(function* () {
      const db = yield* SqlClient.SqlClient;
      return yield* db<{ n: string }>`SELECT count(*)::text AS n FROM organizations`;
    }),
  );
  assert.equal(Number(kept[0]!.n), 1);
});

test("shared count workflows require one live consented source", async (t) => {
  const demo = await openAccountsDemo({ multiTenant: true, publicSignup: true });
  t.after(demo.close);
  const { adminCookie, joined } = await seed(demo, [
    "source.owner",
    "teammate",
  ]);
  const source = joined["source.owner"]!,
    teammate = joined["teammate"]!;
  const orgId = await createOrg(demo, adminCookie, "Ops", source.id);
  const scope = org.organizationScope({ id: orgId }, demo.storageKey);
  const saved = (await demo.run(
    org.orgAction(
      { id: orgId, name: "Ops", role: "owner" },
      { id: source.id, username: "source.owner", role: "admin" },
      {
        action: "task.save",
        name: "Unread invoices",
        provider: "gmail",
        read: "unread",
        days: 7,
        cadence: "daily",
        enabled: true,
      },
      demo.storageKey,
    ),
  )) as { id: string };
  const taskId = saved.id;
  // No consent yet: nothing is recorded and no schedule starts.
  assert.equal(Number((await countRows(demo, orgId, "workspace_runs"))[0]!.n), 0);
  const paused = await demo.run(
    Effect.gen(function* () {
      const db = yield* SqlClient.SqlClient;
      return yield* db<{ next_at: string | null; version: string }>`
      SELECT next_at::text,scope_version::text AS version FROM workspace_tasks
      WHERE tenant_id=${orgId} AND id=${taskId}`;
    }),
  );
  assert.equal(paused[0]!.next_at, null, "no schedule before consent");
  const unauthorized = await runCounts(demo, orgId, taskId, source.cookie);
  assert.equal(unauthorized.status, 409);
  assert.equal((await unauthorized.json()).code, "task_source_required");
  assert.equal(Number((await countRows(demo, orgId, "workspace_runs"))[0]!.n), 0);
  assert.equal(
    Number((await countRows(demo, orgId, "workspace_deliveries"))[0]!.n),
    0,
  );
  // Only the source owner's own live account can be consented.
  const stranger = await demo.call(
    "POST",
    `/api/organizations/${orgId}/actions`,
    {
      action: "task.source.authorize",
      taskId,
      version: paused[0]!.version,
      accountId: randomUUID(),
      currentPassword: PASSWORD,
    },
    teammate.cookie,
  );
  assert.equal([403, 404].includes(stranger.status), true);
  const mailbox = await insertMailbox(demo, source.tenant, "gmail");
  const consent = await demo.call(
    "POST",
    `/api/organizations/${orgId}/actions`,
    {
      action: "task.source.authorize",
      taskId,
      version: paused[0]!.version,
      accountId: mailbox.account,
      currentPassword: PASSWORD,
    },
    source.cookie,
  );
  assert.equal(consent.status, 200, JSON.stringify(await consent.json()));
  const scheduled = await demo.run(
    Effect.gen(function* () {
      const db = yield* SqlClient.SqlClient;
      return yield* db<{ next_at: string | null }>`SELECT next_at::text FROM workspace_tasks
      WHERE tenant_id=${orgId} AND id=${taskId}`;
    }),
  );
  assert.ok(scheduled[0]!.next_at, "consent starts the schedule");
  // An enabled organization webhook receives the completion event.
  const hooked = await demo.call(
    "POST",
    `/api/organizations/${orgId}/actions`,
    {
      action: "webhook.save",
      name: "Ops updates",
      url: "https://receiver.example.org/events",
      enabled: true,
      currentPassword: PASSWORD,
    },
    source.cookie,
  );
  assert.equal(hooked.status, 200, JSON.stringify(await hooked.json()));
  await clear(demo);
  // Exactly the two permitted messages count, with full coverage.
  const counted = await runCounts(demo, orgId, taskId, source.cookie);
  assert.equal(counted.status, 200);
  const run = await counted.json();
  assert.equal(run.matches, 2);
  assert.equal(run.coverage, "synced");
  // The queued event carries only identifiers: no count, coverage or source.
  const claimed = await demo.run(store.claimDelivery(scope));
  assert.ok(claimed, "organization event queued");
  assert.deepEqual(claimed!.request.payload.data, { taskId, runId: run.id });
  assert.equal(claimed!.request.payload.type, "task.completed");
  const wire = signedRequest(claimed!.request);
  assert.equal(
    wire.headers["semality-signature"],
    "v1=" +
      createHmac("sha256", claimed!.request.secret)
        .update(wire.headers["semality-timestamp"] + "." + wire.body)
        .digest("hex"),
  );
  // The serialized event body holds only the two identifiers.
  assert.deepEqual(JSON.parse(wire.body).data, { taskId, runId: run.id });
  assert.ok(!JSON.stringify(wire.body).includes("matches"));
  assert.ok(!wire.body.includes("coverage"));
  await demo.run(
    store.finishDelivery(scope, claimed!.id, claimed!.lease, claimed!.attempt, 204),
  );
  // A teammate's own account can never take over the live grant.
  // A nonmember cannot offer anything for that task.
  const outsider = await demo.call(
    "POST",
    `/api/organizations/${orgId}/actions`,
    {
      action: "task.source.authorize",
      taskId,
      version: paused[0]!.version,
      accountId: mailbox.account,
      currentPassword: PASSWORD,
    },
    teammate.cookie,
  );
  assert.equal(outsider.status, 404);
  assert.equal((await outsider.json()).code, "organization_unavailable");
  await clear(demo);
  // A teammate's own account cannot overwrite a still-live grant.
  const invite = await demo.call(
    "POST",
    `/api/organizations/${orgId}/actions`,
    { action: "member.invite", username: "teammate", currentPassword: PASSWORD },
    source.cookie,
  );
  assert.equal(invite.status, 200);
  assert.equal(
    (
      await demo.call(
        "POST",
        "/api/organizations/invitations/accept",
        { token: (await invite.json()).token },
        teammate.cookie,
      )
    ).status,
    200,
  );
  const teammateMailbox = await insertMailbox(demo, teammate.tenant, "gmail");
  const takeover = await demo.call(
    "POST",
    `/api/organizations/${orgId}/actions`,
    {
      action: "task.source.authorize",
      taskId,
      version: paused[0]!.version,
      accountId: teammateMailbox.account,
      currentPassword: PASSWORD,
    },
    teammate.cookie,
  );
  assert.equal(takeover.status, 409);
  assert.equal((await takeover.json()).code, "task_source_already_set");
  const stale = await demo.call(
    "POST",
    `/api/organizations/${orgId}/actions`,
    {
      action: "task.source.authorize",
      taskId,
      version: "999999",
      accountId: mailbox.account,
      currentPassword: PASSWORD,
    },
    source.cookie,
  );
  assert.equal(stale.status, 409);
  assert.equal((await stale.json()).code, "task_changed");
  // Sharing status lists only the caller's own live grants.
  const shared = await (
    await demo.call("GET", "/api/account/sharing", undefined, source.cookie)
  ).json();
  assert.deepEqual(shared, [
    {
      orgId,
      orgName: "Ops",
      taskId,
      taskName: "Unread invoices",
      provider: "gmail",
    },
  ]);
  assert.deepEqual(
    await (await demo.call("GET", "/api/account/sharing", undefined, teammate.cookie)).json(),
    [],
  );
  // A folder-scope change invalidates consent before any background reaping.
  const bumped = await demo.run(
    Effect.gen(function* () {
      const db = yield* SqlClient.SqlClient;
      const rows =
        yield* db`UPDATE mailbox_connections SET share_scope_version=share_scope_version+1
        WHERE tenant_id=${source.tenant} AND account_id=${mailbox.account}
        RETURNING share_scope_version::text AS v`;
      return rows;
    }),
  );
  assert.equal(bumped.length, 1);
  const invalidated = await runCounts(demo, orgId, taskId, source.cookie);
  assert.equal(invalidated.status, 409);
  assert.equal((await invalidated.json()).code, "task_source_required");
  await clear(demo);
  // Revocation cancels pending notifications and hides old counts.
  const revoked = await demo.call(
    "POST",
    `/api/organizations/${orgId}/actions`,
    { action: "task.source.revoke", taskId, currentPassword: PASSWORD },
    source.cookie,
  );
  assert.equal(revoked.status, 200, JSON.stringify(await revoked.json()));
  // Re-consent at the current version restores counting.
  const fresh = await demo.run(
    Effect.gen(function* () {
      const db = yield* SqlClient.SqlClient;
      return yield* db<{ version: string }>`SELECT scope_version::text AS version FROM workspace_tasks
      WHERE tenant_id=${orgId} AND id=${taskId}`;
    }),
  );
  const again = await demo.call(
    "POST",
    `/api/organizations/${orgId}/actions`,
    {
      action: "task.source.authorize",
      taskId,
      version: fresh[0]!.version,
      accountId: mailbox.account,
      currentPassword: PASSWORD,
    },
    source.cookie,
  );
  assert.equal(again.status, 200);
  const countedAgain = await runCounts(demo, orgId, taskId, source.cookie);
  assert.equal(countedAgain.status, 200);
  assert.equal((await countedAgain.json()).matches, 2);
  await clear(demo);
  // A task edit drops the source and its dependents, and pauses the schedule.
  const edited = await demo.call(
    "POST",
    `/api/organizations/${orgId}/actions`,
    {
      action: "task.save",
      id: taskId,
      name: "Unread invoices",
      provider: "gmail",
      read: "any",
      days: 30,
      cadence: "daily",
      enabled: true,
      currentPassword: PASSWORD,
    },
    source.cookie,
  );
  assert.equal(edited.status, 200);
  assert.equal(
    Number((await countRows(demo, orgId, "org_task_sources"))[0]!.n),
    0,
    "task edit invalidates consent",
  );
  assert.equal(Number((await countRows(demo, orgId, "workspace_runs"))[0]!.n), 0);
  const afterEdit = await runCounts(demo, orgId, taskId, source.cookie);
  assert.equal(afterEdit.status, 409);
  assert.deepEqual(
    await (await demo.call("GET", "/api/account/sharing", undefined, source.cookie)).json(),
    [],
  );
  // Personal packaging is untouched by the refactor: the same AAD still opens.
  const personal = store.scopeOf({
    tenant: source.tenant,
    key: demo.storageKey,
    token: "",
  });
  const packed = store.pack(personal, "probe", "value");
  assert.equal(store.unpack(personal, "probe", packed), "value");
  assert.equal(
    packed.split(".").length,
    2,
    "personal envelopes keep their existing shape",
  );
});

test("membership loss and disconnect remove grants and dependent events", async (t) => {
  const demo = await openAccountsDemo({ multiTenant: true, publicSignup: true });
  t.after(demo.close);
  const { adminCookie, joined } = await seed(demo, [
    "source.owner",
    "teammate",
  ]);
  const source = joined["source.owner"]!,
    teammate = joined["teammate"]!;
  const orgId = await createOrg(demo, adminCookie, "Ops", source.id);
  const saved = (await demo.run(
    org.orgAction(
      { id: orgId, name: "Ops", role: "owner" },
      { id: source.id, username: "source.owner", role: "admin" },
      {
        action: "task.save",
        name: "Renewals",
        provider: "any",
        read: "any",
        days: 14,
        cadence: "manual",
        enabled: true,
      },
      demo.storageKey,
    ),
  )) as { id: string };
  const mailbox = await insertMailbox(demo, source.tenant, "gmail");
  const task = await demo.run(
    Effect.gen(function* () {
      const db = yield* SqlClient.SqlClient;
      return yield* db<{ version: string }>`SELECT scope_version::text AS version FROM workspace_tasks
      WHERE tenant_id=${orgId} AND id=${saved.id}`;
    }),
  );
  const consent = await demo.call(
    "POST",
    `/api/organizations/${orgId}/actions`,
    {
      action: "task.source.authorize",
      taskId: saved.id,
      version: task[0]!.version,
      accountId: mailbox.account,
      currentPassword: PASSWORD,
    },
    source.cookie,
  );
  assert.equal(consent.status, 200);
  const run = await (
    await runCounts(demo, orgId, saved.id, source.cookie)
  ).json();
  assert.equal(run.matches, 2);
  await clear(demo);
  // Queued events die with the grant when the source owner disconnects the
  // mailbox, because the connection cascade removes the consent row.
  const purged = await demo.run(
    Effect.gen(function* () {
      const db = yield* SqlClient.SqlClient;
      const rows =
        yield* db`DELETE FROM mailbox_connections WHERE tenant_id=${source.tenant} AND account_id=${mailbox.account} RETURNING account_id`;
      return rows.length;
    }),
  );
  assert.equal(purged, 1);
  assert.equal(
    Number((await countRows(demo, orgId, "org_task_sources"))[0]!.n),
    0,
  );
  assert.equal(
    Number((await countRows(demo, orgId, "workspace_deliveries"))[0]!.n),
    0,
    "disconnect cancels pending notifications",
  );
  assert.equal(
    Number((await countRows(demo, orgId, "workspace_runs"))[0]!.n),
    0,
    "dependent runs are removed",
  );
  await clear(demo);
  // Membership removal likewise drops the grant.
  const readded = await insertMailbox(demo, source.tenant, "hotmail");
  const after = await demo.run(
    Effect.gen(function* () {
      const db = yield* SqlClient.SqlClient;
      return yield* db<{ version: string }>`SELECT scope_version::text AS version FROM workspace_tasks
      WHERE tenant_id=${orgId} AND id=${saved.id}`;
    }),
  );
  const consentAgain = await demo.call(
    "POST",
    `/api/organizations/${orgId}/actions`,
    {
      action: "task.source.authorize",
      taskId: saved.id,
      version: after[0]!.version,
      accountId: readded.account,
      currentPassword: PASSWORD,
    },
    source.cookie,
  );
  assert.equal(consentAgain.status, 200);
  const removed = await demo.call(
    "POST",
    `/api/organizations/${orgId}/actions`,
    { action: "member.remove", userId: source.id, currentPassword: PASSWORD },
    // The owner cannot remove themselves while sole owner; promote a teammate
    // first so the rule under test is the grant cleanup.
    adminCookie,
  );
  assert.equal(removed.status, 404, "an instance admin without membership is not a member");
  // The teammate must join before ownership can move to them.
  await clear(demo);
  const join = await demo.call(
    "POST",
    `/api/organizations/${orgId}/actions`,
    { action: "member.invite", username: "teammate", currentPassword: PASSWORD },
    source.cookie,
  );
  const link = await join.json();
  assert.equal(join.status, 200, JSON.stringify(link));
  assert.equal(
    (
      await demo.call(
        "POST",
        "/api/organizations/invitations/accept",
        { token: link.token },
        teammate.cookie,
      )
    ).status,
    200,
  );
  const handed = await demo.call(
    "POST",
    `/api/organizations/${orgId}/actions`,
    { action: "member.role", userId: teammate.id, role: "owner", currentPassword: PASSWORD },
    source.cookie,
  );
  assert.equal(handed.status, 200);
  const kicked = await demo.call(
    "POST",
    `/api/organizations/${orgId}/actions`,
    { action: "member.remove", userId: source.id, currentPassword: PASSWORD },
    teammate.cookie,
  );
  assert.equal(kicked.status, 200);
  assert.equal(
    Number((await countRows(demo, orgId, "org_task_sources"))[0]!.n),
    0,
    "removal revokes the shared count",
  );
  await clear(demo);
  // A rejoin never restores the previous consent.
  const invited = await demo.call(
    "POST",
    `/api/organizations/${orgId}/actions`,
    { action: "member.invite", username: "source.owner", currentPassword: PASSWORD },
    teammate.cookie,
  );
  const relink = await invited.json();
  assert.equal(invited.status, 200, JSON.stringify(relink));
  const accepted = await demo.call(
    "POST",
    "/api/organizations/invitations/accept",
    { token: relink.token },
    source.cookie,
  );
  assert.equal(accepted.status, 200);
  assert.deepEqual(
    await (await demo.call("GET", "/api/account/sharing", undefined, source.cookie)).json(),
    [],
  );
  const otherOrg = await createOrg(demo, adminCookie, "Other", teammate.id);
  assert.notEqual(otherOrg, orgId);
  const both = await (
    await demo.call("GET", "/api/organizations", undefined, teammate.cookie)
  ).json();
  assert.equal(both.length, 2, "a person can join multiple organizations");
});

test("unrelated mail rows never affect a shared count", async (t) => {
  const demo = await openAccountsDemo({ multiTenant: true, publicSignup: true });
  t.after(demo.close);
  const { adminCookie, joined } = await seed(demo, [
    "source.owner",
    "bystander",
  ]);
  const source = joined["source.owner"]!,
    bystander = joined["bystander"]!;
  const orgId = await createOrg(demo, adminCookie, "Ops", source.id);
  const saved = (await demo.run(
    org.orgAction(
      { id: orgId, name: "Ops", role: "owner" },
      { id: source.id, username: "source.owner", role: "admin" },
      {
        action: "task.save",
        name: "Renewals",
        provider: "gmail",
        read: "unread",
        days: 7,
        cadence: "manual",
        enabled: true,
      },
      demo.storageKey,
    ),
  )) as { id: string };
  const mine = await insertMailbox(demo, source.tenant, "gmail");
  // A second account in the same personal workspace holds unread mail that the
  // task must not see, because the organization counts one consented account.
  const theirs = await insertMailbox(demo, bystander.tenant, "gmail");
  const task = await demo.run(
    Effect.gen(function* () {
      const db = yield* SqlClient.SqlClient;
      return yield* db<{ version: string }>`SELECT scope_version::text AS version FROM workspace_tasks
      WHERE tenant_id=${orgId} AND id=${saved.id}`;
    }),
  );
  const consent = await demo.call(
    "POST",
    `/api/organizations/${orgId}/actions`,
    {
      action: "task.source.authorize",
      taskId: saved.id,
      version: task[0]!.version,
      accountId: mine.account,
      currentPassword: PASSWORD,
    },
    source.cookie,
  );
  assert.equal(consent.status, 200);
  const counted = await (
    await runCounts(demo, orgId, saved.id, source.cookie)
  ).json();
  assert.equal(counted.matches, 2);
  // Tampering with another workspace's rows changes nothing here.
  await demo.run(
    Effect.gen(function* () {
      const db = yield* SqlClient.SqlClient;
      yield* db`UPDATE messages SET is_read=true WHERE tenant_id=${bystander.tenant}`;
    }),
  );
  const again = await (
    await runCounts(demo, orgId, saved.id, source.cookie)
  ).json();
  assert.equal(again.matches, 2);
  assert.ok(theirs.account && theirs.collection);
});
