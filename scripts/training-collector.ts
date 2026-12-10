// Reference collector for intentionally shared training examples. Run separately from the mailbox database.
import { createHash, timingSafeEqual } from "node:crypto";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { openSync, closeSync, writeFileSync, unlinkSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { DatabaseSync } from "node:sqlite";
import { seal, open } from "../src/privacy.ts";
import { emailTypes } from "../src/review/email-types.js";
import { priorities, actions as actionChoices } from "../src/review/training-labels.js";
import { trainingScope } from "../src/training-scope.ts";
import { readBody } from "../src/http.ts";

process.umask(0o077);
const mode = process.argv[2];
const dbPath = process.env.TRAINING_DB;
const keyHex = process.env.TRAINING_STORAGE_KEY ?? "";
if (!dbPath || !/^[a-f0-9]{64}$/i.test(keyHex) || !["serve", "export", "delete"].includes(mode))
  throw Error("Set TRAINING_DB and a 32-byte hex TRAINING_STORAGE_KEY, then use serve, export FILE or delete RECEIPT.");
const databasePath = dbPath;
const key = Buffer.from(keyHex, "hex");
const db = new DatabaseSync(databasePath, { readOnly: mode === "export" });
const scope = trainingScope(process.env);

// Optional local publisher. The collector stays independent of any dataset
// implementation; an operator can run a private tool after approved writes.
const publishCommand = process.env.TRAINING_PUBLISH_COMMAND;
const autoPublish = process.env.TRAINING_PUBLISH_AUTO !== "false";
const publishDelay = Number(process.env.TRAINING_PUBLISH_DELAY_MS ?? 5000);
if (!Number.isFinite(publishDelay) || publishDelay < 0)
  throw Error("Set TRAINING_PUBLISH_DELAY_MS to a non-negative number of milliseconds.");
const publishRetry = Number(process.env.TRAINING_PUBLISH_RETRY_MS ?? 60_000);
if (!Number.isFinite(publishRetry) || publishRetry <= 0)
  throw Error("Set TRAINING_PUBLISH_RETRY_MS to a positive number of milliseconds.");

let publishTimer: NodeJS.Timeout | undefined;
let retryTimer: NodeJS.Timeout | undefined;
let publishing: Promise<void> | undefined;
let queued = false;
let stopping = false;
type PublishReason = "change" | "start" | "delete";
async function publishNow(reason: PublishReason, strict = false) {
  if (!publishCommand) return;
  if (publishing) { queued = true; return publishing; }
  publishing = (async () => {
    try {
      const settled = Promise.withResolvers<void>();
      const child = spawn(publishCommand, {
        shell: true,
        stdio: ["ignore", "pipe", "pipe"],
        env: {
          ...process.env,
          TRAINING_PUBLISH_REASON: reason,
          ...(reason === "delete" ? { TRAINING_PUBLISH_ALLOW_EMPTY: "1" } : {}),
        },
      });
      let output = "";
      child.stdout?.on("data", chunk => { output += chunk; });
      child.stderr?.on("data", chunk => { output += chunk; });
      const timer = setTimeout(() => child.kill("SIGTERM"), 60_000);
      child.once("error", error => { clearTimeout(timer); settled.reject(error); });
      child.once("close", code => {
        clearTimeout(timer);
        const text = output.trim();
        if (code === 0) {
          if (text) console.log(text);
          settled.resolve();
        } else settled.reject(Error("publish command exited " + code + (text ? ": " + text : "")));
      });
      await settled.promise;
    } catch (error) {
      console.error("Dataset publish failed: " + (error instanceof Error ? error.message : String(error)));
      if (strict) throw error;
      clearTimeout(retryTimer);
      retryTimer = setTimeout(() => { retryTimer = undefined; void publishNow(reason); }, publishRetry);
    } finally {
      publishing = undefined;
    }
  })();
  await publishing;
  if (queued) { queued = false; schedulePublish(0, reason); }
}
function schedulePublish(delay = publishDelay, reason: PublishReason = "change") {
  if (!publishCommand || mode !== "serve" || stopping || !autoPublish) return;
  clearTimeout(publishTimer);
  publishTimer = setTimeout(() => { publishTimer = undefined; void publishNow(reason); }, delay);
}
if (mode === "serve") {
  db.exec("BEGIN IMMEDIATE");
  try {
    db.exec("CREATE TABLE IF NOT EXISTS examples(id TEXT PRIMARY KEY, box TEXT NOT NULL)");
    db.exec("CREATE TABLE IF NOT EXISTS dataset(singleton INTEGER PRIMARY KEY CHECK(singleton=1),scope TEXT NOT NULL)");
    if (!db.prepare("SELECT 1 FROM dataset").get() && scope !== "shared" && db.prepare("SELECT 1 FROM examples LIMIT 1").get())
      throw Error("Use an empty database for a personal dataset.");
    db.prepare("INSERT INTO dataset VALUES(1,?) ON CONFLICT DO NOTHING").run(scope);
    db.exec("COMMIT");
  } catch (error) { db.exec("ROLLBACK"); throw error; }
}
if (db.prepare("SELECT scope FROM dataset WHERE singleton=1").get()?.scope !== scope)
  throw Error("This database belongs to a different training scope.");
const aad = (id: string) => "semality/training/v1/" + (scope === "shared" ? "" : scope + "/") + id;
if (mode === "export") {
  const file = process.argv[3];
  if (!file) throw Error("Choose a new output file for the plaintext JSONL export.");
  const fd = openSync(file, "wx", 0o600);
  let exported = 0, needsLabels = 0;
  try {
    for (const row of db.prepare("SELECT id,box FROM examples ORDER BY rowid").iterate()) {
      const value = JSON.parse(open(key, aad(String(row.id)), String(row.box)).toString("utf8"));
      if (typeof value.input !== "string" || !value.input.trim() ||
          typeof value.label !== "string" || !["attention", "uncertain", "information"].includes(value.label) ||
          typeof value.emailType !== "string" || !Object.hasOwn(emailTypes, value.emailType) ||
          typeof value.priority !== "string" || !Object.hasOwn(priorities, value.priority) ||
          typeof value.action !== "string" || !Object.hasOwn(actionChoices, value.action) ||
          !Array.isArray(value.labels) ||
          JSON.stringify(value.labels) !== JSON.stringify([
            "category:" + value.emailType,
            "priority:" + value.priority,
            "action:" + value.action,
          ])) {
        needsLabels++;
        continue;
      }
      writeFileSync(fd, JSON.stringify({
        input:value.input,
        labels:value.labels,
        category:value.emailType,
        priority:value.priority,
        action:value.action,
        attention:value.label,
      }) + "\n");
      exported++;
    }
  } catch (e) { unlinkSync(file); throw e; }
  finally { closeSync(fd); db.close(); }
  console.error(`Exported ${exported} labeled examples; skipped ${needsLabels} older examples. Update skipped mailbox examples in Semality before exporting again.`);
} else if (mode === "delete") {
  const id = process.argv[3];
  if (!id || !/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(id)) throw Error("Supply a receipt UUID.");
  db.prepare("DELETE FROM examples WHERE id=?").run(id);
  try { await publishNow("delete", true); } finally { db.close(); }
} else {
  const token = process.env.TRAINING_COLLECTOR_TOKEN;
  if (!token || token.length < 32) throw Error("Configure a random collector token of at least 32 characters.");
  const hash = (v: string) => createHash("sha256").update(v).digest();
  const expected = hash("Bearer " + token);
  const save = db.prepare("INSERT INTO examples(id,box) VALUES (?,?) ON CONFLICT DO NOTHING");
  const lookup = db.prepare("SELECT box FROM examples WHERE id=?");
  const server = createServer({ requestTimeout: 15000 }, async (req, res) => {
    res.setHeader("cache-control", "no-store");
    if (req.url !== "/examples" || (req.method !== "POST" && req.method !== "HEAD")) return res.writeHead(404).end();
    if (!timingSafeEqual(hash(req.headers.authorization ?? ""), expected)) return res.writeHead(401).end();
    if ((req.headers["x-semality-dataset"] ?? "shared") !== scope) return res.writeHead(403).end();
    if (req.method === "HEAD") return res.writeHead(200, {"x-semality-dataset":scope}).end();
    const id = req.headers["idempotency-key"];
    if (typeof id !== "string" || !/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(id))
      return res.writeHead(400).end();
    let value;
    try { value = await readBody(req); } catch { return res.writeHead(400).end(); }
    const preserveInput = req.headers["x-semality-replace"] === "true" && req.headers["x-semality-preserve-input"] === "true";
    if (!value || typeof value !== "object" || Array.isArray(value) ||
        !("label" in value) || typeof value.label !== "string" || !["attention","uncertain","information"].includes(value.label))
      return res.writeHead(400).end();
    let input = "input" in value ? value.input : undefined;
    if (!preserveInput && (typeof input !== "string" || !input.trim() || input.length > 7000))
      return res.writeHead(400).end();
    const emailType = "emailType" in value ? value.emailType : undefined;
    if (emailType !== undefined && (typeof emailType !== "string" || !Object.hasOwn(emailTypes,emailType)))
      return res.writeHead(400).end();
    const priority = "priority" in value ? value.priority : undefined;
    const action = "action" in value ? value.action : undefined;
    const labels = "labels" in value ? value.labels : undefined;
    const submittedGroup = "group" in value ? value.group : undefined;
    if (submittedGroup !== undefined && (typeof submittedGroup !== "string" ||
        !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(submittedGroup)))
      return res.writeHead(400).end();
    let group = submittedGroup;
    const hasNewLabels = priority !== undefined || action !== undefined || labels !== undefined;
    if (hasNewLabels && (typeof emailType !== "string" || typeof priority !== "string" || !Object.hasOwn(priorities,priority) ||
        typeof action !== "string" || !Object.hasOwn(actionChoices,action) ||
        !Array.isArray(labels) || JSON.stringify(labels) !== JSON.stringify(["category:"+emailType,"priority:"+priority,"action:"+action])))
      return res.writeHead(400).end();
    try {
      const previous = lookup.get(id);
      if (preserveInput) {
        if (!previous) return res.writeHead(404).end();
        const saved = JSON.parse(open(key, aad(id), String(previous.box)).toString("utf8"));
        input = saved.input;
        if (typeof saved.group === "string") group = saved.group;
      }
      const normalized = {input, label:value.label, ...(group && {group}), ...(emailType && {emailType}),
        ...(hasNewLabels && {priority,action,labels})};
      const data = Buffer.from(JSON.stringify(normalized));
      if (save.run(id, seal(key, aad(id), data)).changes) {
        schedulePublish();
        return res.writeHead(201).end();
      }
      const current = lookup.get(id)!;
      if (open(key, aad(id), String(current.box)).equals(data)) return res.writeHead(200).end();
      if (req.headers["x-semality-replace"] !== "true") return res.writeHead(409).end();
      db.prepare("UPDATE examples SET box=? WHERE id=?").run(seal(key, aad(id), data),id);
      schedulePublish();
      return res.writeHead(200).end();
    } catch { return res.writeHead(500).end(); }
  });
  server.listen(Number(process.env.TRAINING_COLLECTOR_PORT ?? 3489), "127.0.0.1", () => {
    console.log("Training collector listening on 127.0.0.1:" + (server.address() as AddressInfo).port);
    // Reconcile the optional local publisher after a restart.
    schedulePublish(1500, "start");
  });
  const shutdown = async () => {
    if (stopping) return;
    stopping = true;
    const pending = publishTimer !== undefined;
    clearTimeout(publishTimer);
    clearTimeout(retryTimer);
    publishTimer = undefined;
    if (pending || publishing) {
      const timeout = Promise.withResolvers<void>();
      setTimeout(timeout.resolve, 5000);
      await Promise.race([publishNow("change"), timeout.promise]);
    }
    server.close(() => db.close());
  };
  process.once("SIGTERM", () => void shutdown());
  process.once("SIGINT", () => void shutdown());
}
