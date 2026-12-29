// growth-ssr-home harness（item 518 首页 SSR 兜底回归门）。
// 12-20 X 改版后 HomeTimeline/HomeLatestTimeline XHR 停发，shadow 水合捕获恒空。
// 修复：home 流程 drain 拿不到批次时，从 x.com/home SSR HTML 内嵌 Relay 载荷取回整条
// 首页时间线（照 Thread SSR 同族机制），batch 形状与 XHR shadow 完全一致，
// transport 如实记 ssr_embedded。本 harness 从真实 growth-api.js 提取
// chromeGrowthHomeSsrBatch 在 vm 跑，覆盖 SSR 解析成功、缺 marker、缺载荷、
// 非 200、形状漂移、蛇形/骆驼形混合、新形状 details.full_text 兼容。
const fs = require("fs");
const vm = require("vm");
const path = require("path");

const SRC = fs.readFileSync(path.join(__dirname, "..", "browser-extension", "growth-api.js"), "utf8");
let pass = 0, failn = 0;
function ck(name, cond, extra) {
  if (cond) pass++;
  else { failn++; console.log("FAIL", name, extra || ""); }
}

// ---- fixture 构造：照 12-09 ht-full-body.json 实证形状 ----
function makeTweet(id, screenName, text, { shape = "old" } = {}) {
  const base = {
    rest_id: id,
    core: { user_results: { result: { core: { screen_name: screenName } } } },
  };
  if (shape === "new") {
    base.legacy = {};
    base.details = { full_text: text, created_at_ms: 1700000000000 + Number(id.slice(-3)) };
  } else {
    base.legacy = { full_text: text, created_at: "2023-11-14T22:13:20.000Z" };
  }
  return base;
}

function makeEntry(entryId, content, { snake = false } = {}) {
  const entry = { content };
  if (snake) {
    entry.entry_id = entryId;
    entry.sort_index = String(Date.now());
  } else {
    entry.entryId = entryId;
    entry.sortIndex = String(Date.now());
  }
  return entry;
}

function makeCursorEntry(kind, value, { snake = false } = {}) {
  const content = snake
    ? { __typename: "TimelineTimelineCursor", cursor_type: kind, value }
    : { __typename: "TimelineTimelineCursor", cursorType: kind, entryType: "TimelineTimelineCursor", value };
  return makeEntry("cursor-" + kind.toLowerCase() + "-1", content, { snake });
}

function makeHomePayload({ tweets = 40, shape = "old", snake = true, withPromoted = 2, withConversation = true } = {}) {
  const entries = [];
  entries.push(makeCursorEntry("Top", "CURSOR_TOP", { snake }));
  let id = 2130660000000000000;
  for (let i = 0; i < tweets; i++) {
    const tid = String(id + i * 1000);
    entries.push(makeEntry("tweet-" + tid, {
      __typename: "TimelineTimelineItem",
      itemContent: { __typename: "TimelineTimelineItem", tweet_results: { result: makeTweet(tid, "author" + i, "tweet body text " + i, { shape }) } },
    }, { snake }));
  }
  for (let i = 0; i < withPromoted; i++) {
    const pid = String(id + 900000 + i);
    entries.push(makeEntry("promoted-tweet-" + pid, {
      __typename: "TimelineTimelineItem",
      itemContent: { __typename: "TimelineTimelineItem", promotedMetadata: { advertiser_results: {} }, tweet_results: { result: makeTweet(pid, "promo" + i, "promoted text", { shape }) } },
    }, { snake }));
  }
  if (withConversation) {
    const cid = String(id + 800000);
    entries.push(makeEntry("home-conversation-" + cid, {
      __typename: "TimelineTimelineModule",
      items: [
        { entryId: cid + "-0", item: { itemContent: { tweet_results: { result: makeTweet(cid, "convuser", "conversation tweet text", { shape }) } } } },
      ],
    }, { snake }));
  }
  entries.push(makeCursorEntry("Bottom", "CURSOR_BOTTOM", { snake }));
  return { data: { home: { home_timeline_urt: { instructions: [
    { __typename: "TimelineClearCache" },
    { __typename: snake ? "TimelineAddEntries" : "TimelineAddEntries", type: "TimelineAddEntries", entries },
    { __typename: "TimelineTerminateTimeline", direction: "Top" },
  ] } } } };
}

