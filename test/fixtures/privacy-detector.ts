import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import type { TestContext } from "node:test";

export async function detector(t: TestContext, analyze: (text: string) => unknown = () => []) {
  const requested: string[] = [];
  const server = createServer(async (request, response) => {
    if (request.url !== "/analyze" || request.method !== "POST") {
      response.writeHead(404).end();
      return;
    }
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    requested.push(body.text);
    assert.equal(body.language, "en");
    assert.equal(body.return_decision_process, false);
    const result = analyze(body.text);
    if (result instanceof Response) {
      response
        .writeHead(result.status, Object.fromEntries(result.headers))
        .end(await result.text());
      return;
    }
    response
      .writeHead(200, { "content-type": "application/json" })
      .end(JSON.stringify(result));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = "http://127.0.0.1:" + (server.address() as AddressInfo).port + "/analyze";
  const previous = process.env.PRESIDIO_URL;
  process.env.PRESIDIO_URL = url;
  t.after(async () => {
    if (previous === undefined) delete process.env.PRESIDIO_URL;
    else process.env.PRESIDIO_URL = previous;
    await new Promise<void>((resolve, reject) =>
      server.close((error) => error ? reject(error) : resolve()),
    );
  });
  return { requested, url };
}
