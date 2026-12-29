import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { Effect, Layer, ManagedRuntime } from "effect";
import { Classifier } from "../src/classifier.ts";
import { processClassification } from "../src/classification-worker.ts";
import { processIndexedAttention } from "../src/attention-worker.ts";
import { mailboxRedactionEnabled, sanitizeMailbox } from "../src/mail-privacy.ts";
import { localId } from "../src/mail-projection.ts";
import { connectMailbox, MailSource, syncMailbox } from "../src/mailbox-sync.ts";
import { getReviewCards } from "../src/message.ts";
import { configureReviewGrant } from "../src/review-grant.ts";
import { activeRequest } from "../src/review/conversation.js";
import { mailboxCases } from "../test/fixtures/category-coverage.ts";
import { openEmbeddedDemo } from "./embedded-db.ts";

// Only these synthetic messages can reach the configured inference endpoints.
async function predict() {
  assert.ok(await Effect.runPromise(mailboxRedactionEnabled), "The benchmark requires redaction");
  const key = randomBytes(32);
  process.env.OWNER_TENANT_ID = randomUUID();
  process.env.OWNER_TOKEN = process.env.DEMO_TOKEN = randomBytes(32).toString("hex");
  process.env.OAUTH_STORAGE_KEY = key.toString("hex");
  process.env.CONTENT_KEY = randomBytes(32).toString("hex");
  const { db, services } = await openEmbeddedDemo();
  const runtime = ManagedRuntime.make(Layer.merge(services, Classifier.layer));
  const providers = ["gmail", "hotmail"] as const;
  const source = MailSource.of({
    authorize: () => Effect.succeed("fixture-refresh"),
    refresh: () => Effect.succeed({ accessToken: "fixture", refreshToken: undefined }),
    listFolders: () => Effect.succeed([{ id: "INBOX", name: "Inbox" }]),
    sanitize: sanitizeMailbox,
    readPage: provider => Effect.succeed({
      complete: true, cursor: "end",
      changes: mailboxCases.filter(row => row.provider === provider).map(row => ({
        kind: "upsert" as const, id: String(row.case), thread: String(row.case),
        subject: row.subject, body: row.body, names: [], folderIds: ["INBOX"],
        isRead: row.case % 4 < 2, receivedAt: new Date(Date.UTC(2026, 10, 1, 9, row.case)).toISOString(),
      })),
    }),
  });
  try {
    await db.exec("SET ROLE gateway_writer");
    const refs = new Map<string, { accountId: string; messageId: string; case: number; provider: string }>();
    for (const provider of providers) {
      const accountId = await runtime.runPromise(connectMailbox(provider, undefined, ["INBOX"], null, "indexed")
        .pipe(Effect.provideService(MailSource, source)));
      await runtime.runPromise(syncMailbox(provider).pipe(Effect.provideService(MailSource, source)));
      for (const row of mailboxCases.filter(r => r.provider === provider)) {
        const messageId = localId(key, accountId, "message", String(row.case));
        refs.set(messageId, { accountId, messageId, case: row.case, provider });
      }
    }
    const token = await runtime.runPromise(configureReviewGrant("issue", providers));
    assert.ok(token);
    for (const job of [processClassification(), processIndexedAttention]) {
      for (const _ of mailboxCases) assert.equal(await runtime.runPromise(job), "classified");
      assert.equal(await runtime.runPromise(job), "idle");
    }
    const fallback = await db.query("SELECT 1 FROM messages WHERE category_source='regex-fallback' LIMIT 1");
    assert.equal(fallback.rows.length, 0, "The configured model must be available");
    await db.exec("RESET ROLE; SET ROLE gateway_api");
    const cards = await runtime.runPromise(getReviewCards(token,
      Array.from(refs.values(), ({ accountId, messageId }) => ({ accountId, messageId }))));
    assert.equal(cards.length, mailboxCases.length);
    return cards.map(card => {
      const source = refs.get(card.messageId);
      assert.ok(source && source.accountId === card.accountId);
      assert.ok(card.review.model && card.review.passage && !card.review.assessmentPending && !card.review.missingVerdict,
        "Incomplete attention assessment for case " + source.case);
      return { case: source.case, provider: source.provider, categories: card.categories,
        attention: activeRequest(card.review.kind) ? "attention" :
          card.review.kind === "uncertain" ? "uncertain" : "information" };
    }).sort((a, b) => a.case - b.case);
  } finally {
    await runtime.dispose();
    await db.close();
  }
}

const [mode, extra] = process.argv.slice(2);
if (extra !== undefined || (mode !== "--reference" && mode !== "--predict"))
  throw Error("Choose --reference or --predict");
console.log(JSON.stringify(mode === "--reference"
  ? mailboxCases.map(row => ({ case: row.case, provider: row.provider, categories: row.include, attention: row.attention }))
  : await predict()));
