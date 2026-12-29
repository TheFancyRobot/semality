import { Cause, Effect, Exit } from "effect";
import { GatewayError } from "../src/errors.ts";
import { rotateRefreshKey } from "../src/refresh-key.ts";
import { Services } from "../src/services.ts";

const result = await Effect.runPromiseExit(rotateRefreshKey.pipe(Effect.provide(Services)));
if (Exit.isFailure(result)) {
  const error = Cause.squash(result.cause);
  console.error(error instanceof GatewayError ? error.code : "refresh_key_rotation_failed");
  process.exitCode = 1;
} else {
  console.log(JSON.stringify(result.value));
  console.log("Use the staged key as MAILBOX_REFRESH_KEY in every operator process before restarting.");
}
