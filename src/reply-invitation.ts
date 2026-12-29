export const directRequest = /\b(?:please|you (?:must|need to)|(?:can|could|will|would) you|(?:pay|submit|return|send|confirm|sign|respond|upload) (?:by|before|today|tomorrow))\b|^\s*(?:pay|submit|return|send|confirm|sign|upload|review|approve|choose|complete|provide)\s+(?:a|an|the|your|this|these|our)\s+\S/i;

const volunteer = /\b(?:(?:can|could|would|will) (?:someone|somebody|anyone|anybody|(?:any|either|one) of you)|(?<!each )(?<!every )(?:one|either|any) of you|one of us (?:must|should|needs? to|has to|will have to))\b/i;

export function hasGroupRequest(text: string) {
  return volunteer.test(text.replace(/[ \t]+/g, " "));
}

// Separate an explicit change of assignee without splitting “check whether one of you…”.
export function requestClauses(text: string) {
  return text.replace(/[ \t]+/g, " ").split(
    /\n+|(?<=[.!?;]) +|(?: (?:and|but) |(?<=,) )(?=(?:please|you (?:must|need to)|(?:can|could|will|would) (?:you|someone|anyone)|(?:one|either|any) of (?:you|us))\b)/i,
  );
}

// “Can you check whether one of you got the file?” assigns the check to the reader.
export function groupOnly(text: string) {
  if (!hasGroupRequest(text)) return false;
  return !requestClauses(text).some(sentence => {
    const group = sentence.search(volunteer);
    if (group < 0) return directRequest.test(sentence);
    return /\b(?:you (?:must|need to)|(?:can|could|will|would) you|please (?:confirm|check|clarify|verify|find out|tell|let))\b/i.test(sentence.slice(0, group));
  });
}

// Validate the reader's cited words, independently of its generated headline.
// A portal button or a link to manage alerts cannot substantiate a reply.
export function invitesResponse(passage: string) {
  const text = passage.replace(/https?:\/\/\S+/gi, " ").replace(/[^\S\n]+/gu, " ");
  return text.split(/[.!?\n]+/u).some(fragment => {
    const sentence = fragment.trim();
    if (/\b(?:do not|don't|don’t|cannot|unable to) (?:please )?(?:reply|respond)|\bno[- ]reply\b|\b(?:if you have|for) (?:any )?questions\b/i.test(sentence)) return false;
    return /(?:^|[,;:]\s*|\b(?:please|just|simply|can|could|may|welcome to|feel free to|and)\s+)(?:reply|respond|write back|get back to (?:me|us)|let (?:me|us) know|email (?:me|us)|call (?:me|us|our team)|send (?:me|us)|reach out)\b/i.test(sentence) ||
      /\b(?:would you (?:like (?:me|us) to|be (?:interested|open) (?:in|to))|are you (?:interested in|available for)|what do you think (?:about|of))\b/i.test(sentence);
  });
}
