// growth-opof harness（item 518 第二轮：opOf 正则不认新 GraphQL 路径回归门）。
// 12-20 X 改版后 GraphQL 请求走 https://api.x.com/graphql/<queryId>/<Op>?...
// （无 /i/api/ 前缀），growth-api.js opOf 只认 /i/api/graphql/ 导致全量漏捕。
// 修复：growthOpOf 同时识别 /i/api/graphql/<id>/<op> 与 /graphql/<id>/<op>。
// 本 harness 从真实 growth-api.js 提取 growthOpOf 在 vm 跑，覆盖新旧路径、
// api.x.com 域、边界形状、无关 URL 不命中。另测 growth-chrome.js growthOperation
// 与 relationship-follow.js followOperation 的同族修正。
const fs = require("fs");
const vm = require("vm");
const path = require("path");

const SRC = fs.readFileSync(path.join(__dirname, "..", "browser-extension", "growth-api.js"), "utf8");
const CHROME = fs.readFileSync(path.join(__dirname, "..", "browser-extension", "growth-chrome.js"), "utf8");
const FOLLOW = fs.readFileSync(path.join(__dirname, "..", "browser-extension", "relationship-follow.js"), "utf8");
let pass = 0, failn = 0;
function ck(name, cond, extra) {
  if (cond) pass++;
  else { failn++; console.log("FAIL", name, extra || ""); }
}

// 从 growth-api.js 提取 growthOpOf 在 vm 跑。
function extractGrowthOpOf() {
  const ctx = { JSON, String };
  vm.createContext(ctx);
  const start = SRC.indexOf("function growthOpOf(");
  const end = SRC.indexOf("\n}", start) + 2;
  ck("提取 growthOpOf 源码块", start >= 0 && end > start, `start=${start} end=${end}`);
  vm.runInContext(SRC.slice(start, end), ctx);
  return vm.runInContext("growthOpOf", ctx);
}

// 从 growth-chrome.js 提取 growthOperation 正则（内联在箭头函数里，直接测源码文本匹配）。
function extractGrowthOperation() {
  // 抽 regex 文本直接在 node 里 eval 测——与生产正则逐字符一致。
  const match = /growthOperation=event=>typeof event\.endpoint==="string"\?\s*\n?\s*(\/.*?\/)\.exec/.exec(CHROME);
  ck("提取 growthOperation 正则文本", Boolean(match), CHROME.slice(CHROME.indexOf("growthOperation"), CHROME.indexOf("growthOperation") + 200));
  if (!match) return null;
  return eval(match[1]); // 安全：这是仓库自有源码的正则字面量
}

// 从 relationship-follow.js 提取 followOperation 的 graphql 正则。
function extractFollowOperation() {
  const match = /return (\^?\/.*?\/)\.exec\(path\)\?\.\[1\]\|\|null;/.exec(FOLLOW);
  ck("提取 followOperation graphql 正则文本", Boolean(match), FOLLOW.slice(FOLLOW.indexOf("followOperation"), FOLLOW.indexOf("followOperation") + 400));
  if (!match) return null;
  return eval(match[1]);
}

const growthOpOf = extractGrowthOpOf();
const growthOpRe = extractGrowthOperation();
const followOpRe = extractFollowOperation();

// ---- growthOpOf 直接调用测试 ----
// 1. 新路径：api.x.com/graphql/<id>/<op>（无 /i/api/）
ck("新路径 api.x.com HomeTimeline",
  growthOpOf("https://api.x.com/graphql/abc123def/HomeTimeline?variables=%7B%22count%22%3A40%7D") === "HomeTimeline",
  growthOpOf("https://api.x.com/graphql/abc123def/HomeTimeline?variables=%7B%22count%22%3A40%7D"));
ck("新路径 api.x.com TweetDetail",
  growthOpOf("https://api.x.com/graphql/xyz789/TweetDetail?variables=%7B%7D") === "TweetDetail");
