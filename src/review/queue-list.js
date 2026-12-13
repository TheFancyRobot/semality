import { el, icon, button, empty, setAttribute, setText } from "./dom.js";
import { activeRequest } from "./conversation.js";
import { kinds } from "./triage.js";

// Leave nodes in place when a page only adds siblings or removes an old group.
function syncChildren(parent, nodes) {
  const children = parent.children;
  if (children.length === nodes.length && nodes.every((node, i) => children[i] === node)) return;
  const wanted = new Set(nodes);
  for (const child of Array.from(children)) {
    if (!wanted.has(child)) child.remove();
  }
  let cursor = parent.firstElementChild;
  for (const node of nodes) {
    if (node === cursor) cursor = cursor.nextElementSibling;
    else if (node.parentNode === parent && parent.moveBefore) parent.moveBefore(node, cursor);
    else parent.insertBefore(node, cursor);
  }
}

function conversationRow(thread, formatDay, openMessage) {
  const row = el("button", "row");
  row.type = "button";
  row.dataset.thread = thread;
  row.setAttribute("aria-current", "false");
  row.addEventListener("click", () => openMessage(row.dataset.key));

  const badge = el("span", "type-icon");
  const symbol = icon(kinds.information.icon);
  badge.append(symbol);
  const content = el("span", "row-content");
  const top = el("span", "row-top");
  const label = el("span", "row-type");
  const when = el("time");
  const timing = el("span", "row-timing");
  const title = el("span");
  const condition = el("span", "row-condition");
  const excerpt = el("span", "row-excerpt");
  const members = el("span", "row-members");
  top.append(label, when);
  row.append(badge, content);

  let lastItem, lastMembers;
  function update(item, memberText) {
    if (item === lastItem && memberText === lastMembers) return;
    if (item !== lastItem) {
      lastItem = item;
      setAttribute(row, "data-key", item.key);
      setAttribute(row, "data-kind", item.kind);
      setAttribute(symbol.firstElementChild, "href", "/review/assets/icons.svg#" + kinds[item.kind].icon);
      setText(label, item.marketing && item.kind !== "information" ? "Marketing · " + item.label : item.label);
      if (when.dateTime !== item.ref.receivedAt) {
        when.dateTime = item.ref.receivedAt;
        setText(when, formatDay(item.ref.receivedAt));
      }
      const ask = (activeRequest(item.kind) || item.kind === "optional_reply") && item.headline;
      setAttribute(title, "class", ask ? "row-ask" : "row-subject");
      setText(title, ask || item.subject);
      setText(excerpt, (ask ? item.subject : item.passage) || "");
      setText(condition, (ask && item.applicability) || "");
      setText(timing, (ask && item.deadline) || "");
      syncChildren(top, timing.textContent ? [label, when, timing] : [label, when]);
      const fields = ask ? [title, ...(condition.textContent ? [condition] : []), excerpt, top] : [top, title, excerpt];
      if (members.parentNode) fields.push(members);
      syncChildren(content, fields);
    }
    if (memberText !== lastMembers) {
      lastMembers = memberText;
      setText(members, memberText);
      if (memberText && !members.parentNode) content.append(members);
      if (!memberText && members.parentNode) members.remove();
    }
  }
  return {node:row, update};
}

export function createQueueList(list, formatDay, openMessage, showMore) {
  const mounted = new Map();
  let selected;
  function select(thread) {
    const next = mounted.get(thread)?.node;
    if (selected === next) return;
    selected?.setAttribute("aria-current", "false");
    next?.setAttribute("aria-current", "true");
    selected = next;
  }
  function render(rows, nextKey, emptyState, currentThread) {
    const nodes = [];
    const visible = new Set();
    const headings = Map.groupBy(list.querySelectorAll(".group-title"), node => node.textContent);
    let previousGroup;
    for (const {thread, group, item, members} of rows) {
      if (group !== previousGroup) {
        nodes.push(headings.get(group)?.shift() ?? el("h3", "group-title", group));
        previousGroup = group;
      }
      visible.add(thread);
      let row = mounted.get(thread);
      if (!row) {
        row = conversationRow(thread, formatDay, openMessage);
        mounted.set(thread, row);
      }
      row.update(item, members);
      nodes.push(row.node);
    }
    for (const thread of mounted.keys()) {
      if (!visible.has(thread)) mounted.delete(thread);
    }
    if (nextKey) {
      const more = list.querySelector(".button") ?? button("Show more messages", null, "button outline",
        event => showMore(event.currentTarget.dataset.next));
      setAttribute(more, "data-next", nextKey);
      nodes.push(more);
    }
    if (emptyState) {
      const [title, description] = emptyState;
      const placeholder = list.querySelector(".empty");
      if (placeholder) {
        setText(placeholder.querySelector("h3"), title);
        setText(placeholder.querySelector("p"), description);
      }
      nodes.push(placeholder ?? empty(title, description));
    }
    const focused = list.getRootNode().activeElement;
    syncChildren(list, nodes);
    if (focused && list.contains(focused) && list.getRootNode().activeElement !== focused)
      focused.focus({preventScroll:true});
    select(currentThread);
  }
  function clear() {
    selected = undefined;
    mounted.clear();
    list.replaceChildren();
  }
  return {render, select, clear};
}
