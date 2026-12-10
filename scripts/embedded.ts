import { Config, Effect, ManagedRuntime } from "effect";
import { openEmbeddedDemo } from "./embedded-db.ts";
import { seed } from "../src/demo.ts";
import { gateway } from "../src/http.ts";

const { db, services } = await openEmbeddedDemo();
const app = gateway(ManagedRuntime.make(services));
try {
  await db.exec("SET ROLE gateway_writer");
  const counts = await Effect.runPromise(Effect.provide(seed, services));
  await db.exec("RESET ROLE; SET ROLE gateway_api");
  const port = await Effect.runPromise(
    Config.Port("PORT").pipe(Config.withDefault(3471)),
  );
  await new Promise<void>((resolve, reject) => {
    app.server.once("error", reject);
    app.server.listen(port, "127.0.0.1", resolve);
  });
  console.log(
    "Synthetic gateway listening on http://127.0.0.1:" + port,
    counts,
  );
  const stop = async () => {
    await app.close();
    await db.close();
  };
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
} catch {
  await db.close();
  console.error(
    "Embedded demo failed to start. Check the local configuration and listen port.",
  );
  process.exitCode = 1;
}
