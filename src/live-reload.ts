import { createHash } from "node:crypto";
import { readFile, readdir, stat } from "node:fs/promises";
import type { ServerResponse } from "node:http";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

export async function frontendSources(roots: URL[]) {
  const directories = await Promise.all(roots.map((root) =>
    readdir(root, { recursive: true, withFileTypes: true }),
  ));
  return directories.flat()
    .filter((item) => item.isFile() && /\.(css|html|js)$/.test(item.name))
    .map((item) => pathToFileURL(join(item.parentPath, item.name)))
    .sort((a, b) => a.href.localeCompare(b.href));
}

export async function revision(assets: URL[]) {
    const stamps = await Promise.all(assets.map(async (asset) => {
      try {
        const { ctimeNs, mtimeNs, size } = await stat(asset, { bigint: true });
        return `${ctimeNs}:${mtimeNs}:${size}`;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        return "missing";
      }
    }));
    return createHash("sha256").update(stamps.join("/")).digest("hex");
}

export function liveReload(prefix: string, roots: URL[]) {
  const client = new URL("./live-reload.js", import.meta.url);
  const script = prefix + "__live-reload.js";
  const endpoint = prefix + "__live-reload";
  async function versions() {
    const assets = await frontendSources(roots);
    const styles = assets.filter((file) => file.pathname.endsWith(".css"));
    const page = assets.filter((file) => !file.pathname.endsWith(".css"));
    const [css, document] = await Promise.all([
      revision(styles),
      revision([client, ...page]),
    ]);
    return { css, document };
  }

  return {
    async scriptTag() {
      const { css, document } = await versions();
      return `<script defer src="${script}" data-css="${css}" data-document="${document}"></script>`;
    },
    async serve(path: string, res: ServerResponse, enabled: boolean) {
      if (path !== script && path !== endpoint) return false;
      if (!enabled) {
        res.writeHead(404).end();
        return true;
      }
      const body = path === script ? await readFile(client) : JSON.stringify(await versions());
      res.writeHead(200, {
        "cache-control": "no-store",
        "content-type": (path === script ? "text/javascript" : "application/json") + "; charset=utf-8",
      }).end(body);
      return true;
    },
  };
}
