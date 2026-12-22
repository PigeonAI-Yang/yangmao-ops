// growth-parse-newhome harness（item 518 第三轮：HomeTimeline 新响应形状解析适配回归门）。
// 12-20 X 改版后 HomeTimeline 响应形状变化：instructions 无 type 字段只有 __typename，
// entries 用 snake_case entry_id/sort_index，tweet 无 legacy 正文在 details.full_text。
// 修复：addEntries 查找兼容 __typename，entryId 兼容 snake_case。
// 本 harness 从真实 growth-api.js 提取 growthParseHomeTimelineData 在 vm 跑。
const fs = require("fs");
const vm = require("vm");
const path = require("path");

const SRC = fs.readFileSync(path.join(__dirname, "..", "browser-extension", "growth-api.js"), "utf8");
let pass = 0, failn = 0;
function ck(name, cond, extra) {
  if (cond) pass++;
  else { failn++; console.log("FAIL", name, extra || ""); }
}

// 提取 growthParseHomeEntries + growthParseHomeTimelineData + growthParseHomeTimelineBody
// 及依赖常量。这些函数在 growth-api.js 顶层，词法作用域引用链完整。
function extractParser() {
  const ctx = { JSON, String, Number, Boolean, Object, Array, Set, Math, Date };
  vm.createContext(ctx);
  // 注入常量
  vm.runInContext(`
    const GROWTH_SHADOW_MAX_BATCHES = 30;
    const GROWTH_SHADOW_MAX_CANDIDATES = 500;
    const GROWTH_SHADOW_MAX_BATCH_CANDIDATES = 80;
    const GROWTH_SHADOW_MAX_SEEN = 3000;
  `, ctx);
  // 提取 growthParseHomeEntries（含 collect 闭包）
  const start1 = SRC.indexOf("function growthParseHomeEntries(");
  const end1 = SRC.indexOf("\nfunction growthParseHomeTimelineBody(", start1);
  ck("提取 growthParseHomeEntries", start1 >= 0 && end1 > start1);
  vm.runInContext(SRC.slice(start1, end1), ctx);
  // 提取 growthParseHomeTimelineBody + growthParseHomeTimelineData
  const start2 = SRC.indexOf("function growthParseHomeTimelineBody(");
  const end2 = SRC.indexOf("\nfunction growthInstallApiCapture(", start2);
  ck("提取 growthParseHomeTimelineBody/Data", start2 >= 0 && end2 > start2);
  vm.runInContext(SRC.slice(start2, end2), ctx);
  return {
    parseBody: (text, shadow) => {
      ctx.__text = text;
      ctx.__shadow = shadow || { seenIds: new Set() };
      return vm.runInContext("growthParseHomeTimelineBody(__text, __shadow)", ctx);
    },
    parseData: (data, shadow) => {
      ctx.__data = data;
      ctx.__shadow = shadow || { seenIds: new Set() };
      return vm.runInContext("growthParseHomeTimelineData(__data, __shadow)", ctx);
    },
  };
}

// ---- fixture 构造 ----
function makeTweetNewShape(id, screenName, text) {
  // 12-20 新形状：无 legacy，details.full_text
  return {
    __isTweetResult: true,
    __typename: "Tweet",
    rest_id: id,
    core: { user_results: { result: { __typename: "User", core: { screen_name: screenName, name: screenName }, id: "UX" } } },
    details: { full_text: text, created_at_ms: 1700000000000 + Number(id.slice(-3)) },
    counts: { favorites: 0, quotes: 0, replies: 0, retweets: 0 },
    edit_control: { edit_tweet_ids: [id], editable_until_msecs: "0", edits_remaining: "0", initial_edits_remaining: "0" },
  };
}

function makeTweetOldShape(id, screenName, text) {
  // 旧形状：legacy.full_text
  return {
    rest_id: id,
    legacy: { full_text: text, created_at: "2023-11-14T22:13:20.000Z" },
    core: { user_results: { result: { core: { screen_name: screenName } } } },
  };
}

function makeEntrySnake(entryId, content) {
  return { content, entry_id: entryId, sort_index: String(Date.now()) };
}

function makeEntryCamel(entryId, content) {
  return { content, entryId, sortIndex: String(Date.now()) };
}

