// growth-ssr-thread harness（12-22 关注线 thread 阶段 SSR 兜底回归门）。
// X Thread 页 12-20 后不再发 TweetDetail XHR（__ymGqlHook entriestotal=0），模板恒缺席，
// 旧合成 API 路径全落 template_timeout→thread_unconfirmed。修复：chromeGrowthApiScan 在
// 模板缺席时读页面 SSR 内嵌 GraphQL 响应（value:"{\"data\":{\"threaded_conversation_with_injections_v2\":...}}），
// 归一 entry_id/sort_index/cursor_type 并兼容新形状 details.full_text/details.created_at_ms/verification.is_blue_verified；
// transport 如实记 ssr_embedded。本 harness 从真实 growth-api.js 提取函数在 vm 跑。
const fs = require("fs");
const vm = require("vm");
const path = require("path");

const SRC = fs.readFileSync(path.join(__dirname, "..", "browser-extension", "growth-api.js"), "utf8");
let pass = 0, failn = 0;
function ck(name, cond, extra) {
  if (cond) pass++;
  else { failn++; console.log("FAIL", name, extra || ""); }
}

const FOCAL = "123456789012345678";
const ROOT_TEXT = "root body text";
const REPLY_TEXT = "reply body text";

function makePayload({ shape = "new", withFocal = true, replies = 1 } = {}) {
  const tweet = (id, text, screenName, verified) => shape === "new"
    ? { rest_id: id, legacy: {}, details: { full_text: text, created_at_ms: 1700000000000 + Number(id.slice(-3)) },
        core: { user_results: { result: { core: { screen_name: screenName }, verification: { is_blue_verified: verified } } } } }
    : { rest_id: id, legacy: { full_text: text, created_at: "2023-11-14T22:13:20.000Z" },
        core: { user_results: { result: { core: { screen_name: screenName }, is_blue_verified: verified } } } };
  const entries = [];
  if (withFocal) entries.push({
    entry_id: "tweet-" + FOCAL, sort_index: "1",
    content: { __typename: "TimelineTimelineItem", itemContent: { tweet_results: { result: tweet(FOCAL, ROOT_TEXT, "alice", true) } } },
  });
  if (replies > 0) entries.push({
    entry_id: "conversationthread-222", sort_index: "2",
    content: { __typename: "TimelineTimelineModule", items: [
      { item: { itemContent: { tweet_results: { result: tweet("222", REPLY_TEXT, "bob", false) } } } },
    ] },
  });
  entries.push({ entry_id: "cursor-bottom-1", sort_index: "9",
    content: { __typename: "TimelineTimelineCursor", cursor_type: "Bottom", value: "CURSOR" } });
  return { data: { threaded_conversation_with_injections_v2: { instructions: [
    { __typename: "TimelineClearCache" },
    { __typename: "TimelineAddEntries", entries },
    { __typename: "TimelineTerminateTimeline", direction: "Top" },
  ] } } };
}

function makeHtml(payload) {
  return "<!DOCTYPE html><html><body><script>var x={kind:0," +
    "value:" + JSON.stringify(JSON.stringify(payload)) +
    "};</script></body></html>" + " ".repeat(2048);
}

async function runScan(html, { status = 200, documentSsr = true, probe = null, hangFetch = false, hangText = false } = {}) {
  // 假时钟：负例走模板等待循环时立即推进 Date.now，不真睡 26 秒。
  let now = Date.parse("2026-12-22T10:00:00Z");
  class FakeDate extends Date {
    constructor(...a) { if (a.length === 0) super(now); else super(...a); }
    static now() { return now; }
  }
  const ctx = {
    console, clearTimeout, AbortController, URL, URLSearchParams, JSON, Math,
    Date: FakeDate,
    setTimeout: (fn, ms) => { now += (ms || 0); fn(); return 0; },
    window: { __ymGqlHook: { template: () => null, entries: [], shadow: { batches: [] } } },
    document: { cookie: "", readyState: "complete", visibilityState: "hidden",
      getElementsByTagName: tag => tag === "script" && documentSsr ? [{ textContent: html }] : [] },
    location: { href: "https://x.com/alice/status/" + FOCAL + "?sort_replies=recency" },
    fetch: async () => { ctx.fetchCalls = (ctx.fetchCalls || 0) + 1;
      if (hangFetch) return new Promise(() => {});
      return { status, text: async () => hangText ? new Promise(() => {}) : html, json: async () => JSON.parse(html) }; },
  };
  vm.createContext(ctx);
  vm.runInContext(SRC, ctx);
  const raw = await ctx.chromeGrowthApiScan({ focalTweetId: FOCAL, budget_ms: 9000 });
  if (probe) probe.fetchCalls = ctx.fetchCalls || 0;
  return JSON.parse(raw);
}

