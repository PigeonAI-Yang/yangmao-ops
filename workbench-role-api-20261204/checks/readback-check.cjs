// 回读修复离线验证:从候选 background.js 抽取真实函数源码 eval,
// 假 DOM 复刻 X 渲染结构(隐藏 span 全文 + 装饰省略号),验证语义比对
// 与标签修复后的预期行为。不模拟平台、不发网络请求。
const fs = require("fs");
const src = fs.readFileSync("J:/PigeonYang/yangmao-ops/browser-extension-tabs/background.js", "utf8");

function extractFn(name) {
  const i = src.indexOf("function " + name + "(");
  if (i < 0) throw new Error(name + " not found");
  let depth = 0, j = src.indexOf("{", i);
  const start = j;
  for (; j < src.length; j++) {
    if (src[j] === "{") depth++;
    else if (src[j] === "}") { depth--; if (!depth) break; }
  }
  return src.slice(i, j + 1);
}
const collapsedSrc = "const collapsedText=value=>String(value).split(/\\s+/).join(\"\");";
const partsSrc = extractFn("semanticBodyParts");
const matchesSrc = extractFn("semanticBodyMatches");

// ---- 最小假 DOM ----
class FakeNode {
  constructor(type, data) { this.nodeType = type; this.data = data || ""; this.children = []; this.tag = null; this.attrs = {}; }
  get childNodes() { return this.children; }
  get lastChild() { return this.children.length ? this.children[this.children.length - 1] : null; }
  get textContent() {
    if (this.nodeType === 3) return this.data;
    return this.children.map(c => c.textContent).join("");
  }
  getAttribute(k) { return this.attrs[k] ?? null; }
  get href() { return this.attrs.href || undefined; }
  querySelectorAll(sel) {
    const out = [];
    const walk = n => {
      for (const c of n.children) {
        if (sel === "a[href]" && c.tag === "A" && c.attrs.href) out.push(c);
        walk(c);
      }
    };
    walk(this);
    return out;
  }
}
function el(tag, attrs, ...kids) { const n = new FakeNode(1); n.tag = tag; n.attrs = attrs || {}; n.children = kids; return n; }
function txt(s) { return new FakeNode(3, s); }
function flattenText(nodes) { return nodes.map(n => n.nodeType === 3 ? n.data : n.textContent).join(""); }

class FakeRange {
  constructor() { this.mode = null; }
  setStart(node, off) { this.startNode = node; this.startOff = off; }
  setEnd(node, off) { this.endNode = node; this.endOff = off; this.endBefore = null; }
  setEndBefore(link) { this.endBefore = link; }
  setStartAfter(link) { this.startAfter = link; }
  toString() {
    // 模式:整 body 序列化,受 startAfter/endBefore 截断
    const body = this.startNode;
    let nodes = body.children;
    let si = this.startAfter ? nodes.indexOf(this.startAfter) + 1 : 0;
    let ei = this.endBefore ? nodes.indexOf(this.endBefore) : nodes.length;
    return flattenText(nodes.slice(si, ei));
  }
}
const document = { createRange: () => new FakeRange() };
const Node = { TEXT_NODE: 3, ELEMENT_NODE: 1 };

eval(collapsedSrc + "\n" + partsSrc + "\n" + matchesSrc);

const results = [];
function check(name, fn) {
  try { results.push({ name, pass: fn() === true, detail: fn() === true ? undefined : "returned false" }); }
  catch (e) { results.push({ name, pass: false, detail: String(e.message || e) }); }
}

// #6 形态:中文 + 裸域名锚(隐藏 span 全文,装饰省略号) + 中文收尾 + 第二个裸域名锚
function qoderBody(truncated) {
  const tail1 = truncated ? [el("SPAN", { "aria-hidden": "true" }, txt("…"))] : [];
  return el("DIV", { "data-testid": "tweetText" },
    txt("按官方条款：国内版覆盖体验版、专业版，免费用户也算，入口各自在自己的客户端里。详见"),
    el("A", { href: "https://t.co/Ab1" },
      el("SPAN", {}, txt("docs.qoder")),
      el("SPAN", { "aria-hidden": "true" }, txt(".cn/events/hungerg-free")),
      ...tail1),
    txt("，国际版"),
    el("A", { href: "https://t.co/Xy2" },
      el("SPAN", {}, txt("docs.qoder")),
      el("SPAN", { "aria-hidden": "true" }, txt(".com/events/hungerg-free")),
      ...(truncated ? [el("SPAN", { "aria-hidden": "true" }, txt("…"))] : [])),
    txt("。手上正好有活的，现在开一局。"));
}
const qoderExpected = "按官方条款：国内版覆盖体验版、专业版，免费用户也算，入口各自在自己的客户端里。详见docs.qoder.cn/events/hungerg-free，国际版docs.qoder.com/events/hungerg-free。手上正好有活的，现在开一局。";

check("bare-domain truncated (hidden spans + ellipsis) matches typed body", () => {
  const parts = semanticBodyParts(qoderBody(true));
  return parts !== null && semanticBodyMatches(parts, qoderExpected);
});

check("bare-domain untruncated matches typed body", () => {
  const parts = semanticBodyParts(qoderBody(false));
  return parts !== null && semanticBodyMatches(parts, qoderExpected);
});

