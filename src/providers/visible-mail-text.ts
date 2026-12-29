import { parse, type DefaultTreeAdapterTypes as Tree } from "parse5";

export const mailHtmlMaxBytes = 256 * 1024;
export const mailHtmlMaxNodes = 20000;
export class MailHtmlLimit extends Error {}

const ignoredTags = new Set([
  "head",
  "script",
  "style",
  "template",
  "iframe",
  "noscript",
  "object",
  "embed",
  "svg",
  "canvas",
  "form",
  "img",
  "audio",
  "video",
]);
const blocks = new Set([
  "br",
  "p",
  "div",
  "td",
  "tr",
  "li",
  "h1",
  "h2",
  "h3",
  "h4",
  "pre",
  "hr",
]);
const quoteClass = /(?:^|\s)(?:gmail_quote|yahoo_quoted)(?:\s|$)/i;
const attribution = /(?:^|\s)(?:gmail_attr|yahoo_attr)(?:\s|$)/i;
const ignored = (node: Tree.Element) => ignoredTags.has(node.tagName) ||
  node.attrs.some(a => a.name === "hidden" || (a.name === "aria-hidden" && a.value === "true") ||
    (a.name === "style" && /(?:display\s*:\s*none|visibility\s*:\s*hidden)/i.test(a.value)));

export function parseMailHtml(html: string) {
  if (Buffer.byteLength(html) > mailHtmlMaxBytes) throw new MailHtmlLimit();
  const root = parse(html);
  const quoted = new Set<Tree.Element>();
  const mixed = new Set<Tree.Element>();
  const pending: { node: Tree.Node; wrapped: boolean }[] = [{ node: root, wrapped: false }];
  let nodes = 0;
  while (pending.length) {
    let { node, wrapped } = pending.pop()!;
    if (++nodes > mailHtmlMaxNodes) throw new MailHtmlLimit();
    if (!("childNodes" in node)) continue;
    if ("tagName" in node) {
      if (ignored(node)) continue;
      const classes = node.attrs.find(a => a.name === "class")?.value ?? "";
      const wrapper = quoteClass.test(classes);
      wrapped ||= wrapper;
      if (node.tagName === "blockquote") {
        if (wrapped || node.attrs.some(a => a.name === "type" && a.value.toLowerCase() === "cite"))
          quoted.add(node);
        // A wrapper can hold new answers between quotes. Visit each ancestor at most once.
        for (let p = node.parentNode; p && "tagName" in p && !mixed.has(p); p = p.parentNode) {
          mixed.add(p);
          quoted.delete(p);
        }
        continue;
      }
      if (attribution.test(classes)) {
        quoted.add(node);
        continue;
      }
      if (wrapper) quoted.add(node);
    }
    for (const child of node.childNodes) pending.push({ node: child, wrapped });
  }
  return { root, quoted };
}

export function visibleMailText(html: string): string {
  const { root, quoted } = parseMailHtml(html);
  const pending: (Tree.Node | string)[] = [root];
  const text: string[] = [];
  let hasText = false, afterQuote = false;
  while (pending.length) {
    const node = pending.pop()!;
    if (typeof node === "string") {
      text.push(node);
      continue;
    }
    if ("value" in node) {
      if (node.value.trim()) {
        if (afterQuote && hasText) text.push("\n>\n");
        hasText = true;
        afterQuote = false;
      }
      text.push(node.value);
      continue;
    }
    if (!("childNodes" in node)) continue;
    if ("tagName" in node) {
      if (node.tagName === "blockquote" || quoted.has(node)) {
        afterQuote = true;
        continue;
      }
      if (ignored(node)) continue;
      if (blocks.has(node.tagName)) {
        text.push("\n");
        pending.push("\n");
      }
    }
    for (let i = node.childNodes.length - 1; i >= 0; i--)
      pending.push(node.childNodes[i]);
  }
  return text
    .join("")
    .replace(/\n[ \t]*\n+/g, "\n")
    .trim();
}
