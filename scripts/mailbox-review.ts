import { Cause, Effect } from "effect";
import { configureReviewGrant } from "../src/review-grant.ts";
import { GatewayError, Services } from "../src/services.ts";

const [action, ...providers] = process.argv.slice(2);
if (
  !(
    (action === "issue" && providers.length) ||
    (action === "revoke" && !providers.length)
  )
) {
  console.error(
    "Usage: npm run mailbox:review -- issue gmail [hotmail] | revoke",
  );
  process.exitCode = 2;
} else {
  const exit = await Effect.runPromiseExit(
    configureReviewGrant(action, providers).pipe(Effect.provide(Services)),
  );
  if (exit._tag === "Success") {
    if (exit.value) {
      console.log(
        "Paste this review credential into your local Semality review page. It grants access to the selected mailboxes.",
      );
      console.log(exit.value);
    } else console.log("Local review access revoked.");
  } else {
    const error = Cause.squash(exit.cause);
    console.error(
      error instanceof GatewayError
        ? error.code
        : "Could not configure local review access.",
    );
    process.exitCode = 1;
  }
}
