// 单点调试:跟踪范围序列化
function flattenTrace(nodes) { return nodes.map(n => n.nodeType === 3 ? 'TXT:' + n.data : 'EL:' + n.tag + '(' + n.textContent + ')').join(' | '); }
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
  setEnd(node, off) { this.endNode = node; this.endBefore = null; this.endOffVal = off; }
  setEndBefore(link) { this.endBefore = link; }
  setStartAfter(link) { this.startAfter = link; }
  toString() {
    const body = this.startNode;
    const nodes = body.children;
    let si = this.startAfter ? nodes.indexOf(this.startAfter) + 1 : 0;
    let ei = this.endBefore ? nodes.indexOf(this.endBefore) : nodes.length;
    return nodes.slice(si, ei).map(n => n.nodeType === 3 ? n.data : n.textContent).join("");
  }
}
const document = { createRange: () => new FakeRange() };
const body = el("DIV", {},
  txt("详见"),
  el("A", { href: "https://t.co/Ab1" }, el("SPAN", {}, txt("docs.qoder")), el("SPAN", { "aria-hidden": "true" }, txt(".cn/x"))),
  txt("，国际版"),
  el("A", { href: "https://t.co/Xy2" }, el("SPAN", {}, txt("docs.qoder")), el("SPAN", { "aria-hidden": "true" }, txt(".com/y"))),
  txt("。end"));
console.log("body children:", flattenTrace(body.children));
const r = document.createRange();
r.setStart(body, 0);
const links = body.querySelectorAll("a[href]");
console.log("links:", links.length);
// 模拟第一轮
r.setEndBefore(links[0]);
console.log("first range:", JSON.stringify(r.toString()));
r.setStartAfter(links[0]);
r.setEndBefore(links[1]);
console.log("second range:", JSON.stringify(r.toString()));
r.setStartAfter(links[1]);
r.setEnd(body, body.childNodes.length);
console.log("final range:", JSON.stringify(r.toString()));
