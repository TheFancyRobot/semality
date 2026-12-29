import { Config, Effect, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { Classifier } from "../src/classifier.ts";
import { processClassification } from "../src/classification-worker.ts";
import { Services, GatewayError } from "../src/services.ts";

const invalidDays =
  "CLASSIFIER_REPROCESS_DAYS must be a nonnegative whole number of days.";

/**
 * Requeue eligible classification work for one tenant.
 *
 * @param command - `retry` selects exhausted failures. `reprocess` selects
 * outdated automated assignments and regex fallbacks eligible for another model pass.
 * @param tenant - Owner tenant whose messages may be updated.
 * @param version - Current classifier version to compare with stored assignments.
 * @param configuredDays - Reprocessing lookback in rolling 24-hour days, measured
 * from receipt time. The cutoff is inclusive. Omit for all history or use "0" to skip.
 * @returns An Effect yielding the number of rows queued or failing on an invalid lookback.
 */
export function queueClassification(
  command: "reprocess" | "retry",
  tenant: string,
  version: string,
  configuredDays: string | undefined,
) {
  return Effect.gen(function* () {
    const db = yield* SqlClient.SqlClient;
    let receivedWindow = db``;
    if (command === "reprocess" && configuredDays !== undefined) {
      const days = Number(configuredDays);
      if (!/^\d+$/.test(configuredDays) || !Number.isSafeInteger(days))
        return yield* Effect.fail(new RangeError(invalidDays));
      if (days === 0) return { queued: 0 };
      receivedWindow = db`AND extract(epoch FROM (now() - received_at)) <= ${days}::numeric * 86400`;
    }
    const selector =
      command === "retry"
        ? db`category_labels IS NULL AND category_attempts>=5 AND category_due<=now()`
        : db`(category_source='regex-fallback' OR (category_source IN ('rules+model','regex','llm') AND category_version IS DISTINCT FROM ${version}))`;
    const [result] = yield* db<{ queued: number }>`
      WITH queued AS (
        UPDATE messages SET category_labels=NULL,category_source=NULL,category_version=NULL,category_updated=NULL,
          category_attempts=0,category_due=now(),category_lease=NULL
        WHERE tenant_id=${tenant} AND projection_redacted AND projection_revision=revision
          AND ${selector} ${receivedWindow} RETURNING 1
      ) SELECT count(*)::int AS queued FROM queued`;
    return result;
  });
}

const [command = "status", ...args] = process.argv.slice(2);
const run = Effect.gen(function* () {
  const db = yield* SqlClient.SqlClient;
  const classifier = yield* Classifier;
  const tenant = yield* Config.String("OWNER_TENANT_ID");
  if (command === "list") return classifier.vocabulary;
  if (command === "batch") {
    const flag = args.at(-1);
    const method =
      flag === "--llm" ? "llm" : flag === "--regex" ? "regex" : "auto";
    const values = method === "auto" ? args : args.slice(0, -1);
    if (values.length > 1) throw Error("invalid batch arguments");
    const count = Number(values[0] ?? 1);
    if (!Number.isInteger(count) || count < 1 || count > 10000)
      throw Error("invalid batch size");
    const counts: Record<string, number> = {};
    for (let i = 0; i < count; i++) {
      const outcome = yield* processClassification({
        tenant,
        method,
      });
      counts[outcome] = (counts[outcome] ?? 0) + 1;
      if (outcome === "idle" || outcome === "deferred") break;
    }
    return counts;
  }
  if (command === "status")
    return yield* db`SELECT count(*) FILTER(WHERE cardinality(category_labels)>0)::int AS labeled,
    count(*) FILTER(WHERE cardinality(category_labels)=0)::int AS uncertain,
    count(*) FILTER(WHERE category_labels IS NULL AND (category_attempts<5 OR (category_lease IS NOT NULL AND category_due>now())))::int AS pending,
    count(*) FILTER(WHERE category_labels IS NULL AND category_attempts>=5 AND (category_lease IS NULL OR category_due<=now()))::int AS failed,
    count(*) FILTER(WHERE category_source='regex-fallback' OR (category_source IN ('rules+model','regex','llm') AND category_version IS DISTINCT FROM ${classifier.version}))::int AS outdated
    FROM messages WHERE tenant_id=${tenant} AND projection_redacted AND projection_revision=revision`;
  if (command === "reprocess" || command === "retry")
    return yield* queueClassification(
      command,
      tenant,
      classifier.version,
      process.env.CLASSIFIER_REPROCESS_DAYS,
    );
  if (command === "correct") {
    const [account, id, ...requested] = args;
    const labels =
      requested.length === 1 && requested[0] === "--none" ? [] : requested;
    const uuid = Schema.is(Schema.String.check(Schema.isUUID()));
    if (
      !uuid(account) ||
      !uuid(id) ||
      !requested.length ||
      labels.some((k) => !Object.hasOwn(classifier.vocabulary, k))
    )
      throw Error("invalid correction");
    const rows =
      yield* db`UPDATE messages SET category_labels=ARRAY(SELECT jsonb_array_elements_text(${JSON.stringify([...new Set(labels)].sort())}::jsonb)),
      category_source='owner',category_version=${classifier.version},category_updated=clock_timestamp(),category_lease=NULL
      WHERE tenant_id=${tenant} AND account_id=${account} AND id=${id} RETURNING id`;
    return { corrected: rows.length };
  }
  throw Error("unknown command");
});
if (import.meta.main) {
  try {
    console.log(
      await Effect.runPromise(
        run.pipe(Effect.provide(Classifier.layer), Effect.provide(Services)),
      ),
    );
  } catch (error) {
    console.error(
      error instanceof GatewayError &&
        error.code === "classification_method_forbidden"
        ? "The requested method is disabled by CLASSIFIER_MODE."
        : error instanceof RangeError && error.message === invalidDays
          ? invalidDays
          : "Classification command failed. Check the command, local configuration and database migration.",
    );
    process.exitCode = 1;
  }
}
