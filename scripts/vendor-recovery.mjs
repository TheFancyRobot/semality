// Copy the exact ES module closure of the pinned recovery dependencies into
// src/review/vendor/recovery/, so the browser never fetches a CDN and never
// rebuilds anything at runtime. Bare @noble/hashes specifiers stay bare and are
// resolved by the fixed import map the pages declare.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";
const root = resolve(import.meta.dirname, "..");
const bip39Dir = resolve(root, "node_modules/@scure/bip39");
const nobleDir = resolve(root, "node_modules/@noble/hashes");
// Doc-comment examples in these packages contain import statements, so scanning
// removes comments first.
const strip = (source) =>
  source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^[ \t]*\/\/.*$/gm, "");
const IMPORTS =
  /(?:^|\n)[ \t]*(?:import|export)[\s\S]*?from[ \t]*["']([^"']+)["']|(?:^|\n)[ \t]*import[ \t]*["']([^"']+)["']/g;
const files = new Map([
  ["bip39/index.js", resolve(bip39Dir, "index.js")],
  ["bip39/wordlists/english.js", resolve(bip39Dir, "wordlists/english.js")],
]);
const queue = [...files];
for (const item of queue) {
  const [name, file] = item;
  const source = strip(readFileSync(file, "utf8"));
  for (const match of source.matchAll(IMPORTS)) {
    const spec = match[1] || match[2];
    if (!spec) continue;
    let target, outName;
    if (spec.startsWith(".")) {
      const base = resolve(dirname(file), spec);
      target = existsSync(base) ? base : base + ".js";
      const dir = name.startsWith("bip39/") ? bip39Dir : nobleDir;
      const prefix = name.startsWith("bip39/") ? "bip39/" : "noble/";
      outName = prefix + relative(dir, target);
    } else if (spec.startsWith("@noble/hashes/")) {
      const sub = spec.slice("@noble/hashes/".length);
      target = resolve(nobleDir, sub);
      outName = "noble/" + sub;
    } else throw Error("Unexpected import " + spec + " in " + name);
    if (!existsSync(target)) throw Error("Missing " + target + " from " + name);
    if (files.has(outName)) continue;
    files.set(outName, target);
    queue.push([outName, target]);
  }
}
const vendor = resolve(root, "src/review/vendor/recovery");
for (const [name, file] of files) {
  const target = resolve(vendor, name);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, readFileSync(file));
}
const manifest = [...files.keys()].sort();
writeFileSync(
  resolve(vendor, "manifest.json"),
  JSON.stringify(
    {
      packages: {
        "@scure/bip39": "2.4.0",
        "@noble/hashes": "2.4.0",
      },
      files: manifest,
    },
    undefined,
    2,
  ) + "\n",
);
console.log(manifest.join("\n"));