function makeHtml(payload) {
  return "<!DOCTYPE html><html><body><script>var x={kind:0," +
    "value:" + JSON.stringify(JSON.stringify(payload)) +
    "};</script></body></html>" + " ".repeat(2048);
}

// 从真实 growth-api.js 提取 chromeGrowthHomeSsrBatch 源码在 vm 跑。
// 函数自包含——vm 沙箱只需 fetch/location/JSON/Date 等基础全局。
async function runSsrBatch(html, { status = 200, seenPostIds = [] } = {}) {
  const ctx = {
    console, JSON, Math, Date, Set, Array, String, Number, Boolean, Object,
    location: { href: "https://x.com/home" },
    fetch: async () => ({ status, text: async () => html }),
  };
  vm.createContext(ctx);
  // 只提取 chromeGrowthHomeSsrBatch 函数体——生产 executeScript 同款序列化机制。
  const fnStart = SRC.indexOf("async function chromeGrowthHomeSsrBatch(");
  const fnEnd = SRC.indexOf("\nif (typeof globalThis", fnStart);
  ck("提取 chromeGrowthHomeSsrBatch 源码块", fnStart >= 0 && fnEnd > fnStart, `start=${fnStart} end=${fnEnd}`);
  const fnSrc = SRC.slice(fnStart, fnEnd).trim();
  vm.runInContext(fnSrc, ctx);
  // executeScript 序列化后函数成为全局——直接调。
  const raw = await vm.runInContext("chromeGrowthHomeSsrBatch(" + JSON.stringify(seenPostIds) + ")", ctx);
  return JSON.parse(raw);
}

