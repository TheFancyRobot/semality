// Review display helpers and rule-based fixtures. Production triage runs in attention.ts.
import { messageSections } from "./conversation.js";

export const modelReviewVersion = 4;
export const kinds = {
  pending: { label: "Awaiting classification", icon: "inbox" },
  optional_reply: { label: "Optional reply", icon: "reply" },
  decision: { label: "Decision", icon: "list-checks" },
  reply: { label: "Reply requested", icon: "reply" },
  action: { label: "Action requested", icon: "list-todo" },
  uncertain: { label: "To review", icon: "circle-help" },
  information: { label: "No action needed", icon: "file-text" },
};

export function reviewWindow(now = new Date()) {
  const end = new Date(now);
  end.setSeconds(0, 0);
  const start = new Date(end);
  start.setHours(0, 0, 0, 0);
  start.setDate(start.getDate() - 6);
  return { start: start.toISOString(), end: end.toISOString() };
}

const request =
  /\bplease (?:review|send|confirm|approve|choose|share|reply|decide|let|check|provide|update|sign|complete|return|take|submit|prepare|forward|pay|verify|upload|reschedule)\b|\b(?:(?:need|awaiting) your (?:approval|decision|input|response|reply|feedback|signature|confirmation)|let me know|your (?:approval|decision|input) is needed)\b/i;
const directedQuestion =
  /\b(?:can|could|would|will) you (?:(?:please|kindly) \w+|(?:also |still )?(?:reply|respond|confirm|tell|explain|clarify|recommend|suggest|advise|let|check|review|send|approve|authorize|choose|decide|share|provide|update|sign|complete|return|take|submit|prepare|forward|pay|verify|upload|reschedule|attend|join|meet|help|bring|call|pick|book|edit|finish|handle|look (?:at|into)|make (?:it|time|the meeting)|be (?:available|able to)|like to meet))\b/i;
const decision =
  /\b(?:approv(?:e|al)|choose|decision|decide|which (?:option|direction)|sign.off)\b/i;
const action =
  /\b(?:send|share|prepare|complete|submit|return|sign|update|review|provide|pay|verify|upload|reschedule)\b/i;
