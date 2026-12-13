// This module is served at one same-origin URL for both dashboard and reader.
const utf8 = new TextEncoder();
const b64 = (bytes) =>
  btoa(String.fromCharCode(...bytes))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "");
const unb64 = (text) =>
  Uint8Array.from(atob(text.replaceAll("-", "+").replaceAll("_", "/")), (c) => c.charCodeAt(0));
const aad = (...parts) => utf8.encode(JSON.stringify(["semality/portable-vault/v1", ...parts]));
// Keep a memory-only session when the browser disables IndexedDB.
let memorySession = null;
let epoch = 0;
let lockController = new AbortController();
export const vaultLockSignal = () => lockController.signal;
export const vaultLockGeneration = () => epoch;
function invalidate() {
  epoch++;
  memorySession = null;
  const previous = lockController;
  lockController = new AbortController();
  previous.abort();
}
const channel = typeof BroadcastChannel === "function" ? new BroadcastChannel("semality-vault-lock") : null;
channel?.addEventListener("message", event => {
  if (event.data === "lock") invalidate();
});
async function encrypt(key, bytes, context) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const boxed = new Uint8Array(
    await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: context }, key, bytes),
  );
  return b64(new Uint8Array([...iv, ...boxed]));
}
async function decrypt(key, box, context) {
  const bytes = unb64(box);
  return new Uint8Array(
    await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: bytes.subarray(0, 12), additionalData: context },
      key,
      bytes.subarray(12),
    ),
  );
}
export async function exportWrappingKey(exportKey, username, vaultId) {
  const raw = unb64(exportKey);
  try {
    const secret = await crypto.subtle.importKey("raw", raw, "HKDF", false, ["deriveKey"]);
    return await crypto.subtle.deriveKey(
      { name: "HKDF", hash: "SHA-512", salt: aad(username, vaultId), info: aad("password") },
      secret,
      { name: "AES-GCM", length: 256 },
      false,
      ["encrypt", "decrypt"],
    );
  } finally {
    raw.fill(0);
  }
}
async function importVault(raw) {
  if (raw.length !== 32) throw new Error("invalid_vault");
  return crypto.subtle.importKey("raw", raw, "AES-GCM", false, ["encrypt", "decrypt"]);
}
export async function changeWrap(oldKey, oldBox, oldUse, newKey, newUse, username, vaultId) {
  const plain = await decrypt(oldKey, oldBox, aad(username, vaultId, oldUse));
  try {
    const boxed = await encrypt(newKey, plain, aad(username, vaultId, newUse));
    const checked = await decrypt(newKey, boxed, aad(username, vaultId, newUse));
    try {
      if (checked.length !== 32 || !checked.every((b, i) => b === plain[i]))
        throw new Error("invalid_vault");
      return boxed;
    } finally {
      checked.fill(0);
    }
  } finally {
    plain.fill(0);
  }
}
export async function createPortableVault(username, exportKey, recoveryKey) {
  const vaultId = crypto.randomUUID(),
    raw = crypto.getRandomValues(new Uint8Array(32));
  try {
    const passwordKey = await exportWrappingKey(exportKey, username, vaultId);
    const passwordWrap = await encrypt(passwordKey, raw, aad(username, vaultId, "password"));
    const recoveryWrap = await changeWrap(
      passwordKey,
      passwordWrap,
      "password",
      recoveryKey,
      "recovery",
      username,
      vaultId,
    );
    return { vault: { vaultId, passwordWrap, recoveryWrap }, key: await importVault(raw) };
  } finally {
    raw.fill(0);
  }
}
async function slot(op, lease, key, guard) {
  const db = await new Promise((resolve, reject) => {
    const r = indexedDB.open("semality-account-vault", 1);
    r.onupgradeneeded = () => r.result.createObjectStore("session");
    r.onerror = () => reject(r.error);
    r.onsuccess = () => resolve(r.result);
  });
  try {
    return await new Promise((resolve, reject) => {
      const read = op === "get" || op === "generation";
      const tx = db.transaction("session", read ? "readonly" : "readwrite");
      const store = tx.objectStore("session");
      const request = store.get(op === "get" ? "current" : "generation");
      let result;
      request.onsuccess = () => {
        if (op === "generation") result = request.result;
        else if (op === "get") result = request.result?.lease === lease ? request.result.key : null;
        else if (op === "forget") {
          store.put({ id: crypto.randomUUID(), at: performance.timeOrigin + performance.now() }, "generation");
          store.delete("current");
        } else if (guard.current() && guard.id === (request.result?.id ?? request.result)) {
          store.put({ lease, key }, "current");
          result = true;
        }
      };
      tx.oncomplete = () => resolve(result);
      tx.onabort = () => reject(tx.error);
    });
  } finally {
    db.close();
  }
}
// Queue the snapshot synchronously, before an IDB connection or password exchange can yield.
function generationOperation(op) {
  const access = () => slot(op);
  return navigator.locks ? navigator.locks.request("semality-vault-generation", access) : access();
}
const unavailable = Symbol("IndexedDB unavailable");
export async function beginVaultUnlock(current = () => true) {
  const started = epoch;
  const began = performance.timeOrigin + performance.now();
  const generation = await generationOperation("generation").catch(() => unavailable);
  const guard = {
    id: generation?.id ?? generation,
    current: () => started === epoch && (navigator.locks || !(generation?.at >= began)) && current(),
  };
  return async (key, lease) => {
    if (guard.current()) {
      if (generation === unavailable) {
        memorySession = { key, lease };
        return;
      }
      if (await slot("put", lease, key, guard) && guard.current()) return;
    }
    throw new DOMException("Review unlock cancelled.", "AbortError");
  };
}
export async function preparePasskeyVault(profile, wrappingKey, method, recipient) {
  const {username, vault} = profile;
  const box = method === "password" ? vault.password_wrap : vault.recovery_wrap;
  if (!vault.password_wrap || !box || vault.recipient_id !== recipient.key?.keyId)
    throw Error("Review vault changed");
  const raw = await decrypt(wrappingKey, box, aad(username, vault.vault_id, method));
  try {
    const key = await importVault(raw);
    const jwk = await readLegacyJwk(recipient, key, vault);
    return {
      jwk,
      async wrap(prf, id) {
        const sealed = await changeWrap(wrappingKey, box, method, prf, "passkey/" + id, username, vault.vault_id);
        return "vault1." + vault.vault_id + "." + sealed;
      },
    };
  } finally { raw.fill(0); }
}

