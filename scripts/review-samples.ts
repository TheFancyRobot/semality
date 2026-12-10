import { randomUUID } from "node:crypto";

const coverThread = randomUUID();
export const reviewSamples: [string, string, number, boolean, string?][] = [
  [
    "Field guide cover approval",
    "The print studio has reserved a slot for the first edition.\n\nCould you approve the cover direction by tomorrow so we can release the files to print?\n\nThe revised version uses the wider margin we discussed.",
    1,
    true,
    coverThread,
  ],
  [
    "Workshop run of show",
    "The updated agenda includes a longer hands-on session.\n\nCould you share the final run of show by Thursday? I’d like to give the facilitators a full day to prepare.",
    4,
    false,
  ],
  [
    "A direction for the autumn series",
    "Both routes are within budget.\n\nWhich option would you choose for the autumn series? Could you choose between the studio interviews and the field visits?",
    7,
    true,
  ],
  [
    "Two dates for the studio visit",
    "We have Thursday afternoon or Friday morning open.\n\nCould you let me know which studio visit works for you?",
    23,
    false,
  ],
  [
    "Photography handoff",
    "Copying you for visibility as we wrap the shoot.\n\nCould someone take the lead on selecting the final photographs?",
    31,
    true,
  ],
  [
    "Proofs for the welcome booklet",
    "The first proofs are ready.\n\nPlease review the captions and share any corrections before we send them to the printer.",
    45,
    true,
  ],
  [
    "First proofs for the field guide",
    "For reference, the first cover proof has a wider margin around the title. No action needed on this version.",
    68,
    true,
    coverThread,
  ],
  [
    "Field journal delivery receipt",
    "Your delivery receipt is ready. No reply needed.",
    92,
    false,
  ],
];
