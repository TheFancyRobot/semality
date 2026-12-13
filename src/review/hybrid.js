const utf8 = new TextEncoder();
const empty = new Uint8Array();
const suite = "semality-hpke-mlkem768x25519-hkdfsha256-chacha20poly1305-v1";

// Keep the WASM instance warm for a batch of reviews. Release its heap on
// lock, on a worker failure, or once the reader is idle.
let activeWorker, idleTimer, serial = 0;
const pending = new Map();
function releaseWorker() {
  clearTimeout(idleTimer);
  activeWorker?.terminate();
  activeWorker = undefined;
  for (const { timer, reject } of pending.values()) {
    clearTimeout(timer);
    reject(Error("Review encryption unavailable"));
  }
  pending.clear();
}

function invoke(op, key = empty, info = empty, payload = empty, owner) {
  clearTimeout(idleTimer);
  if (!activeWorker) {
    activeWorker = new Worker("/review/hpke-worker.js", { type: "module" });
    const worker = activeWorker;
    worker.onmessage = ({ data }) => {
      if (activeWorker !== worker) return;
      if (data.unavailable) return releaseWorker();
      const request = pending.get(data.id);
      if (!request) { data.result?.fill?.(0); return; }
      clearTimeout(request.timer);
      pending.delete(data.id);
      if (data.error) request.reject(Error("Review encryption failed"));
      else request.resolve(data.result);
      if (!pending.size) idleTimer = setTimeout(releaseWorker, 20_000);
    };
    worker.onerror = worker.onmessageerror = () => { if (activeWorker === worker) releaseWorker(); };
  }
  return new Promise((resolve, reject) => {
    const id = ++serial;
    // A stalled WASM download or a worker that closes before replying must
    // release its callers so the owner can retry with a fresh worker.
    const timer = setTimeout(releaseWorker, 30_000);
    pending.set(id, { resolve, reject, timer, owner });
    try { activeWorker.postMessage({ id, op, key, info, payload }); }
    catch (e) {
      clearTimeout(timer);
      pending.delete(id);
      reject(e);
    }
  });
}

export function encodeBytes(bytes) {
  return bytes.toBase64({ alphabet: "base64url", omitPadding: true });
}

export function decodeBytes(text, limit) {
  if (typeof text !== "string" || text.length > Math.ceil(limit * 4 / 3) ||
    !/^[A-Za-z0-9_-]+$/.test(text)) throw Error("Invalid review data");
  const bytes = Uint8Array.fromBase64(text, { alphabet: "base64url" });
  if (bytes.length > limit || encodeBytes(bytes) !== text) throw Error("Invalid review data");
  return bytes;
}

export const reviewInfo = (keyId, tenant, recipient, account, object, type) =>
  utf8.encode(JSON.stringify([suite, keyId, tenant, recipient, account, object, type]));

export async function hybridKeyId(publicKey) {
  if (publicKey.length !== 1216) throw Error("Invalid review public key");
  return "pq1-" + encodeBytes(new Uint8Array(await crypto.subtle.digest("SHA-256", publicKey)));
}

const wrapContext = (tenant, recipient, keyId) =>
  utf8.encode(JSON.stringify(["semality-review-seed-v1", suite, tenant, recipient, keyId]));

export async function createHybridRecipient(vaultKey, tenant, recipient) {
  const { publicKey, seed } = await invoke("generate");
  try {
    const keyId = await hybridKeyId(publicKey);
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const encrypted = await crypto.subtle.encrypt(
      { name: "AES-GCM", iv, additionalData: wrapContext(tenant, recipient, keyId) }, vaultKey, seed,
    );
    const card = { keyId, publicKey: encodeBytes(publicKey), seedWrap: encodeBytes(iv) + "." + encodeBytes(new Uint8Array(encrypted)) };
    const restored = await restoreHybridRecipient(vaultKey, tenant, recipient, card);
    return { card, ...restored };
  } finally {
    seed.fill(0);
  }
}