const ambiguous =
  /\b(?:can someone|could someone|anyone (?:able|available)|who (?:can|will)|for visibility|not sure who|forwarded message|cc[’']?d|copying you)\b/i;
const informational =
  /\b(?:no (?:action|reply|response) (?:is )?(?:needed|required)|for (?:your )?(?:information|reference)|fyi|receipt|weekly digest|monthly update)\b/i;
const due =
  /\b(?:by|before|no later than)\s+(?:(?:the )?end of (?:the )?day|(?:this |next )?(?:monday|tuesday|wednesday|thursday|friday|saturday|sunday)|today|tomorrow|noon|midnight|(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sept?(?:ember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\s+\d{1,2}|\d{1,4}[-/]\d{1,2}(?:[-/]\d{1,4})?|\d{1,2}(?::\d{2})?\s*(?:am|pm))\b/i;
const resolved =
  /\b(?:no longer|already (?:resolved|approved|handled)|please (?:ignore|disregard)|no (?:action|reply|response) (?:is )?(?:needed|required))\b/i;
const automated =
  /\b(?:unsubscribe|manage your preferences|view (?:this |the )?email in your browser)\b/i;
const offersHelp =
  /^(?:please )?let me know if you (?:have (?:any )?questions|need (?:anything|help))\b/i;

const shopping =
  /\b(?:shop today|(?:shop|browse|discover|explore) (?:our|the) (?:new |latest )?(?:deals|collection|offers|arrivals)|(?:claim|redeem|unlock|grab) (?:your |this |the |an? )?(?:offer|discount|deal|savings|coupon|reward|gift)|(?:start|try|activate) (?:your |a |our )?free trial|(?:book|request|schedule) a (?:free )?(?:sales |product )?demo|download our free (?:guide|ebook)|register for our (?:free )?webinar|add to (?:your )?(?:cart|basket)|complete your purchase|buy now)\b/i;
// Both matchers use this vocabulary. All expressions here must compile in RE2.
export const offerLanguage = new RegExp([
  /\b\d{1,3}(?:[.,]\d+)?\s*%\s*(?:off|discount)\b/,
  /\bsave (?:up to )?(?:\d{1,3}(?:[.,]\d+)?\s*%|[$£€]\d+(?:\.\d{2})?\s+on\b)/,
  /\b(?:promo|coupon|discount) code\b|\bbuy one,? get one\b|\bfree shipping (?:on|with)\b/,
  /\b(?:limited[ -]time|exclusive|special|introductory|flash|sitewide|black friday|cyber (?:week|monday)) (?:offers?|deals?|sales?)\b/,
  /\b(?:click to shop|shop now|shop (?:(?:the|our) )?(?:[\w-]+ ){0,2}sale)\b/,
  shopping,
].map(pattern => pattern.source).join("|"), "i");
// These phrases also occur in ordinary mail. Use them only with a list footer.
const campaignTeaser = /\b(?:new arrivals|back in stock|early access|just dropped|selling fast|member[ -]exclusive|black friday|cyber (?:week|monday))\b/i;
const clauseBreak = /(?:\s*;\s*|,\s+(?:and\s+)?|\s+and\s+|\s+[–—]\s+)(?=(?:shop|save|browse|claim|redeem|unlock|use (?:promo|coupon) code|please|could you|can you)\b)/i;
const salesInvitation =
  /\b(?:would you like to|are you (?:ready|interested)|(?:can|could) you (?:guess|believe|resist)|(?:shop|browse|redeem)\b|choose (?:your|a) (?:bundle|plan|package)|(?:book|order|buy|try) (?:a|your first)\b)/i;
// A real obligation can arrive with a coupon or in Gmail's Promotions tab.
// Require evidence of an existing transaction or work deliverable for a generic
// "please" in a sales-led email to override that context.
const concreteRequest = [
  /\b(?:(?:can|could|would|will) you(?: please)?|please) (?:approve|authorize|sign off on)\b|\b(?:need|awaiting) your (?:approval|signature)\b/i,
  /\b(?:confirm|reschedule|cancel|attend)\s+(?:(?:your|our|the|existing|scheduled|upcoming|lab|test)\s+){1,4}(?:appointment|booking|reservation|meeting)\b/i,
  /\b(?:pay|settle|review|check|dispute)\b[^.!?\n]{0,45}\b(?:invoice|balance due|charge on your account)\b/i,
  /\b(?:verify|secure|recover) your (?:identity|account)\b/i,
  /\b(?:approve|review|sign|send|share|submit|upload|complete|confirm|return|update|choose)\b[^.!?\n]{0,65}\b(?:budget|agreement|contract|proposal|estimate|draft|proof|cover|artwork|campaign copy|purchase order|agenda|report|intake form|consent form|timesheet|deliverable)\b/i,
  /\b(?:send|share|forward) (?:me|us) (?:your |the |those )?(?:notes|figures|numbers|breakdown)\b/i,
];
const isConcrete = line => concreteRequest.some(pattern => pattern.test(line));
const transactionalSubject =
  /\b(?:receipt|(?:your|upcoming|scheduled) (?:appointment|booking|reservation)|(?:appointment|order|booking|reservation|invoice) (?:confirmation|reminder))\b/i;
const editorial = /\b(?:newsletters?|daily briefing|top stories|read (?:the |this )(?:full |rest of the )?(?:story|article)|continue reading|support our (?:reporting|journalism)|forwarded this email)\b/i;
const audienceInvitation = /\b(?:chip in|donate|help us (?:reach|hit|meet) our (?:goal|target)|take (?:our|this) poll|cast your vote|share (?:this|the) (?:story|article|newsletter) with (?:your friends|your network)|(?:reply|respond) with your (?:thoughts|opinion)|tell us what you think|let us know what you think|we need your support)\b/i;
const personalContext = /\b(?:for me|to me|with me|our (?:meeting|call|interview)|the attached (?:file|document|form))\b/i;
const audienceAsk = /\b(?:(?:will|would|can|could) you (?:please )?|please )(?:help|join|share|forward|take part)\b/i;
function isRequest(line) {
  const author = line.replace(/“[^”]*”|"[^"]*"/g, " ");
  const personalAsk = /\b(?:can|could|would|will) you\b/i.test(author) && personalContext.test(author);
  return (request.test(author) || directedQuestion.test(author) || personalAsk) &&
    !offersHelp.test(author) && !automated.test(author);
}
const assessmentVersion = 3;

export function assess(source) {
  if (source.review) {
    const saved = source.review;
    if (saved.version >= assessmentVersion) return saved;
    // Earlier private records contain just the subject and the cited passage.
    // Recheck the cited evidence. It can disprove a reply label even when the
    // original message is no longer available.
    const checked = assess({
      subject: source.subject,
      body: saved.field === "Subject" ? "" : saved.passage,
    });
    const incompletePassage = saved.clipped && !/[.!?]$/.test(saved.passage);
    if (saved.kind === "reply" && !incompletePassage && !checked.promotion) {
      const unsupported = checked.kind === "uncertain" &&
        !isRequest(saved.passage) && !isRequest(source.subject || "");
      if (checked.kind === "information" || unsupported)
        return { ...checked, clipped: saved.clipped || checked.clipped };
    }
    if (
      saved.version >= 2 ||
      !checked.promotion ||
      (incompletePassage && !offerLanguage.test(saved.passage) && !salesInvitation.test(saved.passage))
    )
      return saved;
    return { ...checked, clipped: saved.clipped || checked.clipped };
  }
  const text = source.body || "";
  const sections = messageSections(text);
  if (!sections) return {kind:"uncertain", field:"Message", passage:"", deadline:"", clipped:true,
    hint:"Too many quoted sections to assess this message."};
  const unquoted = sections.filter(s => !s.quoted).map(s => s.text).join("\n");
  const clipped = unquoted.length > 16000;
  const scanned = unquoted.slice(0, 16000);
  const excerpts = (scanned.match(/[^\n.!?]+(?:[.!?]+(?=\s|$)|(?=\n|$))|[^\n]+/g) ?? [])
    .flatMap(line => line.split(clauseBreak))
    .map((line) => line.trim())
    .filter(Boolean);
  const subject = source.subject || "";
  const listFooter = automated.test(scanned);
  const editorialPassage = excerpts.find(line => editorial.test(line));
  const audiencePassage = excerpts.find(line => audienceInvitation.test(line));
  const bulletin = editorial.test(subject) || Boolean(editorialPassage || (listFooter && audiencePassage));
  const isOffer = line => offerLanguage.test(line) || (listFooter && campaignTeaser.test(line));
  const subjectOffer = isOffer(subject);
  const firstOffer = excerpts.findIndex(isOffer);
  const leadingOffer = subjectOffer || source.providerPromotion === true;
  const commercial = leadingOffer || firstOffer >= 0;
  const receiptOrConfirmation = transactionalSubject.test(subject) && !subjectOffer;
  // A signature or footer can advertise a sale beneath a genuine request.
  // Consider the subject as a fallback after the author's own sentences.
  const direct = [...excerpts, subject].filter((line, index) => {
    if (!isRequest(line)) return false;
    if (bulletin && !isConcrete(line) && !personalContext.test(line)) {
      if (audienceInvitation.test(line) || (listFooter && audienceAsk.test(line))) return false;
    }
    if (!commercial || (isConcrete(line) && !shopping.test(line))) return true;
    if (isOffer(line) || salesInvitation.test(line)) return false;
    return (
      receiptOrConfirmation ||
      (!leadingOffer && (index < firstOffer || index === excerpts.length))
    );
  });
  const evidence = direct.find((line) => due.test(line)) ?? direct[0];
  const timings = new Set(
    direct.flatMap((line) =>
      Array.from(line.matchAll(new RegExp(due.source, "gi")), (match) =>
        match[0].toLowerCase(),
      ),
    ),
  );
  const uncertain = excerpts.find((line) => ambiguous.test(line));
  const cancel = excerpts.find((line) => resolved.test(line));
  const info = excerpts.find((line) => informational.test(line));
  const question = excerpts.find(
    (line) => line.endsWith("?") && !automated.test(line),
  );
  let kind,
    passage,
    hint = "Check whether this message asks you to act.";
  if (commercial && !evidence && !receiptOrConfirmation && !(uncertain && isConcrete(uncertain))) {
    const passage = subjectOffer ? subject : excerpts[firstOffer] || excerpts[0] || subject;
    return {
      version: assessmentVersion,
      kind: "information",
      promotion: true,
      passage,
      field: subjectOffer || !excerpts.length ? "Subject" : "Message",
      hint: "This message promotes an offer.",
      deadline: "",
      clipped,
    };
  } else if (bulletin && !evidence && !uncertain) {
    kind = "information";
    passage = editorialPassage ?? audiencePassage ?? subject;
    hint = "This is a news or reader update.";
  } else if (
    uncertain ||
    timings.size > 1 ||
    (cancel && evidence) ||
    (!unquoted && sections.length > 0)
  ) {
    kind = "uncertain";
    passage = uncertain ?? cancel ?? evidence;
    if (timings.size > 1)
      hint = "The requests mention different times. Check the full message.";
    else if (uncertain) hint = "Check who owns the next step.";
    else if (cancel)
      hint = "This request may have been withdrawn. Check the full message.";
  } else if (evidence) {
    kind = decision.test(evidence)
      ? "decision"
      : action.test(evidence)
        ? "action"
        : "reply";
    passage = evidence;
  } else if (
    info ||
    cancel ||
    ((informational.test(subject) || receiptOrConfirmation) && !question)
  ) {
    kind = "information";
    passage = info ?? cancel;
  } else {
    kind = "uncertain";
    passage = question;
  }
  passage ||= excerpts[0] || source.subject || "";
  const deadline =
    evidence && kind !== "uncertain" ? (due.exec(evidence)?.[0] ?? "") : "";
  return {
    version: assessmentVersion,
    kind,
    passage,
    hint,
    field: !excerpts.length || (passage === subject && !excerpts.includes(passage)) ? "Subject" : "Message",
    deadline,
    clipped,
  };
}
export function priority(item) {
  if (item.deadline) return 0;
  return { decision: 1, action: 2, reply: 2, optional_reply: 3, uncertain: 4, information: 5, pending: 6 }[
    item.kind
  ];
}
export function starterDraft(item) {
  const approval =
    /\bapprove (.{1,90}?)(?=\s+(?:by|before|so that|so we)\b|[.!?]|$)/i.exec(
      item.passage,
    );
  if (item.kind === "decision" && approval)
    return (
      "Thanks for sending this over. I’ll review " +
      approval[1] +
      " before confirming approval."
    );
  switch (item.kind) {
    case "decision":
      return "Thanks for sending this over. I’ll review the details before confirming a decision.";
    case "action":
      return "Thanks for flagging this. I’ll check what’s needed and follow up with an update.";
    case "reply":
      return "Thanks for checking in. I’ll look into this and get back to you.";
    case "uncertain":
      return "Thanks for sharing this. Could you clarify what you need from me?";
    default:
      return "Thanks for the update.";
  }
}

export function literalDeadline(passage) {
  return due.exec(passage)?.[0] ?? "";
}
