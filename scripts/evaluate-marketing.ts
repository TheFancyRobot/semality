// Fictional mail. Score marketing detection independently of attention routing.
import { Effect } from "effect";
import { reviewCategories } from "../src/regex-rules.ts";
import { assessActionItem } from "../src/attention.ts";

const cases = [
  ["winter sale", "Winter lab pricing", "Pick a panel. Our seasonal prices end Friday.", true, "information"],
  ["catalog", "The weekend edit", "Linen shirting, canvas trousers, leather slides. Explore the collection.", true, "information"],
  ["launch", "Meet our newest shade", "Introducing Blue Hour. Discover the spring collection in store.", true, "information"],
  ["event", "A seat for you", "Join our product demo next Thursday. Grab a free ticket.", true, "information"],
  ["upgrade", "More room to create", "Unlock the Pro plan and get twice the storage. Explore plans.", true, "information"],
  ["reengagement", "We saved your picks", "Your favorites are waiting in your cart. Come back and finish shopping.", true, "information"],
  ["cold pitch", "A thought for your team", "We help agencies with payroll. Would you be open to a demo of our service?", true, "information"],
  ["campaign question", "Which style is yours?", "Tap your favorite look to shop the new arrivals.", true, "information"],
  ["long catalog", "The winter collection", "Our seasonal collection is here. Shop these new arrivals.\n" + "Merino knit in three colours.\n".repeat(300), true, "information"],
  ["news", "What changed at city hall?", "Our daily briefing explains yesterday's council vote. Read the report. Unsubscribe.", false, "information"],
  ["receipt", "Payment received", "We received your payment of $42 for order 123. Your receipt is attached.", false, "information"],
  ["work", "Revised proof", "You are our final signer. Please approve the changes before print.", false, "attention"],
  ["appointment", "Your appointment on Monday", "Please confirm your booked appointment by tomorrow.", false, "attention"],
  ["security", "Your account is locked", "Please verify your identity to restore access to your account.", false, "attention"],
  ["invoice", "Invoice overdue", "We still need your payment on the attached past-due invoice. Manage email preferences.", false, "attention"],
  ["paid order with offer", "Address needed for order 123", "Your paid order is on hold. Please confirm the delivery address.\nMembers can also take 20% off a second order with code SPRING.", true, "attention"],
] as const;
let hits = 0, filterHits = 0, falseMarketing = 0, falseFilter = 0, routing = 0;
for (const [id, subject, body, expected, queue] of cases) {
  const review = await Effect.runPromise(assessActionItem({ subject, body }));
  const predicted = review.kind === "optional_reply" ? "information" : ["information", "uncertain"].includes(review.kind) ? review.kind : "attention";
  const marketing = review.promotion === true;
  const filtered = marketing || reviewCategories({ subject, body }).includes("promotion");
  if (filtered && expected) filterHits++;
  if (filtered && !expected) falseFilter++;
  if (marketing && expected) hits++;
  if (marketing && !expected) falseMarketing++;
  if (queue === predicted) routing++;
  console.log(JSON.stringify({ id, expected, marketing, filtered, queue, predicted }));
}
console.log(JSON.stringify({
  hits, filterHits, falseFilter, positives: cases.filter(c => c[3]).length,
  falseMarketing, routing, total: cases.length,
}));