export async function openPasskeyVault(box, prf, id, state, recipient, save) {
  const [version, vaultId, sealed] = box.split(".");
  const {vault, username, lease} = state;
  if (version !== "vault1" || !vault?.password_wrap || vault.vault_id !== vaultId ||
      vault.recipient_id !== recipient.key?.keyId) throw Error("Review vault changed");
  const raw = await decrypt(prf, sealed, aad(username, vaultId, "passkey/" + id));
  try {
    const key = await importVault(raw);
    const jwk = await readLegacyJwk(recipient, key, vault);
    const legacyKey = await (await import("./keyring.js")).importPrivate(jwk);
    await save(key, lease);
    return legacyKey;
  } finally { raw.fill(0); }
}

export async function openPortableVault(username, exportKey, profile, pending = beginVaultUnlock()) {
  const row = profile.vault;
  if (!row || !row.password_wrap || profile.username !== username) return null;
  const kek = await exportWrappingKey(exportKey, username, row.vault_id);
  const raw = await decrypt(kek, row.password_wrap, aad(username, row.vault_id, "password"));
  try {
    const key = await importVault(raw);
    await (await pending)(key, profile.lease);
    return { key, username, lease: profile.lease, vaultId: row.vault_id, revision: row.revision };
  } finally {
    raw.fill(0);
  }
}
export async function openVaultWithRecovery(profile, phrase, current) {
  const pending = beginVaultUnlock(current);
  const response = await fetch("/api/account/vault", { credentials:"same-origin", cache:"no-store", redirect:"error" });
  if (!response.ok) throw Error("Review vault unavailable");
  const {username, vault, lease} = await response.json();
  if (!vault?.password_wrap || username !== profile.portable.username || vault.vault_id !== profile.portable.vaultId ||
      vault.revision !== profile.portable.revision) throw Error("Review vault changed");
  const {phraseProof} = await import("./recovery.js");
  const {wrapKey} = await phraseProof(phrase,username);
  const raw = await decrypt(wrapKey,vault.recovery_wrap,aad(username,vault.vault_id,"recovery"));
  try { await (await pending)(await importVault(raw),lease); }
  finally { raw.fill(0); }
}
export async function unlockedVaultKey(username) {
  const started = epoch;
  const response = await fetch("/api/account/vault", {
    credentials: "same-origin",
    redirect: "error",
    signal: AbortSignal.timeout(30_000),
    cache: "no-store",
  });
  if (!response.ok) return null;
  const profile = await response.json();
  if (!profile.vault?.password_wrap) return null;
  if (username && profile.username !== username) return null;
  const { vault, lease } = profile;
  const key = await slot("get", lease).catch(() => null) ?? (memorySession?.lease === lease ? memorySession.key : null);
  if (!key || started !== epoch) return null;
  return { key, lease, username: profile.username, vaultId: vault.vault_id, revision: vault.revision, profile };
}
export async function forgetPortableVault({ explicit = false } = {}) {
  invalidate();
  try { await generationOperation("forget"); }
  catch (error) { if (explicit) throw error; }
  finally { channel?.postMessage("lock"); }
}
export async function wrapLegacyRecipient(key, vaultId, profile, jwk) {
  const { readPrivateBytes, privateBytes } = await import("./keyring.js");
  const data = privateBytes(jwk);
  const context = aad("recipient", vaultId, profile.tenant, profile.recipient, profile.key.keyId);
  try {
    const box = await encrypt(key, data, context),
      checked = await decrypt(key, box, context);
    try {
      await readPrivateBytes(checked, profile.key.publicKey, profile.key.keyId);
    } finally {
      checked.fill(0);
    }
    return box;
  } finally {
    data.fill(0);
  }
}
export async function openLegacyJwk(profile) {
  if (!profile.key) return null;
  const current = await unlockedVaultKey();
  const row = current?.profile.vault;
  if (!row || row.recipient_id !== profile.key.keyId) return null;
  return readLegacyJwk(profile, current.key, row);
}
async function readLegacyJwk(profile, key, row) {
  const { readPrivateBytes } = await import("./keyring.js");
  const raw = await decrypt(
    key,
    row.recipient_wrap,
    aad("recipient", row.vault_id, profile.tenant, profile.recipient, row.recipient_id),
  );
  try {
    return await readPrivateBytes(raw, profile.key.publicKey, row.recipient_id);
  } finally {
    raw.fill(0);
  }
}

export async function openLegacyRecipient(profile) {
  const jwk = await openLegacyJwk(profile);
  return jwk && (await import("./keyring.js")).importPrivate(jwk);
}
