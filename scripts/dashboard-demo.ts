import {
  randomBytes,
  randomUUID,
  createHmac,
  timingSafeEqual,
} from "node:crypto";
import { pathToFileURL } from "node:url";
import { ConfigProvider, Effect, Layer, ManagedRuntime } from "effect";
import { gateway } from "../src/http.ts";
import { localId } from "../src/mail-projection.ts";
import {
  MailSource,
  connectMailbox,
  mailboxStatus,
  syncMailbox,
} from "../src/mailbox-sync.ts";
import {
  createWorkspace,
  listen,
  makeRunner,
  ownerConfig,
  portOf,
} from "../src/workspace/server.ts";
import {
  grantReview,
  initialize,
  runTask,
  saveHook,
  saveTask,
  saveSettings,
} from "../src/workspace/store.ts";
import {
  signedRequest,
  type DeliveryRequest,
} from "../src/workspace/webhooks.ts";
import { MailboxError } from "../src/providers/mailbox.ts";
import { openEmbeddedDemo } from "./embedded-db.ts";
import { reviewSamples } from "./review-samples.ts";

export async function openDashboardDemo(
  port: number,
  options: { background?: boolean; fixtureAttention?: boolean; preview?: typeof import("../src/providers/mailbox.ts").readOriginalPreview; resumeImport?: Promise<void> } = {},
) {
  const config = {
    CONTENT_KEY: randomBytes(32).toString("hex"),
    OWNER_TOKEN: randomBytes(32).toString("hex"),
    OWNER_TENANT_ID: randomUUID(),
    OAUTH_STORAGE_KEY: randomBytes(32).toString("hex"),
  };
  const o = ownerConfig(config),
    asOf = new Date(),
    originals = new Map<string, { subject: string; body: string }>();
  const records = reviewSamples.map(
    ([subject, body, hours, isRead, thread], i) => ({
      kind: "upsert" as const,
      subject,
      body,
      id: String(i + 1),
      thread: thread ?? String(i + 1),
      receivedAt: new Date(+asOf - hours * 3600_000).toISOString(),
      isRead,
      names: [],
      folderIds: ["INBOX"],
    }),
  );
  const paused = new MailboxError({ code: "provider_unavailable" });
  let pauseOnce = !!options.resumeImport;
  const source = Layer.succeed(MailSource, {
    preview: options.preview ?? ((_provider,_token,_received,matches,selection,allowed,cutoff) => {
      const row = records.find(r => matches(r.id));
      if (!row || !allowed("INBOX") || (selection && !selection.includes("INBOX")) ||
          (cutoff !== null && Date.parse(row.receivedAt) < cutoff))
        return Effect.fail(new MailboxError({code:"not_found"}));
      return Effect.succeed({subject:row.subject,text:row.body,sender:"Sample sender",formatted:null,original:null});
    }),
    authorize: () => Effect.succeed(randomUUID()),
    gmailAddress: token => Effect.succeed(token + "@example.test"),
    refresh: (_, token) =>
      Effect.succeed({
        accessToken: token,
        refreshToken: undefined,
      }),
    listFolders: (_provider, _token, inboxOnly) =>
      Effect.succeed([
        { id: "INBOX", name: "Inbox" },
        ...inboxOnly ? [] : [{ id: "archive", name: "Archive" }],
      ]),
    readPage: (provider, _token, cursor) => {
      if (provider === "gmail" && options.resumeImport) {
        if (!cursor) return Effect.succeed({ changes: records.slice(0, 3), cursor: "partial", complete: false });
        if (cursor === "partial") return pauseOnce ? Effect.fail(paused)
          : Effect.succeed({ changes: records.slice(3), cursor: "sample-current", complete: true });
      }
      return Effect.succeed({ changes: provider === "gmail" && !cursor ? records : [], cursor: "sample-current", complete: true });
    },
    sanitize: (subject, body) => Effect.succeed({ subject, body }),
  });
  const { db, services } = await openEmbeddedDemo(options);
  const settings = ConfigProvider.layer(ConfigProvider.fromEnvRecord(config));
  const runtime = ManagedRuntime.make(
      Layer.merge(services, source).pipe(Layer.provideMerge(settings)),
    ),
    run = makeRunner(runtime, true);
  const api = gateway(runtime);
  // This receiver verifies the same wire signature as an external subscriber. No socket is opened.
  async function receive(input: DeliveryRequest) {
    const { body, headers } = signedRequest(input);
    const expected = createHmac("sha256", input.secret)
      .update(headers["semality-timestamp"] + "." + body)
      .digest("hex");
    return timingSafeEqual(
      Buffer.from("v1=" + expected),
      Buffer.from(headers["semality-signature"]),
    )
      ? 204
      : 401;
  }
  try {
    await db.exec("SET ROLE gateway_api");
    await run(initialize(o));
    await run(saveSettings(o, "workspace", { name: "Studio workspace" }));
    await run(
      saveSettings(o, "account", {
        name: "Studio owner",
        timezone: Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC",
      }),
    );
    await run(connectMailbox("gmail", undefined, ["INBOX"]));
    await run(grantReview(o, ["gmail"]));
    const task = await run(
      saveTask(o, {
        name: "Unread this week",
        provider: "gmail",
        read: "unread",
        days: 7,
        cadence: "daily",
        enabled: true,
      }),
    );
    await run(
      saveHook(o, {
        name: "Studio updates",
        url: "https://receiver.example.org/events",
        enabled: true,
      }),
    );
    await listen(api.server, 0);
    const app = createWorkspace(o, run, {
      gatewayPort: portOf(api.server),
      sample: { asOf: asOf.toISOString(), originals, send: receive },
    });
    await listen(app.server, port);
    if (options.background !== false) app.startJobs();
    let active: Promise<void> | undefined;
    let firstImport = true;
    const syncFixtures = async () => {
      for (const account of await run(mailboxStatus)) {
        if (account.provider === "gmail")
          for (const msg of records)
            originals.set(
              localId(o.key, account.account_id, "message", msg.id),
              msg,
            );
        if (account.sync_state === "pending") {
          // The embedded runner wraps each invocation in one transaction. Pause between runs so page one is visible.
          const sync = syncMailbox({ provider: account.provider, accountId: account.account_id });
          const result = await run(sync.pipe(Effect.catchIf(error => error === paused, () => Effect.succeed(null))));
          if (!result) {
            await options.resumeImport;
            pauseOnce = false;
            await run(sync);
          }
          if (firstImport && account.provider === "gmail") {
            firstImport = false;
            await run(runTask(o, task.id)).catch(() => {
              /* The sample task may have been removed before enrollment. */
            });
          }
        }
      }
    };
    const timer =
      options.background === false
        ? undefined
        : setInterval(() => {
            if (!active)
              active = syncFixtures()
                .catch(() =>
                  console.error("Fictional mailbox import could not finish."),
                )
                .finally(() => {
                  active = undefined;
                });
          }, 700);
    return {
      app,
      db,
      run,
      o,
      task,
      port: portOf(app.server),
      gatewayPort: portOf(api.server),
      close: async () => {
        clearInterval(timer);
        await active;
        await app.close();
        await api.close();
        await db.close();
      },
    };
  } catch (error) {
    if (api.server.listening) await api.close();
    else await runtime.dispose();
    await db.close();
    throw error;
  }
}
if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  const demo = await openDashboardDemo(Number(process.env.PORT ?? 3485));
  console.log(
    "Semality sample dashboard at http://127.0.0.1:" +
      demo.port +
      "/dashboard/",
  );
  const close = () => {
    void demo.close();
  };
  process.once("SIGINT", close);
  process.once("SIGTERM", close);
}
