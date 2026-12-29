import { Effect, Exit } from "effect";
import { SqlClient } from "effect/sql";
import {
  Classifier,
  resolveMethod,
  type ClassificationMethod,
} from "./classifier.ts";
import { decrypt } from "./privacy.ts";
import { Content, failure } from "./services.ts";
import { disabledWorkspaces } from "./workspace/owner.ts";

/**
 * Claim and classify at most one due message revision.
 *
 * @param scope - Optional tenant, account, message, and method restrictions.
 * The unattended worker considers all tenants when scope is omitted.
 * @returns An Effect yielding `idle` when no work was claimed, `deferred` on
 * processing failure, `classified` after a successful write, or `superseded`
 * when the result could no longer be written under its lease.
 */
export const processClassification = (scope?: {
  tenant: string;
  account?: string;
  message?: string;
  method?: ClassificationMethod;
}) =>
  Effect.gen(function* () {
    const db = yield* SqlClient.SqlClient;
    const classifier = yield* Classifier.use(service => service.current ?? Effect.succeed(service));
    // Reject a forbidden batch method before consuming a job attempt.
    const method = yield* resolveMethod(classifier.mode, scope?.method);
    const content = yield* Content;
    const tenant = scope ? db`AND tenant_id=${scope.tenant}` : db``;
    const account = scope?.account ? db`AND account_id=${scope.account}` : db``;
    const message = scope?.message ? db`AND id=${scope.message}` : db``;
    const [job] = yield* db<{
      tenant_id: string;
      account_id: string;
      id: string;
      revision: number;
      payload: string;
      category_lease: string;
    }>`
    WITH due AS (
      SELECT tenant_id,account_id,id FROM messages
      WHERE category_labels IS NULL AND category_attempts<5 AND category_due<=now()
      AND tenant_id NOT IN (${disabledWorkspaces(db)})
      AND projection_redacted AND projection_revision=revision
      ${tenant} ${account} ${message}
      ORDER BY category_due,received_at DESC,id LIMIT 1 FOR UPDATE SKIP LOCKED
    ) UPDATE messages m SET category_lease=gen_random_uuid(),category_due=now()+interval '90 seconds',
      category_attempts=category_attempts+1 FROM due
      WHERE (m.tenant_id,m.account_id,m.id)=(due.tenant_id,due.account_id,due.id)
        AND public.lock_index_owner(due.tenant_id)
      RETURNING m.tenant_id,m.account_id,m.id,m.revision,m.payload,m.category_lease`;
    if (!job) return "idle";
    // A slow model response must still own the live lease for this revision.
    // An owner correction can clear the lease while inference is running.
    const current = db`tenant_id=${job.tenant_id} AND account_id=${job.account_id} AND id=${job.id} AND revision=${job.revision}
    AND tenant_id NOT IN (${disabledWorkspaces(db)})
    AND projection_redacted AND projection_revision=revision
    AND category_labels IS NULL AND category_lease=${job.category_lease} AND category_due>clock_timestamp()`;
    let refused = false;
    const guardedFetch: typeof fetch = async (input, init) => {
      const signal = init?.signal ?? (input instanceof Request ? input.signal : undefined);
      // Serialize only the HTTP handoff with withdrawal, never the provider's response.
      const started = await Effect.runPromiseExit(db.withTransaction(Effect.gen(function* () {
        const rows = yield* db`SELECT 1 FROM messages WHERE ${current}
          AND public.lock_index_owner(tenant_id) FOR SHARE SKIP LOCKED`;
        if (!rows.length || signal?.aborted) return;
        const response = fetch(input, init);
        void response.catch(() => {}); // Rejection can precede the transaction commit.
        return { response };
      })), { signal });
      if (Exit.isFailure(started) || !started.value) {
        refused = true;
        throw failure(409, "classification_source_changed");
      }
      return started.value.response;
    };
    const result = yield* Effect.result(
      Effect.try({
        try: () => {
          const mail = decrypt(
            content.key,
            [job.tenant_id, job.account_id, job.id, job.revision].join("/"),
            job.payload,
          );
          if (mail.redacted !== true) throw Error("redacted source required");
          return mail;
        },
        catch: () => failure(500, "invalid_payload"),
      }).pipe(
        Effect.flatMap((mail) =>
          classifier.classify(mail, method, job.tenant_id, guardedFetch),
        ),
      ),
    );
    // Automatic mode may turn a refused provider call into a regex fallback.
    if (refused) {
      const rows = yield* db`UPDATE messages SET category_lease=NULL,category_due=now()+interval '30 seconds',
        category_attempts=greatest(0,category_attempts-1) WHERE ${current} RETURNING id`;
      return rows.length ? "deferred" : "superseded";
    }
    if (result._tag === "Failure") {
      yield* db`UPDATE messages SET category_lease=NULL,category_due=now()+interval '30 seconds'*power(2,category_attempts),
      category_attempts=CASE WHEN ${result.failure.code}='invalid_payload' THEN 5 ELSE category_attempts END WHERE ${current}`;
      return "deferred";
    }
    const changed =
      yield* db`UPDATE messages SET category_labels=ARRAY(SELECT jsonb_array_elements_text(${JSON.stringify(result.success.labels)}::jsonb)),
    category_source=${result.success.source},category_version=${classifier.version},category_updated=clock_timestamp(),category_lease=NULL WHERE ${current} RETURNING id`;
    return changed.length ? "classified" : "superseded";
  });

export const classifierWorker = Effect.forever(
  Effect.gen(function* () {
    const outcome = yield* processClassification();
    if (outcome === "idle" || outcome === "deferred")
      yield* Effect.sleep(outcome === "idle" ? "2 seconds" : "30 seconds");
  }),
);
