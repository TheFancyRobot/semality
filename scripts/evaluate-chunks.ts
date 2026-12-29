// Compare ranking methods on identical passages using the production splitter and pooling.
import { fixture } from "../src/demo.ts";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { Effect, ManagedRuntime } from "effect";
import { Content, embedInParts, failure } from "../src/services.ts";

const messages = {
  "Bike order": [
    "Your touring bicycle parts are ready for collection. The steel chainring, touring pedals and bottle cage are packed together. Bring the order number to the workshop counter and we can help check the fit.",
    "The spare mounting bolts are included. Use a torque wrench when attaching the cage, then check for clearance before riding. The workshop opens on Saturday for collections and mechanical adjustments.",
    "We credited the duplicate charge back to your card yesterday.",
  ],
  "Return policy": [
    "If you need a refund for an online purchase, first request a return label from customer service. You can check the refund policy on the receipts page before deciding whether to return your item.",
    "Eligible refunds go back to the original payment method after inspection. This is a general policy update for shoppers. Your next order confirmation will include a link to these return instructions.",
  ],
  "Train booking": [
    "Your overnight rail booking is confirmed. The sleeper coach has two lower berths, space for luggage and a quiet compartment. The conductor can scan the reservation from your phone at the platform.",
    "Breakfast is served in the dining carriage. Your rail fare covers the overnight journey and morning meal. Retain the confirmation until you have reached the final station and collected your bags.",
    "The departure has moved forward by two hours. Please arrive early.",
  ],
  "Station guide": [
    "Train departure times appear on the board in the main concourse. Check the timetable for schedule changes before walking to the platform. Allow extra time to find the correct carriage.",
    "This guide explains the station layout and when to arrive for the train. The ticket office and luggage lockers are next to the information desk across from the departure screens.",
  ],
  "Software release": [
    "The new reporting service has passed integration testing. The deployment includes query performance improvements, an updated dashboard and clearer logs for failed background tasks.",
    "After deployment the engineering team will review error rates and compare dashboard latency with the previous release. A rollback build is ready if the reporting service becomes unstable.",
    "Please reply by Thursday with approval to proceed.",
  ],
  "Team calendar": [
    "The engineering calendar now includes the regular Thursday review meeting. Agenda items include release approvals, requests for comment and decisions about the next planning cycle.",
    "You can view the approval deadlines and meeting notes on the team calendar. This message is the monthly schedule for the whole department.",
  ],
};
const cases: [string, keyof typeof messages][] = [
  ["Which purchase was I actually reimbursed for?", "Bike order"],
  ["Which trip do I have to leave earlier for?", "Train booking"],
  ["Who needs my go-ahead before Thursday?", "Software release"],
  ["Where do I pick up my touring bike components?", "Bike order"],
  ["What is included with my sleeper train reservation?", "Train booking"],
  ["Which deployment improves reporting performance?", "Software release"],
];
const unit = (v: readonly number[]) => {
  const norm = Math.hypot(...v);
  return v.map((n) => n / norm);
};
const similarity = (a: readonly number[], b: readonly number[]) =>
  a.reduce((sum, n, i) => sum + n * b[i], 0);

// A fixed limit makes every synthetic email exercise the overlength path across models.
const limit = 180;
process.env.CONTENT_KEY = randomBytes(32).toString("hex");
const runtime = ManagedRuntime.make(Content.layer);
try {
  const content = await runtime.runPromise(Content);
  const embed = (text: string, purpose: "document" | "query" = "document") =>
    content
      .embed(text, purpose, fixture.tenant)
      .pipe(Effect.map((json): number[] => JSON.parse(json)));
  const corpus = [];
  for (const [name, paragraphs] of Object.entries(messages)) {
    const text = paragraphs.join("\n\n");
    assert.ok(text.length > limit);
    const passages: number[][] = [];
    const pooled = await runtime.runPromise(
      embedInParts(
        text,
        (part) => {
          if (part.length > limit)
            return Effect.fail(failure(413, "embedding_input_too_long"));
          return embed(part).pipe(
            Effect.tap((vector) =>
              Effect.sync(() => {
                passages.push(unit(vector));
              }),
            ),
          );
        },
        content.dimensions,
      ),
    );
    corpus.push({ name, pooled, passages });
  }
  console.log(
    content.model +
      " | " +
      corpus.length +
      " synthetic emails | simulated " +
      limit +
      "-character input limit",
  );
  const rows = [];
  for (const [index, [query, expected]] of cases.entries()) {
    const q = unit(await runtime.runPromise(embed(query, "query")));
    const scores = corpus.map((doc) => ({
      name: doc.name,
      pooled: similarity(q, doc.pooled),
      passage: Math.max(...doc.passages.map((v) => similarity(q, v))),
    }));
    const rank = (field: "pooled" | "passage") =>
      scores
        .toSorted((a, b) => b[field] - a[field] || a.name.localeCompare(b.name))
        .findIndex((hit) => hit.name === expected) + 1;
    rows.push({
      case: index + 1,
      "averaged rank": rank("pooled"),
      "best passage rank": rank("passage"),
    });
  }
  console.table(rows);
  console.log("1 means the expected email ranked first. Lower is better.");
} finally {
  await runtime.dispose();
}
