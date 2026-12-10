// A display-only tree. No URLs, interactive elements, IDs or raw markup cross this boundary.
import type { DefaultTreeAdapterTypes as Tree } from "parse5";
import { mailHtmlMaxNodes, parseMailHtml } from "./visible-mail-text.ts";

export type PreviewNode = string | {
  tag: string; children: PreviewNode[]; style?: Record<string, string>; colSpan?: number; quoted?: true;
};
const allowed = new Set("article section div p blockquote h1 h2 h3 h4 h5 h6 strong b em i u s small pre code ul ol li hr br table thead tbody tfoot tr td th caption span center".split(" "));
const suppress = new Set("head script style svg math iframe object embed form input button select textarea video audio canvas template noscript".split(" "));
const colors = /^(?:#[0-9a-f]{3,8}|[a-z]{1,20}|rgba?\([\d.,%\s]+\))$/i;
const sizes = /^(?:0|\d{1,2}(?:\.\d+)?(?:px|em|rem|%))(?:\s+(?:0|\d{1,2}(?:\.\d+)?(?:px|em|rem|%))){0,3}$/i;
const properties: Record<string,RegExp> = {
  color: colors, "background-color": colors, "font-weight": /^(?:normal|bold|[1-9]00)$/,
  "font-style": /^(normal|italic)$/, "text-align": /^(left|right|center|justify)$/,
  "text-decoration": /^(underline|line-through)$/, "font-size": sizes, padding: sizes,
  width: /^(?:\d{1,3}(?:px|%)|1000px|auto)$/, "max-width": /^(?:\d{1,3}(?:px|%)|1000px)$/,
  display: /^(?:block|inline|inline-block|table|table-cell)$/, "border-collapse": /^(collapse|separate)$/,
  "border-radius": sizes, "font-family": /^(?:[a-zA-Z ,'"]{1,90})$/,
};
export function previewTree(html: string): PreviewNode[] {
  let count = 0;
  function visit(node: Tree.Node, depth: number): PreviewNode[] {
    if (++count > mailHtmlMaxNodes || depth > 80) throw new Error("Preview too complex");
    if ("value" in node) return [node.value];
    if (!("childNodes" in node)) return [];
    if (!("tagName" in node)) return node.childNodes.flatMap(child => visit(child, depth+1));
    const attr = (key: string) => node.attrs.find(a => a.name === key)?.value;
    const raw = attr("style") ?? "";
    if (suppress.has(node.tagName) || node.namespaceURI !== "http://www.w3.org/1999/xhtml" ||
        attr("hidden") !== undefined || attr("aria-hidden") === "true" || /(?:display\s*:\s*none|visibility\s*:\s*hidden)/i.test(raw)) return [];
    if (node.tagName === "img") return attr("alt") ? [{ tag:"small", children:[attr("alt")!] }] : [];
    const children = node.childNodes.flatMap(child => visit(child,depth+1));
    const tag = node.tagName === "a" || node.tagName === "font" ? "span" : node.tagName;
    if (!allowed.has(tag)) return children;
    const style: Record<string,string> = {};
    const w = attr("width") ?? "";
    for (const decl of ["width:"+(/^\d{1,3}$/.test(w) ? w+"px" : w), "background-color:"+attr("bgcolor"),"text-align:"+attr("align"),...raw.split(";")]) {
      const [property, value] = decl.toLowerCase().split(":").map(x => x.trim());
      const name = property === "background" ? "background-color" : property;
      if (value && value !== "undefined" && Object.hasOwn(properties,name) && properties[name]!.test(value))
        style[name] = value;
    }
    const colSpan = Number(attr("colspan"));
    const quoted = /(?:^|\s)(?:gmail_quote|yahoo_quoted)(?:\s|$)/i.test(attr("class") ?? "") ||
      (tag === "blockquote" && attr("type")?.toLowerCase() === "cite");
    return [{tag, children, ...(quoted && {quoted:true as const}), ...(Object.keys(style).length && {style}),
      ...(tag === "td" && colSpan >= 2 && colSpan <= 20 && {colSpan})}];
  }
  return visit(parseMailHtml(html),0);
}
