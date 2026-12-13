import commonPasswords from "../../identity/vendor/common-passwords.txt";
const common = new Set(
  commonPasswords
    .split(/\r?\n/)
    .filter((l) => l && !l.startsWith("#"))
    .map((l) => l.normalize("NFC").toLowerCase()),
);
const server = "Semality managed credential v1";
export const portable = () => import("/review/portable-vault.js");
export const recovery = () => import("/review/recovery.js");
const invalid = (code) => Object.assign(new Error(code), { code });
export function newPassword(value, username) {
  const normalized = String(value).normalize("NFC"),
    lower = normalized.toLowerCase();
  if (!normalized.isWellFormed() || [...normalized].length < 15 || [...normalized].length > 128)
    throw invalid("invalid_password");
  if (lower === username.toLowerCase() || lower === "semality" || common.has(lower))
    throw invalid("weak_password");
  return normalized;
}
function workerCall(operation, input) {
  return new Promise((resolve, reject) => {
    const worker = new Worker("/dashboard/opaque-worker.js", { type: "module" });
    const finish = () => {
      clearTimeout(timer);
      worker.terminate();
    };
    const unavailable = () => {
      finish();
      reject(invalid("opaque_unavailable"));
    };
    const timer = setTimeout(unavailable, 30_000);
    worker.onerror = worker.onmessageerror = unavailable;
    worker.onmessage = ({ data }) => {
      finish();
      if (data) resolve(data);
      else reject(invalid(operation === "finishLogin" ? "invalid_credentials" : "opaque_unavailable"));
    };
    try { worker.postMessage({ operation, input }); }
    catch { unavailable(); }
  });
}
export async function prove(call, username, password, purpose, extra = {}) {
  password = password.normalize("NFC");
  const { clientLoginState, startLoginRequest } = await workerCall("startLogin", { password });
  const { loginResponse, challenge } = await call("/api/account/opaque/start", {
    username,
    purpose,
    startLoginRequest,
    ...extra,
  });
  const { finishLoginRequest, exportKey } = await workerCall("finishLogin", {
    password,
    clientLoginState,
    loginResponse,
    identifiers: { client: username, server },
    keyStretching: "memory-constrained",
  });
  return { proof: { challenge, finishLoginRequest }, exportKey };
}
export async function register(call, username, input, target) {
  const password = newPassword(input, username);
  const { clientRegistrationState, registrationRequest } = await workerCall("startRegistration", {
    password,
  });
  const { registrationResponse } = await call("/api/account/opaque/start", {
    purpose: "registration",
    username,
    registrationRequest,
  });
  const { registrationRecord, exportKey } = await workerCall("finishRegistration", {
    password,
    clientRegistrationState,
    registrationResponse,
    identifiers: { client: username, server },
    keyStretching: "memory-constrained",
  });
  const checked = await prove(call, username, password, "register", { registrationRecord, target });
  if (checked.exportKey !== exportKey) throw invalid("invalid_vault");
  return checked;
}
export async function validatedLegacyKey(profile, phrase, username, oldPassphrase) {
  if (!profile.key) return null;
  if (profile.recoveryWrap) {
    const api = await recovery(),
      { wrapKey } = await api.phraseProof(phrase, username);
    return api.unwrapPrivateKey(
      profile.recoveryWrap,
      wrapKey,
      {
        tenant: profile.tenant,
        recipient: profile.recipient,
        keyId: profile.key.keyId,
        kitVersion: profile.kitVersion,
      },
      profile.key.publicKey,
    );
  }
  const { unlockKey } = await import("/review/keyring.js");
  const result = await unlockKey(profile, oldPassphrase);
  return result.jwk;
}
