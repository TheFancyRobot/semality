import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { lstatSync, readFileSync, writeFileSync } from "node:fs";
import { parseEnv } from "node:util";

const settings = ".secrets/mailbox";
const credential = `${settings}/dashboard.env`;
const directory = lstatSync(settings);
if (!directory.isDirectory() || directory.uid !== process.getuid() || directory.mode & 0o077)
  throw Error("Run npm run mailbox:setup to create private mailbox settings.");

const workerUrl = new URL(parseEnv(readFileSync(`${settings}/worker.env`, "utf8")).DATABASE_URL);
const dashboardUrl = new URL(workerUrl);
dashboardUrl.username = "gateway_dashboard";
dashboardUrl.password = randomBytes(32).toString("hex");
try {
  writeFileSync(credential, `DATABASE_URL=${dashboardUrl.href}\n`, { mode: 0o600, flag: "wx" });
} catch (error) {
  if (error.code !== "EEXIST") throw error;
}
const saved = lstatSync(credential);
if (!saved.isFile() || saved.uid !== process.getuid() || saved.mode & 0o077)
  throw Error("The dashboard database credential file must be private.");
const configured = new URL(parseEnv(readFileSync(credential, "utf8")).DATABASE_URL);
dashboardUrl.password = configured.password;
if (configured.href !== dashboardUrl.href || !/^[a-f0-9]{64}$/.test(configured.password))
  throw Error("The dashboard database credential does not match the mailbox database.");

const sql = readFileSync(new URL("./mailbox-upgrade.sql", import.meta.url), "utf8");
const migration = spawnSync("docker", [
  "compose", "--env-file", `${settings}/compose.env`, "-f", "compose.mailbox.yaml", "exec", "-T", "db",
  "sh", "-c", 'exec psql -X -U postgres -d "$POSTGRES_DB"',
], { input: sql, stdio: ["pipe", "inherit", "inherit"] });
if (migration.status !== 0) throw Error("Mailbox database migration failed.");

const configure = spawnSync("docker", [
  "compose", "--env-file", `${settings}/compose.env`, "-f", "compose.mailbox.yaml", "exec", "-T", "db",
  "sh", "-c", 'exec psql -Xq -v ON_ERROR_STOP=1 -U postgres -d "$POSTGRES_DB"',
], { input: `ALTER ROLE gateway_dashboard LOGIN PASSWORD '${configured.password}';\n`, stdio: ["pipe", "ignore", "ignore"] });
if (configure.status !== 0) throw Error("Could not configure the dashboard database role.");
