const fs = require("fs");
const src = fs.readFileSync("J:/PigeonYang/yangmao-ops/browser-extension-tabs/background.js", "utf8");
function extractFn(name) {
  const i = src.indexOf("function " + name + "(");
  let depth = 0, j = src.indexOf("{", i);
  for (; j < src.length; j++) {
    if (src[j] === "{") depth++;
    else if (src[j] === "}") { depth--; if (!depth) break; }
  }
  return src.slice(i, j + 1);
}
const collapsedSrc = "const collapsedText=value=>String(value).split(/\\s+/).join(\"\");";
const partsSrc = extractFn("semanticBodyParts");
const matchesSrc = extractFn("semanticBodyMatches");
class FakeNode {
  constructor(type, data) { this.nodeType = type; this.data = data || ""; this.children = []; this.tag = null; this.attrs = {}; }
  get childNodes() { return this.children; }
  get lastChild() { return this.children.length ? this.children[this.children.length - 1] : null; }
  get textContent() { return this.nodeType === 3 ? this.data : this.children.map(c => c.textContent).join(""); }
  getAttribute(k) { return this.attrs[k] ?? null; }
  get href() { return this.attrs.href || undefined; }
  querySelectorAll(sel) {
    const out = [];
    const walk = n => { for (const c of n.children) { if (sel === "a[href]" && c.tag === "A" && c.attrs.href) out.push(c); walk(c); } };
    walk(this);
    return out;
  }
}
function el(tag, attrs, ...kids) { const n = new FakeNode(1); n.tag = tag; n.attrs = attrs || {}; n.children = kids; return n; }
function txt(s) { return new FakeNode(3, s); }
function flattenText(nodes) { return nodes.map(n => n.nodeType === 3 ? n.data : n.textContent).join(""); }
class FakeRange {
  setStart(node, off) { this.startNode = node; }
  setEnd(node, off) { this.endNode = node; this.endBefore = null; }
  setEndBefore(link) { this.endBefore = link; }
  setStartAfter(link) { this.startAfter = link; }
  toString() {
    const body = this.startNode;
    const nodes = body.children;
    let si = this.startAfter ? nodes.indexOf(this.startAfter) + 1 : 0;
    let ei = this.endBefore ? nodes.indexOf(this.endBefore) : nodes.length;
    return flattenText(nodes.slice(si, ei));
  }
}
const document = { createRange: () => new FakeRange() };
const Node = { TEXT_NODE: 3, ELEMENT_NODE: 1 };
eval(collapsedSrc + "\n" + partsSrc + "\n" + matchesSrc);

// debug qoder truncated
function qoderBody(truncated) {
  const tail1 = truncated ? [el("SPAN", { "aria-hidden": "true" }, txt("…"))] : [];
  return el("DIV", {},
    txt("详见"),
    el("A", { href: "https://t.co/Ab1" },
      el("SPAN", {}, txt("docs.qoder")),
      el("SPAN", { "aria-hidden": "true" }, txt(".cn/events/hungerg-free")),
      ...tail1),
    txt("，国际版"),
    el("A", { href: "https://t.co/Xy2" },
      el("SPAN", {}, txt("docs.qoder")),
      el("SPAN", { "aria-hidden": "true" }, txt(".com/events/hungerg-free")),
      ...(truncated ? [el("SPAN", { "aria-hidden": "true" }, txt("…"))] : [])),
    txt("。end"));
}
const body = qoderBody(true);
const parts = semanticBodyParts(body);
console.log("parts:", JSON.stringify(parts));
const expected = "详见docs.qoder.cn/events/hungerg-free，国际版docs.qoder.com/events/hungerg-free。end";
console.log("match:", semanticBodyMatches(parts, expected));
console.log("collapsed expected:", collapsedText(expected).slice(0, 80));

// debug status link
const st = el("DIV", {}, txt("看 "),
  el("A", { href: "https://x.com/ymtuanlive/status/123456789012345678" }, txt("https://x.com/other/status/999")),
  txt("。"));
console.log("status parts:", JSON.stringify(semanticBodyParts(st)));
