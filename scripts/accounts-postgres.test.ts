// Native PostgreSQL coverage for first-party accounts, tenant RBAC and review
// recovery: the real upgrade runner on a pre-identity install, role isolation of
// the security-definer helpers, two-connection races and consent invalidation.
// Everything runs on one isolated, randomly named pgvector container with
// ephemeral credentials and a Docker-assigned loopback port; it is removed after.
// From repository root (Node 26+, Docker with pgvector/pgvector:pg16 available):
//   node --test scripts/accounts-postgres.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { Cause, Effect, Exit, ManagedRuntime, Redacted } from "effect";
import { SqlClient } from "effect/sql";
import { PgClient } from "@effect/sql-pg";
import {
  calculateJwkThumbprint,
  CompactEncrypt,
  exportJWK,
  generateKeyPair,
} from "jose";
import { MailboxOwner } from "../src/workspace/owner.ts";
import * as store from "../src/workspace/store.ts";
import * as identity from "../src/identity/store.ts";
import * as org from "../src/identity/organizations.ts";
import { connectMailbox, ensureOwner, MailSource, syncMailbox, updateMailboxScope, workspaceMailboxScope } from "../src/mailbox-sync.ts";
import { changeApplication } from "../src/workspace/applications.ts";
import { sendTrainingExample, trainingConsent, trainingStatus } from "../src/workspace/training.ts";
import { Attention } from "../src/attention.ts";
import { assess, modelReviewVersion } from "../src/review/triage.js";
import { failure, GatewayError } from "../src/errors.ts";
import { writeConnection } from "../src/inference/system-provider.ts";
import { Content, withInferenceCheck } from "../src/services.ts";
import { encrypt } from "../src/privacy.ts";
import { reviewPrincipal, rotateReviewCredential } from "../src/review-grant.ts";
import { reviewKey } from "../src/review-keys.ts";
import { authenticate } from "../src/search.ts";

type Sql = SqlClient.SqlClient;
type Runtime = ManagedRuntime.ManagedRuntime<Sql, unknown>;
// The production runner of a networked deployment: no wrapping transaction, so
// every statement outside an explicit `withTransaction` is its own unit of work.
type Run = <A, E>(effect: Effect.Effect<A, E, Sql>) => Promise<A>;
const runner =
  (runtime: Runtime): Run =>
  async (effect) => {
    const exit = await runtime.runPromiseExit(effect);
    if (Exit.isSuccess(exit)) return exit.value;
    throw Cause.squash(exit.cause);
  };
const query = <A, E, R>(body: (db: Sql) => Effect.Effect<A, E, R>) =>
  Effect.flatMap(SqlClient.SqlClient, body);
const hash =
  (algorithm: "md5" | "sha256") =>
  (value: string | Buffer) =>
    createHash(algorithm).update(value).digest("hex");
const errorText = (error: unknown) =>
  error instanceof Error ? error.message : String(error);
// An Effect SqlError wraps its reason, which wraps the server's own error; the
// message and SQLSTATE a test can reason about live on the innermost Error.
const pgFailure = (error: unknown) => {
  let current: unknown = error;
  for (let depth = 0; depth < 4 && current instanceof Error; depth++) {
    if (current.message !== "PgConnection: Query failed") break;
    current = current.cause;
  }
  return current instanceof Error
    ? { message: current.message, code: "code" in current ? String(current.code) : "" }
    : { message: errorText(error), code: "" };
};
const pgRefusal = (pattern: RegExp) => (error: unknown) =>
  pattern.test(pgFailure(error).message);
const describe = (result: PromiseSettledResult<unknown>) =>
  result.status === "fulfilled"
    ? "ok"
    : result.reason instanceof GatewayError
      ? `${result.reason.status} ${result.reason.code}`
      : `SQL ${pgFailure(result.reason).code}: ${pgFailure(result.reason).message}`;
const refused = (error: unknown, status: number, code: string) =>
  error instanceof GatewayError &&
  error.status === status &&
  error.code === code;
const tally = (results: PromiseSettledResult<unknown>[]) => ({
  ok: results.filter((r) => r.status === "fulfilled").length,
  failed: results.flatMap((r) => (r.status === "rejected" ? [r.reason] : [])),
});
// Racing promises get a handler at once, so an early assertion failure can never
// surface as an unhandled rejection instead of the real error.
const watched = <A>(promises: Promise<A>[]) => {
  for (const promise of promises) promise.catch(() => undefined);
  return Promise.allSettled(promises);
};
// A third connection holds a lock inside an open transaction until the test
// releases it, so racing statements start while genuinely blocked.
function hold(run: Run, lock: (db: Sql) => Effect.Effect<unknown, unknown, Sql>) {
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const done = run(
    query((db) =>
      db.withTransaction(
        Effect.gen(function* () {
          yield* lock(db);
          entered.resolve();
          yield* Effect.promise(() => release.promise);
        }),
      ),
    ),
  );
  return {
    entered: Promise.race([
      entered.promise,
      done.then(() => {
        throw new Error("The lock holder ended before acquiring its lock");
      }),
    ]),
    release: () => release.resolve(),
    done,
  };
}
// Waits until `wanted` writer backends sit on a lock executing a statement
// matching `pattern`; the observer and blocked requests use the dashboard role.
async function blockedAt(run: Run, pattern: RegExp, wanted: number) {
  const deadline = Date.now() + 15_000;
  for (;;) {
    const rows = await run(
      query((db) =>
        db<{ query: string }>`SELECT query FROM pg_stat_activity
        WHERE usename='gateway_dashboard' AND wait_event_type='Lock' AND pid<>pg_backend_pid()`,
      ),
    );
    if (rows.filter((row) => pattern.test(row.query ?? "")).length >= wanted)
      return;
    if (Date.now() > deadline)
      throw new Error(
        `Expected ${wanted} dashboard backend(s) blocked at ${pattern}; ${rows.length} waiting in total`,
      );
    await delay(20);
  }
}

// Ephemeral credentials; none of these is a real account or provider secret.
const credentials = {
  POSTGRES_PASSWORD: randomBytes(32).toString("hex"),
  API_PASSWORD: randomBytes(32).toString("hex"),
  WRITER_PASSWORD: randomBytes(32).toString("hex"),
  DASHBOARD_PASSWORD: randomBytes(32).toString("hex"),
};
const docker = (args: string[], input?: string) =>
  execFileSync("docker", args, {
    input,
    encoding: "utf8",
    stdio: "pipe",
    timeout: 120_000,
    env: { ...process.env, ...credentials },
  }).trim();

