// Browser-only recovery kit. The 24-word phrase never leaves this module, the
// review-wrap key is imported non-extractable, and nothing here transmits a
// phrase, derived key, private JWK or review passphrase to any server.
import { CompactEncrypt } from "./vendor/jose/jwe/compact/encrypt.js";
import { compactDecrypt } from "./vendor/jose/jwe/compact/decrypt.js";
import { calculateJwkThumbprint } from "./vendor/jose/jwk/thumbprint.js";
import {
  generateMnemonic,
  mnemonicToEntropy,
  validateMnemonic,
} from "/review/vendor/recovery/bip39/index.js";
import { wordlist } from "/review/vendor/recovery/bip39/wordlists/english.js";

const utf8 = new TextEncoder();
const SALT_PREFIX = "semality/recovery/v1/";
const RESET_INFO = "semality/account-reset/v1";
const WRAP_INFO = "semality/review-key-wrap/v1";
const RESET_PREFIX = "semality/account-reset/v1:";
const CODE_PREFIX = "semality/password-code/v1:";
const WRAP_TYPE = "semality-review-recovery-v1";
const B64URL = /^[A-Za-z0-9_-]{43}$/;

const base64url = (bytes) =>
  btoa(String.fromCharCode(...new Uint8Array(bytes)))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
const unbase64url = (value) => {
  if (typeof value !== "string" || !B64URL.test(value))
    throw new Error("Invalid token");
  return unpadded(value);
};
const unpadded = (value) => {
  const b64 = value.replace(/-/g, "+").replace(/_/g, "/");
  return Uint8Array.from(
    atob(b64.padEnd(Math.ceil(b64.length / 4) * 4, "=")),
    (char) => char.charCodeAt(0),
  );
};
const digest = async (bytes) =>
  new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
const concat = (a, b) => {
  const out = new Uint8Array(a.length + b.length);
  out.set(a);
  out.set(b, a.length);
  return out;
};

