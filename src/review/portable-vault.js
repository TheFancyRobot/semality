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
let active = null;
const channel = typeof BroadcastChannel === "function" ? new BroadcastChannel("semality-vault-lock") : null;
channel?.addEventListener("message", event => {
  if (event.data === "lock") active = null;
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
async function slot(op, lease, key) {
  const db = await new Promise((resolve, reject) => {
    const r = indexedDB.open("semality-account-vault", 1);
    r.onupgradeneeded = () => r.result.createObjectStore("session");
    r.onerror = () => reject(r.error);
    r.onsuccess = () => resolve(r.result);
  });
  try {
    return await new Promise((resolve, reject) => {
      const tx = db.transaction("session", op === "get" ? "readonly" : "readwrite"),
        store = tx.objectStore("session");
      const request = op === "put" ? store.put({ lease, key }, "current") : store.get("current");
      if (op === "forget")
        request.onsuccess = () => {
          if (!lease || request.result?.lease === lease) store.delete("current");
        };
      tx.oncomplete = () => resolve(request.result?.lease === lease ? request.result.key : null);
      tx.onabort = () => reject(tx.error);
    });
  } finally {
    db.close();
  }
}
export async function openPortableVault(username, exportKey, profile) {
  const row = profile.vault;
  if (!row || !row.password_wrap || profile.username !== username) return null;
  const kek = await exportWrappingKey(exportKey, username, row.vault_id);
  const raw = await decrypt(kek, row.password_wrap, aad(username, row.vault_id, "password"));
  try {
    const key = await importVault(raw);
    active = { key, username, lease: profile.lease, vaultId: row.vault_id, revision: row.revision };
    await slot("put", profile.lease, key).catch(() => {});
    return active;
  } finally {
    raw.fill(0);
  }
}
export async function unlockedVaultKey(username) {
  const response = await fetch("/api/account/vault", {
    credentials: "same-origin",
    redirect: "error",
    cache: "no-store",
  });
  if (!response.ok) {
    if (response.status === 401) {
      active = null;
      await slot("forget", "").catch(() => {});
    }
    return null;
  }
  const profile = await response.json();
  if (!profile.vault?.password_wrap) {
    await forgetPortableVault();
    return null;
  }
  if (username && profile.username !== username) return null;
  const { vault, lease } = profile;
  const key = active?.lease === lease ? active.key : await slot("get", lease).catch(() => null);
  if (!key) return null;
  active = { key, lease, username: profile.username, vaultId: vault.vault_id, revision: vault.revision };
  return { ...active, profile };
}
export async function forgetPortableVault() {
  active = null;
  await slot("forget", "").catch(() => {});
  channel?.postMessage("lock");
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
  const { readPrivateBytes } = await import("./keyring.js");
  const raw = await decrypt(
    current.key,
    row.recipient_wrap,
    aad("recipient", current.vaultId, profile.tenant, profile.recipient, row.recipient_id),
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