type Workspace = {
  tenant: string;
  owner: string;
  recipient: string;
  account: string;
  keyId: string;
  ownerToken: string;
  reviewBearer: string;
  key: Buffer;
};
// A workspace exactly as an unclaimed 020-era install left it: owner and review
// principals, a private mailbox with its read grants, one review key registered
// through the bearer path, stored ciphertext and a task, all written through the
// roles the app uses.
async function seedWorkspace(
  run: Run,
  runApi: Run,
  options: { items?: number } = {},
): Promise<Workspace> {
  const tenant = randomUUID(),
    owner = randomUUID(),
    account = randomUUID(),
    collection = randomUUID(),
    recipient = reviewPrincipal(tenant, owner),
    ownerToken = randomBytes(32).toString("hex"),
    reviewBearer = "review_" + randomBytes(32).toString("hex"),
    key = randomBytes(32);
  const pair = await generateKeyPair("RSA-OAEP-256", {
    modulusLength: 3072,
    extractable: true,
  });
  const jwk = await exportJWK(pair.publicKey);
  const keyId = await calculateJwkThumbprint(jwk);
  const wrapped = await new CompactEncrypt(
    Buffer.from(JSON.stringify(await exportJWK(pair.privateKey))),
  )
    .setProtectedHeader({
      alg: "PBES2-HS256+A128KW",
      enc: "A256GCM",
      typ: "semality-private-key-v1",
      kid: keyId,
    })
    .setKeyManagementParameters({ p2c: 600000 })
    .encrypt(randomBytes(32));
  const items = Array.from({ length: options.items ?? 1 }, () => randomUUID());
  await run(
    query((db) =>
      Effect.gen(function* () {
        yield* db`INSERT INTO principals (tenant_id,id,token_hash) VALUES
          (${tenant},${owner},${identity.tokenHex(ownerToken)}),
          (${tenant},${recipient},${identity.tokenHex(reviewBearer)})`;
        yield* db`INSERT INTO workspaces (tenant_id,owner_id) VALUES (${tenant},${owner})`;
        yield* db`INSERT INTO accounts (tenant_id,id,provider,synced_at,review_principal)
          VALUES (${tenant},${account},'gmail',now(),${recipient})`;
        yield* db`INSERT INTO collections (tenant_id,account_id,id) VALUES (${tenant},${account},${collection})`;
        yield* db`INSERT INTO mailbox_connections (tenant_id,account_id,collection_id,provider,refresh_box)
          VALUES (${tenant},${account},${collection},'gmail',${encrypt(
            key,
            tenant + "/" + account + "/refresh",
            { subject: "", body: "synthetic-refresh" },
          )})`;
        yield* db`INSERT INTO access_grants (tenant_id,principal_id,account_id,collection_id,read_messages) VALUES
          (${tenant},${owner},${account},${collection},true),
          (${tenant},${recipient},${account},${collection},true)`;
      }),
    ),
  );
  // Only the review bearer may register a key; the writer role has no INSERT.
  const registration = await runApi(
    reviewKey(reviewBearer, {
      publicKey: { kty: "RSA", n: jwk.n, e: jwk.e },
      wrappedPrivateKey: wrapped,
    }),
  );
  assert.ok(registration.required, "The review bearer registered its key");
  assert.equal(registration.key?.keyId, keyId);
  await run(
    query((db) =>
      Effect.gen(function* () {
        for (const item of items)
          yield* db`INSERT INTO private_review_items
            (tenant_id,account_id,collection_id,id,principal_id,key_id,thread_id,received_at,is_read,folder_keys,seen_version,envelope)
            VALUES (${tenant},${account},${collection},${item},${recipient},${keyId},${randomUUID()},now()-interval '1 hour',true,
              ARRAY[]::uuid[],1,${encrypt(
                randomBytes(32),
                tenant + "/" + recipient + "/" + keyId + "/" + item,
                { subject: "", body: "synthetic envelope" },
              )})`;
        yield* db`INSERT INTO workspace_tasks (tenant_id,id,name,provider,read_filter,days,cadence,enabled)
          VALUES (${tenant},${randomUUID()},'Legacy task','gmail','read',7,'daily',true)`;
      }),
    ),
  );
  return {
    tenant,
    owner,
    recipient,
    account,
    keyId,
    ownerToken,
    reviewBearer,
    key,
  };
}
const addUser = (run: Run, name: string) =>
  run(
    query((db) =>
      Effect.gen(function* () {
        const id = randomUUID(),
          username = name + "." + randomBytes(4).toString("hex");
        const [row] = yield* db<{ role: identity.GlobalRole }>`INSERT INTO user_accounts (id,username,password_hash)
          VALUES (${id},${username},${"fixture-" + randomBytes(16).toString("hex")}) RETURNING global_role AS role`;
        return { id, username, role: row!.role };
      }),
    ),
  );
const addSession = (
  run: Run,
  userId: string,
  age: { expired?: boolean; idle?: boolean } = {},
) => {
  const digest = randomBytes(32);
  return run(
    query((db) =>
      Effect.gen(function* () {
        yield* db`INSERT INTO user_sessions (digest,user_id,created_at,last_seen_at,expires_at) VALUES
          (${digest},${userId},${new Date(Date.now() - 9 * 3600_000).toISOString()}::timestamptz,
          ${new Date(Date.now() - (age.idle ? 31 * 60_000 : 0)).toISOString()}::timestamptz,
          ${new Date(Date.now() + (age.expired ? -60_000 : 8 * 3600_000)).toISOString()}::timestamptz)`;
        return digest;
      }),
    ),
  );
};
const count = (run: Run, sql: string, ...params: unknown[]) =>
  run(
    query((db) =>
      Effect.map(db.unsafe<{ n: number }>(sql, params), (rows) => rows[0]!.n),
    ),
  );

