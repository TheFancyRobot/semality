// The private control socket works from another terminal, even across Codex sessions.
import { execFileSync } from "node:child_process";
import { chmod, lstat, readdir, realpath, rm } from "node:fs/promises";
import { connect, createServer } from "node:net";
import { setTimeout as sleep } from "node:timers/promises";

const directory = ".secrets/mailbox";
const socketPath = (pid) => directory + "/run-" + pid + ".sock";

export async function openStopControl(stop, finished) {
  const dir = await lstat(directory);
  if (!dir.isDirectory() || dir.uid !== process.getuid() || dir.mode & 0o077)
    throw Error(
      "Run npm run mailbox:setup to create private mailbox settings.",
    );
  const path = socketPath(process.pid);
  // Only this process can hold its current PID. Clear a socket left by a crash.
  await rm(path, { force: true });
  let ready = false;
  const server = createServer((socket) => {
    if (!ready) return socket.destroy();
    socket.setTimeout(5000, () => socket.destroy());
    socket.on("error", () => socket.destroy());
    let request = "";
    socket.on("data", (chunk) => {
      request += chunk.toString();
      if (!"stop\n".startsWith(request)) return socket.destroy();
      if (request === "stop\n") {
        socket.setTimeout(0);
        stop();
        finished.then(() => socket.end("stopped\n"));
      }
    });
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(path, resolve);
  });
  try {
    await chmod(path, 0o600);
    ready = true;
  } catch (error) {
    await new Promise((resolve) => server.close(resolve));
    await rm(path, { force: true });
    throw error;
  }
  return () => server.close();
}

function requestStop(path) {
  return new Promise((resolve, reject) => {
    let reply = "";
    const socket = connect(path, () => socket.write("stop\n"));
    socket.setTimeout(20000, () =>
      socket.destroy(Error("Shutdown has not completed.")),
    );
    socket.on("error", (error) => {
      if (error.code === "ECONNREFUSED" || error.code === "ENOENT")
        resolve(false);
      else reject(error);
    });
    socket.on("data", (chunk) => {
      reply += chunk.toString();
    });
    socket.on("end", () => {
      if (reply === "stopped\n") resolve(true);
      else
        reject(
          Error("The mailbox service closed without confirming shutdown."),
        );
    });
  });
}

// Releases before the control socket ran as 'node scripts/mailbox-run.mjs'.
// Match our OS user, exact command and checkout before sending a graceful stop.
async function stopLegacy() {
  let listing;
  try {
    listing = execFileSync(
      "pgrep",
      [
        "-u",
        String(process.getuid()),
        "-f",
        "^([^ ]*/)?node (\\./)?scripts/mailbox-run\\.mjs$",
      ],
      { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
    );
  } catch (error) {
    if (error.status === 1 && !error.stderr?.toString().trim()) return false;
    throw Error(
      "This terminal cannot inspect older Semality processes. Run npm run mailbox:stop from a terminal on this Mac or Linux host.",
    );
  }
  const here = await realpath(".");
  const pids = listing.trim().split(/\s+/).map(Number);
  const stopped = [];
  for (const pid of pids) {
    if (!Number.isSafeInteger(pid) || pid < 2) continue;
    const output = execFileSync(
      "lsof",
      ["-a", "-p", String(pid), "-d", "cwd", "-Fn"],
      {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    if (!output.split("\n").includes("n" + here)) continue;
    process.kill(pid, "SIGTERM");
    stopped.push(pid);
  }
  for (const pid of stopped) {
    const deadline = Date.now() + 20000;
    for (;;) {
      try {
        process.kill(pid, 0);
      } catch (error) {
        if (error.code === "ESRCH") break;
        throw error;
      }
      if (Date.now() >= deadline) throw Error("Shutdown has not completed.");
      await sleep(100);
    }
  }
  return stopped.length > 0;
}

export async function stopMailboxService() {
  const entries = await readdir(directory).catch((error) => {
    if (error.code === "ENOENT") return [];
    throw error;
  });
  let stopped = false;
  for (const entry of entries.filter((name) => /^run-\d+\.sock$/.test(name)))
    if (await requestStop(directory + "/" + entry)) stopped = true;
  return stopped || (await stopLegacy());
}
