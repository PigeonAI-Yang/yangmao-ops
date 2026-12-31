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
const GROWTH_GQL_QUOTE_SEARCH_BODY_MAX_KEPT = 2;
// HomeTimeline B shadow 测产（CTO msg_ad51133263e2 决议一）：被动解析既有水合
// 捕获，零合成请求。内存税纪律不变——不持响应体，只在捕获当帧解析出候选摘要
//（url+截断正文），整 body 随帧释放。缓冲容量有界：批次 30 条、候选累计 500、
// 跨批次去重集 3000（超出按插入序淘汰最旧一半）。
const GROWTH_SHADOW_MAX_BATCHES = 30;
const GROWTH_SHADOW_MAX_CANDIDATES = 500;
const GROWTH_SHADOW_MAX_BATCH_CANDIDATES = 80;
const GROWTH_SHADOW_MAX_SEEN = 3000;

function growthShadowParseEpoch(value) {
  const ms = Date.parse(value || "");
  return Number.isFinite(ms) ? ms : null;
}

// 12-23 X 改版后 GraphQL 请求路径从 /i/api/graphql/<id>/<op> 变为
// /graphql/<id>/<op>（api.x.com 域）；旧路径仍兼容。顶层函数供 harness 直测。
function growthOpOf(url) {
  const match = /\/(?:i\/api\/)?graphql\/[A-Za-z0-9_-]+\/([A-Za-z][A-Za-z0-9_]{0,63})/.exec(String(url));
  return match ? match[1] : null;
}

// 真实响应形状实证（2026-12-09 ht-full-body.json，357KB 真实水合响应）：
// data.home.home_timeline_urt.instructions → TimelineAddEntries → entries。
// entryId 四种：cursor-top/bottom-*（content 直接含 cursorType/value）、
// tweet-*（itemContent.tweet_results.result）、promoted-tweet-*（itemContent
// 有 promotedMetadata，过滤计数）、home-conversation-*（content.items 数组多帖）。
function growthParseHomeEntries(entries, out) {
  const collect = (itemContent) => {
    if (!itemContent) return;
    if (itemContent.promotedMetadata) { out.promoted++; return; }
    const result = itemContent.tweet_results && itemContent.tweet_results.result;
    if (!result) return;
    const tweet = result.tweet || result;
    if (!tweet.rest_id) { out.malformed++; return; }
    const legacy = tweet.legacy || {};
    const details = tweet.details || {};
    const user = tweet.core && tweet.core.user_results && tweet.core.user_results.result;
    const screenName = user && user.core && user.core.screen_name;
    // 12-20 新形状正文在 details.full_text；旧 API 形状 legacy.full_text 继续认。
    const text = typeof legacy.full_text === "string" ? legacy.full_text
      : typeof details.full_text === "string" ? details.full_text : "";
    if (!screenName || !text) { out.malformed++; return; }
    if (out.seenIds.has(tweet.rest_id)) { out.duplicates++; return; }
    out.seenIds.add(tweet.rest_id);
    if (out.seenIds.size > GROWTH_SHADOW_MAX_SEEN) {
      const drop = Math.floor(GROWTH_SHADOW_MAX_SEEN / 2);
      let i = 0;
      for (const id of out.seenIds) { if (i++ >= drop) break; out.seenIds.delete(id); }
    }
    if (out.candidates.length >= GROWTH_SHADOW_MAX_BATCH_CANDIDATES) { out.overflow++; return; }
    out.postEntries++;
    out.candidates.push({
      url: "https://x.com/" + screenName + "/status/" + tweet.rest_id,
      text: text.slice(0, 2000),
    });
  };
  for (const entry of entries) {
    // 12-23 新形状 entries 用 snake_case entry_id（旧 camelCase entryId 兼容）。
    const entryId = String(entry && (entry.entryId || entry.entry_id) || "");
    const content = entry && entry.content || {};
    if (entryId.startsWith("cursor-")) { out.cursors++; continue; }
    if (entryId.startsWith("home-conversation-")) {
      out.conversations++;
      for (const item of (content.items || [])) {
        collect(item && item.item && item.item.itemContent);
      }
      continue;
    }
    if (entryId.startsWith("tweet-") || entryId.startsWith("promoted-tweet-")) {
      collect(content.itemContent);
    }
  }
}

function growthParseHomeTimelineBody(text, shadow) {
  let data;
  try { data = JSON.parse(text); } catch { return null; }
  return growthParseHomeTimelineData(data, shadow);
}

