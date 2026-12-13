export function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}
export function icon(name, small = false) {
  const ns = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(ns, "svg");
  svg.setAttribute("class", "icon" + (small ? " small" : ""));
  svg.setAttribute("aria-hidden", "true");
  const use = document.createElementNS(ns, "use");
  use.setAttribute("href", "/review/assets/icons.svg#" + name);
  svg.append(use);
  return svg;
}
export function button(label, symbol, cls, onClick) {
  const node = el("button", cls);
  node.type = "button";
  if (symbol) node.append(icon(symbol));
  node.append(label);
  node.addEventListener("click", onClick);
  return node;
}
export function empty(title, message, symbol = "inbox") {
  const wrap = el("div", "empty"),
    badge = el("span", "type-icon");
  badge.append(icon(symbol));
  wrap.append(badge, el("h3", "", title), el("p", "", message));
  return wrap;
}

export function setText(node, value) {
  if (node.textContent !== value) node.textContent = value;
}

export function setAttribute(node, name, value) {
  if (node.getAttribute(name) !== value) node.setAttribute(name, value);
}
