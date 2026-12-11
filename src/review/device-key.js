import { createKey, importPrivate } from "./keyring.js";

const slot = ({ tenant, recipient, key }) => [tenant, recipient, key.keyId];

async function deviceKey(profile, operation) {
  const db = await new Promise((resolve, reject) => {
    const request = indexedDB.open("semality-review-device", 1);
    request.onupgradeneeded = () => request.result.createObjectStore("keys");
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  try {
    return await new Promise((resolve, reject) => {
      const tx = db.transaction("keys", operation ? "readwrite" : "readonly");
      const store = tx.objectStore("keys");
      const id = slot(profile);
      const request = operation === "forget" ? store.delete(id)
        : operation ? store.put(operation, id) : store.get(id);
      tx.oncomplete = () => resolve(request.result);
      tx.onabort = () => reject(tx.error);
    });
  } finally {
    db.close();
  }
}

export const rememberedKey = (profile) => deviceKey(profile).catch(() => null);
export const forgetKey = (profile) => deviceKey(profile, "forget");

// IndexedDB may be disabled. The open page can still use the in-memory key.
export const rememberKey = (profile, key) => deviceKey(profile, key).then(() => true, () => false);

export async function enrollKey(profile, phrase, username, register) {
  const { phraseProof, wrapPrivateKey } = await import("./recovery.js");
  const { wrapKey, digest: phraseDigest } = await phraseProof(phrase, username);
  // The existing key contract requires a PBES2 wrap. Its random secret is
  // discarded because the recovery phrase supplies the portable wrap.
  const { jwk, keyId, publicKey, wrappedPrivateKey } = await createKey(crypto.randomUUID());
  const { tenant, recipient, kitVersion } = profile;
  const recoveryWrap = await wrapPrivateKey(jwk, wrapKey, { tenant, recipient, keyId, kitVersion });
  const written = await register({ publicKey, wrappedPrivateKey, recoveryWrap, kitVersion, phraseDigest });
  if (written.keyId !== keyId) throw new Error("Review key registration changed");
  const enrolled = { ...profile, key: { keyId, publicKey } };
  const key = await importPrivate(jwk);
  await rememberKey(enrolled, key);
  return { profile: enrolled, key };
}

export async function recoverPrivateKey(profile, phrase, username) {
  const { phraseProof, unwrapPrivateKey } = await import("./recovery.js");
  const { wrapKey } = await phraseProof(phrase, username);
  const { key, tenant, recipient, kitVersion, recoveryWrap } = profile;
  return unwrapPrivateKey(
    recoveryWrap,
    wrapKey,
    { keyId: key.keyId, tenant, recipient, kitVersion },
    key.publicKey,
  );
}

export async function restoreKey(profile, phrase, username) {
  const deviceKey = await importPrivate(await recoverPrivateKey(profile, phrase, username));
  return { key: deviceKey, remembered: await rememberKey(profile, deviceKey) };
}