// 新形状完整响应（照协调者实测 224,090 字节响应结构）
function makeNewShapePayload({ tweetCount = 30, withConversation = true, withAlert = true } = {}) {
  const entries = [];
  entries.push(makeEntrySnake("cursor-top-1", {
    __typename: "TimelineTimelineCursor", cursor_type: "Top", value: "CURSOR_TOP",
    client_event_info: { component: "urt" },
  }));
  // 用 Number.MAX_SAFE_INTEGER 范围内的 baseId 避免大数精度丢失导致 rest_id 碰撞。
  const baseId = 2130660000000000;
  for (let i = 0; i < tweetCount; i++) {
    const tid = String(baseId + i * 1000);
    entries.push(makeEntrySnake("tweet-" + tid, {
      __typename: "TimelineTimelineItem",
      client_event_info: { component: "urt" },
      feedback_info: { feedback_keys: [] },
      itemContent: {
        __isTimelineTimelineItemContent: true,
        __typename: "TimelineTimelineItem",
        display_type: "tweet",
        tweet_results: { result: makeTweetNewShape(tid, "author" + i, "tweet body text " + i) },
      },
    }));
  }
  if (withConversation) {
    const cid = String(baseId + 800000);
    entries.push(makeEntrySnake("home-conversation-" + cid, {
      __typename: "TimelineTimelineModule",
      client_event_info: { component: "urt" },
      items: [
        { entry_id: cid + "-0", item: { itemContent: { tweet_results: { result: makeTweetNewShape(cid, "convuser", "conversation tweet text") } } } },
        { entry_id: cid + "-1", item: { itemContent: { tweet_results: { result: makeTweetNewShape(String(baseId + 800001), "convuser2", "conversation reply text") } } } },
      ],
    }));
  }
  entries.push(makeEntrySnake("cursor-bottom-1", {
    __typename: "TimelineTimelineCursor", cursor_type: "Bottom", value: "CURSOR_BOTTOM",
    client_event_info: { component: "urt" },
  }));
  const instructions = [];
  if (withAlert) {
    instructions.push({
      __typename: "TimelineShowAlert", alert_type: "new_tweets", display_duration_ms: 5000,
      display_location: "top", rich_text: { text: "Show new posts" }, trigger_delay_ms: 0, users_results: [],
    });
  }
  // 关键：新形状没有 type 字段
  instructions.push({ __typename: "TimelineAddEntries", entries });
  return { data: { home: { home_timeline_urt: { instructions } } } };
}

// 旧形状完整响应（12-09 ht-full-body.json 兼容）
function makeOldShapePayload({ tweetCount = 10 } = {}) {
  const entries = [];
  entries.push(makeEntryCamel("cursor-top-1", {
    __typename: "TimelineTimelineCursor", cursorType: "Top", entryType: "TimelineTimelineCursor", value: "CURSOR_TOP",
  }));
  const baseId = 2130660000000000;
  for (let i = 0; i < tweetCount; i++) {
    const tid = String(baseId + i * 1000);
    entries.push(makeEntryCamel("tweet-" + tid, {
      __typename: "TimelineTimelineItem",
      itemContent: { tweet_results: { result: makeTweetOldShape(tid, "author" + i, "tweet body text " + i) } },
    }));
  }
  entries.push(makeEntryCamel("cursor-bottom-1", {
    __typename: "TimelineTimelineCursor", cursorType: "Bottom", entryType: "TimelineTimelineCursor", value: "CURSOR_BOTTOM",
  }));
  return { data: { home: { home_timeline_urt: { instructions: [
    { type: "TimelineAddEntries", entries },
  ] } } } };
}