ck("新路径 x.com/graphql（同域无 /i/api/）",
  growthOpOf("https://x.com/graphql/abc123/HomeTimeline?variables=%7B%7D") === "HomeTimeline");
ck("新路径 HomeLatestTimeline",
  growthOpOf("https://api.x.com/graphql/q1w2e3/HomeLatestTimeline") === "HomeLatestTimeline");
ck("新路径 UserByScreenName",
  growthOpOf("https://api.x.com/graphql/a1b2/UserByScreenName?variables=%7B%7D") === "UserByScreenName");

// 2. 旧路径：x.com/i/api/graphql/<id>/<op>（兼容不回归）
ck("旧路径 x.com/i/api HomeTimeline",
  growthOpOf("https://x.com/i/api/graphql/abc123/HomeTimeline?variables=%7B%7D") === "HomeTimeline");
ck("旧路径 x.com/i/api TweetDetail",
  growthOpOf("https://x.com/i/api/graphql/def456/TweetDetail?variables=%7B%7D") === "TweetDetail");
ck("旧路径 api.x.com/i/api（同域带 /i/api/）",
  growthOpOf("https://api.x.com/i/api/graphql/ghi789/HomeTimeline") === "HomeTimeline");

// 3. 无关 URL 不命中
ck("无关 URL x.com/home 不命中", growthOpOf("https://x.com/home") === null);
ck("无关 URL api.x.com/1.1/graphql/viewer_context.json 不命中",
  growthOpOf("https://api.x.com/1.1/graphql/viewer_context.json") === null);
ck("无关 URL x.com/i/api/1.1 不命中",
  growthOpOf("https://x.com/i/api/1.1/account/settings.json") === null);
ck("空字符串不命中", growthOpOf("") === null);
ck("undefined 不命中", growthOpOf(undefined) === null);
ck("null 不命中", growthOpOf(null) === null);
ck("数字不命中", growthOpOf(42) === null);

// 4. 边界形状
ck("op 名最长 64 字符", growthOpOf("https://api.x.com/graphql/abc/" + "A".repeat(64)) === "A".repeat(64));
ck("op 名 65 字符截断为 64", growthOpOf("https://api.x.com/graphql/abc/" + "A".repeat(65)) === "A".repeat(64));
ck("queryId 带连字符和下划线", growthOpOf("https://api.x.com/graphql/abc-123_def/HomeTimeline") === "HomeTimeline");
ck("op 名不能数字开头", growthOpOf("https://api.x.com/graphql/abc/1HomeTimeline") === null);

// ---- growthOperation（growth-chrome.js）正则测试 ----
if (growthOpRe) {
  // growthOperation 接收的是 pathname（event.endpoint 是 pathname 不是完整 URL）
  ck("growthOperation 新路径 /graphql/abc/HomeTimeline",
    growthOpRe.exec("/graphql/abc123/HomeTimeline")?.[1] === "HomeTimeline");
  ck("growthOperation 旧路径 /i/api/graphql/abc/TweetDetail",
    growthOpRe.exec("/i/api/graphql/abc123/TweetDetail")?.[1] === "TweetDetail");
  ck("growthOperation 无关路径不命中",
    growthOpRe.exec("/home") === null);
  ck("growthOperation /1.1/graphql/viewer 不命中",
    growthOpRe.exec("/1.1/graphql/viewer_context.json") === null);
}

// ---- followOperation（relationship-follow.js）正则测试 ----
if (followOpRe) {
  ck("followOperation 新路径 /graphql/abc/UserByScreenName",
    followOpRe.exec("/graphql/abc123/UserByScreenName")?.[1] === "UserByScreenName");
  ck("followOperation 旧路径 /i/api/graphql/abc/CreateFriendship",
    followOpRe.exec("/i/api/graphql/abc123/CreateFriendship")?.[1] === "CreateFriendship");
  ck("followOperation 无关路径不命中",
    followOpRe.exec("/home") === null);
}