test(
  "accounts, tenancy and recovery on native PostgreSQL",
  { timeout: 300_000 },
  async (t) => {
    const name = "semality-accounts-" + randomUUID();
    // The container initializes from 001-020 only, exactly as a fresh volume of
    // the release before first-party accounts did; the later migrations join
    // the same directory before the real upgrade runner asks for them.
    const migrations = fileURLToPath(new URL("../migrations", import.meta.url));
    const staging = mkdtempSync(join(tmpdir(), "semality-accounts-"));
    // On Linux the container's postgres user must be able to read the public SQL fixtures.
    chmodSync(staging, 0o755);
    const stage = (file: string) => {
      copyFileSync(join(migrations, file), join(staging, file));
      chmodSync(join(staging, file), 0o644);
    };
    const files = readdirSync(migrations).filter(f => f.endsWith(".sql")).sort();
    for (const file of files) if (file < "021") stage(file);
    docker([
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
        staging +
        ",target=/docker-entrypoint-initdb.d,readonly",
      "pgvector/pgvector:pg16",
    ]);
    const runtimes: Runtime[] = [];
    t.after(async () => {
      try {
        await Promise.all(runtimes.map((runtime) => runtime.dispose()));
      } finally {
        docker(["rm", "-f", name]);
        rmSync(staging, { recursive: true, force: true });
      }
      assert.equal(
        docker(["ps", "-aq", "--filter", `name=^/${name}$`]),
        "",
        "The disposable container was removed",
      );
    });
    docker(["start", name]);
    let ready = false;
    for (let i = 0; i < 120 && !ready; i++) {
      try {
        docker([
          "exec",
          name,
          "pg_isready",
          "-h",
          "127.0.0.1",
          "-U",
          "postgres",
          "-d",
          "semality",
        ]);
        ready = true;
      } catch {
        await delay(500);
      }
    }
    assert.ok(ready, "The disposable database did not start");
    const address = docker(["port", name, "5432/tcp"]);
    assert.match(address, /^127\.0\.0\.1:\d+$/);
    const open = (role: string, password: string) => {
      const runtime = ManagedRuntime.make(
        PgClient.layer({
          url: Redacted.make(
            "postgres://" + role + ":" + password + "@" + address + "/semality",
          ),
        }),
      );
      runtimes.push(runtime);
      return runtime;
    };
    // Separate pools, so every racing statement has a connection of its own,
    // exactly like independent dashboard processes.
    const runWriter = runner(open("gateway_writer", credentials.WRITER_PASSWORD));
    const runA = runner(open("gateway_dashboard", credentials.DASHBOARD_PASSWORD));
    const runB = runner(open("gateway_dashboard", credentials.DASHBOARD_PASSWORD));
    const runBlocker = runner(open("gateway_dashboard", credentials.DASHBOARD_PASSWORD));
    const runObserver = runner(open("gateway_dashboard", credentials.DASHBOARD_PASSWORD));
    const runApi = runner(open("gateway_api", credentials.API_PASSWORD));
    const psql = (sql: string) =>
      docker(
        [
          "exec",
          "-i",
          name,
          "psql",
          "-XAtq",
          "-v",
          "ON_ERROR_STOP=1",
          "-U",
          "postgres",
          "-d",
          "semality",
        ],
        sql,
      );
    // Exactly how `npm run mailbox:migrate` feeds the runner to a superuser.
    const migrate = () =>
      docker(
        ["exec", "-i", name, "psql", "-X", "-U", "postgres", "-d", "semality"],
        readFileSync(new URL("./mailbox-upgrade.sql", import.meta.url), "utf8"),
      );
    const storageKey = randomBytes(32);
    // Shared across cases: the adopted workspace, its claimant's session and an
    // ordinary account used as the audit actor.
    let legacy: Workspace, disconnected: Workspace;
    let claimant: { id: string };
    let claimantDigest: Buffer;
    let actor: { id: string };
    const managedByApi = async () =>
      (
        await runApi(
          query((db) =>
            db<{ managed: boolean }>`SELECT public.is_managed_workspace(${legacy.tenant}::uuid) AS managed`,
          ),
        )
      )[0]!.managed;

    await t.test(
      "the real upgrade runner adopts a pre-identity install unchanged, is idempotent, and the claimed workspace refuses its old bearers",
      async () => {
        assert.equal(
          psql("SELECT to_regclass('public.user_accounts')"),
          "",
          "The seeded install predates identity",
        );
        assert.equal(
          psql(
            "SELECT count(*)::text FROM information_schema.columns WHERE table_name='messages' AND column_name='attention_box'",
          ),
          "1",
          "The container init step applied migrations 001-020",
        );
        legacy = await seedWorkspace(runWriter, runApi);
        // A pre-upgrade disconnect removed the mailbox but left its count task scheduled.
        disconnected = await seedWorkspace(runWriter, runApi, { items: 0 });
        psql(`DELETE FROM mailbox_connections WHERE tenant_id='${disconnected.tenant}';
          DELETE FROM access_grants WHERE tenant_id='${disconnected.tenant}';
          DELETE FROM collections WHERE tenant_id='${disconnected.tenant}';
          DELETE FROM accounts WHERE tenant_id='${disconnected.tenant}';
          UPDATE workspace_tasks SET next_at=now() WHERE tenant_id='${disconnected.tenant}'`);
        // Everything an adoption must preserve, read by the superuser because
        // the writer role cannot read the primary wrap itself.
        type State = {
          tenant: string;
          owner: string;
          key: { kid: string; wrap: string; public: unknown };
          items: { id: string; md5: string; principal: string; kid: string }[];
          tasks: unknown[];
          grants: unknown[];
          tokens: string[];
        };
        const state = (tenant: string): State =>
          JSON.parse(
            psql(`SELECT jsonb_build_object(
              'tenant',(SELECT tenant_id FROM workspaces WHERE tenant_id='${tenant}'),
              'owner',(SELECT owner_id FROM workspaces WHERE tenant_id='${tenant}'),
              'key',(SELECT jsonb_build_object('kid',key_id,'wrap',md5(wrapped_private_key),'public',public_key)
                FROM review_keys WHERE tenant_id='${tenant}'),
              'items',(SELECT jsonb_agg(jsonb_build_object('id',id,'md5',md5(envelope),'principal',principal_id,'kid',key_id) ORDER BY id)
                FROM private_review_items WHERE tenant_id='${tenant}'),
              'tasks',(SELECT jsonb_agg(jsonb_build_object('id',id,'name',name,'provider',provider,'read',read_filter,'days',days,'cadence',cadence,'enabled',enabled,'next_at',next_at,'created_at',created_at) ORDER BY id)
                FROM workspace_tasks WHERE tenant_id='${tenant}'),
              'grants',(SELECT jsonb_agg(jsonb_build_object('p',principal_id,'a',account_id,'c',collection_id,'r',read_messages) ORDER BY principal_id,account_id,collection_id)
                FROM access_grants WHERE tenant_id='${tenant}'),
              'tokens',(SELECT jsonb_agg(token_hash ORDER BY id) FROM principals WHERE tenant_id='${tenant}')
            )::text`),
          );
        const split = (value: State) => {
          const { tokens, ...data } = value;
          return [data, tokens] as const;
        };
        const schema = () => ({
          // Object identities move whenever a guard fails to skip a migration.
          objects: psql(`SELECT md5(string_agg(l, E'\\n' ORDER BY l)) FROM (
            SELECT 'rel:'||oid||':'||relname||':'||relkind::text AS l FROM pg_class WHERE relnamespace='public'::regnamespace
            UNION ALL SELECT 'proc:'||oid||':'||proname||':'||pg_get_function_identity_arguments(oid) FROM pg_proc WHERE pronamespace='public'::regnamespace
            UNION ALL SELECT 'policy:'||oid||':'||polname||':'||polrelid::regclass::text FROM pg_policy
            UNION ALL SELECT 'trigger:'||oid||':'||tgname||':'||tgrelid::regclass::text FROM pg_trigger WHERE NOT tgisinternal
            UNION ALL SELECT 'constraint:'||oid||':'||conname||':'||conrelid::regclass::text FROM pg_constraint
              WHERE conrelid IN (SELECT oid FROM pg_class WHERE relnamespace='public'::regnamespace)
          ) x`),
          dump: hash("sha256")(
            docker([
              "exec",
              name,
              "pg_dump",
              "-U",
              "postgres",
              "-d",
              "semality",
              "--schema-only",
            ]).replace(/^(?:\\restrict|\\unrestrict).*$/gm, ""),
          ),
        });
        const legacyOwner = () =>
          runWriter(
            Effect.provideService(ensureOwner, MailboxOwner, {
              tenant: legacy.tenant,
              principalId: null,
              key: legacy.key,
              hash: identity.tokenHex(legacy.ownerToken),
            }),
          );
        const readBearer = async () =>
          hash("md5")(
            (await runApi(reviewKey(legacy.reviewBearer))).key!.wrappedPrivateKey,
          );
        const before = state(legacy.tenant);
        assert.equal(before.tenant, legacy.tenant);
        assert.equal(before.owner, legacy.owner);
        assert.equal(before.key.kid, legacy.keyId);
        assert.equal(before.items.length, 1);
        assert.equal(before.tasks.length, 1);
        assert.equal(before.grants.length, 2);
        assert.equal(
          psql("SELECT to_regproc('public.is_managed_workspace(uuid)')"),
          "",
          "No managed-workspace gate exists before the upgrade",
        );
        // While unclaimed, both bearers still work where the owner used them.
        assert.deepEqual(await runApi(authenticate(legacy.ownerToken)), {
          tenant_id: legacy.tenant,
          principal_id: legacy.owner,
        });
        assert.equal(await readBearer(), before.key.wrap);

        // The remaining migrations join the directory the runner includes from.
        for (const file of files) if (file >= "021") stage(file);
        migrate();
        psql(`ALTER ROLE gateway_dashboard LOGIN PASSWORD '${credentials.DASHBOARD_PASSWORD}'`);
        assert.equal(
          psql("SELECT to_regclass('public.user_accounts')"),
          "user_accounts",
        );
        assert.equal(psql(`SELECT pg_get_constraintdef(oid) LIKE '%embedding_check_unavailable%'
          FROM pg_constraint WHERE conrelid='embedding_jobs'::regclass AND conname='embedding_jobs_last_error_check'`), "t");
        assert.equal(psql(`SELECT count(*) FROM pg_trigger WHERE tgrelid='report_runs'::regclass
          AND tgname='discard_staged_report' AND tgqual IS NULL`), "1");
        assert.equal(psql(`SELECT count(*) FROM pg_trigger WHERE tgrelid='user_accounts'::regclass
          AND tgname='pause_owner_indexing'`), "1");
        assert.deepEqual(
          split(state(legacy.tenant)),
          split(before),
          "The upgrade changed no workspace, owner, key, ciphertext, task or grant",
        );
        assert.equal(
          psql(
            `SELECT personal_tenant_id::text||':'||capped::text FROM workflow_scopes WHERE id='${legacy.tenant}'`,
          ),
          legacy.tenant + ":false",
          "The existing workspace gained its uncapped personal scope",
        );
        assert.equal(
          psql(
            `SELECT wrap_version::text FROM review_keys WHERE tenant_id='${legacy.tenant}'`,
          ),
          "1",
        );
        assert.equal(
          psql(
            `SELECT share_scope_version::text FROM mailbox_connections WHERE tenant_id='${legacy.tenant}'`,
          ),
          "1",
        );
        assert.equal(psql(`SELECT count(*) FROM workspace_tasks t JOIN mailbox_connections c
          USING (tenant_id,account_id,provider) WHERE t.tenant_id='${legacy.tenant}'`), "1");
        // Still unmanaged after the upgrade: nothing is refused yet.
        assert.equal(await managedByApi(), false);
        assert.equal(await legacyOwner(), legacy.owner);
        assert.equal(await readBearer(), before.key.wrap);

        // A second run is a no-op: the guards skip every migration.
        const once = schema();
        migrate();
        assert.deepEqual(schema(), once);
        assert.deepEqual(split(state(legacy.tenant)), split(before));

        // The legacy claim: mapping plus credential rotation, as the signup
        // transaction performs them.
        claimant = await addUser(runA, "legacy.claimant");
        await runA(
          identity.insertRecovery(claimant.id, randomBytes(32), randomBytes(32)),
        );
        claimantDigest = await addSession(runA, claimant.id);
        await runA(
          query((db) =>
            db.withTransaction(
              Effect.gen(function* () {
                yield* identity.mapWorkspace(claimant.id, legacy.tenant, legacy.owner);
                yield* identity.adoptWorkspace(legacy.tenant, legacy.owner, storageKey);
              }),
            ),
          ),
        );
        actor = await addUser(runA, "fixture.actor");
        assert.equal(await managedByApi(), true);
        const [adopted, rotated] = split(state(legacy.tenant));
        assert.deepEqual(adopted, split(before)[0]);
        assert.equal(rotated.length, 2);
        assert.notDeepEqual(rotated, split(before)[1], "Both credentials rotated");
        // Both old bearer strings now fail where they used to work.
        await assert.rejects(runApi(reviewKey(legacy.reviewBearer)), (error: unknown) =>
          refused(error, 401, "unauthorized"),
        );
        await assert.rejects(runApi(authenticate(legacy.ownerToken)), (error: unknown) =>
          refused(error, 401, "unauthorized"),
        );
        await assert.rejects(legacyOwner(), (error: unknown) =>
          refused(error, 409, "workspace_managed"),
        );
        // With the RLS context a bearer would hold, the managed tenant's key is
        // invisible to gateway_api and cannot be re-registered there.
        const asBearer = (statement: (db: Sql) => Effect.Effect<unknown, unknown, never>) =>
          runApi(
            query((db) =>
              db.withTransaction(
                Effect.gen(function* () {
                  yield* db`SELECT set_config('gateway.tenant',${legacy.tenant},true),set_config('gateway.principal',${legacy.recipient},true)`;
                  return yield* statement(db);
                }),
              ),
            ),
          );
        assert.deepEqual(
          await asBearer((db) => db`SELECT key_id FROM review_keys WHERE tenant_id=${legacy.tenant}`),
          [],
        );
        await assert.rejects(
          asBearer((db) =>
            db`INSERT INTO review_keys (tenant_id,principal_id,key_id,public_key,wrapped_private_key)
              VALUES (${legacy.tenant},${legacy.recipient},'replacement','{}'::jsonb,'x')`,
          ),
          pgRefusal(/row-level security policy/),
        );
        // The managed path hands the claimant's session the very same key.
        const profile = await runA(identity.managedKey(claimantDigest));
        assert.equal(profile.tenant, legacy.tenant);
        assert.equal(profile.recipient, legacy.recipient);
        assert.equal(profile.key?.keyId, legacy.keyId);
        assert.equal(profile.key?.wrapVersion, "1");
        assert.equal(hash("md5")(profile.key!.wrappedPrivateKey), before.key.wrap);
        assert.equal(profile.recoverable, false);
      },
    );

    await t.test("worker claims skip a concurrent disable and cannot lock another user's workspace through the API", async () => {
      const check = (tenant: string) => query(db => db<{ eligible: boolean }>`
        SELECT public.lock_index_owner(${tenant}::uuid) AS eligible`);
      const eligible = async (tenant: string) => (await runWriter(query(db => db.withTransaction(Effect.gen(function* () {
        yield* db`SET LOCAL statement_timeout='3s'`;
        return yield* check(tenant);
      })))))[0].eligible;
      await assert.rejects(runApi(check(legacy.tenant)), pgRefusal(/permission denied/));
      // The dashboard inherits gateway_writer for first-party workspace operations.
      assert.equal((await runA(check(legacy.tenant)))[0].eligible, true);
      const user = await addUser(runA, "pausing.user");
      const own = await seedWorkspace(runA, runApi);
      assert.equal(await eligible(own.tenant), true);
      await runA(identity.mapWorkspace(user.id, own.tenant, own.owner));
      const pause = hold(runB, () => identity.setStatus(user.id, actor.id, true));
      await pause.entered;
      try {
        assert.equal(await eligible(own.tenant), false);
        assert.equal(await eligible(legacy.tenant), true);
      } finally {
        pause.release();
        await pause.done;
      }
      assert.equal(await eligible(own.tenant), false);
      await runA(identity.setStatus(user.id, actor.id, false));
      assert.equal(await eligible(own.tenant), true);
    });

    await t.test("a provider update and an inference handoff serialize only until fetch starts", async t => {
      for (const run of [runApi, runWriter])
        await assert.rejects(run(writeConnection(null)), pgRefusal(/permission denied/));
      const respond = Promise.withResolvers<Response>();
      let waitForSave = false;
      let calls = 0;
      t.mock.method(globalThis, "fetch", () => {
        calls++;
        return waitForSave ? respond.promise : Promise.resolve(new Response());
      });
      const dispatch = (run: Run, check: Effect.Effect<void>) => run(withInferenceCheck(
        check, send => Effect.tryPromise({
          try: () => send("https://model.invalid/"),
          catch: () => failure(503, "inference_unavailable"),
        }),
      ));
      const edit = hold(runA, () => writeConnection(null));
      await edit.entered;
      try {
        for (const run of [runApi, runWriter])
          await assert.rejects(dispatch(run, Effect.void), e => refused(e, 409, "inference_destination_changed"));
        assert.equal(calls, 0);
      } finally {
        edit.release();
        await edit.done;
      }

      waitForSave = true;
      const checking = Promise.withResolvers<void>(), proceed = Promise.withResolvers<void>();
      const request = dispatch(runWriter, Effect.promise(() => {
        checking.resolve();
        return proceed.promise;
      }));
      await Promise.race([checking.promise, request]);
      const save = runB(query(db => db.withTransaction(Effect.gen(function* () {
        yield* db`SET LOCAL statement_timeout='20s'`;
        yield* writeConnection(null);
        return calls;
      }))));
      try {
        await blockedAt(runObserver, /UPDATE system_settings SET inference_connection/, 1);
        proceed.resolve();
        assert.equal(await save, 1);
      } finally {
        proceed.resolve();
        respond.resolve(new Response());
        await Promise.all([request, save]);
      }
    });

    await t.test("account sign-out racing an OAuth callback prevents the credential write", async () => {
      const session = await addSession(runA, claimant.id);
      const confirm = identity.confirmMailboxSession(session, legacy.tenant, legacy.owner, Date.now() + 60_000);
      await runA(confirm);
      const logout = hold(runB, () => identity.deleteSession(session));
      await logout.entered;
      const attempt = runA(Effect.gen(function* () {
        const source = yield* MailSource;
        return yield* connectMailbox("hotmail", "inbox", undefined, undefined, "private", undefined,
          { accessToken: "synthetic", refreshToken: "synthetic", confirm }).pipe(
          Effect.provideService(MailSource, {
            ...source, listFolders: () => Effect.succeed([{ id: "local", name: "Posteingang" }]),
          }),
          Effect.provideService(MailboxOwner, {
            tenant: legacy.tenant, principalId: legacy.owner, key: storageKey, hash: null,
          }),
        );
      }).pipe(Effect.provide(MailSource.live)));
      const rejected = assert.rejects(attempt, error => refused(error, 401, "account_session_required"));
      try {
        await blockedAt(runObserver, /SELECT 1 FROM user_sessions s/, 1);
      } finally {
        logout.release();
        await logout.done;
        await rejected;
      }
      assert.equal(await runA(identity.connectionExists(legacy.tenant, "hotmail")), false);
    });

    const localMailbox = ({ tenant, owner, key }: Workspace) =>
      <A, E>(effect: Effect.Effect<A, E, Sql | MailSource | MailboxOwner>) => effect.pipe(
        Effect.provideService(MailboxOwner, { tenant, principalId: owner, key, hash: null }),
        Effect.provideService(MailSource, {
          authorize: () => Effect.die("unexpected sign-in"),
          refresh: () => Effect.die("unexpected refresh"),
          listFolders: () => Effect.succeed([{ id: "inbox", name: "Inbox" }]),
          readPage: () => Effect.die("unexpected sync"),
          sanitize: () => Effect.die("unexpected import"),
        }),
      );
    await t.test("a Gmail task disconnected before upgrade stays unbound until the owner selects a mailbox", async () => {
      const { tenant, key } = disconnected;
      const o = { tenant, key, token: "" };
      const id = psql(`SELECT id FROM workspace_tasks WHERE tenant_id='${tenant}'`);
      const fields = { name: "Inbox count", read: "read", days: 7, cadence: "daily", enabled: true };
      await runA(store.saveTask(o, { ...fields, id }));
      // Keep the new task uncommitted while the connection tries to claim it.
      const pending = hold(runBlocker, () => store.saveTask(o, { ...fields, provider: "gmail" }));
      await pending.entered;
      const connecting = runA(localMailbox(disconnected)(connectMailbox("gmail", "inbox", undefined,
        undefined, "private", undefined, { accessToken: "fictional", refreshToken: "fictional", confirm: Effect.void })));
      try {
        await blockedAt(runObserver, /pg_advisory_xact_lock.*mailbox-name/, 1);
      } finally {
        pending.release();
        await pending.done;
      }
      const accountId = await connecting;
      const assigned = (task: string) => psql(`SELECT account_id FROM workspace_tasks
        WHERE tenant_id='${tenant}' AND id='${task}'`);
      const waiting = psql(`SELECT id FROM workspace_tasks WHERE tenant_id='${tenant}' AND id<>'${id}'`);
      assert.equal(assigned(waiting), accountId);
      assert.equal(assigned(id), "");
      assert.equal((await runA(store.runTask(o)))?.coverage, "no_mailbox");
      await runA(store.saveTask(o, { ...fields, id, provider: "gmail" }));
      assert.equal(assigned(id), "");
      await runA(store.saveTask(o, { ...fields, id, provider: "gmail", accountId }));
      assert.equal(assigned(id), accountId);
    });

    await t.test("a rename racing an unnamed connection cannot claim the same display name", async () => {
      const workspace = await seedWorkspace(runA, runApi);
      const { tenant, account } = workspace;
      const local = localMailbox(workspace);
      const lock = hold(runBlocker, db =>
        db`SELECT pg_advisory_xact_lock(hashtextextended('semality/mailbox-name/v1/' || ${tenant}::uuid::text, 914528731))`);
      await lock.entered;
      const race = watched<unknown>([
        runA(local(updateMailboxScope("gmail", null, null, account + "/0", null, "Outlook (personal)"))),
        runB(local(connectMailbox("hotmail", "inbox", undefined, undefined, "private", undefined,
          { accessToken: "fictional", refreshToken: "fictional", confirm: Effect.void }))),
      ]);
      try {
        await blockedAt(runObserver, /pg_advisory_xact_lock.*mailbox-name/, 2);
      } finally {
        lock.release();
        await lock.done;
      }
      const { ok, failed } = tally(await race);
      assert.equal(ok, 1);
      assert.ok(refused(failed[0], 409, "connection_name_taken"));
    });

    await t.test("Microsoft 365 pauses on withdrawal and keeps private work mail out of secondary uses", async () => {
      const { tenant, owner, key } = await seedWorkspace(runA, runApi);
      const user = await addUser(runA, "work.owner");
      await runA(identity.mapWorkspace(user.id, tenant, owner));
      const session = await addSession(runA, user.id);
      const ownerScope = { tenant, principalId: owner, key, hash: null };
      const o = { tenant, key, token: "" };
      const grant = (...providers: string[]) => runB(rotateReviewCredential(tenant, owner, "issue", providers));
      const work = "microsoft365";
      let challenge = false, revoked = false, reads = 0, reviews = 0;
      const source = MailSource.of({
        authorize: () => Effect.die("Native work sign-in"),
        refresh: (_, token, kind) => {
          assert.equal(kind, "web");
          assert.equal(token, "work-refresh");
          if (challenge) return failure(409, "work_sign_in_required");
          return revoked ? failure(401, "oauth_grant_invalid") : Effect.succeed({ accessToken: "test", refreshToken: undefined });
        },
        listFolders: (_, token) => Effect.succeed([{ id: token === "second-work" ? "box2" : "box", name: "Posteingang" }]),
        readPage: () => Effect.promise(async () => {
          if (++reads === 1) await grant("gmail");
          return { complete: true, cursor: "synthetic-delta", changes: [{
            kind: "upsert" as const, id: "work-message", thread: "sample", folderIds: ["box"], names: [],
            receivedAt: new Date(Date.now() - 3600_000).toISOString(), subject: "Fictional work review",
            body: "Please confirm the booking today.", webLink: "https://outlook.office.com/owa/?ItemID=fictional",
          }] };
        }),
        sanitize: (subject, body) => Effect.succeed({ subject, body }),
      });
      const run = <A, E>(effect: Effect.Effect<A, E, Sql | MailSource | Content | MailboxOwner>) => runA(effect.pipe(
        Effect.provideService(MailSource, source), Effect.provideService(MailboxOwner, ownerScope),
        Effect.provideService(Content, { key, model: "fixture", dimensions: 1, embed: () => Effect.die("Work embedding") }),
        Effect.provideService(Attention, mail => {
          reviews++;
          return Effect.succeed({ ...assess(mail), version: modelReviewVersion });
        }),
      ));
      const web = { confirm: identity.confirmMailboxSession(session, tenant, owner, Date.now() + 60_000),
        accessToken: "synthetic", refreshToken: "work-refresh" };
      await assert.rejects(run(connectMailbox(work)), e => refused(e, 400, "private_web_mailbox_required"));
      await assert.rejects(run(connectMailbox(work, "inbox", undefined, undefined, "indexed", undefined, web)),
        e => refused(e, 400, "private_web_mailbox_required"));
      const id = await run(connectMailbox(work, "inbox", undefined, undefined, "private", undefined, web));
      const scheduled = async () => (await runWriter(identity.accountConnections())).some(c => c.tenant === tenant && c.provider === work);
      assert.equal(await scheduled(), false);
      await assert.rejects(runB(query(db => db`UPDATE mailbox_connections SET oauth_client_kind='native' WHERE account_id=${id}`)),
        pgRefusal(/mailbox_web_provider/));
      await assert.rejects(runB(query(db => db`UPDATE accounts SET review_principal=NULL WHERE id=${id}`)),
        pgRefusal(/microsoft365_private/));
      const saved = () => runB(query(db => db<{id:string; envelope:string}>`SELECT id,envelope FROM private_review_items WHERE account_id=${id}`));
      await grant("gmail", work);
      assert.equal(await scheduled(), true);
      await assert.rejects(run(syncMailbox(work)), e => refused(e, 409, "review_grant_required"));
      assert.equal(await scheduled(), false);
      assert.equal(reviews, 0);
      assert.equal((await saved()).length, 0);
      await grant("gmail", work);
      await run(syncMailbox(work));
      const [review] = await saved();
      assert.equal(reviews, 1);
      assert.doesNotMatch(review.envelope, /Fictional work review|outlook\.office|confirm the booking/);
      assert.equal((await runB(query(db => db`SELECT 1 FROM messages WHERE account_id=${id}`))).length, 0);
      const task = { id: randomUUID(), name: "All mail", provider: "any", read_filter: "any", days: 7, enabled: true, cadence: "manual" };
      assert.equal((await runA(store.countTaskMatches(key, tenant, task))).matches, 1, "only the seeded Gmail item");
      const orgRow = await runA(org.createOrganization("Work test", user.id, actor.id));
      const shared = await runA(store.saveTask(org.organizationScope(orgRow, key), { ...task, id: undefined, read: "any" }));
      await assert.rejects(runA(org.orgAction({ ...orgRow, role: "owner" }, user, {
        action: "task.source.authorize", taskId: shared.id, version: "1", accountId: id,
      }, key)), e => refused(e, 404, "account_unavailable"));
      await assert.rejects(run(changeApplication(o, { action: "application.save", name: "Test", days: 1,
        readMessages: true, accounts: [{ id, version: "1" }] }, Effect.void)), e => refused(e, 409, "application_scope_changed"));
      const collector = { scope: "personal:" + tenant, url: "http://127.0.0.1:1/examples", destination: "test", policy: "test", token: "test" };
      await runA(trainingConsent(o, collector, { enabled: true, policy: "test" }));
      const consent = (await runA(trainingStatus(o, collector)))!.consent;
      await assert.rejects(run(sendTrainingExample(o, collector, { approved: true, source: "mailbox", consent, id: randomUUID(),
        accountId: id, messageId: review.id, input: "fictional", emailType: "correspondence", label: "attention", priority: "high",
        recommendedAction: "reply" })), e => refused(e, 403, "training_source_ineligible"));
      challenge = true;
      await assert.rejects(run(syncMailbox(work)), e => refused(e, 409, "work_sign_in_required"));
      assert.equal(await runB(identity.connectionExists(tenant, work)), true);
      assert.deepEqual(await saved(), [review]);
      challenge = false;
      const second = await run(connectMailbox(work, "inbox", undefined, undefined, "private", undefined,
        { ...web, accessToken: "second-work", refreshToken: "second-refresh" }, "Operations"));
      await runB(rotateReviewCredential(tenant, owner, "issue", [id, second], true));
      revoked = true;
      await assert.rejects(run(workspaceMailboxScope({ provider: work, accountId: id })), e => refused(e, 401, "oauth_grant_invalid"));
      const remaining = (await runWriter(identity.accountConnections())).filter(c => c.tenant === tenant && c.provider === work);
      assert.deepEqual(remaining.map(c => c.accountId), [second]);
      assert.equal((await saved()).length, 0);
      assert.equal(await runB(identity.connectionExists(tenant, "gmail")), true);
    });

    await t.test(
      "gateway_api cannot read or write identity, recovery or organization tables",
      async () => {
        const tables = [
          "user_accounts",
          "user_workspaces",
          "user_sessions",
          "user_invites",
          "user_recovery",
          "identity_rate_limits",
          "identity_events",
          "review_recovery_wraps",
          "organizations",
          "organization_members",
          "organization_invites",
          "workflow_scopes",
          "org_task_sources",
        ];
        for (const table of tables) {
          await assert.rejects(
            runApi(query((db) => db.unsafe(`SELECT * FROM ${table} LIMIT 1`))),
            pgRefusal(new RegExp(`permission denied for table ${table}`)),
          );
          await assert.rejects(
            runApi(query((db) => db.unsafe(`DELETE FROM ${table}`))),
            pgRefusal(/permission denied for table/),
          );
        }
        assert.equal(
          psql(
            `SELECT count(*) FROM (VALUES ${tables.map((v) => `('${v}')`).join(",")}) v(t)
            CROSS JOIN (VALUES ('SELECT'),('INSERT'),('UPDATE'),('DELETE')) p(p)
            WHERE has_table_privilege('gateway_api', v.t, p.p)`,
          ),
          "0",
        );
      },
    );

    await t.test(
      "gateway_writer cannot read or replace the primary wrap outside the definer path",
      async () => {
        await assert.rejects(
          runA(query((db) => db`SELECT wrapped_private_key FROM review_keys`)),
          pgRefusal(/permission denied for table review_keys/),
        );
        await assert.rejects(
          runA(query((db) => db`UPDATE review_keys SET wrapped_private_key='replaced'`)),
          pgRefusal(/permission denied for table review_keys/),
        );
        await assert.rejects(
          runA(
            query((db) =>
              db`INSERT INTO review_keys (tenant_id,principal_id,key_id,public_key,wrapped_private_key)
                VALUES ('00000000-0000-4000-8000-000000000000','00000000-0000-4000-8000-000000000001','k','{}','x')`,
            ),
          ),
          pgRefusal(/permission denied for table review_keys/),
        );
        const [privileges] = await runA(
          query((db) =>
            db<{ select: boolean; update: boolean }>`SELECT
              has_column_privilege('gateway_writer','review_keys','wrapped_private_key','SELECT') AS select,
              has_column_privilege('gateway_writer','review_keys','wrapped_private_key','UPDATE') AS update`,
          ),
        );
        assert.deepEqual({ ...privileges }, { select: false, update: false });
        // The granted columns stay readable: syncing and stored ciphertext
        // never depended on the wrap.
        const keys = await runA(
          query((db) =>
            db<{ key_id: string }>`SELECT key_id FROM review_keys WHERE tenant_id=${legacy.tenant}`,
          ),
        );
        assert.deepEqual(
          keys.map((k) => k.key_id),
          [legacy.keyId],
        );
      },
    );

    await t.test("workers cannot read recovery wraps or create dashboard sessions", async () => {
      for (const run of [runApi, runWriter, runA]) {
        await assert.rejects(run(query((db) => db`SELECT recovery_wrap FROM review_recovery_wraps`)),
          pgRefusal(/permission denied for table review_recovery_wraps/));
      }
      for (const run of [runApi, runWriter]) {
        await assert.rejects(run(query((db) => db`SELECT digest FROM user_sessions`)),
          pgRefusal(/permission denied for table user_sessions/));
        await assert.rejects(run(query((db) => db`INSERT INTO user_sessions (digest,user_id,expires_at)
          VALUES (${randomBytes(32)},${claimant.id},now())`)), pgRefusal(/permission denied for table user_sessions/));
        await assert.rejects(run(query((db) => db`SELECT public.managed_review_key(${claimantDigest})`)),
          pgRefusal(/permission denied for function managed_review_key/));
      }
      assert.equal((await runA(identity.managedKey(claimantDigest))).tenant, legacy.tenant);
      assert.deepEqual(await runWriter(query((db) => db`SELECT key_id FROM review_keys WHERE tenant_id=${legacy.tenant}`)),
        [{ key_id: legacy.keyId }]);
    });

    await t.test(
      "managed key helpers refuse unknown, expired, idle, unmapped and disabled sessions",
      async () => {
        const read = (digest: Buffer) =>
          runA(
            query((db) =>
              db<{ profile: unknown }>`SELECT public.managed_review_key(${digest}) AS profile`,
            ),
          );
        const write = (digest: Buffer) =>
          runA(
            identity.writeManagedKey(digest, {
              op: "rewrap",
              keyId: legacy.keyId,
              wrapVersion: "1",
              wrappedPrivateKey: "never-stored",
            }),
          );
        const refusedSession = async (digest: Buffer) => {
          assert.deepEqual(await read(digest), [{ profile: null }]);
          await assert.rejects(
            runA(identity.managedKey(digest)),
            (error: unknown) => refused(error, 401, "invalid_session"),
          );
          await assert.rejects(write(digest), pgRefusal(/no rows/));
        };
        await refusedSession(randomBytes(32));
        await refusedSession(await addSession(runA, claimant.id, { expired: true }));
        await refusedSession(await addSession(runA, claimant.id, { idle: true }));
        const unmapped = await addUser(runA, "unmapped.user");
        await refusedSession(await addSession(runA, unmapped.id));
        // A session row that outlived the disable is still refused.
        const disabled = await addUser(runA, "disabled.user");
        const own = await seedWorkspace(runA, runApi);
        await runA(identity.mapWorkspace(disabled.id, own.tenant, own.owner));
        await runA(identity.setStatus(disabled.id, actor.id, true));
        await refusedSession(await addSession(runA, disabled.id));
        // The live claimant session still reads exactly its own profile, and no
        // refused write ever stored anything.
        const profile = await runA(identity.managedKey(claimantDigest));
        assert.equal(profile.tenant, legacy.tenant);
        assert.equal(profile.recipient, legacy.recipient);
        assert.equal(profile.key?.keyId, legacy.keyId);
        assert.equal(profile.key?.wrapVersion, "1");
        assert.notEqual((await read(claimantDigest))[0]!.profile, null);
      },
    );

    await t.test(
      "PUBLIC cannot execute the security-definer helpers",
      async () => {
        const roleName = "isolated_" + randomBytes(6).toString("hex");
        const password = randomBytes(16).toString("hex");
        psql(`CREATE ROLE "${roleName}" LOGIN PASSWORD '${password}'`);
        const runtime = open(roleName, password);
        const runIsolated = runner(runtime);
        try {
          assert.equal(
            (await runIsolated(query((db) => db`SELECT current_user`)))[0]!
              .current_user,
            roleName,
          );
          const calls = [
            "public.managed_review_key('\\x00'::bytea)",
            "public.write_managed_review_key('\\x00'::bytea,'{}'::jsonb)",
            "public.recovery_digest('AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA')",
            "public.identity_admin_lock()",
            "public.organization_lock('00000000-0000-4000-8000-000000000000'::uuid)",
          ];
          for (const call of calls) {
            await assert.rejects(
              runApi(query((db) => db.unsafe(`SELECT ${call}`))),
              pgRefusal(/permission denied for function/),
            );
            await assert.rejects(
              runIsolated(query((db) => db.unsafe(`SELECT ${call}`))),
              pgRefusal(/permission denied for function/),
            );
          }
          // The one boolean the bearer path needs is the only helper it may call.
          await assert.rejects(
            runIsolated(
              query((db) =>
                db.unsafe(
                  "SELECT public.is_managed_workspace('00000000-0000-4000-8000-000000000000'::uuid)",
                ),
              ),
            ),
            pgRefusal(/permission denied for function/),
          );
          assert.equal(await managedByApi(), true);
          const signatures = [
            "public.managed_review_key(bytea)",
            "public.write_managed_review_key(bytea,jsonb)",
            "public.recovery_digest(text)",
            "public.identity_admin_lock()",
            "public.organization_lock(uuid)",
            "public.is_managed_workspace(uuid)",
          ];
          // is_managed_workspace is the single exception, for gateway_api only.
          assert.equal(
            psql(
              `SELECT count(*) FROM (VALUES ${signatures.map((v) => `('${v}')`).join(",")}) v(f)
              WHERE has_function_privilege('${roleName}', v.f, 'EXECUTE')
                 OR (has_function_privilege('gateway_api', v.f, 'EXECUTE') AND v.f <> 'public.is_managed_workspace(uuid)')`,
            ),
            "0",
          );
          assert.equal(
            psql(
              "SELECT has_function_privilege('gateway_api','public.is_managed_workspace(uuid)','EXECUTE')::text",
            ),
            "true",
          );
          assert.equal(
            psql(
              "SELECT has_function_privilege('gateway_dashboard','public.managed_review_key(bytea)','EXECUTE')::text",
            ),
            "true",
          );
        } finally {
          runtimes.splice(runtimes.indexOf(runtime), 1);
          await runtime.dispose();
          psql(`DROP ROLE "${roleName}"`);
        }
      },
    );

    await t.test(
      "race: concurrent rewraps at one stale wrap_version have exactly one winner",
      async () => {
        const own = await seedWorkspace(runA, runApi);
        const user = await addUser(runA, "rewrap.racer");
        await runA(identity.mapWorkspace(user.id, own.tenant, own.owner));
        await runA(identity.insertRecovery(user.id, randomBytes(32), randomBytes(32)));
        const digest = await addSession(runA, user.id);
        assert.equal((await runA(identity.managedKey(digest))).key?.wrapVersion, "1");
        const wraps = ["rewrap-a-", "rewrap-b-"].map(
          (prefix) => prefix + randomBytes(16).toString("hex"),
        );
        const rewrap = (run: Run, wrapVersion: string, wrappedPrivateKey: string) =>
          run(identity.writeManagedKey(digest, { op: "rewrap", keyId: own.keyId, wrapVersion, wrappedPrivateKey }));
        const results = tally(
          await watched([rewrap(runA, "1", wraps[0]!), rewrap(runB, "1", wraps[1]!)]),
        );
        assert.deepEqual(
          { ok: results.ok, failed: results.failed.length },
          { ok: 1, failed: 1 },
        );
        assert.match(pgFailure(results.failed[0]).message, /recovery changed/);
        const after = await runA(identity.managedKey(digest));
        assert.equal(after.key?.wrapVersion, "2");
        assert.equal(after.key?.keyId, own.keyId);
        assert.ok(
          wraps.includes(after.key!.wrappedPrivateKey),
          "The stored wrap is the winner's",
        );
        // The stale version keeps losing and the current one is accepted.
        await assert.rejects(rewrap(runA, "1", "stale"), pgRefusal(/recovery changed/));
        assert.deepEqual(await rewrap(runA, "2", "fresh"), {
          wrapVersion: "3",
          keyId: own.keyId,
        });
      },
    );

    await t.test(
      "race: concurrent kit rotations at one expected version bump user_recovery.version once",
      async () => {
        const own = await seedWorkspace(runA, runApi);
        const user = await addUser(runA, "kit.racer");
        await runA(identity.mapWorkspace(user.id, own.tenant, own.owner));
        const current = randomBytes(32);
        await runA(identity.insertRecovery(user.id, current, randomBytes(32)));
        const digest = await addSession(runA, user.id);
        // A first recovery wrap on the pre-existing key, bound to kit version 1.
        await runA(
          identity.writeManagedKey(digest, {
            op: "rewrap",
            keyId: own.keyId,
            wrapVersion: "1",
            kitVersion: "1",
            recoveryWrap: "kit-initial-" + randomBytes(8).toString("hex"),
            phraseDigest: current.toString("base64url"),
          }),
        );
        const phrases = [randomBytes(32), randomBytes(32)];
        const wraps = ["kit-a-", "kit-b-"].map(
          (prefix) => prefix + randomBytes(8).toString("hex"),
        );
        const rotate = (run: Run, phrase: Buffer, wrap: string) =>
          run(
            identity.writeManagedKey(digest, {
              op: "rotate_kit",
              keyId: own.keyId,
              wrapVersion: "1",
              kitVersion: "1",
              recoveryWrap: wrap,
              phraseDigest: phrase.toString("base64url"),
              currentPhraseDigest: current.toString("base64url"),
            }),
          );
        const outcomes = (await watched([rotate(runA, phrases[0]!, wraps[0]!), rotate(runB, phrases[1]!, wraps[1]!)])).map(describe);
        const profile = await runA(identity.managedKey(digest));
        const [kit] = await runObserver(
          query((db) =>
            db<{ version: string; phrase: Uint8Array }>`SELECT version::text AS version,phrase_digest AS phrase
              FROM user_recovery WHERE user_id=${user.id}`,
          ),
        );
        const winner = outcomes.indexOf("ok");
        assert.deepEqual(
          {
            outcomes: [...outcomes].sort(),
            version: kit!.version,
            kitVersion: profile.kitVersion,
            recoverable: profile.recoverable,
            recoveryWrap: profile.recoveryWrap,
            phraseIsWinners: winner >= 0 && Buffer.from(kit!.phrase).equals(phrases[winner]!),
            wrapIsWinners: profile.recoveryWrap === wraps[winner],
          },
          {
            outcomes: ["SQL 23514: recovery changed", "ok"].sort(),
            version: "2",
            kitVersion: "2",
            recoverable: true,
            recoveryWrap: wraps[winner],
            phraseIsWinners: true,
            wrapIsWinners: true,
          },
          "At one expected kit version exactly one rotation commits the version, proof and wrap",
        );
      },
    );

    await t.test(
      "race: concurrent writeRecovery kit writes at one expected version bump user_recovery.version once",
      async () => {
        const user = await addUser(runA, "kit.racer");
        await runA(identity.insertRecovery(user.id, randomBytes(32), randomBytes(32)));
        // Both writers park on a row lock the third connection holds, so they
        // reach the compare-and-swap together.
        const gate = hold(
          runBlocker,
          (db) => db`SELECT version FROM user_recovery WHERE user_id=${user.id} FOR UPDATE`,
        );
        await gate.entered;
        const phrases = [randomBytes(32), randomBytes(32)];
        const write = (run: Run, phrase: Buffer) =>
          run(identity.writeRecovery(user.id, { expectVersion: 1, phrase }));
        const writes = [write(runA, phrases[0]!), write(runB, phrases[1]!)];
        try {
          await blockedAt(runObserver, /^SELECT version::text/, 2);
        } finally {
          gate.release();
        }
        const settled = await watched(writes);
        await gate.done;
        const outcomes = settled.map(describe);
        const [kit] = await runObserver(
          query((db) =>
            db<{ version: string; phrase: Uint8Array }>`SELECT version::text AS version,phrase_digest AS phrase
              FROM user_recovery WHERE user_id=${user.id}`,
          ),
        );
        const winner = outcomes.indexOf("ok");
        assert.deepEqual(
          {
            outcomes: [...outcomes].sort(),
            version: kit!.version,
            storedPhraseIsWinners: winner >= 0 && Buffer.from(kit!.phrase).equals(phrases[winner]!),
          },
          {
            outcomes: ["409 recovery_changed", "ok"].sort(),
            version: "2",
            storedPhraseIsWinners: true,
          },
          "At one expected version exactly one kit write succeeds and the version moves once",
        );
      },
    );

    await t.test(
      "the dashboard database role cannot grant ownership or replace the first account",
      async () => {
        const [first, second] = await Promise.all([addUser(runA, "owner.first"), addUser(runB, "owner.second")]);
        assert.equal(first.role, "admin");
        assert.equal(second.role, "admin");
        const owners = (await runA(identity.listAccounts())).filter((account) => account.role === "superadmin");
        assert.equal(owners.length, 1);
        assert.equal(owners[0]!.id, claimant.id);
        await assert.rejects(runA(query(db => db`UPDATE user_accounts SET global_role='superadmin' WHERE id=${second.id}`)),
          pgRefusal(/permission denied/));
        await assert.rejects(runA(query(db => db`DELETE FROM user_accounts WHERE id=${claimant.id}`)),
          pgRefusal(/permission denied/));
        await assert.rejects(runA(query(db => db`INSERT INTO user_accounts (id,username,password_hash,global_role)
          VALUES (${randomUUID()},'extra.owner','fixture','superadmin')`)), pgRefusal(/permission denied/));
      },
    );

    await t.test(
      "race: concurrent sole-owner removals leave exactly one owner",
      async () => {
        const a = await addUser(runA, "org.owner.a");
        const b = await addUser(runA, "org.owner.b");
        const created = await runA(org.createOrganization("Race", a.id, actor.id));
        await runA(
          query((db) =>
            db`INSERT INTO organization_members (org_id,user_id,role) VALUES (${created.id},${b.id},'owner')`,
          ),
        );
        const row = { id: created.id, name: created.name, role: "owner" as const };
        const remove = (run: Run, by: typeof a, target: string) =>
          run(org.orgAction(row, by, { action: "member.remove", userId: target }, storageKey));
        // Each owner removes the other. Both statements park on row locks the
        // third connection holds, right before their DELETEs, and are released
        // together: the overlap a concurrent double removal really produces.
        const gate = hold(
          runBlocker,
          (db) => db`SELECT 1 FROM organization_members WHERE org_id=${created.id} AND user_id IN (${a.id},${b.id}) FOR UPDATE`,
        );
        await gate.entered;
        const removals = [remove(runA, a, b.id), remove(runB, b, a.id)];
        try {
          // Transactional orgAction parks the second racer on the advisory
          // lock and the first on the blocker's member row locks.
          await blockedAt(
            runObserver,
            /organization_lock|DELETE FROM organization_members/,
            2,
          );
        } finally {
          gate.release();
        }
        const results = await watched(removals);
        await gate.done;
        assert.deepEqual(
          {
            outcomes: results.map(describe).sort(),
            owners: await count(
              runObserver,
              "SELECT count(*)::int AS n FROM organization_members WHERE org_id=$1 AND role='owner'",
              created.id,
            ),
          },
          { outcomes: ["409 owner_required", "ok"], owners: 1 },
          "Concurrent sole-owner removals keep exactly one owner and refuse the other",
        );
      },
    );

    await t.test(
      "consent: a share-scope change invalidates the source before any reaping, and claimed events are never dispatched",
      async () => {
        const owner = await addUser(runA, "ops.owner");
        const source = await addUser(runA, "ops.source");
        const own = await seedWorkspace(runA, runApi, { items: 2 });
        await runA(identity.mapWorkspace(source.id, own.tenant, own.owner));
        const created = await runA(org.createOrganization("Ops", owner.id, actor.id));
        await runA(
          query((db) =>
            db`INSERT INTO organization_members (org_id,user_id,role) VALUES (${created.id},${source.id},'member')`,
          ),
        );
        const scope = org.organizationScope(created, storageKey);
        const ownerRow = { id: created.id, name: created.name, role: "owner" as const };
        const ownerAction = (action: string, extra: store.Fields = {}) =>
          runA(
            org.orgAction(
              ownerRow,
              { id: owner.id, username: owner.username, role: owner.role },
              { action, ...extra },
              storageKey,
            ),
          );
        const task = await runA(
          store.saveTask(scope, {
            name: "Unread invoices",
            provider: "gmail",
            read: "read",
            days: 7,
            cadence: "manual",
            enabled: true,
          }),
        );
        await runA(
          store.saveHook(scope, {
            name: "Ops updates",
            url: "https://receiver.example.org/events",
            enabled: true,
          }),
        );
        // The source member authorizes and revokes their own shared count source.
        const sourceAction = (action: string, extra: store.Fields = {}) =>
          runA(
            org.orgAction(
              { id: created.id, name: created.name, role: "member" as const },
              { id: source.id, username: source.username, role: source.role },
              { action, ...extra },
              storageKey,
            ),
          );
        const consent = () =>
          sourceAction("task.source.authorize", {
            taskId: task.id,
            version: "1",
            accountId: own.account,
          });
        const sourceId = async () =>
          (
            await runA(
              query((db) =>
                db<{ id: string }>`SELECT id::text AS id FROM org_task_sources WHERE org_id=${created.id} AND task_id=${task.id}`,
              ),
            )
          )[0]!.id;
        const sources = () =>
          count(
            runA,
            "SELECT count(*)::int AS n FROM org_task_sources WHERE org_id=$1",
            created.id,
          );
        const current = async (id: string) => [
          await runA(store.sourceStillCurrent(scope, id)),
          await runA(org.sourceStillCurrent(scope, id)),
        ] as const;
        const bump = () =>
          runB(
            query((db) =>
              db`UPDATE mailbox_connections SET share_scope_version=share_scope_version+1
                WHERE tenant_id=${own.tenant} AND account_id=${own.account}`,
            ),
          );
        const rows = (table: "workspace_runs" | "workspace_deliveries") =>
          count(
            runA,
            `SELECT count(*)::int AS n FROM ${table} WHERE tenant_id=$1`,
            created.id,
          );

        await consent();
        const firstSource = await sourceId();
        assert.deepEqual(await current(firstSource), [true, true]);
        const counted = await runA(store.runTask(scope, task.id));
        assert.ok(counted, "The organization task counted through its consented source");
        assert.equal(counted.matches, 2);
        assert.equal(await rows("workspace_runs"), 1);
        assert.equal(await rows("workspace_deliveries"), 1);
        // 1. The scope change alone flips the live check while the grant row
        //    still exists; counts refuse and the queued event is dropped.
        await bump();
        assert.deepEqual(await current(firstSource), [false, false]);
        assert.equal(await sources(), 1, "The grant row still exists; only its consent went stale");
        await assert.rejects(
          runA(store.runTask(scope, task.id)),
          (error: unknown) => refused(error, 409, "task_source_required"),
        );
        assert.equal(await rows("workspace_runs"), 1);
        assert.equal(await runA(store.claimDelivery(scope)), null);
        assert.equal(await rows("workspace_deliveries"), 0);

        // 2. An event claimed before the revocation is never dispatched: the
        //    lease-expired reclaim is dropped at claim time.
        await consent();
        const secondSource = await sourceId();
        assert.notEqual(secondSource, firstSource);
        assert.equal(await rows("workspace_runs"), 0, "Re-consent removed the stale source and its dependents");
        const rerun = await runA(store.runTask(scope, task.id));
        assert.ok(rerun);
        const claimed = await runA(store.claimDelivery(scope));
        assert.ok(claimed);
        assert.equal(claimed.orgSource, secondSource);
        assert.deepEqual(claimed.request.payload.data, { taskId: task.id, runId: rerun.id });
        const [sending] = await runA(
          query((db) =>
            db`SELECT state,lease IS NOT NULL AS leased,attempts FROM workspace_deliveries
              WHERE tenant_id=${created.id} AND id=${claimed.id}`,
          ),
        );
        assert.deepEqual({ ...sending }, { state: "sending", leased: true, attempts: 1 });
        await runA(
          query((db) =>
            db`UPDATE workspace_deliveries SET next_at=now()-interval '1 second'
              WHERE tenant_id=${created.id} AND id=${claimed.id}`,
          ),
        );
        await bump();
        // The scheduler's next claim drops the lease-expired reclaim instead of
        // ever handing it to a sender.
        assert.equal(await runA(store.claimDelivery(scope)), null);
        assert.equal(await rows("workspace_deliveries"), 0);

        // 3. A revocation landing between the claim and the dispatch is seen by
        //    the recheck; the claimed event is dropped and never handed to a
        //    sender. A late worker cannot resurrect it either.
        await consent();
        await runA(store.runTask(scope, task.id));
        const pending = await runA(store.claimDelivery(scope));
        assert.ok(pending);
        await bump();
        assert.equal(await runA(org.sourceStillCurrent(scope, pending.orgSource!)), false);
        await runA(store.dropDelivery(scope, pending.id, pending.lease));
        await runA(store.finishDelivery(scope, pending.id, pending.lease, pending.attempt, 204));
        assert.equal(await rows("workspace_deliveries"), 0);
        assert.equal(await runA(store.claimDelivery(scope)), null);

        // 4. Revoking the source cascades to its runs and pending events.
        await consent();
        await runA(store.runTask(scope, task.id));
        assert.equal(await rows("workspace_deliveries"), 1);
        assert.deepEqual(await sourceAction("task.source.revoke", { taskId: task.id }), {
          revoked: true,
        });
        assert.equal(await sources(), 0);
        assert.equal(await rows("workspace_runs"), 0);
        assert.equal(await rows("workspace_deliveries"), 0);
        assert.equal(await runA(store.claimDelivery(scope)), null);

        // 5. Removing the member cascades the same way.
        await consent();
        await runA(store.runTask(scope, task.id));
        assert.equal(await rows("workspace_deliveries"), 1);
        await ownerAction("member.remove", { userId: source.id });
        assert.equal(await sources(), 0);
        assert.equal(await rows("workspace_runs"), 0);
        assert.equal(await rows("workspace_deliveries"), 0);
        assert.equal(await runA(store.claimDelivery(scope)), null);
      },
    );
  },
);
