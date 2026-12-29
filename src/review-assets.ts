import { readFile } from "node:fs/promises";
import type { ServerResponse } from "node:http";
import { liveReload } from "./live-reload.ts";
import {
  embeddedReviewStyles,
  frontendScript,
  RECOVERY_SCRIPT_SRC,
  reviewPage,
  reviewUi,
} from "./frontend.ts";
export {
  RECOVERY_IMPORT_MAP,
  RECOVERY_IMPORT_MAP_HASH,
  RECOVERY_SCRIPT_SRC,
  recoveryImportMap,
  recoveryScripts,
} from "./frontend.ts";

const files: Record<string, string> = {
  "index.html": "text/html; charset=utf-8",
  "review.css": "text/css; charset=utf-8",
  "theme.css": "text/css; charset=utf-8",
  "appearance.js": "text/javascript; charset=utf-8",
  "email-types.js": "text/javascript; charset=utf-8",
  "training-labels.js": "text/javascript; charset=utf-8",
  "conversation.js": "text/javascript; charset=utf-8",
  "review.js": "text/javascript; charset=utf-8",
  "follow-ups.js": "text/javascript; charset=utf-8",
  "hybrid.js": "text/javascript; charset=utf-8",
  "hpke-worker.js": "text/javascript; charset=utf-8",
  "vendor/hpke/wasm_exec.js": "text/javascript; charset=utf-8",
  "vendor/hpke/review.wasm": "application/wasm",
  "vendor/hpke/LICENSE": "text/plain; charset=utf-8",
  "keyring.js": "text/javascript; charset=utf-8",
  "original.js": "text/javascript; charset=utf-8",
  "portable-vault.js": "text/javascript; charset=utf-8",
  "passkeys.js": "text/javascript; charset=utf-8",
  "device-key.js": "text/javascript; charset=utf-8",
  "recovery.js": "text/javascript; charset=utf-8",
  "triage.js": "text/javascript; charset=utf-8",
  "assets/dm-sans.woff2": "font/woff2",
  "assets/instrument-serif.woff2": "font/woff2",
  "assets/icons.svg": "image/svg+xml",
  "assets/mark.svg": "image/svg+xml",
};
export type SampleReview = {
  credential: string;
  asOf: string;
  originals: ReadonlyMap<string, { subject: string; body: string }>;
};

// The recovery screens need one inline module import map for the pinned
// dependency. Its literal SHA-256 is the only script allowance beyond 'self';
// there is no 'unsafe-inline', no CDN and no browser-side build service.
const RECOVERY_FILES: readonly string[] = ["bip39/index.js","bip39/wordlists/english.js","noble/_md.js","noble/_u64.js","noble/hmac.js","noble/pbkdf2.js","noble/sha2.js","noble/utils.js","noble/webcrypto.js"];
const reload = liveReload("/review/", [reviewUi]);
function escapeText(value: string) {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}
export async function serveReview(
  path: string,
  res: ServerResponse,
  sample?: SampleReview,
  reloadEnabled = false,
) {
  if (path === "/" || path === "/review") {
    res.writeHead(302, { location: "/review/" }).end();
    return true;
  }
  if (!path.startsWith("/review/")) return false;
  res.setHeader(
    "content-security-policy",
    RECOVERY_SCRIPT_SRC +
      "; style-src 'self'; font-src 'self'; img-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors " +
      (path === "/review/embedded" ? "'self'" : "'none'"),
  );
  if (path === "/review/hpke-worker.js") {
    res.setHeader("content-security-policy", "default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; connect-src 'self'");
  }
  res.setHeader("x-content-type-options", "nosniff");
  res.setHeader("referrer-policy", "no-referrer");
  if (await reload.serve(path, res, reloadEnabled)) return true;
  if (path === "/review/embedded.css") {
    const css = await embeddedReviewStyles();
    res.writeHead(200, { "content-type": files["review.css"] }).end(css);
    return true;
  }
  if (path === "/review/session") {
    res
      .writeHead(200, { "content-type": "application/json" })
      .end(
        JSON.stringify(
          sample
            ? { sample: true, credential: sample.credential, asOf: sample.asOf }
            : { sample: false },
        ),
      );
    return true;
  }
  if (path.startsWith("/review/sample-original/")) {
    const id = path.slice("/review/sample-original/".length);
    const message = sample?.originals.get(id);
    if (!message) {
      res.writeHead(404).end();
      return true;
    }
    const subject = escapeText(message.subject);
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(`<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="light dark">
<title>${subject} · Sample mailbox</title><script src="/review/appearance.js"></script><link rel="stylesheet" href="/review/theme.css"><link rel="stylesheet" href="/review/review.css"></head>
<body><main class="sample-original"><article>
<header class="appearance-heading"><p class="section-label">Sample mailbox · Fictional email</p><semality-appearance toggle></semality-appearance></header>
<h1 class="subject">${subject}</h1>
<p class="original-body">${escapeText(message.body)}</p>
</article></main></body></html>`);
    return true;
  }
  const embedded = path === "/review/embedded";
  const file = embedded ? "index.html" : path.slice("/review/".length) || "index.html";
  // Serve only JavaScript modules in the pinned JOSE browser distribution.
  if (/^vendor\/jose\/(?:[a-z_0-9-]+\/)*[a-z_0-9-]+\.js$/.test(file)) {
    try {
      const bytes = await readFile(
        new URL(file.slice("vendor/jose/".length), import.meta.resolve("jose")),
      );
      res
        .writeHead(200, { "content-type": "text/javascript; charset=utf-8" })
        .end(bytes);
    } catch {
      res.writeHead(404).end();
    }
    return true;
  }
  // Vendored recovery dependencies: only the exact files of the pinned closure.
  // No directory listing and no arbitrary path is reachable.
  if (file.startsWith("vendor/recovery/")) {
    const name = file.slice("vendor/recovery/".length);
    if (!RECOVERY_FILES.includes(name)) return false;
    try {
      const bytes = await readFile(
        new URL("./review/vendor/recovery/" + name, import.meta.url),
      );
      res
        .writeHead(200, { "content-type": "text/javascript; charset=utf-8" })
        .end(bytes);
    } catch {
      res.writeHead(404).end();
    }
    return true;
  }
  if (!Object.hasOwn(files, file)) return false;
  const url = new URL(file, reviewUi);
  if (file === "index.html") {
    const tag = reloadEnabled ? await reload.scriptTag() : "";
    let html = reviewPage(await readFile(url, "utf8"), embedded);
    if (tag) html = html.replace("</head>", `${tag}\n  </head>`);
    res.writeHead(200, { "content-type": files[file] }).end(html);
  } else {
    const bytes = file === "review.js" ? await frontendScript("review/review") : await readFile(url);
    res.writeHead(200, { "content-type": files[file] }).end(bytes);
  }
  return true;
}
