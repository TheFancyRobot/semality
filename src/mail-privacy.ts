import { request as httpRequest, type IncomingMessage } from "node:http";
import { request as httpsRequest } from "node:https";
import { Config, Effect, Schema } from "effect";
import { failure } from "./services.ts";
import type { Payload } from "./privacy.ts";
import { messageSections } from "./review/conversation.js";

const maxFieldBytes = 1024 * 1024;
const windowSize = 65536;
const overlap = 1024;
const maxResponseBytes = 2 * 1024 * 1024;

export const mailboxRedactionEnabled = Effect.gen(function* () {
  const setting = process.env.PII_REDACTION_ENABLED?.trim().toLowerCase();
  if (setting === undefined || setting === "true") return true;
  if (setting === "false") return false;
  return yield* failure(500, "invalid_pii_redaction_setting");
});

const spans = Schema.Array(
  Schema.Struct({
    start: Schema.Int,
    end: Schema.Int,
    entity_type: Schema.String.check(
      Schema.isPattern(/^[A-Z][A-Z0-9_]{0,63}$/),
    ),
    score: Schema.Finite.check(Schema.isBetween({ minimum: 0, maximum: 1 })),
  }),
).check(Schema.isMaxLength(16384));

function dropQuotedHistory(text: string) {
  const unsigned = text.replace(/\r\n?/g, "\n").split(/^[^\S\n]*-- $/m, 1)[0];
  // Keep a boundary between inline answers without retaining any earlier mail.
  return messageSections(unsigned)?.filter(section => !section.quoted)
    .map(section => section.text).join("\n>\n");
}

// An empty setting must not consume its neighbor. A wrapped JSON value or 64-digit key may start on the next line.
const credentialLabel = /[a-z][a-z0-9_]{0,62}_(?:token|secret|password|api_key|storage_key|refresh_key)|content_key|password|passphrase|(?:recovery|seed)[ _-]phrase|api[ _-]?key|client[ _-]?secret|access[ _-]?token|refresh[ _-]?token/;
const credentialAssignment = new RegExp(
  String.raw`["']?\b(?:${credentialLabel.source})\b["']?[ \t]*(?:is\b|[:=])[ \t]*` +
  String.raw`(?:\n[ \t]*(?=["']|[a-f0-9]{64}\b))?(?:"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'|[^\n;]+)`,
  "gi",
);

const marker = /\[(?:SECRET|URL|EMAIL|ID|ACCOUNT|DOB|PERSON|PII)\]/g;

export function onlyRedactionMarkers(text: string) {
  const rest = text.replace(marker, "");
  return rest !== text && !/[^\s\p{P}]/u.test(rest);
}

