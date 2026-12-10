// Run each role with its own credentials and stop them together.
import { parseEnv } from "node:util";
import { existsSync, readFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { openStopControl, stopMailboxService } from "./mailbox-control.mjs";

if (process.argv[2] === "stop") {
  try {
    console.log(
      (await stopMailboxService())
        ? "Semality mailbox service stopped."
        : "No running mailbox service found for this project.",
    );
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
} else await run();

async function run() {
  const finished = Promise.withResolvers();
  const closeControl = await openStopControl(() => stop(), finished.promise);
  const launch = (files, script, command, env = process.env) =>
    spawn(
      process.execPath,
      [
        ...files.map((name) => "--env-file=.secrets/mailbox/" + name + ".env"),
        ...(script === "scripts/training-collector.ts" ? [] : ["--env-file-if-exists=.secrets/mailbox/inference.env"]),
        script,
        command,
      ],
      { stdio: "inherit", env },
    );
  const dashboardFiles = ["worker", "operator", "owner", "providers"];
  const settings = (name) => {
    const path = ".secrets/mailbox/" + name + ".env";
    return existsSync(path) ? parseEnv(readFileSync(path, "utf8")) : {};
  };
  const reportSettings = Object.assign({}, ...dashboardFiles.map(settings));
  const reportsEnabled =
    (process.env.SELF_HOSTED_GMAIL_TASKS ?? reportSettings.SELF_HOSTED_GMAIL_TASKS) === "true" &&
    (process.env.DASHBOARD_MODE ?? reportSettings.DASHBOARD_MODE ?? "accounts") === "accounts";
  // Older installations configured the analyzer only in the worker file.
  const privacy = settings("api").PRESIDIO_URL ?? reportSettings.PRESIDIO_URL;
  const apiEnv = privacy === undefined ? process.env : { PRESIDIO_URL: privacy, ...process.env };
  const children = [
    launch(["api"], "src/main.ts", "serve", apiEnv),
    launch(
      (process.env.DASHBOARD_MODE ?? reportSettings.DASHBOARD_MODE) !== "legacy-local" &&
      existsSync(".secrets/mailbox/dashboard.env") ? [...dashboardFiles, "dashboard"] : dashboardFiles,
      "src/main.ts", "dashboard",
    ),
  ];
  const optional = new Map();
  const runtimeFile = ".secrets/mailbox/action-items-runtime.env";
  if (existsSync(runtimeFile) && !(process.env.INFERENCE_PROXY_ORIGIN || settings("inference").INFERENCE_PROXY_ORIGIN)) {
    const { OLLAMA_BIN, ...settings } = parseEnv(readFileSync(runtimeFile, "utf8"));
    if (OLLAMA_BIN) optional.set(spawn(OLLAMA_BIN, ["serve"], { env: {
      OLLAMA_MAX_LOADED_MODELS: "1", OLLAMA_NUM_PARALLEL: "1", ...process.env, ...settings,
    },
      stdio: "ignore" }), "Action Items runtime");
    else console.error("Action Items runtime configuration is missing OLLAMA_BIN.");
  }
  if (existsSync(".secrets/mailbox/training-collector.env"))
    optional.set(launch(["training-collector"], "scripts/training-collector.ts", "serve"), "Training collector");
  children.push(...optional.keys());
  const dashboardOnly = process.argv.includes("--dashboard-only");
  const attentionOnly = dashboardOnly || process.argv.includes("--action-items-only");
  children.push(launch(["worker"], "src/main.ts", attentionOnly ? "attention-worker" : "worker"));
  if (!dashboardOnly) children.push(launch(
    ["worker", "operator", "owner", "providers"], "scripts/mailbox.ts", "watch",
  ));
  let stopping = false;
  let reportChild;
  const reportStop = new AbortController();
  const stop = () => {
    stopping = true;
    reportStop.abort();
    for (const child of [...children, reportChild].filter(Boolean))
      if (child.exitCode === null && child.signalCode === null)
        child.kill("SIGTERM");
  };
  process.once("SIGTERM", stop);
  process.once("SIGINT", stop);
  // The hosted worker is its own service. Locally restart the same process
  // without restarting the dashboard, importer or embedding worker.
  const reports = reportsEnabled ? (async () => {
    let backoff = 1000;
    while (!stopping) {
      const started = Date.now();
      reportChild = launch(["worker", "operator"], "src/main.ts", "report-worker");
      await new Promise((resolve) => {
        reportChild.once("error", resolve);
        reportChild.once("exit", resolve);
      });
      reportChild = undefined;
      if (stopping) break;
      if (Date.now() - started > 60_000) backoff = 1000;
      console.error("Report worker stopped. Restarting.");
      await delay(backoff, undefined, { signal: reportStop.signal }).catch((error) => {
        if (!reportStop.signal.aborted) throw error;
      });
      backoff = Math.min(backoff * 2, 30_000);
    }
  })() : Promise.resolve();
  await Promise.all(
    [reports, ...children.map(
      (child) =>
        new Promise((resolve) => {
          const ended = () => {
            if (!stopping) {
              if (optional.has(child)) console.error(optional.get(child) + " is unavailable.");
              else {
                process.exitCode = 1;
                stop();
              }
            }
            resolve();
          };
          child.once("error", ended);
          child.once("exit", ended);
        }),
    )],
  );

  finished.resolve();
  closeControl();
}
