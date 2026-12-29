import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { parseEnv } from "node:util";

test("mailbox setup persists a separate project's ports and preserves its settings on rerun", async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), "semality-setup-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const script = fileURLToPath(new URL("../scripts/mailbox-setup.mjs", import.meta.url));
  const setup = (env) => execFileSync(process.execPath, [script], { cwd, env });
  setup({
    COMPOSE_PROJECT_NAME: "semality-pilot",
    MAILBOX_DB_PORT: "55483",
    MAILBOX_API_PORT: "23472",
    DASHBOARD_PORT: "23473",
    MAILBOX_PRESIDIO_PORT: "15002",
    OAUTH_CALLBACK_PORT: "23482",
  });
  const load = async (role) => parseEnv(await readFile(join(cwd, ".secrets/mailbox", role + ".env"), "utf8"));
  const [compose, api, worker, owner, providers] = await Promise.all(
    ["compose", "api", "worker", "owner", "providers"].map(load),
  );
  assert.equal(compose.COMPOSE_PROJECT_NAME, "semality-pilot");
  assert.equal(new URL(api.DATABASE_URL).port, compose.DB_PORT);
  assert.equal(new URL(worker.DATABASE_URL).port, compose.DB_PORT);
  assert.equal(new URL(worker.PRESIDIO_URL).port, compose.PRESIDIO_PORT);
  assert.equal(api.PRESIDIO_URL, worker.PRESIDIO_URL);
  assert.equal(owner.PORT, api.PORT);
  assert.equal(worker.DASHBOARD_PORT, "23473");
  assert.equal(providers.OAUTH_CALLBACK_PORT, "23482");
  const operator = await load("operator");
  assert.match(operator.MAILBOX_REFRESH_KEY, /^[a-f0-9]{64}$/);
  assert.notEqual(operator.MAILBOX_REFRESH_KEY, operator.OAUTH_STORAGE_KEY);
  assert.equal(api.MAILBOX_REFRESH_KEY, undefined);
  setup({ COMPOSE_PROJECT_NAME: "other", MAILBOX_API_PORT: "23474" });
  assert.deepEqual(await load("operator"), operator);
  assert.deepEqual(await load("api"), api);
  assert.deepEqual(await load("compose"), compose);
});
