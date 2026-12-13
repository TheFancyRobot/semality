import { CompactEncrypt } from "./vendor/jose/jwe/compact/encrypt.js";
import { compactDecrypt } from "./vendor/jose/jwe/compact/decrypt.js";
import { calculateJwkThumbprint } from "./vendor/jose/jwk/thumbprint.js";
import { importJWK } from "./vendor/jose/key/import.js";

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true });
const algorithm = { name: "RSA-OAEP", hash: "SHA-256" };
const wrapAlgorithm = "PBES2-HS256+A128KW";
const iterations = 600000;

// Verified private JWK bytes: the same thumbprint and shape rules guard every
// path that touches extracted key material, so normal unlock, rewrap and
// recovery unwrap can never accept a mismatched key.
export async function readPrivateBytes(bytes, publicKey, keyId) {
  const jwk = JSON.parse(decoder.decode(bytes));
  if (
    jwk.kty !== "RSA" ||
    (await calculateJwkThumbprint(jwk)) !== keyId ||
    (await calculateJwkThumbprint(publicKey)) !== keyId
  )
    throw new Error("Invalid review key");
  return jwk;
}
// A non-extractable CryptoKey is never usable as rewrap input, so callers that
// need to produce a new wrap pass the verified JWK instead.
export async function importPrivate(jwk) {
  const key = await importJWK({ ...jwk, ext: false }, "RSA-OAEP-256");
  if (key.type !== "private") throw new Error("Invalid review key");
  return key;
}
export const privateBytes = (jwk) => encoder.encode(JSON.stringify(jwk));
// Only the public components and a password-wrapped private JWK leave the tab.
export async function createKey(passphrase) {
  const pair = await crypto.subtle.generateKey(
    {
      ...algorithm,
      modulusLength: 3072,
      publicExponent: Uint8Array.of(1, 0, 1),
    },
    true,
    ["encrypt", "decrypt"],
  );
  const { kty, n, e } = await crypto.subtle.exportKey("jwk", pair.publicKey);
  const publicKey = { kty, n, e };
  const kid = await calculateJwkThumbprint(publicKey);
  const secret = encoder.encode(passphrase);
  const jwk = await crypto.subtle.exportKey("jwk", pair.privateKey);
  const bytes = encoder.encode(JSON.stringify(jwk));
  try {
    const wrappedPrivateKey = await new CompactEncrypt(bytes)
      .setProtectedHeader({
        alg: wrapAlgorithm,
        enc: "A256GCM",
        typ: "semality-private-key-v1",
        kid,
      })
      .setKeyManagementParameters({ p2c: iterations })
      .encrypt(secret);
    // The JWK is returned for the one caller that must also produce a recovery
    // wrap; it never leaves the page and must not be retained.
    return { publicKey, wrappedPrivateKey, keyId: kid, jwk };
  } finally {
    bytes.fill(0);
    secret.fill(0);
  }
}

// A new password wrap for the same key: the stored review envelopes keep their
// existing kid, so restoring access never rewrites ciphertext.
export async function rewrapKey(jwk, passphrase) {
  const kid = await calculateJwkThumbprint({ kty: jwk.kty, n: jwk.n, e: jwk.e });
  const secret = encoder.encode(passphrase);
  const bytes = encoder.encode(JSON.stringify(jwk));
  try {
    const wrappedPrivateKey = await new CompactEncrypt(bytes)
      .setProtectedHeader({
        alg: wrapAlgorithm,
        enc: "A256GCM",
        typ: "semality-private-key-v1",
        kid,
      })
      .setKeyManagementParameters({ p2c: iterations })
      .encrypt(secret);
    return { kid, wrappedPrivateKey };
  } finally {
    bytes.fill(0);
    secret.fill(0);
  }
}

export async function standaloneRewrap(profile, jwk, passphrase) {
  const { wrappedPrivateKey } = await rewrapKey(jwk, passphrase);
  // Verify the replacement locally before making the existing wrap unavailable.
  await unlockKey({ ...profile, key: { ...profile.key, wrappedPrivateKey } }, passphrase);
  const { alg, use, key_ops, ...material } = jwk;
  const signing = await crypto.subtle.importKey("jwk", material,
    { name: "RSA-PSS", hash: "SHA-256" }, false, ["sign"]);
  const message = encoder.encode(JSON.stringify(["semality/standalone-rewrap/v1",
    profile.tenant, profile.recipient, profile.key.keyId, profile.key.wrappedPrivateKey, wrappedPrivateKey]));
  const signed = new Uint8Array(await crypto.subtle.sign({ name: "RSA-PSS", saltLength: 32 }, signing, message));
  const signature = btoa(String.fromCharCode(...signed)).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
  return { publicKey: profile.key.publicKey, wrappedPrivateKey, signature };
}

