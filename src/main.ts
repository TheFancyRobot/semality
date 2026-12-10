import { Effect, Config } from "effect";
import { indexedAttentionWorker } from "./attention-worker.ts";
import { classifierWorker } from "./classification-worker.ts";
import { backfillListingProjections } from "./listing-projection.ts";
import { Classifier } from "./classifier.ts";
import { gateway } from "./http.ts";
import { seed, revoke } from "./demo.ts";
import {
  embeddingStatus,
  embeddingWorker,
  retryEmbedding,
  reembedMailbox,
} from "./embedding-worker.ts";
import { Services } from "./services.ts";
import { accountsCommand } from "./identity/cli.ts";

try {
  const command = process.argv[2];
  if (command === "dashboard") {
    const { startPersonalDashboard } = await import("./workspace/server.ts");
    await startPersonalDashboard();
  } else if (command === "accounts") {
    // Provisioning prints a one-time invite link and requires a terminal.
    await accountsCommand(process.argv.slice(3));
  } else if (command === "serve") {
    const port = await Effect.runPromise(
      Config.Port("PORT").pipe(Config.withDefault(3471)),
    );
    const app = gateway();
    app.server.listen(port, "127.0.0.1", () =>
      console.log("Semality listening on http://127.0.0.1:" + port),
    );
    const stop = () => {
      void app.close().catch(() => {
        process.exitCode = 1;
      });
    };
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
  } else if (command === "worker" || command === "attention-worker" || command === "report-worker") {
    const abort = new AbortController();
    const stop = () => abort.abort();
    process.once("SIGTERM", stop);
    process.once("SIGINT", stop);
    try {
      const program = command === "report-worker"
        ? (await import("./tasks/report-worker.ts")).reportWorker
        : command === "attention-worker"
          ? indexedAttentionWorker
          : Effect.all(
              [
                backfillListingProjections.pipe(
                  Effect.catch(() =>
                    Effect.logError(
                      "Listing metadata backfill could not finish",
                    ),
                  ),
                ),
                indexedAttentionWorker,
                embeddingWorker,
                classifierWorker.pipe(Effect.provide(Classifier.layer)),
              ],
              { concurrency: 4 },
            );
      const exit = await Effect.runPromiseExit(
        program.pipe(Effect.provide(Services)),
        { signal: abort.signal },
      );
      if (exit._tag === "Failure" && !abort.signal.aborted)
        throw Error("worker stopped");
    } finally {
      process.off("SIGINT", stop);
      process.off("SIGTERM", stop);
    }
  } else if (command === "reembed") {
    console.log(
      await Effect.runPromise(reembedMailbox.pipe(Effect.provide(Services))),
    );
  } else if (command === "jobs") {
    console.table(
      await Effect.runPromise(Effect.provide(embeddingStatus, Services)),
    );
  } else if (command === "retry") {
    const retried = await Effect.runPromise(
      Effect.provide(retryEmbedding(process.argv[3]), Services),
    );
    console.log(
      retried ? "Embedding job queued." : "No failed job with that ID.",
    );
    if (!retried) process.exitCode = 1;
  } else if (command === "seed") {
    console.log(await Effect.runPromise(Effect.provide(seed, Services)));
  } else if (command === "revoke") {
    await Effect.runPromise(Effect.provide(revoke, Services));
    console.log("Demo collection grant revoked.");
  } else {
    throw Error("unknown command");
  }
} catch {
  console.error(
    "Startup or administrative operation failed. Check configuration, database health and permissions.",
  );
  process.exitCode = 1;
}