(async () => {
  // 1. 新形状（SSR 内嵌）→ scanned + ssr_embedded + 正文/回复/蓝标/诊断
  {
    const probe = {};
    const j = await runScan(makeHtml(makePayload({ shape: "new" })), { probe });
    ck("新形状 status=scanned", j.status === "scanned", j.status);
    ck("transport=ssr_embedded", j.transport === "ssr_embedded", j.transport);
    ck("root 文本来自 details.full_text", j.root && j.root.text === ROOT_TEXT, JSON.stringify(j.root));
    ck("replies 1 条", Array.isArray(j.replies) && j.replies.length === 1, JSON.stringify(j.replies));
    ck("reply 文本/url", j.replies?.[0]?.text === REPLY_TEXT && j.replies?.[0]?.url === "https://x.com/bob/status/222", JSON.stringify(j.replies?.[0]));
    ck("verified 取 verification.is_blue_verified=false", j.replies?.[0]?.verified === false);
    ck("diagnostics: fetches=1 entries_seen=3 malformed=0",
      j.diagnostics?.fetches === 1 && j.diagnostics?.entries_seen === 3 && j.diagnostics?.malformed === 0,
      JSON.stringify(j.diagnostics));
    ck("pagination_end=ssr_embedded_first_page", j.diagnostics?.pagination_end === "ssr_embedded_first_page", j.diagnostics?.pagination_end);
    ck("document SSR 直读不再同页重取", probe.fetchCalls === 0, probe.fetchCalls);
    ck("SSR 诊断记录 document source", j.diagnostics?.ssr?.source === "document", JSON.stringify(j.diagnostics?.ssr));
  }
  // 2. 旧形状（legacy.full_text / created_at / is_blue_verified）兼容
  {
    const j = await runScan(makeHtml(makePayload({ shape: "old" })));
    ck("旧形状 status=scanned", j.status === "scanned", j.status);
    ck("旧形状 root 文本", j.root && j.root.text === ROOT_TEXT, JSON.stringify(j.root));
    ck("旧形状 replies+verified=false(is_blue_verified 读取)", j.replies?.length === 1 && j.replies?.[0]?.verified === false, JSON.stringify(j.replies));
  }
  // 3. 缺焦点帖条目 → 归一拒绝 → 不进 scanned
  {
    const j = await runScan(makeHtml(makePayload({ withFocal: false })));
    ck("缺 focal 条目不返回 scanned", j.status !== "scanned", j.status);
  }
  // 4. 非 200 → 不返回 scanned
  {
    const j = await runScan(makeHtml(makePayload()), { status: 500, documentSsr: false });
    ck("HTTP 500 不返回 scanned", j.status !== "scanned", j.status);
  }
  // 5. 无 SSR 载荷（HTML 里没有 marker）→ 不返回 scanned
  {
    const j = await runScan("<html><body>" + "x".repeat(3000) + "</body></html>", { documentSsr: false });
    ck("无 SSR 载荷不返回 scanned", j.status !== "scanned", j.status);
  }
  // 5b. 同页 refetch 永悬（事故根形）→ 内部 SSR 超时收口，返回 template_timeout 证据，不外层烧满扫描预算
  {
    const j = await runScan("<html><body>" + "x".repeat(3000) + "</body></html>", { documentSsr: false, hangFetch: true });
    ck("refetch 永悬不返回 scanned", j.status === "template_timeout", j.status);
    ck("refetch 永悬保留 ssr timeout 证据", j.ssr?.error === "timeout", JSON.stringify(j.ssr));
    const body = await runScan("<html><body>" + "x".repeat(3000) + "</body></html>", { documentSsr: false, hangText: true });
    ck("response.text 永悬同样收口", body.status === "template_timeout" && body.ssr?.error === "timeout",
      JSON.stringify({ status: body.status, ssr: body.ssr }));
  }
  // 6. 零回复（只有根帖+cursor）→ scanned, replies 0
  {
    const j = await runScan(makeHtml(makePayload({ replies: 0 })));
    ck("零回复也是 scanned 且 replies=[]", j.status === "scanned" && Array.isArray(j.replies) && j.replies.length === 0, JSON.stringify(j).slice(0, 200));
  }
  // 7. 接线断言：证据 transport 透传
  const chrome = fs.readFileSync(path.join(__dirname, "..", "browser-extension", "growth-chrome.js"), "utf8");
  ck("growth-chrome 读取 result.transport", chrome.includes('scan.transport=result.transport==="ssr_embedded"?"ssr_embedded":"api_synthetic";'));
  ck("growth-chrome api_scan.transport 用 scan.transport", chrome.includes('transport:scan.transport==="ssr_embedded"?"ssr_embedded":"api_synthetic",'));
  ck("内层扫描预算随 runInjection 剩余预算传入", chrome.includes('budget_ms:scanBudget'));
  ck("browser_tab_error 保留底层失败证据", chrome.includes('growthApiScanFailureEvidence(job,error,"injection")'));
  const rust = fs.readFileSync(path.join(__dirname, "..", "src", "growth_chrome.rs"), "utf8");
  ck("服务端接受 ssr_embedded", rust.includes('matches!(*t,"api_synthetic"|"ssr_embedded")'));
  ck("服务端回传实际 transport", rust.includes('json!({"transport":transport,"ranking_mode":"Recency",'));

  console.log(`${pass} pass, ${failn} fail`);
  process.exit(failn ? 1 : 0);
})();
