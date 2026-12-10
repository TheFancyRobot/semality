import { timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";

const paths = new Set(["/api/chat", "/v1/chat/completions", "/v1/embeddings"]);
const maxBytes = 512 * 1024;

export function inferenceProxy({ token, models, upstream }) {
  if (!/^[a-f0-9]{64}$/.test(token ?? "") || !models.size)
    throw Error("Configure a private inference token and an explicit model list.");
  const expected = Buffer.from(`Bearer ${token}`);
  const dial = new URL(upstream);
  if (dial.protocol !== "http:" || dial.origin !== dial.href.slice(0, -1))
    throw Error("Configure a private HTTP inference upstream origin.");
  return createServer({ requestTimeout: 15000, headersTimeout: 10000 }, async (req, res) => {
    res.setHeader("cache-control", "no-store");
    const auth = Buffer.from(req.headers.authorization ?? "");
    if (auth.length !== expected.length || !timingSafeEqual(auth, expected))
      return res.writeHead(401).end();
    if (req.method !== "POST" || !paths.has(req.url)) return res.writeHead(404).end();
    if (req.headers["content-type"]?.split(";", 1)[0]?.trim().toLowerCase() !== "application/json")
      return res.writeHead(415).end();

    const chunks = [];
    let size = 0;
    const cancel = new AbortController();
    res.on("close", () => cancel.abort());
    try {
      for await (const chunk of req.iterator({ destroyOnReturn: false })) {
        size += chunk.length;
        if (size > maxBytes) {
          res.setHeader("connection", "close");
          return res.writeHead(413).end();
        }
        chunks.push(chunk);
      }
      let request;
      try { request = JSON.parse(Buffer.concat(chunks).toString("utf8")); }
      catch { return res.writeHead(400).end(); }
      if (!models.has(request?.model)) return res.writeHead(403).end();

      const reply = await fetch(new URL(req.url, dial), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(request),
        redirect: "error",
        signal: AbortSignal.any([cancel.signal, AbortSignal.timeout(120000)]),
      });
      res.writeHead(reply.status, { "content-type": reply.headers.get("content-type") ?? "application/json" });
      if (reply.body) await pipeline(Readable.fromWeb(reply.body), res);
      else res.end();
    } catch {
      if (!res.headersSent && !res.destroyed) res.writeHead(502).end();
      else res.destroy();
    }
  });
}

if (import.meta.main) {
  const server = inferenceProxy({
    token: process.env.INFERENCE_PROXY_TOKEN,
    models: new Set(process.env.INFERENCE_PROXY_MODELS?.split(",").map((name) => name.trim()).filter(Boolean)),
    upstream: "http://ollama:11434",
  });
  server.listen(8080, "0.0.0.0");
}
