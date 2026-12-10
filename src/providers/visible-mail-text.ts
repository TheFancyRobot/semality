import { parse, type DefaultTreeAdapterTypes } from "parse5";

export const mailHtmlMaxBytes = 256 * 1024;
export const mailHtmlMaxNodes = 20000;
export class MailHtmlLimit extends Error {}

export function parseMailHtml(html: string) {
  if (Buffer.byteLength(html) > mailHtmlMaxBytes) throw new MailHtmlLimit();
  return parse(html);
}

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
  "blockquote",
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
export function visibleMailText(html: string): string {
  const pending: (DefaultTreeAdapterTypes.Node | string)[] = [parseMailHtml(html)];
  const text: string[] = [];
  let nodes = 0;
  while (pending.length) {
    const node = pending.pop()!;
    if (typeof node === "string") {
      text.push(node);
      continue;
    }
    if (++nodes > mailHtmlMaxNodes) throw new MailHtmlLimit();
    if ("value" in node) {
      text.push(node.value);
      continue;
    }
    if (!("childNodes" in node)) continue;
    if ("tagName" in node) {
      if (
        ignoredTags.has(node.tagName) ||
        node.attrs.some(
          (a) =>
            a.name === "hidden" ||
            (a.name === "aria-hidden" && a.value === "true"),
        )
      )
        continue;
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
