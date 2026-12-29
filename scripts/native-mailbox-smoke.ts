// From repository root (Node 26+, Docker and a local Presidio analyzer):
//   node scripts/native-mailbox-smoke.ts
import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { get } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import {
  Client,
  StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import { ConfigProvider, Effect, Layer, ManagedRuntime, Schema } from "effect";
import { SqlClient } from "effect/sql";
import {
  calculateJwkThumbprint,
  CompactEncrypt,
  compactDecrypt,
  exportJWK,
  generateKeyPair,
} from "jose";
import { configureReviewGrant } from "../src/review-grant.ts";
import { ownerConfig } from "../src/workspace/server.ts";
import { changeApplication } from "../src/workspace/applications.ts";
import {
  claimDelivery,
  initialize,
  runTask,
  saveHook,
  saveTask,
} from "../src/workspace/store.ts";
import { Services, failure } from "../src/services.ts";
import { gateway } from "../src/http.ts";
import { SearchRequest, SearchResult } from "../src/search.ts";
import { ListMessagesResult } from "../src/message-list.ts";
import { Classifier } from "../src/classifier.ts";
import { processClassification } from "../src/classification-worker.ts";
import { processEmbedding } from "../src/embedding-worker.ts";
import {
  MailSource,
  connectMailbox,
  convertToPrivateReview,
  editMailboxFolders,
  editMailboxHistory,
  expireMail,
  disconnectMailbox,
  mailboxPreview,
  mailboxStatus,
  syncMailbox,
} from "../src/mailbox-sync.ts";
import { readPage, listFolders, readOriginalPreview } from "../src/providers/mailbox.ts";
import { authorize, refresh } from "../src/providers/oauth.ts";
import { sanitizeMailbox } from "../src/mail-privacy.ts";
import { decrypt } from "../src/privacy.ts";
import { localId } from "../src/mail-projection.ts";
import { verifyGmailReport } from "./gmail-report-smoke.ts";
import { verifyReportWorkerBurst } from "./report-worker-smoke.ts";
import { benchmarkMailbox } from "./mailbox-benchmark.ts";
import {
  weeklyBillsMail,
  weeklyBillsParaphrase,
  weeklyBillsSensitive,
  weeklyBillsStart,
} from "../test/fixtures/gmail-tasks.ts";
import {
  snapshotFixture,
  verifyFixtureRecovery,
} from "./mailbox-recovery-drill.ts";

const secret = () => randomBytes(32).toString("hex");
const pooled = process.argv.includes("--pgbouncer");
const credentials = {
  POSTGRES_PASSWORD: secret(),
  API_PASSWORD: secret(),
  WRITER_PASSWORD: secret(),
  DASHBOARD_PASSWORD: secret(),
};
const embeddingUrl = "http://127.0.0.1:11434/v1/embeddings";
const embeddingInputs: string[] = [];
delete process.env.MAILBOX_REFRESH_KEY;
delete process.env.MAILBOX_NEXT_REFRESH_KEY;
Object.assign(process.env, {
  DATABASE_TRANSACTION_POOLING: String(pooled),
  GMAIL_CLIENT_ID: "smoke-gmail",
  GMAIL_CLIENT_SECRET: "smoke-secret",
  HOTMAIL_CLIENT_ID: "smoke-hotmail",
  OAUTH_CALLBACK_PORT: "0",
  OWNER_TENANT_ID: randomUUID(),
  OWNER_TOKEN: secret(),
  CONTENT_KEY: secret(),
  OAUTH_STORAGE_KEY: secret(),
  PRESIDIO_URL: "http://127.0.0.1:5002/analyze",
  EMBEDDING_PROVIDER: "ollama",
  EMBEDDING_URL: embeddingUrl,
  EMBEDDING_MODEL: "all-minilm:latest",
  EMBEDDING_DIMENSIONS: "384",
  CLASSIFIER_MODE: "regex",
});
const docker = (args: string[], input?: string) =>
  execFileSync("docker", args, {
    input,
    encoding: "utf8",
    stdio: "pipe",
    timeout: 120_000,
    env: { ...process.env, ...credentials },
  }).trim();

async function waitForPostgres(container: string, user: string) {
  for (let i = 0; i < 60; i++) {
    try {
      docker(["exec", container, "pg_isready", "-h", "127.0.0.1", "-U", user, "-d", "semality"]);
      return;
    } catch {
      await delay(500);
    }
  }
  throw Error("The disposable PostgreSQL endpoint did not start: " + container);
}

const fixtureSql = (container: string) => (sql: string) =>
  docker(["exec", "-i", container, "psql", "-XAtq", "-v", "ON_ERROR_STOP=1", "-U", "postgres", "-d", "semality"], sql);

function verifyMailboxUpgrade(container: string) {
  const psql = fixtureSql(container);
  const upgrade = readFileSync(
    new URL("./mailbox-upgrade.sql", import.meta.url),
    "utf8",
  );
  const schedulerId = () =>
    psql(
      "SELECT oid FROM pg_trigger WHERE tgrelid='messages'::regclass AND tgname='messages_schedule_embedding'",
    );
  const jobs = () =>
    psql("SELECT id, revision, attempts FROM embedding_jobs ORDER BY id");
  const existingJobs = jobs();
  const original = schedulerId();
  assert.match(original, /^\d+$/);
  assert.ok(existingJobs, "Expected pending general embedding work");
  psql(upgrade);
  assert.equal(
    schedulerId(),
    original,
    "Upgrading a current database rebuilt the embedding trigger",
  );

  // A release with only the first purchase migration can upgrade directly.
  psql("\\i /docker-entrypoint-initdb.d/010-purchase-search.sql");
  psql(upgrade);
  assert.equal(
    psql(
      "SELECT count(*) FROM pg_attribute WHERE attrelid='messages'::regclass AND attname LIKE 'purchase_%' AND NOT attisdropped",
    ),
    "0",
  );
  const cleaned = schedulerId();
  assert.match(cleaned, /^\d+$/);
  psql(upgrade);
  assert.equal(schedulerId(), cleaned);
  assert.equal(jobs(), existingJobs);
}
const realFetch = globalThis.fetch;
let providerCalls = 0,
  phase = 0;
let readStatesChanged = false;
let movement: "outside" | "returned" | undefined;
const movePages: string[] = [];
let usingWeeklyBillsMail = false;
let denyEmbedding = false;
let providersOffline = false;
const weeklyBillsBodyReads = new Set<string>();
const label = "sprocket";
const folder = "SMOKEfolder";
const checkpoint =
  "https://graph.microsoft.com/v1.0/me/mailFolders/" +
  folder +
  "/messages/delta?$deltatoken=checkpoint";
const resetMarker = "smr1_" + "C".repeat(43);
const sensitive = /951753|buyer@example|John Smith|cccccccccccc|DatabaseMarker/i;
const body = "The sprocket was purchased by John Smith. Email buyer@example.invalid about code 951753." +
  "\n" + resetMarker + "\npostgres://writer:DatabaseMarker@127.0.0.1/test";
const json = (data: unknown, status = 200) => Response.json(data, { status });
const billThread = (id: string) => id.replace(/-(?:notice|reminder|failure|paid|installment)$/, "");

function fixture(url: URL, init?: RequestInit) {
  assert.equal(init?.method, "GET");
  assert.equal(init.redirect, "error");
  const gm = url.hostname === "gmail.googleapis.com";
  const p = gm ? "gmail" : "hotmail";
  assert.equal(
    new Headers(init.headers).get("authorization"),
    "Bearer fixture-" + p,
  );
  const path = url.pathname;
  if (gm) {
    if (usingWeeklyBillsMail && path.endsWith("/messages")) {
      if (url.searchParams.get("fields") === "messages/id,nextPageToken,resultSizeEstimate")
        return json({ messages: weeklyBillsMail.map(({ id }) => ({ id })) });
      assert.equal(url.searchParams.get("labelIds"), "INBOX");
      assert.equal(
        url.searchParams.get("q"),
        "after:" + (Date.parse(weeklyBillsStart) / 1000 - 1),
      );
      return json({ messages: weeklyBillsMail.map(({ id }) => ({ id, threadId: billThread(id) })) });
    }
    if (usingWeeklyBillsMail && path.includes("/messages/")) {
      const id = path.split("/").at(-1);
      const mail = weeklyBillsMail.find((message) => message.id === id);
      assert.ok(mail, "Unexpected Gmail body or attachment request");
      const metadata = {
        id: mail.id,
        internalDate: String(Date.parse(mail.day + "T12:00:00Z")),
        labelIds: mail.labels,
      };
      if (url.searchParams.has("fields")) return json(metadata);
      assert.equal(url.searchParams.get("format"), "full");
      weeklyBillsBodyReads.add(mail.id);
      const textPart = {
        mimeType: "text/plain",
        body: { data: Buffer.from(mail.body).toString("base64url") },
      };
      const payload = mail.id === "attachment"
        ? { mimeType: "multipart/mixed", parts: [
          textPart,
          { mimeType: "application/pdf", filename: "statement.pdf", body: { attachmentId: "pdf", size: 512 } },
        ] }
        : textPart;
      return json({
        ...metadata,
        threadId: billThread(mail.id),
        payload: {
          ...payload,
          headers: [{ name: "Subject", value: mail.subject }],
        },
      });
    }
    if (path.endsWith("/labels"))
      return json({ labels: [{ id: "INBOX", name: "Inbox", type: "system" }] });
    if (path.endsWith("/profile")) return json({ historyId: "100" });
    if (path.endsWith("/messages"))
      return json({ messages: [{ id: "old-gmail", threadId: "thread" }] });
    if (path.endsWith("/history")) {
      const since = url.searchParams.get("startHistoryId");
      const message = { id: "old-gmail" };
      if (movement) {
        if (movement === "outside") movePages.push(url.href);
        const event = { message, labelIds: ["INBOX"] };
        return json(movement === "outside"
          ? { historyId: "103", history: [{ labelsRemoved: [event, event] }] }
          : { historyId: "104", history: [{ labelsAdded: [event, event] }] });
      }
      if (phase === 1)
        return json({
          historyId: "105",
          history: since === "105" ? [] : [{ messagesDeleted: [{ message }] }],
        });
      return json({
        historyId: readStatesChanged ? "102" : "101",
        history:
          readStatesChanged && since === "101"
            ? [{ labelsRemoved: [{ message, labelIds: ["UNREAD"] }] }]
            : [],
      });
    }
    if (movement === "outside" && path.endsWith("/messages/old-gmail")) {
      assert.equal(url.searchParams.get("format"), "metadata");
      return json({ id: "old-gmail", labelIds: ["ARCHIVE"], internalDate: "1293840000000" });
    }
    if (path.endsWith("/messages/old-gmail"))
      return phase === 1
        ? json({}, 404)
        : json({
            id: "old-gmail",
            threadId: "thread",
            internalDate: "1293840000000",
            labelIds: readStatesChanged ? ["INBOX"] : ["INBOX", "UNREAD"],
            payload: {
              mimeType: "text/plain",
              headers: [{ name: "Subject", value: "Order receipt" }],
              body: { data: Buffer.from(body).toString("base64url") },
            },
          });
  } else {
    for (const alias of ["deleteditems", "junkemail", "searchfolders"]) {
      if (path.endsWith("/mailFolders/" + alias))
        return json({ id: alias.toUpperCase() });
    }
    if (path.endsWith("/mailFolders"))
      return json({
        value: [
          {
            id: folder,
            parentFolderId: "ROOT",
            displayName: "Receipts",
            childFolderCount: 0,
            isHidden: false,
          },
        ],
      });
    if (movement === "outside" && path.endsWith("/messages/old-hotmail")) {
      assert.equal(path, "/v1.0/me/messages/old-hotmail");
      assert.doesNotMatch(url.searchParams.get("$select") ?? "", /body/);
      return json({ id: "old-hotmail", parentFolderId: "Elsewhere", receivedDateTime: "2011-01-01T00:00:00Z" });
    }
    if (path === "/v1.0/me/messages/old-hotmail")
      return json({
        id: "old-hotmail",
        parentFolderId: folder,
        receivedDateTime: "2011-01-01T00:00:00Z",
      });
    if (path.endsWith("/delta")) {
      if (movement) {
        if (movement === "outside") movePages.push(url.href);
        const event = movement === "outside"
          ? { id: "old-hotmail", "@removed": { reason: "deleted" } }
          : { id: "old-hotmail", receivedDateTime: "2011-01-01T00:00:00Z" };
        return json({ value: [event, event], "@odata.deltaLink": checkpoint + "-" + movement });
      }
      const next = readStatesChanged ? checkpoint + "-read" : checkpoint;
      if (readStatesChanged && url.href === checkpoint)
        return json({
          value: [{ id: "old-hotmail", isRead: false }],
          "@odata.deltaLink": next,
        });
      return json({
        value:
          url.href === next
            ? []
            : [{ id: "old-hotmail", receivedDateTime: "2011-01-01T00:00:00Z" }],
        "@odata.deltaLink": next,
      });
    }
    if (path.endsWith("/messages/old-hotmail"))
      return json({
        id: "old-hotmail",
        conversationId: "thread",
        webLink: "https://outlook.live.com/owa/?ItemID=old-hotmail&viewmodel=ReadMessageItem",
        isRead: !readStatesChanged,
        parentFolderId: folder,
        receivedDateTime: "2011-01-01T00:00:00Z",
        subject: "Order receipt",
        body: { contentType: "text", content: body },
      });
  }
  throw Error("Unrecognized synthetic fixture route");
}

const challenges = new Map<string, string>();
// The fixture drives consent through the real loopback callback. The token
// exchange, refresh and database credential storage run normally.
async function consent(location: string, signal: AbortSignal) {
  const url = new URL(location);
  const target = new URL(url.searchParams.get("redirect_uri")!);
  if (
    target.protocol !== "http:" ||
    !["127.0.0.1", "localhost"].includes(target.hostname)
  )
    throw Error("Bad fixture redirect");
  challenges.set(
    url.searchParams.get("client_id")!,
    url.searchParams.get("code_challenge")!,
  );
  target.search = new URLSearchParams({
    code: "consented",
    state: url.searchParams.get("state")!,
  }).toString();
  const host = target.host;
  target.hostname = "127.0.0.1";
  await new Promise<void>((resolve, reject) => {
    get(target, { headers: { Host: host }, signal }, (res) => {
      res.resume();
      res.once("end", () =>
        res.statusCode === 200 ? resolve() : reject(Error("Callback failed")),
      );
    }).once("error", reject);
  });
}
globalThis.fetch = async (input, init) => {
  const url = new URL(input instanceof Request ? input.url : input.toString());
  if (usingWeeklyBillsMail && process.argv.includes("--report-model") &&
      ["http://127.0.0.1:11434/api/chat", "http://127.0.0.1:11434/v1/chat/completions"].includes(url.href)) {
    assert.doesNotMatch(String(init?.body), weeklyBillsSensitive);
    return realFetch(url, init);
  }
  if (url.href === "http://127.0.0.1:11434/api/chat") {
    const { format } = JSON.parse(String(init?.body));
    const content = format?.properties?.role
      ? { reason: "", role: "none", evidence: -1 }
      : { headline: "", condition: "", timing: "", reason: "The purchase is complete.", evidence: 1, kind: "information" };
    return json({ message: { content: JSON.stringify(content) } });
  }
  if (url.href === embeddingUrl) {
    assert.equal(init?.method, "POST");
    const { input: text } = JSON.parse(String(init.body));
    assert.equal(typeof text, "string");
    assert.equal(sensitive.test(text), false, "An embedding included a private fixture value");
    embeddingInputs.push(text);
    if (denyEmbedding) return json({}, 503);
    if (usingWeeklyBillsMail) {
      assert.doesNotMatch(text, weeklyBillsSensitive);
      return realFetch(embeddingUrl, init);
    }
    return json({ data: [{ embedding: [1, ...Array(383).fill(0)] }] });
  }
  if (
    url.href === "https://oauth2.googleapis.com/token" ||
    url.href === "https://login.microsoftonline.com/consumers/oauth2/v2.0/token"
  ) {
    providerCalls++;
    if (providersOffline) throw Error("Offline provider");
    const params = init?.body;
    assert.ok(params instanceof URLSearchParams);
    assert.equal(init?.method, "POST");
    const provider =
      url.hostname === "oauth2.googleapis.com" ? "gmail" : "hotmail";
    if (params.get("grant_type") === "authorization_code") {
      assert.equal(params.get("code"), "consented");
      assert.equal(
        createHash("sha256")
          .update(params.get("code_verifier")!)
          .digest("base64url"),
        challenges.get(params.get("client_id")!),
      );
    } else {
      assert.equal(params.get("refresh_token"), "refresh-" + provider);
    }
    return json({
      token_type: "Bearer",
      access_token: "fixture-" + provider,
      refresh_token: "refresh-" + provider,
      scope:
        provider === "gmail"
          ? "https://www.googleapis.com/auth/gmail.readonly"
          : "Mail.Read",
    });
  }
  if (
    url.origin !== "https://graph.microsoft.com" &&
    url.origin !== "https://gmail.googleapis.com"
  )
    throw Error("Unexpected egress");
  providerCalls++;
  if (providersOffline) throw Error("Offline provider");
  return fixture(url, init);
};

const migrations = fileURLToPath(new URL("../migrations", import.meta.url));
const name = "semality-smoke-" + randomUUID();
const container = docker([
  "create",
  "--name",
  name,
  "--tmpfs",
  "/var/lib/postgresql/data",
  "-p",
  "127.0.0.1::5432",
  "-e",
  "POSTGRES_DB=semality",
  "-e",
  "POSTGRES_PASSWORD",
  "-e",
  "API_PASSWORD",
  "-e",
  "WRITER_PASSWORD",
  "--mount",
  "type=bind,source=" +
    migrations +
    ",target=/docker-entrypoint-initdb.d,readonly",
  "pgvector/pgvector:pg16",
]);
let pooler: string | undefined, network: string | undefined, poolerFiles: string | undefined;
try {
  docker(["start", container]);
  await waitForPostgres(container, "postgres");
  docker(["exec", "-i", container, "psql", "-Xq", "-v", "ON_ERROR_STOP=1", "-U", "postgres", "-d", "semality"],
    `ALTER ROLE gateway_dashboard LOGIN PASSWORD '${credentials.DASHBOARD_PASSWORD}';\n`);
  if (pooled) {
    network = docker(["network", "create", name]);
    docker(["network", "connect", "--alias", "db", network, container]);
    poolerFiles = mkdtempSync(join(tmpdir(), "semality-pgbouncer-"));
    const config = join(poolerFiles, "pgbouncer.ini");
    const users = join(poolerFiles, "userlist.txt");
    writeFileSync(config, `[databases]
semality = host=db port=5432 dbname=semality
[pgbouncer]
listen_addr = 0.0.0.0
listen_port = 5432
auth_type = scram-sha-256
auth_file = /etc/pgbouncer/userlist.txt
pool_mode = transaction
default_pool_size = 1
max_prepared_statements = 0
[users]
gateway_writer = pool_size=2
`);
    writeFileSync(users, `"gateway_api" "${credentials.API_PASSWORD}"\n` +
      `"gateway_writer" "${credentials.WRITER_PASSWORD}"\n` +
      `"gateway_dashboard" "${credentials.DASHBOARD_PASSWORD}"\n`, { mode: 0o600 });
    pooler = docker([
      "create", "--network", network, "-p", "127.0.0.1::5432",
      "--mount", `type=bind,source=${config},target=/etc/pgbouncer/pgbouncer.ini,readonly`,
      "--mount", `type=bind,source=${users},target=/etc/pgbouncer/userlist.txt,readonly`,
      "ghcr.io/railwayapp-templates/pgbouncer:1.25.2",
    ]);
    docker(["start", pooler]);
    await waitForPostgres(pooler, "gateway_api");
  }
  const address = docker(["port", pooler ?? container, "5432/tcp"]);
  assert.match(address, /^127\.0\.0\.1:\d+$/);
  function databaseUrl(role: "gateway_api" | "gateway_writer" | "gateway_dashboard") {
    const password = role === "gateway_api" ? credentials.API_PASSWORD
      : role === "gateway_writer" ? credentials.WRITER_PASSWORD : credentials.DASHBOARD_PASSWORD;
    return "postgres://" + role + ":" + password + "@" + address + "/semality";
  }
  function layers(role: "gateway_api" | "gateway_writer" | "gateway_dashboard") {
    return Services.pipe(Layer.provideMerge(ConfigProvider.layer(ConfigProvider.fromEnvRecord({
      ...process.env, DATABASE_URL: databaseUrl(role),
    }))));
  }
  const source = Layer.succeed(MailSource, {
    authorize: (provider) =>
      Effect.suspend(() => {
        const location = Promise.withResolvers<string>();
        return Effect.all(
          [
            authorize(provider, (url) => location.resolve(url)),
            Effect.tryPromise({
              try: async (signal) => consent(await location.promise, signal),
              catch: () => failure(500, "smoke_callback_failed"),
            }),
          ],
          { concurrency: 2 },
        ).pipe(Effect.map(([token]) => token));
      }),
    refresh,
    readPage,
    listFolders,
    preview: readOriginalPreview,
    sanitize: sanitizeMailbox,
  });
  let writer = ManagedRuntime.make(
    Layer.merge(layers("gateway_writer"), source),
  );
  const reader = ManagedRuntime.make(layers("gateway_api"));
  const api = gateway(reader);
  const client = new Client({ name: "mailbox-smoke", version: "1" });
  try {
    if (pooled) {
      for (const [runtime, role] of [[reader, "gateway_api"], [writer, "gateway_writer"]] as const) {
        const settings = await runtime.runPromise(Effect.gen(function* () {
          const db = yield* SqlClient.SqlClient;
          return yield* db`SELECT current_user AS role, current_setting('statement_timeout') AS statement,
            current_setting('idle_in_transaction_session_timeout') AS idle`;
        }));
        assert.deepEqual(settings, [{ role, statement: "5s", idle: "20s" }]);
      }
    }
    await new Promise<void>((resolve, reject) => {
      api.server.once("error", reject);
      api.server.listen(0, "127.0.0.1", resolve);
    });
    const addr = api.server.address();
    assert.ok(addr && typeof addr !== "string");
    const base = "http://127.0.0.1:" + addr.port;
    const headers = {
      "content-type": "application/json",
      authorization: "Bearer " + process.env.OWNER_TOKEN,
    };
    const assertMcpMatches = async (
      name: string,
      args: Record<string, unknown>,
      restResult: unknown,
    ) => {
      const tool = await client.callTool({ name, arguments: args });
      assert.deepEqual(tool.structuredContent, restResult);
    };
    const listFixtureMail = async () => {
      const args = {
        receivedRange: {
          start: "2011-01-01T00:00:00Z",
          end: "2011-01-02T00:00:00Z",
        },
      };
      const res = await realFetch(base + "/v1/messages/list", {
        method: "POST",
        headers,
        body: JSON.stringify(args),
      });
      assert.equal(res.status, 200);
      const result = Schema.decodeUnknownSync(ListMessagesResult)(
        await res.json(),
      );
      await assertMcpMatches("list_emails", args, result);
      return result.messages;
    };
    const postSearch = (args: typeof SearchRequest.Type, requestHeaders = headers) =>
      realFetch(base + "/v1/search", {
        method: "POST",
        headers: requestHeaders,
        body: JSON.stringify(args),
      });
    const restSearch = async (args: typeof SearchRequest.Type, requestHeaders = headers) => {
      const res = await postSearch(args, requestHeaders);
      assert.equal(res.status, 200);
      return Schema.decodeUnknownSync(SearchResult)(await res.json());
    };
    const searchResult = async (args: typeof SearchRequest.Type) => {
      const result = await restSearch(args);
      await assertMcpMatches("search_emails", args, result);
      return result;
    };
    const search = async (
      query = label,
      mode: "keyword" | "semantic" | "hybrid" = "keyword",
    ) => {
      const result = await searchResult({ mode, query });
      assert.ok(result.coverage.every((c) => c.effectiveMode === mode));
      return result.hits;
    };
    process.env.PII_REDACTION_ENABLED = "off";
    await assert.rejects(writer.runPromise(connectMailbox("gmail")), {
      code: "invalid_pii_redaction_setting",
    });
    await assert.rejects(writer.runPromise(syncMailbox("gmail")), {
      code: "invalid_pii_redaction_setting",
    });
    assert.equal(providerCalls, 0);
    delete process.env.PII_REDACTION_ENABLED;

    let unredactedAccount: string | undefined;
    for (const provider of ["gmail", "hotmail"] as const) {
      const wanted = provider === "gmail" ? "INBOX" : folder;
      if (provider === "hotmail") process.env.PII_REDACTION_ENABLED = "false";
      const account = await writer.runPromise(
        connectMailbox(
          provider,
          (folders) => {
            assert.ok(folders.some((f) => f.id === wanted && f.name));
            return Effect.succeed([wanted]);
          },
          undefined,
          "2011-01-01",
          "indexed",
        ),
      );
      await writer.runPromise(syncMailbox(provider));
      if (provider === "hotmail") unredactedAccount = account;
    }
    assert.ok(unredactedAccount);
    const unredactedMessage = localId(
      Buffer.from(process.env.OAUTH_STORAGE_KEY!, "hex"), unredactedAccount, "message", "old-hotmail",
    );
    delete process.env.PII_REDACTION_ENABLED;
    await client.connect(
      new StreamableHTTPClientTransport(new URL(base + "/mcp"), {
        requestInit: { headers },
        fetch: realFetch,
      }),
    );
    verifyMailboxUpgrade(container);
    let count = providerCalls;
    assert.equal(
      await writer.runPromise(
        processClassification({
          tenant: process.env.OWNER_TENANT_ID!,
          account: unredactedAccount,
        }).pipe(Effect.provide(Classifier.layer)),
      ),
      "idle",
    );
    assert.deepEqual(
      (await writer.runPromise(mailboxStatus)).map((s) => [
        s.provider,
        s.sync_state,
        s.classified,
      ]),
      [
        ["gmail", "idle", 0],
        ["hotmail", "idle", 0],
      ],
    );
    const cliStatus = execFileSync(
      process.execPath,
      ["scripts/mailbox.ts", "status"],
      {
        encoding: "utf8",
        env: {
          ...process.env,
          DATABASE_URL: databaseUrl("gateway_writer"),
          PII_REDACTION_ENABLED: "false",
        },
      },
    );
    assert.match(cliStatus, /Private reviews use redaction/);
    assert.match(cliStatus, /Indexed mailboxes have redaction disabled.*signed-in owners.*redacted reimport/);
    assert.match(cliStatus, /sync_state/);
    assert.match(cliStatus, /classified/);
    assert.doesNotMatch(
      cliStatus,
      /buyer@example|951753|SMOKEfolder|folder_selection_box/,
    );
    const hits = await search();
    assert.equal(hits.length, 1);
    const [gmail] = hits;
    assert.notEqual(gmail.accountId, unredactedAccount);
    const owner = ownerConfig();
    await writer.runPromise(initialize(owner));
    const issue = async (name: string) => {
      const scope = (await writer.runPromise(mailboxStatus)).find(m => m.account_id === gmail.accountId)!;
      const result = await writer.runPromise(changeApplication(owner, {
        action: "application.save", name, days: 1, readMessages: true,
        accounts: [{ id: gmail.accountId, version: scope.share_scope_version }],
      }, Effect.void));
      assert.ok(result.credential);
      assert.ok(result.id);
      return { id: result.id, credential: result.credential };
    };
    const independent = { ...headers, authorization: "Bearer " + (await issue("REST")).credential };
    const spec = await (await realFetch(base + "/openapi.json", { headers: independent })).json();
    assert.ok(spec.paths["/v1/search"].post);
    const query = { mode: "keyword" as const, query: label };
    const page = await restSearch(query, independent);
    assert.deepEqual(page.hits, [gmail]);
    assert.deepEqual(page.coverage.map(c => c.accountId), [gmail.accountId]);
    const message = await (await realFetch(base + "/v1/accounts/" + gmail.accountId + "/messages/" + gmail.messageId,
      { headers: independent })).json();
    assert.equal(message.citation.url, "https://mail.google.com/mail/#all/old-gmail");
    const concurrent = await Promise.all(Array.from({ length: 62 }, async () => {
      const response = await realFetch(base + "/v1/categories", { headers: independent });
      await response.arrayBuffer();
      return response.status;
    }));
    assert.equal(concurrent.filter(s => s === 200).length, 58);
    assert.equal(concurrent.filter(s => s === 429).length, 4);
    const sdk = new Client({ name: "independent", version: "1" });
    try {
      await sdk.connect(new StreamableHTTPClientTransport(new URL(base + "/mcp"), {
        requestInit: { headers: { authorization: "Bearer " + (await issue("SDK")).credential } }, fetch: realFetch,
      }));
      assert.deepEqual((await sdk.callTool({ name: "search_emails", arguments: query })).structuredContent, page);
      assert.deepEqual((await sdk.callTool({ name: "get_email", arguments: {
        accountId: gmail.accountId, messageId: gmail.messageId,
      } })).structuredContent, message);
    } finally { await sdk.close(); }
    if (process.argv.includes("--hermes")) {
      const root = process.env.HERMES_AGENT_DIR;
      assert.ok(root, "Set HERMES_AGENT_DIR to the Hermes Agent checkout with its venv");
      const home = mkdtempSync(join(tmpdir(), "semality-hermes-"));
      try {
        const { credential } = await issue("Hermes");
        const version = await new Promise<string>((resolve, reject) => {
          const child = execFile(process.env.HERMES_PYTHON ?? join(root, "venv/bin/python"), ["-B", fileURLToPath(new URL("./hermes-smoke.py", import.meta.url))],
            { timeout: 45000, cwd: home, env: { HOME: home, HERMES_HOME: home, PYTHONPATH: root, PATH: process.env.PATH } },
            (error, stdout, stderr) => error ? reject(Error(stderr.replaceAll(credential, "[redacted]") || "Hermes check timed out")) : resolve(stdout.trim()));
          child.stdin!.end(JSON.stringify({ url: base + "/mcp", credential, query, page, message }));
        });
        assert.match(version, /^[\d.]+$/);
        console.log("Hermes " + version + " matched independent REST and MCP SDK search, scope and citation.");
      } finally { rmSync(home, { recursive: true, force: true }); }
    }
    const raw = { accountId: unredactedAccount, messageId: unredactedMessage };
    assert.equal((await realFetch(base + `/v1/accounts/${raw.accountId}/messages/${raw.messageId}`, { headers })).status, 404);
    assert.equal((await realFetch(base + "/v1/classify", {
      method: "POST", headers, body: JSON.stringify({ ...raw, method: "regex" }),
    })).status, 404);
    for (const name of ["get_email", "classify_email"]) {
      const denied = await client.callTool({ name, arguments: raw });
      assert.equal(denied.isError, true);
      assert.deepEqual(denied.content, [{ type: "text", text: "message_unavailable" }]);
    }
    assert.equal(await writer.runPromise(processEmbedding({
      tenant: process.env.OWNER_TENANT_ID!, account: raw.accountId, message: raw.messageId,
    })), "idle");
    assert.equal(embeddingInputs.length, 0);
    assert.deepEqual(
      (await listFixtureMail()).map((m) => [m.messageId, m.readState]),
      [[gmail.messageId, "unread"]],
    );
    for (const hit of hits) {
      const args = { accountId: hit.accountId, messageId: hit.messageId };
      const provenance: typeof hit.provenance = {
        source: "message",
        projection: "redacted",
      };
      assert.deepEqual(hit.provenance, provenance);
      const res = await realFetch(
        base + "/v1/accounts/" + hit.accountId + "/messages/" + hit.messageId,
        { headers },
      );
      assert.equal(res.status, 200);
      const msg = await res.json();
      await assertMcpMatches("get_email", args, msg);
      assert.deepEqual(msg.citation, { provider: "gmail", url: "https://mail.google.com/mail/#all/old-gmail" });
      assert.equal("citation" in hit, false);
      assert.deepEqual(msg.provenance, provenance);
      assert.equal(hit.excerpt, msg.body);
      assert.match(msg.body, /sprocket/);
      assert.doesNotMatch(msg.body, sensitive);
      assert.ok(msg.receivedAt.startsWith("2011-01-01"));
      const classify = { ...args, method: "regex" };
      const response = await realFetch(base + "/v1/classify", {
        method: "POST",
        headers,
        body: JSON.stringify(classify),
      });
      assert.equal(response.status, 200);
      const classified = await response.json();
      assert.deepEqual(classified.provenance, provenance);
      await assertMcpMatches("classify_email", classify, classified);
      const before: number = embeddingInputs.length;
      const index = processEmbedding({
        tenant: process.env.OWNER_TENANT_ID!, account: hit.accountId, message: hit.messageId,
      });
      denyEmbedding = true;
      assert.equal(await writer.runPromise(index), "deferred");
      denyEmbedding = false;
      await writer.runPromise(Effect.gen(function* () {
        const db = yield* SqlClient.SqlClient;
        const [job] = yield* db<{ last_error: string; attempts: number; retry: boolean }>`
          SELECT j.*,j.available_at>now() AS retry,m.payload,m.terms::text
          FROM embedding_jobs j JOIN messages m
          ON (j.tenant_id,j.account_id,j.message_id)=(m.tenant_id,m.account_id,m.id)
          WHERE j.tenant_id=${process.env.OWNER_TENANT_ID!} AND j.account_id=${hit.accountId}
            AND j.message_id=${hit.messageId}`;
        assert.deepEqual([job.last_error,job.attempts,job.retry], ["inference_unavailable",1,true]);
        assert.equal(sensitive.test(JSON.stringify(job)), false);
        yield* db`UPDATE embedding_jobs SET available_at=now()
          WHERE tenant_id=${process.env.OWNER_TENANT_ID!} AND account_id=${hit.accountId}
            AND message_id=${hit.messageId}`;
      }));
      const provider = globalThis.fetch;
      try {
        globalThis.fetch = async (input, init) => {
          const rows = await writer.runPromise(Effect.gen(function* () {
            const db = yield* SqlClient.SqlClient;
            return yield* db`SELECT 1 FROM embedding_jobs j JOIN messages m
              ON (m.tenant_id,m.account_id,m.id)=(j.tenant_id,j.account_id,j.message_id)
              WHERE j.tenant_id=${owner.tenant} AND j.account_id=${hit.accountId}
                AND j.message_id=${hit.messageId} AND j.lease_id IS NOT NULL FOR UPDATE OF m,j`;
          }).pipe(Effect.timeout("5 seconds")));
          assert.equal(rows.length, 1);
          return provider(input, init);
        };
        assert.equal(await writer.runPromise(index), "indexed");
      } finally {
        globalThis.fetch = provider;
      }
      assert.deepEqual(embeddingInputs.slice(before), Array(2).fill(msg.subject + "\n" + msg.body));
    }
    assert.deepEqual(await search("buyer@example.invalid"), []);
    assert.deepEqual(await search("nobody@example.invalid"), []);
    const masked = { query: "buyer@example.invalid", mode: "hybrid" as const };
    const exact = await searchResult(masked);
    assert.deepEqual(exact.hits, []);
    assert.equal(exact.completeForRequestedMode, false);
    assert.ok(exact.coverage.length && exact.coverage.every(c =>
      c.effectiveMode === "keyword" && c.reasons.includes("semantic_query_redacted")));
    assert.equal((await postSearch({ ...masked, mode: "semantic" })).status, 422);
    assert.equal(embeddingInputs.length, 2);
    await search(label + " " + resetMarker, "semantic");
    assert.match(embeddingInputs.at(-1)!, /\[SECRET\]/);
    for (const mode of ["semantic", "hybrid"] as const) {
      const matches = await search(label, mode);
      assert.deepEqual(
        new Set(matches.map((h) => h.messageId)),
        new Set(hits.map((h) => h.messageId)),
      );
    }
    assert.equal(count, providerCalls);
    // A pre-044 indexed message gets its link on an owner preview only.
    await writer.runPromise(configureReviewGrant("issue", ["gmail"]));
    await writer.runPromise(Effect.gen(function* () {
      const db = yield* SqlClient.SqlClient;
      yield* db`UPDATE messages SET original_box=NULL WHERE id=${gmail.messageId}`;
      const preview = yield* mailboxPreview(owner.tenant, gmail.accountId, gmail.messageId);
      assert.equal(preview.original, message.citation.url);
      const [row] = yield* db`SELECT original_box FROM messages WHERE id=${gmail.messageId}`;
      assert.ok(row.original_box && !String(row.original_box).includes("old-gmail"));
    }));
    await writer.runPromise(configureReviewGrant("revoke", []));
    const bare = await realFetch(base + "/v1/search", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: '{"mode":"keyword","query":"sprocket"}',
    });
    assert.equal(bare.status, 401);
    await writer.runPromise(
      editMailboxFolders("hotmail", () => Effect.succeed([]), []),
    );
    assert.equal((await search()).length, 1);
    const restored = await writer.runPromise(
      editMailboxFolders("hotmail", (folders) => {
        assert.ok(folders.some((f) => f.id === folder));
        return Effect.succeed([folder]);
      }),
    );
    assert.equal(restored, true);
    await writer.runPromise(syncMailbox("hotmail"));
    const reimported = await search();
    assert.deepEqual(
      new Set(reimported.map((h) => h.messageId)),
      new Set([gmail.messageId, unredactedMessage]),
    );
    for (const hit of reimported) {
      assert.equal(hit.provenance.projection, "redacted");
      assert.doesNotMatch(hit.excerpt, sensitive);
    }
    const outlook = await realFetch(base + `/v1/accounts/${raw.accountId}/messages/${raw.messageId}`, { headers });
    const outlookMessage = await outlook.json();
    assert.deepEqual(outlookMessage.citation, {
      provider: "hotmail", url: "https://outlook.live.com/owa/?ItemID=old-hotmail&viewmodel=ReadMessageItem",
    });
    await assertMcpMatches("get_email", raw, outlookMessage);
    assert.deepEqual(await search("buyer@example.invalid"), []);
    const readStates = async () =>
      new Map((await listFixtureMail()).map((m) => [m.accountId, m.readState]));
    assert.deepEqual(
      await readStates(),
      new Map([
        [gmail.accountId, "unread"],
        [unredactedAccount, "read"],
      ]),
    );
    const gmailIndex = Effect.gen(function* () {
      const db = yield* SqlClient.SqlClient;
      const [row] = yield* db<{
        revision: number;
        embedded: boolean;
        model: string;
        vector: string;
        category_labels: string[] | null;
      }>`
        SELECT revision, embedding IS NOT NULL AS embedded, model, embedding::text AS vector, category_labels
        FROM messages WHERE tenant_id=${process.env.OWNER_TENANT_ID!} AND account_id=${gmail.accountId} AND id=${gmail.messageId}`;
      return row;
    });
    // A waiting classifier must leave the source available to a concurrent owner correction.
    const fixtureFetch = globalThis.fetch;
    try {
      globalThis.fetch = async (input, init) => {
        assert.equal(String(input), "http://127.0.0.1:11434/v1/chat/completions");
        assert.doesNotMatch(String(init?.body), sensitive);
        const rows = await writer.runPromise(Effect.gen(function* () {
          const db = yield* SqlClient.SqlClient;
          return yield* db`SELECT 1 FROM messages WHERE tenant_id=${owner.tenant}
            AND account_id=${gmail.accountId} AND id=${gmail.messageId} AND category_lease IS NOT NULL FOR UPDATE`;
        }).pipe(Effect.timeout("5 seconds")));
        assert.equal(rows.length, 1);
        return json({ choices: [{ message: { content: JSON.stringify({ findings: [] }) } }] });
      };
      assert.equal(await writer.runPromise(processClassification({
        tenant: owner.tenant, account: gmail.accountId, message: gmail.messageId, method: "llm",
      }).pipe(
        Effect.provide(Classifier.layer),
        Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromUnknown({ CLASSIFIER_MODE: "llm" })),
      )), "classified");
    } finally {
      globalThis.fetch = fixtureFetch;
    }
    const beforeReadChange = await writer.runPromise(gmailIndex);
    assert.deepEqual(beforeReadChange.category_labels, []);
    assert.equal(beforeReadChange.embedded, true);
    readStatesChanged = true;
    for (const provider of ["gmail", "hotmail"] as const)
      await writer.runPromise(syncMailbox(provider));
    assert.deepEqual(
      await readStates(),
      new Map([
        [gmail.accountId, "read"],
        [unredactedAccount, "unread"],
      ]),
    );
    assert.deepEqual(await writer.runPromise(gmailIndex), beforeReadChange);

    // Abort after the move removes a message but before the cursor can commit.
    const sql = fixtureSql(container);
    const mailIds = async () => (await listFixtureMail()).map(row => row.messageId).sort();
    const bothIds = [gmail.messageId, unredactedMessage].sort();
    const providers = ["gmail", "hotmail"] as const;
    movement = "outside";
    sql(`CREATE FUNCTION refuse_checkpoint() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF EXISTS (SELECT FROM messages WHERE (tenant_id,account_id)=(NEW.tenant_id,NEW.account_id)) THEN RETURN NEW; END IF;
        RAISE EXCEPTION 'synthetic checkpoint interruption';
      END $$;
      CREATE TRIGGER refuse_checkpoint BEFORE UPDATE OF cursor_box ON mailbox_connections
        FOR EACH ROW WHEN (NEW.cursor_box IS NOT NULL) EXECUTE FUNCTION refuse_checkpoint();`);
    try {
      for (const provider of providers) {
        await assert.rejects(writer.runPromise(syncMailbox(provider)), error => {
          while (error instanceof Error && error.cause instanceof Error) error = error.cause;
          return error instanceof Error && error.message === "synthetic checkpoint interruption";
        });
        assert.deepEqual(await mailIds(), bothIds);
        assert.deepEqual(await writer.runPromise(gmailIndex), beforeReadChange);
      }
    } finally {
      sql("DROP TRIGGER refuse_checkpoint ON mailbox_connections; DROP FUNCTION refuse_checkpoint()");
    }
    for (const provider of providers) await writer.runPromise(syncMailbox(provider));
    // Outlook commits a separate folder inventory page before reading the message delta.
    assert.equal(movePages.length, 4);
    assert.deepEqual(movePages.slice(2), movePages.slice(0, 2));
    assert.equal(new URL(movePages[0]).searchParams.get("startHistoryId"), "102");
    assert.equal(movePages[1], checkpoint + "-read");
    assert.deepEqual(await mailIds(), []);
    assert.deepEqual(await search(), []);
    assert.equal(sql(`SELECT (SELECT count(*) FROM messages)+(SELECT count(*) FROM members)
      +(SELECT count(*) FROM embedding_jobs)+(SELECT count(*) FROM mailbox_message_folders)`), "0");
    movement = "returned";
    for (const provider of providers) await writer.runPromise(syncMailbox(provider));
    const replayState = () => sql(`SELECT m.id,m.revision,md5(m.payload),md5(m.original_box),m.is_read,j.id
      FROM messages m JOIN embedding_jobs j
        ON (m.tenant_id,m.account_id,m.id,m.revision)=(j.tenant_id,j.account_id,j.message_id,j.revision)
      WHERE m.original_box IS NOT NULL ORDER BY m.id`);
    const restoredState = replayState();
    assert.equal(restoredState.split("\n").length, 2);
    assert.deepEqual(await mailIds(), bothIds);
    for (const provider of providers) await writer.runPromise(syncMailbox(provider));
    assert.equal(replayState(), restoredState);
    assert.deepEqual(await mailIds(), bothIds);
    assert.deepEqual((await search()).map(hit => hit.messageId).sort(), bothIds);
    movement = undefined;
    console.log("Gmail and Outlook moves passed for rollback, deletion, re-entry and replay with stable message and job IDs.");

    for (const provider of ["gmail", "hotmail"] as const) {
      await writer.runPromise(editMailboxHistory(provider, "2011-01-02"));
      assert.equal((await search()).length, 1);
      await writer.runPromise(syncMailbox(provider));
      assert.equal((await search()).length, 1);
      await writer.runPromise(editMailboxHistory(provider, "2011-01-01"));
      await writer.runPromise(syncMailbox(provider));
      assert.deepEqual(
        new Set((await search()).map((hit) => hit.messageId)),
        new Set(reimported.map((hit) => hit.messageId)),
      );
    }
    const recovery = process.argv.includes("--recovery");
    assert.equal((await postSearch(query, independent)).status, 401);
    const retained = reimported.find((h) => h.accountId === unredactedAccount)!;
    const removed = gmail;
    let pendingDelivery: string | undefined;
    if (recovery) {
      const next = secret();
      const setProfile = (name: "fixture" | "default") => docker(["exec", "-i", container, "psql", "-Xq",
        "-v", "ON_ERROR_STOP=1", "-U", "postgres", "-d", "semality"], `UPDATE system_settings SET inference_profile='${name}'`);
      setProfile("fixture");
      const rotate = () => execFileSync(process.execPath, ["scripts/rotate-refresh-key.ts"], {
        encoding: "utf8",
        env: {
          DATABASE_URL: databaseUrl("gateway_writer"), OAUTH_STORAGE_KEY: process.env.OAUTH_STORAGE_KEY,
          MAILBOX_NEXT_REFRESH_KEY: next,
        },
      });
      const log = rotate();
      assert.match(log, /"rotated":2/);
      assert.ok(!log.includes(next) && !log.includes(process.env.OAUTH_STORAGE_KEY!));
      assert.match(rotate(), /"alreadyActive":true/);
      setProfile("default");
      const before = providerCalls;
      await assert.rejects(writer.runPromise(syncMailbox("gmail")), { code: "invalid_refresh_key" });
      assert.equal(providerCalls, before);
      await writer.dispose();
      process.env.MAILBOX_REFRESH_KEY = next;
      writer = ManagedRuntime.make(Layer.merge(layers("gateway_writer"), source));
      await writer.runPromise(syncMailbox("gmail"));
      assert.deepEqual(await search(), reimported);
      console.log("Refresh key rotation passed for two accounts, a repeat invocation and a stale worker.");
      const task = await writer.runPromise(
        saveTask(owner, {
          name: "Fixture count",
          provider: "any",
          read: "any",
          days: 7,
          cadence: "daily",
          enabled: true,
        }),
      );
      await writer.runPromise(
        saveHook(owner, {
          name: "Isolated receiver",
          url: "https://example.org/fixture",
          enabled: true,
        }),
      );
      const run = await writer.runPromise(runTask(owner, task.id));
      const claimed = await writer.runPromise(claimDelivery(owner));
      assert.ok(run && claimed);
      assert.equal(claimed.request.payload.data.runId, run.id);
      pendingDelivery = claimed.id;
      assert.equal(
        await writer.runPromise(
          processEmbedding({
            tenant: process.env.OWNER_TENANT_ID!,
            account: retained.accountId,
            message: retained.messageId,
          }),
        ),
        "indexed",
      );
    }
    const delegated = recovery ? await issue("Restore fixture") : undefined;
    const snapshot = recovery ? snapshotFixture(container) : undefined;
    if (delegated) {
      await writer.runPromise(changeApplication(owner, {
        action: "application.revoke", client: { id: delegated.id, version: 1 },
      }, Effect.void));
      assert.equal((await postSearch(query, { ...headers, authorization: "Bearer " + delegated.credential })).status, 401);
    }
    phase = 1;
    for (const provider of ["gmail", "hotmail"] as const)
      await writer.runPromise(syncMailbox(provider));
    count = providerCalls;
    assert.equal((await search()).length, 1);
    assert.equal(count, providerCalls);
    const status = await writer.runPromise(mailboxStatus);
    assert.deepEqual(
      status.map((s) => [s.provider, s.messages]),
      [
        ["gmail", 0],
        ["hotmail", 1],
      ],
    );
    await writer.runPromise(disconnectMailbox("hotmail"));
    assert.deepEqual(await search(), []);
    assert.deepEqual(await listFixtureMail(), []);
    assert.equal(count, providerCalls);
    if (snapshot) {
      const principal = sql("SELECT owner_id FROM workspaces");
      await verifyFixtureRecovery(
        snapshot,
        {
          tenant: process.env.OWNER_TENANT_ID!,
          gmail: removed.accountId,
          message: removed.messageId,
          hotmail: retained.accountId,
          principal,
          client: delegated!.id,
          delivery: pendingDelivery!,
        },
        Buffer.from(process.env.CONTENT_KEY!, "hex"),
      );
    }
    // Exercise native role grants, JSONB key decoding and the private write
    // path with a disposable recipient, after the indexed recovery fixture.
    phase = 0;
    await writer.runPromise(convertToPrivateReview("gmail"));
    const beforeKey = providerCalls;
    await assert.rejects(writer.runPromise(syncMailbox("gmail")), {
      code: "review_key_required",
    });
    assert.equal(providerCalls, beforeKey);
    const reviewToken = await writer.runPromise(
      configureReviewGrant("issue", ["gmail"]),
    );
    const privateHeaders = {
      ...headers,
      authorization: "Bearer " + reviewToken,
    };
    const pair = await generateKeyPair("RSA-OAEP-256", {
      modulusLength: 3072,
      extractable: true,
    });
    const pub = await exportJWK(pair.publicKey);
    const publicKey = { kty: pub.kty, n: pub.n, e: pub.e };
    const wrappedPrivateKey = await new CompactEncrypt(
      Buffer.from(JSON.stringify(await exportJWK(pair.privateKey))),
    )
      .setProtectedHeader({
        alg: "PBES2-HS256+A128KW",
        enc: "A256GCM",
        typ: "semality-private-key-v1",
        kid: await calculateJwkThumbprint(pub),
      })
      .setKeyManagementParameters({ p2c: 600000 })
      .encrypt(randomBytes(32));
    const registration = await realFetch(base + "/v1/review/key", {
      method: "POST",
      headers: privateHeaders,
      body: JSON.stringify({ publicKey, wrappedPrivateKey }),
    });
    assert.equal(registration.status, 201);
    await writer.runPromise(Effect.gen(function* () {
      const db = yield* SqlClient.SqlClient;
      yield* db`UPDATE accounts SET retention_days=36500 WHERE id=${removed.accountId}`;
    }));
    await writer.runPromise(syncMailbox("gmail"));
    const privateRead = await realFetch(
      base + "/v1/review/items/" + removed.accountId + "/" + removed.messageId,
      { headers: privateHeaders },
    );
    assert.equal(privateRead.status, 200);
    const { envelope, retentionDeadline } = await privateRead.json();
    assert.ok(Date.parse(retentionDeadline) > Date.now());
    assert.ok(!envelope.includes(label));
    const decrypted = await compactDecrypt(envelope, pair.privateKey);
    assert.match(
      JSON.parse(new TextDecoder().decode(decrypted.plaintext)).review.passage,
      /sprocket/i,
    );
    assert.equal((await search()).length, 0);
    const privateSql = (query: string) => docker(["exec", "-i", container, "psql", "-XqAt",
      "-v", "ON_ERROR_STOP=1", "-U", "postgres", "-d", "semality"], query);
    privateSql("UPDATE private_review_items SET retention_until=statement_timestamp() WHERE retention_until IS NOT NULL");
    const expired = await realFetch(base + "/v1/review/items/" + removed.accountId + "/" + removed.messageId,
      { headers: privateHeaders });
    assert.equal(expired.status, 404);
    assert.ok((await writer.runPromise(expireMail)).removed > 0);
    assert.equal(privateSql("SELECT count(*) FROM private_review_items WHERE retention_until IS NOT NULL").trim(), "0");
    assert.equal((await writer.runPromise(expireMail)).removed, 0);
    await writer.runPromise(disconnectMailbox("gmail"));
    console.log(
      "Native private review passed for key enrollment, scoped ciphertext retrieval, client decryption, rolling expiry and disconnect.",
    );
    console.log(
      "Native PostgreSQL/pgvector passed for repeat upgrades, Gmail and Hotmail fixture sync and read-state changes, scoped REST/MCP reads and listings, deletion and disconnect with local Presidio.",
    );
    if (process.argv.includes("--gmail-tasks")) {
      usingWeeklyBillsMail = true;
      const tenant = process.env.OWNER_TENANT_ID!;
      const account = await writer.runPromise(
        connectMailbox("gmail", undefined, ["INBOX"], weeklyBillsStart, "indexed"),
      );
      const unavailableAnalyzer = ConfigProvider.fromEnvRecord({
        ...process.env,
        PRESIDIO_URL: "http://127.0.0.1:1/analyze",
      });
      await assert.rejects(writer.runPromise(syncMailbox("gmail").pipe(
        Effect.provideService(ConfigProvider.ConfigProvider, unavailableAnalyzer),
      )), { code: "local_privacy_analysis_failed" });
      const [blocked] = await writer.runPromise(mailboxStatus);
      assert.equal(blocked.messages, 0);
      assert.equal(blocked.embedded, 0);
      assert.equal(blocked.synced_at, null);
      weeklyBillsBodyReads.clear();
      await writer.runPromise(syncMailbox("gmail"));
      const expected = weeklyBillsMail.filter(
        (mail) => mail.labels.includes("INBOX") && mail.day >= weeklyBillsStart,
      );
      assert.deepEqual(weeklyBillsBodyReads, new Set(expected.map((mail) => mail.id)));

      const key = Buffer.from(process.env.CONTENT_KEY!, "hex");
      const messageId = (id: string) => localId(
        Buffer.from(process.env.OAUTH_STORAGE_KEY!, "hex"), account, "message", id,
      );
      const stored = await writer.runPromise(Effect.gen(function* () {
        const db = yield* SqlClient.SqlClient;
        return yield* db<{
          id: string; revision: number; projection_revision: number;
          projection_redacted: boolean; payload: string; terms: string;
          pending_revision: number;
        }>`SELECT m.id,m.revision,m.projection_revision,m.projection_redacted,m.payload,
            m.terms::text,j.revision AS pending_revision
          FROM messages m LEFT JOIN embedding_jobs j
            ON (m.tenant_id,m.account_id,m.id)=(j.tenant_id,j.account_id,j.message_id)
          WHERE m.tenant_id=${tenant} AND m.account_id=${account}`;
      }));
      assert.deepEqual(new Set(stored.map((row) => row.id)), new Set(expected.map((m) => messageId(m.id))));
      const cleanTexts = new Map<string, string>();
      for (const row of stored) {
        assert.equal(row.projection_redacted, true);
        assert.equal(row.projection_revision, row.revision);
        assert.equal(row.pending_revision, row.revision);
        assert.doesNotMatch(row.terms, /ivy|example\.invalid|john|smith|951753|quotedfixturecanary/i);
        assert.doesNotMatch(row.payload, /Cedar Water|CW-4827/);
        const clean = decrypt(key, [tenant, account, row.id, row.revision].join("/"), row.payload);
        const text = clean.subject + "\n" + clean.body;
        assert.doesNotMatch(text, weeklyBillsSensitive);
        cleanTexts.set(row.id, text);
        if (row.id === messageId("water-notice")) {
          assert.match(clean.subject, /\[EMAIL\]/);
          assert.match(clean.body, /\$48\.27.*December 3, 2026.*CW-4827/);
        }
      }

      const beforeSearch = providerCalls;
      providersOffline = true;
      const request = {
        accountIds: [account],
        receivedRange: { start: "2026-10-01T00:00:00Z", end: "2026-12-03T18:00:00Z" },
        query: weeklyBillsParaphrase,
        limit: 3,
      };
      const pending = await searchResult({ ...request, mode: "hybrid" });
      assert.equal(pending.completeForRequestedMode, false);
      assert.equal(pending.coverage[0].effectiveMode, "keyword");
      assert.deepEqual(pending.coverage[0].reasons, ["semantic_index_unavailable", "history_start_limit"]);
      assert.equal(pending.coverage[0].historyStart, weeklyBillsStart + "T00:00:00.000Z");
      assert.ok(pending.coverage[0].asOf);
      assert.deepEqual(pending.hits, []);

      const index = async (id: string) => {
        const message = messageId(id);
        const before = embeddingInputs.length;
        assert.equal(await writer.runPromise(processEmbedding({ tenant, account, message })), "indexed");
        assert.deepEqual(embeddingInputs.slice(before), [cleanTexts.get(message)]);
      };
      await index("heat-notice");
      const partial = await searchResult({ ...request, mode: "hybrid" });
      assert.equal(partial.coverage[0].effectiveMode, "hybrid");
      assert.deepEqual(partial.coverage[0].reasons, ["semantic_index_partial", "history_start_limit"]);
      assert.equal(partial.hits[0]?.messageId, messageId("heat-notice"));
      for (const mail of expected.filter((mail) => mail.id !== "heat-notice")) await index(mail.id);

      const syncState = () => writer.runPromise(Effect.gen(function* () {
        const db = yield* SqlClient.SqlClient;
        return yield* db`SELECT c.xmin::text AS connection_version,a.synced_at,
          (SELECT count(*) FROM embedding_jobs j WHERE j.tenant_id=c.tenant_id AND j.account_id=c.account_id) AS jobs
          FROM mailbox_connections c JOIN accounts a ON a.tenant_id=c.tenant_id AND a.id=c.account_id
          WHERE c.tenant_id=${tenant} AND c.account_id=${account}`;
      }));
      const imported = await syncState();
      assert.equal(imported.length, 1);
      const scope = {
        ...request,
        receivedRange: { ...request.receivedRange, start: weeklyBillsStart + "T00:00:00Z" },
      };
      const lexical = await searchResult({ ...scope, mode: "keyword" });
      assert.deepEqual(lexical.hits, []);
      for (const mode of ["semantic", "hybrid"] as const) {
        const result = await searchResult({ ...scope, mode });
        assert.equal(result.hits[0]?.messageId, messageId("heat-notice"));
        assert.ok(result.hits.every((hit) => hit.provenance.projection === "redacted"));
        assert.equal(result.completeForRequestedMode, true);
      }
      denyEmbedding = true;
      const degraded = await searchResult({ ...scope, query: '"CW-4827"', mode: "hybrid" });
      assert.equal(degraded.coverage[0].effectiveMode, "keyword");
      assert.deepEqual(degraded.coverage[0].reasons, ["semantic_index_unavailable"]);
      denyEmbedding = false;
      for (const [query, ids] of [
        ['"CW-4827"', ["water-notice", "water-reminder", "water-failure"]],
        ['"NB-7210"', ["broadband-notice", "broadband-paid"]],
        ['"NB-7211"', ["broadband-installment"]],
      ] as const) {
        const result = await searchResult({ ...scope, query, mode: "keyword" });
        assert.deepEqual(new Set(result.hits.map((hit) => hit.messageId)), new Set(ids.map(messageId)));
      }
      for (const [id, evidence] of [
        ["water-failure", /did not go through/],
        ["broadband-paid", /received and applied/],
      ] as const) {
        const args = { accountId: account, messageId: messageId(id) };
        const response = await realFetch(
          base + "/v1/accounts/" + account + "/messages/" + args.messageId,
          { headers },
        );
        assert.equal(response.status, 200);
        const source = await response.json();
        assert.equal(source.provenance.projection, "redacted");
        assert.match(source.body, evidence);
        await assertMcpMatches("get_email", args, source);
      }
      for (const query of ["951753", '"John Smith"', "ivy-owner@example.invalid", "quotedfixturecanary"]) {
        assert.deepEqual((await searchResult({ ...scope, query, mode: "keyword" })).hits, []);
      }
      assert.equal(providerCalls, beforeSearch);
      assert.deepEqual(await syncState(), imported);
      providersOffline = false;
      if (pooled) {
        const secondTenant = randomUUID();
        const secondToken = secret();
        const secondKey = secret();
        const secondEnv = ConfigProvider.fromEnvRecord({
          ...process.env, OWNER_TENANT_ID: secondTenant, OWNER_TOKEN: secondToken,
          OAUTH_STORAGE_KEY: secondKey,
        });
        const secondOwner = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
          effect.pipe(Effect.provideService(ConfigProvider.ConfigProvider, secondEnv));
        const secondAccount = await writer.runPromise(secondOwner(Effect.gen(function* () {
          const accountId = yield* connectMailbox("gmail", undefined, ["INBOX"], weeklyBillsStart, "indexed");
          yield* syncMailbox("gmail");
          return accountId;
        })));
        const secondMessage = localId(Buffer.from(secondKey, "hex"), secondAccount, "message", "heat-notice");
        assert.equal(await writer.runPromise(processEmbedding({
          tenant: secondTenant, account: secondAccount, message: secondMessage,
        })), "indexed");
        const secondHeaders = { ...headers, authorization: "Bearer " + secondToken };
        const open = (actor: typeof headers, accountId: string, id: string) =>
          realFetch(`${base}/v1/accounts/${accountId}/messages/${id}`, { headers: actor });
        const unfiltered = { mode: "semantic", query: scope.query, receivedRange: scope.receivedRange } as const;
        for (const [actor, ownAccount, ownMessage, foreignAccount, foreignMessage] of [
          [headers, account, messageId("heat-notice"), secondAccount, secondMessage],
          [secondHeaders, secondAccount, secondMessage, account, messageId("heat-notice")],
          [headers, account, messageId("heat-notice"), secondAccount, secondMessage],
        ] as const) {
          const visible = await restSearch(unfiltered, actor);
          assert.deepEqual(visible.coverage.map((item) => item.accountId), [ownAccount]);
          assert.equal(visible.hits[0]?.messageId, ownMessage);
          assert.ok(visible.hits.every((hit) => hit.accountId === ownAccount));
          const hidden = await postSearch({ ...unfiltered, accountIds: [foreignAccount] }, actor);
          assert.equal(hidden.status, 404);
          assert.equal((await hidden.json()).code, "unavailable_account");
          const own = await open(actor, ownAccount, ownMessage);
          assert.equal(own.status, 200);
          assert.equal((await own.json()).provenance.projection, "redacted");
          const foreign = await open(actor, foreignAccount, foreignMessage);
          assert.equal(foreign.status, 404);
          assert.equal((await foreign.json()).code, "message_unavailable");
        }
        const unscoped = await reader.runPromise(Effect.gen(function* () {
          const db = yield* SqlClient.SqlClient;
          return yield* db`SELECT nullif(current_setting('gateway.tenant',true),'') AS tenant,
            nullif(current_setting('gateway.principal',true),'') AS principal,
            (SELECT count(*)::int FROM messages) AS visible`;
        }));
        assert.deepEqual(unscoped, [{ tenant: null, principal: null, visible: 0 }]);
        await writer.runPromise(secondOwner(disconnectMailbox("gmail")));
        console.log("PgBouncer isolation passed for two Gmail tenants reusing one reader backend, scoped search and direct reads, and clean transaction scope.");
      }
      if (process.argv.includes("--gmail-report")) {
        const restarted = ManagedRuntime.make(Layer.merge(layers("gateway_writer"), source));
        const dashboard = ManagedRuntime.make(Layer.merge(layers("gateway_dashboard"), source));
        try {
          await verifyGmailReport(
            (effect) => writer.runPromise(effect), (effect) => restarted.runPromise(effect),
            (effect) => dashboard.runPromise(effect),
            ownerConfig(), account, {
              keyId: await calculateJwkThumbprint(pub), publicKey,
              privateKey: pair.privateKey, wrappedPrivateKey,
            }, messageId, () => providerCalls,
            process.argv.includes("--report-worker") ? databaseUrl("gateway_writer") : undefined,
            recovery ? container : undefined,
          );
        } finally {
          await Promise.all([restarted.dispose(), dashboard.dispose()]);
        }
      }
      await writer.runPromise(Effect.gen(function* () {
        const db = yield* SqlClient.SqlClient;
        yield* db`DELETE FROM access_grants WHERE tenant_id=${tenant} AND account_id=${account}`;
      }));
      const beforeRevocationSearch = providerCalls;
      const revoked = await searchResult({ query: weeklyBillsParaphrase, mode: "hybrid" });
      assert.deepEqual([revoked.hits, revoked.coverage], [[], []]);
      assert.equal(beforeRevocationSearch, providerCalls);
      await writer.runPromise(disconnectMailbox("gmail"));
      console.log("Gmail Tasks search passed with live local Presidio and Ollama all-minilm:latest. The paraphrase ranked first in semantic and hybrid, and keyword search returned no match.");
    }
    if (process.argv.includes("--report-worker")) {
      const second = ManagedRuntime.make(Layer.merge(layers("gateway_writer"), source));
      const dashboard = ManagedRuntime.make(Layer.merge(layers("gateway_dashboard"), source));
      try {
        await verifyReportWorkerBurst(
          (effect) => writer.runPromise(effect), (effect) => second.runPromise(effect),
          (effect) => dashboard.runPromise(effect), ownerConfig().key,
        );
      } finally {
        await Promise.all([second.dispose(), dashboard.dispose()]);
      }
    }
    if (process.argv.includes("--benchmark"))
      await benchmarkMailbox((job, signal) => writer.runPromise(job, { signal }), base, realFetch);
  } finally {
    await client.close();
    if (api.server.listening) await api.close();
    await writer.dispose();
  }
} finally {
  globalThis.fetch = realFetch;
  if (pooler) docker(["rm", "-f", pooler]);
  docker(["rm", "-f", container]);
  if (network) docker(["network", "rm", network]);
  if (poolerFiles) rmSync(poolerFiles, { recursive: true, force: true });
}
