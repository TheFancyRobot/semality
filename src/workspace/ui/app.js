import { supportsPasskeys, signInWithPasskey, registrationOptions, registerPasskey, enablePasskeyUnlock, unlockWithPasskey } from "/review/passkeys.js";
import { catalogExplanation, changedModelSelections, hydrateModelSelections } from "./model-catalog.js";
import { emailTypes, attentionLabels } from "../../review/email-types.js";
import { priorities, actions } from "../../review/training-labels.js";
import { newPassword } from "./opaque-client.js";
import { mountReview } from "../../review/review.js";
import { pasteRecoveryPhrase } from "../../review/phrase-input.js";
import { beginKeySave, rememberedKey, restoreKey } from "/review/device-key.js";
import { openTaskReport, originalURL, unlockKey } from "/review/keyring.js";
import {
  accountInvite,
  adoptVault,
  restoreVault,
  transferHistoricRecipient,
  recoveryVaultFields,
  accountCall,
  accountBilling,
  accountLogin,
  unlockWithPassword,
  accountLogout,
  accountOrganizations,
  accountPasswordChange,
  accountPasswordReset,
  accountRecovery,
  accountRecoveryKit,
  accountReviewKey,
  prepareVaultPasskey,
  accountSession,
  accountSharing,
  accountSharingRevoke,
  accountSignup,
  adminAction,
  adminState,
  clearFields,
  copy,
  organizationAction,
  organizationInviteAccept,
  organizationState,
  phraseWords,
  recoveryKitFor,
  saveSecret,
  takeFragment,
} from "./account.js";
const $ = (id) => document.getElementById(id);
document.addEventListener("paste", pasteRecoveryPhrase);
const pages = {
  overview: ["Overview", "layers-3"],
  review: ["Action Items", "inbox"],
  integrations: ["Integrations", "mail"],
  tasks: ["Custom tasks", "list-checks"],
  webhooks: ["Webhooks", "external-link"],
  account: ["My account", "key-round"],
  security: ["Security", "check"],
  settings: ["Workspace settings", "list-filter"],
  sharing: ["Shared access", "mail-open"],
  organizations: ["Organizations", "book-open"],
  administration: ["Administration", "file-text"],
  inference: ["Inference settings", "layers-3"],
  "inference-models": ["Model selections", "layers-3"],
};
const countProviders = {
  gmail: "Gmail",
  hotmail: "Outlook.com",
  any: "Gmail and Outlook.com",
};
const providers = { ...countProviders, hotmail: "Outlook (personal)", microsoft365: "Outlook (work or school)" };
const mailboxName = m => m.name || providers[m.provider];
const mailboxById = id => state?.mailboxes.find(m => m.account_id === id);
function taskMailbox(t) {
  if (t.account_id) return mailboxById(t.account_id)?.name || "Disconnected mailbox";
  if (t.provider === "any") return "All personal mailboxes";
  return t.bind_on_connect ? "Waiting for " + providers[t.provider] : providers[t.provider] + " · Choose a mailbox";
}
const mailboxTarget = m => ({ accountId: m.account_id, provider: m.provider });
const cadence = {
  manual: "On demand",
  hourly: "Every hour",
  daily: "Every 24 hours",
};
const reads = {
  any: "All messages",
  read: "Read messages",
  unread: "Unread messages",
};
const coverage = {
  synced: "Synced scope",
  partial: "Partial coverage",
  no_mailbox: "No eligible mailbox",
};
const statusText = {
  syncing: "Syncing",
  pending: "Sync pending",
  awaiting_key: "Needs review key",
  awaiting_access: "Awaiting access",
  paused: "Paused",
  idle: "Synced",
};
const roleNames = { owner: "Owner", admin: "Administrator", member: "Member" };
const featureNames = { publicSignup: "Public signup", multiTenant: "Organizations" };
const flagChoices = { default: "Deployment default", true: "Enabled", false: "Disabled" };
const inviteStatus = {
  pending: "Pending",
  consumed: "Used",
  revoked: "Revoked",
  expired: "Expired",
};
const invitePurpose = {
  bootstrap: "First administrator",
  instance: "Account invitation",
  legacy: "Workspace claim",
  org: "Organization invitation",
};
const escape = (value) =>
  String(value ?? "").replace(
    /[&<>"']/g,
    (c) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[
        c
      ],
  );
const icon = (id) =>
  `<svg class="icon" aria-hidden="true"><use href="/review/assets/icons.svg#${id}"></use></svg>`;
const title = (p) => pages[p][0],
  path = (p) => "/dashboard/" + (p === "overview" ? "" : p);
const link = (p, text, cls = "btn") =>
  `<a class="${cls}" href="${path(p)}" data-nav="${p}">${escape(text)}</a>`;
const button = (act, text, id = "", cls = "btn", disabled = false) =>
  `<button type="button" class="${cls}" data-act="${act}" data-id="${escape(id)}" ${disabled ? "disabled" : ""}>${escape(text)}</button>`;
const pill = (text, kind = "") =>
  `<span class="pill ${kind}">${escape(text)}</span>`;
const meta = (term, value) =>
  `<div><dt>${escape(term)}</dt><dd>${escape(value)}</dd></div>`;
const options = (values, current) =>
  Object.entries(values)
    .map(
      ([value, name]) =>
        `<option value="${escape(value)}" ${current === value ? "selected" : ""}>${escape(name)}</option>`,
    )
    .join("");
const check = (name, value, text, checked = false) =>
  `<label class="check"><input type="checkbox" name="${name}" value="${escape(value)}" ${checked ? "checked" : ""}>${escape(text)}</label>`;
const empty = (text) => `<p class="empty">${escape(text)}</p>`;
const mark = (p) =>
  `<span class="provider-mark ${p === "gmail" ? "google" : "outlook"}" aria-hidden="true">${p === "gmail" ? "M" : "O"}</span>`;
const heading = (name, copy = "", action = "") =>
  `<header class="heading"><div><h1>${escape(name)}</h1>${copy ? `<p>${escape(copy)}</p>` : ""}</div>${action}</header>`;
const section = (name, copy = "") =>
  `<div class="section-head"><div><h2>${escape(name)}</h2>${copy ? `<p>${escape(copy)}</p>` : ""}</div></div>`;
const row = (art, name, detail, aside = "") =>
  `<div class="row">${art}<div class="grow"><strong>${escape(name)}</strong><small>${escape(detail)}</small></div>${aside}</div>`;
const round = (id) => `<span class="round-icon">${icon(id)}</span>`;
// Every account-mode mutation that changes authorization or recovery repeats
// the sign-in password; the server never trusts a role the UI displayed.
const passwordField = (label = "Sign-in password") =>
  `<label>${escape(label)}<input type="password" name="current" autocomplete="current-password" required></label>`;
const canonical = (username) => String(username ?? "").trim().toLowerCase();
const recoveryModule = () => import("/review/recovery.js");
const keyringModule = () => import("/review/keyring.js");
const deviceKeyModule = () => import("/review/device-key.js");
let state,
  sample = false,
  page = fromPath(),
  busy = false,
  refreshNumber = 0,
  noticeTimer,
  opener,
  trigger,
  dialogSubmit,
  consent,
  accounts = false,
  session = null,
  orgId = null,
  kit = null,
  channel = null,
  lastProbe = 0;
// Per-view caches for account endpoints: undefined means not loaded yet, an
// object with `failed` holds the last error code, anything else is the data.
const data = {},
  loading = {},
  pending = {},
  kitUrls = [];
function fromPath() {
  const p = location.pathname.split("/")[2] || "overview";
  return Object.hasOwn(pages, p) ? p : "overview";
}
function format(time, dateOnly = false) {
  if (!time) return "No completed sync";
  return new Intl.DateTimeFormat(undefined, {
    timeZone: state?.profile.timezone ?? "UTC",
    ...(dateOnly
      ? { weekday: "long", month: "long", day: "numeric" }
      : { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }),
  }).format(new Date(time));
}
function tell(text) {
  $("notice").textContent = text;
  clearTimeout(noticeTimer);
  noticeTimer = setTimeout(() => {
    $("notice").textContent = "";
  }, 5500);
}
function syncFailureDetail(err) {
  const admin = session?.user?.role === "superadmin";
  const needsModel = err.code === "chat_model_unconfigured";
  const reviewFailed = err.code === "attention_model_unavailable";
  let detail = messages[err.code] ?? "Try syncing this mailbox again.";
  if (needsModel) detail = "Action Items needs a chat model to review incoming mail. " +
    (admin ? "Select one, then retry sync." : "Ask your superadmin to select one, then retry sync.");
  if (reviewFailed) detail = "The model couldn’t finish reviewing mail for Action Items. Retry sync. " +
    (admin ? "If it happens again, check the chat and second review models." : "If it happens again, ask your administrator to check the review models.");
  return detail;
}
function syncSettingsLink(code) {
  if (session?.user?.role !== "superadmin" || !["chat_model_unconfigured", "attention_model_unavailable"].includes(code)) return "";
  return link("inference-models", "Model selections", "notice-link");
}
function syncFailureNotice(mailbox, err) {
  const notice = $("notice");
  clearTimeout(noticeTimer);
  const detail = syncFailureDetail(err);
  notice.innerHTML = `<div class="sync-notice">
    <span class="notice-icon">${icon("mail")}</span>
    <div><strong>${escape(mailboxName(mailbox))} sync didn’t finish</strong><p>${escape(detail)}</p>
      ${syncSettingsLink(err.code)}</div>
    <button type="button" class="notice-dismiss" aria-label="Dismiss notification">${icon("x")}</button></div>`;
  notice.querySelector("button").onclick = () => notice.replaceChildren();
}
const messages = {
  invalid_application: "Enter an app name, select a mailbox and choose 1 to 365 days.",
  application_name_taken: "An app already uses that name. Choose another name.",
  application_scope_changed: "Mailbox access changed. Reopen the form to review the current mailboxes.",
  application_changed: "This app changed. Refresh Integrations before trying again.",
  invalid_webhook_url:
    "Enter a public HTTPS endpoint with no username, password, or fragment.",
  invalid_timezone: "Enter a valid time zone, such as America/Chicago.",
  folder_selection_changed:
    "Mailbox settings changed. Reopen the form to see the current scope.",
  owner_credential_required: "The owner credential did not match.",
  review_key_required:
    "Open Action Items to set up your encryption key before syncing.",
  review_grant_required:
    "Enable Microsoft 365 in Workspace settings to start reviewing mail.",
  owner_session_required: "Your session ended. Sign in again.",
  invalid_connection_name: "Enter a connection name of up to 64 characters.",
  connection_name_taken: "Choose a different name. Another connection already uses that one.",
  choose_mailbox: "Choose a connected mailbox and try again.",
  already_connected: "This mailbox is already connected. Sign in with another account.",
  gmail_desktop_unavailable: "Desktop sign-in is unavailable. Refresh Integrations and try again.",
  connection_in_progress: "Finish the current mailbox connection first.",
  invalid_history_start: "Choose today or an earlier date.",
  invalid_retention_days: "Enter a whole number from 1 to 36,500 or leave the field empty.",
  invalid_days: "Choose a lookback of 1 to 365 days.",
  invalid_name: "Enter a name of 1 to 80 characters.",
  workspace_unavailable:
    "The dashboard could not reach its local services. Try again.",
  mailbox_read_grant_unavailable:
    "The selected mailbox is no longer available. Refresh and choose a connected mailbox.",
  not_connected_or_sync_busy:
    "Check whether the mailbox is connected or already syncing, then try again.",
  reauthorize: "Reconnect the mailbox in Integrations, then retry sync.",
  work_sign_in_required:
    "Microsoft needs another sign-in step. Check with your organization before disconnecting. Disconnecting removes saved work reviews.",
  oauth_callback_timeout:
    "The sign-in window expired. Start the connection again.",
  invalid_workspace_request: "Refresh the dashboard and try again.",
  provider_sign_in_unavailable:
    "Add this provider’s OAuth app registration in the gateway’s providers.env file, then restart the dashboard.",
  oauth_consent_denied:
    "Mailbox consent was declined. You can start a new connection at any time.",
  invalid_credentials: "That username or password did not match.",
  account_session_required: "Your session ended. Sign in again.",
  signup_unavailable:
    "This account cannot be created. The username may be taken, or the invite is missing, expired, or already used.",
  invalid_password: "Use a password of 15 to 128 characters.",
  weak_password:
    "Choose a less common password that does not contain the username.",
  password_unchanged: "The new password must differ from the current one.",
  rate_limited: "Too many attempts. Wait a few minutes and try again.",
  invalid_recovery:
    "That recovery phrase or reset code did not work for this account.",
  recovery_changed:
    "Recovery settings changed since this form opened. Reopen it and try again.",
  recovery_required:
    "Replace the recovery phrase in Security before creating a review key.",
  recovery_method_required: "Choose at least one recovery method.",
  credentials_changed: "The password changed elsewhere. Sign in again.",
  invite_exists: "An invite already exists for that username.",
  invite_unavailable:
    "That invite is missing, expired, revoked, or already used. Ask for a new link.",
  invite_missing: "That invite no longer exists.",
  owner_required:
    "Keep at least one active owner or administrator in place before doing that.",
  primary_owner_required: "The primary deployment owner must stay active.",
  cannot_disable_self: "Another superadmin must disable your account.",
  invalid_billing_email: "Enter a valid billing email or clear the field.",
  invalid_provider_url: "Use an HTTP or HTTPS API base URL without credentials, a query string or a fragment.",
  invalid_provider_endpoint: "Check the selected protocol and API key. Keys must contain only visible ASCII characters without spaces.",
  invalid_provider_settings: "Check the model IDs and embedding dimensions.",
  inference_destination_changed: "The provider changed. Reopen Model selections before saving.",
  chat_model_unconfigured: "Select a chat model in Inference settings.",
  invalid_inference_profile: "Check the provider settings for this inference profile.",
  unknown_inference_profile: "Choose an inference profile configured for this deployment.",
  organization_unavailable: "This organization is not available.",
  forbidden: "You do not have permission to do that.",
  task_source_required: "Needs mailbox approval before it can run.",
  task_source_already_set: "Another mailbox already counts for this task.",
  task_source_missing:
    "This task no longer counts from one of your mailboxes.",
  task_changed: "The task changed. Reopen the form to approve its current version.",
  task_limit: "This scope already has the maximum number of tasks.",
  webhook_limit: "This scope already has the maximum number of webhooks.",
  already_member: "That person is already a member.",
  member_missing: "That member is no longer in this organization.",
  user_missing: "No active account has that username.",
  workspace_claimed: "This workspace was already claimed by an account.",
  workspace_managed: "This workspace is managed by an account.",
  invalid_passkey: "This passkey could not be verified. Try again or use your password.",
  passkey_unlock_unavailable: "Use your recovery phrase to open saved reviews.",
  passkey_unavailable: "Open Semality at its HTTPS hostname to use a passkey.",
  invalid_recovery_code: "Enter the reset code exactly as saved, starting with smr1_.",
  wrap_required: "Nothing to save: provide a new wrap.",
  invalid_recovery_wrap:
    "The recovery wrap does not match this key or recovery kit.",
  provider_web_client_unavailable:
    "This provider is not available for browser sign-in. Ask the operator to configure its web OAuth app.",
  invalid_oauth_app_registration:
    "Ask the operator to check the app registration and client secret for this provider.",
  oauth_registration_changed:
    "The Microsoft 365 directory or application changed. Ask the operator to restore the original registration before syncing.",
  inbox_unavailable:
    "Semality couldn’t find the provider’s Inbox. Check mailbox access and try again.",
  invalid_oauth_callback:
    "The mailbox sign-in could not be completed. Start the connection again.",
  invalid_version: "This changed since the form opened. Reopen it and try again.",
  invalid_role: "Choose a valid role.",
  invalid_username:
    "Usernames are 3 to 32 characters of lowercase letters, digits, dots, dashes, or underscores, starting with a letter or digit.",
  invalid_token: "That link is no longer valid.",
  invalid_digest: "The recovery proof was rejected. Reopen the form and try again.",
  invalid_session: "Your session ended. Sign in again.",
  signup_provisioning_unavailable:
    "Accounts cannot be provisioned right now. Try again later.",
  task_missing: "That task no longer exists.",
  account_unavailable: "That mailbox is no longer connected.",
  mailbox_scope_empty:
    "This mailbox has no folders selected. Configure its scope before approving it.",
  account_provider_mismatch: "That mailbox does not match the task's provider.",
  mailbox_read_grant_required:
    "This mailbox is not readable by Action Items. Reconnect it first.",
  private_mailbox_required: "Connect a private-review mailbox first.",
  invalid_review_key: "The review key was rejected. Try again.",
  indexed_gmail_required: "Connect an explicitly indexed Gmail inbox first.",
  invalid_report_definition: "Check the task name, prompts, time zone, and variables.",
  report_consent_required: "Approve the mailbox scope before saving.",
  report_scope_unavailable: "The task labels must be within the connected Gmail scope.",
  report_grant_changed: "The task’s mail access changed. Review its scope before opening or running a report.",
  report_source_changed: "A source changed since this report was prepared.",
  report_model_unavailable: "The report model is unavailable. Ask your superadmin to check the inference provider and model.",
  report_model_invalid: "The report model returned an unreadable result.",
  local_privacy_analysis_failed: "The local privacy check failed. Check the analyzer before retrying.",
  invalid_refresh_key: "Ask the operator to check the mailbox refresh key before retrying.",
  refresh_key_mismatch: "The mailbox refresh key has changed. Ask the operator to load the active key.",
  refresh_key_unavailable: "The mailbox credential could not be opened. Ask the operator to check the refresh key and backup.",
  report_deadline_exceeded: "The report run timed out.",
  report_worker_interrupted: "The report worker stopped before finishing this attempt.",
  report_attempt_defect: "The report could not finish processing its sources.",
  report_unavailable: "The report is unavailable.",
};
const errorText = (err) =>
  messages[err?.code] ?? err?.message ?? "The request could not finish. Try again.";
const failedText = (failed) => errorText({ code: failed.failed });
const retryButton = (key) =>
  `<div class="vspace">${button("retry-view", "Try again", key, "btn quiet")}</div>`;
async function api(part, body) {
  const response = await fetch("/api/workspace/" + part, {
    method: body === undefined ? "GET" : "POST",
    credentials: "same-origin",
    cache: "no-store",
    redirect: "error",
    headers:
      body === undefined
        ? {}
        : { "content-type": "application/json", "x-semality-workspace": "1" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = await response.json();
  if (!response.ok) {
    if (response.status === 401 && state && part !== "session") {
      if (accounts) loseSession("Your session ended. Sign in again.");
      else showGate();
    }
    const error = Error(
      messages[data.code] ??
        String(data.code ?? "Request failed").replaceAll("_", " "),
    );
    error.status = response.status;
    error.code = data.code;
    throw error;
  }
  return data;
}
const act = (action, fields = {}) => api("actions", { action, ...fields });
// Account-endpoint cache loader. Nothing here throws: a failure is recorded so
// the view can show the reason instead of controls built from stale data.
async function load(key, fetcher, repaint = false) {
  const user = session?.user?.id;
  const organization = key === "org" ? orgId : null;
  const pending = loading[key];
  if (pending && pending.user === user && pending.organization === organization) return;
  const request = loading[key] = { user, organization };
  const current = () => state && session?.user?.id === user && (key !== "org" || orgId === organization);
  try {
    const next = await fetcher();
    if (!current() || loading[key] !== request) return;
    const changed = JSON.stringify(next) !== JSON.stringify(data[key]);
    data[key] = next;
    if (
      key === "orgs" &&
      orgId &&
      !next.some((o) => o.id === orgId)
    ) {
      orgId = null;
      return paint();
    }
    if (changed || repaint) paint();
  } catch (err) {
    if (!current() || loading[key] !== request) return;
    handleError(err);
    data[key] = { failed: err.code ?? "request_failed" };
    paint();
  } finally {
    if (loading[key] === request) delete loading[key];
  }
}
function setMenu(open) {
  document.body.classList.toggle("menu-open", open);
  $("shade").hidden = !open;
  $("menu").setAttribute("aria-expanded", String(open));
  $("menu").setAttribute(
    "aria-label",
    open ? "Close navigation" : "Open navigation",
  );
  if (open) $("rail").querySelector('[aria-current="page"]')?.focus();
}
function navigate(p, push = true) {
  if ($("notice").querySelector(".sync-notice")) $("notice").replaceChildren();
  if (p !== "organizations") orgId = null;
  if (isInferencePage(p)) delete data.admin;
  if (p === "security" && page !== p) delete data.recovery;
  page = p;
  setMenu(false);
  if (push && location.pathname !== path(p)) history.pushState({}, "", path(p));
  paint();
  $("content").focus({ preventScroll: true });
  window.scrollTo(0, 0);
}
function identity(name, detail, arrow = "chevron-right") {
  const letters = name
    .trim()
    .split(/\s+/)
    .slice(0, 2)
    .map((w) => w[0])
    .join("")
    .toUpperCase();
  return `<span class="initial">${escape(letters)}</span><span class="who"><strong>${escape(name)}</strong><small>${escape(detail)}</small></span>${icon(arrow)}`;
}
function sidebar() {
  $("workspace-name").innerHTML = identity(
    state.profile.name,
    "Workspace settings",
    "chevron-down",
  );
  $("owner").innerHTML = identity(
    state.profile.display_name,
    accounts ? (session?.user?.username ?? "My account") : "My account",
  );
  const groups = [
    ["Workspace", ["overview", "review", "integrations"]],
    ["Automation", ["tasks", "webhooks"]],
    [
      "Preferences",
      accounts ? ["account", "security", "settings"] : ["account", "settings"],
    ],
  ];
  if (accounts && session?.multiTenant)
    groups.push(["Organizations", ["sharing", "organizations"]]);
  if (accounts && session?.user?.role === "superadmin")
    groups.push(["Instance", ["administration", "inference"]]);
  $("navigation").innerHTML = groups
    .map(
      ([group, list]) =>
        `<div class="nav-group">${group}</div>${list.map((p) => `<a class="nav-link" href="${path(p)}" data-nav="${p}" ${(p === page || (p === "inference" && page === "inference-models")) && (!orgId || p === "organizations") ? 'aria-current="page"' : ""}>${icon(pages[p][1])}${title(p)}</a>`).join("")}`,
    )
    .join("");
  const org = orgId && data.org && !data.org.failed ? data.org : null;
  const instance = !orgId && (isInferencePage(page) || page === "administration");
  $("crumb-scope").textContent = instance ? "Instance" : "Workspace";
  $("mode").hidden = instance || (!org && !sample);
  $("crumb").textContent = org ? org.name : title(page);
  $("mode").textContent = org ? "Organization" : sample ? "Fictional workspace" : "";
  $("mode").classList.toggle("fiction", sample);
  document.title = (org ? org.name : title(page)) + " · Semality";
  const multi = accounts && !!session?.multiTenant && !isInferencePage(page);
  $("org-chooser").hidden = !multi;
  if (!multi) return;
  if (data.orgs === undefined) void load("orgs", accountOrganizations);
  const list = Array.isArray(data.orgs) ? data.orgs : [];
  $("org-chooser").classList.toggle("org-selected", !!org && list.some(o => o.id === orgId));
  $("org-select").innerHTML =
    `<option value="">Personal</option>` +
    list
      .map(
        (o) =>
          `<option value="${escape(o.id)}"${o.id === orgId ? " selected" : ""}>${escape(o.name)} · ${escape(roleNames[o.role] ?? o.role)}</option>`,
      )
      .join("");
}
function overview() {
  const next = state.reviewAccounts.length
    ? "Open Action Items"
    : state.mailboxes.length
      ? "Set up Action Items"
      : "Connect a mailbox";
  const where = state.reviewAccounts.length
    ? "review"
    : state.mailboxes.length
      ? "settings"
      : "integrations";
  const stats = [
    ["integrations", "Connected mailboxes", state.mailboxes.length],
    ["tasks", "Enabled tasks", state.tasks.filter((t) => t.enabled).length],
    [
      "webhooks",
      "Active webhooks",
      state.hooks.filter((h) => h.enabled).length,
    ],
  ];
  const activities = [
    ...state.runs.map((r) => ({
      at: r.created_at,
      art: "list-checks",
      name: r.task_name,
      detail: runResult(r),
    })),
    ...state.deliveries.map((d) => ({
      at: d.created_at,
      art: "external-link",
      name: d.hook_name,
      detail: deliveryType(d.event) + " · " + deliveryLabel(d),
    })),
  ]
    .sort((a, b) => Date.parse(b.at) - Date.parse(a.at))
    .slice(0, 4);
  return (
    heading(
      "Workspace overview",
      "",
      `<span class="date">${escape(format(Date.now(), true))}</span>`,
    ) +
    `<article class="hero"><div><h2>Action Items</h2><p>${sample ? "Emails from the fictional studio mailbox that may need a reply, a decision, or a follow-up." : "Emails from your selected mailboxes that may need a reply, a decision, or a follow-up."}</p>${link(where, next + " →")}</div><div class="hero-art" aria-hidden="true"><i></i><i></i><i></i></div></article>
    <div class="stats">${stats.map(([p, name, count]) => `<a class="stat" href="${path(p)}" data-nav="${p}"><span class="stat-top">${name}${icon(pages[p][1])}</span><strong>${count}</strong></a>`).join("")}</div>
    <div class="columns"><section class="card"><div class="card-head"><h2>Recent activity</h2></div>${activities.length ? activities.map((a) => row(round(a.art), a.name, a.detail, `<small class="sub">${escape(format(a.at))}</small>`)).join("") : empty("Your task runs and webhook deliveries will appear here.")}</section>
    <section class="card"><div class="card-head"><h2>Mailboxes</h2>${link("integrations", "Manage", "btn quiet")}</div>${state.mailboxes.map((m) => row(mark(m.provider), mailboxName(m), m.messages + " " + (m.storage === "private" ? "encrypted review" : "indexed message") + (m.messages === 1 ? "" : "s"), syncPill(m))).join("") || empty("Connect a mailbox to start reviewing mail.")}</section></div>`
  );
}
function syncPill(m) {
  return pill(
    statusText[m.sync_state] ?? m.sync_state,
    ["pending", "awaiting_key", "awaiting_access"].includes(m.sync_state)
      ? "warn"
      : m.sync_state === "paused"
        ? "dim"
        : "",
  );
}
const eligibleMailboxes = () => state.mailboxes.filter(m => m.storage === "indexed" && m.sync_state !== "paused");
function applicationAccess() {
  const eligible = eligibleMailboxes();
  if (!eligible.length && !state.applications.length) return "";
  return `<section class="card vspace app-access"><div class="card-head"><h2>App access</h2>
    ${eligible.length ? button("app-new", "Add app") : ""}</div>
    <p>${eligible.length
      ? "Give each REST or MCP client its own credential. Changing folders or history removes that mailbox from all apps."
      : "Apps need an active, locally indexed mailbox. Private reviews stay private."}</p>
    ${state.applications.map(app => {
      const mailboxes = eligible.filter(m => app.accounts.includes(m.account_id)).map(mailboxName);
      const permission = app.read_messages ? "Search and read" : "Search only";
      const expiry = new Date(app.expires_at).toLocaleDateString(undefined, { dateStyle: "medium", timeZone: state.profile.timezone });
      return row(round("key-round"), app.name,
        [mailboxes.join(", ") || "No mailboxes", ...(mailboxes.length ? [permission] : []), (app.expired ? "Expired " : "Expires ") + expiry].join(" · "),
        `<div class="actions">${eligible.length ? button("app-edit", "Edit access", app.id) : ""}${button("app-revoke", "Revoke", app.id, "btn quiet")}</div>`);
    }).join("")}</section>`;
}
function integrations() {
  const add = `<button type="button" class="btn primary add-connection" data-act="connect">
    <span aria-hidden="true">+</span>Add connection</button>`;
  const hasMail = state.mailboxes.length > 0;
  const intro = heading("Integrations", sample ? "These mailbox connections use fictional messages."
    : hasMail ? "Choose the folders and history Semality can read for each mailbox." : "", hasMail ? add : "");
  if (!hasMail) return intro + `<section class="card mailbox-empty">
    <div class="hero-art" aria-hidden="true"><i></i><i></i><i></i></div>
    <h2>Connect your first mailbox</h2>
    <p>Add a Gmail or Outlook account to start reviewing mail. You can connect multiple accounts from either provider.</p>
    ${add}</section>` + applicationAccess();
  return intro + `<div class="provider-grid">${state.mailboxes.map(m => {
    const id = m.account_id, provider = providers[m.provider];
    const storage = m.storage === "private" ? "Private reviews" : "Indexed mailbox";
    const setup = m.sync_state !== "awaiting_access" && !state.reviewAccounts.includes(id);
    const detail = !m.name || m.name === provider ? "" : m.name === "Outlook" && m.provider !== "gmail"
      ? m.provider === "microsoft365" ? "Work or school" : "Personal" : provider;
    const historyStart = m.history_since
      ? new Date(m.history_since).toLocaleDateString(undefined, { dateStyle: "medium", timeZone: "UTC" })
      : "All available history";
    return `<article class="card mailbox-card" aria-labelledby="connection-${id}">
      <header class="mailbox-header">${mark(m.provider)}
        <h2 id="connection-${id}">${escape(mailboxName(m))}</h2>
        ${syncPill(m)}
        <p>${detail ? detail + " · " : ""}${storage}${setup ? link("settings", "Set up Action Items", "setup-review") : ""}</p>
      </header>
      <dl class="mailbox-facts">
        ${meta("Saved items", m.messages.toLocaleString())}
        ${meta(m.retention_days ? "Rolling history" : "History starts", m.retention_days ? `${m.retention_days} UTC day${m.retention_days === 1 ? "" : "s"} · since ${historyStart}` : historyStart)}
        ${meta("Last full sync", format(m.synced_at))}
      </dl>
      <div class="actions">
        ${m.sync_state === "awaiting_access" ? link("settings", "Set up Action Items", "btn primary") : button("sync", "Sync now", id, "btn primary", m.sync_state === "syncing")}
        ${button("scope", "Configure", id)}
        ${m.storage === "indexed" ? button("private", "Switch to private reviews", id, "btn quiet") : ""}
        ${button("disconnect", "Disconnect", id, "btn quiet")}
      </div>${m.last_sync_error
        ? `<p class="error">Previous sync failed. ${escape(syncFailureDetail({code:m.last_sync_error}))} ${syncSettingsLink(m.last_sync_error)}</p>` : ""}</article>`;
  }).join("")}</div>` + applicationAccess();
}
function runResult(r) {
  return r.coverage === "no_mailbox"
    ? "No eligible mailbox"
    : r.matches +
        " " +
        (r.matches === 1 ? "match" : "matches") +
        " · " +
        coverage[r.coverage];
}
function tasks() {
  return (
    (state.reports ? reportsView() + section("Message counts") : "") +
    (state.reports
      ? `<div class="section-head"><div><p>Count messages by mailbox, read status, and date range.</p></div>${button("task-new", "Create count task")}</div>`
      :
    heading(
      "Custom tasks",
      "Count messages by mailbox, read status, and date range.",
      button("task-new", "Create task", "", "btn primary"),
    )) +
    `<section class="card list-card">${
      state.tasks
        .map((t) =>
          row(
            round("list-checks"),
            t.name,
            reads[t.read_filter] +
              " · " +
              taskMailbox(t) +
              " · Last " +
              t.days +
              " days",
            pill(
              t.enabled ? cadence[t.cadence] : "Paused",
              t.enabled ? "" : "dim",
            ) +
              `<div class="actions">${button("run", "Run now", t.id, "btn", !t.enabled)}${button("task-edit", "Edit", t.id, "btn quiet")}</div>`,
          ),
        )
        .join("") ||
      empty("Create a task to count messages on demand or on a schedule.")
    }</section>` +
    section(
      "Run history",
      state.runs.length === 50 ? "Showing the latest 50 runs." : "",
    ) +
    `<section class="card list-card">${state.runs.map((r) => row(round("list-todo"), r.task_name, (r.trigger === "manual" ? "On demand" : "Scheduled") + " · " + format(r.created_at), pill(runResult(r), r.coverage === "synced" ? "" : "warn"))).join("") || empty("Completed runs will appear here with their message count and coverage.")}</section>`
  );
}
const reportStates = {
  queued: "Queued", running: "Running", complete: "Complete", partial: "Partial", failed: "Failed",
};
const reportReasons = {
  semantic_query_redacted: "Redaction removed the search terms. Add a product, reference or topic.",
  semantic_index_unavailable: "Semantic search unavailable",
  semantic_index_partial: "Some messages are still missing embeddings",
  history_start_limit: "The mailbox import starts after the requested lookback",
  import_in_progress: "The first import is still running",
  stale_checkpoint: "The last sync falls short of the requested end time",
  messages_unavailable: "Some messages could not be imported",
  candidate_limit: "Some search results fell outside the reading limit",
  attachment_evidence_unavailable: "Some amounts only appear in attachments",
  evidence_clipped: "Some messages exceeded the reading limit",
  unverified_evidence: "Some suggested details lacked verifiable evidence",
  conflicting_updates: "Matching updates disagree",
};
function reportsView() {
  const { mailboxes, tasks, runs } = state.reports;
  return heading("Tasks", "", button("report-new", "New task", "", "btn primary", !mailboxes.length)) +
    (!mailboxes.length ? empty("Connect an explicitly indexed Gmail inbox to create a report task.") : "") +
    tasks.map((task) => {
      const history = runs.filter((run) => run.task_id === task.id);
      const latest = history[0];
      const complete = history.find((run) => run.state === "complete" && run.saved);
      const taskStatus = !task.grantActive ? "Access needs review" : !task.enabled ? "Paused" :
        task.nextAt ? "Next run " + format(task.nextAt) : "On demand";
      const historyRow = (run) => row(round("list-todo"), reportStates[run.state],
        (run.trigger === "manual" ? "On demand" : "Scheduled") + " · " + format(run.occurrence) +
          (run.error_code ? " · " + (messages[run.error_code] ?? run.error_code.replaceAll("_", " ")) : ""),
        run.saved && task.grantActive ? button("report-open", "Open report", run.id, "btn quiet") : "");
      return `<section class="card vspace"><div class="card-head"><div><h2>${escape(task.name)}</h2><p>${escape(mailboxById(task.accountId)?.name || "Disconnected mailbox")} · ${escape(taskStatus)}</p></div>
        <div class="actions">${button("report-run", "Run once", task.id, "btn", !task.enabled || !task.grantActive)}
        ${button("report-edit", "Edit", task.id, "btn quiet", !mailboxes.length)}</div></div>
        ${complete && latest?.id !== complete.id && task.grantActive ? `<p class="hint">Last complete report · ${escape(format(complete.occurrence))} ${button("report-open", "Open last complete", complete.id, "btn quiet")}</p>` : ""}
        ${history.map(historyRow).join("") || empty("Run history will appear here.")}</section>`;
    }).join("");
}

function editReportTask(task, weekly) {
  const { template, mailboxes } = state.reports;
  if (!mailboxes.length) return;
  const mailbox = task ? mailboxes.find(m => m.id === task.accountId) : state.reports.mailbox;
  const choices = Object.fromEntries(mailboxes.map(m => [m.id, mailboxById(m.id)?.name || "Indexed Gmail"]));
  const draft = task ?? (weekly ? template : {});
  const steps = draft.steps ?? [""];
  const schedule = draft.schedule ?? { weekday: 1, time: "08:00" };
  const variable = (which) => `<label>Insert variable<select data-report-variable="${which}">
    <option value="">Choose a variable</option>
    <option value="{{ run.week.monday }}">Week start</option><option value="{{ run.week.sunday }}">Week end</option>
    <option value="{{ run.date }}">Run date</option>${which === 2 ? '<option value="{{ steps.find_bills.output.bills }}">Bills found in step 1</option>' : ""}
    </select></label>`;
  modalForm(task ? "Edit report task" : weekly ? "Weekly bills" : "Blank report task",
    `<label>Task name<input name="name" required maxlength="80" value="${escape(draft.name)}"></label>
    <label>Indexed Gmail mailbox<select name="accountId" required>
      ${mailbox ? "" : '<option value="">Choose a mailbox</option>'}${options(choices, mailbox?.id)}</select></label>
    <label>Gmail labels<input name="folders" value="${escape(draft.folders?.join(", "))}" placeholder="${escape(mailbox?.folders?.join(", ") || "All eligible labels")}"></label>
    <p class="hint">Leave the label field blank to use the connection’s current selection. Enter Gmail label IDs separated by commas to narrow access.</p>
    <div class="form-grid two"><label>Timezone<input name="timezone" required value="${escape(draft.timezone || state.profile.timezone)}"></label>
    <label>Mail history days<input name="days" type="number" min="1" max="60" required value="${draft.days ?? 60}"></label></div>
    <label>Schedule<select name="repeat"><option value="manual">On demand</option>
    <option value="weekly" ${draft.schedule ? "selected" : ""}>Weekly</option></select></label>
    <div class="form-grid two" data-report-schedule ${draft.schedule ? "" : "hidden"}>
      <label>Day<select name="weekday">${options({ 1:"Monday",2:"Tuesday",3:"Wednesday",4:"Thursday",5:"Friday",6:"Saturday",7:"Sunday" }, String(schedule.weekday))}</select></label>
      <label>Local time<input name="time" type="time" required value="${escape(schedule.time)}"></label></div>
    <label>Step 1 · Find bills<textarea name="first" required rows="4" maxlength="2400">${escape(steps[0])}</textarea></label>${variable(1)}
    <div class="form-grid" data-report-second ${steps[1] ? "" : "hidden"}>
    <label>Step 2 · Check payment updates<textarea name="second" rows="4" maxlength="2400">${escape(steps[1])}</textarea></label>${variable(2)}</div>
    ${button("report-step", steps[1] ? "Remove step 2" : "Add check for updates")}
    ${check("enabled", "yes", "Task enabled", draft.enabled ?? true)}
    ${check("authorized", "yes", "Allow this task to search the selected Gmail labels and history", false)}
    <div class="actions">${button("report-preview", "Preview")}${task?.grantActive ? button("report-revoke", "Withdraw mail access", task.id, "btn quiet") : ""}
    ${task ? button("report-delete", "Delete task", task.id, "btn danger") : ""}</div>
    <div data-report-preview aria-live="polite"></div>`,
    async (form) => {
      await act("report.save", { ...(task && { id: task.id }), ...reportFormFields(form) });
      return "Report task saved.";
    }, "Save task");
  const editor = $("editor");
  editor.oninput = event => {
    if (["accountId", "folders"].includes(event.target.name)) {
      editor.elements.authorized.checked = false;
      editor.querySelector("[data-report-preview]").replaceChildren();
    }
  };
  editor.onchange = (event) => {
    const input = event.target;
    if (input.name === "accountId") {
      editor.elements.folders.value = "";
      editor.elements.folders.placeholder = mailboxes.find(m => m.id === input.value)?.folders?.join(", ") || "All eligible labels";
    }
    if (input.name === "repeat")
      editor.querySelector("[data-report-schedule]").hidden = input.value !== "weekly";
    if (input.dataset.reportVariable && input.value) {
      const target = editor.elements[input.dataset.reportVariable === "1" ? "first" : "second"];
      target.setRangeText(input.value, target.selectionStart, target.selectionEnd, "end");
      target.focus();
      input.value = "";
    }
  };
}
function reportFormFields(form) {
  const first = form.get("first");
  const second = form.get("second");
  const folders = String(form.get("folders")).split(",").map((label) => label.trim()).filter(Boolean);
  return {
    authorized: form.has("authorized"),
    definition: {
      name: form.get("name"),
      accountId: form.get("accountId"),
      folders: folders.length ? folders : null,
      timezone: form.get("timezone"),
      days: Number(form.get("days")),
      enabled: form.has("enabled"),
      schedule: form.get("repeat") === "weekly" ? { weekday: Number(form.get("weekday")), time: form.get("time") } : null,
      steps: second?.trim() ? [first, second] : [first],
    },
  };
}
function paintOpenedReport(run, report) {
  const cite = (source) => `<blockquote>${escape(source.quote)}<footer>${escape(source.subject)} · ${escape(format(source.receivedAt))}
    ${button("report-original", "Open original", [run.task_id, run.id, source.id].join("/"), "btn quiet")}</footer></blockquote>`;
  const rows = report.bills.map((bill) => `<div class="report-bill"><h3>${escape(bill.biller)} · ${escape(bill.amount)}</h3>
    <p>${escape(bill.due)} ${bill.reference ? " · " + escape(bill.reference) : ""} · ${escape(bill.status)}</p>
    ${cite(bill.notice)}${bill.update ? cite(bill.update) : report.checkedUpdates && bill.status !== "paid"
      ? '<p class="hint">No matching payment confirmation found in the mail checked.</p>' : ""}
    ${bill.conflict ? cite(bill.conflict) : ""}</div>`).join("");
  modal("Weekly report", `<p>${escape(report.calendar.week.monday)} through ${escape(report.calendar.week.sunday)} · ${escape(report.calendar.timezone)}</p>
    <dl class="meta">${meta("Search mode", report.coverage?.effectiveMode ?? "Unavailable")}
      ${meta("Import starts", report.coverage?.historyStart ? format(report.coverage.historyStart) : "All available history")}
      ${meta("Last sync", report.coverage?.asOf ? format(report.coverage.asOf) : "Pending")}
      ${meta("Missing embeddings", report.coverage?.missingEmbeddings ?? "Unknown")}</dl>
    ${report.reasons.length ? `<ul class="report-gaps">${report.reasons.map((reason) => `<li>${escape(reportReasons[reason] ?? reason)}</li>`).join("")}</ul>` : ""}
    ${rows || empty(report.reasons.length ? "No matching bills were verified in the mail checked so far." : "No matching bills found in the mail checked.")}
    <div class="actions dialog-actions">${button("dismiss", "Close")}</div>`);
}
async function openReport(run) {
  const workspace = state.workspace;
  const user = session.user.id;
  const { vaultLockGeneration } = await import("/review/portable-vault.js");
  const generation = vaultLockGeneration();
  let profile = await accountReviewKey();
  if (!profile.key) throw Error("Set up your review key before opening a saved report.");
  const show = async (key, generation) => {
    if (generation !== vaultLockGeneration()) return;
    const sealed = await act("report.open", { id: run.id, taskId: run.task_id });
    let hybrid;
    try {
      if (/^srev2a?\./.test(sealed.envelope)) {
        const { managedHybrid } = await import("/review/hybrid.js");
        hybrid = await managedHybrid(profile, key, accountCall);
      }
      const report = await openTaskReport({ ...profile, keyId: profile.key.keyId, key, hybrid }, sealed);
      if (generation === vaultLockGeneration() && state?.workspace === workspace && session?.user?.id === user) paintOpenedReport(run, report);
    } finally {
      hybrid?.clear();
    }
  };
  const saved = profile.passwordUnlock
    ? await (await import("/review/portable-vault.js")).openLegacyRecipient(profile)
    : await rememberedKey(profile);
  if (saved) return show(saved,generation);
  const canUsePasskey = supportsPasskeys() && profile.unlockPasskeys?.length;
  const openWithPasskey = async () => {
    const current = () => generation === vaultLockGeneration() && state?.workspace === workspace && session?.user?.id === user;
    const save = await beginKeySave(current);
    const key = await unlockWithPasskey(profile, current);
    if (!current()) return;
    if (!profile.portable) await save(profile, key);
    await show(key,generation);
  };
  if (profile.passwordUnlock) {
    modalForm("Unlock saved report",
      '<label>Account password<input name="password" required type="password" autocomplete="current-password"></label>' +
      (canUsePasskey ? '<button class="btn" type="button" id="report-passkey">Unlock with a passkey</button>' : ''),
      async (form) => {
        await unlockWithPassword(form.get("password"));
        profile = await accountReviewKey();
        const key = await (await import("/review/portable-vault.js")).openLegacyRecipient(profile);
        if (!key) throw Error("The review key changed. Reopen this report.");
        await show(key,generation);
        return "";
      }, "Unlock");
    $("report-passkey")?.addEventListener("click", async (event) => {
      const button = event.currentTarget;
      button.disabled = true;
      try { await openWithPasskey(); }
      catch { $("dialog-error").textContent = "Could not unlock with this passkey. Try again or enter your password."; }
      finally { button.disabled = false; }
    });
    return;
  }
  if (canUsePasskey) {
    try { await openWithPasskey(); return; }
    catch { /* The legacy recipient can also open with its backup. */ }
  }
  modalForm("Unlock saved report",
    `<label>${profile.recoveryWrap ? "Recovery phrase" : "Review passphrase"}<input name="secret" required type="password" autocomplete="off"></label>`,
    async (form) => {
      const secret = String(form.get("secret"));
      const { key } = profile.recoveryWrap
        ? await restoreKey(profile, secret, session.user.username)
        : await unlockKey(profile, secret);
      await show(key,generation);
      return "";
    }, "Unlock");
}
function deliveryType(type) {
  return type === "webhook.test" ? "Test event" : "Task completed";
}
function deliveryLabel(d) {
  return (
    {
      queued: "Queued",
      sending: "Sending",
      delivered: "Delivered",
      failed: "Failed",
    }[d.state] + (d.http_status ? " · HTTP " + d.http_status : "")
  );
}
function webhooks() {
  return (
    heading(
      "Webhooks",
      sample
        ? "Sample events are delivered to a receiver inside this dashboard."
        : "Send a signed event to an HTTPS endpoint when a task completes.",
      button("hook-new", "Add webhook", "", "btn primary"),
    ) +
    `<section class="card list-card">${
      state.hooks
        .map((h) =>
          row(
            round("external-link"),
            h.name,
            h.host,
            pill(h.enabled ? "Active" : "Paused", h.enabled ? "" : "dim") +
              `<div class="actions">${button("test", "Send test", h.id, "btn", !h.enabled)}${button("hook-edit", "Edit", h.id, "btn quiet")}</div>`,
          ),
        )
        .join("") || empty("Add an endpoint to receive task completion events.")
    }</section>` +
    section(
      "Delivery history",
      state.deliveries.length === 50 ? "Showing the latest 50 deliveries." : "",
    ) +
    `<section class="card list-card">${
      state.deliveries
        .map((d) =>
          row(
            round("mail"),
            d.hook_name,
            deliveryType(d.event) +
              " · " +
              format(d.created_at) +
              " · " +
              d.attempts +
              " " +
              (d.attempts === 1 ? "attempt" : "attempts"),
            pill(
              deliveryLabel(d),
              d.state === "failed"
                ? "bad"
                : d.state === "delivered"
                  ? ""
                  : "warn",
            ) +
              (d.state === "failed"
                ? button("retry", "Retry delivery", d.id)
                : ""),
          ),
        )
        .join("") ||
      empty("Send a test or run a task to see delivery status here.")
    }</section>`
  );
}
const billingCard = (email, action) =>
  `<section class="card vspace"><div class="card-head"><h2>Billing contact</h2>${button(action, "Edit billing contact")}</div><p>${escape(email || "No billing contact set.")}</p></section>`;
function account() {
  if (accounts && !data.billing) void load("billing", accountBilling);
  return (
    heading("My account") +
    `<div class="forms"><section class="card"><h2>Profile</h2><form data-form="account" class="form-grid">
    <label>Display name<input required maxlength="80" name="name" autocomplete="name" value="${escape(state.profile.display_name)}"></label>
    <label>Time zone<input required name="timezone" list="timezones" value="${escape(state.profile.timezone)}"></label>
    <datalist id="timezones">${Intl.supportedValuesOf("timeZone")
      .map((z) => `<option value="${escape(z)}">`)
      .join("")}</datalist>
    <div><button class="btn primary">Save profile</button></div></form><semality-appearance></semality-appearance></section><section class="card"><h2>Current session</h2><p class="vspace">Signing out closes Action Items and clears drafts in this tab.</p>
    <div class="vspace">${button("signout", "Sign out")}</div></section></div>` +
    (accounts && data.billing
      ? data.billing.failed ? retryButton("billing") : billingCard(data.billing.email, "account-billing")
      : "")
  );
}
const phraseField = (name = "phrase") =>
  `<input type="password" name="${name}" data-recovery-phrase autocomplete="off" autocapitalize="none" spellcheck="false" data-bwignore="true" data-1p-ignore="true" required>`;
const phraseInput = `<label>Backup recovery phrase${phraseField()}</label>`;
async function setupPasskey(knownPhrase, existingId, prepared) {
  let profile = await accountReviewKey();
  const username = session.user.username;
  const canLink = profile.passwordUnlock || !!profile.recoveryWrap ||
    (!profile.key && (!!knownPhrase || (await accountRecovery()).phraseResetAvailable));
  const needsPhrase = canLink && !knownPhrase && !profile.passwordUnlock;
  const linkHelp = '<p>Enter your backup phrase to link Action Items to your passkey. If your passkey only supports sign-in, you can choose to remember reviews in this browser.</p>';
  async function openReviewKey(phrase, password) {
    const device = await deviceKeyModule();
    if (!profile.key) {
      // Keep the committed recipient for retries. Linking decides whether to
      // save it locally after the authenticator has reported its capabilities.
      const enrolled = await device.enrollKey(profile, phrase, username,
        body => accountCall("/v1/review/key", body), { remember: false });
      profile = enrolled.profile;
      profile = await accountReviewKey();
    }
    if (profile.portable) return prepareVaultPasskey(profile, username, {phrase, password});
    try {
      return {jwk:await device.recoverPrivateKey(profile, phrase, username)};
    } catch {
      throw Error("That phrase could not open your review key. Check your backup phrase and try again.");
    }
  }
  async function finishLink(id, key, save) {
    const previous = dialogSubmit;
    const { browserKey, linked } = await enablePasskeyUnlock(id, profile, key.jwk, key.wrap ? key : null);
    delete data.recovery;
    clearReview();
    if (profile.portable) {
      return linked ? "Passkey ready for sign-in and review unlock."
        : "Passkey saved for sign-in only. Use your account password to open saved reviews.";
    }
    if (linked) {
      try {
        if (dialogSubmit === previous && $("modal").open) await save(profile, browserKey);
      } catch (err) {
        if (err.name !== "AbortError") throw err;
        return "Passkey linked. Action Items is still locked.";
      }
      return "Passkey ready for sign-in and review unlock.";
    }
    if (await rememberedKey(profile))
      return "Passkey saved for sign-in only. This browser already remembers your review key.";
    if (dialogSubmit !== previous || !$("modal").open) return;
    confirmAction("Remember reviews in this browser?",
      "Your passkey can sign you in here. This browser can remember the review key you just opened, so reviews open after either passkey or password sign-in. Lock Action Items or clear site data to forget the key.",
      "Remember this browser", async () => {
        if (!await save(profile, browserKey))
          throw Error("This browser could not save the review key. Open Action Items with your backup phrase for this visit.");
        clearReview();
        return "Reviews unlocked in this browser. Your passkey is set up for sign-in only.";
      }, false);
  }
  if (existingId) {
    const form = profile.passwordUnlock ? passwordForm : modalForm;
    const help = profile.passwordUnlock ? "<p>Confirm your account password to link your saved reviews to this passkey.</p>" : linkHelp + phraseInput;
    form("Enable review unlock", help, async fields => {
      const save = await beginKeySave(() => $("modal").open && session?.user?.username === username);
      const key = await openReviewKey(fields.get("phrase"), fields.get("current"));
      return finishLink(existingId, key, save);
    }, "Enable review unlock");
    return;
  }
  const ask = prepared ? modalForm : passwordForm;
  const help = needsPhrase ? linkHelp + phraseInput + check("signInOnly", "yes", "Use this passkey for sign-in only")
    : canLink ? "<p>Use your device screen lock to sign in and unlock Action Items.</p>"
    : "<p>This passkey will sign you in. Set up recovery for your review key in Security to enable review unlock.</p>";
  ask("Add a passkey", help + (canLink && !needsPhrase ? check("signInOnly", "yes", "Use this passkey for sign-in only") : ""), async fields => {
    const editor = $("editor");
    const save = await beginKeySave(() => $("modal").open && session?.user?.username === username);
    const key = canLink && !fields.has("signInOnly") ? await openReviewKey(knownPhrase || fields.get("phrase"), fields.get("current")) : null;
    // Never replay signup options. A cancelled authenticator or an uncertain
    // finish response also requires a fresh password-confirmed challenge.
    const initial = prepared;
    prepared = undefined;
    let id;
    try {
      if (initial && Date.now() >= initial.expiresAt)
        throw Error("Passkey setup expired. Confirm your password to try again.");
      id = await registerPasskey(initial?.options ?? await registrationOptions(fields.get("current")));
    } catch (err) {
      if ($("modal").open && $("editor") === editor) {
        if (initial) editor.querySelector(".form-grid").insertAdjacentHTML("beforeend", passwordField());
        editor.elements.current.value = "";
        editor.elements.current.focus();
      }
      // The ceremony can expire while the account session is still valid.
      if (err.code === "invalid_passkey" || err.code === "invalid_credentials")
        throw Error(errorText(err));
      throw err;
    }
    delete data.recovery;
    if (key) {
      try {
        return await finishLink(id, key, save);
      } catch (err) {
        if (err.name === "NotSupportedError") return "Passkey saved for sign-in only. This passkey provider could not unlock reviews on this device.";
        return "Passkey saved for sign-in only. To finish linking Action Items, choose Enable review unlock in Security.";
      }
    }
    return "Passkey saved for sign-in. You can set up review unlock in Security.";
  }, "Create passkey");
  if (needsPhrase) {
    const { signInOnly, phrase } = $("editor").elements;
    signInOnly.addEventListener("change", () => { phrase.disabled = signInOnly.checked; });
  }
}
async function securityStatus() {
  const recovery = await accountRecovery();
  if (!recovery.hasReviewKey) return recovery;
  // The five-second status poll only needs the local key's address, not its encrypted contents.
  if (recovery.hybridAvailable) {
    const {unlockedVaultKey} = await import("/review/portable-vault.js");
    return {...recovery, vaultOpen:!!await unlockedVaultKey(session.user.username)};
  }
  const previous = data.recovery;
  let keyRef = previous?.keyRef;
  if (keyRef?.key.keyId !== recovery.reviewKeyId || previous?.wrapVersion !== recovery.wrapVersion)
    keyRef = null;
  if (!keyRef) {
    try {
      const { tenant, recipient, key } = await accountReviewKey();
      if (!key) return recovery;
      keyRef = { tenant, recipient, key: { keyId: key.keyId } };
    } catch (err) {
      if (err.status === 401) throw err;
      return recovery;
    }
  }
  return { ...recovery, keyRef, browserRemembered: !!await rememberedKey(keyRef) };
}
function security() {
  const base = heading(
    "Security",
    "Manage passkeys, your password and your backup recovery phrase.",
  );
  if (!accounts)
    return (
      base +
      empty(
        "Account security is available only when this dashboard runs with user accounts.",
      )
    );
  const r = data.recovery;
  if (!r || r.failed) {
    if (!r) void load("recovery", securityStatus);
    return (
      base +
      empty(r ? failedText(r) : "Loading…") +
      (r ? retryButton("recovery") : "")
    );
  }
  const keyState = r.opaqueEnrolled && r.hasReviewKey && !r.needsRecipientTransfer && !r.needsVaultRecovery ? ["Password unlock", ""] : !r.hasReviewKey
    ? ["No key yet", "dim"]
    : r.reviewKeyRecoverable
      ? ["Recoverable", ""]
      : ["Locked", "warn"];
  const keyCopy = r.needsVaultRecovery ? "Use your backup recovery phrase to restore password access to saved reviews." : r.opaqueEnrolled && !r.needsRecipientTransfer ? "Your account password opens reviews on your devices. Keep a recovery phrase as a backup if you lose your password." : !r.hasReviewKey
    ? "Open Action Items with your recovery phrase to set up your saved-review key."
    : r.reviewKeyRecoverable
      ? "Use your recovery phrase to unlock saved reviews in a new browser. This browser can remember your key."
      : "Your original review passphrase opens this older key. Rotate your recovery phrase to link it to saved reviews.";
  const passkeysAvailable = supportsPasskeys();
  const browserStatus = r.hybridAvailable ? (r.vaultOpen ? "Review vault unlocked for this session" : "Review vault locked") : r.browserRemembered
    ? "This browser remembers your review key"
    : r.browserRemembered === false ? "No review key saved in this browser" : "Could not check this browser’s review key";
  return (
    base +
    (r.needsVaultRecovery ? `<section class="card"><h2>Restore saved reviews</h2><p>Use your backup phrase once to reconnect your saved reviews after resetting your password.</p>${button("restore-vault","Restore reviews")}</section>` : "") +
    (r.needsRecipientTransfer ? `<section class="card"><h2>Transfer existing reviews</h2><p>Open your original review key once to link it to your account password.</p>${button("transfer-reviews","Transfer reviews")}</section>` : "") +
    (!r.opaqueEnrolled ? `<section class="card"><h2>Review unlock</h2><p>${r.phraseResetAvailable ? "Choose a new account password and enter your backup phrase once to bring existing reviews with you." : "Set up a new backup phrase in the recovery kit. Then enable one-password sign-in to transfer existing reviews."}</p>${r.phraseResetAvailable ? button("adopt-vault","Enable one-password sign-in") : ""}</section>` : "") +
    `<div class="forms">${passkeysAvailable || r.hasReviewKey ? `<section class="card"><h2>${passkeysAvailable ? "Passkeys" : "Review access"}</h2>
      ${r.hasReviewKey ? `<div class="row"><div class="grow"><strong>${browserStatus}</strong>
        ${r.browserRemembered ? "<small>Reviews open after passkey or password sign-in.</small>" : ""}</div>
        ${r.browserRemembered || r.vaultOpen ? link("review", "Open Action Items") : ""}</div>` : ""}
      ${passkeysAvailable ? `
      ${(r.passkeys ?? []).map(k => `<div class="row"><div class="grow"><strong>Passkey added ${escape(format(k.created))}</strong>
      <small>${k.key_id ? "Sign-in and review unlock" : "Sign-in only"}</small></div><div class="actions">
      ${!k.key_id && (r.hybridAvailable || r.reviewKeyRecoverable) ? button("passkey-enable",r.browserRemembered || r.vaultOpen ? "Link passkey to reviews" : "Enable review unlock",k.id,"btn quiet") : ""}
      ${button("passkey-remove","Remove",k.id,"btn quiet")}</div></div>`).join("")}
      ${button("passkey-add","Add a passkey","","btn primary")}` : ""}</section>` : ""}
    <section class="card"><h2>Sign-in password</h2><form data-form="password" class="form-grid">
    <label>Current password<input type="password" name="current" autocomplete="current-password" required></label>
    <label>New password<input type="password" name="password" autocomplete="new-password" required minlength="15"></label>
    <label>Confirm new password<input type="password" name="confirm" autocomplete="new-password" required minlength="15"></label>
    <div><button class="btn primary">Change password</button></div></form><p class="hint vspace">Changing it ends every session, including this one.</p></section>
    <section class="card"><div class="card-head"><h2>Recovery kit</h2>${pill("Kit version " + r.kitVersion, "dim")}</div>
    <div class="kit-status"><div><span>Recovery phrase can reset the password</span>${r.phraseResetAvailable ? pill("Ready") : pill("Used · rotate the phrase", "warn")}</div>
    <div><span>Reset code can reset the password</span>${r.passwordCodeAvailable ? pill("Ready") : pill("Not set", "dim")}</div>
    <div><span>Saved reviews key</span>${pill(...keyState)}</div></div>
    <p class="hint">${escape(keyCopy)}</p>
    <div class="actions vspace">${button("recovery-phrase", "Rotate recovery phrase")}${button("recovery-code", "Replace reset code", "", "btn quiet")}${r.hybridAvailable ? button("protect-history","Upgrade saved review encryption","","btn quiet") : ""}${r.hasReviewKey && r.reviewKeyRecoverable ? button("restore-reviews", "Restore saved reviews", "", "btn quiet") + button("retire-review-passphrase", "Retire old review passphrase", "", "btn quiet") : ""}</div>
    <p class="note">${r.opaqueEnrolled ? "Keep your backup phrase offline in case you lose your account password." : "Keep your recovery phrase offline. You’ll need it if you lose access to every browser that remembers your key."}</p></section></div>`
  );
}
function sharing() {
  const base = heading(
    "Shared access",
    "Mailboxes you let an organization count. Members see only counts and coverage, never message content.",
  );
  if (!accounts || !session.multiTenant)
    return base + empty("Organizations are not enabled for this account.");
  const list = data.shared;
  if (!list || list.failed) {
    if (!list) void load("shared", accountSharing);
    return (
      base +
      empty(list ? failedText(list) : "Loading…") +
      (list ? retryButton("shared") : "")
    );
  }
  return (
    base +
    `<section class="card list-card">${list.map((s) => row(mark(mailboxById(s.accountId)?.provider ?? s.provider), s.taskName, s.orgName + " · " + (mailboxById(s.accountId)?.name || providers[s.provider]), button("sharing-stop", "Stop sharing", s.orgId + "/" + s.taskId, "btn quiet"))).join("") || empty("No mailbox data is shared with any organization.")}</section>`
  );
}
function organizations() {
  if (orgId) return orgView();
  const base = heading(
    "Organizations",
    "Organizations count mail from one approved mailbox per task. They never see message content.",
  );
  if (!accounts || !session.multiTenant)
    return base + empty("Organizations are not enabled for this account.");
  const list = data.orgs;
  if (!list || list.failed) {
    if (!list) void load("orgs", accountOrganizations);
    return (
      base +
      empty(list ? failedText(list) : "Loading…") +
      (list ? retryButton("orgs") : "")
    );
  }
  return (
    base +
    `<section class="card list-card">${list.map((o) => row(round("layers-3"), o.name, "You are " + (o.role === "owner" ? "the owner" : o.role === "admin" ? "an administrator" : "a member"), button("org-open", "Open", o.id))).join("") || empty("You are not a member of any organization. An administrator sends an invite link to join.")}</section>`
  );
}
function orgView() {
  const c = data.org;
  if (!c || c.failed) {
    if (!c) void load("org", () => organizationState(orgId));
    return (
      heading("Organization") +
      empty(c ? failedText(c) : "Loading…") +
      `<div class="vspace">${c ? button("retry-view", "Try again", "org", "btn quiet") : ""}${button("org-personal", "Back to Personal")}</div>`
    );
  }
  const s = c,
    owner = s.role === "owner",
    manager = owner || s.role === "admin",
    me = session.user.id,
    own = new Set(s.ownSources.map((o) => o.task_id));
  const tasks = s.tasks
    .map((t) => {
      const runs = s.runs.filter((r) => r.task_id === t.id);
      return row(
        round("list-checks"),
        t.name,
        reads[t.read_filter] +
          " · " +
          providers[t.provider] +
          " · Last " +
          t.days +
          " days · " +
          runs.length +
          " " +
          (runs.length === 1 ? "run" : "runs") +
          (runs.length ? " · Latest " + runResult(runs[0]) : ""),
        (own.has(t.id) ? pill("Counting from your mailbox") : "") +
          pill(t.enabled ? cadence[t.cadence] : "Paused", t.enabled ? "" : "dim") +
          `<div class="actions">${manager ? button("org-run", "Run now", t.id, "btn", !t.enabled) : ""}${button("org-source", own.has(t.id) ? "Reapprove mailbox" : "Approve mailbox", t.id, "btn quiet")}${own.has(t.id) ? button("org-source-revoke", "Stop my mailbox", t.id, "btn quiet") : ""}${manager ? button("org-task-edit", "Edit", t.id, "btn quiet") + button("org-task-delete", "Delete", t.id, "btn danger") : ""}</div>`,
      );
    })
    .join("");
  const runs = s.runs
    .map((r) =>
      row(
        round("list-todo"),
        r.task_name,
        (r.trigger === "manual" ? "On demand" : "Scheduled") +
          " · " +
          format(r.created_at),
        pill(runResult(r), r.coverage === "synced" ? "" : "warn"),
      ),
    )
    .join("");
  const memberRows = (s.members ?? [])
    .map((m) => {
      const userId = m.userId ?? m.user_id;
      return row(
        round("key-round"),
        m.username,
        userId === me ? "You" : "",
        pill(roleNames[m.role] ?? m.role, m.role === "member" ? "dim" : "") +
          `<div class="actions">${owner && userId !== me ? button("member-role", "Change role", userId, "btn quiet") : ""}${userId !== me && (owner || m.role === "member") ? button("member-remove", "Remove", userId, "btn quiet") : ""}</div>`,
      );
    })
    .join("");
  const inviteRows = (s.invites ?? [])
    .map((i) =>
      row(
        round("mail"),
        i.username ?? i.bound_username,
        "Invitation · expires " + format(i.expiresAt ?? i.expires_at),
        pill(inviteStatus[i.status] ?? i.status, i.status === "pending" ? "warn" : "dim") +
          (i.status === "pending"
            ? button("member-invite-revoke", "Revoke invite", i.id, "btn quiet")
            : ""),
      ),
    )
    .join("");
  const hookRows = (s.hooks ?? [])
    .map((h) =>
      row(
        round("external-link"),
        h.name,
        h.host,
        pill(h.enabled ? "Active" : "Paused", h.enabled ? "" : "dim") +
          `<div class="actions">${button("org-hook-test", "Send test", h.id, "btn", !h.enabled)}${button("org-hook-edit", "Edit", h.id, "btn quiet")}</div>`,
      ),
    )
    .join("");
  const deliveryRows = (s.deliveries ?? [])
    .map((d) =>
      row(
        round("mail"),
        d.hook_name,
        deliveryType(d.event) +
          " · " +
          format(d.created_at) +
          " · " +
          d.attempts +
          " " +
          (d.attempts === 1 ? "attempt" : "attempts"),
        pill(
          deliveryLabel(d),
          d.state === "failed" ? "bad" : d.state === "delivered" ? "" : "warn",
        ) +
          (d.state === "failed"
            ? button("org-delivery-retry", "Retry delivery", d.id)
            : ""),
      ),
    )
    .join("");
  const stats = [
    ["Tasks", s.tasks.length],
    ["Runs", s.runs.length],
    manager ? ["Members", s.members.length] : ["Your mailboxes", s.ownSources.length],
  ];
  return (
    heading(
      s.name,
      "Organization · you are " + (owner ? "the owner" : manager ? "an administrator" : "a member"),
      (owner ? button("org-rename", "Rename") : "") +
        button("org-leave", "Leave organization", "", "btn quiet"),
    ) +
    `<div class="stats">${stats.map(([name, count]) => `<div class="stat"><span class="stat-top">${name}</span><strong>${count}</strong></div>`).join("")}</div>` +
    `<div class="section-head"><div><h2>Tasks</h2><p>Each task counts one approved mailbox. Members see only counts and coverage.</p></div>${manager ? button("org-task-new", "Create task", "", "btn primary") : ""}</div>
    <section class="card list-card">${tasks || empty(manager ? "Create a task to count messages for this organization." : "No tasks yet.")}</section>` +
    section(
      "Run history",
      s.runs.length === 50 ? "Showing the latest 50 runs." : "",
    ) +
    `<section class="card list-card">${runs || empty("Completed runs will appear here with their count and coverage.")}</section>` +
    (manager
      ? billingCard(s.billingEmail, "org-billing") + `<section class="card vspace"><div class="card-head"><h2>Members</h2>${button("member-invite", "Invite member", "", "btn primary")}</div>${memberRows}${inviteRows || ""}</section>
      <section class="card vspace"><div class="card-head"><h2>Webhooks</h2>${button("org-hook-new", "Add webhook", "", "btn primary")}</div>${hookRows || empty("Add an endpoint to receive task completion events with the task and run IDs only.")}</section>
      <section class="card vspace"><div class="card-head"><h2>Delivery history</h2></div>${deliveryRows || empty("Send a test or run a task to see delivery status here.")}</section>`
      : "")
  );
}
const isInferencePage = p => p === "inference" || p === "inference-models";

function inferencePage() {
  const head = heading("Inference settings", "Configure the system-wide provider and the models Semality uses.");
  if (!accounts || session?.user?.role !== "superadmin") return head + empty("Only superadmins can open this page.");
  if (!data.admin || data.admin.failed) {
    if (!data.admin) void load("admin", adminState);
    return head + (data.admin ? empty(failedText(data.admin)) + retryButton("admin") : empty("Loading…"));
  }
  const settings = data.admin.settings, c = settings.inferenceConnection;
  const nav = `<nav class="inference-nav" aria-label="Inference settings">${[["inference", "Connection"], ["inference-models", "Model selections"]].map(([p, label]) =>
    `<a href="${path(p)}" data-nav="${p}" ${p === page ? 'aria-current="page"' : ""}>${label}</a>`).join("")}</nav>`;
  if (page === "inference-models") {
    if (!c) return head + nav + `<section class="card inference-card"><h2>Model selections</h2><p>Save a provider connection to load its available models.</p>${link("inference", "Configure connection")}</section>`;
    const dimensions = c.protocol === "anthropic" ? "" :
      `<label class="model-dimensions" ${c.embeddingModel ? "" : "hidden"}>Embedding dimensions
        <input name="dimensions" type="number" required min="1" max="16000" value="${c.dimensions}" ${c.embeddingModel ? "" : "disabled"}>
        <small class="hint">Use the vector width returned by this model.</small></label>`;
    const modelField = (name, label, description, blank, extra = "") =>
      `<div class="model-field">
        <div><label for="model-${name}">${label}</label><p id="${name}-help">${description}</p></div>
        <select id="model-${name}" name="${name}" aria-describedby="${name}-help">
          <option value="">${blank}</option>${c[name] ? `<option selected value="${escape(c[name])}">${escape(c[name])}</option>` : ""}</select>
        <div class="model-warning" id="${name}-issue" hidden>
          <strong id="${name}-notice">This model is no longer available from this provider.</strong>
          <details><summary>View details</summary><p></p></details>
        </div>${extra}
      </div>`;
    return head + nav + `<form class="inference-card inference-form" data-form="inference-models">
      <fieldset class="inference-controls" aria-labelledby="model-selections-heading">
      <header class="catalog-toolbar">
        <div><h2 id="model-selections-heading">Model selections</h2><p class="inference-endpoint">${escape(c.baseUrl)}</p></div>
        <button type="button" class="btn quiet" data-refresh-models>${icon("refresh-cw")}Refresh models</button>
        <p role="status" id="model-catalog-status" data-catalog-status>Loading models…</p>
      </header>
      <div class="inference-panel">
        ${modelField("chatModel", "Chat model", "Reads mail for Action Items, summaries and reports.", "No chat model")}
        ${modelField("reviewerModel", "Second review model", "Cross-checks the first model’s Action Items assessment.", "No second review")}
        ${c.protocol !== "anthropic" || c.embeddingModel ? modelField("embeddingModel", "Embedding model", "Enables semantic search in indexed mailboxes.", "No embeddings", dimensions) : ""}
      </div>
      <div class="inference-save">${passwordField()}<button class="btn primary" name="saveModels" type="submit" disabled>Save model selections</button></div>
      </fieldset>
      <p class="error" role="alert"></p></form>`;
  }
  return head + nav + `<form class="inference-card inference-form" data-form="inference-connection">
    <h2 id="connection-heading">Provider connection</h2>
    <fieldset class="inference-controls" aria-labelledby="connection-heading">
    <div class="inference-panel">
      <div class="connection-protocol"><label for="inference-protocol">API protocol</label>
        <select id="inference-protocol" name="protocol">${options({
          "openai-compatible": "OpenAI-compatible", anthropic: "Anthropic Messages",
        }, c?.protocol ?? "openai-compatible")}</select></div>
      <div class="connection-fields">
        <div><label for="provider-key">API key</label>
          <input id="provider-key" name="apiKey" type="password" maxlength="4096" autocomplete="new-password" aria-describedby="provider-key-help">
          <p id="provider-key-help"></p>
          ${c?.hasApiKey ? check("removeKey", "yes", "Remove saved key") : ""}</div>
        <div><label for="provider-url">API base URL</label>
          <div class="endpoint-test"><input id="provider-url" name="baseUrl" type="url" required maxlength="2048" value="${escape(c?.baseUrl)}"
            spellcheck="false" autocapitalize="none" aria-describedby="provider-url-help provider-test-status">
            <button type="button" class="btn" data-test-connection>Test connection</button></div>
          <p id="provider-url-help"></p>
          <p id="provider-test-status" role="status" aria-live="polite" aria-atomic="true"></p>
          <datalist id="openai-urls"><option value="https://api.openai.com/v1">OpenAI</option><option value="https://openrouter.ai/api/v1">OpenRouter</option><option value="https://generativelanguage.googleapis.com/v1beta/openai">Gemini</option></datalist>
          <datalist id="anthropic-urls"><option value="https://api.anthropic.com">Anthropic</option></datalist></div>
      </div>
    </div>
    <div class="inference-save">${passwordField()}<button class="btn primary" type="submit" name="saveConnection" disabled>Save connection</button>
      ${c ? button("admin-provider-reset", "Restore deployment settings", "", "btn quiet") : ""}</div>
    </fieldset>
    <p class="error" role="alert"></p></form>`;
}

function draftEndpoint(form) {
  const { protocol, baseUrl, removeKey, apiKey } = form.elements;
  return { protocol: protocol.value, baseUrl: baseUrl.value.trim(), apiKey: removeKey?.checked ? "" : apiKey.value || undefined };
}

function bindProviderConnection(form, saved) {
  const { baseUrl, protocol, apiKey, removeKey, saveConnection } = form.elements;
  const controls = form.querySelector(".inference-controls");
  const testButton = form.querySelector("[data-test-connection]");
  const status = form.querySelector("#provider-test-status");
  const normalizedUrl = () => URL.parse(baseUrl.value.trim())?.href.replace(/\/+$/, "");
  let pending;
  function matchesSavedEndpoint() {
    return saved && saved.protocol === protocol.value && saved.baseUrl === normalizedUrl();
  }
  function hasChanges() {
    return !matchesSavedEndpoint() || apiKey.value !== "" || removeKey?.checked;
  }
  function setTestStatus(state, message) {
    form.dataset.testState = state;
    saveConnection.disabled = state !== "success" || !hasChanges();
    status.textContent = message;
    testButton.textContent = state === "success" ? "Connected" : "Test connection";
    testButton.title = state === "success" ? "Test connection again" : "";
  }
  function clearTest() {
    pending?.abort();
    pending = undefined;
    controls.disabled = false;
    setTestStatus("idle", hasChanges() ? "Test the connection before saving." : "");
  }
  testButton.onclick = async () => {
    const endpoint = draftEndpoint(form);
    if (!endpoint.baseUrl || !baseUrl.validity.valid) {
      setTestStatus("error", "Enter a valid API base URL to test the connection.");
      baseUrl.focus();
      return;
    }
    const request = pending = new AbortController();
    controls.disabled = true;
    setTestStatus("pending", "Requesting the provider’s model list…");
    try {
      const { modelCount } = await accountCall("/api/admin/inference/test", endpoint, request.signal);
      if (!form.isConnected || request.signal.aborted) return;
      setTestStatus("success", `Connected. The provider returned ${modelCount} ${modelCount === 1 ? "model" : "models"}. This test checks catalog access. Mailbox sync runs the selected chat model.`);
    } catch (err) {
      if (!form.isConnected || request.signal.aborted) return;
      if (err.status === 401 || err.status === 403) return handleError(err);
      setTestStatus("error", err.code?.startsWith("catalog_") ? catalogExplanation(err.code)
        : err.code ? errorText(err) : "The dashboard could not complete the test. Check your connection to Semality and try again.");
    } finally {
      if (pending === request) {
        pending = undefined;
        controls.disabled = false;
      }
    }
  };
  const anthropicBase = "https://api.anthropic.com";
  function showEndpointHelp() {
    const anthropic = protocol.value === "anthropic";
    baseUrl.placeholder = anthropic ? anthropicBase : "http://inference.lan:8000/v1";
    baseUrl.setAttribute("list", anthropic ? "anthropic-urls" : "openai-urls");
    $("provider-url-help").textContent = anthropic
      ? "Use the Anthropic API root or the base URL of your compatible server."
      : "Enter your server’s API root, including /v1 if your server uses it.";
  }
  function showKeyState() {
    const hasKey = saved?.hasApiKey && matchesSavedEndpoint();
    if (removeKey) {
      removeKey.closest("label").hidden = !hasKey;
      if (!hasKey) removeKey.checked = false;
    }
    apiKey.disabled = !!removeKey?.checked;
    apiKey.placeholder = hasKey && !apiKey.disabled ? "••••••••••••" : "Optional";
    let help = "Leave blank if this server accepts requests without a key.";
    if (apiKey.disabled) help = "Saving will remove the key from this connection.";
    else if (hasKey) help = "A key is saved. Leave blank to keep it or enter a replacement.";
    else if (saved?.hasApiKey) help = "Enter a key for the new destination if it requires one.";
    $("provider-key-help").textContent = help;
  }
  function destinationChanged() {
    showKeyState();
    clearTest();
  }
  protocol.onchange = () => {
    if (!baseUrl.value || baseUrl.value === anthropicBase)
      baseUrl.value = protocol.value === "anthropic" ? anthropicBase : "";
    showEndpointHelp();
    destinationChanged();
  };
  baseUrl.oninput = destinationChanged;
  apiKey.oninput = clearTest;
  if (removeKey) removeKey.onchange = () => { clearTest(); showKeyState(); };
  clearTest();
  showEndpointHelp();
  showKeyState();
}

function administration() {
  const base = heading("Administration");
  if (!accounts)
    return (
      base +
      empty(
        "Instance administration is available only when this dashboard runs with user accounts.",
      )
    );
  if (session?.user?.role !== "superadmin")
    return base + empty("Only superadmins can open this page.");
  const a = data.admin;
  if (!a || a.failed) {
    if (!a) void load("admin", adminState);
    return (
      base +
      empty(a ? failedText(a) : "Loading…") +
      (a ? retryButton("admin") : "")
    );
  }
  const me = session.user.id;
  return (
    heading(
      "Administration",
      "System settings, accounts and organizations.",
      button("admin-invite", "Create invite", "", "btn primary") +
        (a.multiTenant ? button("admin-org-new", "Create organization") : ""),
    ) +
    section("System settings") +
    `<section class="card list-card">${Object.entries(featureNames).map(([name, title]) =>
      row(round("list-filter"), title, (a.settings[name] ? "Enabled" : "Disabled") +
        (a.settings.overrides[name] === null ? " · deployment default" : ""),
        button("admin-flag", "Edit " + title.toLowerCase(), name, "btn quiet"))).join("")}
      ${row(round("layers-3"), "Inference provider", a.settings.inferenceConnection
        ? a.settings.inferenceConnection.baseUrl : "Using deployment settings",
        link("inference", "Configure provider", "btn quiet"))}
      ${row(round("layers-3"), "Deployment inference profile", a.settings.inferenceProfile,
        button("admin-inference", "Change profile", "", "btn quiet"))}</section>` +
    section("Accounts") +
    `<section class="card list-card">${a.accounts.map((u) => row(round("key-round"), u.username, (u.id === me ? "You · " : "") + u.id, pill(u.primaryOwner ? "Primary owner" : u.role === "superadmin" ? "Server-configured superadmin" : "Account admin") + pill(u.disabled ? "Disabled" : "Active", u.disabled ? "bad" : "") + (u.id === me || (u.primaryOwner && !u.disabled) ? "" : `<div class="actions">${button("admin-status", u.disabled ? "Enable" : "Disable", u.id, "btn quiet")}</div>`))).join("")}</section>` +
    section("Invitations") +
    `<section class="card list-card">${a.invites.map((i) => row(round("mail"), i.username, (invitePurpose[i.purpose] ?? i.purpose) + " · expires " + format(i.expiresAt), pill(inviteStatus[i.status] ?? i.status, i.status === "pending" ? "warn" : "dim") + (i.status === "pending" ? button("admin-invite-revoke", "Revoke", i.id, "btn quiet") : ""))).join("") || empty("No invitations.")}</section>` +
    (a.multiTenant
      ? section("Organizations") +
        `<section class="card list-card">${(a.organizations ?? []).map((o) => row(round("layers-3"), o.name, o.id)).join("") || empty("No organizations.")}</section>`
      : "")
  );
}
function settings() {
  return (
    heading("Workspace settings") +
    `<div class="forms"><section class="card"><h2>Workspace details</h2><form data-form="workspace" class="form-grid">
    <label>Workspace name<input required name="name" maxlength="80" value="${escape(state.profile.name)}"></label><div><button class="btn primary">Save workspace</button></div></form></section>
    <section class="card"><h2>Action Items access</h2><p class="vspace">Choose which connected mailboxes to include in Action Items. Saving a change replaces its previous review credential.</p>
    ${
      state.mailboxes.length
        ? `<form data-form="grants" class="form-grid"><fieldset><legend>Included mailboxes</legend>${state.mailboxes.map((m) => check("accountIds", m.account_id, mailboxName(m), state.reviewAccounts.includes(m.account_id))).join("")}</fieldset>
    <div><button class="btn primary">Save mailbox access</button></div></form>`
        : `<div class="vspace">${link("integrations", "Connect a mailbox")}</div>`
    }</section>
    ${state.training ? `<section class="card"><h2>Training examples</h2>
      <p class="vspace">${state.training.personal ? "Build a dataset for your own email classifier on this computer. Choose examples from your Gmail or Outlook.com account, or add your own text." : "Help train a shared Action Items classifier. Choose an eligible Outlook.com message or an independently sourced example. Gmail imports are excluded."} You review the text, category, priority and recommended action before sending them to <strong>${escape(state.training.destination)}</strong>.</p>
      <form data-form="training" class="form-grid">
        ${check("enabled", "yes", "Allow me to contribute training examples", !!state.training.consent)}
        <div><button class="btn primary">Save training preference</button></div>
      </form><p class="vspace">Turning this off stops future submissions. Previously sent examples stay with the collector.</p>
      ${state.training.consent ? button("training-example", "Contribute an independent example") : ""}</section>` : ""}</div>`
  );
}
const views = {
  overview,
  integrations,
  tasks,
  webhooks,
  account,
  security,
  settings,
  sharing,
  organizations,
  administration,
  inference: inferencePage,
  "inference-models": inferencePage,
  review: () =>
    heading(title("review")) +
    `<section class="card"><h2>Choose a mailbox</h2><p class="vspace">${state.mailboxes.length ? "Select a mailbox in Workspace settings to see its action items here." : "Connect your first mailbox to find emails that need your attention."}</p><div class="vspace">${link(state.mailboxes.length ? "settings" : "integrations", state.mailboxes.length ? "Choose mailboxes" : "Connect a mailbox", "btn primary")}</div></section>`,
};
let reviewInstance;
function clearReview() {
  reviewInstance?.dispose();
  reviewInstance = undefined;
  $("review-pane").replaceChildren();
}

function paint() {
  if (!state) return;
  sidebar();
  const review = !orgId && page === "review" && state.reviewAccounts.length > 0;
  // An organization view never carries the personal review, mailbox, summary
  // or training surfaces: dispose the reader when switching into that scope.
  if (orgId && reviewInstance) clearReview();
  $("screen").hidden = review;
  $("review-pane").hidden = !review;
  if (review) {
    if (!reviewInstance) {
      const host = document.createElement("div");
      host.className = "review-view";
      const root = host.attachShadow({ mode: "open" });
      const css = document.createElement("link");
      css.rel = "stylesheet";
      css.href = "/review/embedded.css";
      const theme = css.cloneNode();
      theme.href = "/review/theme.css";
      const content = document.createElement("div");
      content.className = "embedded-review";
      content.append($("review-template").content.cloneNode(true));
      const region = content.querySelector("main");
      region.setAttribute("role", "region");
      region.setAttribute("aria-label", title("review"));
      root.append(theme, css, content);
      $("review-pane").append(host);
      reviewInstance = mountReview(root, id => mailboxById(id)?.name);
    }
    return;
  }
  reviewInstance?.closeDialog();
  const screen = $("screen");
  // Background account loads must not discard an in-progress configuration form.
  if (!orgId && isInferencePage(page) && session?.user?.role === "superadmin" && data.admin?.settings &&
      screen.dataset.view === page && screen.inferenceSettings === data.admin.settings) return;
  screen.dataset.view = orgId ? "organization" : page;
  screen.inferenceSettings = isInferencePage(page) ? data.admin?.settings : undefined;
  screen.innerHTML = (orgId ? organizations : views[page])();
  const connectionForm = screen.querySelector('[data-form="inference-connection"]');
  if (connectionForm) bindProviderConnection(connectionForm, data.admin.settings.inferenceConnection);
  const modelForm = screen.querySelector('[data-form="inference-models"]');
  if (modelForm) hydrateModelSelections(modelForm, data.admin.settings.inferenceConnection, handleError);
}
async function refresh(force = false) {
  const number = ++refreshNumber,
    next = await api("state");
  if (number !== refreshNumber) return;
  if (force || (consent && !next.connections[consent.provider]?.active) || JSON.stringify(next) !== JSON.stringify(state)) {
    const focus = document.activeElement?.closest("[data-act],[data-nav]");
    const restore = focus?.dataset.act
      ? [focus.dataset.act, focus.dataset.id]
      : null;
    const grantsChanged =
      state &&
      JSON.stringify(state.reviewAccounts) !==
        JSON.stringify(next.reviewAccounts);
    if (grantsChanged) clearReview();
    if (JSON.stringify(state?.training) !== JSON.stringify(next.training))
      reviewInstance?.setTraining(next.training);
    state = next;
    reviewInstance?.refreshMailboxNames();
    sample = state.sample;
    if (accounts && state.account && session?.user) {
      // Roles are read live on every request; a change applies to the next
      // render without a new sign-in.
      if (state.account.role !== session.user.role) {
        session.user.role = state.account.role;
        data.admin = undefined;
        data.org = undefined;
      }
    }
    paint();
    if (page === "integrations" && ["?error=1", "?error=duplicate", "?connected=1"].includes(location.search)) {
      const result = location.search;
      history.replaceState(history.state, "", location.pathname);
      tell(result === "?connected=1" && state.mailboxes.length ? "Mailbox connected."
        : result === "?error=duplicate" ? messages.already_connected : messages.invalid_oauth_callback);
    }
    if (consent && !state.connections[consent.provider]?.active) {
      const { provider: p, name, previous } = consent,
        err = state.connections[p]?.error;
      if ($("modal").open) $("modal").close();
      tell(
        err
          ? (messages[err] ?? err.replaceAll("_", " "))
          : state.mailboxes.some(m => m.provider === p && !previous.includes(m.account_id))
            ? name + " connected."
            : messages.invalid_oauth_callback,
      );
    }
    if (restore && document.activeElement === document.body)
      [...document.querySelectorAll("[data-act]")]
        .find(
          (el) => el.dataset.act === restore[0] && el.dataset.id === restore[1],
        )
        ?.focus({ preventScroll: true });
  }
}
function showGate() {
  $("notice").replaceChildren();
  ++refreshNumber;
  state = null;
  clearReview();
  delete $("screen").inferenceSettings;
  $("screen").replaceChildren();
  $("shell").hidden = true;
  $("gate").hidden = false;
  setMenu(false);
  if ($("modal").open) $("modal").close();
  $("signin").hidden = false;
  $("token-field").hidden = sample;
  $("signin").elements.token.required = !sample;
  $("signin-button").textContent = sample
    ? "Open fictional workspace"
    : "Sign in";
  $("gate-copy").textContent = sample
    ? "Explore the dashboard with fictional mail and a local webhook receiver."
    : "Use the owner credential from .secrets/mailbox/owner.env on the gateway computer.";
}
async function showShell() {
  await refresh(true);
  $("gate").hidden = true;
  $("shell").hidden = false;
}
function modal(name, html, submit) {
  if (!$("modal").open) opener = trigger ?? document.activeElement;
  $("dialog-title").textContent = name;
  $("dialog-body").innerHTML = html;
  $("dialog-error").textContent = "";
  dialogSubmit = submit;
  if (!$("modal").open) $("modal").showModal();
  else $("dialog-body").querySelector("input,button,a")?.focus();
}
function modalForm(name, html, method, save = "Save", danger = false) {
  modal(
    name,
    `<form id="editor"><div class="form-grid">${html}</div><div class="actions dialog-actions">
    ${button("dismiss", "Cancel")}<button class="btn ${danger ? "danger" : "primary"}">${escape(save)}</button></div></form>`,
    method,
  );
}
function passwordForm(name, html, method, save = "Confirm", danger = false) {
  modalForm(name, html + passwordField(), method, save, danger);
}
const taskFields = (f) => ({
  name: f.get("name"),
  provider: f.get("provider"),
  read: f.get("read"),
  days: Number(f.get("days")),
  cadence: f.get("cadence"),
  enabled: f.has("enabled"),
});
function editTask(t, org = null) {
  const label = t ? "Save task" : "Create task";
  const choices = org ? countProviders : {
    any: "All personal mailboxes",
    ...Object.fromEntries(state.mailboxes.filter(m => m.provider in countProviders)
      .map(m => [m.account_id, mailboxName(m)])),
  };
  const selected = org ? t?.provider : t?.account_id ?? t?.provider;
  if (!org && selected && !(selected in choices)) choices[selected] = taskMailbox(t);
  const html = `<label>Task name<input name="name" required maxlength="80" value="${escape(t?.name)}" placeholder="Unread this week"></label>
    <label>Mailbox<select name="provider">${options(choices, selected ?? "any")}</select></label>
    <label>Messages to count<select name="read">${options(reads, t?.read_filter ?? "any")}</select></label>
    <div class="form-grid two"><label>Lookback in days<input name="days" type="number" min="1" max="365" required value="${t?.days ?? 7}"></label>
    <label>Schedule<select name="cadence">${options(cadence, t?.cadence ?? "manual")}</select></label></div>
    ${check("enabled", "yes", "Task enabled", t?.enabled ?? true)}${t?.next_at ? `<p class="hint">Next scheduled run · ${escape(format(t.next_at))}</p>` : ""}
    ${t ? `<div>${button(org ? "org-task-delete" : "task-delete", "Delete task", t.id, "btn danger")}</div>` : ""}`;
  const method = async (f) => {
    const fields = { ...(t ? { id: t.id } : {}), ...taskFields(f) };
    if (org)
      await organizationAction(org.id, {
        action: "task.save",
        ...fields,
        currentPassword: f.get("current"),
      });
    else {
      if (t && fields.provider === selected) delete fields.provider;
      else if (fields.provider !== "any") {
        const mailbox = mailboxById(fields.provider);
        if (!mailbox) throw Error(messages.choose_mailbox);
        Object.assign(fields, mailboxTarget(mailbox));
      }
      await act("task.save", fields);
    }
    return "Task saved.";
  };
  if (org) passwordForm(t ? "Edit task" : "Create task", html, method, label);
  else modalForm(t ? "Edit task" : "Create task", html, method, label);
}
function editApplication(app, revoke = false) {
  const mailboxes = eligibleMailboxes();
  const form = accounts ? passwordForm : modalForm;
  const save = async f => {
    const action = revoke ? "application.revoke" : "application.save";
    const fields = app ? { client: { id: app.id, version: app.version } } : {};
    if (!revoke) {
      const selected = mailboxes.filter(m => f.getAll("mailbox").includes(m.account_id));
      if (!selected.length) throw Error("Choose at least one mailbox.");
      Object.assign(fields, {
        name: f.get("name"), days: Number(f.get("days")), readMessages: f.has("read"),
        accounts: selected.map(m => ({ id: m.account_id, version: m.share_scope_version })),
      });
    }
    const result = accounts
      ? await accountCall("/api/workspace/actions", { action, ...fields, currentPassword: f.get("current") })
      : await act(action, fields);
    if (revoke) return "App access revoked.";
    if ($("modal").open && dialogSubmit === save && state)
      showSecret(result.credential, "App credential", "Use this bearer token with REST or MCP. Copy it now. You can replace it later, but you can’t view it again.");
  };
  if (revoke) return form("Revoke access?", `<p>${escape(app.name)} will lose access immediately. Copies it already received stay with the app.</p>`, save, "Revoke access", true);
  form(app ? "Edit app access" : "Add app", `
    <label>App name<input name="name" required maxlength="80" value="${escape(app?.name)}" placeholder="Hermes"></label>
    <fieldset><legend>Indexed mailboxes</legend>
      ${mailboxes.map(m => check("mailbox", m.account_id, mailboxName(m) +
        (m.history_since ? " · Since " + m.history_since : " · All history") +
        (m.retention_days ? " · Rolling " + m.retention_days + "d" : ""), app?.accounts.includes(m.account_id))).join("")}
    </fieldset>
    <p class="hint">The app can list messages and search redacted excerpts in the configured folders, including new mail.</p>
    ${check("read", "yes", "Also read and classify full redacted messages and get source links", app?.read_messages)}
    <label>Access in days<input name="days" type="number" min="1" max="365" required value="30"></label>
    ${app ? '<p class="hint">Saving replaces the current credential immediately and starts a new access period.</p>' : ""}`,
    save, app ? "Replace credential" : "Create credential");
}
function showSecret(secret, title = "Webhook signing secret", help = "Copy this secret into your receiving application. It is shown once.") {
  modal(
    title,
    `<p class="dialog-help">${escape(help)}</p>
    <code id="signing-secret" class="secret">${escape(secret)}</code><div class="actions dialog-actions">${button("copy-secret", "Copy secret")}${button("dismiss", "Done", "", "btn primary")}</div>`,
  );
}
function showInviteLink(token, kind, username) {
  modal(
    "Invitation link",
    `<p class="dialog-help">Send this link to <strong>${escape(username)}</strong> out of band. It works once, expires in 24 hours, and cannot be shown again.</p>
    <code id="invite-link" class="secret">${escape(location.origin + "/dashboard/#" + kind + "=" + token)}</code><div class="actions dialog-actions">${button("copy-link", "Copy link")}${button("dismiss", "Done", "", "btn primary")}</div>`,
  );
}
function editHook(h, org = null) {
  const label = h ? "Save webhook" : "Add webhook";
  const html = `<label>Webhook name<input required name="name" maxlength="80" value="${escape(h?.name)}" placeholder="Operations inbox"></label>
    <label>${h ? "Replacement endpoint URL" : "Endpoint URL"}<input type="url" name="url" ${h ? "" : "required"} placeholder="https://example.org/events"></label>
    ${h ? `<p class="hint">Current host · ${escape(h.host)}. Leave the URL empty to keep this endpoint.</p>` : ""}
    <p class="hint">${org ? "Receives task.completed events with the task and run IDs only, never a count." : `Receives task.completed events with the run ID, match count, and coverage.${sample ? " This fictional workspace handles deliveries locally." : ""}`}</p>
    ${check("enabled", "yes", "Webhook enabled", h?.enabled ?? true)}
    ${h ? `<div class="actions">${button(org ? "org-hook-rotate" : "rotate", "Rotate signing secret", h.id)}${button(org ? "org-hook-delete" : "hook-delete", "Delete webhook", h.id, "btn danger")}</div>` : ""}`;
  const method = async (f) => {
    const fields = {
      ...(h ? { id: h.id } : {}),
      name: f.get("name"),
      url: f.get("url"),
      enabled: f.has("enabled"),
    };
    const result = org
      ? await organizationAction(org.id, {
          action: "webhook.save",
          ...fields,
          currentPassword: f.get("current"),
        })
      : await act("webhook.save", fields);
    if (result.secret) {
      showSecret(result.secret);
      return;
    }
    return "Webhook saved.";
  };
  if (org) passwordForm(h ? "Edit webhook" : "Add webhook", html, method, label);
  else modalForm(h ? "Edit webhook" : "Add webhook", html, method, label);
}
const connectionNameField = name => `<label>Connection name
  <input name="name" required maxlength="64" autocomplete="off" value="${escape(name)}" placeholder="Personal or Billing"></label>`;

function addConnection() {
  const gmail = !accounts || state.gmailWeb || state.gmailDesktop;
  const personal = !accounts || state.outlookPersonal;
  const work = accounts && state.microsoft365Configured;
  const outlookFirst = !gmail && (personal || work);
  const choice = (field, value, label, checked, provider) =>
    `<label><input type="radio" name="${field}" value="${value}" ${checked ? "checked" : ""}>
      ${provider ? mark(provider) : ""}${label}</label>`;
  modalForm("Add connection", `
    <fieldset class="connection-choices"><legend>Provider</legend><div>
      ${choice("service", "gmail", "Gmail", !outlookFirst, "gmail")}
      ${choice("service", "outlook", "Outlook", outlookFirst, "hotmail")}
    </div></fieldset>
    ${accounts ? `<fieldset id="outlook-type" class="connection-choices"><legend>Account type</legend><div>
      ${choice("type", "hotmail", "Personal", personal || !work)}
      ${choice("type", "microsoft365", "Work or school", !personal && work)}
    </div></fieldset>` : ""}
    ${connectionNameField("")}
    <div class="connection-help" role="status">
      <p id="connection-scope">Read-only access. Semality starts with the last 30 days of your Inbox. Change folders and dates in Configure.</p>
      <p id="connection-note"></p>
    </div>`, async f => {
      const provider = f.get("service") === "gmail" ? "gmail" : f.get("type") ?? "hotmail";
      const desktop = provider === "gmail" && state.gmailDesktop;
      const name = f.get("name").trim();
      if (!name) throw Error(messages.invalid_connection_name);
      ++refreshNumber;
      const result = await act("mailbox.connect", { provider, name, ...(desktop && { desktop: true }) });
      if (!result.url) return name + " connected.";
      const url = new URL(result.url);
      const expected = provider === "gmail" ? "https://accounts.google.com" : "https://login.microsoftonline.com";
      if (desktop ? !/^http:\/\/127\.0\.0\.1:\d+\/start\/[\w-]{43}$/.test(url.href) :
        url.origin !== expected || url.username || url.password)
        throw Error("Unexpected provider sign-in address.");
      if (accounts) {
        location.assign(url.href);
        return;
      }
      modal("Connect " + name, `<p class="dialog-help">Approve read-only access, then return here.</p>
        <a class="btn primary" href="${escape(url.href)}" target="_blank" rel="noopener noreferrer">Continue to ${providers[provider]} ${icon("external-link")}</a>`);
      consent = { provider, name, previous: state.mailboxes.map(m => m.account_id) };
    }, "Continue");
  const form = $("editor"), fields = form.elements;
  const submit = form.querySelector(".primary");
  let suggested = "";
  function update() {
    const google = fields.service.value === "gmail";
    if (accounts) $("outlook-type").hidden = google;
    const business = !google && fields.type?.value === "microsoft365";
    const available = google ? gmail : business ? work : personal;
    const base = google ? "Gmail" : "Outlook";
    if (fields.name.value === suggested) {
      suggested = base;
      for (let n = 2; state.mailboxes.some(m => mailboxName(m).toLowerCase() === suggested.toLowerCase()); n++)
        suggested = base + " " + n;
      fields.name.value = suggested;
    }
    submit.textContent = sample ? "Add connection" : google ? "Continue with Google" : "Continue with Microsoft";
    submit.disabled = !available;
    $("connection-scope").hidden = !available;
    $("connection-note").textContent = !available
      ? "Ask your administrator to set up " + (google ? "Gmail" : business ? "Microsoft 365" : "personal Outlook") + " sign-in for Semality."
      : business ? "Check that your organization approves Microsoft 365 access. If you enable Action Items, the model can read selected mail after best-effort redaction."
      : google && state.gmailDesktop ? "Sign in on the computer running Semality. Google will return you here." : "";
  }
  form.onchange = event => {
    if (event.target.type === "radio") update();
  };
  update();
  form.querySelector("input:checked").focus();
}

async function editScope(mailbox) {
  const scope = await act("mailbox.scope", mailboxTarget(mailbox)),
    ids = new Set(scope.selection ?? []);
  const known = new Set(scope.folders.map((f) => f.id));
  modalForm(
    "Configure " + mailboxName(mailbox),
    `${connectionNameField(scope.name || mailboxName(mailbox))}
    <p class="dialog-help">Narrowing the scope removes saved local items outside it. The provider keeps the originals.</p>
    <label>Folders to sync<select name="mode" id="folder-mode">${options({ selected: "Selected folders", all: "All folders", paused: "Pause all folders" }, scope.selection === null ? "all" : ids.size ? "selected" : "paused")}</select></label>
    <fieldset id="folder-list" class="scroll-choices" ${scope.selection === null || !ids.size ? "hidden" : ""}><legend>Selected folders</legend>
    ${scope.folders.map((f) => check("folder", f.id, f.name, ids.has(f.id))).join("")}${[
      ...ids,
    ]
      .filter((id) => !known.has(id))
      .map((id) => check("folder", id, "Previously selected folder", true))
      .join("")}</fieldset>
    <label>History start (UTC)<input name="since" type="date" max="${new Date().toISOString().slice(0, 10)}" value="${escape(scope.since)}"></label>
    <label>Rolling retention (days)<input name="retention" type="number" min="1" max="36500" step="1" value="${scope.retentionDays ?? ""}" placeholder="No rolling limit" aria-describedby="retention-help"></label>
    <p class="hint" id="retention-help">Count today as day one. The later limit applies. Leave both fields empty for all history. Changing retention removes older local mail and saved reports for this mailbox. Reconnect apps and review task access after a scope change.</p>`,
    async (f) => {
      const mode = f.get("mode"),
        selection =
          mode === "all" ? null : mode === "paused" ? [] : f.getAll("folder");
      if (mode === "selected" && !selection.length)
        throw Error("Choose at least one folder, or choose Pause all folders.");
      await act("mailbox.scope.save", {
        ...mailboxTarget(mailbox),
        name: f.get("name"),
        selection,
        since: f.get("since") || null,
        retentionDays: f.get("retention") ? Number(f.get("retention")) : null,
        version: scope.version,
      });
      return "Mailbox scope saved.";
    },
    "Save mailbox scope",
  );
}
function confirmAction(name, copy, save, method, danger = true) {
  modalForm(
    name,
    `<p class="dialog-help">${escape(copy)}</p>`,
    method,
    save,
    danger,
  );
}
async function signOut() {
  if (accounts) {
    await accountLogout();
    loseSession("Signed out.");
    return;
  }
  await api("logout", {});
  sessionStorage.setItem("semality-sample-signed-out", "1");
  showGate();
  $("signin-button").focus();
}
// The enrollment secrets exist in `kit` only while a form shows them. The
// download links are blob URLs that are revoked as soon as that form goes away.
function releaseKit() {
  for (const url of kitUrls) URL.revokeObjectURL(url);
  kitUrls.length = 0;
}
function kitHtml(username) {
  const parts = [];
  const download = (anchor) => {
    anchor.className = "btn";
    kitUrls.push(anchor.href);
    return anchor.outerHTML;
  };
  if (kit.phrase)
    parts.push(
      `<div class="kit"><h3>Recovery phrase</h3><ol class="words">${phraseWords(kit.phrase).map((w) => `<li>${escape(w)}</li>`).join("")}</ol><div class="actions">${download(saveSecret("semality-recovery-phrase.txt", ["Semality recovery phrase", "Account: " + username, "", ...phraseWords(kit.phrase), "", "Resets your password and reopens your saved reviews. Keep it offline."], "Download phrase"))}${button("copy-phrase", "Copy phrase")}</div></div>`,
    );
  if (kit.code)
    parts.push(
      `<div class="kit vspace"><h3>Reset code</h3><code class="secret">${escape(kit.code)}</code><div class="actions">${download(saveSecret("semality-reset-code.txt", ["Semality password reset code", "Account: " + username, "", kit.code, "", "Resets your password only. It cannot reopen saved reviews."], "Download reset code"))}${button("copy-code", "Copy code")}</div></div>`,
    );
  return parts.join("");
}
// The acknowledgement stays one short sentence; the consequence lives in its
// own muted line, aligned to the label text by a shared grid column so the two
// never drift apart whatever the platform's checkbox box size is.
const savedCheck = (text, help = "", required = true) =>
  `<div class="check-block"><input type="checkbox" id="saved-check" name="saved" ${required ? "required" : ""}><label for="saved-check">${escape(text)}</label>${
    help ? `<p class="check-help">${escape(help)}</p>` : ""
  }</div>`;
function showAccountGate(message = "") {
  clearGate();
  $("gate-view").hidden = true;
  $("signin").hidden = true;
  $("account-signin").hidden = false;
  $("gate-title").textContent = "Sign in";
  $("gate-copy").textContent =
    message || "Use your Semality account to open your workspace.";
  $("signup-button").hidden = !(session?.publicSignup || pending.invite);
  $("account-signin").elements.password.value = "";
  $("signin-error").textContent = "";
  const available = supportsPasskeys();
  $("passkey-signin").hidden = !available;
  $("account-signin-button").textContent = available ? "Sign in with password" : "Sign in";
  $("account-signin").elements.username.focus();
}
function clearGate() {
  releaseKit();
  kit = null;
  $("gate-view").replaceChildren();
}
function gateView(html, title, copy) {
  clearGate();
  $("account-signin").hidden = true;
  $("gate-view").innerHTML = html;
  $("gate-view").hidden = false;
  $("gate-title").textContent = title;
  $("gate-copy").textContent = copy;
  $("signin-error").textContent = "";
  $("gate-view").querySelector("input,button,a")?.focus();
}
// Signup password fields. The toggle sits outside the <label> so the field's
// accessible name stays exactly "Password"/"Confirm password". Password managers
// are kept out of these boxes: Bitwarden honours data-bwignore, 1Password
// data-1p-ignore, LastPass data-lpignore, browsers autocomplete="new-password".
// Without this the vault fills a stored, wrong secret into both fields and the
// user cannot see it before submitting.
const revealWord = (name) => (name === "confirm" ? "confirmation" : "password");
const passwordInput = (name, label) =>
  `<div class="pw-field"><label for="signup-${name}">${escape(label)}</label>
  <span class="pw-wrap"><input id="signup-${name}" type="password" name="${name}" autocomplete="new-password" autocapitalize="off" spellcheck="false" data-bwignore="true" data-1p-ignore="true" data-lpignore="true" data-form-type="other" required minlength="15" aria-describedby="signup-${name}-error"><button type="button" class="pw-toggle" data-reveal="signup-${name}" data-word="${revealWord(name)}" aria-pressed="false" aria-label="Show ${revealWord(name)}">${icon("eye")}</button></span>
  <span class="field-error" id="signup-${name}-error" role="alert"></span></div>`;
function showSignup() {
  const invite = pending.inviteInfo;
  // The toggle's aria-label reads "Show password"/"Show confirmation": keeping
  // the second box's word distinct stops it shadowing that field's own label.
  gateView(
    `<form data-form="signup" class="gate-form"><fieldset id="signup-credentials" class="form-grid">
    ${
      invite
        ? `<p class="invite-note">${icon("mail-open")}<span>${
            invite.purpose === "legacy"
              ? `Create your Semality account as <strong>${escape(invite.username)}</strong> to access the mailbox already connected here.`
              : invite.purpose === "bootstrap"
                ? `Create your Semality account as <strong>${escape(invite.username)}</strong> — you'll be the first administrator here.`
                : `Create your Semality account as <strong>${escape(invite.username)}</strong>.`
          } Your username is set by this invitation.</span></p>`
        : ""
    }
    <label for="signup-username">Username</label>
    <input id="signup-username" name="username" autocomplete="off" spellcheck="false" required minlength="3" maxlength="32" ${invite ? `value="${escape(invite.username)}" readonly` : ""}>
    ${passwordInput("password", "Password")}
    <p class="hint" id="password-rule">At least 15 characters, and not your username or a common password.</p>
    ${passwordInput("confirm", "Confirm password")}
    <div class="actions"><button type="button" class="btn primary" data-act="signup-kit">Continue</button><button type="button" class="btn quiet" data-act="gate-back">Back to sign in</button></div></fieldset>
    <fieldset id="signup-kit" class="form-grid" hidden></fieldset></form>`,
    "Create your account",
    "Choose a password. Semality then generates a recovery kit in this browser for you to save.",
  );
  const username = $("signup-username");
  (invite ? $("signup-password") : username)?.focus();
}
// Show immediate field feedback. The same canonical policy and common-password
// list used by registration run before any blind evaluation.
const passwordPoints = (value) =>
  Array.from(String(value).normalize("NFC")).length;
function setFieldError(form, name, text) {
  const field = form.elements[name],
    error = $("signup-" + name + "-error");
  if (!field || !error) return;
  error.textContent = text;
  field.classList.toggle("bad", text !== "");
}
function signupValidity(form) {
  const username = canonical(form.elements.username.value),
    password = String(form.elements.password.value),
    confirm = String(form.elements.confirm.value),
    points = passwordPoints(password),
    short = points > 0 && points < 15,
    long = points > 128,
    // The server rejects a password equal to the username, and one equal to
    // the instance name; containment is allowed, so "username-phrase" is fine.
    named = points > 0 && (password.toLowerCase() === username || password.toLowerCase() === "semality"),
    apart = confirm.length > 0 && confirm !== password;
  let policyError = "";
  if (points >= 15 && !long && !named) {
    try { newPassword(password,username); }
    catch (error) {
      policyError = error.code === "weak_password" ? "Choose a less common password." : "Use a valid password of 15 to 128 characters.";
    }
  }
  setFieldError(
    form,
    "password",
    short
      ? "Use at least 15 characters — " + points + " so far."
      : long
        ? "Use 128 characters or fewer — this has " + points + "."
        : named
          ? "Your password cannot be your username."
          : policyError,
  );
  setFieldError(form, "confirm", apart ? "The passwords do not match." : "");
  return { points, short, long, named, apart, policyError };
}
// Continue marks the offending box and returns it, so the reason is stated once
// — inline under the field — instead of also in the gate banner.
function signupBlocked(form) {
  const password = String(form.elements.password.value),
    confirm = String(form.elements.confirm.value),
    rules = signupValidity(form);
  if (rules.points === 0) {
    setFieldError(form, "password", "Choose a password first.");
    return "password";
  }
  if (rules.long || rules.named || rules.policyError || rules.points < 15) return "password";
  if (password !== confirm) {
    // A box nobody has typed in has no live error yet; state it now so the
    // step never looks like it did nothing.
    if (confirm === "")
      setFieldError(form, "confirm", "Enter the same password in both fields.");
    return "confirm";
  }
  return null;
}
// An invite link goes straight to enrollment and names the account it creates.
// A dead link says so on the sign-in screen instead of letting the reader fill
// the whole form first. The token is only ever read, never claimed, here.
async function openInvite() {
  const token = pending.invite;
  if (!token) return false;
  let info = null;
  try {
    info = await accountInvite(token);
  } catch {
    info = null;
  }
  const reason =
    !info || info.status !== "pending" || info.workspaceClaimed
      ? !info
        ? "That invite link no longer exists. Ask for a new one."
        : info.workspaceClaimed
          ? "That mailbox was already claimed by another account. Ask for a new invite."
          : info.status === "expired"
            ? "That invite link expired. Ask for a new one."
            : info.status === "consumed"
              ? "That invite link was already used. Ask for a new one."
              : "That invite link was revoked. Ask for a new one."
      : "";
  if (reason) {
    pending.invite = undefined;
    showAccountGate();
    $("signin-error").textContent = reason;
    return false;
  }
  pending.inviteInfo = info;
  showSignup();
  return true;
}
function showForgot() {
  gateView(
    `<form data-form="forgot" class="gate-form">
    <label>Username<input name="username" autocomplete="username" spellcheck="false" required></label>
    <fieldset class="form-grid"><legend>Reset with</legend>
    <label class="check"><input type="radio" name="method" value="phrase" checked>Recovery phrase (24 words)</label>
    <label class="check"><input type="radio" name="method" value="code">Reset code (smr1_)</label></fieldset>
    <label id="phrase-field">Recovery phrase${phraseField()}</label>
    <label id="code-field" hidden>Reset code<input name="code" autocomplete="off" spellcheck="false"></label>
    <label>New password<input type="password" name="password" autocomplete="new-password" required minlength="15"></label>
    <label>Confirm new password<input type="password" name="confirm" autocomplete="new-password" required minlength="15"></label>
    <div class="actions"><button class="btn primary">Reset password</button><button type="button" class="btn quiet" data-act="gate-back">Back to sign in</button></div></form>`,
    "Reset your password",
    "Your browser derives a reset proof from the recovery phrase. A reset code restores sign-in access only.",
  );
}
async function showSignupKit() {
  const form = $("gate-view").querySelector("form");
  const username = canonical(form.elements.username.value);
  if (!/^[a-z0-9][a-z0-9._-]{2,31}$/.test(username)) {
    form.elements.username.focus();
    throw Error(messages.invalid_username);
  }
  // The password rules already show under their own field, so Continue does
  // not repeat them in the gate banner; it moves focus to the box at fault.
  const blocked = signupBlocked(form);
  if (blocked) {
    form.elements[blocked].focus();
    return;
  }
  const made = await recoveryKitFor(username);
  made.resetSecret.fill(0);
  releaseKit();
  kit = {
    phrase: made.phrase,
    code: made.resetCode,
    phraseDigest: made.phraseDigest,
    codeDigest: made.resetCodeDigest,
  };
  $("signup-kit").innerHTML =
    kitHtml(username) +
    savedCheck(
      "I saved both separately.",
      "Optional. Your password opens reviews on a new device. If you skip saving your backup and later lose your password, your saved reviews may be unrecoverable.", false,
    ) +
    (supportsPasskeys() ? check("offerPasskey", "yes", "Set up a passkey after signup") : "") +
    `<div class="actions kit-actions"><button type="button" class="btn" data-act="signup-back">${icon("arrow-left")}Back</button><button class="btn primary">Create account</button></div>`;
  $("signup-credentials").hidden = true;
  $("signup-kit").hidden = false;
  $("signup-kit").querySelector("a,button")?.focus();
}
async function rotatePhrase() {
  const r = data.recovery;
  if (!r || r.failed) return;
  const username = session.user.username,
    module = await recoveryModule();
  const phrase = module.newRecoveryPhrase(),
    next = await module.phraseProof(phrase, username);
  const key = r.hasReviewKey ? await accountReviewKey() : null;
  const passwordUnlock = !!key?.passwordUnlock;
  if (r.hasReviewKey && !key?.key) throw Error("The saved key changed. Reload Security and try again.");
  releaseKit();
  kit = { phrase, phraseDigest: next.digest, wrapKey: next.wrapKey };
  passwordForm(
    "Rotate recovery phrase",
    `<p class="dialog-help">${r.phraseResetAvailable ? "The current phrase stops working for password reset and for reopening your saved reviews." : "The current phrase was already used to reset your password. It still reopens your saved reviews until you replace it."} Save the new phrase before continuing.</p>` +
      kitHtml(username) +
      (passwordUnlock ? "" : key?.recoveryWrap
        ? `<label>Current recovery phrase${phraseField("oldPhrase")}</label>`
        : key ? `<label>Existing review passphrase<input type="password" name="oldPassphrase" autocomplete="off" required></label>` : "") +
      savedCheck("I saved this new phrase separately."),
    async (f) => {
      const payload = {
        currentPassword: f.get("current"),
        version: r.kitVersion,
        phraseDigest: kit.phraseDigest,
      };
      if (key) {
        let jwk;
        try {
          if (passwordUnlock) {
            await unlockWithPassword(f.get("current"));
            jwk = await (await import("/review/portable-vault.js")).openLegacyJwk(key);
            if (!jwk) throw Error("The saved key changed. Reload Security and try again.");
          }
          else if (key.recoveryWrap) {
            const old = await module.phraseProof(f.get("oldPhrase"), username);
            jwk = await module.unwrapPrivateKey(key.recoveryWrap, old.wrapKey, {
              keyId: key.key.keyId, tenant: key.tenant, recipient: key.recipient, kitVersion: key.kitVersion,
            }, key.key.publicKey);
          } else {
            const keyring = await keyringModule();
            ({ jwk } = await keyring.unlockKey(key, f.get("oldPassphrase")));
          }
        } catch (error) {
          if (passwordUnlock) throw error;
          throw Error(key.recoveryWrap
            ? "The current recovery phrase could not open the saved key."
            : "The existing review passphrase could not open the saved key.");
        }
        payload.keyId = key.key.keyId;
        payload.wrapVersion = key.key.wrapVersion;
        payload.recoveryWrap = await module.wrapPrivateKey(jwk, kit.wrapKey, {
          keyId: key.key.keyId,
          tenant: key.tenant,
          recipient: key.recipient,
          kitVersion: String(Number(r.kitVersion) + 1),
        });
      }
      Object.assign(payload,await recoveryVaultFields(f.get("current"),kit.wrapKey));
      await accountRecoveryKit(payload);
      clearReview();
      return "Recovery phrase replaced. Keep the new phrase offline.";
    },
    "Replace phrase",
  );
}
async function retireReviewPassphrase() {
  const profile = await accountReviewKey();
  if (!profile.key || !profile.recoveryWrap) throw Error("Set up recovery for your saved reviews first.");
  const recovery = await recoveryModule();
  const keyring = await keyringModule();
  passwordForm("Retire old review passphrase",
    '<p>First confirm that your recovery phrase opens saved reviews in a fresh browser.</p>' +
    `<label>Recovery phrase${phraseField()}</label>`,
    async (fields) => {
      const proof = await recovery.phraseProof(fields.get("phrase"), canonical(session.user.username));
      const jwk = await recovery.unwrapPrivateKey(profile.recoveryWrap, proof.wrapKey, {
        tenant: profile.tenant, recipient: profile.recipient, keyId: profile.key.keyId, kitVersion: profile.kitVersion,
      }, profile.key.publicKey);
      const { wrappedPrivateKey } = await keyring.rewrapKey(jwk, crypto.randomUUID());
      await accountReviewKey({ currentPassword: fields.get("current"), keyId: profile.key.keyId,
        kitVersion: profile.kitVersion, wrapVersion: profile.key.wrapVersion, wrappedPrivateKey });
      return "The recovery phrase now opens your saved reviews. The old review passphrase was retired.";
    }, "Retire passphrase");
}
async function replaceCode() {
  const r = data.recovery;
  if (!r || r.failed) return;
  const module = await recoveryModule(),
    made = await module.newResetCode();
  releaseKit();
  kit = { code: made.code, codeDigest: made.digest };
  passwordForm(
    "Replace reset code",
    `<p class="dialog-help">${r.passwordCodeAvailable ? "The previous code stops working. " : ""}The new code resets your password only; it cannot reopen saved reviews. Save it before continuing.</p>` +
      kitHtml(session.user.username) +
      savedCheck("I saved this new reset code separately."),
    async (f) => {
      await accountRecoveryKit({
        currentPassword: f.get("current"),
        version: r.kitVersion,
        resetCodeDigest: kit.codeDigest,
      });
      return "Reset code replaced.";
    },
    "Replace code",
  );
}
async function restoreReviews() {
  const profile = await accountReviewKey();
  if (!profile.key || !profile.recoveryWrap)
    throw Error("There is no recoverable saved-review key.");
  const username = session.user.username;
  if (supportsPasskeys() && profile.unlockPasskeys?.length) {
    const save = await beginKeySave(() => session?.user?.username === username);
    let key;
    try {
      key = await unlockWithPasskey(profile);
    } catch { /* Offer the backup below. */ }
    if (key) {
      if (!profile.portable && !await save(profile, key))
        throw Error("This browser could not save the key. Open Action Items to use it for this visit.");
      clearReview();
      return tell("Saved reviews unlocked in this browser.");
    }
  }
  modalForm(
    "Restore saved reviews",
    `<p class="dialog-help">Enter your recovery phrase to unlock saved reviews in this browser.</p>
    <label>Recovery phrase${phraseField()}</label>`,
    async (f) => {
      const device = await deviceKeyModule();
      let remembered;
      try {
        ({ remembered } = await device.restoreKey(profile, f.get("phrase"), username));
      } catch {
        throw Error("That recovery phrase could not open the saved key.");
      }
      if (!remembered) throw Error("This browser could not save the key. Open Action Items to use it for this visit.");
      clearReview();
      return "Saved reviews unlocked in this browser.";
    },
    "Restore reviews",
  );
}
async function stopSharing(id) {
  const [orgId, taskId] = id.split("/"),
    s = data.shared?.find((x) => x.orgId === orgId && x.taskId === taskId);
  if (!s) return;
  passwordForm(
    "Stop sharing this mailbox?",
    `<p class="dialog-help">${escape(s.orgName)} stops counting <strong>${escape(s.taskName)}</strong> from your ${escape(mailboxById(s.accountId)?.name || providers[s.provider])}. Counts members already saw cannot be recalled.</p>`,
    async (f) => {
      await accountSharingRevoke({
        orgId,
        taskId,
        currentPassword: f.get("current"),
      });
      data.org = undefined;
      return "Sharing stopped.";
    },
    "Stop sharing",
  );
}
const scopeText = (scope) =>
  scope
    ? "Counting " +
      (scope.selection === null
        ? "all folders"
        : scope.selection.length
          ? "folders: " +
            scope.folders
              .filter((f) => scope.selection.includes(f.id))
              .map((f) => f.name)
              .join(", ")
          : "no folders (paused)") +
      " · History starts " +
      (scope.since || "all available history")
    : "Review folders and history under Integrations → Configure.";
function authorizeSource(taskId) {
  const s = data.org,
    task = s?.tasks?.find((t) => t.id === taskId);
  if (!task) return;
  const mailboxes = state.mailboxes.filter(
    (m) => m.provider in countProviders && (task.provider === "any" || m.provider === task.provider),
  );
  if (!mailboxes.length) {
    tell(
      task.provider === "any"
        ? "Connect Gmail or Outlook.com before approving a mailbox for this task."
        : "Connect " +
            providers[task.provider] +
            " before approving it for this task.",
    );
    return;
  }
  passwordForm(
    "Approve mailbox for " + task.name,
    `<p class="dialog-help">${escape(task.name)} · ${reads[task.read_filter]} · Last ${task.days} days · ${cadence[task.cadence]}.</p>
    <label>Mailbox to count<select name="accountId">${mailboxes.map((m) => `<option value="${escape(m.account_id)}">${escape(mailboxName(m))} · ${m.messages} saved</option>`).join("")}</select></label>
    <p class="hint" id="source-scope" role="status"></p>
    <p class="dialog-help">Members can see only the count and coverage. Enabled organization webhooks get a completion event, not the count.</p>`,
    async (f) => {
      await organizationAction(s.id, {
        action: "task.source.authorize",
        taskId: task.id,
        version: task.scope_version,
        accountId: f.get("accountId"),
        currentPassword: f.get("current"),
      });
      data.shared = undefined;
      return "Mailbox approved. The task can count now.";
    },
    "Approve mailbox",
  );
  const select = $("editor").elements.accountId, hint = $("source-scope");
  const showScope = async () => {
    const mailbox = mailboxById(select.value);
    hint.textContent = "Checking folders and history…";
    const scope = await act("mailbox.scope", mailboxTarget(mailbox)).catch(() => null);
    if (select.value === mailbox.account_id) hint.textContent = scopeText(scope);
  };
  select.onchange = showScope;
  return showScope();
}
async function perform(name, id) {
  const t = state?.tasks.find((t) => t.id === id),
    h = state?.hooks.find((h) => h.id === id),
    mailbox = state && mailboxById(id);
  if (accounts) {
    const s = data.org && !data.org.failed ? data.org : null,
      a = data.admin && !data.admin.failed ? data.admin : null,
      admin = name.startsWith("admin-"),
      orgish =
        /^(org-|member-)/.test(name) &&
        !["org-personal", "org-open"].includes(name);
    if ((admin && !a) || (orgish && !s)) return;
    const orgTask = s?.tasks?.find((x) => x.id === id),
      orgHook = s?.hooks?.find((x) => x.id === id),
      member = s?.members?.find((m) => (m.userId ?? m.user_id) === id),
      user = a?.accounts?.find((u) => u.id === id),
      invite = a?.invites?.find((i) => i.id === id);
    switch (name) {
      case "retry-view":
        delete data[id];
        paint();
        return;
      case "gate-back":
        showAccountGate();
        return;
      case "gate-signup":
        showSignup();
        return;
      case "gate-forgot":
        showForgot();
        return;
      case "signup-back":
        releaseKit();
        kit = null;
        $("signup-kit").replaceChildren();
        $("signup-kit").hidden = true;
        $("signup-credentials").hidden = false;
        $("signup-credentials").querySelector("input")?.focus();
        return;
      case "signup-kit":
        await showSignupKit();
        return;
      case "copy-phrase":
        if (kit?.phrase) {
          await copy(kit.phrase);
          tell("Recovery phrase copied.");
        }
        return;
      case "copy-code":
        if (kit?.code) {
          await copy(kit.code);
          tell("Reset code copied.");
        }
        return;
      case "copy-link":
        await copy($("invite-link").textContent);
        tell("Link copied.");
        return;
      case "org-personal":
        orgId = null;
        navigate("overview");
        return;
      case "org-open":
        orgId = id;
        navigate("organizations");
        return;
      case "passkey-add": return setupPasskey();
      case "passkey-enable": return setupPasskey(undefined,id);
      case "passkey-remove":
        return passwordForm("Remove passkey", "<p>This passkey will lose access to Semality.</p>", async fields => {
          await accountCall("/api/account/passkeys/remove",{id,currentPassword:fields.get("current")});
          delete data.recovery;
          return "Passkey removed.";
        }, "Remove passkey", true);
      case "recovery-phrase":
        await rotatePhrase();
        return;
      case "recovery-code":
        await replaceCode();
        return;
      case "protect-history": {
        const portable = await import("/review/portable-vault.js");
        const lock = portable.vaultLockSignal();
        const profile = await accountReviewKey();
        lock.throwIfAborted();
        const key = await portable.openLegacyRecipient(profile);
        if (!key) throw Error("Sign in with your account password and unlock your existing saved reviews first.");
        const { managedHybrid, confirmArchive, InvalidArchivedReview } = await import("/review/hybrid.js");
        const hybrid = await managedHybrid(profile,key,accountCall);
        if (!hybrid) throw Error("Finish setting up one-password review unlock first.");
        const vault = {...profile, key, keyId:profile.key.keyId, hybrid};
        lock.addEventListener("abort", hybrid.clear, {once:true});
        try {
          lock.throwIfAborted();
          let cursor = null, upgraded = 0, skipped = 0;
          do {
            lock.throwIfAborted();
            const batch = await act("review.protect-history",{cursor});
            skipped += batch.oversized ?? 0;
            if (batch.prepared.length) {
              const confirmations = [];
              for (const item of batch.prepared) {
                lock.throwIfAborted();
                try { confirmations.push(await confirmArchive(vault,item)); }
                catch (error) {
                  if (!(error instanceof InvalidArchivedReview)) throw error;
                  skipped++;
                }
              }
              lock.throwIfAborted();
              const committed = await act("review.protect-history",{cursor,confirmations});
              if (committed.upgraded !== confirmations.length) throw Error("Saved reviews changed. Run the upgrade again to resume.");
              upgraded += committed.upgraded;
            }
            cursor = batch.next;
          } while (cursor);
          lock.throwIfAborted();
          const {openFollowUps} = await import("/review/follow-ups.js");
          const local = await openFollowUps("",profile,{...vault,hybridActive:true});
          const followUps = await local.records(true);
          lock.throwIfAborted();
          tell("Upgraded " + upgraded + " saved review records. " +
            (skipped ? skipped + " could not be upgraded and retain their original encryption. " : "") +
            "Verified " + followUps.length + " follow-ups in this browser.");
        } finally {
          lock.removeEventListener("abort", hybrid.clear);
          hybrid.clear();
        }
        return;
      }
      case "restore-reviews":
        await restoreReviews();
        return;
      case "restore-vault":
        passwordForm("Restore saved reviews",'<label>Backup recovery phrase<textarea required name="phrase" rows="4" autocomplete="off"></textarea></label>',
          async f=>{ await restoreVault(f.get("current"),f.get("phrase")); data.recovery=undefined; return "Reviews restored."; },"Restore reviews");
        break;
      case "transfer-reviews":
        passwordForm("Transfer existing reviews",
          data.recovery.reviewKeyRecoverable
            ? '<label>Original recovery phrase<textarea required name="phrase" autocomplete="off"></textarea></label>'
            : '<label>Existing review passphrase<input type="password" required name="legacy" autocomplete="off"></label>',
          async f => { await transferHistoricRecipient(f.get("current"),f.get("phrase"),f.get("legacy")); data.recovery=undefined; return "Reviews transferred."; }, "Transfer reviews");
        break;
      case "adopt-vault":
        passwordForm("Use one password for reviews",
          '<label>New account password<input type="password" name="next" autocomplete="new-password" required minlength="15"></label>' +
          '<label>Confirm new account password<input type="password" name="confirm" autocomplete="new-password" required minlength="15"></label>' +
          '<label>Backup recovery phrase<textarea required name="phrase" rows="4" autocomplete="off"></textarea></label>' +
          '<label>Original review passphrase, if your reviews predate the backup phrase<input type="password" name="legacy" autocomplete="off"></label>',
          async f => {
            if (f.get("next") !== f.get("confirm")) throw Error("The new passwords do not match.");
            const opened = await adoptVault(f.get("current"),f.get("next"),f.get("phrase"),f.get("legacy"));
            data.recovery=undefined;
            return opened ? "One-password sign-in enabled." : "One-password sign-in enabled. Open Action Items to unlock your reviews."; },
          "Enable one-password sign-in");
        break;
      case "retire-review-passphrase":
        await retireReviewPassphrase();
        return;
      case "sharing-stop":
        await stopSharing(id);
        return;
      case "org-rename":
        passwordForm(
          "Rename organization",
          `<label>Name<input name="name" required maxlength="80" value="${escape(s.name)}"></label>`,
          async (f) => {
            await organizationAction(s.id, {
              action: "org.rename",
              name: f.get("name"),
              currentPassword: f.get("current"),
            });
            data.orgs = undefined;
            return "Organization renamed.";
          },
          "Rename",
        );
        return;
      case "org-leave":
        passwordForm(
          "Leave " + s.name + "?",
          `<p class="dialog-help">Your mailbox stops counting for its tasks. An administrator must invite you again to rejoin.</p>`,
          async (f) => {
            await organizationAction(s.id, {
              action: "member.leave",
              currentPassword: f.get("current"),
            });
            orgId = null;
            data.org = undefined;
            data.orgs = undefined;
            data.shared = undefined;
            navigate("organizations");
            return "You left " + s.name + ".";
          },
          "Leave organization",
        );
        return;
      case "org-task-new":
      case "org-task-edit":
        return editTask(orgTask, s);
      case "org-task-delete":
        passwordForm(
          "Delete task?",
          `<p class="dialog-help">${escape(orgTask.name)} will stop running. Past runs stay in the history.</p>`,
          async (f) => {
            await organizationAction(s.id, {
              action: "task.delete",
              id,
              currentPassword: f.get("current"),
            });
            return "Task deleted.";
          },
          "Delete task",
        );
        return;
      case "org-run":
        passwordForm(
          "Run " + orgTask.name + "?",
          `<p class="dialog-help">The count uses the approved mailbox and is visible to every member.</p>`,
          async (f) => {
            const r = await organizationAction(s.id, {
              action: "task.run",
              id,
              currentPassword: f.get("current"),
            });
            tell("Task finished. " + runResult(r) + ".");
          },
          "Run task",
        );
        return;
      case "org-source":
        return authorizeSource(id);
      case "org-source-revoke":
        passwordForm(
          "Stop counting from your mailbox?",
          `<p class="dialog-help">${escape(orgTask.name)} stops counting until a member approves a mailbox again.</p>`,
          async (f) => {
            await organizationAction(s.id, {
              action: "task.source.revoke",
              taskId: id,
              currentPassword: f.get("current"),
            });
            data.shared = undefined;
            return "Your mailbox no longer counts for this task.";
          },
          "Stop sharing",
        );
        return;
      case "member-invite":
        passwordForm(
          "Invite a member",
          `<label>Username<input name="username" autocomplete="off" spellcheck="false" required></label><p class="hint">The person needs an account on this instance. The link grants the Member role; promote separately.</p>`,
          async (f) => {
            const username = canonical(f.get("username"));
            const r = await organizationAction(s.id, {
              action: "member.invite",
              username,
              currentPassword: f.get("current"),
            });
            showInviteLink(r.token, "organization-invite", username);
          },
          "Create invite",
        );
        return;
      case "member-invite-revoke":
        passwordForm(
          "Revoke invite?",
          `<p class="dialog-help">The link for ${escape(invite?.username ?? invite?.bound_username ?? "this person")} stops working.</p>`,
          async (f) => {
            await organizationAction(s.id, {
              action: "member.invite.revoke",
              id,
              currentPassword: f.get("current"),
            });
            return "Invite revoked.";
          },
          "Revoke invite",
        );
        return;
      case "member-role":
        passwordForm(
          "Change role",
          `<p class="dialog-help">${escape(member.username)} is currently ${roleNames[member.role] ?? member.role}.</p><label>Role<select name="role">${options(roleNames, member.role)}</select></label>`,
          async (f) => {
            await organizationAction(s.id, {
              action: "member.role",
              userId: id,
              role: f.get("role"),
              currentPassword: f.get("current"),
            });
            return "Role updated.";
          },
          "Update role",
        );
        return;
      case "member-remove":
        passwordForm(
          "Remove " + member.username + "?",
          `<p class="dialog-help">Their mailbox stops counting for this organization's tasks.</p>`,
          async (f) => {
            await organizationAction(s.id, {
              action: "member.remove",
              userId: id,
              currentPassword: f.get("current"),
            });
            return "Member removed.";
          },
          "Remove member",
        );
        return;
      case "org-hook-new":
      case "org-hook-edit":
        return editHook(orgHook, s);
      case "org-hook-test":
        passwordForm(
          "Send a test event?",
          `<p class="dialog-help">An empty test event goes to ${escape(orgHook.host)}.</p>`,
          async (f) => {
            await organizationAction(s.id, {
              action: "webhook.test",
              id,
              currentPassword: f.get("current"),
            });
            return "Test event queued.";
          },
          "Send test",
        );
        return;
      case "org-hook-rotate":
        passwordForm(
          "Rotate signing secret?",
          `<p class="dialog-help">Your receiver needs the new secret to verify future deliveries.</p>`,
          async (f) => {
            const r = await organizationAction(s.id, {
              action: "webhook.rotate",
              id,
              currentPassword: f.get("current"),
            });
            showSecret(r.secret);
          },
          "Rotate secret",
        );
        return;
      case "org-hook-delete":
        passwordForm(
          "Delete webhook?",
          `<p class="dialog-help">${escape(orgHook.name)} and its delivery history will be removed.</p>`,
          async (f) => {
            await organizationAction(s.id, {
              action: "webhook.delete",
              id,
              currentPassword: f.get("current"),
            });
            return "Webhook deleted.";
          },
          "Delete webhook",
        );
        return;
      case "org-delivery-retry":
        passwordForm(
          "Retry delivery?",
          `<p class="dialog-help">The failed event is queued for another attempt.</p>`,
          async (f) => {
            await organizationAction(s.id, {
              action: "delivery.retry",
              id,
              currentPassword: f.get("current"),
            });
            return "Delivery queued for another attempt.";
          },
          "Retry delivery",
        );
        return;
      case "org-billing":
      case "account-billing": {
        const organization = name === "org-billing";
        const email = organization ? s.billingEmail : data.billing.email;
        passwordForm("Edit billing contact",
          `<label>Billing email<input type="email" maxlength="254" name="email" value="${escape(email)}"></label>`,
          async (f) => {
            const fields = { email: f.get("email"), currentPassword: f.get("current") };
            if (organization) await organizationAction(s.id, { action: "billing.contact", ...fields });
            else await accountBilling(fields);
            return "Billing contact saved.";
          }, "Save billing contact");
        return;
      }
      case "admin-flag":
        passwordForm(
          "Edit " + featureNames[id].toLowerCase(),
          `<label>${escape(featureNames[id])}<select name="value">${options(flagChoices,
            String(a.settings.overrides[id] ?? "default"))}</select></label>`,
          async (f) => {
            const value = f.get("value");
            await adminAction({ action: "flag.set", name: id,
              value: value === "default" ? null : value === "true", currentPassword: f.get("current") });
            await probe(true);
            return "Feature setting saved.";
          },
          "Save setting",
        );
        return;
      case "admin-provider-reset":
        passwordForm("Restore deployment settings?",
          '<p class="dialog-help">New inference requests will use the deployment configuration. This removes the saved connection and its key.</p>',
          async f => {
            await adminAction({ action: "inference.configure", connection: null, currentPassword: f.get("current") });
            return "Deployment settings restored.";
          }, "Restore settings");
        return;
      case "admin-inference":
        passwordForm(
          "Change inference profile",
          `<label>Inference profile<select name="profile">${options(
            Object.fromEntries(a.settings.inferenceProfiles.map((name) => [name, name])),
            a.settings.inferenceProfile)}</select></label><p class="hint">This profile supplies indexed inference when the system has no web-configured provider. Restart the API, dashboard and workers to apply it.</p>`,
          async (f) => {
            await adminAction({ action: "inference.select", profile: f.get("profile"),
              currentPassword: f.get("current") });
            return "Inference profile saved.";
          },
          "Save profile",
        );
        return;
      case "admin-invite":
        passwordForm(
          "Create invite",
          `<label>Username<input name="username" autocomplete="off" spellcheck="false" required></label><p class="hint">The person uses the link once to create an account with this exact username.</p>`,
          async (f) => {
            const username = canonical(f.get("username"));
            const r = await adminAction({
              action: "invite.create",
              username,
              currentPassword: f.get("current"),
            });
            showInviteLink(r.token, "invite", username);
          },
          "Create invite",
        );
        return;
      case "admin-invite-revoke":
        passwordForm(
          "Revoke invite?",
          `<p class="dialog-help">The link for ${escape(invite?.username ?? "this person")} stops working.</p>`,
          async (f) => {
            await adminAction({
              action: "invite.revoke",
              id,
              currentPassword: f.get("current"),
            });
            return "Invite revoked.";
          },
          "Revoke invite",
        );
        return;
      case "admin-status":
        passwordForm(
          (user.disabled ? "Enable " : "Disable ") + user.username + "?",
          `<p class="dialog-help">${user.disabled ? "They can sign in again. Sharing they had granted stays removed." : "Their sessions end and their mailboxes stop counting for organizations."}</p>`,
          async (f) => {
            await adminAction({
              action: "user.status",
              userId: id,
              disabled: !user.disabled,
              currentPassword: f.get("current"),
            });
            return user.disabled ? "Account enabled." : "Account disabled.";
          },
          user.disabled ? "Enable account" : "Disable account",
          !user.disabled,
        );
        return;
      case "admin-org-new":
        passwordForm(
          "Create organization",
          `<label>Name<input name="name" required maxlength="80"></label><label>Owner<select name="ownerUserId">${a.accounts.filter((u) => !u.disabled).map((u) => `<option value="${escape(u.id)}">${escape(u.username)}</option>`).join("")}</select></label><p class="hint">The owner manages members and tasks. You do not join automatically.</p>`,
          async (f) => {
            await adminAction({
              action: "org.create",
              name: f.get("name"),
              ownerUserId: f.get("ownerUserId"),
              currentPassword: f.get("current"),
            });
            return "Organization created.";
          },
          "Create organization",
        );
        return;
      default:
        break;
    }
  }
  switch (name) {
    case "dismiss":
      $("modal").close();
      return;
    case "copy-secret":
      await navigator.clipboard.writeText($("signing-secret").textContent);
      tell("Secret copied.");
      return;
    case "app-new":
      return editApplication();
    case "app-edit":
    case "app-revoke": {
      const app = state.applications.find(a => a.id === id);
      if (app) editApplication(app, name === "app-revoke");
      return;
    }
    case "training-example": {
      const setting = state.training;
      if (!setting?.consent) return;
      let requestId = crypto.randomUUID();
      modalForm("Contribute an independent example", `<p>${setting.personal ? "Add an example you have permission to use for your personal classifier." : "Share an example you authored or otherwise have permission to use for shared model training. Use material sourced independently of connected Gmail data."}</p>
        <label>Text to share<textarea name="input" rows="7" required maxlength="7000"></textarea></label>
        <label>What kind of email is this?<select name="emailType" required><option value="">Choose an email type</option>${Object.entries(emailTypes).map(([id,name]) => `<option value="${id}">${name}</option>`).join("")}</select></label>
        <label>Does it need your attention?<select name="label" required><option value="">Choose attention level</option>${Object.entries(attentionLabels).map(([id,name]) => `<option value="${id}">${name}</option>`).join("")}</select></label>
        <label>What priority should the model assign?<select name="priority" required><option value="">Choose a priority</option>${Object.entries(priorities).map(([id,name]) => `<option value="${id}">${name}</option>`).join("")}</select></label>
        <label>What action should the model recommend?<select name="action" required><option value="">Choose an action</option>${Object.entries(actions).map(([id,name]) => `<option value="${id}">${name}</option>`).join("")}</select></label>
        <label class="check"><input type="checkbox" required name="permission">I have permission to send this example to ${escape(setting.destination)} for training.</label>`,
        async f => {
          await act("training.send", { id: requestId, consent: setting.consent, approved: true, source: "independent",
            permission: f.has("permission"), input: f.get("input"), label: f.get("label"), emailType:f.get("emailType"),
            priority:f.get("priority"), recommendedAction:f.get("action") });
          modal("Training example sent", `<p>Keep this receipt to request removal from the collector.</p><code>${escape(requestId)}</code><div class="dialog-actions">${button("dismiss","Done")}</div>`);
          return "";
        }, "Approve and send example");
      $("editor").oninput = () => { requestId = crypto.randomUUID(); };
      return;
    }
    case "task-new":
    case "task-edit":
      editTask(t);
      return;
    case "report-new":
      modal("New task", `<div class="actions dialog-actions">
        ${button("report-template", "Weekly bills", "", "btn primary")}
        ${button("report-blank", "Start blank")}</div>`);
      return;
    case "report-template":
    case "report-blank":
      editReportTask(null, name === "report-template");
      return;
    case "report-edit":
      editReportTask(state.reports.tasks.find((task) => task.id === id), false);
      return;
    case "report-step": {
      const panel = $("editor").querySelector("[data-report-second]");
      panel.hidden = !panel.hidden;
      $("editor").elements.second.value = panel.hidden ? "" : state.reports.template.steps[1];
      if (!panel.hidden) $("editor").elements.second.focus();
      $("editor").querySelector('[data-act="report-step"]').textContent =
        panel.hidden ? "Add check for updates" : "Remove step 2";
      return;
    }
    case "report-preview": {
      const editor = $("editor");
      if (!editor.reportValidity()) return;
      const form = new FormData(editor);
      const fields = reportFormFields(form);
      const preview = await act("report.preview", fields);
      if (!editor.isConnected || editor.elements.accountId.value !== fields.definition.accountId ||
          editor.elements.folders.value !== form.get("folders")) return;
      const { week, received, timezone } = preview.calendar;
      editor.querySelector("[data-report-preview]").innerHTML =
        `<section class="card"><h3>Preview</h3><dl class="meta">
          ${meta("Report period", week.monday + " through " + week.sunday)}
          ${meta("Mail", editor.elements.accountId.selectedOptions[0].text + " · " + (preview.folders ?? ["All eligible labels"]).join(", "))}
          ${meta("Mail window", received.start + " to " + received.end)}
          ${meta(fields.definition.schedule ? "Next scheduled run" : "Preview time", preview.calendar.at)}${meta("Time zone", timezone)}${meta("Save to", "Tasks")}</dl>
          <ol>${preview.steps.map((step) => `<li>${escape(step)}</li>`).join("")}</ol></section>`;
      return;
    }
    case "report-run":
      await act("report.run", { id });
      tell("Report queued.");
      break;
    case "report-open": {
      const run = state.reports.runs.find((row) => row.id === id);
      if (run) await openReport(run);
      return;
    }
    case "report-original": {
      const [taskId, run, messageId] = id.split("/");
      const tab = window.open("about:blank", "_blank");
      if (tab) tab.opener = null;
      try {
        const response = await act("report.citation", { id: run, taskId, messageId });
        const url = originalURL("gmail", response.original);
        if (!url) throw Error("The original Gmail message is unavailable.");
        if (tab) tab.location.href = url;
        else location.assign(url);
      } catch (error) {
        tab?.close();
        throw error;
      }
      return;
    }
    case "report-delete":
      confirmAction("Delete report task?",
        "The schedule and its saved reports will be removed.", "Delete task", async () => {
          await act("report.delete", { id });
          return "Report task deleted.";
        });
      return;
    case "report-revoke":
      confirmAction("Withdraw mail access?",
        "The task will pause and its saved reports will be removed. Run timestamps stay in history.",
        "Withdraw access", async () => {
          await act("report.revoke", { id });
          return "Mail access withdrawn.";
        });
      return;
    case "hook-new":
    case "hook-edit":
      editHook(h);
      return;
    case "scope":
      return editScope(mailbox);
    case "private":
      confirmAction(
        "Switch to private reviews?",
        "This deletes the local search index for " +
          mailboxName(mailbox) +
          " and rebuilds saved reviews using your browser’s encryption key. Historical backups keep their previous protection. Original emails stay with the provider.",
        "Switch to private reviews",
        async () => {
          await act("mailbox.private", mailboxTarget(mailbox));
          return "Private review storage enabled.";
        },
      );
      return;
    case "signout":
      confirmAction(
        "Sign out of this workspace?",
        "Drafts and unlocked review content in this tab will be cleared.",
        "Sign out",
        signOut,
        false,
      );
      return;
    case "task-delete":
      confirmAction(
        "Delete task?",
        t.name + " will stop running. Past runs stay in the history.",
        "Delete task",
        async () => {
          await act("task.delete", { id });
          return "Task deleted.";
        },
      );
      return;
    case "hook-delete":
      confirmAction(
        "Delete webhook?",
        h.name + " and its delivery history will be removed.",
        "Delete webhook",
        async () => {
          await act("webhook.delete", { id });
          return "Webhook deleted.";
        },
      );
      return;
    case "rotate":
      confirmAction(
        "Rotate signing secret?",
        "Your receiver will need the new secret to verify future deliveries.",
        "Rotate signing secret",
        async () => {
          const r = await act("webhook.rotate", { id });
          showSecret(r.secret);
        },
      );
      return;
    case "disconnect":
      confirmAction(
        "Disconnect " + mailboxName(mailbox) + "?",
        "This removes this mailbox’s saved items, settings and access grants. Other connections and the original emails stay in place.",
        "Disconnect mailbox",
        async () => {
          await act("mailbox.disconnect", mailboxTarget(mailbox));
          return "Mailbox disconnected.";
        },
      );
      return;
    case "connect":
      return addConnection();
    case "sync":
      try {
        const sync = await act("mailbox.sync.start", mailboxTarget(mailbox));
        const message = {
          completed: " sync completed.",
          syncing: " sync is running.",
          paused: " sync is paused. Select a folder in Configure to resume.",
          retry: " sync finished while you were starting it. Choose Sync now to run it again.",
        };
        tell(mailboxName(mailbox) + message[sync.status]);
      } catch (err) {
        if (err.status === 401 || err.status === 403 || !state) throw err;
        syncFailureNotice(mailbox, err);
        return;
      }
      break;
    case "run": {
      const r = await act("task.run", { id });
      tell("Task finished. " + runResult(r) + ".");
      break;
    }
    case "test":
      await act("webhook.test", { id });
      tell("Test event queued.");
      break;
    case "retry":
      await act("delivery.retry", { id });
      tell("Delivery queued for another attempt.");
      break;
    default:
      return;
  }
  await refresh(true);
}
async function reloadContext() {
  if (!state) return;
  if (orgId) {
    data.shared = undefined;
    return load("org", () => organizationState(orgId), true);
  }
  if (page === "account") return load("billing", accountBilling, true);
  if (page === "administration" || isInferencePage(page)) return load("admin", adminState, true);
  if (page === "sharing") return load("shared", accountSharing, true);
  if (page === "security") return load("recovery", securityStatus, true);
}
function handleError(err) {
  if (state && ["application_scope_changed", "application_changed"].includes(err.code))
    void refresh(true).catch(handleError);
  if (accounts && state && (err.status === 401 || err.code === "account_session_required")) {
    loseSession("Your session ended. Sign in again.");
    return;
  }
  if (accounts && state && (err.status === 403 || err.status === 404)) {
    // A lost role or membership never leaves the controls it granted on
    // screen: the view is rebuilt from live data or cleared.
    if (orgId) {
      data.org = undefined;
      void load("orgs", accountOrganizations, true);
    }
    if (page === "administration" || isInferencePage(page)) {
      data.admin = undefined;
      void probe(true);
    }
    if (page === "sharing") data.shared = undefined;
    paint();
  }
  // A stale kit or wrap version means the form was built from old data: the
  // status is re-read so reopening the form uses current versions.
  if (accounts && err.code === "recovery_changed") {
    data.recovery = undefined;
    data.org = undefined;
    void load("recovery", securityStatus, true);
  }
  // After a lost session the gate copy already says why; nothing else is shown.
  if (accounts && !state && (err.status === 401 || err.code === "account_session_required")) return;
  const message = errorText(err);
  if (accounts && !state) $("signin-error").textContent = message;
  else if ($("modal").open) $("dialog-error").textContent = message;
  else tell(message);
}
async function guarded(element, operation) {
  if (busy) return;
  busy = true;
  trigger = element;
  if (element) element.disabled = true;
  try {
    await operation();
  } catch (err) {
    handleError(err);
  } finally {
    busy = false;
    trigger = undefined;
    if (element?.isConnected) element.disabled = false;
  }
}
function clearScoped() {
  $("notice").replaceChildren();
  ++refreshNumber;
  state = null;
  orgId = null;
  for (const key of Object.keys(data)) delete data[key];
  for (const key of Object.keys(loading)) delete loading[key];
  releaseKit();
  kit = null;
  clearReview();
  delete $("screen").inferenceSettings;
  $("screen").replaceChildren();
  setMenu(false);
  if ($("modal").open) $("modal").close();
}
// Every path that ends the session, deliberately or not, tears down the same
// way and tells other tabs of this profile with a content-free signal.
function loseSession(message = "", broadcast = true) {
  clearScoped();
  if (session) session = { authenticated: false, publicSignup: session.publicSignup, multiTenant: session.multiTenant };
  $("shell").hidden = true;
  $("gate").hidden = false;
  if (broadcast) channel?.postMessage({ type: "sign-out" });
  if (accounts) showAccountGate(message);
  else showGate();
}
// The idle-free session probe: polling it never refreshes the idle window,
// never repaints personal state, and only reacts to a lost session or a role
// or account change so those apply on the next render.
async function probe(force = false) {
  if (!accounts || !state) return;
  if (!force && Date.now() - lastProbe < 5000) return;
  lastProbe = Date.now();
  let next;
  try {
    next = await accountSession();
  } catch {
    return;
  }
  if (!state) return;
  if (!next.authenticated) {
    loseSession("Your session ended. Sign in again.");
    return;
  }
  const changed =
    !session?.user ||
    next.user.id !== session.user.id ||
    next.user.role !== session.user.role ||
    !!next.multiTenant !== !!session.multiTenant;
  if (next.user.id !== session?.user?.id) {
    clearScoped();
    session = next;
    await showShell();
    return;
  }
  session = next;
  if (changed) {
    data.admin = undefined;
    data.orgs = undefined;
    data.org = undefined;
    data.shared = undefined;
    paint();
  }
}
async function acceptOrgInvite() {
  const token = pending["organization-invite"];
  if (!token) return;
  pending["organization-invite"] = undefined;
  if (!session.multiTenant) {
    tell("Organizations are not enabled on this instance.");
    return;
  }
  try {
    await organizationInviteAccept(token);
    data.orgs = undefined;
    tell("You joined the organization.");
    navigate("organizations");
  } catch (err) {
    handleError(err);
  }
}
document.addEventListener("click", (event) => {
  const a = event.target.closest("[data-nav]");
  if (
    a &&
    !event.ctrlKey &&
    !event.metaKey &&
    !event.shiftKey &&
    !event.altKey
  ) {
    event.preventDefault();
    navigate(a.dataset.nav);
    return;
  }
  const target = event.target.closest("[data-act]");
  if (target)
    void guarded(target, () => perform(target.dataset.act, target.dataset.id));
});
// Show/hide password: flips the type and the label/icon so the entered secret
// is verifiable before submit. Handled outside perform() because it mutates no
// state and must never be blocked by the busy guard.
document.addEventListener("click", (event) => {
  const toggle = event.target.closest("[data-reveal]");
  if (!toggle) return;
  const field = document.getElementById(toggle.dataset.reveal);
  if (!field) return;
  const shown = field.type === "password";
  field.type = shown ? "text" : "password";
  toggle.setAttribute("aria-pressed", String(shown));
  // The word is read from the button, so hiding never re-derives a label that
  // would shadow the field's own accessible name.
  toggle.setAttribute(
    "aria-label",
    (shown ? "Hide " : "Show ") + (toggle.dataset.word ?? "password"),
  );
  toggle.querySelector("use")?.setAttribute(
    "href",
    "/review/assets/icons.svg#" + (shown ? "eye-off" : "eye"),
  );
  field.focus({ preventScroll: true });
});
// Validate the signup password as it is typed, so an error surfaces before the
// user commits to the recovery-kit step rather than only on submit.
document.addEventListener("input", (event) => {
  const form = event.target.form;
  if (form?.dataset.form === "signup") signupValidity(form);
});
document.addEventListener("change", (event) => {
  if (event.target.form?.dataset.form === "signup")
    signupValidity(event.target.form);
  if (event.target.id === "folder-mode")
    $("folder-list").hidden = event.target.value !== "selected";
  if (event.target.name === "method") {
    const form = event.target.form,
      phrase = event.target.value === "phrase";
    $("phrase-field").hidden = !phrase;
    $("code-field").hidden = phrase;
    form.elements.phrase.required = phrase;
    form.elements.code.required = !phrase;
  }
});
document.addEventListener("submit", (event) => {
  const form = event.target;
  if (form.id === "signin" || form.id === "account-signin") return;
  event.preventDefault();
  const inferenceControls = form.querySelector(".inference-controls");
  if (inferenceControls && form.querySelector('button[type="submit"]').matches(":disabled")) return;
  const f = new FormData(form);
  void guarded(inferenceControls ?? event.submitter, async () => {
    if (inferenceControls) {
      const c = data.admin.settings.inferenceConnection;
      const payload = form.dataset.form === "inference-connection" ? {
        action: "inference.connection", connection: draftEndpoint(form),
      } : {
        action: "inference.models", models: { protocol: c.protocol, baseUrl: c.baseUrl,
          ...changedModelSelections(f, c) },
      };
      const error = form.querySelector('[role="alert"]');
      error.textContent = "";
      try {
        await adminAction({ ...payload, currentPassword: f.get("current") });
      } catch (err) {
        if (err.code === "account_session_required" || err.status === 403) return handleError(err);
        error.textContent = errorText(err);
        if (err.code === "invalid_credentials") form.elements.current.focus();
        return;
      }
      clearFields(form, ["current", "apiKey"]);
      tell(payload.connection ? "Connection saved." : "Model selections saved.");
      await load("admin", adminState, true);
      return;
    }
    if (form.id === "editor") {
      const previous = dialogSubmit,
        text = await previous(f);
      if (dialogSubmit === previous && $("modal").open) $("modal").close();
      if (text) tell(text);
      if (accounts) await reloadContext();
    } else if (form.dataset.form === "grants") {
      const chosen = f.getAll("accountIds");
      if (
        chosen.length === state.reviewAccounts.length &&
        chosen.every((p) => state.reviewAccounts.includes(p))
      ) {
        tell("These mailboxes are already selected.");
        return;
      }
      confirmAction(
        "Update Action Items access?",
        (chosen.some(id => mailboxById(id)?.provider === "microsoft365" && !state.reviewAccounts.includes(id))
          ? "Microsoft 365 sync will start. The configured model can see selected work mail after best-effort redaction. Confirm your organization approves this use. " : "") +
        "Saving replaces the current review credential and closes the open queue. Existing encrypted reviews keep their key.",
        "Update access",
        async () => {
          await act("review.grant", { accountIds: chosen });
          clearReview();
          return "Mailbox access updated.";
        },
        false,
      );
      return;
    } else if (form.dataset.form === "training") {
      await act("training.consent", { enabled: f.has("enabled"), policy: state.training.policy });
      tell("Training preference saved.");
    } else if (form.dataset.form === "account") {
      await act("account.save", Object.fromEntries(f));
      tell("Profile saved.");
    } else if (form.dataset.form === "workspace") {
      await act("workspace.save", Object.fromEntries(f));
      tell("Workspace saved.");
    } else if (form.dataset.form === "password") {
      if (f.get("password") !== f.get("confirm"))
        throw Error("The new passwords do not match.");
      await accountPasswordChange(f.get("current"), f.get("password"));
      clearFields(form, ["current", "password", "confirm"]);
      loseSession("Password changed. Sign in with your new password.");
      return;
    } else if (form.dataset.form === "signup") {
      await signup(form);
      return;
    } else if (form.dataset.form === "forgot") {
      await forgot(form);
      return;
    }
    if (state) await refresh(true);
  });
});
async function signup(form) {
  if (!kit) return;
  const username = canonical(form.elements.username.value);
  const phrase = kit.phrase;
  session = await accountSignup({
    username,
    password: form.elements.password.value,
    ...(pending.invite ? { inviteToken: pending.invite } : {}),
    phraseDigest: kit.phraseDigest,
    resetCodeDigest: kit.codeDigest,
  },phrase);
  const expiresAt = Date.now() + 5 * 60_000;
  const options = form.elements.offerPasskey?.checked
    ? await registrationOptions(form.elements.password.value).catch(() => null) : null;
  pending.invite = pending.inviteInfo = undefined;
  clearFields(form, ["password", "confirm"]);
  clearGate();
  let enrollmentFailed = false;
  try {
    const profile = await accountReviewKey();
    if (!profile.key) {
      const device = await deviceKeyModule();
      const { key } = await device.enrollKey(profile, phrase, username, (body) => accountCall("/v1/review/key", body));
      const current = await accountReviewKey();
      if (current.portable) {
        const { managedHybrid } = await import("/review/hybrid.js");
        const hybrid = await managedHybrid(current, key, accountCall);
        if (!hybrid) throw Error("Review encryption setup is pending");
        hybrid.clear();
      }
    }
  } catch {
    enrollmentFailed = true;
  }
  await showShell();
  if (options) await setupPasskey(phrase, undefined, { options, expiresAt });
  if (enrollmentFailed) tell("Open Action Items to finish setting up review encryption.");
  await acceptOrgInvite();
}
async function forgot(form) {
  const username = canonical(form.elements.username.value),
    method = form.elements.method.value;
  const module = await recoveryModule();
  const proof =
    method === "phrase"
      ? (
          await module.phraseProof(form.elements.phrase.value, username)
        ).proof
      : String(form.elements.code.value).trim();
  const newPassword = form.elements.password.value;
  // A mistyped code is refused before comparison; it reads as the same
  // generic answer as an unknown code.
  const reset = await accountPasswordReset({ username, method, proof, newPassword },form.elements.phrase?.value).catch(
    (err) => {
      throw ["invalid_digest", "invalid_recovery_code"].includes(err.code)
        ? Error(messages.invalid_recovery)
        : err;
    },
  );
  clearFields(form, ["username", "phrase", "code", "password", "confirm"]);
  gateView(
    `<div class="actions vspace"><button type="button" class="btn primary" data-act="gate-back">Sign in</button></div>`,
    "Password changed",
    reset.enrolled
      ? (method === "phrase" ? "Sign in with your new password to open your saved reviews." : "Sign in with your new password. To restore saved reviews, use your backup recovery phrase once in Security.")
      : method === "phrase"
      ? "Your password changed. Sign in with it, then finish restoring Action Items with the same phrase and rotate this consumed sign-in method."
      : "Your password changed. Sign in with it to open Action Items. On a new browser, use your recovery phrase.",
  );
  $("account-signin").elements.username.value = username;
}
$("modal").addEventListener("close", () => {
  releaseKit();
  kit = null;
  $("dialog-body").replaceChildren();
  dialogSubmit = undefined;
  consent = undefined;
  if (opener?.isConnected) opener.focus();
  else $("content").focus({ preventScroll: true });
  opener = undefined;
});
$("close-dialog").onclick = () => $("modal").close();
$("menu").onclick = () =>
  setMenu(!document.body.classList.contains("menu-open"));
$("shade").onclick = () => {
  setMenu(false);
  $("menu").focus();
};
$("org-select").addEventListener("change", (event) => {
  const id = event.target.value || null;
  if (id === orgId) return;
  orgId = id;
  if (id) navigate("organizations");
  else navigate(page === "organizations" ? "overview" : page, false);
});
document.addEventListener("keydown", (event) => {
  if (!document.body.classList.contains("menu-open")) return;
  if (event.key === "Escape") {
    setMenu(false);
    $("menu").focus();
  }
  if (event.key === "Tab") {
    const items = [...$("rail").querySelectorAll("a,button")];
    if (event.shiftKey && document.activeElement === items[0]) {
      event.preventDefault();
      items.at(-1).focus();
    }
    if (!event.shiftKey && document.activeElement === items.at(-1)) {
      event.preventDefault();
      items[0].focus();
    }
  }
});
window.addEventListener("popstate", () => navigate(fromPath(), false));
$("signin").addEventListener("submit", async (event) => {
  event.preventDefault();
  const form = event.target;
  $("signin-error").textContent = "";
  $("signin-button").disabled = true;
  try {
    await api("session", { token: form.elements.token.value });
    form.reset();
    sessionStorage.removeItem("semality-sample-signed-out");
    await showShell();
  } catch (e) {
    $("signin-error").textContent = e.message;
  } finally {
    $("signin-button").disabled = false;
  }
});
$("passkey-signin").addEventListener("click", async () => {
  $("passkey-signin").disabled = true;
  $("signin-error").textContent = "";
  try {
    const message = await signInWithPasskey();
    session = await accountSession();
    await showShell();
    await acceptOrgInvite();
    if (message) tell(message);
  } catch (err) {
    $("signin-error").textContent = err.name === "NotAllowedError"
      ? "Passkey sign-in was canceled or unavailable. Try again or use your password." : errorText(err);
  } finally { $("passkey-signin").disabled = false; }
});
$("account-signin").addEventListener("submit", async (event) => {
  event.preventDefault();
  const form = event.target;
  $("signin-error").textContent = "";
  $("account-signin-button").disabled = true;
  try {
    session = await accountLogin(
      canonical(form.elements.username.value),
      form.elements.password.value,
    );
    clearFields(form, ["username", "password"]);
    await showShell();
    await acceptOrgInvite();
  } catch (e) {
    $("signin-error").textContent = errorText(e);
  } finally {
    $("account-signin-button").disabled = false;
  }
});
addEventListener("pagehide", () => {
  if ($("signing-secret")) $("modal").close();
  for (const input of document.querySelectorAll(
    '#gate input[type="password"], #gate input[data-bwignore], #gate textarea, #gate input[name="code"], #editor input[type="password"], #editor textarea',
  ))
    input.value = "";
});
async function bootLegacy() {
  try {
    const session = await api("session");
    sample = session.sample;
    if (
      !session.authenticated &&
      sample &&
      !sessionStorage.getItem("semality-sample-signed-out")
    )
      await api("session", {});
    else if (!session.authenticated) {
      showGate();
      return;
    }
    await showShell();
  } catch (e) {
    showGate();
    $("signin-error").textContent = e.message;
  }
}
async function boot() {
  // The invite handoff leaves the URL before any application fetch runs and is
  // kept in memory only. Both fragments are removed at once, so a page loaded
  // straight into #invite= never carries a token into the next navigation.
  Object.assign(pending, takeFragment(["invite", "organization-invite"]));
  let current;
  try {
    current = await accountSession();
  } catch {
    return bootLegacy();
  }
  accounts = true;
  if (typeof BroadcastChannel === "function") {
    channel = new BroadcastChannel("semality-account");
    channel.addEventListener("message", (event) => {
      if (event.data?.type === "sign-out" && state)
        loseSession("Signed out in another tab.", false);
      if (event.data?.type === "integrations-open" && state && consent)
        void refresh().catch(handleError);
    });
    if (current.authenticated && page === "integrations")
      channel.postMessage({ type: "integrations-open" });
  }
  session = current;
  if (!current.authenticated) {
    // #invite= goes straight to enrollment and validates the link first; a
    // dead one explains itself on the sign-in screen instead of after the whole
    // form is filled. openInvite renders whichever of the two applies.
    if (pending.invite) await openInvite();
    else showAccountGate();
    return;
  }
  try {
    await showShell();
    await acceptOrgInvite();
  } catch (e) {
    if (state) handleError(e);
    else {
      showAccountGate();
      $("signin-error").textContent = errorText(e);
    }
  }
}
setInterval(() => {
  if (!state || busy || document.hidden) return;
  if (accounts) {
    void probe();
    if (orgId) {
      if (!data.org?.failed) void load("org", () => organizationState(orgId), true);
      return;
    }
    if ($("modal").open && !consent) return;
    // A view whose last load failed waits for the user's "Try again" instead
    // of polling a broken endpoint.
    if (page === "security" && !data.recovery?.failed)
      return void load("recovery", securityStatus);
    if (page === "sharing")
      return session.multiTenant && !data.shared?.failed
        ? void load("shared", accountSharing)
        : undefined;
    if (page === "administration")
      return session.user?.role === "superadmin" && !data.admin?.failed
        ? void load("admin", adminState)
        : undefined;
    if (page === "organizations" && !data.orgs?.failed)
      void load("orgs", accountOrganizations);
    if (["account", "settings"].includes(page) || isInferencePage(page)) return;
    void refresh().catch(handleError);
    return;
  }
  if (
    ($("modal").open && !consent) ||
    ["account", "settings"].includes(page)
  ) {
    void api("session")
      .then((s) => {
        if (!s.authenticated) showGate();
      })
      .catch(() => {});
    return;
  }
  void refresh().catch(handleError);
}, 5000);
addEventListener("focus", () => {
  void probe();
  if (state && consent && !busy) void refresh().catch(handleError);
});
addEventListener("pageshow", () => void probe());
// An invite link pasted into a tab that is already open arrives as a hash
// change rather than a load; it is taken the same way, once, from the URL.
addEventListener("hashchange", () => {
  Object.assign(pending, takeFragment(["invite", "organization-invite"]));
  if (!accounts) return;
  if (state) void guarded(undefined, acceptOrgInvite);
  else if (pending.invite) void guarded(null, openInvite);
  else $("signup-button").hidden = !session?.publicSignup;
});
document.addEventListener("visibilitychange", () => {
  if (!document.hidden) void probe();
});
void boot();
