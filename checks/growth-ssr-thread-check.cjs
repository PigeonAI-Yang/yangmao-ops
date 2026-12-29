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

function makeXwebPayload() {
  const tweet = (id, text, screenName, verified) => ({
    rest_id: id, legacy: {},
    details: { full_text: text, created_at_ms: 1700000000000 + Number(id.slice(-3)) },
    core: { user_results: { result: { core: { screen_name: screenName }, verification: { is_blue_verified: verified } } } },
  });
  return { data: { threaded_conversation_with_injections_v2: { instructions: [
    { __typename: "TimelineAddEntries", entries: [
      { entry_id: "tweet-" + FOCAL, sort_index: "1",
        content: { __typename: "TimelineTimelineItem", content: { __typename: "TimelineTweet", tweet_results: { result: tweet(FOCAL, ROOT_TEXT, "alice", true) } } } },
      { entry_id: "conversationthread-222", sort_index: "2",
        content: { __typename: "TimelineTimelineModule", items: [
          { item: { content: { tweet_results: { result: tweet("222", REPLY_TEXT, "bob", false) } } } },
        ] } },
    ] },
  ] } } };
}

function makeXwebOperationHtml(variables) {
  const encoded = JSON.stringify(variables).replace(/"/g, '\\"');
  return '<!DOCTYPE html><html><body><script>key:"QWEBID12345' + encoded +
    '",name:"TweetDetail";</script></body></html>';
}

function makeHtml(payload) {
  return "<!DOCTYPE html><html><body><script>var x={kind:0," +
    "value:" + JSON.stringify(JSON.stringify(payload)) +
    "};</script></body></html>" + " ".repeat(2048);
}

async function runScan(html, { status = 200, documentSsr = true, probe = null, hangFetch = false, hangText = false, fetcher = null, template = null } = {}) {
  // 假时钟：负例走模板等待循环时立即推进 Date.now，不真睡 26 秒。
  let now = Date.parse("2026-12-22T10:00:00Z");
  class FakeDate extends Date {
    constructor(...a) { if (a.length === 0) super(now); else super(...a); }
    static now() { return now; }
  }
  const timers = [];
  const ctx = {
    console, AbortController, URL, URLSearchParams, JSON, Math,
    Date: FakeDate,
    setTimeout: (fn, ms) => {
      const timer = { fn, due: now + (ms || 0), cancelled: false };
      timers.push(timer);
      return timer;
    },
    clearTimeout: (timer) => { if (timer) timer.cancelled = true; },
    window: { __ymGqlHook: { template: () => template, entries: [], shadow: { batches: [] } } },
    document: { cookie: "ct0=test-csrf", readyState: "complete", visibilityState: "hidden",
      getElementsByTagName: tag => tag === "script" && documentSsr ? [{ textContent: html }] : [] },
    location: { href: "https://x.com/alice/status/" + FOCAL + "?sort_replies=recency" },
    fetch: async (url) => { ctx.fetchCalls = (ctx.fetchCalls || 0) + 1;
      ctx.fetchUrls = ctx.fetchUrls || [];
      ctx.fetchUrls.push(String(url));
      if (fetcher) return fetcher(url);
      if (hangFetch) return new Promise(() => {});
      return { status, text: async () => hangText ? new Promise(() => {}) : html, json: async () => JSON.parse(html) }; },
  };
  vm.createContext(ctx);
  vm.runInContext(SRC, ctx);
  const scanPromise = ctx.chromeGrowthApiScan({ focalTweetId: FOCAL, budget_ms: 9000 });
  let finished = false;
  let raw = null;
  let scanError = null;
  scanPromise.then(value => { finished = true; raw = value; }, error => { finished = true; scanError = error; });
  for (let guard = 0; guard < 1000 && !finished; guard++) {
    await new Promise(resolve => setImmediate(resolve));
    if (finished) break;
    const pending = timers.filter(timer => !timer.cancelled);
    if (!pending.length) {
      await new Promise(resolve => setTimeout(resolve, 1));
      continue;
    }
    pending.sort((a, b) => a.due - b.due);
    const timer = pending[0];
    timer.cancelled = true;
    now = Math.max(now, timer.due);
    timer.fn();
  }
  if (!finished) throw new Error("scan harness event loop stalled");
  if (scanError) throw scanError;
  if (probe) {
    probe.fetchCalls = ctx.fetchCalls || 0;
    probe.fetchUrls = ctx.fetchUrls || [];
  }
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
  // 5b. 同页 refetch 永悬（事故根形）→ 内部 SSR 超时收口，随后静态 TweetDetail 合同继续扫描，不外层烧满扫描预算
  {
    const apiPayload = makePayload({ shape: "old" });
    const hangingSsrFetcher = async (url) => {
      const text = String(url);
      if (text.startsWith("https://x.com/i/web/status/")) return new Promise(() => {});
      if (text.includes("/i/api/graphql/dQDdKtt882nl-Km98FJGSQ/TweetDetail"))
        return { status: 200, text: async () => JSON.stringify(apiPayload), json: async () => apiPayload };
      return { status: 404, text: async () => "not found", json: async () => ({}) };
    };
    const j = await runScan("<html><body>" + "x".repeat(3000) + "</body></html>", { documentSsr: false, fetcher: hangingSsrFetcher });
    ck("refetch 永悬后静态合同扫描成功", j.status === "scanned", j.status);
    ck("refetch 永悬保留 ssr timeout 证据", j.diagnostics?.ssr?.error === "timeout", JSON.stringify(j.diagnostics?.ssr));
    const hangingTextSsrFetcher = async (url) => {
      const text = String(url);
      if (text.startsWith("https://x.com/i/web/status/"))
        return { status: 200, text: async () => new Promise(() => {}), json: async () => ({}) };
      if (text.includes("/i/api/graphql/dQDdKtt882nl-Km98FJGSQ/TweetDetail"))
        return { status: 200, text: async () => JSON.stringify(apiPayload), json: async () => apiPayload };
      return { status: 404, text: async () => "not found", json: async () => ({}) };
    };
    const body = await runScan("<html><body>" + "x".repeat(3000) + "</body></html>", { documentSsr: false, fetcher: hangingTextSsrFetcher });
    ck("response.text 永悬同样收口并扫描", body.status === "scanned" && body.diagnostics?.ssr?.error === "timeout",
      JSON.stringify({ status: body.status, ssr: body.diagnostics?.ssr }));
  }
  // 5c. x-web Relay SSR operation 记录 → 还原 queryId/变量模板，直接合成 TweetDetail API；新蛇形/深包装形状可解析
  {
    const probe = {};
    const apiPayload = makeXwebPayload();
    apiPayload.data.threaded_conversation_with_injections_v2.instructions[0].entries.push({
      entry_id: "cursor-bottom-1", sort_index: "9",
      content: { __typename: "TimelineTimelineCursor", cursor_type: "Bottom", value: "XWEB_CURSOR" },
    });
    const xwebHtml = makeXwebOperationHtml({
      focalTweetId: "0", rankingMode: "Relevance", withFocalTweet: true,
      cursor: "SSR_CURSOR", __relay_internal__pv__TestSwitch: true,
    });
    let apiUrl = null;
    const apiUrls = [];
    const j = await runScan("<html><body>empty</body></html>", {
      documentSsr: false,
      probe,
      fetcher: async (url) => {
        const text = String(url);
        if (text.startsWith("https://x.com/i/web/status/")) {
          return { status: 200, text: async () => xwebHtml, json: async () => ({}) };
        }
        if (text.includes("/i/api/graphql/QWEBID12345/TweetDetail")) {
          apiUrl = apiUrl || text;
          apiUrls.push(text);
          return { status: 200, text: async () => JSON.stringify(apiPayload), json: async () => apiPayload };
        }
        return { status: 404, text: async () => "not found", json: async () => ({}) };
      },
    });
    ck("x-web operation 扫描成功", j.status === "scanned", JSON.stringify(j).slice(0, 300));
    ck("x-web transport=api_synthetic", j.transport === "api_synthetic", j.transport);
    ck("x-web 深包装 root/reply 解析", j.root?.text === ROOT_TEXT && j.replies?.[0]?.text === REPLY_TEXT,
      JSON.stringify({ root: j.root, replies: j.replies }));
    ck("x-web 先取 /i/web/status 再取 GraphQL", probe.fetchUrls?.[0]?.startsWith("https://x.com/i/web/status/") && Boolean(apiUrl),
      JSON.stringify(probe.fetchUrls));
    ck("x-web SSR 诊断记录 query id", j.diagnostics?.ssr?.operation?.query_id === "QWEBID12345", JSON.stringify(j.diagnostics?.ssr));
    const sent = apiUrl ? JSON.parse(new URL(apiUrl).searchParams.get("variables") || "{}") : {};
    ck("x-web 变量覆盖 focal/ranking 且保留 Relay 开关",
      sent.focalTweetId === FOCAL && sent.rankingMode === "Recency" && sent.withFocalTweet === true && sent.__relay_internal__pv__TestSwitch === true,
      JSON.stringify(sent));
    ck("x-web 首页 cursor 置 null", sent.cursor === null, JSON.stringify(sent));
    const second = apiUrls[1] ? JSON.parse(new URL(apiUrls[1]).searchParams.get("variables") || "{}") : {};
    ck("x-web 蛇形 Bottom cursor 触发第二页", second.cursor === "XWEB_CURSOR", JSON.stringify({ apiUrls, second }));
  }
  // 5d. 既有 hydration 模板路径不回归：模板优先、变量覆盖 focal/ranking、首页 cursor 删除
  {
    const probe = {};
    const apiPayload = makePayload({ shape: "old" });
    const templateVars = { focalTweetId: "0", rankingMode: "Relevance", cursor: "TEMPLATE_CURSOR", withQuickPromoteEligibilityTweetFields: true };
    const templateUrl = "https://x.com/i/api/graphql/OLDQUERYID/TweetDetail?variables=" + encodeURIComponent(JSON.stringify(templateVars));
    let apiUrl = null;
    const j = await runScan("<html><body>empty</body></html>", {
      documentSsr: false,
      probe,
      template: { url: templateUrl },
      fetcher: async (url) => {
        if (!apiUrl) apiUrl = String(url);
        return { status: 200, text: async () => JSON.stringify(apiPayload), json: async () => apiPayload };
      },
    });
    ck("hydration 模板扫描成功", j.status === "scanned", JSON.stringify(j).slice(0, 240));
    ck("hydration 模板直取 API 不做 SSR refetch", apiUrl && apiUrl.includes("/OLDQUERYID/TweetDetail") && (probe.fetchUrls || []).every(u => u.includes("/OLDQUERYID/TweetDetail")), JSON.stringify(probe.fetchUrls));
    const sent = apiUrl ? JSON.parse(new URL(apiUrl).searchParams.get("variables") || "{}") : {};
    ck("hydration 模板变量覆盖且删除 cursor",
      sent.focalTweetId === FOCAL && sent.rankingMode === "Recency" && !("cursor" in sent) && sent.withQuickPromoteEligibilityTweetFields === true,
      JSON.stringify(sent));
  }
  // 5e. SSR operation 缺席 → 静态 TweetDetail 合同兜底；variables/features/fieldToggles 完整，兼容 tweetResult.result.timeline 根
  {
    const probe = {};
    const threaded = makePayload({ shape: "old" }).data.threaded_conversation_with_injections_v2;
    const apiPayload = { data: { tweetResult: { result: { timeline: { instructions: threaded.instructions } } } } };
    let apiUrl = null;
    const j = await runScan("<html><body>empty</body></html>", {
      documentSsr: false,
      probe,
      fetcher: async (url) => {
        const text = String(url);
        if (text.startsWith("https://x.com/i/web/status/"))
          return { status: 200, text: async () => "<html><body>no operation</body></html>", json: async () => ({}) };
        if (text.includes("/i/api/graphql/dQDdKtt882nl-Km98FJGSQ/TweetDetail")) {
          apiUrl = apiUrl || text;
          return { status: 200, text: async () => JSON.stringify(apiPayload), json: async () => apiPayload };
        }
        return { status: 404, text: async () => "not found", json: async () => ({}) };
      },
    });
    ck("静态 TweetDetail 合同扫描成功", j.status === "scanned", JSON.stringify(j).slice(0, 300));
    ck("静态合同 transport=api_synthetic", j.transport === "api_synthetic", j.transport);
    ck("tweetResult.result.timeline 根可解析", j.root?.text === ROOT_TEXT && j.replies?.[0]?.text === REPLY_TEXT,
      JSON.stringify({ root: j.root, replies: j.replies }));
    ck("静态合同先取 /i/web/status 再取 GraphQL", probe.fetchUrls?.[0]?.startsWith("https://x.com/i/web/status/") && Boolean(apiUrl),
      JSON.stringify(probe.fetchUrls));
    ck("静态合同诊断记录 source", j.diagnostics?.ssr?.operation?.source === "static_tweetdetail_contract",
      JSON.stringify(j.diagnostics?.ssr));
    const sentUrl = apiUrl ? new URL(apiUrl) : null;
    const sent = sentUrl ? JSON.parse(sentUrl.searchParams.get("variables") || "{}") : {};
    const features = sentUrl ? JSON.parse(sentUrl.searchParams.get("features") || "{}") : {};
    const toggles = sentUrl ? JSON.parse(sentUrl.searchParams.get("fieldToggles") || "{}") : {};
    ck("静态合同变量覆盖 focal/ranking 且首页无 cursor",
      sent.focalTweetId === FOCAL && sent.rankingMode === "Recency" && sent.count === 40 && !("cursor" in sent),
      JSON.stringify(sent));
    ck("静态合同 features/fieldToggles 齐备",
      features.responsive_web_graphql_timeline_navigation_enabled === true && features.longform_notetweets_consumption_enabled === true &&
      toggles.withArticleRichContentState === true && toggles.withArticlePlainText === false,
      JSON.stringify({ features, toggles }));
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