export async function restoreHybridRecipient(vaultKey, tenant, recipient, card) {
  const publicKey = decodeBytes(card.publicKey, 1216);
  if (await hybridKeyId(publicKey) !== card.keyId) throw Error("Review key mismatch");
  const parts = card.seedWrap.split(".");
  if (parts.length !== 2) throw Error("Invalid review key wrap");
  const iv = decodeBytes(parts[0], 12);
  const ciphertext = decodeBytes(parts[1], 48);
  if (iv.length !== 12 || ciphertext.length !== 48) throw Error("Invalid review key wrap");
  const seed = new Uint8Array(await crypto.subtle.decrypt(
    { name: "AES-GCM", iv, additionalData: wrapContext(tenant, recipient, card.keyId) }, vaultKey, ciphertext,
  ));
  try {
    if (encodeBytes(await invoke("public", seed)) !== card.publicKey) throw Error("Review key mismatch");
    const owner = {};
    let cleared = false;
    const use = (op, key, info, data) => {
      if (cleared) return Promise.reject(Error("Review vault locked"));
      return invoke(op, key, info, data, owner);
    };
    return {
      keyId: card.keyId,
      open: (info, data) => use("open", seed, info, data),
      seal: (info, data) => use("seal", publicKey, info, data),
      clear: () => {
        cleared = true;
        seed.fill(0);
        for (const [id, request] of pending) {
          if (request.owner !== owner) continue;
          clearTimeout(request.timer);
          pending.delete(id);
          request.reject(Error("Review vault locked"));
        }
        if (!pending.size) releaseWorker();
      },
    };
  } catch (e) {
    seed.fill(0);
    throw e;
  }
}

export async function openHybridRecord(vault, ref, envelope, type, format = "srev2") {
  const parts = envelope.split(".");
  if (parts.length !== 3 || parts[0] !== format || parts[1] !== vault.hybrid?.keyId) {
    throw Error("Unavailable review encryption key");
  }
  const info = reviewInfo(parts[1], vault.tenant, vault.recipient, ref.accountId, ref.messageId, type);
  const plaintext = await vault.hybrid.open(info, decodeBytes(parts[2], 8 << 20));
  try {
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(plaintext));
  } finally {
    plaintext.fill(0);
  }
}

// Reopen the persisted wrap before activation, then prove this browser holds
// both the legacy recipient and the new hybrid seed. Competing enrollments
// converge by restoring the key registered by the winning session.
export async function managedHybrid(profile, legacyKey, call, readVault) {
  if (!profile.portable) return null;
  if (!readVault) ({ unlockedVaultKey: readVault } = await import("/review/portable-vault.js"));
  const portable = await readVault(profile.portable.username);
  if (!portable || portable.vaultId !== profile.portable.vaultId || portable.revision !== profile.portable.revision) return null;
  const { tenant, recipient } = profile;
  const restore = (card) => {
    if (card.vaultId !== portable.vaultId) throw Error("Review vault changed");
    return restoreHybridRecipient(portable.key, tenant, recipient, card);
  };
  if (profile.hybrid) return restore(profile.hybrid);
  if (profile.hybridEnrollmentPaused) return null;
  const newKey = await createHybridRecipient(portable.key, tenant, recipient);
  const path = "/api/account/recovery/hybrid/";
  try {
    const request = { ...newKey.card, vaultId: portable.vaultId, revision: portable.revision, legacyId: profile.key.keyId };
    const { legacy, box, challenge } = await call(path + "begin", request);
    const previous = new Uint8Array(await crypto.subtle.decrypt(
      { name: "RSA-OAEP", label: utf8.encode("semality-hybrid-enrollment-v1") }, legacyKey, decodeBytes(legacy, 384),
    ));
    try {
      const hybrid = await openHybridRecord({ tenant, recipient, hybrid: newKey },
        { accountId: portable.vaultId, messageId: challenge }, box, "semality-hybrid-enrollment-v1");
      await call(path + "finish", { legacy: encodeBytes(previous), hybrid });
    } finally { previous.fill(0); }
    return newKey;
  } catch (error) {
    newKey.clear();
    if (error.status === 409) {
      const current = await call("/api/account/recovery/review-key");
      if (current.hybrid) return restore(current.hybrid);
    }
    throw error;
  }
}

// Confirm both layers and the exact old ciphertext on this device before the
// server can commit its own immutable staged envelope.
export class InvalidArchivedReview extends Error {}

export async function confirmArchive(vault, staged) {
  const { openLegacyRecord } = await import("./keyring.js");
  const {account,object,type,envelope} = staged;
  const ref = {accountId:account,messageId:object};
  const {jwe:old,ticket} = await openHybridRecord(vault,ref,envelope,type + "/archive-v1","srev2a");
  if (typeof old !== "string" || typeof ticket !== "string" || !/^[a-zA-Z0-9_-]{43}$/.test(ticket)) throw new InvalidArchivedReview("Invalid archived review");
  try {
    await openLegacyRecord(vault,ref,old,type);
  } catch (error) {
    if (error.code === "ERR_JWE_DECRYPTION_FAILED" || error.code === "ERR_JWE_INVALID" ||
        error.code === "ERR_JOSE_ALG_NOT_ALLOWED" || error instanceof SyntaxError ||
        error.message === "Review source mismatch") throw new InvalidArchivedReview("Invalid archived review");
    throw error;
  }
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256",utf8.encode(ticket+"\0"+old)));
  return digest.toHex();
}