// 256 bits of entropy rendered as 24 English BIP-39 words.
export function newRecoveryPhrase() {
  return generateMnemonic(wordlist, 256);
}
export function normalizePhrase(value) {
  const words = String(value ?? "")
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean);
  if (words.length !== 24) throw new Error("Recovery phrase must be 24 words");
  const phrase = words.join(" ");
  if (!validateMnemonic(phrase, wordlist))
    throw new Error("Recovery phrase is not valid");
  return phrase;
}
// One phrase yields two independent outputs. The first is the account-reset
// proof; the second is a non-exportable A256GCM wrap key. The canonical username
// is part of the HKDF salt, so a phrase cannot be replayed across accounts.
async function derive(phrase, canonicalUsername) {
  // @scure/bip39 2.4.0 returns the checksum-verified entropy as bytes.
  const entropy = mnemonicToEntropy(normalizePhrase(phrase), wordlist);
  if (!(entropy instanceof Uint8Array) || entropy.length !== 32)
    throw new Error("Invalid entropy");
  try {
    const material = await crypto.subtle.importKey(
      "raw",
      entropy,
      "HKDF",
      false,
      ["deriveBits", "deriveKey"],
    );
    const salt = utf8.encode(SALT_PREFIX + canonicalUsername);
    const bits = await crypto.subtle.deriveBits(
      { name: "HKDF", hash: "SHA-256", salt, info: utf8.encode(RESET_INFO) },
      material,
      256,
    );
    const key = await crypto.subtle.deriveKey(
      { name: "HKDF", hash: "SHA-256", salt, info: utf8.encode(WRAP_INFO) },
      material,
      { name: "AES-GCM", length: 256 },
      false,
      ["encrypt", "decrypt"],
    );
    return { proof: new Uint8Array(bits), key };
  } finally {
    entropy.fill(0);
  }
}
// What enrollment transmits: two digests and the secrets for the user to save.
export async function enrollmentKit(canonicalUsername) {
  const phrase = newRecoveryPhrase();
  const secret = crypto.getRandomValues(new Uint8Array(32));
  try {
    const derived = await derive(phrase, canonicalUsername);
    try {
      return {
        phrase,
        resetCode: "smr1_" + base64url(secret),
        phraseDigest: base64url(
          await digest(
            concat(utf8.encode(RESET_PREFIX), derived.proof),
          ),
        ),
        resetCodeDigest: base64url(
          await digest(concat(utf8.encode(CODE_PREFIX), secret)),
        ),
      };
    } finally {
      derived.proof.fill(0);
    }
  } finally {
    secret.fill(0);
  }
}
// The reset request transmits the RAW derived account-reset output; the server
// namespaces and hashes it itself. The digest form is what enrollment stores.
export async function phraseProof(phrase, canonicalUsername) {
  const derived = await derive(phrase, canonicalUsername);
  return {
    proof: base64url(derived.proof),
    digest: base64url(await digest(concat(utf8.encode(RESET_PREFIX), derived.proof))),
    wrapKey: derived.key,
  };
}
// A password-only reset code, independent of the phrase: knowing one never
// grants the other.
export async function newResetCode() {
  const secret = crypto.getRandomValues(new Uint8Array(32));
  try {
    return {
      code: "smr1_" + base64url(secret),
      digest: base64url(await digest(concat(utf8.encode(CODE_PREFIX), secret))),
    };
  } finally {
    secret.fill(0);
  }
}
export const resetCodeDigest = (code) => {
  const raw = String(code ?? "").trim();
  if (!raw.startsWith("smr1_")) throw new Error("Reset code must start with smr1_");
  const secret = unbase64url(raw.slice("smr1_".length));
  return digest(concat(utf8.encode(CODE_PREFIX), secret)).then(base64url);
};
// Recovery wrap: exact private JWK bytes as a compact dir/A256GCM JWE bound to
// kid, recipient and kit version in the protected header.
export async function wrapPrivateKey(privateJwk, wrapKey, bound) {
  const bytes = utf8.encode(JSON.stringify(privateJwk));
  try {
    return await new CompactEncrypt(bytes)
      .setProtectedHeader({
        alg: "dir",
        enc: "A256GCM",
        typ: WRAP_TYPE,
        kid: bound.keyId,
        rid: bound.tenant + "/" + bound.recipient,
        kv: String(bound.kitVersion),
      })
      .encrypt(wrapKey);
  } finally {
    bytes.fill(0);
  }
}
// Only the exact header, segment and binding shape is accepted.
// Compact JWE with dir/A256GCM always has five segments; the second is empty
// because no encrypted key exists, and the IV and tag are fixed sizes.
function parseWrap(wrap) {
  const segments = String(wrap ?? "").split(".");
  if (
    segments.length !== 5 ||
    segments[1] !== "" ||
    segments[2].length !== 16 ||
    segments[4].length !== 22 ||
    segments[3].length < 22 ||
    !segments.every((part) => part === "" || /^[A-Za-z0-9_-]+$/.test(part))
  )
    throw new Error("Invalid recovery wrap");
  const header = JSON.parse(
    new TextDecoder("utf-8", { fatal: true }).decode(unpadded(segments[0])),
  );
  if (
    Object.keys(header).some(
      (key) => !["alg", "enc", "typ", "kid", "rid", "kv"].includes(key),
    ) ||
    header.alg !== "dir" ||
    header.enc !== "A256GCM" ||
    header.typ !== WRAP_TYPE ||
    typeof header.kid !== "string" ||
    typeof header.rid !== "string" ||
    !/^\d{1,19}$/.test(String(header.kv))
  )
    throw new Error("Invalid recovery wrap");
  return header;
}
export function recoveryWrapMatches(wrap, bound) {
  const header = parseWrap(wrap);
  return (
    header.kid === bound.keyId &&
    header.rid === bound.tenant + "/" + bound.recipient &&
    String(header.kv) === String(bound.kitVersion)
  );
}
// Opening a recovery wrap yields the same key the browser already uses, verified
// by recomputed JWK thumbprints; no RSA pair is regenerated and no stored review
// is rewritten.
export async function unwrapPrivateKey(wrap, wrapKey, expected, publicKey) {
  const header = parseWrap(wrap);
  if (
    header.kid !== expected.keyId ||
    header.rid !== expected.tenant + "/" + expected.recipient ||
    String(header.kv) !== String(expected.kitVersion)
  )
    throw new Error("Recovery wrap belongs to another account or key");
  const { plaintext } = await compactDecrypt(wrap, wrapKey, {
    contentEncryptionAlgorithms: ["A256GCM"],
  });
  try {
    const jwk = JSON.parse(
      new TextDecoder("utf-8", { fatal: true }).decode(plaintext),
    );
    const privateThumbprint = await calculateJwkThumbprint(jwk);
    const publicThumbprint = await calculateJwkThumbprint(publicKey);
    if (
      jwk.kty !== "RSA" ||
      privateThumbprint !== expected.keyId ||
      publicThumbprint !== expected.keyId
    )
      throw new Error("Recovery wrap holds a different key");
    return jwk;
  } finally {
    plaintext.fill(0);
  }
}
