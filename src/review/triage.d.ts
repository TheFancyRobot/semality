export const modelReviewVersion: 4;
export interface ReviewAssessment {
  copyFingerprint?: string;
  headline?: string;
  condition?: string;
  optionalGoal?: string;
  kind: "optional_reply" | "decision" | "reply" | "action" | "uncertain" | "information";
  version?: number;
  model?: string;
  assessmentPending?: true;
  missingVerdict?: true;
  promotion?: true;
  primaryPromotion?: true;
  marketingPending?: true;
  passage: string;
  hint: string;
  field: string;
  deadline: string;
  clipped: boolean;
  inputLimit?: "source" | "provider";
}
export const offerLanguage: RegExp;
export function assess(source: {
  subject: string;
  body?: string;
  providerPromotion?: boolean;
  review?: ReviewAssessment;
}): ReviewAssessment;
export function literalDeadline(passage: string): string;
