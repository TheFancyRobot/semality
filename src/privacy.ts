import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { Schema } from "effect";

export const Payload = Schema.Struct({
  subject: Schema.String,
  body: Schema.String,
  redacted: Schema.optionalKey(Schema.Boolean),
  providerPromotion: Schema.optionalKey(Schema.Literal(true)),
  addressVersion: Schema.optionalKey(Schema.String),
  addressMatches: Schema.optionalKey(Schema.Array(Schema.String)),
});
export type Payload = typeof Payload.Type;

// This recognizer is deliberately limited to the closed, synthetic fixture set.
export function sanitize(
  text: string,
  knownNames: readonly string[] = [],
): string {
  let clean = text.split(/\n\s*(?:>|On [^\n]+ wrote:)/i, 1)[0];
  clean = clean
    .replace(/https?:\/\/[^\s<>]+/gi, "[URL]")
    .replace(/[\w.+-]+@[\w.-]+\.[a-z]{2,}/gi, "[EMAIL]")
    .replace(/\b(?:code|password|token)\s*[:=]?\s*\S+/gi, "[SECRET]")
    .replace(/\b\d{3}-\d{2}-\d{4}\b/g, "[ID]")
    .replace(/\b(?:\+?1[ .-]?)?\(?\d{3}\)?[ .-]\d{3}[ .-]\d{4}\b/g, "[PHONE]");
  for (const name of knownNames) clean = clean.replaceAll(name, "[PERSON]");
  return clean;
}

export function seal(key: Buffer, aad: string, input: Buffer) {
  const nonce = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, nonce);
  cipher.setAAD(Buffer.from(aad));
  const bytes = Buffer.concat([cipher.update(input), cipher.final()]);
  return Buffer.concat([nonce, cipher.getAuthTag(), bytes]).toString("base64");
}
export function open(key: Buffer, aad: string, box: string) {
  const bytes = Buffer.from(box, "base64");
  const cipher = createDecipheriv("aes-256-gcm", key, bytes.subarray(0, 12));
  cipher.setAAD(Buffer.from(aad));
  cipher.setAuthTag(bytes.subarray(12, 28));
  return Buffer.concat([cipher.update(bytes.subarray(28)), cipher.final()]);
}
export function encrypt(key: Buffer, identity: string, payload: Payload) {
  const dataKey = randomBytes(32);
  try {
    return [
      seal(key, "key/" + identity, dataKey),
      seal(dataKey, "body/" + identity, Buffer.from(JSON.stringify(payload))),
    ].join(".");
  } finally {
    dataKey.fill(0);
  }
}
export function decrypt(key: Buffer, identity: string, box: string) {
  const [wrapped, content] = box.split(".");
  const dataKey = open(key, "key/" + identity, wrapped);
  try {
    return Schema.decodeUnknownSync(Payload)(
      JSON.parse(open(dataKey, "body/" + identity, content).toString()),
    );
  } finally {
    dataKey.fill(0);
  }
}