// ---- 接线断言 ----
ck("growth-api.js opOf 委托 growthOpOf", SRC.includes("const opOf = growthOpOf;"));
ck("growth-api.js 导出 growthOpOf", SRC.includes("globalThis.growthOpOf = growthOpOf;"));
ck("growth-chrome.js growthOperation 兼容新路径",
  CHROME.includes("(?:i\\/api\\/)?graphql"));
ck("relationship-follow.js followOperation 兼容新路径",
  FOLLOW.includes("(?:i\\/api\\/)?graphql"));

// ---- /quotes 页 Search 捕获正文留存 ----
// SearchTimeline/SearchByRawQuery 已被 x-client-transaction-id 单用时值挡住，
// 空 404 与 queryId 旋转不可分辨；但 /quotes 页自己的成功响应本来就精确描述
// 当前 quote 搜索。捕获钩必须只在 quote timeline 页有界保留这类响应体，供
// article-quote 只读识别 reuse；其他页面/操作仍不持体。
function installCaptureHarness(pathname) {
  class FakeXHR {
    constructor() { this.listeners = {}; }
    open(method, url) { this.method = method; this.url = url; }
    addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn); }
    send() {
      this.status = 200;
      this.responseText = this.responseText || "{}";
      for (const fn of this.listeners.load || []) fn.call(this);
    }
  }
  const ctx = {
    console, JSON, String, Number, Boolean, Array, Object, Set, Map, Date, RegExp, Error, Promise,
    location: { hostname: "x.com", pathname },
    window: {}, document: {}, XMLHttpRequest: FakeXHR,
  };
  ctx.globalThis = ctx;
  vm.runInNewContext(SRC, ctx);
  return ctx;
}
function captureOne(ctx, op, body) {
  const xhr = new ctx.XMLHttpRequest();
  xhr.responseText = body;
  xhr.open("GET", "https://api.x.com/graphql/query123/" + op);
  xhr.send();
}
const quoteHarness = installCaptureHarness("/ymtuanlive/status/2138622763204243933/quotes");
const searchBody = JSON.stringify({ data: { search_by_raw_query: { search_timeline: { timeline: { instructions: [] } } } } });
captureOne(quoteHarness, "SearchTimeline", searchBody);
const quoteEntries = quoteHarness.window.__ymGqlHook.entries;
ck("quotes 页 SearchTimeline 200 保留响应体", quoteEntries[0]?.body === searchBody,
  JSON.stringify(quoteEntries[0] || null));
captureOne(quoteHarness, "TweetDetail", JSON.stringify({ data: { threaded_conversation_with_injections_v2: {} } }));
ck("quotes 页非 Search 操作仍不持体", quoteHarness.window.__ymGqlHook.entries[1]?.body === null,
  JSON.stringify(quoteHarness.window.__ymGqlHook.entries[1] || null));
captureOne(quoteHarness, "SearchTimeline", JSON.stringify({ seq: 2 }));
captureOne(quoteHarness, "SearchTimeline", JSON.stringify({ seq: 3 }));
const retainedBodies = quoteHarness.window.__ymGqlHook.entries.filter(entry => typeof entry.body === "string" && entry.body);
ck("quotes 页 Search 响应体最多有界保留两份", retainedBodies.length <= 2,
  "retained=" + retainedBodies.length);
ck("quotes 页保留最新 Search 响应体", retainedBodies.some(entry => entry.body === JSON.stringify({ seq: 3 })),
  JSON.stringify(retainedBodies.map(entry => entry.body)));
const homeHarness = installCaptureHarness("/home");
captureOne(homeHarness, "SearchTimeline", searchBody);
ck("非 quotes 页 SearchTimeline 仍不持体", homeHarness.window.__ymGqlHook.entries[0]?.body === null,
  JSON.stringify(homeHarness.window.__ymGqlHook.entries[0] || null));

console.log(`${pass} pass, ${failn} fail`);
process.exit(failn ? 1 : 0);
