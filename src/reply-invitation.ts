export const directRequest = /\b(?:please|you (?:must|need to)|can you|could you|(?:pay|submit|return|send|confirm|sign|respond|upload) (?:by|before|today|tomorrow))\b|^\s*(?:pay|submit|return|send|confirm|sign|upload|review|approve|choose|complete|provide)\s+(?:a|an|the|your|this|these|our)\s+\S/i;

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