check("tampered body does NOT match", () => {
  const parts = semanticBodyParts(qoderBody(true));
  return !semanticBodyMatches(parts, qoderExpected.replace("开一局", "开两局"));
});

check("tampered link label does NOT match", () => {
  const body = qoderBody(true);
  // 换掉第二个锚的可见域名为别的批准外域名
  body.children[3].children[0].children[0].data = "evil.example";
  body.children[3].children[1].data = ".com/x";
  const parts = semanticBodyParts(body);
  return parts === null || !semanticBodyMatches(parts, qoderExpected);
});

// schemed 链接:X 剥 scheme 展示
check("schemed link rendered scheme-stripped matches", () => {
  const body = el("DIV", {}, txt("原文在 "),
    el("A", { href: "https://t.co/Zz3" }, txt("raycast.com/blog/black-friday-2026")),
    txt("。"));
  const expected = "原文在 https://raycast.com/blog/black-friday-2026。";
  const parts = semanticBodyParts(body);
  return parts !== null && semanticBodyMatches(parts, expected);
});

check("schemed link does NOT match scheme-only-tampered-to-other-path", () => {
  const body = el("DIV", {}, txt("原文在 "),
    el("A", { href: "https://t.co/Zz3" }, txt("raycast.com/blog/other-post")),
    txt("。"));
  const expected = "原文在 https://raycast.com/blog/black-friday-2026。";
  return !semanticBodyMatches(semanticBodyParts(body), expected);
});

// 换行与空白:全空白剥离语义
check("whitespace differences tolerated (proven normalize)", () => {
  const body = el("DIV", {}, txt("第一行"), el("BR", {}), txt("第二行"));
  const parts = semanticBodyParts(body);
  return semanticBodyMatches(parts, "第一行 第二行") && semanticBodyMatches(parts, "第一行\n第二行");
});

// 状态链接异常:标签不等于目标 href 时整体不确认
check("status link with mismatched label fails closed", () => {
  const body = el("DIV", {}, txt("看 "),
    el("A", { href: "https://x.com/ymtuanlive/status/123456789012345678" }, txt("https://x.com/other/status/999")),
    txt("。"));
  return semanticBodyParts(body) === null;
});

// 引用推文卡片等 card 内容不在 tweetText 内,天然排除——锚 href 非 t.co 非 x 状态时文字直流通
check("non-autolink anchors (mentions) flow as raw text", () => {
  const body = el("DIV", {}, txt("回复 "),
    el("A", { href: "https://x.com/someone" }, txt("@someone")),
    txt(" 的内容"));
  const parts = semanticBodyParts(body);
  return parts !== null && semanticBodyMatches(parts, "回复 @someone 的内容");
});

// CTO 实核反例(正式 #8):可见标签截断到词中间 raycast.com/blog/black-fri,
// 完整目标 raycast.com/blog/black-friday-2026。截断显示绝不能充当完整目标——
// 无隐藏全文时语义重建必须失败,绝不能误认。
check("mid-word truncated visible label NEVER matches (CTO #8 counterexample)", () => {
  const body = el("DIV", {}, txt("活动原文在 "),
    el("A", { href: "https://t.co/rjcAruily6" }, txt("raycast.com/blog/black-fri")),
    txt("。"));
  const expected = "活动原文在 raycast.com/blog/black-friday-2026。";
  const parts = semanticBodyParts(body);
  return !semanticBodyMatches(parts, expected);
});

// 变体:截断且末尾可见省略号,同样绝不匹配(省略号不是正文证据)
check("truncated label with trailing visible ellipsis never matches either", () => {
  const body = el("DIV", {}, txt("活动原文在 "),
    el("A", { href: "https://t.co/rjcAruily6" }, txt("raycast.com/blog/black-fri…")),
    txt("。"));
  const expected = "活动原文在 raycast.com/blog/black-friday-2026。";
  return !semanticBodyMatches(semanticBodyParts(body), expected);
});

// 正例:同一截断显示但 DOM 里有隐藏全文(aria-hidden 余部)则匹配——
// 证明的是 DOM 全文,不是可见截断。
check("same visual truncation WITH hidden full text matches", () => {
  const body = el("DIV", {}, txt("活动原文在 "),
    el("A", { href: "https://t.co/rjcAruily6" },
      txt("raycast.com/blog/black-fri"),
      el("SPAN", { "aria-hidden": "true" }, txt("day-2026"))),
    txt("。"));
  const expected = "活动原文在 raycast.com/blog/black-friday-2026。";
  const parts = semanticBodyParts(body);
  return parts !== null && semanticBodyMatches(parts, expected);
});

for (const r of results) console.log((r.pass ? "PASS" : "FAIL"), r.name, r.pass ? "" : "-- " + r.detail);
const failed = results.filter(r => !r.pass).length;
console.log(`\n${results.length - failed} pass, ${failed} fail`);
fs.writeFileSync("J:/PigeonYang/yangmao-ops/browser-extension-tabs/readback-semantics-readback.json",
  JSON.stringify({ checks: results.map(r => ({ name: r.name, pass: r.pass })), mode: "extracted real function source + fake DOM; no live visits" }, null, 2));
process.exit(failed ? 1 : 0);