export async function unlockKey(profile, passphrase) {
  const { publicKey, wrappedPrivateKey, keyId } = profile.key;
  const secret = encoder.encode(passphrase);
  let bytes;
  try {
    const result = await compactDecrypt(wrappedPrivateKey, secret, {
      keyManagementAlgorithms: [wrapAlgorithm],
      contentEncryptionAlgorithms: ["A256GCM"],
      maxPBES2Count: iterations,
    });
    bytes = result.plaintext;
    const h = result.protectedHeader;
    if (
      h.typ !== "semality-private-key-v1" ||
      h.p2c !== iterations ||
      h.kid !== keyId
    )
      throw new Error("Invalid review key");
    const jwk = await readPrivateBytes(bytes, publicKey, keyId);
    return {
      key: await importPrivate(jwk),
      jwk,
      keyId,
      tenant: profile.tenant,
      recipient: profile.recipient,
    };
  } finally {
    secret.fill(0);
    bytes?.fill(0);
  }
}

async function openBoundRecord(vault, ref, envelope, type) {
  if (envelope.startsWith("srev2.")) {
    const { openHybridRecord } = await import("/review/hybrid.js");
    return openHybridRecord(vault, ref, envelope, type);
  }
  if (envelope.startsWith("srev2a.")) {
    const { openHybridRecord } = await import("/review/hybrid.js");
    envelope = (await openHybridRecord(vault, ref, envelope, type + "/archive-v1", "srev2a")).jwe;
    if (typeof envelope !== "string" || envelope.split(".").length !== 5) throw Error("Invalid archived review");
  }
  return openLegacyRecord(vault, ref, envelope, type);
}

export async function openLegacyRecord(vault, ref, envelope, type) {
  const { plaintext, protectedHeader: h } = await compactDecrypt(
    envelope,
    vault.key,
    {
      keyManagementAlgorithms: ["RSA-OAEP-256"],
      contentEncryptionAlgorithms: ["A256GCM"],
    },
  );
  try {
    const identity = [
      vault.tenant,
      vault.recipient,
      ref.accountId,
      ref.messageId,
    ].join("/");
    if (
      h.typ !== type ||
      h.kid !== vault.keyId ||
      h.rid !== identity
    )
      throw new Error("Review source mismatch");
    return JSON.parse(decoder.decode(plaintext));
  } finally {
    plaintext.fill(0);
  }
}

export function openThreadReview(vault, ref, envelope) {
  return openBoundRecord(vault, {accountId:ref.accountId,messageId:ref.threadId}, envelope, "semality-thread-review-v1");
}

export function openTaskReport(vault, { accountId, reportId, envelope }) {
  return openBoundRecord(vault, { accountId, messageId: reportId }, envelope, "semality-report-v1");
}

export async function openReview(vault, ref, envelope, labelEnvelope) {
  const record = await openBoundRecord(vault, ref, envelope, "semality-review-v1");
  if (labelEnvelope) record.humanLabels = await openBoundRecord(vault, ref, labelEnvelope, "semality-review-labels-v1");
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify(record)));
  return { ...record, sourceVersion: Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2,"0")).join("") };
}

export function originalURL(provider, value) {
  if (typeof value !== "string") return null;
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" || url.username || url.password || url.port)
      return null;
    if (
      provider === "gmail" &&
      url.hostname === "mail.google.com" &&
      url.pathname.startsWith("/mail/")
    )
      return url.href;
    if (
      provider === "hotmail" &&
      [
        "outlook.live.com",
        "outlook.office.com",
        "outlook.office365.com",
      ].includes(url.hostname) &&
      /^\/(?:owa|mail)(?:\/|$)/i.test(url.pathname)
    )
      return url.href;
    return null;
  } catch {
    return null;
  }
}
