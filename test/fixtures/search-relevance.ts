import type { SyntheticMessage } from "../../src/demo.ts";

// Synthetic mailbox v1. Numeric suffixes make relevance judgments easy to review.
const rows: [string, string][] = [
  [
    "Workshop receipt",
    "Purchased a chainring, rear cassette and derailleur for the touring bicycle.",
  ],
  [
    "Replacement brakes",
    "Order confirmed for disc brake pads and road bike tires.",
  ],
  [
    "Annual policy documents",
    "Your home insurance coverage expires next month. Renew to keep the dwelling insured.",
  ],
  [
    "Policy renewal notice",
    "Choose a new deductible before renewing your homeowners coverage.",
  ],
  [
    "Flight reservation",
    "Your boarding pass for the overnight flight is ready. Carry-on luggage is included.",
  ],
  [
    "Rail itinerary",
    "Collect your train tickets before departure from the central station.",
  ],
  [
    "Dental visit confirmation",
    "Your teeth cleaning is booked for Tuesday. The dentist will review the x-rays.",
  ],
  [
    "Calendar update",
    "The project kickoff moved to Wednesday. Bring the design sketches.",
  ],
  [
    "Parcel tracking",
    "Your shipment is delayed at the distribution center. Expected delivery is Friday.",
  ],
  [
    "Refund completed",
    "We credited the returned espresso machine purchase to your original payment method.",
  ],
  [
    "Electricity statement",
    "The power bill for March is due on the fifteenth. Meter readings are attached.",
  ],
  [
    "New software release",
    "This version fixes a crash in the parser and adds tests for invalid syntax.",
  ],
  ["Newsletter", "Six recipes for summer tomato salads and homemade pasta."],
  [
    "Workshop supplies",
    "A box of paper napkins and reusable plates for the team dinner.",
  ],
  [
    "Private workshop receipt",
    "Chainring and derailleur for the touring bicycle. This receipt belongs to a private collection.",
  ],
];
const id = (n: number) =>
  "b79002af-a718-42fb-a65b-" + String(n).padStart(12, "0");
export const messages: SyntheticMessage[] = rows.map(([subject, body], i) => ({
  id: id(i + 1),
  approved: i !== 14,
  subject,
  body,
  thread: id(i + 1),
  receivedAt: i === 1 ? "2023-04-06T12:00:00Z" : "2024-09-15T12:00:00Z",
}));
const year2024 = { start: "2024-01-01T00:00:00Z", end: "2025-01-01T00:00:00Z" };
export const cases = [
  {
    name: "bike-components",
    query: "replacement parts for my bicycle",
    relevant: [1, 2],
  },
  {
    name: "insurance",
    query: "extending the protection on my house",
    relevant: [3, 4],
  },
  {
    name: "air-travel",
    query: "documents for getting on an airplane",
    relevant: [5],
  },
  {
    name: "dentist",
    query: "appointment to have my teeth cleaned",
    relevant: [7],
  },
  {
    name: "delivery",
    query: "package that has not arrived on time",
    relevant: [9],
  },
  {
    name: "refund",
    query: "money back for a returned appliance",
    relevant: [10],
  },
  { name: "energy", query: "when do I need to pay for power", relevant: [11] },
  { name: "identifier-phrase", query: '"parser" "syntax"', relevant: [12] },
  { name: "deductible", query: "deductible", relevant: [4] },
  { name: "meter-readings", query: '"meter readings"', relevant: [11] },
  { name: "lexical", query: "derailleur", relevant: [1] },
  {
    name: "date-scope",
    query: "bicycle parts",
    relevant: [1],
    receivedRange: year2024,
  },
].map((c) => ({ ...c, relevant: c.relevant.map(id) }));
export const privateMessage = id(15);
export const earlierMessage = id(2);

// V2 pairs each judgment with different wording on the second provider.
// Both accounts use the same upstream identifiers to exercise local scoping.
const outlook: [string, string][] = [
  ["Workshop order", "Your derailleur and spare bicycle pedals are on the way."],
  ["Order confirmation", "Thanks for buying replacement bike parts, a front wheel and two inner tubes."],
  ["Homeowners policy", "Extend your house insurance by signing the renewal form this week."],
  ["Re: Homeowners policy", "To keep coverage on the house, select the deductible for next year."],
  ["Airport check-in", "Bring your passport and boarding pass to the gate for your flight."],
  ["Station change", "The express train departs from platform four. Show your rail ticket at the barrier."],
  ["Dental appointment", "Our hygienist will clean your teeth on Thursday morning."],
  ["Planning meeting", "Please upload the building plans for our Friday kickoff."],
  ["Delivery update", "Your parcel is running late. We now expect the courier to arrive tomorrow."],
  ["Refund issued", "The money for the returned blender is back on your card."],
  ["Utility bill", "Your electricity payment is due next Friday. Check the meter readings below."],
  ["Developer notes", "The updated parser reports a syntax error on the correct line."],
  ["Cooking club", "This month we are making fresh noodles and tomato sauce."],
  ["Workshop agenda", "First aid training and lunch in the main hall."],
  ["Private workshop order", "Your bicycle derailleur is ready for collection in the restricted account."],
];
// Similar subjects with different outcomes or intent. Some are correct for
// another query, so rewarding every match to the topic would overstate quality.
const nearby: [string, string, string][] = [
  ["Delivery complete", "Your package arrived on time. Signed for at the front desk.", "Our courier delivered your package on time. A neighbor signed for it."],
  ["Return refused", "We rejected your appliance return. No refund will be issued.", "Your request for a refund on the appliance was denied. There is no credit."],
  ["Electricity tips", "How to pay less for power. Five ways to reduce usage.", "Cut your power consumption and save money on your electricity bill."],
  ["Dental newsletter", "How often should you have your teeth cleaned? Read the latest advice.", "Our monthly newsletter covers how to clean your teeth at home."],
  ["Travel guide", "What documents do children need for getting on an airplane?", "Travel tips for families flying with young children this summer."],
  ["House maintenance", "Try these ideas for protecting your house against frost this winter.", "Weatherproofing the roof can extend the life of your home."],
  ["Parts in stock", "Replacement parts for your washing machine are ready.", "Thank you for asking about replacement parts for kitchen appliances."],
  ["Software update", "We fixed a parser bug. Your files are safe.", "The patch improves the speed of the parser."],
];
const corpus = (provider: "gmail" | "hotmail") => [
  ...(provider === "gmail" ? rows : outlook),
  ...nearby.map(([subject, gmail, hotmail]) => [subject, provider === "gmail" ? gmail : hotmail]),
].map(([subject, body], i) => ({
  id: id(i + 1), subject, body, receivedAt: messages[i]?.receivedAt ?? "2024-10-10T08:00:00Z",
}));
export const mailboxes = { gmail: corpus("gmail"), hotmail: corpus("hotmail") };
export const orders = [id(1), id(2), privateMessage];
export const policyThread = [id(3), id(4)];
export const scopedCases = [
  ...cases,
  { name: "on-time", query: "package delivered on schedule", relevant: [id(16)] },
  { name: "refund-denied", query: "my request for a refund was turned down", relevant: [id(17)] },
  { name: "conservation", query: "tips for reducing power usage", relevant: [id(18)] },
  { name: "category", query: "workshop OR order", categories: ["order"], relevant: orders.slice(0, 2) },
  { name: "thread", query: "policy OR coverage", groupBy: "thread" as const, relevant: policyThread.slice(0, 1) },
];
