import { beginVaultUnlock } from "/review/portable-vault.js";
// Account, recovery, sharing, organization and instance-administration views.
// Nothing here holds a secret longer than the request that needs it: the
// recovery phrase, review passphrase and reset code exist only in form fields
// that are cleared on success, cancel or page hide, and are never written to Web
// Storage, IndexedDB, URLs or the log.
import { portable, recovery, newPassword, prove, register, validatedLegacyKey } from "./opaque-client.js";
const vaultProfile = () => rawCall("/api/account/vault");
async function call(path, body, signal) {
  if (body && typeof body.currentPassword === "string") {
    const profile = await vaultProfile();
    if (profile.enrolled) {
      const { proof } = await prove(rawCall, profile.username, body.currentPassword, "step", {
        target: path,
      });
      body = { ...body, currentPassword: proof };
    }
  }
  return rawCall(path, body, signal);
}
const utf8 = new TextEncoder();
const b64 = (bytes) =>
  btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
const digest = async (bytes) =>
  new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
const joined = (prefix, secret) => {
  const head = utf8.encode(prefix);
  const out = new Uint8Array(head.length + secret.length);
  out.set(head);
  out.set(secret, head.length);
  return out;
};
const REQUEST = {
  "content-type": "application/json",
  "x-semality-workspace": "1",
};
async function rawCall(path, body, signal) {
  const response = await fetch(path, {
    method: body === undefined ? "GET" : "POST",
    credentials: "same-origin",
    cache: "no-store",
    redirect: "error",
    headers: body === undefined ? {} : REQUEST,
    body: body === undefined ? undefined : JSON.stringify(body),
    signal,
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = new Error(String(data.code ?? "request_failed"));
    error.status = response.status;
    error.code = String(data.code ?? "request_failed");
    throw error;
  }
  return data;
}
// A 32-byte local secret plus the value the user saves. The server only ever
// receives SHA-256 over the namespaced bytes.
async function localSecret() {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return { bytes, shown: "smr1_" + b64(bytes) };
}
export async function resetCodeDigest(code) {
  const raw = String(code ?? "").trim();
  if (!raw.startsWith("smr1_")) throw new Error("invalid_reset_code");
  // 43 unpadded base64url characters encode 32 bytes; one "=" restores the
  // canonical length of 44 for atob.
  const secret = Uint8Array.from(
    atob(
      raw
        .slice(5)
        .replace(/-/g, "+")
        .replace(/_/g, "/")
        .padEnd(44, "="),
    ),
    (c) => c.charCodeAt(0),
  );
  if (secret.length !== 32) throw new Error("invalid_reset_code");
  return b64(await digest(joined("semality/password-code/v1:", secret)));
}
async function recoveryModule() {
  return await import("/review/recovery.js");
}
export const accountCall = call;
export async function recoveryKitFor(username, recovery) {
  const module = await recoveryModule();
  const kit = await module.enrollmentKit(username);
  const code = await localSecret();
  return {
    phrase: kit.phrase,
    resetCode: code.shown,
    phraseDigest: kit.phraseDigest,
    resetCodeDigest: await resetCodeDigest(code.shown),
    resetSecret: code.bytes,
    recovery,
  };
}
// The two enrollment secrets are handed to the user as separate files so one
// loss never costs both capabilities.
export function saveSecret(name, lines, copy) {
  const blob = new Blob([lines.join("\n") + "\n"], { type: "text/plain" });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = name;
  anchor.textContent = copy;
  return anchor;
}
export const phraseWords = (phrase) =>
  String(phrase ?? "")
    .trim()
    .split(/\s+/)
    .map((word, index) => `${index + 1}. ${word}`);
export async function accountSession() {
  return call("/api/account/session");
}
// The enrollment screen asks what an invite link is before it asks the visitor
// for anything. The token rides in the body, never in a URL.
export async function accountInvite(token) {
  return call("/api/account/invite", { token });
}
export async function accountLogin(username, password, legacy = false) {
  const pending = beginVaultUnlock();
  if (legacy) {
    const signed = await rawCall("/api/account/login", { username, password });
    await (await portable()).forgetPortableVault();
    return signed;
  }
  const { proof, exportKey } = await prove(rawCall, username, password, "login");
  const signed = await rawCall("/api/account/login", { username, loginProof: proof });
  const profile = await vaultProfile();
  if (profile.vault?.password_wrap) await (await portable()).openPortableVault(username, exportKey, profile, pending);
  else await (await portable()).forgetPortableVault();
  return signed;
}
export async function unlockWithPassword(password) {
  const pending = beginVaultUnlock();
  const { username } = await vaultProfile();
  const target = "/api/account/vault/unlock";
  const { proof, exportKey } = await prove(rawCall, username, password, "step", { target });
  const profile = await rawCall(target, { currentPassword: proof });
  return (await portable()).openPortableVault(username, exportKey, profile, pending);
}
export async function prepareVaultPasskey(recipient, username, {password, phrase}) {
  const api = await portable();
  let profile = await vaultProfile();
  if (profile.username !== username || !profile.vault?.password_wrap)
    throw Error("Unlock the current account vault before linking this passkey.");
  if (phrase) {
    const {wrapKey} = await (await recovery()).phraseProof(phrase, username);
    return api.preparePasskeyVault(profile, wrapKey, "recovery", recipient);
  }
  const target = "/api/account/vault/unlock";
  const {proof, exportKey} = await prove(rawCall, username, password, "step", {target});
  profile = await rawCall(target, {currentPassword:proof});
  const key = await api.exportWrappingKey(exportKey, username, profile.vault.vault_id);
  return api.preparePasskeyVault(profile, key, "password", recipient);
}
// A later lock or failed profile read cannot roll back an account mutation that already committed.
async function openCommittedVault(username, exportKey, pending) {
  try {
    return !!await (await portable()).openPortableVault(username, exportKey, await vaultProfile(), pending);
  } catch { return false; }
}
export async function accountSignup({ username, password, ...payload }, phrase) {
  const pending = beginVaultUnlock();
  const reg = await register(rawCall, username, password, "/api/account/signup");
  const wrap = await (await recovery()).phraseProof(phrase, username);
  const api = await portable();
  const { vault } = await api.createPortableVault(username, reg.exportKey, wrap.wrapKey);
  const signed = await rawCall("/api/account/signup", {
    ...payload,
    username,
    registrationProof: reg.proof,
    vault,
  });
  await openCommittedVault(username, reg.exportKey, pending);
  return signed;
}
export async function accountPasswordReset({ username, method, proof, newPassword: input }, phrase) {
  const normalized = newPassword(input, username);
  const prepare = await rawCall("/api/account/password/reset", {
    username,
    method,
    proof,
    prepare: true,
  });
  if (!prepare.enrolled)
    return rawCall("/api/account/password/reset", { username, method, proof, newPassword: normalized });
  const reg = await register(rawCall, username, normalized, "/api/account/password/reset");
  let recoveryFields = {};
  if (method === "phrase") {
    const row = prepare.vault,
      api = await portable();
    const oldKey = (await (await recovery()).phraseProof(phrase, username)).wrapKey;
    const kek = await api.exportWrappingKey(reg.exportKey, username, row.vault_id);
    recoveryFields = {
      vaultId: row.vault_id,
      revision: row.revision,
      passwordWrap: await api.changeWrap(
        oldKey,
        row.recovery_wrap,
        "recovery",
        kek,
        "password",
        username,
        row.vault_id,
      ),
    };
  }
  return rawCall("/api/account/password/reset", {
    username,
    method,
    proof,
    registrationProof: reg.proof,
    ...recoveryFields,
  });
}
export async function accountLogout() {
  const [signedOut] = await Promise.all([
    rawCall("/api/account/logout", {}),
    portable().then(api => api.forgetPortableVault()).catch(() => {}),
  ]);
  return signedOut;
}
export async function accountPasswordChange(currentPassword, newInput) {
  const profile = await vaultProfile(),
    username = profile.username;
  if (!profile.enrolled)
    return rawCall("/api/account/password/change", { currentPassword, newPassword: newInput });
  const next = newPassword(newInput, username);
  if (next === currentPassword.normalize("NFC")) throw Error("password_unchanged");
  const row = profile.vault;
  if (!row?.password_wrap)
    throw Error("Restore your vault with the recovery phrase before changing your password.");
  const api = await portable();
  const current = await prove(rawCall, username, currentPassword, "step", {
    target: "/api/account/password/change",
  });
  const nextReg = await register(rawCall, username, next, "/api/account/password/change");
  const oldKey = await api.exportWrappingKey(current.exportKey, username, row.vault_id);
  const newKey = await api.exportWrappingKey(nextReg.exportKey, username, row.vault_id);
  const passwordWrap = await api.changeWrap(
    oldKey,
    row.password_wrap,
    "password",
    newKey,
    "password",
    username,
    row.vault_id,
  );
  const changed = await rawCall("/api/account/password/change", {
    currentPassword: current.proof,
    registrationProof: nextReg.proof,
    vaultId: row.vault_id,
    revision: row.revision,
    passwordWrap,
  });
  await api.forgetPortableVault();
  return changed;
}
export async function adoptVault(currentPassword, nextPassword, phrase, oldPassphrase) {
  const pending = beginVaultUnlock();
  const { username, enrolled } = await vaultProfile();
  if (enrolled) throw Error("This account already uses one-password sign-in.");
  const api = await portable(),
    rec = await recovery();
  const profile = await accountReviewKey();
  const { wrapKey, digest } = await rec.phraseProof(phrase, username);
  const jwk = await validatedLegacyKey(profile, phrase, username, oldPassphrase);
  if (nextPassword.normalize("NFC") === currentPassword.normalize("NFC"))
    throw Error("Choose a new password for one-password sign-in.");
  const registration = await register(rawCall, username, nextPassword, "/api/account/vault/transfer");
  const { vault, key } = await api.createPortableVault(username, registration.exportKey, wrapKey);
  const fields = jwk
    ? {
        keyId: profile.key.keyId,
        recipientWrap: await api.wrapLegacyRecipient(key, vault.vaultId, profile, jwk),
      }
    : {};
  await rawCall("/api/account/vault/transfer", {
    vault,
    ...fields,
    currentPassword,
    phraseDigest: digest,
    registrationProof: registration.proof,
  });
  return openCommittedVault(username, registration.exportKey, pending);
}
export async function transferHistoricRecipient(currentPassword, phrase, oldPassphrase) {
  const pending = beginVaultUnlock();
  const profile = await accountReviewKey();
  const { username } = await vaultProfile();
  const target = "/api/account/vault/transfer";
  const { proof, exportKey } = await prove(rawCall, username, currentPassword, "step", { target });
  const api = await portable();
  const current = await api.openPortableVault(username, exportKey, await vaultProfile(), pending);
  if (!current || !profile.key) throw Error("Review setup changed. Reload Security.");
  const jwk = await validatedLegacyKey(profile, phrase, username, oldPassphrase);
  const recipientWrap = await api.wrapLegacyRecipient(current.key, current.vaultId, profile, jwk);
  await rawCall(target, {
    currentPassword: proof,
    keyId: profile.key.keyId,
    revision: current.revision,
    recipientWrap,
  });
}
export async function restoreVault(currentPassword, phrase) {
  const pending = beginVaultUnlock();
  const profile = await vaultProfile(),
    row = profile.vault,
    username = profile.username;
  if (!row || row.password_wrap) throw Error("Recovery state changed. Reload the page.");
  const api = await portable(),
    target = "/api/account/vault/restore";
  const current = await prove(rawCall, username, currentPassword, "step", { target });
  const oldKey = (await (await recovery()).phraseProof(phrase, username)).wrapKey;
  const kek = await api.exportWrappingKey(current.exportKey, username, row.vault_id);
  const passwordWrap = await api.changeWrap(
    oldKey,
    row.recovery_wrap,
    "recovery",
    kek,
    "password",
    username,
    row.vault_id,
  );
  await rawCall(target, {
    currentPassword: current.proof,
    passwordWrap,
    vaultId: row.vault_id,
    revision: row.revision,
  });
  return openCommittedVault(username, current.exportKey, pending);
}
export async function recoveryVaultFields(currentPassword, nextRecoveryKey) {
  const profile = await vaultProfile();
  if (!profile.enrolled) return {};
  const row = profile.vault,
    username = profile.username;
  if (!row?.password_wrap)
    throw Error("Restore your vault with your existing phrase before replacing it.");
  // This challenge is consumed by the actual kit update below.
  const target = "/api/account/recovery/kit",
    active = await prove(rawCall, username, currentPassword, "step", { target });
  const api = await portable(),
    oldKey = await api.exportWrappingKey(active.exportKey, username, row.vault_id);
  return {
    currentPassword: active.proof,
    vaultId: row.vault_id,
    vaultRevision: row.revision,
    vaultRecoveryWrap: await api.changeWrap(
      oldKey,
      row.password_wrap,
      "password",
      nextRecoveryKey,
      "recovery",
      username,
      row.vault_id,
    ),
  };
}
export async function accountBilling(payload) {
  return call("/api/account/billing", payload);
}
export async function accountRecovery() {
  return call("/api/account/recovery");
}
export async function accountRecoveryKit(payload) {
  return call("/api/account/recovery/kit", payload);
}
export async function accountReviewKey(payload) {
  return call("/api/account/recovery/review-key", payload);
}
export async function accountSharing() {
  return call("/api/account/sharing");
}
export async function accountSharingRevoke(payload) {
  return call("/api/account/sharing/revoke", payload);
}
export async function accountOrganizations() {
  return call("/api/organizations");
}
export async function organizationState(orgId) {
  return call("/api/organizations/" + orgId);
}
export async function organizationAction(orgId, payload) {
  return call("/api/organizations/" + orgId + "/actions", payload);
}
export async function organizationInviteAccept(token) {
  return call("/api/organizations/invitations/accept", { token });
}
export async function adminState() {
  return call("/api/admin/state");
}
export async function adminAction(payload) {
  return call("/api/admin/actions", payload);
}
export async function mailboxConnect(provider) {
  return call("/api/workspace/actions", { action: "mailbox.connect", provider });
}
export const copy = async (text) => {
  await navigator.clipboard.writeText(text);
};
// The invite fragment is stripped before any application fetch runs and is held
// in memory only.
export function takeFragment(names) {
  const hash = location.hash.startsWith("#") ? location.hash.slice(1) : "";
  const params = new URLSearchParams(hash);
  const found = {};
  for (const name of names) if (params.has(name)) found[name] = params.get(name);
  if (history.replaceState && hash) history.replaceState(null, "", location.pathname + location.search);
  return found;
}
// Zero any buffer-like value a field held once its purpose is done.
export function clearFields(form, names) {
  for (const name of names) {
    const field = form.elements[name];
    if (field) field.value = "";
  }
}