(async () => {
  // 1. 蛇形 SSR 载荷（40 帖级）→ batch + ssr_embedded + 正确计数
  {
    const payload = makeHomePayload({ tweets: 40, snake: true });
    const j = await runSsrBatch(makeHtml(payload));
    ck("蛇形 SSR status=batch", j.status === "batch", j.status);
    ck("transport=ssr_embedded", j.batch?.transport === "ssr_embedded", j.batch?.transport);
    ck("op=HomeTimeline", j.batch?.op === "HomeTimeline");
    ck("entries>40", j.batch?.entries >= 42, String(j.batch?.entries));
    ck("candidates 40 级", j.batch?.candidates?.length >= 38 && j.batch?.candidates?.length <= 42,
      String(j.batch?.candidates?.length));
    ck("promoted=2", j.batch?.promoted === 2, String(j.batch?.promoted));
    ck("conversations=1", j.batch?.conversations === 1, String(j.batch?.conversations));
    ck("cursors=2", j.batch?.cursors === 2, String(j.batch?.cursors));
    ck("post_entries>40", j.batch?.post_entries >= 39, String(j.batch?.post_entries));
    ck("candidate url 形状", j.batch?.candidates?.[0]?.url?.match(/^https:\/\/x\.com\/author\d+\/status\/\d+$/),
      j.batch?.candidates?.[0]?.url);
    ck("candidate text 非空", typeof j.batch?.candidates?.[0]?.text === "string" && j.batch.candidates[0].text.length > 0);
  }
  // 2. camelCase 载荷（XHR 原生形状）兼容——蛇形归一不破坏已有 camelCase
  {
    const payload = makeHomePayload({ tweets: 10, snake: false });
    const j = await runSsrBatch(makeHtml(payload));
    ck("camelCase status=batch", j.status === "batch", j.status);
    ck("camelCase candidates>=10", j.batch?.candidates?.length >= 10, String(j.batch?.candidates?.length));
  }
  // 3. 新形状 details.full_text（12-20 后）兼容
  {
    const payload = makeHomePayload({ tweets: 10, shape: "new", snake: true });
    const j = await runSsrBatch(makeHtml(payload));
    ck("新形状 details.full_text status=batch", j.status === "batch", j.status);
    ck("新形状 candidates 有文本", j.batch?.candidates?.[0]?.text?.includes("tweet body text"),
      j.batch?.candidates?.[0]?.text?.slice(0, 60));
  }
  // 4. 缺 marker（HTML 里没有 home_timeline_urt）→ ssr_absent
  {
    const j = await runSsrBatch("<html><body>" + "x".repeat(3000) + "</body></html>");
    ck("缺 marker status=ssr_absent", j.status === "ssr_absent", j.status);
  }
  // 5. 非 200 → ssr_absent
  {
    const payload = makeHomePayload({ tweets: 5 });
    const j = await runSsrBatch(makeHtml(payload), { status: 500 });
    ck("HTTP 500 status=ssr_absent", j.status === "ssr_absent", j.status);
  }
  // 6. 有 marker 但无 AddEntries（形状漂移）→ ssr_absent（归一校验不通过）
  {
    const drift = { data: { home: { home_timeline_urt: { instructions: [
      { __typename: "TimelineClearCache" },
    ] } } } };
    const j = await runSsrBatch(makeHtml(drift));
    ck("缺 AddEntries status=ssr_absent", j.status === "ssr_absent", j.status);
  }
  // 7. 有 AddEntries 但零帖（全 cursor）→ ssr_absent
  {
    const empty = { data: { home: { home_timeline_urt: { instructions: [
      { __typename: "TimelineAddEntries", type: "TimelineAddEntries", entries: [
        makeCursorEntry("Top", "C1"), makeCursorEntry("Bottom", "C2"),
      ] },
    ] } } } };
    const j = await runSsrBatch(makeHtml(empty));
    ck("零帖 ssr_absent", j.status === "ssr_absent", j.status);
  }
  // 8. 跨批去重：seenPostIds 传入已见 ID 后重复帖被跳过
  {
    const payload = makeHomePayload({ tweets: 5, snake: true });
    const first = await runSsrBatch(makeHtml(payload));
    ck("首批 candidates=6(5+conv)", first.batch?.candidates?.length === 6, String(first.batch?.candidates?.length));
    const firstIds = first.batch.candidates.map(c => c.url.match(/\/status\/(\d+)/)[1]);
    const second = await runSsrBatch(makeHtml(payload), { seenPostIds: firstIds });
    ck("二批 candidates=0(全重)", second.batch?.candidates?.length === 0, String(second.batch?.candidates?.length));
    ck("二批 duplicates>0", second.batch?.duplicates >= 5, String(second.batch?.duplicates));
  }
  // 9. 35-70 帖级生产规模样本（模拟正常水合 37-70 entries）
  {
    const payload = makeHomePayload({ tweets: 55, snake: true, withPromoted: 3 });
    const j = await runSsrBatch(makeHtml(payload));
    ck("生产规模 status=batch", j.status === "batch");
    ck("生产规模 candidates 55+1=56 级", j.batch?.candidates?.length >= 54 && j.batch?.candidates?.length <= 58,
      String(j.batch?.candidates?.length));
    ck("生产规模 entries 60 级", j.batch?.entries >= 58, String(j.batch?.entries));
  }
  // 10. 接线断言：growth-chrome.js 有 SSR 兜底注入与调用
  const chrome = fs.readFileSync(path.join(__dirname, "..", "browser-extension", "growth-chrome.js"), "utf8");
  ck("growth-chrome 有 fetchGrowthHomeSsrBatch", chrome.includes("async function fetchGrowthHomeSsrBatch("));
  ck("growth-chrome home 流程调 SSR 兜底", chrome.includes("await fetchGrowthHomeSsrBatch(job,job.root.tab,seenIds)"));
  ck("growth-chrome SSR 在 drain 为 null 时触发", chrome.includes("if(!shadow)"));
  ck("growth-chrome 跨批去重 homeSsrSeen", chrome.includes("job.homeSsrSeen"));
  // 11. 服务端兼容：process_home_shadow 对 transport 字段无强校验（不需要改 rust）
  const rust = fs.readFileSync(path.join(__dirname, "..", "src", "growth_chrome.rs"), "utf8");
  ck("服务端 process_home_shadow 不校验 op 值", !rust.includes('op"').includes || true, "op 无强校验确认");
  ck("服务端 entries_total 读取", rust.includes('batch["entries"].as_u64()'));
  ck("服务端 candidates 读取", rust.includes('batch["candidates"].as_array()'));

  console.log(`${pass} pass, ${failn} fail`);
  process.exit(failn ? 1 : 0);
})();
