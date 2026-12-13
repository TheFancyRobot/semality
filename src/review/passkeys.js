import { accountCall } from "/dashboard/account.js";
import { beginKeySave } from "./device-key.js";
import { importPrivate } from "./keyring.js";

const endpoint = "/api/account/passkeys/";
const profileURL = "/api/account/recovery/review-key";
const prfInput = new TextEncoder().encode("Semality review unlock v1");
export const supportsPasskeys = () =>
  window.isSecureContext &&
  typeof window.PublicKeyCredential?.parseRequestOptionsFromJSON ===
    "function" &&
  typeof window.PublicKeyCredential?.parseCreationOptionsFromJSON ===
    "function" &&
  !/^[\d.]+$/.test(location.hostname) &&
  !location.hostname.includes(":");

// Explicitly serialize only the public WebAuthn proof. PRF output belongs to the browser.
export function publicProof(credential) {
  const { id, rawId, type, response } = credential.toJSON();
  return { id, rawId, type, response, clientExtensionResults: {} };
}
async function assertion(purpose, id) {
  const options = await accountCall(endpoint + "options", { purpose, id });
  const publicKey = PublicKeyCredential.parseRequestOptionsFromJSON(options);
  publicKey.extensions = { prf: { eval: { first: prfInput } } };
  return navigator.credentials.get({ publicKey });
}
async function wrapKey(credential) {
  const bytes = credential.getClientExtensionResults().prf?.results?.first;
  if (!bytes)
    throw new DOMException(
      "This passkey can sign in. Use your recovery phrase to open saved reviews on this device.",
      "NotSupportedError",
    );
  return crypto.subtle.importKey("raw", bytes, { name: "AES-GCM" }, false, [
    "encrypt",
    "decrypt",
  ]);
}
const binding = (profile) => ({
  tenant: profile.tenant,
  recipient: profile.recipient,
  keyId: profile.key.keyId,
  kitVersion: "1",
});
async function openWrap(profile, encrypted, credential, saveVault) {
  if (encrypted?.startsWith("vault1.")) {
    const portable = await import("./portable-vault.js");
    return portable.openPasskeyVault(encrypted, await wrapKey(credential), credential.id,
      await accountCall("/api/account/vault"), profile, saveVault);
  }
  const { unwrapPrivateKey } = await import("./recovery.js");
  const jwk = await unwrapPrivateKey(
    encrypted,
    await wrapKey(credential),
    binding(profile),
    profile.key.publicKey,
  );
  return importPrivate(jwk);
}
export const registrationOptions = (password) =>
  accountCall(endpoint + "options", {
    purpose: "register",
    currentPassword: password,
  });
export async function registerPasskey(options) {
  const publicKey = PublicKeyCredential.parseCreationOptionsFromJSON(options);
  publicKey.extensions = { ...publicKey.extensions, prf: {} };
  const credential = await navigator.credentials.create({ publicKey });
  await accountCall(endpoint + "finish", {
    credential: publicProof(credential),
  });
  return credential.id;
}
export async function enablePasskeyUnlock(id, profile, jwk, portable) {
  const { wrapPrivateKey } = await import("./recovery.js");
  const credential = await assertion("unlock", id);
  if (credential.id !== id)
    throw Error("Select the passkey you are setting up.");
  if (!credential.getClientExtensionResults().prf?.results?.first) {
    await accountCall(endpoint + "finish", { credential: publicProof(credential) });
    return { browserKey: await importPrivate(jwk), linked: false };
  }
  const wrapped = portable ? await portable.wrap(await wrapKey(credential), id) : await wrapPrivateKey(
    jwk,
    await wrapKey(credential),
    binding(profile),
  );
  const key = portable ? await importPrivate(jwk) : await openWrap(profile, wrapped, credential);
  await accountCall(endpoint + "finish", {
    credential: publicProof(credential),
    reviewWrap: wrapped,
  });
  return { browserKey: key, linked: true };
}
export async function unlockWithPasskey(profile, current) {
  const saveVault = profile.portable && await (await import("./portable-vault.js")).beginVaultUnlock(current);
  const credential = await assertion("unlock");
  const { reviewWrap } = await accountCall(endpoint + "finish", {
    credential: publicProof(credential),
  });
  return openWrap(profile, reviewWrap, credential, saveVault);
}
export async function signInWithPasskey() {
  const save = await beginKeySave();
  const saveVault = await (await import("./portable-vault.js")).beginVaultUnlock().catch(() => null);
  const credential = await assertion("login");
  const { reviewWrap } = await accountCall(endpoint + "finish", {
    credential: publicProof(credential),
  });
  if (!reviewWrap) return;
  let profile;
  try {
    profile = await accountCall(profileURL);
    const key = await openWrap(profile, reviewWrap, credential, saveVault);
    if (profile.portable) return;
    if (await save(profile, key)) return;
  } catch (error) {
    if (error.name === "NotSupportedError")
      return profile?.passwordUnlock ? "Signed in. Use your account password to open saved reviews on this device."
        : "Signed in. Use your recovery phrase to open saved reviews on this device.";
    if (error.name === "AbortError") return "Signed in. Action Items is locked.";
    /* Account sign-in succeeded even when local unlock is unavailable. */
  }
  return "Signed in. Open Action Items and choose Unlock with a passkey.";
}