// 已 parse 对象的共用入口：XHR 路径经 growthParseHomeTimelineBody 调本函数，
// SSR 路径（对象已在内存）直接调本函数，不重复序列化。
function growthParseHomeTimelineData(data, shadow) {
  const instructions = data && data.data && data.data.home &&
    data.data.home.home_timeline_urt && data.data.home.home_timeline_urt.instructions;
  if (!Array.isArray(instructions)) return null;
  // 12-23 新形状 instructions 只有 __typename 没有 type 字段（旧形状有 type，兼容保留）。
  const addEntries = instructions.find(i => i && (i.type === "TimelineAddEntries" || i.__typename === "TimelineAddEntries"));
  if (!addEntries || !Array.isArray(addEntries.entries)) return null;
  const out = {
    seenIds: shadow.seenIds,
    candidates: [],
    promoted: 0,
    malformed: 0,
    duplicates: 0,
    cursors: 0,
    conversations: 0,
    postEntries: 0,
    overflow: 0,
  };
  growthParseHomeEntries(addEntries.entries, out);
  return {
    entries: addEntries.entries.length,
    candidates: out.candidates,
    promoted: out.promoted,
    malformed: out.malformed,
    duplicates: out.duplicates,
    cursors: out.cursors,
    conversations: out.conversations,
    post_entries: out.postEntries,
    overflow: out.overflow,
  };
}

