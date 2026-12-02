const fs = require("fs");
const src = fs.readFileSync("J:/PigeonYang/yangmao-ops/browser-extension-tabs/background.js", "utf8");
function extractFn(name) {
  const i = src.indexOf("function " + name + "(");
  let depth = 0, j = src.indexOf("{", i);
  for (; j < src.length; j++) { if (src[j] === "{") depth++; else if (src[j] === "}") { depth--; if (!depth) break; } }
  return src.slice(i, j + 1);
}
const collapsedSrc = "const collapsedText=value=>String(value).split(/\\s+/).join(\"\");";
eval(collapsedSrc + "\n" + extractFn("semanticBodyParts") + "\n" + extractFn("semanticBodyMatches"));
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
class FakeRange {
  setStart(node, off) { this.startNode = node; }
  setEnd(node, off) { this.endNode = node; this.endBefore = null; }
  setEndBefore(link) { this.endBefore = link; }
  setStartAfter(link) { this.startAfter = link; }
  toString() {
    const body = this.startNode; const nodes = body.children;
    let si = this.startAfter ? nodes.indexOf(this.startAfter) + 1 : 0;
    let ei = this.endBefore ? nodes.indexOf(this.endBefore) : nodes.length;
    return nodes.slice(si, ei).map(n => n.nodeType === 3 ? n.data : n.textContent).join("");
  }
}
const document = { createRange: () => new FakeRange() };
const Node = { TEXT_NODE: 3, ELEMENT_NODE: 1 };
function qoderBody() {
  return el("DIV", {},
    txt("详见"),
    el("A", { href: "https://t.co/Ab1" }, el("SPAN", {}, txt("docs.qoder")), el("SPAN", { "aria-hidden": "true" }, txt(".cn/events/hungerg-free")), el("SPAN", { "aria-hidden": "true" }, txt("…"))),
    txt("，国际版"),
    el("A", { href: "https://t.co/Xy2" }, el("SPAN", {}, txt("docs.qoder")), el("SPAN", { "aria-hidden": "true" }, txt(".com/events/hungerg-free")), el("SPAN", { "aria-hidden": "true" }, txt("…"))),
    txt("。end"));
}
const body = qoderBody();
body.children[3].children[0].data = "evil.example";
body.children[3].children[1].data = ".com/x";
const parts = semanticBodyParts(body);
console.log("parts:", JSON.stringify(parts));
const qoderExpected = "详见docs.qoder.cn/events/hungerg-free，国际版docs.qoder.com/events/hungerg-free。end";
console.log("match against original expected:", semanticBodyMatches(parts, qoderExpected));
// 看锚2的 label
console.log("anchor2 textContent:", JSON.stringify(body.children[3].textContent));
console.log("anchor2 lastChild:", body.children[3].lastChild && body.children[3].lastChild.textContent, body.children[3].lastChild && body.children[3].lastChild.getAttribute("aria-hidden"));
