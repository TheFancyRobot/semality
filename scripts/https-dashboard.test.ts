import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { request as forward } from "node:http";
import { createServer, request } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { accountProofs } from "../test/fixtures/account-proofs.ts";
import { enrollmentDigests, openAccountsDemo, randomKitSecrets } from "./accounts-demo.ts";

test(
  "a trusted HTTPS proxy preserves dashboard identity, origin and session boundaries",
  { timeout: 60_000 },
  async (t) => {
    const dir = mkdtempSync(join(tmpdir(), "semality-https-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const name = "mailbox.test";
    execFileSync(
      "openssl",
      [
        "req",
        "-x509",
        "-newkey",
        "rsa:2048",
        "-nodes",
        "-days",
        "1",
        "-subj",
        "/CN=" + name,
        "-addext",
        "subjectAltName=DNS:" + name,
        "-keyout",
        "key.pem",
        "-out",
        "cert.pem",
      ],
      { cwd: dir, stdio: "ignore" },
    );
    const cert = readFileSync(join(dir, "cert.pem"), "utf8");
    let upstream = 0;
    const proxy = createServer({ key: readFileSync(join(dir, "key.pem")), cert }, (req, res) => {
      if (!upstream) return res.writeHead(503).end();
      const next = forward(
        {
          hostname: "127.0.0.1",
          port: upstream,
          method: req.method,
          path: req.url,
          headers: { ...req.headers, "x-real-ip": req.socket.remoteAddress },
        },
        (reply) => {
          res.writeHead(reply.statusCode!, reply.headers);
          reply.pipe(res);
        },
      );
      next.on("error", () => res.destroy());
      req.pipe(next);
    });
    proxy.listen(0, "127.0.0.1");
    await once(proxy, "listening");
    t.after(() => {
      proxy.closeAllConnections();
      proxy.close();
    });
    const address = proxy.address();
    assert.ok(address && typeof address !== "string");
    const { port } = address;
    const host = name + ":" + port,
      origin = "https://" + host;
    const directory = randomUUID();
    const demo = await openAccountsDemo({
      env: { DASHBOARD_ORIGIN: origin, DASHBOARD_TRUST_PROXY: "true",
        MICROSOFT365_TENANT_ID: directory, MICROSOFT365_WEB_CLIENT_ID: randomUUID(),
        MICROSOFT365_WEB_CLIENT_SECRET: "synthetic-only" },
      mail: {
        provider: "gmail",
        messages: [{ id: "test", subject: "Bookings", body: "The auditorium is reserved.", hours: 1 }],
      },
    });
    t.after(demo.close);
    upstream = demo.port;
    const call = (
      method: "GET" | "POST",
      path: string,
      body?: unknown,
      cookie = "",
      extra: Record<string, string> = {},
      servername = name,
      ca = cert,
    ) =>
      new Promise<Response>((resolve, reject) => {
        const req = request(
          {
            host: "127.0.0.1",
            servername,
            ca,
            port,
            path,
            method,
            agent: false,
            headers: {
              host,
              origin,
              "content-type": "application/json",
              "x-semality-workspace": "1",
              cookie,
              ...extra,
            },
          },
          (res) => {
            const chunks: Buffer[] = [];
            res.on("error", reject);
            res.on("data", (chunk) => chunks.push(chunk));
            res.on("end", () => {
              const headers = new Headers();
              for (let i = 0; i < res.rawHeaders.length; i += 2)
                headers.append(res.rawHeaders[i], res.rawHeaders[i + 1]);
              resolve(
                new Response(chunks.length ? Buffer.concat(chunks) : null, {
                  status: res.statusCode,
                  headers,
                }),
              );
            });
          },
        );
        req.on("error", reject);
        req.end(JSON.stringify(body));
      });
    await assert.rejects(call("GET", "/dashboard/", undefined, "", {}, "other.test"), {
      code: "ERR_TLS_CERT_ALTNAME_INVALID",
    });
    await assert.rejects(call("GET", "/dashboard/", undefined, "", {}, name, ""), {
      code: "DEPTH_ZERO_SELF_SIGNED_CERT",
    });
    assert.equal((await call("GET", "/dashboard/")).status, 200);
    assert.equal((await call("GET", "/dashboard/", undefined, "", { host: "other.test" })).status, 400);
    const username = "synthetic.owner",
      path = "/api/account/signup";
    const client = accountProofs({ ...demo, call }, username, randomBytes(32).toString("hex"));
    const registrationRecord = await client.registrationRecord();
    const { phraseProof, resetCode } = randomKitSecrets();
    const frame = () => randomBytes(60).toString("base64url");
    const signup = await call("POST", path, {
      username,
      inviteToken: (await demo.mintBootstrap(username)).token,
      ...enrollmentDigests(phraseProof, resetCode),
      vault: { vaultId: randomUUID(), passwordWrap: frame(), recoveryWrap: frame() },
      registrationProof: await client.proof("register", { registrationRecord, target: path }),
    });
    assert.equal(signup.status, 201);
    const header = signup.headers.get("set-cookie")!;
    assert.ok(header.startsWith("__Host-semality_session=") && !/; Domain=/i.test(header));
    for (const flag of ["HttpOnly", "Secure", "SameSite=Strict", "Path=/"])
      assert.ok(header.split("; ").includes(flag));
    const cookie = demo.cookieOf(signup);
    const start = await call("POST", "/api/account/oauth/connect",
      { action: "mailbox.connect", provider: "microsoft365" }, cookie);
    assert.equal(start.status, 200);
    const url = new URL((await start.json()).url);
    assert.equal(url.origin + url.pathname, "https://login.microsoftonline.com/" + directory + "/oauth2/v2.0/authorize");
    const callback = "/api/account/oauth/microsoft365/callback";
    assert.equal(url.searchParams.get("redirect_uri"), origin + callback);
    const binding = start.headers.get("set-cookie")!.split("; ");
    for (const flag of ["HttpOnly", "Secure", "SameSite=Lax", "Path=" + callback, "Max-Age=300"])
      assert.ok(binding.includes(flag));
    const denial = callback + "?error=access_denied&state=" + url.searchParams.get("state");
    const crossSite = { origin: url.origin, "sec-fetch-site": "cross-site" };
    assert.equal((await call("POST", denial, undefined, binding[0], crossSite)).status, 400);
    const result = await call("GET", denial, undefined, binding[0], crossSite);
    assert.equal(result.status, 302);
    assert.equal(result.headers.get("location"), "/dashboard/integrations?error=1");
    assert.match(result.headers.get("set-cookie")!, /Max-Age=0/);
    assert.deepEqual((await (await call("GET", "/api/workspace/state", undefined, cookie)).json()).connections, {});
    await demo.seedMailbox((await signup.json()).user.id, "gmail", { indexed: true });
    assert.equal((await call("GET", "/api/workspace/state", undefined, cookie)).status, 200);
    const query = { query: "auditorium", mode: "keyword" };
    const search = () => call("POST", "/v1/search", query, cookie);
    assert.equal(
      (await call("POST", "/v1/search", query, cookie, { origin: "https://other.test" })).status,
      400,
    );
    assert.equal((await (await search()).json()).hits.length, 1);
    if (process.env.HTTPS_DOCKER_CLIENT === "1") {
      // Reuse the test stack's Python runtime. Only the synthetic client receives the temporary trust anchor.
      const image = readFileSync(new URL("../compose.mailbox.yaml", import.meta.url), "utf8").match(
        /\S+\/presidio-analyzer@sha256:[0-9a-f]{64}/,
      )?.[0];
      assert.ok(image);
      await new Promise<void>((resolve, reject) => {
        const child = execFile(
          "docker",
          [
            "run",
            "--rm",
            "-i",
            "--read-only",
            "--cap-drop=ALL",
            "--entrypoint",
            "python",
            image,
            "-c",
            `
import http.client,json,socket,ssl,sys
cert,host,port,cookie,query=json.load(sys.stdin)
client=http.client.HTTPSConnection(host,port,timeout=10)
sock=socket.create_connection(("host.docker.internal",port),timeout=10)
client.sock=ssl.create_default_context(cadata=cert).wrap_socket(sock,server_hostname=host)
client.request("POST","/v1/search",json.dumps(query),{"Content-Type":"application/json","X-Semality-Workspace":"1","Cookie":cookie,"Origin":"https://"+host+":"+str(port)})
response=client.getresponse()
assert response.status==200 and len(json.load(response)["hits"])==1
`,
          ],
          { timeout: 25_000 },
          (error) => (error ? reject(error) : resolve()),
        );
        child.stdin!.end(JSON.stringify([cert, name, port, cookie, query]));
      });
      t.diagnostic("Authenticated keyword search passed from the Docker Desktop client.");
    }
    assert.ok((await call("POST", "/api/account/logout", {}, cookie)).ok);
    assert.equal((await search()).status, 401);
  },
);
