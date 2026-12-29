// Account-scoped provider thread identity. The message key is the fallback for older saved references.
export function conversationKey(ref) {
  return ref.accountId + "/" + (ref.threadId || ref.messageId);
}

// A flattened reply header still has a date and cannot span complete sentences.
const replyDate = /^\s*On\s+(?:\d{1,4}|today|yesterday|mon(?:day)?|tue(?:s(?:day)?)?|wed(?:nesday)?|thu(?:rs?(?:day)?)?|fri(?:day)?|sat(?:urday)?|sun(?:day)?|(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)\w*\.?\s+\d{1,2})\b/i;
// Initials, titles, a.m./p.m. and abbreviated dates can contain periods.
const sentenceEnd = /[!?](?=\s|$)|(?<!\b(?:[a-z]|dr|mr|mrs|ms|prof|mon|tues?|wed|thu(?:rs?)?|fri|sat|sun|jan|feb|mar|apr|jun|jul|aug|sept?|oct|nov|dec))\.(?=\s|$)/i;
// A name suffix can also end an authored sentence. Only exempt it at the end of the sender.
const senderSuffix = /\b(?:jr|sr|esq)\.(?:\s+(?:<[^<>\s]+>|\[EMAIL\]|[^<>\s@]+@[^<>\s@]+))?\s*$/i;

// Preserve inline answers between quote runs. Attribution headers sometimes wrap the sender onto a second line.
export function messageSections(text) {
  const lines = text.split(/(?<=\n)|(?<=\r)(?!\n)/);
  const sections = [];
  let start = 0, offset = 0, quoted = false;
  function flush() {
    const section = text.slice(start, offset).trim();
    if (section) sections.push({quoted, text: section});
    start = offset;
  }
  function append(next, line) {
    if (next !== quoted) flush();
    quoted = next;
    offset += line.length;
  }
  for (let i = 0; i < lines.length; i++) {
    if (sections.length >= 20_000) return null;
    const line = lines[i];
    if (/^\s*On\s/i.test(line)) {
      let end = i;
      while (end + 1 < lines.length && end < i + 3 && !/\bwrote:/i.test(lines[end]) &&
        lines[end+1].trim() && !/^\s*(?:On\s|>)/i.test(lines[end+1])) end++;
      const marker = /\bwrote:/i.exec(lines[end]);
      if (marker) {
        const prefix = lines.slice(i, end).join("") + lines[end].slice(0, marker.index);
        const inline = lines[end].slice(marker.index + marker[0].length).trim();
        if ((inline && !replyDate.test(prefix)) || sentenceEnd.test(prefix.replace(senderSuffix, ""))) {
          append(false, line);
          continue;
        }
        // Some plain-text clients retain the attribution but omit the > prefixes.
        let first = end + 1;
        while (first < lines.length && !lines[first].trim()) first++;
        if (inline || !/^\s*>/.test(lines[first] ?? "")) {
          append(true, text.slice(offset));
          break;
        }
        while (i <= end) append(true, lines[i++]);
        i--;
        continue;
      }
    }
    if (/^\s*(?:-+\s*)?(?:original|(?:begin )?forwarded) message[-\s:]*$/i.test(line)) {
      append(true, text.slice(offset));
      break;
    }
    append(/^\s*>/.test(line) || (!line.trim() && quoted), line);
  }
  flush();
  return sections.length > 20_000 ? null : sections;
}

export const activeRequest = kind => ["action", "decision", "reply"].includes(kind);

// Include reviewed copies when choosing the origin. Dismissing or completing
// that request must not promote the next identical copy as new work.
export function conversationReviewState(items, notes) {
  const rows = Array.from(items);
  const requestCounts = new Map();
  const copies = new Map();
  for (const item of rows) {
    if (!activeRequest(item.kind)) continue;
    const reviewed = Boolean(notes.get(item.key)?.status);
    if (item.asks || !item.ref.threadId || !item.copyFingerprint) {
      const count = item.asks ? item.asks.filter(ask => activeRequest(ask.kind)).length : 1;
      if (!reviewed && count) requestCounts.set(item.key, count);
      continue;
    }
    const fingerprint = JSON.stringify([item.ref.accountId, item.ref.threadId, item.copyFingerprint]);
    const group = copies.get(fingerprint);
    if (!group) {
      copies.set(fingerprint, { first: item, reviewed });
      continue;
    }
    group.reviewed ||= reviewed;
    const first = group.first;
    if (item.ref.receivedAt < first.ref.receivedAt ||
        (item.ref.receivedAt === first.ref.receivedAt && item.key < first.key))
      group.first = item;
  }
  for (const { first, reviewed } of copies.values()) {
    if (!reviewed) requestCounts.set(first.key, 1);
  }

  const routes = new Map();
  const rank = {attention:3, uncertain:2, optional_reply:1};
  for (const item of rows) {
    if (notes.get(item.key)?.status) continue;
    const view = requestCounts.has(item.key) ? "attention" :
      {uncertain:"uncertain", optional_reply:"optional_reply"}[item.kind];
    if (!view) continue;
    const key = conversationKey(item.ref);
    if (!routes.has(key) || rank[view] > rank[routes.get(key)]) routes.set(key,view);
  }
  const total = [...requestCounts.values()].reduce((sum, count) => sum + count, 0);
  return { routes, requestCounts, total };
}

export function conversationRoutes(items, notes) {
  return conversationReviewState(items, notes).routes;
}
