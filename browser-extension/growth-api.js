// XHR 扫描二期：MAIN world GraphQL 捕获与合成回复拉取。
//
// 本文件有两个身份（刻意共置）：
// 一、作为 x.com 全站静态 content script（manifest content_scripts, document_start, world MAIN）：
//     只在 MAIN world 页面上下文安装被动的 XHR/fetch 捕获钩——record only，绝不修改、不重发任何平台请求。
// 二、作为 service worker importScripts 一员：
//     只提供函数定义（chromeGrowthApiScan 等）给扩展侧 chrome.scripting.executeScript 注入用。
//     service worker 自身没有任何 window/document，安装钩被环境守卫跳过，不执行。
//
// 设计实证依据（2026-12-09 probe 链）：
// - TweetDetail 首屏 hydration XHR 在 hidden 标签照样发出（水合病灶只挡懒加载挂载与滚动分页）；
// - TweetDetail 响应体含全部回复字段（rest_id/full_text/screen_name/is_blue_verified/created_at）；
// - rankingMode=Recency 是纯 API 参数，排序证据由合成请求本身构成，强于 DOM 菜单确认链；
// - 分页沿 Bottom 游标最多三页，终止原因逐页落诊断（cursor_dead_end/page_limit 等），
//   游标是否死路由生产证据终审，不再预设结论。

const GROWTH_X_BEARER = "AAAAAAAAAAAAAAAAAAAAANRILgAAAAAAnNwIzUejRCOuH5E6I8xnZz4puTs%3D1Zv7ttfk8LF81IUq16cHjhLTvJu4FA33AGWWjCpTnA";
const GROWTH_GQL_MAX_ENTRIES = 48;
const GROWTH_GQL_MAX_BODY = 400000;

function growthInstallApiCapture() {
  if (window.__ymGqlHook && window.__ymGqlHook.version === 1) return;
  const entries = [];
  window.__ymGqlHook = {
    version: 1,
    entries,
    installedAt: Date.now(),
    stat() {
      return {
        version: this.version,
        count: entries.length,
        ops: entries.map(e => e.op),
        tweetDetails: entries.filter(e => e.op === "TweetDetail").map(e => ({ status: e.status, bytes: e.bytes })),
      };
    },
    template(focalTweetId) {
      for (const e of entries) {
        if (e.op !== "TweetDetail" || e.status !== 200) continue;
        try {
          const vars = JSON.parse(new URL(e.url).searchParams.get("variables") || "{}");
          if (String(vars.focalTweetId) === String(focalTweetId)) return { url: e.url };
        } catch { /* 下一个候选 */ }
      }
      return null;
    },
  };
  const opOf = url => {
    const match = /\/i\/api\/graphql\/[A-Za-z0-9_-]+\/([A-Za-z][A-Za-z0-9_]{0,63})/.exec(String(url));
    return match ? match[1] : null;
  };
  const record = (url, method, status, text) => {
    const op = opOf(url);
    if (!op) return;
    const truncated = typeof text === "string" && text.length > GROWTH_GQL_MAX_BODY;
    entries.push({
      op, url: String(url).slice(0, 4000), method, status,
      bytes: typeof text === "string" ? text.length : 0,
      truncated,
      // 响应体只在同 focal 调试时需要；模板只需要 URL（queryId+features）。
      // 常态不持体——全站 x.com 标签都在跑此钩，持体是纯内存税。
      body: null,
      observedAt: Date.now(),
    });
    if (entries.length > GROWTH_GQL_MAX_ENTRIES) entries.splice(0, entries.length - GROWTH_GQL_MAX_ENTRIES);
  };
  const originalOpen = XMLHttpRequest.prototype.open;
  const originalSend = XMLHttpRequest.prototype.send;
  XMLHttpRequest.prototype.open = function (method, url, ...rest) {
    this.__ymGqlUrl = String(url);
    return originalOpen.call(this, method, url, ...rest);
  };
  XMLHttpRequest.prototype.send = function (...args) {
    if (this.__ymGqlUrl && opOf(this.__ymGqlUrl)) {
      this.addEventListener("load", () => {
        try { record(this.__ymGqlUrl, "xhr", this.status, typeof this.responseText === "string" ? this.responseText : null); }
        catch { /* 捕获失败不影响页面 */ }
      });
    }
    return originalSend.apply(this, args);
  };
  const originalFetch = window.fetch;
  window.fetch = function (...args) {
    const input = args[0];
    const url = typeof input === "string" ? input : input && input.url ? String(input.url) : "";
    const promise = originalFetch.apply(this, args);
    if (url && opOf(url)) {
      promise.then(response => {
        response.clone().text().then(text => record(url, "fetch", response.status, text)).catch(() => {});
      }).catch(() => {});
    }
    return promise;
  };
}

