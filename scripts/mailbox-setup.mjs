import { randomBytes, randomUUID } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";

const root = ".secrets/mailbox";
const port = (name, fallback, minimum = 1) => {
  const value = process.env[name] ?? String(fallback);
  if (!/^\d+$/.test(value) || Number(value) < minimum || Number(value) > 65535)
    throw Error(`${name} must be a port from ${minimum} to 65535.`);
  return Number(value);
};
mkdirSync(".secrets", { recursive: true, mode: 0o700 });
if (!existsSync(root)) {
  const project = process.env.COMPOSE_PROJECT_NAME ?? "semality-personal";
  if (!/^[a-z0-9][a-z0-9_-]*$/.test(project))
    throw Error("COMPOSE_PROJECT_NAME must start with a lowercase letter or number and contain only lowercase letters, numbers, hyphens and underscores.");
  const dbPort = port("MAILBOX_DB_PORT", 55440);
  const apiPort = port("MAILBOX_API_PORT", 3472);
  const dashboardPort = port("DASHBOARD_PORT", 3473);
  const presidioPort = port("MAILBOX_PRESIDIO_PORT", 5002);
  const callbackPort = port("OAUTH_CALLBACK_PORT", 0, 0);
  if (new Set([dbPort, apiPort, dashboardPort, presidioPort, callbackPort]).size !== 5)
    throw Error("Choose different ports for PostgreSQL, the API, the dashboard, Presidio and OAuth.");
  const stage = mkdtempSync(".secrets/.mailbox-");
  const secret = () => randomBytes(32).toString("hex");
  const db = secret(),
    writer = secret(),
    reader = secret(),
    content = secret(),
    owner = secret();
  const save = (name, text) =>
    writeFileSync(stage + "/" + name, text, { mode: 0o600 });
  const database = (role, password) =>
    "DATABASE_URL=postgres://" +
    role +
    ":" +
    password +
    `@127.0.0.1:${dbPort}/semality\nCONTENT_KEY=` +
    content +
    "\n";
  try {
    save(
      "compose.env",
      `COMPOSE_PROJECT_NAME=${project}\nPOSTGRES_DB=semality\nPOSTGRES_PASSWORD=${db}\nAPI_PASSWORD=${reader}\nWRITER_PASSWORD=${writer}\nDB_PORT=${dbPort}\nPRESIDIO_PORT=${presidioPort}\n`,
    );
    const privacy = `PRESIDIO_URL=http://127.0.0.1:${presidioPort}/analyze\n`;
    save("api.env", database("gateway_api", reader) + `PORT=${apiPort}\n` + privacy);
    save(
      "worker.env",
      database("gateway_writer", writer) + `DASHBOARD_PORT=${dashboardPort}\n` + privacy + "# PII_REDACTION_ENABLED defaults to true\n",
    );
    save("owner.env", `OWNER_TOKEN=${owner}\nPORT=${apiPort}\n`);
    save(
      "operator.env",
      `OWNER_TENANT_ID=${randomUUID()}\nOAUTH_STORAGE_KEY=${secret()}\nMAILBOX_REFRESH_KEY=${secret()}\n`,
    );
    save(
      "providers.env",
      `# Google desktop app\nGMAIL_CLIENT_ID=\nGMAIL_CLIENT_SECRET=\n# Microsoft public client for personal accounts\nHOTMAIL_CLIENT_ID=\nOAUTH_CALLBACK_PORT=${callbackPort}\n` +
      "# Dashboard web apps for personal mail\nGMAIL_WEB_CLIENT_ID=\nGMAIL_WEB_CLIENT_SECRET=\nHOTMAIL_WEB_CLIENT_ID=\nHOTMAIL_WEB_CLIENT_SECRET=\n" +
      "# Microsoft 365 single-tenant web app for work or school\nMICROSOFT365_TENANT_ID=\nMICROSOFT365_WEB_CLIENT_ID=\nMICROSOFT365_WEB_CLIENT_SECRET=\n",
    );
    renameSync(stage, root);
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}
chmodSync(root, 0o700);
console.log("Personal mailbox settings: .secrets/mailbox/providers.env");
