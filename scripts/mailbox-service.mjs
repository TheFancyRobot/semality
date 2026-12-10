#!/usr/bin/env node
// Install the local mailbox supervisor as a per-user macOS launchd agent.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const label = "com.semality.mailbox";
const root = resolve(import.meta.dirname, "..");

function xmlEscape(value) {
  const entities = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&apos;" };
  return value.replace(/[&<>"']/g, character => entities[character]);
}

export function servicePlan(options = {}) {
  const repo = resolve(options.root ?? root);
  const home = options.home ?? homedir();
  const uid = options.uid ?? process.getuid?.();
  if (uid === undefined) throw Error("This platform has no per-user uid.");
  const plistPath = join(home, "Library", "LaunchAgents", label + ".plist");
  const logPath = join(repo, ".secrets", "mailbox", "service.log");
  const plist = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${label}</string>
  <key>ProgramArguments</key>
  <array>
    <string>/bin/zsh</string>
    <string>-lc</string>
    <string>exec npm run mailbox:run</string>
  </array>
  <key>WorkingDirectory</key>
  <string>${xmlEscape(repo)}</string>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <dict>
    <key>SuccessfulExit</key>
    <false/>
  </dict>
  <key>ThrottleInterval</key>
  <integer>10</integer>
  <key>ProcessType</key>
  <string>Background</string>
  <key>StandardOutPath</key>
  <string>${xmlEscape(logPath)}</string>
  <key>StandardErrorPath</key>
  <string>${xmlEscape(logPath)}</string>
  <key>Umask</key>
  <integer>63</integer>
  <key>ExitTimeOut</key>
  <integer>30</integer>
</dict>
</plist>
`;
  return { label, root: repo, plistPath, logPath, plist, domain: "gui/" + uid };
}

function launchctl(args, allowFailure = false) {
  try {
    return execFileSync("launchctl", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  } catch (error) {
    if (allowFailure) return null;
    const detail = error.stderr?.toString().trim() || error.message;
    throw Error("launchctl " + args.slice(0, 2).join(" ") + " failed: " + detail);
  }
}

function install() {
  const plan = servicePlan();
  if (!existsSync(join(plan.root, ".secrets", "mailbox")))
    throw Error("Run npm run mailbox:setup before installing the service.");
  mkdirSync(dirname(plan.plistPath), { recursive: true, mode: 0o755 });
  writeFileSync(plan.plistPath, plan.plist, { mode: 0o644 });
  launchctl(["bootout", plan.domain + "/" + plan.label], true);
  launchctl(["bootstrap", plan.domain, plan.plistPath]);
  launchctl(["enable", plan.domain + "/" + plan.label]);
  launchctl(["kickstart", plan.domain + "/" + plan.label], true);
  console.log("Installed " + plan.label + " at " + plan.plistPath + ".");
  console.log("The mailbox supervisor starts at login and restarts after a failure.");
  console.log("Logs: " + plan.logPath);
  status(plan);
}

function uninstall() {
  const plan = servicePlan();
  launchctl(["bootout", plan.domain + "/" + plan.label], true);
  rmSync(plan.plistPath, { force: true });
  console.log("Removed " + plan.label + " and " + plan.plistPath + ".");
}

function field(output, name) {
  return new RegExp("^\\s*" + name.replace(/ /g, "\\s+") + " = (.+)$", "m").exec(output)?.[1];
}

function status(plan = servicePlan()) {
  if (!existsSync(plan.plistPath)) {
    console.log("Not installed. Run npm run mailbox:service -- install.");
    return;
  }
  const output = launchctl(["print", plan.domain + "/" + plan.label], true);
  if (!output) {
    console.log("Installed at " + plan.plistPath + " but not loaded. Run install again.");
    return;
  }
  console.log("Loaded: " + plan.label);
  console.log("State: " + (field(output, "state") ?? "unknown"));
  console.log("PID: " + (field(output, "pid") ?? "unknown"));
  console.log("Runs: " + (field(output, "runs") ?? "unknown"));
  const lastExit = field(output, "last exit code") ?? field(output, "last exit status");
  if (lastExit !== undefined) console.log("Last exit: " + lastExit);
  console.log("Logs: " + plan.logPath);
}

function restart() {
  const plan = servicePlan();
  if (!existsSync(plan.plistPath)) throw Error("Install the service first.");
  launchctl(["kickstart", "-k", plan.domain + "/" + plan.label]);
  console.log("Restarted " + plan.label + ".");
}

export function main(command = "status") {
  if (process.platform !== "darwin") throw Error("The launchd installer requires macOS.");
  switch (command) {
    case "install": return install();
    case "uninstall": return uninstall();
    case "status": return status();
    case "restart": return restart();
    default: throw Error("Use install, uninstall, status or restart.");
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    main(process.argv[2] ?? "status");
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