function growthInstallApiCapture() {
  if (window.__ymGqlHook && window.__ymGqlHook.version === 1) return;
  const entries = [];
  const shadow = {
    batches: [],
    seenIds: new Set(),
    candidateTotal: 0,
    template: null,
  };
  window.__ymGqlHook = {
    version: 1,
    entries,
    shadow,
    installedAt: Date.now(),
    stat() {
      return {
        version: this.version,
        count: entries.length,
        ops: entries.map(e => e.op),
        tweetDetails: entries.filter(e => e.op === "TweetDetail").map(e => ({ status: e.status, bytes: e.bytes })),
        shadowBatches: shadow.batches.length,
        shadowCandidates: shadow.candidateTotal,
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
  const opOf = growthOpOf;
  const record = (url, method, status, text) => {
    const op = opOf(url);
    if (!op) return;
    const truncated = typeof text === "string" && text.length > GROWTH_GQL_MAX_BODY;
    const quoteTimelinePage = typeof location !== "undefined" &&
      /^\/[^/]+\/status\/\d{15,20}\/quotes\/?$/.test(location.pathname || "");
    const retainSearchBody = quoteTimelinePage && status === 200 && !truncated &&
      (op === "SearchByRawQuery" || op === "SearchTimeline") && typeof text === "string";
    if (retainSearchBody) {
      const retained = entries.filter(entry => typeof entry.body === "string" && entry.body);
      if (retained.length >= GROWTH_GQL_QUOTE_SEARCH_BODY_MAX_KEPT) retained[0].body = null;
    }
    entries.push({
      op, url: String(url).slice(0, 4000), method, status,
      bytes: typeof text === "string" ? text.length : 0,
      truncated,
      // 响应体只在同 focal 调试时需要；模板只需要 URL（queryId+features）。
      // 常态不持体——全站 x.com 标签都在跑此钩，持体是纯内存税。/quotes 是
      // 唯一有界例外：Search 已被单用 transaction id 挡住，页自己的成功响应
      // 是只读对账唯一能复用的正向证据，最多留两份且绝不跨操作/页面泛化。
      body: retainSearchBody ? text : null,
      observedAt: Date.now(),
    });
    if (entries.length > GROWTH_GQL_MAX_ENTRIES) entries.splice(0, entries.length - GROWTH_GQL_MAX_ENTRIES);
    // shadow 测产捕获：HomeTimeline/HomeLatestTimeline 的水合响应在捕获当帧
    // 解析（parse 完的 JSON 随帧回收，不持体），候选摘要进滚动缓冲。
    // 带 cursor 变量的 GET 分页请求 URL 留档为合成段模板（CTO 决议二硬条件：
    // 合成请求 variables/features 必须逐字段拷贝自真实捕获，只允许改 cursor）。
    if ((op === "HomeTimeline" || op === "HomeLatestTimeline") && typeof text === "string") {
      try {
        const parsedUrl = new URL(url);
        const variables = JSON.parse(parsedUrl.searchParams.get("variables") || "{}");
        if (method === "xhr" || method === "fetch") {
          if (typeof variables.cursor === "string" && variables.cursor) {
            shadow.template = { op, url: String(url).slice(0, 4000), observed_at: Date.now() };
          }
        }
      } catch { /* 模板留档失败不影响捕获 */ }
      if (status === 200) {
        let parseFailed = false;
        try {
          const parsed = growthParseHomeTimelineBody(text, shadow);
          if (!parsed) parseFailed = true;
          if (parsed) {
            if (shadow.candidateTotal + parsed.candidates.length > GROWTH_SHADOW_MAX_CANDIDATES) {
              parsed.candidates = parsed.candidates.slice(0, Math.max(0, GROWTH_SHADOW_MAX_CANDIDATES - shadow.candidateTotal));
            }
            shadow.candidateTotal += parsed.candidates.length;
            shadow.batches.push({
              op,
              status,
              bytes: text.length,
              entries: parsed.entries,
              post_entries: parsed.post_entries,
              promoted: parsed.promoted,
              malformed: parsed.malformed,
              duplicates: parsed.duplicates,
              cursors: parsed.cursors,
              conversations: parsed.conversations,
              overflow: parsed.overflow,
              candidates: parsed.candidates,
              collected_at: Date.now(),
            });
            if (shadow.batches.length > GROWTH_SHADOW_MAX_BATCHES) {
              const dropped = shadow.batches.splice(0, shadow.batches.length - GROWTH_SHADOW_MAX_BATCHES);
              for (const batch of dropped) shadow.candidateTotal -= (batch.candidates || []).length;
            }
          }
        } catch {
          // 解析抛异常同属形状漂移，按 parse_failed 落账（比 parsed==null 更严重的漂移）。
          parseFailed = true;
        }
        if (parseFailed) {
          // CTO 签发硬条件 2（msg_1330bd3008fa）：status 200 但形状不匹配时解析返回
          // null，原形状什么都不 push——形状漂移完全不可见，测产窗中段发生即无声
          // 毁窗。parse_failed 标记批次无候选、entries=0、malformed=1（沿用服务端
          // 既有畸形计数域落账，不加列），batches_detail 留 parse_failed 骨架。
          shadow.batches.push({
            op, status, bytes: text.length, entries: 0, post_entries: 0,
            promoted: 0, malformed: 1, duplicates: 0, cursors: 0, conversations: 0,
            overflow: 0, parse_failed: true, candidates: [], collected_at: Date.now(),
          });
          if (shadow.batches.length > GROWTH_SHADOW_MAX_BATCHES) {
            const dropped = shadow.batches.splice(0, shadow.batches.length - GROWTH_SHADOW_MAX_BATCHES);
            for (const batch of dropped) shadow.candidateTotal -= (batch.candidates || []).length;
          }
        }
      } else {
        shadow.batches.push({ op, status, bytes: text.length, entries: 0, candidates: [], collected_at: Date.now() });
        if (shadow.batches.length > GROWTH_SHADOW_MAX_BATCHES) {
          shadow.batches.splice(0, shadow.batches.length - GROWTH_SHADOW_MAX_BATCHES);
        }
      }
    }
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

// 12-22 SSR 兜底：Thread 页 HTML 的 Relay 流里带完整 TweetDetail GraphQL 响应字符串
// （value:"{\"data\":{\"threaded_conversation_with_injections_v2\"...}}"）。取回反转义
// 成对象；entry_id/sort_index/cursor_type 归一成 camelCase，供既有解析共用。
// 形状不符/没有焦点帖条目一律 false/null，绝不造数据。
function growthSsrNormalizeThread(data, focalId) {
  const instructions = data?.data?.threaded_conversation_with_injections_v2?.instructions;
  if (!Array.isArray(instructions)) return false;
  let found = false;
  for (const item of instructions) {
    if (!item || item.__typename !== "TimelineAddEntries" || !Array.isArray(item.entries)) continue;
    if (!item.type) item.type = "TimelineAddEntries";
    for (const entry of item.entries) {
      if (!entry) continue;
      if (entry.entry_id && !entry.entryId) entry.entryId = entry.entry_id;
      if (entry.sort_index !== undefined && entry.sortIndex === undefined) entry.sortIndex = entry.sort_index;
      if (entry.content && entry.content.cursor_type && !entry.content.cursorType)
        entry.content.cursorType = entry.content.cursor_type;
      if (String(entry.entryId || "").startsWith("tweet-" + focalId)) found = true;
    }
  }
  return found;
}

function growthSsrExtractXwebEscapedLiteral(html, start) {
  if (typeof html !== "string" || html[start] !== "{") return null;
  let end = -1;
  let j = start + 1;
  while (j < html.length) {
    const c = html.charCodeAt(j);
    if (c === 92) { j += 2; continue; }
    if (c === 34) { end = j; break; }
    j++;
  }
  if (end < 0) return null;
  return { literal: html.slice(start, end).replace(/\\"/g, '"'), end };
}

function growthSsrExtractXwebOperation(html, operationName) {
  if (typeof html !== "string" || html.length > 8388608) return null;
  const recordPattern = /key:"([A-Za-z0-9_-]{10,44})\{/g;
  let match;
  while ((match = recordPattern.exec(html))) {
    const start = match.index + match[0].length - 1;
    const part = growthSsrExtractXwebEscapedLiteral(html, start);
    if (!part) continue;
    const tail = html.slice(part.end + 1, part.end + 180);
    const nameMatch = /^,name:"([A-Za-z][A-Za-z0-9_]*)"/.exec(tail);
    if (!nameMatch || nameMatch[1] !== operationName) continue;
    try {
      const variables = JSON.parse(part.literal);
      if (variables && typeof variables === "object") {
        return { queryId: match[1], operationName, variables };
      }
    } catch {}
  }
  return null;
}

function growthSsrExtractThreadPayload(html, focalId) {
  if (typeof html !== "string" || html.length < 2048 || html.length > 8388608) return null;
  const marker = '\\"threaded_conversation_with_injections_v2\\"';
  let at = html.indexOf(marker);
  while (at >= 0) {
    const v = html.lastIndexOf('value:"', at);
    if (v >= 0 && at - v < 40000 && html[v + 6] === '"') {
      const start = v + 6;
      let j = start + 1, closed = false;
      while (j < html.length) {
        const c = html.charCodeAt(j);
        if (c === 92) { j += 2; continue; }
        if (c === 34) { closed = true; break; }
        j++;
      }
      if (closed) {
        try {
          const data = JSON.parse(JSON.parse(html.slice(start, j + 1)));
          if (growthSsrNormalizeThread(data, focalId)) return data;
        } catch {}
      }
    }
    at = html.indexOf(marker, at + 1);
  }
  return null;
}

async function growthSsrThreadPayload(focalId, budgetMs) {
  const probe = { payload: null, source: null, html_bytes: 0, error: null, operation: null, operation_source: null };
  try {
    const scripts = document.getElementsByTagName("script");
    for (const script of scripts) {
      const html = script && script.textContent || "";
      if (!html.includes("threaded_conversation_with_injections_v2") && !html.includes('name:"TweetDetail"')) continue;
      probe.html_bytes = html.length;
      const data = growthSsrExtractThreadPayload(html, focalId);
      if (data) {
        probe.payload = data;
        probe.source = "document";
        return probe;
      }
      const operation = growthSsrExtractXwebOperation(html, "TweetDetail");
      if (operation) {
        probe.operation = operation;
        probe.operation_source = "document";
        return probe;
      }
    }
  } catch (error) {
    probe.error = "document_read";
  }
  const budget = Math.max(1200, Math.min(Number(budgetMs) || 8000, 12000));
  const controller = new AbortController();
  let timedOut = false;
  let timer = null;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
      reject(new Error("ssr_timeout"));
    }, budget);
  });
  try {
    const response = await Promise.race([
      fetch("https://x.com/i/web/status/" + encodeURIComponent(focalId), { credentials: "include", signal: controller.signal }),
      timeout,
    ]);
    if (response.status !== 200) {
      probe.error = "http_" + response.status;
      return probe;
    }
    const html = await Promise.race([response.text(), timeout]);
    probe.html_bytes = typeof html === "string" ? html.length : 0;
    const data = growthSsrExtractThreadPayload(html, focalId);
    if (data) {
      probe.payload = data;
      probe.source = "i_web_status_fetch";
      return probe;
    }
    const operation = growthSsrExtractXwebOperation(html, "TweetDetail");
    if (operation) {
      probe.operation = operation;
      probe.operation_source = "i_web_status_fetch";
    } else {
      probe.error = "payload_absent";
    }
  } catch (error) {
    probe.error = timedOut || (error && error.name === "AbortError") ? "timeout" : "network";
  } finally {
    clearTimeout(timer);
  }
  return probe;
}

// MAIN world 一次性 SSR 批次：fetch 当前 home 页 SSR HTML，解析出与 XHR shadow
// 批次同形状的 {op,status,bytes,entries,candidates,...}。op 如实标注
// HomeTimeline，加 transport 字段标明 ssr_embedded，不冒充 XHR 水合捕获。
// 与 chromeGrowthHomeShadowDrain 同为 executeScript world MAIN 注入目标；
// 每批只 fetch 一次（service worker 控制节奏），绝不循环拉取。
// seenIds 跨批次去重靠调用方传入的已见 ID 列表（MAIN world 闭包不持状态）。
// 函数体完全自包含：executeScript func 序列化注入，闭包不可达——
// SSR 提取、蛇形归一、entries 解析三步全部内联，与 content script 加载时序解耦。
async function chromeGrowthHomeSsrBatch(seenPostIds) {
  const out = (status, fields = {}) => JSON.stringify({ status, ...fields });
  // ---- 内联 growthSsrHomePayload：fetch SSR HTML 提取内嵌 home_timeline_urt 载荷 ----
  let data = null;
  let htmlBytes = 0;
  try {
    const response = await fetch(location.href, { credentials: "include" });
    if (response.status !== 200) return out("ssr_absent");
    const html = await response.text();
    if (typeof html !== "string" || html.length < 2048 || html.length > 8388608) return out("ssr_absent");
    htmlBytes = html.length;
    const marker = '\\"home_timeline_urt\\"';
    let at = html.indexOf(marker);
    while (at >= 0 && !data) {
      const v = html.lastIndexOf('value:"', at);
      if (v >= 0 && at - v < 40000 && html[v + 6] === '"') {
        const start = v + 6;
        let j = start + 1, closed = false;
        while (j < html.length) {
          const c = html.charCodeAt(j);
          if (c === 92) { j += 2; continue; }
          if (c === 34) { closed = true; break; }
          j++;
        }
        if (closed) {
          try {
            const parsed = JSON.parse(JSON.parse(html.slice(start, j + 1)));
            // ---- 内联 growthSsrNormalizeHome：蛇形→camelCase + 形状校验 ----
            const instructions = parsed?.data?.home?.home_timeline_urt?.instructions;
            if (Array.isArray(instructions)) {
              let hasAddEntries = false;
              let posts = 0;
              const normalizeEntry = (entry) => {
                if (!entry) return;
                if (entry.entry_id && !entry.entryId) entry.entryId = entry.entry_id;
                if (entry.sort_index !== undefined && entry.sortIndex === undefined) entry.sortIndex = entry.sort_index;
                if (entry.content && entry.content.cursor_type && !entry.content.cursorType)
                  entry.content.cursorType = entry.content.cursor_type;
              };
              for (const item of instructions) {
                if (!item || !Array.isArray(item.entries)) continue;
                if (item.__typename === "TimelineAddEntries" || item.type === "TimelineAddEntries") {
                  hasAddEntries = true;
                  if (!item.type) item.type = "TimelineAddEntries";
                }
                for (const entry of item.entries) {
                  normalizeEntry(entry);
                  const entryId = String(entry && entry.entryId || "");
                  if (entryId.startsWith("tweet-") || entryId.startsWith("promoted-tweet-")) posts++;
                  if (entryId.startsWith("home-conversation-") && entry.content && Array.isArray(entry.content.items)) {
                    for (const sub of entry.content.items) {
                      normalizeEntry(sub);
                      if (sub && sub.item) normalizeEntry(sub.item);
                    }
                  }
                }
              }
              if (hasAddEntries && posts > 0) data = parsed;
            }
          } catch {}
        }
      }
      at = html.indexOf(marker, at + 1);
    }
  } catch {}
  if (!data) return out("ssr_absent");
  // ---- 内联 growthParseHomeTimelineData：从已归一对象解析候选 ----
  const seenIds = new Set(Array.isArray(seenPostIds) ? seenPostIds.map(String) : []);
  const instructions = data?.data?.home?.home_timeline_urt?.instructions;
  if (!Array.isArray(instructions)) return out("parse_failed");
  const addEntries = instructions.find(i => i && i.type === "TimelineAddEntries");
  if (!addEntries || !Array.isArray(addEntries.entries)) return out("parse_failed");
  const out2 = {
    seenIds, candidates: [], promoted: 0, malformed: 0, duplicates: 0,
    cursors: 0, conversations: 0, postEntries: 0, overflow: 0,
  };
  const collect = (itemContent) => {
    if (!itemContent) return;
    if (itemContent.promotedMetadata) { out2.promoted++; return; }
    const result = itemContent.tweet_results && itemContent.tweet_results.result;
    if (!result) return;
    const tweet = result.tweet || result;
    if (!tweet.rest_id) { out2.malformed++; return; }
    const legacy = tweet.legacy || {};
    const details = tweet.details || {};
    const user = tweet.core && tweet.core.user_results && tweet.core.user_results.result;
    const screenName = user && user.core && user.core.screen_name;
    // 12-20 新形状正文在 details.full_text；旧 API 形状 legacy.full_text 继续认。
    const text = typeof legacy.full_text === "string" ? legacy.full_text
      : typeof details.full_text === "string" ? details.full_text : "";
    if (!screenName || !text) { out2.malformed++; return; }
    if (out2.seenIds.has(tweet.rest_id)) { out2.duplicates++; return; }
    out2.seenIds.add(tweet.rest_id);
    if (out2.seenIds.size > 3000) {
      const drop = Math.floor(3000 / 2);
      let i = 0;
      for (const id of out2.seenIds) { if (i++ >= drop) break; out2.seenIds.delete(id); }
    }
    if (out2.candidates.length >= 80) { out2.overflow++; return; }
    out2.postEntries++;
    out2.candidates.push({
      url: "https://x.com/" + screenName + "/status/" + tweet.rest_id,
      text: text.slice(0, 2000),
    });
  };
  for (const entry of addEntries.entries) {
    const entryId = String(entry && entry.entryId || "");
    const content = entry && entry.content || {};
    if (entryId.startsWith("cursor-")) { out2.cursors++; continue; }
    if (entryId.startsWith("home-conversation-")) {
      out2.conversations++;
      for (const item of (content.items || [])) {
        collect(item && item.item && item.item.itemContent);
      }
      continue;
    }
    if (entryId.startsWith("tweet-") || entryId.startsWith("promoted-tweet-")) {
      collect(content.itemContent);
    }
  }
  return out("batch", {
    batch: {
      op: "HomeTimeline",
      transport: "ssr_embedded",
      status: 200,
      bytes: htmlBytes, // SSR HTML 全文节长——与水合响应体长同域不同物，transport 字段可分解。
      entries: addEntries.entries.length,
      post_entries: out2.postEntries,
      promoted: out2.promoted,
      malformed: out2.malformed,
      duplicates: out2.duplicates,
      cursors: out2.cursors,
      conversations: out2.conversations,
      overflow: out2.overflow,
      candidates: out2.candidates,
      collected_at: Date.now(),
    },
  });
}

if (typeof globalThis !== "undefined") {
  globalThis.chromeGrowthHomeSsrBatch = chromeGrowthHomeSsrBatch;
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
  const outerBudget = Number(options.budget_ms);
  const innerBudget = Number.isFinite(outerBudget) && outerBudget > 1800
    ? Math.min(26000, Math.floor(outerBudget) - 800)
    : 26000;
  const templateDeadline = Date.now() + innerBudget;
  let template = hook.template(focalId);
  // 12-22 X 改版后 Thread 页不再发 TweetDetail XHR（模板恒缺席）。先读页面/嵌入状态页
  // SSR：旧版直接内嵌 GraphQL 响应，x-web 内嵌 Relay operation 记录（queryId+变量模板）；
  // 两者缺席时用静态 TweetDetail 合同合成 API。SSR 响应直读路径如实记 transport=ssr_embedded。
  const ssrProbe = template ? null : await growthSsrThreadPayload(focalId,
    Math.min(8000, Math.max(1200, templateDeadline - Date.now() - 500)));
  if (!template) template = hook.template(focalId);
  const ssrPayload = ssrProbe && ssrProbe.payload;
  const staticOperation = !template && !ssrPayload && !(ssrProbe && ssrProbe.operation) ? {
    queryId: "dQDdKtt882nl-Km98FJGSQ",
    operationName: "TweetDetail",
    variables: {
      count: 40,
      focalTweetId: "0",
      referrer: "tweet",
      with_rux_injections: false,
      includePromotedContent: true,
      rankingMode: "Relevance",
      withCommunity: true,
      withQuickPromoteEligibilityTweetFields: true,
      withBirdwatchNotes: true,
      withVoice: true,
    },
    features: {
      responsive_web_graphql_exclude_directive_enabled: true,
      creator_subscriptions_tweet_preview_api_enabled: true,
      responsive_web_graphql_timeline_navigation_enabled: true,
      c9s_tweet_anatomy_moderator_badge_enabled: true,
      tweetypie_unmention_optimization_enabled: true,
      responsive_web_edit_tweet_api_enabled: true,
      graphql_is_translatable_rweb_tweet_is_translatable_enabled: true,
      view_counts_everywhere_api_enabled: true,
      longform_notetweets_consumption_enabled: true,
      responsive_web_twitter_article_tweet_consumption_enabled: true,
      longform_notetweets_rich_text_read_enabled: true,
      longform_notetweets_inline_media_enabled: true,
      rweb_video_timestamps_enabled: true,
      responsive_web_media_download_video_enabled: true,
      freedom_of_speech_not_reach_fetch_enabled: true,
      standardized_nudges_misinfo: true,
    },
    fieldToggles: {
      withArticleRichContentState: true,
      withArticlePlainText: false,
      withGrokAnalyze: false,
      withDisallowedReplyControls: false,
    },
  } : null;
  const operation = (ssrProbe && ssrProbe.operation) || staticOperation;
  const ssrMode = Boolean(ssrPayload);
  const ssrDiagnostic = ssrProbe ? {
    source: ssrProbe.source,
    html_bytes: ssrProbe.html_bytes,
    error: ssrProbe.error,
    operation: operation ? {
      query_id: operation.queryId,
      source: ssrProbe.operation_source || (operation === staticOperation ? "static_tweetdetail_contract" : null),
    } : null,
  } : null;
  while (!template && !ssrPayload && !operation && Date.now() < templateDeadline) {
    await sleeping(Math.min(600, Math.max(0, templateDeadline - Date.now())));
    template = hook.template(focalId);
  }
  if (!template && !ssrPayload && !operation) return out("template_timeout", { ssr: ssrDiagnostic });
  let base = null;
  let headers = null;
  if (template) {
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
  } else if (operation) {
    try {
      base = new URL("https://x.com/i/api/graphql/" + operation.queryId + "/" + operation.operationName);
      const variables = { ...(operation.variables || {}) };
      variables.focalTweetId = focalId;
      variables.rankingMode = "Recency";
      if (operation === staticOperation) {
        delete variables.cursor;
        base.searchParams.set("features", JSON.stringify(operation.features || {}));
        base.searchParams.set("fieldToggles", JSON.stringify(operation.fieldToggles || {}));
      } else {
        variables.withFocalTweet = true;
        variables.cursor = null;
      }
      base.searchParams.set("variables", JSON.stringify(variables));
    } catch {
      return out("template_malformed");
    }
  }
  if (base) {
    const ct0 = (document.cookie.match(/(?:^|; )ct0=([^;]+)/) || [])[1];
    if (!ct0) return out("credentials_unconfirmed");
    headers = {
      "authorization": "Bearer " + decodeURIComponent(bearer),
      "x-csrf-token": ct0,
      "x-twitter-active-user": "yes",
      "x-twitter-auth-type": "OAuth2Session",
    };
  }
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
  let first = null;
  if (ssrMode) {
    first = ssrPayload;
    successFetches = 1; // SSR 首屏一页证据（fetches 语义=成功拿到的页数）
  } else {
    first = await fetchPage(base.toString());
  }
  if (!first) {
    const statuses = fetchErrors.map(e => e.http_status).filter(Number.isSafeInteger);
    if (statuses.length && statuses.every(s => s === 401 || s === 403))
      return out("api_credentials_rejected", { fetch_errors: fetchErrors });
    if (statuses.length && statuses.every(s => s === 429))
      return out("rate_limit", { fetch_errors: fetchErrors });
    return out("api_scan_unconfirmed", { fetch_errors: fetchErrors });
  }
  const threadInstructionsOf = payload => payload?.data?.threaded_conversation_with_injections_v2?.instructions
    || payload?.data?.tweetResult?.result?.timeline?.instructions;
  const firstInstructions = threadInstructionsOf(first);
  if (!Array.isArray(firstInstructions)) return out("api_scan_unconfirmed", { shape: "no_instructions" });
  const instructionEntries = (instructions) => {
    const entries = [];
    for (const instruction of instructions || []) {
      if (Array.isArray(instruction && instruction.entries)) entries.push(...instruction.entries);
      if (Array.isArray(instruction && instruction.addEntries && instruction.addEntries.entries)) entries.push(...instruction.addEntries.entries);
      if (instruction && instruction.entry) entries.push(instruction.entry);
      if (instruction && instruction.pinEntry && instruction.pinEntry.entry) entries.push(instruction.pinEntry.entry);
    }
    return entries;
  };
  const firstEntries = instructionEntries(firstInstructions);
  if (!firstEntries.length) return out("api_scan_unconfirmed", { shape: "no_add_entries" });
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
  const findTweetResult = (node) => {
    const queue = [node];
    let visited = 0;
    while (queue.length && visited < 64) {
      const current = queue.shift();
      visited++;
      if (!current || typeof current !== "object") continue;
      if (current.tweet_results && current.tweet_results.result) return current.tweet_results.result;
      for (const child of Object.values(current)) {
        if (child && typeof child === "object") queue.push(child);
      }
    }
    return null;
  };
  const collect = (itemContent) => {
    if (!itemContent) return;
    const result = itemContent.tweet_results && itemContent.tweet_results.result || findTweetResult(itemContent);
    if (!result) return;
    const tweet = result.tweet || result;
    if (!tweet.rest_id) return;
    if (itemContent.promotedMetadata) { promoted++; return; }
    const legacy = tweet.legacy || {};
    const details = tweet.details || {};
    const user = tweet.core && tweet.core.user_results && tweet.core.user_results.result;
    const screenName = user && user.core && user.core.screen_name;
    // 12-22 新形状（SSR 内嵌响应即此形）：正文 details.full_text、时间 details.created_at_ms、
    // 蓝标 verification.is_blue_verified；旧 API 形状 legacy.full_text/created_at 继续认。
    const text = typeof legacy.full_text === "string" ? legacy.full_text
      : typeof details.full_text === "string" ? details.full_text : "";
    const createdMs = typeof details.created_at_ms === "number" && Number.isFinite(details.created_at_ms)
      ? details.created_at_ms : null;
    const epoch = parseEpoch(legacy.created_at) ?? createdMs;
    const createdAt = legacy.created_at || (createdMs !== null ? new Date(createdMs).toISOString() : null);
    const verified = Boolean(user && (user.is_blue_verified === true ||
      (user.verification && user.verification.is_blue_verified === true)));
    if (String(tweet.rest_id) === focalId) {
      root = {
        text: text.slice(0, 2000),
        created_at: createdAt,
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
      verified,
      epoch,
    });
  };
  const parseEntries = (entries) => {
    for (const entry of entries) {
      const entryId = String((entry && (entry.entryId || entry.entry_id)) || "");
      const content = entry && entry.content || {};
      if (entryId.startsWith("tweet-" + focalId)) {
        collect(content.itemContent || content);
        continue;
      }
      if (entryId.startsWith("tweetdetailrelatedtweets")) { unrelated++; continue; }
      if (entryId.startsWith("conversationthread")) {
        for (const item of (content.items || [])) {
          collect((item && item.item) || item);
        }
        continue;
      }
      if (entryId.startsWith("tweet-")) collect(content.itemContent || content);
    }
  };
  const bottomCursorOf = (instructions) => {
    let cursor = null;
    const walk = (node, depth) => {
      if (!node || typeof node !== "object" || depth > 8) return;
      const cursorType = node.cursorType || node.cursor_type;
      if ((cursorType === "Bottom" || cursorType === "ShowMore") && typeof node.value === "string") cursor = node.value;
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
    const instructions = threadInstructionsOf(payload);
    const addEntries = Array.isArray(instructions) ? instructionEntries(instructions) : [];
    if (!addEntries.length) {
      paginationEnd = "page_shape_unconfirmed";
      break;
    }
    const before = replies.length;
    parseEntries(addEntries);
    entriesSeen += addEntries.length;
    const pageReplies = replies.length - before;
    pages.push({ entries: addEntries.length, new_replies: pageReplies });
    if (replies.length >= 60) { paginationEnd = "reply_limit"; break; }
    const cursor = bottomCursorOf(instructions);
    if (!cursor) { paginationEnd = "cursor_absent"; break; }
    if (entriesSeen >= 150) { paginationEnd = "entries_cap"; break; }
    if (pageIndex >= 2) { paginationEnd = "page_limit"; break; }
    // 首屏零新回复也沿游标试一次——recency 首屏为空不等于无回复；
    // 但后续页零新增立即停（死游标实证）。
    if (pageReplies === 0 && pageIndex > 0) { paginationEnd = "cursor_dead_end"; break; }
    if (ssrMode) { paginationEnd = "ssr_embedded_first_page"; break; }
    const next = await fetchPage(pageUrl(cursor));
    if (!next) { paginationEnd = "page_fetch_failed"; break; }
    payload = next;
  }
  if (!paginationEnd) paginationEnd = replies.length ? "replies_exhausted" : "cursor_absent";
  const stripped = replies.map(({ epoch, ...rest }) => rest);
  return out("scanned", {
    root,
    replies: stripped,
    transport: ssrMode ? "ssr_embedded" : "api_synthetic",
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
      ssr: ssrDiagnostic,
    },
  });
}

// service worker importScripts 身份：只导出函数引用。
if (typeof globalThis !== "undefined") {
  globalThis.chromeGrowthApiScan = chromeGrowthApiScan;
  globalThis.growthInstallApiCapture = growthInstallApiCapture;
  globalThis.growthOpOf = growthOpOf;
}

// shadow 测产 drain：service worker 在 MAIN world 注入执行，取走缓冲全部批次
// 与最新分页模板。seenIds 跨 drain 保留（已交付的帖不因重复水合再交付），
// candidateTotal 归零。hook 未装或 shadow 缺席返回结构化 status，绝不抛。
function chromeGrowthHomeShadowDrain() {
  const hook = window.__ymGqlHook;
  if (!hook) return JSON.stringify({ status: "hook_uninstalled" });
  const shadow = hook.shadow;
  if (!shadow) return JSON.stringify({ status: "shadow_absent" });
  const batches = shadow.batches.splice(0, shadow.batches.length);
  const drained = {
    status: "drained",
    batches,
    template: shadow.template || null,
    candidate_total: shadow.candidateTotal,
  };
  shadow.candidateTotal = 0;
  return JSON.stringify(drained);
}

if (typeof globalThis !== "undefined") {
  globalThis.chromeGrowthHomeShadowDrain = chromeGrowthHomeShadowDrain;
}

// 页面上下文身份：仅 x.com 文档里安装被动捕获钩。
// service worker 没有 window，本守卫天然跳过。
if (typeof window !== "undefined" && typeof document !== "undefined" &&
    /^(www\.)?(x|twitter)\.com$/.test(location.hostname)) {
  growthInstallApiCapture();
}
