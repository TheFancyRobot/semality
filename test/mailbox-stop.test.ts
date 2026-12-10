import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { chmod, lstat, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import test from "node:test";

const runner = fileURLToPath(
  new URL("../scripts/mailbox-run.mjs", import.meta.url),
);

test("the report worker restarts independently and the mailbox host waits for every child to stop", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "semality-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const settings = join(root, ".secrets/mailbox");
  const privacy = "http://127.0.0.1:15002/analyze";
  await mkdir(settings, { recursive: true, mode: 0o700 });
  for (const name of ["owner", "api", "operator", "worker", "providers"])
    await writeFile(join(settings, name + ".env"), name === "worker" ? `SELF_HOSTED_GMAIL_TASKS=true\nPRESIDIO_URL=${privacy}\nWORKER_ONLY=present\n` : "");
  const fixture = `
    import { existsSync, writeFileSync } from "node:fs";
    const role = process.argv[2];
    if (role === "report-worker" && !existsSync("report-worker.crashed")) {
      writeFileSync("report-worker.crashed", "first attempt");
      process.exit(42);
    }
    if (role === "serve") writeFileSync("serve.privacy", JSON.stringify([process.env.PRESIDIO_URL, process.env.WORKER_ONLY]));
    const timer = setInterval(() => {}, 1000);
    process.once("SIGTERM", () => {
      writeFileSync(role + ".done", "stopped");
      clearInterval(timer);
    });
    writeFileSync(role + ".ready", String(process.pid));
  `;
  for (const [dir, file] of [
    ["src", "main.ts"],
    ["scripts", "mailbox.ts"],
  ]) {
    await mkdir(join(root, dir));
    await writeFile(join(root, dir, file), fixture);
  }
  const env: NodeJS.ProcessEnv = { ...process.env, DASHBOARD_MODE: "accounts" };
  delete env.PRESIDIO_URL;
  delete env.WORKER_ONLY;
  const host = spawn(process.execPath, ["--import", "data:text/javascript,process.umask(0o022)", runner], {
    cwd: root,
    env,
    stdio: "ignore",
  });
  t.after(() => {
    if (host.exitCode === null && host.signalCode === null) host.kill();
  });
  const exit = once(host, "exit");
  const roles = ["serve", "worker", "watch", "dashboard", "report-worker"];
  let dashboardPid;
  for (const role of roles) {
    for (let attempt = 0; ; attempt++) {
      try {
        const pid = await readFile(join(root, role + ".ready"), "utf8");
        if (role === "dashboard") dashboardPid = pid;
        break;
      } catch (error) {
        if (attempt >= 200 || host.exitCode !== null) throw error;
        await sleep(25);
      }
    }
  }
  assert.equal(await readFile(join(root, "report-worker.crashed"), "utf8"), "first attempt");
  assert.equal(await readFile(join(root, "dashboard.ready"), "utf8"), dashboardPid);
  const socket = join(settings, `run-${host.pid}.sock`);
  assert.equal((await lstat(socket)).mode & 0o777, 0o600);
  assert.deepEqual(JSON.parse(await readFile(join(root, "serve.privacy"), "utf8")), [privacy, null]);
  const command = spawn(process.execPath, [runner, "stop"], {
    cwd: root,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  command.stdout.on("data", (parts) => {
    output += parts;
  });
  command.stderr.on("data", (parts) => {
    output += parts;
  });
  const [code] = await once(command, "close");
  assert.equal(code, 0, output);
  assert.match(output, /mailbox service stopped/);
  assert.deepEqual(await exit, [0, null]);
  await assert.rejects(lstat(socket), { code: "ENOENT" });
  for (const role of roles)
    assert.equal(await readFile(join(root, role + ".done"), "utf8"), "stopped");
  await chmod(settings, 0o755);
  const unsafe = spawn(process.execPath, [runner], { cwd: root, env, stdio: "ignore" });
  assert.deepEqual(await once(unsafe, "exit"), [1, null]);
});
