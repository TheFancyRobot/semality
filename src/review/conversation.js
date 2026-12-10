// Account-scoped provider thread identity. The message key is the fallback for older saved references.
export function conversationKey(ref) {
  return ref.accountId + "/" + (ref.threadId || ref.messageId);
}

// Preserve inline answers between quote runs. Attribution headers sometimes wrap the sender onto a second line.
export function messageSections(text) {
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  const sections = [];
  function append(quoted, line) {
    if (sections.at(-1)?.quoted !== quoted) sections.push({quoted, lines: []});
    sections.at(-1).lines.push(line);
  }
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (/^\s*On\s/i.test(line)) {
      let end = i;
      while (end + 1 < lines.length && end < i + 3 && !/wrote:\s*$/i.test(lines[end]) && lines[end+1].trim()) end++;
      if (/wrote:\s*$/i.test(lines[end])) {
        // Some plain-text clients retain the attribution but omit the > prefixes.
        if (!lines.slice(end + 1).some(rest => /^\s*>/.test(rest))) {
          append(true, lines.slice(i).join("\n"));
          break;
        }
        while (i <= end) append(true, lines[i++]);
        i--;
        continue;
      }
    }
    if (/^\s*-{2,}\s*(?:original|forwarded) message\s*-{2,}\s*$/i.test(line)) {
      append(true, lines.slice(i).join("\n"));
      break;
    }
    append(/^\s*>/.test(line) || (!line.trim() && sections.at(-1)?.quoted === true), line);
  }
  return sections.map(({quoted, lines}) => ({quoted, text: lines.join("\n").trim()})).filter(section => section.text);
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
