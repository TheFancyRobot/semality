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
