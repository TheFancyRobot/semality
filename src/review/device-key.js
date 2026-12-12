import { createKey, importPrivate } from "./keyring.js";

const slot = ({ tenant, recipient, key }) => [tenant, recipient, key.keyId];

// Key slots are arrays. This separate scalar invalidates in-flight saves, even
// for a sign-in that has not yet identified the account.
const lockGeneration = "lock-generation";

async function withKeys(mode, operation) {
  const db = await new Promise((resolve, reject) => {
    const request = indexedDB.open("semality-review-device", 1);
    request.onupgradeneeded = () => request.result.createObjectStore("keys");
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  try {
    return await new Promise((resolve, reject) => {
      const tx = db.transaction("keys", mode);
      const request = operation(tx.objectStore("keys"));
      tx.oncomplete = () => resolve(request.result);
      tx.onabort = () => reject(tx.error);
    });
  } finally {
    db.close();
  }
}

export const rememberedKey = (profile) =>
  withKeys("readonly", store => store.get(slot(profile))).catch(() => null);
export const forgetKey = (profile) => withKeys("readwrite", store => {
  store.put(crypto.randomUUID(), lockGeneration);
  return store.delete(slot(profile));
});

// Capture this before asking for credentials. The generation check and put
// share a transaction, so a concurrent forget either wins first or deletes
// the just-written key. A storage failure still permits an in-memory reader.
export async function beginKeySave(current = () => true) {
  let generation;
  try {
    generation = await withKeys("readonly", store => store.get(lockGeneration));
  } catch {
    return async () => false;
  }
  return async (profile, key) => {
    let cancelled = false;
    try {
      await withKeys("readwrite", store => {
        const check = store.get(lockGeneration);
        check.onsuccess = () => {
          if (!current() || check.result !== generation) {
            cancelled = true;
            return;
          }
          // CryptoKey cloning can fail synchronously, before a request exists.
          try { store.put(key, slot(profile)); }
          catch { store.transaction.abort(); }
        };
        return check;
      });
    } catch {
      return false;
    }
    if (cancelled) throw new DOMException("Review unlock cancelled.", "AbortError");
    return true;
  };
}

export async function enrollKey(profile, phrase, username, register, { remember = true, current } = {}) {
  const save = remember && await beginKeySave(current);
  const { phraseProof, wrapPrivateKey } = await import("./recovery.js");
  const { wrapKey, digest: phraseDigest } = await phraseProof(phrase, username);
  // The existing key contract requires a PBES2 wrap. Its random secret is
  // discarded because the recovery phrase supplies the portable wrap.
  const { jwk, keyId, publicKey, wrappedPrivateKey } = await createKey(crypto.randomUUID());
  const { tenant, recipient, kitVersion } = profile;
  const recoveryWrap = await wrapPrivateKey(jwk, wrapKey, { tenant, recipient, keyId, kitVersion });
  const written = await register({ publicKey, wrappedPrivateKey, recoveryWrap, kitVersion, phraseDigest });
  if (written.keyId !== keyId) throw new Error("Review key registration changed");
  const enrolled = { ...profile, key: { keyId, publicKey }, recoveryWrap };
  const key = await importPrivate(jwk);
  if (save) await save(enrolled, key);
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

export async function restoreKey(profile, phrase, username, current) {
  const save = await beginKeySave(current);
  const deviceKey = await importPrivate(await recoverPrivateKey(profile, phrase, username));
  return { key: deviceKey, remembered: await save(profile, deviceKey) };
}
