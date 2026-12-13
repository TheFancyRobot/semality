import { cp, mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { frontendSources, revision } from "./live-reload.ts";

export const dashboardUi = new URL("./workspace/ui/", import.meta.url);
export const reviewUi = new URL("./review/", import.meta.url);
export const RECOVERY_IMPORT_MAP =
  '{"imports":{"@noble/hashes/":"/review/vendor/recovery/noble/"}}';
// sha256 of RECOVERY_IMPORT_MAP, pinned so the only inline script is the map.
export const RECOVERY_IMPORT_MAP_HASH =
  "cDp/eWTXV/vErlnakMAnDZH8lVtTARKOhdTd6T8xa0g=";
export const recoveryImportMap = () =>
  "<script type=\"importmap\">" + RECOVERY_IMPORT_MAP + "</script>";
export const RECOVERY_SCRIPT_SRC =
  "script-src 'self' 'sha256-" + RECOVERY_IMPORT_MAP_HASH + "'";
export function recoveryScripts() {
  return (
    "<script type=\"importmap\">" + RECOVERY_IMPORT_MAP + "</script>\n"
  );
}

const root = fileURLToPath(new URL("./", import.meta.url));
const entries = {
  "dashboard/opaque-worker": "workspace/ui/opaque-worker.js",
  "dashboard/account": "workspace/ui/account.js",
  "dashboard/app": "workspace/ui/app.js",
  "review/review": "review/review.js",
};
type Entry = keyof typeof entries;

function compile(outdir: string, write: boolean) {
  return build({
    absWorkingDir: root,
    entryPoints: entries,
    outdir,
    write,
    bundle: true,
    format: "esm",
    platform: "browser",
    loader: {".txt":"text"},
    external: ["/review/*", "/dashboard/account.js"],
  });
}

const output = resolve(root, "../dist/frontend");
let scripts: { version: string; build: Promise<Awaited<ReturnType<typeof compile>>> } | undefined;

export async function frontendScript(entry: Entry) {
  const inputs = (await frontendSources([dashboardUi, reviewUi]))
    .filter((file) => file.pathname.endsWith(".js"));
  const version = await revision(inputs);
  if (scripts?.version !== version) {
    const pending = compile(output, false).catch((error) => {
      if (scripts?.build === pending) scripts = undefined;
      throw error;
    });
    scripts = { version, build: pending };
  }
  const { outputFiles } = await scripts.build;
  const path = resolve(output, entry + ".js");
  const result = outputFiles?.find((file) => file.path === path);
  if (!result) throw Error("Frontend entry missing: " + entry);
  return result.contents;
}

export async function dashboardPage(html: string) {
  const reader = await readFile(new URL("index.html", reviewUi), "utf8");
  const body = /<body>([\s\S]*)<\/body>/.exec(reader)?.[1];
  if (!body) throw Error("Action Items page body missing");
  return html.replace('<template id="review-template"></template>', () =>
    `<template id="review-template">${body}</template>`,
  );
}

// The import map is the single inline script the pinned CSP hash allows, and the
// recovery module is loaded lazily by the screens that need it.
export function reviewPage(html: string, embedded = false) {
  if (embedded) html = html.replace("<body>", '<body class="embedded-review">');
  const marker = '<script type="module" src="/review/review.js"></script>';
  if (!html.includes(marker)) return html;
  return html.replace(
    marker,
    recoveryImportMap() + "\n    " + marker,
  );
}

export async function embeddedReviewStyles() {
  const css = await readFile(new URL("review.css", reviewUi), "utf8");
  return css.replace(/@media\s*(\((?:min|max)-width:[^)]+\))/g, "@container review $1");
}

if (import.meta.main) {
  const write = async (file: string, contents: string | Uint8Array) => {
    const path = resolve(output, file);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, contents);
  };
  const generated = new Set(["index.html", "review.js"].map((file) =>
    fileURLToPath(new URL(file, reviewUi)),
  ));
  await mkdir(resolve(output, "review"), { recursive: true });
  await Promise.all([
    compile(output, true),
    cp(reviewUi, resolve(output, "review"), {
      recursive: true,
      filter: (path) => !generated.has(path),
    }),
    cp(new URL(".", import.meta.resolve("jose")), resolve(output, "review/vendor/jose"), { recursive: true }),
    readFile(new URL("dashboard.css", dashboardUi)).then((css) => write("dashboard/dashboard.css", css)),
    readFile(new URL("index.html", dashboardUi), "utf8")
      .then(dashboardPage).then((html) => write("dashboard/index.html", html)),
    readFile(new URL("index.html", reviewUi), "utf8")
      .then((html) => write("review/index.html", reviewPage(html))),
    embeddedReviewStyles().then((css) => write("review/embedded.css", css)),
  ]);
}
