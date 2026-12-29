import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { cpus, totalmem } from "node:os";
import { setTimeout as delay } from "node:timers/promises";
import { Effect, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { MailSource, connectMailbox, syncMailbox } from "../src/mailbox-sync.ts";
import { Content } from "../src/services.ts";
import { MailboxOwner } from "../src/workspace/owner.ts";
import { SearchResult } from "../src/search.ts";

type Run = <A,E>(job: Effect.Effect<A,E,Content | SqlClient.SqlClient>, signal?: AbortSignal) => Promise<A>;
const pages = 100, pageSize = 50, checkpoint = 25;

export function latency(samples: number[]) {
  assert.ok(samples.length);
  samples.sort((a,b) => a - b);
  const percentile = (value: number) => Math.ceil(samples[Math.ceil(value * samples.length) - 1]);
  return { count: samples.length, p50Ms: percentile(.50), p95Ms: percentile(.95) };
}

// Replay only generated mail. No provider, detector or model timings enter these measurements.
export async function benchmarkMailbox(run: Run, base: string, request: typeof fetch) {
  const tenants = await Promise.all(["walnut", "spruce"].map(async marker => {
    const token = randomBytes(32).toString("hex");
    const owner = { tenant: randomUUID(), key: randomBytes(32), principalId: null,
      hash: createHash("sha256").update(token).digest("hex") };
    const stop = new AbortController();
    let interrupted = false, resumeAt = -1;
    const source = MailSource.of({
      authorize: () => Effect.succeed("fixture-refresh"),
      refresh: () => Effect.succeed({ accessToken: "fixture", refreshToken: undefined }),
      listFolders: () => Effect.succeed([{ id: "INBOX", name: "Inbox" }]),
      sanitize: (subject, body) => Effect.succeed({ subject, body }),
      readPage: (_provider, _access, cursor) => {
        const page = Number(cursor);
        if (marker === "walnut" && page === checkpoint && !interrupted) {
          interrupted = true;
          setImmediate(() => stop.abort());
          return Effect.never;
        }
        if (interrupted && resumeAt === -1) resumeAt = page;
        return Effect.succeed({
          complete: page === pages - 1, cursor: String(page + 1),
          changes: Array.from({ length: pageSize }, (_, offset) => {
            const id = page * pageSize + offset;
            return { kind: "upsert" as const, id: String(id), thread: String(id >> 2),
              receivedAt: new Date(Date.UTC(2026, 11, 1, 0, -id)).toISOString(),
              names: [], folderIds: ["INBOX"], subject: marker + " record " + id,
              body: marker + " archived project " + id + ". " + "The schedule is available for review. ".repeat(20) };
          }),
        });
      },
    });
    const scoped = <A,E>(job: Effect.Effect<A,E,MailSource | Content | SqlClient.SqlClient>, signal?: AbortSignal) =>
      run(job.pipe(Effect.provideService(MailboxOwner, owner), Effect.provideService(MailSource, source)), signal);
    const account = await scoped(connectMailbox("gmail", undefined, ["INBOX"], null, "indexed"));
    const headers = { authorization: "Bearer " + token, "content-type": "application/json" };
    const stats = () => run(Effect.gen(function* () {
      const db = yield* SqlClient.SqlClient;
      const [row] = yield* db<{ records: number; jobs: number; oldest_ms: number }>`
        SELECT count(*)::int AS records, count(j.id)::int AS jobs,
          ceil(extract(epoch FROM now()-min(j.available_at))*1000)::int AS oldest_ms
        FROM messages m LEFT JOIN embedding_jobs j
          ON (m.tenant_id,m.account_id,m.id)=(j.tenant_id,j.account_id,j.message_id)
        WHERE m.tenant_id=${owner.tenant} AND m.account_id=${account}`;
      return row;
    }));
    return async () => {
      const start = performance.now();
      const elapsed = () => Math.ceil(performance.now() - start);
      let completed = 0, firstVisible = 0, restartMs = 0, partial = 0;
      const failures: Record<string,number> = {};
      const failed = async (operation: string, response: Response) => {
        const key = operation + "-" + response.status;
        failures[key] = (failures[key] ?? 0) + 1;
        await response.body?.cancel();
      };
      const search: number[] = [], reads: number[] = [];
      const job = async () => {
        if (marker === "walnut") {
          await assert.rejects(scoped(syncMailbox("gmail"), stop.signal));
          assert.ok(stop.signal.aborted);
          const restart = elapsed();
          assert.equal((await stats()).records, checkpoint * pageSize);
          const result = await scoped(syncMailbox("gmail", false, () => { restartMs = elapsed() - restart; }));
          assert.equal(resumeAt, checkpoint);
          assert.equal(result.pages, pages - checkpoint);
        } else {
          assert.equal((await scoped(syncMailbox("gmail"))).pages, pages);
        }
        completed = elapsed();
      };
      const foreground = async () => {
        do {
          await delay(35);
          const then = performance.now();
          const response = await request(base + "/v1/search", { method: "POST", headers,
            body: JSON.stringify({ query: "archived", mode: "keyword", limit: 5 }) });
          if (!response.ok) { await failed("search", response); continue; }
          const result = Schema.decodeUnknownSync(SearchResult)(await response.json());
          search.push(performance.now() - then);
          assert.deepEqual(result.coverage.map(c => c.accountId), [account]);
          assert.ok(result.hits.every(hit => hit.accountId === account && hit.excerpt.includes(marker)));
          if (!result.hits.length) continue;
          if (!result.coverage[0].asOf) partial++;
          firstVisible ||= elapsed();
          const read = performance.now();
          const row = await request(base + "/v1/accounts/" + account + "/messages/" + result.hits[0].messageId, { headers });
          if (!row.ok) { await failed("read", row); continue; }
          assert.ok((await row.json()).body.startsWith(marker + " "));
          reads.push(performance.now() - read);
        } while (!completed);
      };
      await Promise.all([job().finally(() => { completed ||= elapsed(); }), foreground()]);
      const { records, jobs, oldest_ms } = await stats();
      assert.equal(records, pageSize * pages);
      assert.equal(jobs, records);
      assert.ok(partial > 0);
      return { records, jobs, oldestQueuedMs: oldest_ms, firstVisibleMs: firstVisible, partial,
        ...(interrupted && { resumedAtPage: resumeAt, restartMs }), durationMs: completed,
        rowsPerSecond: Math.round(1000 * records / completed), search: latency(search), read: latency(reads), failures };
    };
  }));
  const results = await Promise.all(tenants.map(test => test()));
  const rates = results.map(r => r.rowsPerSecond);
  const cpu = cpus();
  console.log(JSON.stringify({ corpus: "concurrent-import-v1", pageSize, node: process.version,
    platform: process.platform, cpu: cpu[0]?.model, cores: cpu.length, memoryBytes: totalmem(),
    nodePeakRssKiB: process.resourceUsage().maxRSS, slowestToFastest: Math.min(...rates) / Math.max(...rates), results }));
  assert.ok(results.every(r => !Object.keys(r.failures).length));
}