(async () => {
  // 1. 新形状（__typename-only AddEntries + entry_id snake + details.full_text）30 帖级
  {
    const parser = extractParser();
    const payload = makeNewShapePayload({ tweetCount: 30 });
    const shadow = { seenIds: new Set() };
    const result = parser.parseData(payload, shadow);
    ck("新形状解析不返回 null", result !== null, "null");
    ck("新形状 entries=33(30tweet+1conv+2cursor)", result?.entries === 33, String(result?.entries));
    ck("新形状 candidates 32(30tweet+2conv)", result?.candidates?.length === 32, String(result?.candidates?.length));
    ck("新形状 cursors=2", result?.cursors === 2, String(result?.cursors));
    ck("新形状 conversations=1", result?.conversations === 1, String(result?.conversations));
    ck("新形状 post_entries=32", result?.post_entries === 32, String(result?.post_entries));
    ck("新形状 malformed=0", result?.malformed === 0, String(result?.malformed));
    ck("新形状 candidate url 形状正确",
      result?.candidates?.[0]?.url?.match(/^https:\/\/x\.com\/author\d+\/status\/\d+$/),
      result?.candidates?.[0]?.url);
    ck("新形状 candidate text 来自 details.full_text",
      result?.candidates?.[0]?.text?.includes("tweet body text"),
      result?.candidates?.[0]?.text?.slice(0, 60));
    ck("新形状 conversation candidate 非空",
      result?.candidates?.some(c => c.text.includes("conversation tweet text")),
      result?.candidates?.map(c => c.text.slice(0, 30)).join("|").slice(0, 200));
  }
  // 2. 新形状经 JSON 序列化/反序列化（模拟 growthParseHomeTimelineBody 文本路径）
  {
    const parser = extractParser();
    const payload = makeNewShapePayload({ tweetCount: 20 });
    const text = JSON.stringify(payload);
    const shadow = { seenIds: new Set() };
    const result = parser.parseBody(text, shadow);
    ck("新形状文本路径解析不返回 null", result !== null, "null");
    ck("新形状文本路径 candidates 22(20+2conv)", result?.candidates?.length === 22, String(result?.candidates?.length));
  }
  // 3. 旧形状兼容不回归（type 字段 + camelCase entryId + legacy.full_text）
  {
    const parser = extractParser();
    const payload = makeOldShapePayload({ tweetCount: 10 });
    const shadow = { seenIds: new Set() };
    const result = parser.parseData(payload, shadow);
    ck("旧形状解析不返回 null", result !== null, "null");
    ck("旧形状 candidates=10", result?.candidates?.length === 10, String(result?.candidates?.length));
    ck("旧形状 candidate text 来自 legacy.full_text",
      result?.candidates?.[0]?.text?.includes("tweet body text"),
      result?.candidates?.[0]?.text?.slice(0, 60));
  }
  // 4. 新形状无 TimelineShowAlert（纯 AddEntries）也正确
  {
    const parser = extractParser();
    const payload = makeNewShapePayload({ tweetCount: 15, withAlert: false });
    const shadow = { seenIds: new Set() };
    const result = parser.parseData(payload, shadow);
    ck("新形状无 Alert candidates 17(15+2conv)", result?.candidates?.length === 17, String(result?.candidates?.length));
  }
  // 5. 新形状无 home-conversation 也正确
  {
    const parser = extractParser();
    const payload = makeNewShapePayload({ tweetCount: 10, withConversation: false });
    const shadow = { seenIds: new Set() };
    const result = parser.parseData(payload, shadow);
    ck("新形状无 conversation candidates=10", result?.candidates?.length === 10, String(result?.candidates?.length));
    ck("新形状无 conversation conversations=0", result?.conversations === 0, String(result?.conversations));
  }
  // 6. 形状漂移：instructions 为空数组
  {
    const parser = extractParser();
    const result = parser.parseData({ data: { home: { home_timeline_urt: { instructions: [] } } } }, { seenIds: new Set() });
    ck("空 instructions 返回 null", result === null, "not null");
  }
  // 7. 形状漂移：无 AddEntries（只有 Alert）
  {
    const parser = extractParser();
    const result = parser.parseData({ data: { home: { home_timeline_urt: { instructions: [
      { __typename: "TimelineShowAlert", alert_type: "new_tweets" },
    ] } } } }, { seenIds: new Set() });
    ck("只有 Alert 无 AddEntries 返回 null", result === null, "not null");
  }
  // 8. 去重：同 rest_id 不重复入候选
  {
    const parser = extractParser();
    const payload = makeNewShapePayload({ tweetCount: 5 });
    const shadow = { seenIds: new Set() };
    const r1 = parser.parseData(payload, shadow);
    ck("首批 candidates>0", r1?.candidates?.length > 0);
    // 同一 shadow.seenIds 再解析同 payload——全重
    const r2 = parser.parseData(payload, shadow);
    ck("二批 candidates=0(全重)", r2?.candidates?.length === 0, String(r2?.candidates?.length));
    ck("二批 duplicates>0", r2?.duplicates >= 5, String(r2?.duplicates));
  }
  // 9. 35-70 帖级生产规模（模拟正常水合 33-70 entries）
  {
    const parser = extractParser();
    const payload = makeNewShapePayload({ tweetCount: 55 });
    const shadow = { seenIds: new Set() };
    const result = parser.parseData(payload, shadow);
    ck("生产规模 entries 58(55+1conv+2cursor)", result?.entries === 58, String(result?.entries));
    ck("生产规模 candidates 57(55+2conv)", result?.candidates?.length === 57, String(result?.candidates?.length));
    ck("生产规模 post_entries>55", result?.post_entries >= 56, String(result?.post_entries));
  }
  // 10. 接线断言
  ck("growthParseHomeTimelineData 兼容 __typename",
    SRC.includes('i.__typename === "TimelineAddEntries"'));
  ck("growthParseHomeEntries 兼容 entry_id",
    SRC.includes("entry.entryId || entry.entry_id"));

  console.log(`${pass} pass, ${failn} fail`);
  process.exit(failn ? 1 : 0);
})();