// 在 MAIN world 执行的完整一帖扫描：等模板（真实 hydration 捕获）→合成 recency 请求→
// 解析 entries。返回 JSON 字符串（executeScript 结果传输形状与 ISOLATED 探针一致）。
// 失败一律返回结构化 status，绝不抛给页面。
async function chromeGrowthApiScan(options) {
  const out = (status, fields = {}) => JSON.stringify({ status, ...fields });
  const bearer = "AAAAAAAAAAAAAAAAAAAAANRILgAAAAAAnNwIzUejRCOuH5E6I8xnZz4puTs%3D1Zv7ttfk8LF81IUq16cHjhLTvJu4FA33AGWWjCpTnA";
  const sleeping = ms => new Promise(resolve => setTimeout(resolve, ms));
  const hook = window.__ymGqlHook;
  if (!hook || typeof hook.template !== "function") return out("hook_uninstalled");
  const focalId = String(options.focalTweetId);
  const templateDeadline = Date.now() + 26000;
  let template = hook.template(focalId);
  while (!template && Date.now() < templateDeadline) {
    await sleeping(600);
    template = hook.template(focalId);
  }
  if (!template) return out("template_timeout");
  let base;
  try {
    base = new URL(template.url);
  } catch {
    return out("template_malformed");
  }
  let variables;
  try {
    variables = JSON.parse(base.searchParams.get("variables") || "{}");
  } catch {
    return out("template_malformed");
  }
  variables.focalTweetId = focalId;
  variables.rankingMode = "Recency";
  delete variables.cursor;
  base.searchParams.set("variables", JSON.stringify(variables));
  const ct0 = (document.cookie.match(/(?:^|; )ct0=([^;]+)/) || [])[1];
  if (!ct0) return out("credentials_unconfirmed");
  const headers = {
    "authorization": "Bearer " + decodeURIComponent(bearer),
    "x-csrf-token": ct0,
    "x-twitter-active-user": "yes",
    "x-twitter-auth-type": "OAuth2Session",
  };
  // 分页化（2026-12-09 修复 B）：首屏之外沿 TimelineTimelineCursor(Bottom) 继续拉取。
  // 「回传游标的第二页恒为空」的旧设计结论由生产证据终审——终止原因逐页落诊断：
  // 若游标确为死路，每帖将在第二页零新回复即停，pages 诊断留证，不空转。
  const fetchErrors = [];
  // item 209 随访 1（CTO 定法一）：fetches 只记成功页的真实拉取数——它是
  // 「扫描实际拿到几页证据」的语义，与服务端校验域（1..=6）咬合；重试
  // 是传输噪声不是证据，单列 retry_attempts 诊断不进咬合域。否则劣化
  // 网络下越诚实的重试越被 409 拒收，数据损失恰发生在最该保的路径。
  let successFetches = 0;
  let retryAttempts = 0;
  const fetchPage = async (url) => {
    for (let attempt = 0; attempt < 3; attempt++) {
      if (attempt) await sleeping(1200 * attempt);
      if (attempt) retryAttempts++;
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 20000);
      try {
        const response = await fetch(url, {
          credentials: "include",
          headers,
          signal: controller.signal,
        });
        if (response.status === 200) {
          successFetches++;
          return await response.json();
        }
        fetchErrors.push({ attempt, http_status: response.status });
      } catch (error) {
        fetchErrors.push({ attempt, error: error && error.name === "AbortError" ? "timeout" : "network" });
      } finally {
        clearTimeout(timer);
      }
    }
    return null;
  };
  const first = await fetchPage(base.toString());
  if (!first) {
    const statuses = fetchErrors.map(e => e.http_status).filter(Number.isSafeInteger);
    if (statuses.length && statuses.every(s => s === 401 || s === 403))
      return out("api_credentials_rejected", { fetch_errors: fetchErrors });
    if (statuses.length && statuses.every(s => s === 429))
      return out("rate_limit", { fetch_errors: fetchErrors });
    return out("api_scan_unconfirmed", { fetch_errors: fetchErrors });
  }
  const firstInstructions = first?.data?.threaded_conversation_with_injections_v2?.instructions;
  if (!Array.isArray(firstInstructions)) return out("api_scan_unconfirmed", { shape: "no_instructions" });
  const firstEntries = firstInstructions.find(i => i.type === "TimelineAddEntries");
  if (!firstEntries || !Array.isArray(firstEntries.entries)) return out("api_scan_unconfirmed", { shape: "no_add_entries" });
  const parseEpoch = value => {
    const ms = Date.parse(value || "");
    return Number.isFinite(ms) ? ms : null;
  };
  const replies = [];
  const seen = new Set();
  let root = null;
  let promoted = 0;
  let unrelated = 0;
  let malformed = 0;
  let orderViolations = 0;
  let lastEpoch = null;
  const collect = (itemContent) => {
    if (!itemContent) return;
    const result = itemContent.tweet_results && itemContent.tweet_results.result;
    if (!result) return;
    const tweet = result.tweet || result;
    if (!tweet.rest_id) return;
    if (itemContent.promotedMetadata) { promoted++; return; }
    const legacy = tweet.legacy || {};
    const user = tweet.core && tweet.core.user_results && tweet.core.user_results.result;
    const screenName = user && user.core && user.core.screen_name;
    const text = typeof legacy.full_text === "string" ? legacy.full_text : "";
    const epoch = parseEpoch(legacy.created_at);
    if (String(tweet.rest_id) === focalId) {
      root = {
        text: text.slice(0, 2000),
        created_at: legacy.created_at || null,
      };
      return;
    }
    if (!screenName || !text || text.length > 2000) { malformed++; return; }
    if (seen.has(tweet.rest_id)) return;
    seen.add(tweet.rest_id);
    if (epoch !== null && lastEpoch !== null && epoch > lastEpoch) orderViolations++;
    if (epoch !== null) lastEpoch = epoch;
    replies.push({
      url: "https://x.com/" + screenName + "/status/" + tweet.rest_id,
      text,
      verified: user.is_blue_verified === true,
      epoch,
    });
  };
  const parseEntries = (entries) => {
    for (const entry of entries) {
      const entryId = String(entry.entryId || "");
      const content = entry.content || {};
      if (entryId.startsWith("tweet-" + focalId)) {
        collect(content.itemContent);
        continue;
      }
      if (entryId.startsWith("tweetdetailrelatedtweets")) { unrelated++; continue; }
      if (entryId.startsWith("conversationthread")) {
        for (const item of (content.items || [])) {
          collect(item.item && item.item.itemContent);
        }
        continue;
      }
      if (entryId.startsWith("tweet-")) collect(content.itemContent);
    }
  };
  const bottomCursorOf = (instructions) => {
    let cursor = null;
    const walk = (node, depth) => {
      if (!node || typeof node !== "object" || depth > 8) return;
      if (node.cursorType === "Bottom" && typeof node.value === "string") cursor = node.value;
      for (const value of Object.values(node)) {
        if (value && typeof value === "object") walk(value, depth + 1);
      }
    };
    walk(instructions, 0);
    return cursor;
  };
  const pageUrl = (cursor) => {
    const url = new URL(base.toString());
    const vars = JSON.parse(url.searchParams.get("variables") || "{}");
    if (cursor) vars.cursor = cursor; else delete vars.cursor;
    url.searchParams.set("variables", JSON.stringify(vars));
    return url.toString();
  };
  // 分页主循环：最多三页（含首屏）。去重靠 seen——平台回传重复或空页时
  // 新回复增量为零即停，绝不沿游标空转。服务端校验域 entries_seen<=200
  // 约束下，累计条目到 150 提前收束。
  const pages = [];
  let entriesSeen = 0;
  let paginationEnd = null;
  let payload = first;
  for (let pageIndex = 0; pageIndex < 3; pageIndex++) {
    const instructions = payload?.data?.threaded_conversation_with_injections_v2?.instructions;
    const addEntries = Array.isArray(instructions)
      ? instructions.find(i => i.type === "TimelineAddEntries")
      : null;
    if (!addEntries || !Array.isArray(addEntries.entries)) {
      paginationEnd = "page_shape_unconfirmed";
      break;
    }
    const before = replies.length;
    parseEntries(addEntries.entries);
    entriesSeen += addEntries.entries.length;
    const pageReplies = replies.length - before;
    pages.push({ entries: addEntries.entries.length, new_replies: pageReplies });
    if (replies.length >= 60) { paginationEnd = "reply_limit"; break; }
    const cursor = bottomCursorOf(instructions);
    if (!cursor) { paginationEnd = "cursor_absent"; break; }
    if (entriesSeen >= 150) { paginationEnd = "entries_cap"; break; }
    if (pageIndex >= 2) { paginationEnd = "page_limit"; break; }
    // 首屏零新回复也沿游标试一次——recency 首屏为空不等于无回复；
    // 但后续页零新增立即停（死游标实证）。
    if (pageReplies === 0 && pageIndex > 0) { paginationEnd = "cursor_dead_end"; break; }
    const next = await fetchPage(pageUrl(cursor));
    if (!next) { paginationEnd = "page_fetch_failed"; break; }
    payload = next;
  }
  if (!paginationEnd) paginationEnd = replies.length ? "replies_exhausted" : "cursor_absent";
  const stripped = replies.map(({ epoch, ...rest }) => rest);
  return out("scanned", {
    root,
    replies: stripped,
    diagnostics: {
      promoted,
      unrelated,
      malformed,
      order_violations: orderViolations,
      entries_seen: entriesSeen,
      fetches: successFetches,
      retry_attempts: retryAttempts,
      pages,
      pagination_end: paginationEnd,
      fetch_errors: fetchErrors,
      document_visibility: document.visibilityState,
    },
  });
}

// service worker importScripts 身份：只导出函数引用。
if (typeof globalThis !== "undefined") {
  globalThis.chromeGrowthApiScan = chromeGrowthApiScan;
  globalThis.growthInstallApiCapture = growthInstallApiCapture;
}

// 页面上下文身份：仅 x.com 文档里安装被动捕获钩。
// service worker 没有 window，本守卫天然跳过。
if (typeof window !== "undefined" && typeof document !== "undefined" &&
    /^(www\.)?(x|twitter)\.com$/.test(location.hostname)) {
  growthInstallApiCapture();
}