// Mask recognizable secrets before the local NLP call. Only the remaining text
// and its validated span replacements may proceed to indexing.
function maskKnown(text: string, names: readonly string[]) {
  const clean = text
    .normalize("NFC")
    .replace(/\u0000/g, "")
    .replace(
      /-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----[\s\S]*?(?:-----END (?:[A-Z0-9 ]+ )?PRIVATE KEY-----|$)/g,
      "[SECRET]",
    )
    .replace(/(?:\b(?:https?|ftp|postgres(?:ql)?):\/\/|\bwww\.)[^\s<>"']+/gi, "[URL]")
    .replace(/\beyJ[\w-]+\.[\w-]+\.[\w-]+\b/g, "[SECRET]")
    .replace(/(?:app|review)_[a-f0-9]{64}/gi, "[SECRET]")
    .replace(/(?:smr1|whsec)_[A-Za-z0-9_-]{43}/g, "[SECRET]")
    .replace(
      /\b(?:gh[pousr]_|github_pat_|sk-(?:proj-)?|xox[baprs]-)[\w-]{12,}|\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g,
      "[SECRET]",
    )
    .replace(
      /\b(?:authorization\s*:\s*)?(?:bearer|basic)[ \t]+[A-Za-z0-9+/_.=-]{6,}/gi,
      "[SECRET]",
    )
    .replace(credentialAssignment, "[SECRET]")
    .replace(
      /\b(?:one[ -]time|verification|security|login|authentication)[ -](?:code|password)\b[ \t]*(?:is\b[ \t]*)?[:=]?[ \t]*(?:\d[ -]?){4,8}\b/gi,
      "[SECRET]",
    )
    .replace(
      /\b(?:password|passcode|api[ _-]?key|access[ _-]?token|refresh[ _-]?token|client[ _-]?secret|secret[ _-]?key|otp|verification code|security code|one[ -]time (?:code|password)|code)\b[ \t]*(?:is\b[ \t]*)?[:=]?[ \t]*["']?[^\s"'<>,;]+["']?/gi,
      "[SECRET]",
    )
    .replace(
      /\b\d{4,8}(?=[ \t]+is (?:your|the) (?:[\w-]+[ \t]+){0,4}(?:code|otp|passcode|password)\b)/gi,
      "[SECRET]",
    )
    .replace(
      /(?<![\p{L}\p{N}._%+~-])[\p{L}\p{N}._%+~-]{1,320}@[\p{L}\p{N}.-]{1,255}\.[\p{L}]{2,63}/gu,
      "[EMAIL]",
    )
    .replace(/\b\d{3}-\d{2}-\d{4}\b/g, "[ID]")
    .replace(/\b(?:\d[ -]?){12,18}\d\b/g, "[ACCOUNT]")
    .replace(
      /\b(?:account|routing|passport|member|patient|government id|medical record)(?:[ \t]+(?:number|no\.?|id))?[ \t]*[:#=]?[ \t]*[A-Z]{0,3}\d[\w-]{3,}/gi,
      "[ID]",
    )
    .replace(
      /\b(?:DOB|date of birth|born on)[ \t]*[:=]?[ \t]*[^\n;,]{1,40}(?:,?[ \t]+\d{4}\b)?/gi,
      "[DOB]",
    );
  // Replace participant names in one pass so a name cannot match and expand
  // a placeholder that was emitted for another participant.
  const known = [...new Set(names.map((name) => name.trim().normalize("NFC")))]
    .filter((name) => name.length >= 2 && /\p{L}/u.test(name) && !/[\p{C}\[\]]/u.test(name))
    .sort((a, b) => b.length - a.length)
    .map((name) => name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  if (!known.length) return clean;
  const word = "[\\p{L}\\p{M}\\p{N}_]";
  const namesOrPlaceholder = new RegExp(
    `${marker.source}|(?<!${word})(${known.join("|")})(?!${word})`,
    "giu",
  );
  return clean.replace(namesOrPlaceholder, (match, name) => name ? "[PERSON]" : match);
}

function applySpans(points: string[], items: typeof spans.Type) {
  // Presidio reports Python Unicode code point offsets. JS string indexes are
  // UTF-16 code units, so slicing the original string would leak text after emoji.
  const ranges: { start: number; end: number; label: string }[] = [];
  for (const item of [...items].sort(
    (a, b) => a.start - b.start || b.end - a.end,
  )) {
    // Retain task-relevant dates. Explicit birth-date labels are removed above.
    if (item.entity_type === "DATE_TIME") continue;
    const label = item.entity_type === "PERSON" ? "PERSON" : "PII";
    const last = ranges.at(-1);
    if (last && item.start < last.end) {
      last.end = Math.max(last.end, item.end);
      if (last.label !== label) last.label = "PII";
    } else {
      ranges.push({ start: item.start, end: item.end, label });
    }
  }
  const parts: string[] = [];
  let from = 0;
  for (const range of ranges) {
    parts.push(
      points.slice(from, range.start).join(""),
      "[" + range.label + "]",
    );
    from = range.end;
  }
  parts.push(points.slice(from).join(""));
  return parts.join("");
}

async function analyzeWindow(endpoint: URL, text: string, signal: AbortSignal) {
  const post = endpoint.protocol === "https:" ? httpsRequest : httpRequest;
  const body = JSON.stringify({
    text,
    language: "en",
    return_decision_process: false,
  });
  // A dedicated direct connection avoids forwarding mailbox text through an
  // environment-configured default proxy. Native HTTP does not follow redirects.
  const response = await new Promise<IncomingMessage>((resolve, reject) => {
    const req = post(
      endpoint,
      {
        method: "POST",
        agent: false,
        signal,
        headers: {
          "content-type": "application/json",
          accept: "application/json",
          "content-length": Buffer.byteLength(body),
        },
      },
      resolve,
    );
    req.once("error", reject);
    req.end(body);
  });
  try {
    if (
      response.statusCode !== 200 ||
      response.headers["content-type"]?.split(";")[0] !== "application/json"
    )
      throw Error("detector unavailable");
    const chunks: Buffer[] = [];
    let bytes = 0;
    for await (const chunk of response) {
      bytes += chunk.length;
      if (bytes > maxResponseBytes) throw Error("detector response too large");
      chunks.push(chunk);
    }
    return Schema.decodeUnknownSync(spans)(
      JSON.parse(Buffer.concat(chunks).toString("utf8")),
    );
  } finally {
    response.destroy();
  }
}

async function analyzeText(endpoint: URL, text: string, signal: AbortSignal) {
  if (!text.trim()) return "";
  const points = Array.from(text);
  const all: (typeof spans.Type)[number][] = [];
  for (let start = 0; start < points.length; start += windowSize - overlap) {
    const end = Math.min(points.length, start + windowSize);
    const findings = await analyzeWindow(
      endpoint,
      points.slice(start, end).join(""),
      AbortSignal.any([signal, AbortSignal.timeout(30_000)]),
    );
    for (const item of findings) {
      if (item.start < 0 || item.end <= item.start || item.end > end - start)
        throw Error("invalid detector offsets");
      all.push({ ...item, start: start + item.start, end: start + item.end });
    }
    if (all.length > 65536) throw Error("too many detector results");
    if (end === points.length) break;
  }
  return applySpans(points, all);
}

export const sanitizeMailbox = (
  subject: string,
  body: string,
  names: readonly string[] = [],
) =>
  Effect.gen(function* () {
    if (
      Buffer.byteLength(subject) > maxFieldBytes ||
      Buffer.byteLength(body) > maxFieldBytes ||
      names.length > 500 ||
      names.some((name) => name.length > 2048) ||
      names.reduce((n, name) => n + name.length, 0) > 32768
    )
      return yield* failure(422, "mail_privacy_input_too_large");
    const endpoint = yield* Config.URL("PRESIDIO_URL").pipe(
      Config.withDefault(new URL("http://127.0.0.1:5002/analyze")),
      Effect.mapError(() => failure(500, "invalid_local_privacy_endpoint")),
    );
    if (
      !["127.0.0.1", "[::1]"].includes(endpoint.hostname) ||
      !["http:", "https:"].includes(endpoint.protocol) ||
      endpoint.username ||
      endpoint.password ||
      endpoint.search ||
      endpoint.hash ||
      endpoint.pathname !== "/analyze"
    )
      return yield* failure(500, "invalid_local_privacy_endpoint");
    const analyze = (text: string) => {
      const authored = dropQuotedHistory(text);
      if (authored === undefined) return failure(422, "mail_privacy_input_too_large");
      return Effect.tryPromise({
        try: (signal) => analyzeText(endpoint, maskKnown(authored, names), signal),
        catch: () => failure(503, "local_privacy_analysis_failed"),
      });
    };
    const result: Payload = {
      subject: yield* analyze(subject),
      body: yield* analyze(body),
    };
    return result;
  });

/** Preserve source text when an operator explicitly disables PII redaction. */
export const preserveMailbox = (subject: string, body: string, names: readonly string[] = []) =>
  Effect.gen(function* () {
    if (
      Buffer.byteLength(subject) > maxFieldBytes ||
      Buffer.byteLength(body) > maxFieldBytes ||
      names.length > 500 ||
      names.some((name) => name.length > 2048) ||
      names.reduce((n, name) => n + name.length, 0) > 32768
    )
      return yield* failure(422, "mail_privacy_input_too_large");
    return { subject, body } satisfies Payload;
  });
