// forum/reddit managed-Chrome lane behavior regression: visible normal lane window,
// serial next→claim→finish transport, read-only capture shape, owned tab closeout,
// and background wiring. Uses a stateful Chrome mock; no browser or network needed.
const fs = require("fs");
const vm = require("vm");
const path = require("path");

const EXT = path.join(__dirname, "..", "browser-extension");
let pass = 0, fail = 0;
function ck(name, cond, extra) {
  if (cond) pass++;
  else {fail++; console.log("FAIL", name, extra || "");}
}

function transportWorld(listingForUrl) {
  const world = {
    windows: new Map(), tabs: new Map(), nextWindowId: 100, nextTabId: 500,
    createdWindows: [], removedTabs: [], updates: [], scriptCalls: 0,
    finishBodies: [], focusRestored: false,
  };
  const chrome = {
    system: {display: {getInfo: async () => [
      {isPrimary: true, bounds: {left: 0, top: 0, width: 1920, height: 1080}},
      {isPrimary: false, bounds: {left: 0, top: 1080, width: 1600, height: 900}},
    ]}},
    windows: {
      getAll: async () => [...world.windows.values()].map(w => ({...w, tabs: [...world.tabs.values()].filter(t => t.windowId === w.id)})),
      create: async opts => {
        const id = world.nextWindowId++;
        const tab = {id: world.nextTabId++, windowId: id, url: opts.url, active: true, incognito: false, pinned: false};
        world.tabs.set(tab.id, tab);
        const win = {id, type: opts.type, incognito: false, state: opts.state, width: opts.width, height: opts.height,
          left: opts.left, top: opts.top, focused: !!opts.focused, tabs: [tab]};
        world.windows.set(id, win);
        world.createdWindows.push({...opts, id});
        return {...win, tabs: [tab]};
      },
      update: async (id, opts) => {
        const win = world.windows.get(id);
        if (win) Object.assign(win, opts);
        world.updates.push({id, ...opts});
        if (id === 7 && opts.focused) world.focusRestored = true;
        return win;
      },
      getLastFocused: async () => ({id: 7}),
    },
    tabs: {
      create: async opts => {
        const tab = {id: world.nextTabId++, windowId: opts.windowId, url: opts.url, active: !!opts.active,
          incognito: false, pinned: false, pendingUrl: ""};
        world.tabs.set(tab.id, tab);
        return {...tab};
      },
      update: async (id, opts) => {
        const tab = world.tabs.get(id);
        if (!tab) throw new Error("missing tab");
        Object.assign(tab, opts);
        if (opts.url) tab.pendingUrl = "";
        return {...tab};
      },
      get: async id => {
        const tab = world.tabs.get(id);
        if (!tab) throw new Error("missing tab");
        return {...tab};
      },
      remove: async id => {
        world.removedTabs.push(id);
        world.tabs.delete(id);
      },
    },
    scripting: {executeScript: async ({target, func, args}) => {
      world.scriptCalls += 1;
      const source = String(func);
      if (args && args.length === 4) {
        world.expansionCalls = world.expansionCalls || [];
        world.expansionCalls.push(args);
        return [{result: {count: 27, oldest: 0, rounds: 1, scrolls: 0, stable: 0, stop_reason: "window_start_reached"},
          documentId: target.documentIds ? target.documentIds[0] : "doc-1"}];
      }
      if (args && args.length === 2) {
        const [kind, mode] = args;
        const tab = world.tabs.get(target.tabId);
        const customListing = mode === "listing" && listingForUrl ? listingForUrl(tab && tab.url || "") : null;
        const result = mode === "listing" ? (kind === "reddit" ? {
          page_kind: "listing", url: "https://www.reddit.com/r/ClaudeAI/new/", final_url: "https://www.reddit.com/r/ClaudeAI/new/",
          observed_at: new Date().toISOString(), posts: [
            {url: "https://www.reddit.com/r/ClaudeAI/comments/in1/post/", title: "窗内帖", author: "a", active_at: "2026-12-28T06:00:00+08:00", reported_replies: 2},
            {url: "https://www.reddit.com/r/ClaudeAI/comments/old1/post/", title: "窗前旧帖", author: "b", active_at: "2026-12-27T06:00:00+08:00", reported_replies: 1},
          ],
        } : {
          page_kind: "listing", url: "https://www.v2ex.com/go/deals", final_url: "https://www.v2ex.com/go/deals",
          observed_at: new Date().toISOString(), items: customListing ? customListing.items : [
            {url: "https://www.v2ex.com/t/123", title: "测试优惠", active_at: "2026-12-28T06:00:00+08:00", reported_replies: 2},
            {url: "https://www.v2ex.com/t/100", title: "窗前旧帖", active_at: "2026-12-27T06:00:00+08:00", reported_replies: 1},
          ], next_url: customListing ? customListing.next_url || null : null,
        }) : (kind === "reddit" ? {
          page_kind: "topic", url: "https://www.reddit.com/r/ClaudeAI/comments/in1/post/", final_url: "https://www.reddit.com/r/ClaudeAI/comments/in1/post/",
          observed_at: new Date().toISOString(), body: "真实正文", body_truncated: false,
          replies: [{author: "a", body: "回复"}], visible_replies: 1,
        } : {
          page_kind: "topic", url: "https://www.v2ex.com/t/123", final_url: "https://www.v2ex.com/t/123",
          observed_at: new Date().toISOString(), body: "真实正文", body_truncated: false,
          replies: [{author: "a", body: "回复"}], visible_replies: 1,
        });
        return [{result, documentId: target.documentIds ? target.documentIds[0] : "doc-1"}];
      }
      if (/=> 1|=>1/.test(source)) return [{result: 1, documentId: "doc-1"}];
      return [{result: {href: "https://www.v2ex.com/go/deals", ready: "complete", text: 1000, forum: true, reddit: true}, documentId: "doc-1"}];
    }},
  };
  const packet = {source_id: "v2ex-deals", kind: "forum", url: "https://www.v2ex.com/go/deals", readonly: true,
    window: {date: "2026-12-28", start: "2026-12-27T07:30:00+08:00", end: "2026-12-28T07:30:00+08:00"},
    collect: {request_interval_seconds: 0, reddit_topic_limit: 1, forum_page_limit: 2, forum_topic_limit: 1}};
  const job = {id: 42, lease: "0123456789abcdef0123456789abcdef", packet, deadline: new Date(Date.now() + 600000).toISOString()};
  const fetch = async (url, init) => {
    const body = JSON.parse(init.body);
    if (body.action === "next") return {ok: true, json: async () => ({job: {id: job.id}})};
    if (body.action === "claim") return {ok: true, json: async () => ({job})};
    if (body.action === "finish") {
      world.finishBodies.push(body);
      return {ok: true, json: async () => ({ok: true})};
    }
    throw new Error("unexpected action " + body.action);
  };
  const sandbox = {
    console, chrome, fetch, AbortSignal, URL, Date, Number, String, Boolean, Set, Map, JSON, Math, RegExp, Error, Object, Array, Promise, Intl,
    YangmaoDesktopIdentity: {caller: async () => ({engine: "chrome", instance_id: "managed-chrome", profile_id: "managed-chrome-profile"})},
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  for (const file of ["forum-reddit.js", "forum-reddit-transport.js"])
    vm.runInContext(fs.readFileSync(path.join(EXT, file), "utf8"), sandbox, {filename: file});
  return {world, sandbox, job};
}

(async () => {
  const {world, sandbox} = transportWorld();
  const transport = sandbox.YangmaoForumRedditTransport.create({
    engine: () => "chrome",
    pairingToken: async () => "token",
    waiting: async () => {},
    reloading: () => false,
    stops: new Map(),
  });
  await transport.poll();

  ck("finish 已交回且 outcome=capture", world.finishBodies.length === 1 && world.finishBodies[0].outcome === "capture",
    JSON.stringify(world.finishBodies[0] && {outcome: world.finishBodies[0].outcome, reason: world.finishBodies[0].reason}));
  const finish = world.finishBodies[0] || {};
  ck("capture schema/readonly/source 正确", finish.capture && finish.capture.schema === "yangmao-forum-reddit-intake-v1" &&
    finish.capture.readonly === true && finish.capture.source_id === "v2ex-deals" && finish.capture.source_kind === "forum",
    JSON.stringify(finish.capture && {schema: finish.capture.schema, readonly: finish.capture.readonly, source: finish.capture.source_id}));
  ck("listing+topic 两页都入 pages", finish.capture && finish.capture.pages && finish.capture.pages.length === 2,
    String(finish.capture && finish.capture.pages && finish.capture.pages.length));
  ck("coverage 有 listed/bodies/window_proven", finish.capture && finish.capture.coverage &&
    finish.capture.coverage.listed === 2 && finish.capture.coverage.bodies === 1 && finish.capture.coverage.window_proven === true,
    JSON.stringify(finish.capture && finish.capture.coverage));
  ck("finish 携带浏览器身份", finish.browser && finish.browser.engine === "chrome" && finish.browser.instance_id === "managed-chrome");
  ck("采集标签最终关闭", world.removedTabs.length === 1, JSON.stringify(world.removedTabs));

  const win = world.createdWindows[0];
  ck("lane 窗 type=normal state=normal 非 offscreen/minimized", !!win && win.type === "normal" && win.state === "normal" &&
    win.width === 800 && win.height === 600 && win.left >= 0 && win.top >= 1080 && win.left + 800 <= 1600 && win.top + 600 <= 1980,
    JSON.stringify(win));
  ck("lane 锚点是 reader-blank marker", !!win && typeof win.url === "string" && win.url.includes("reader-blank#ym-lane-forum-reddit"), win && win.url);
  ck("前台窗口已恢复", world.focusRestored === true);
  ck("transport 忙态复位", transport.busy() === false);

  const redditFixture = transportWorld();
  redditFixture.job.packet = {source_id: "ClaudeAI", kind: "reddit", url: "https://www.reddit.com/r/ClaudeAI/new/", readonly: true,
    window: {date: "2026-12-28", start: "2026-12-27T07:30:00+08:00", end: "2026-12-28T07:30:00+08:00"},
    collect: {request_interval_seconds: 4, reddit_topic_limit: 1, forum_page_limit: 1, forum_topic_limit: 0}};
  const redditTransport = redditFixture.sandbox.YangmaoForumRedditTransport.create({
    engine: () => "chrome", pairingToken: async () => "token", waiting: async () => {}, reloading: () => false, stops: new Map(),
  });
  await redditTransport.poll();
  const expansionCall = redditFixture.world.expansionCalls && redditFixture.world.expansionCalls[0];
  ck("Reddit 滚动扩展按请求间隔传步长并使用有界深度", !!expansionCall && expansionCall[0] === "reddit" &&
    expansionCall[1] === Date.parse("2026-12-27T07:30:00+08:00") && expansionCall[2] === 120 && expansionCall[3] === 4000,
    JSON.stringify(expansionCall));
  const redditFinish = redditFixture.world.finishBodies[0] || {};
  ck("Reddit listing 回执带 expansion 诊断", !!(redditFinish.capture && redditFinish.capture.pages && redditFinish.capture.pages[0] &&
    redditFinish.capture.pages[0].expansion && redditFinish.capture.pages[0].expansion.stop_reason),
    JSON.stringify(redditFinish.capture && redditFinish.capture.pages && redditFinish.capture.pages[0] && redditFinish.capture.pages[0].expansion));

  const background = fs.readFileSync(path.join(EXT, "background.js"), "utf8");
  ck("background 装载 forum-reddit 模块", background.includes('importScripts("forum-reddit.js")') && background.includes('importScripts("forum-reddit-transport.js")'));
  ck("background alarm 轮询 forumRedditTransport", background.includes("forumRedditTransport.poll()"));
  ck("网络停点监听覆盖 linux/v2ex/reddit", /urls:\["https:\/\/x\.com\/\*","https:\/\/linux\.do\/\*","https:\/\/www\.v2ex\.com\/\*","https:\/\/www\.reddit\.com\/\*"\]/.test(background));
  ck("孤儿收割白名单含 forum-reddit", /lanes:\[[^\]]*"forum-reddit"/.test(background));

  function extractorResult(title, body, status, rows) {
    const page = {
      document: {title, body: {innerText: body}, visibilityState: "visible", querySelector: () => null,
        querySelectorAll: sel => sel.includes("topic-list-item") ? (rows || []) : []},
      location: {href: "https://linux.do/c/welfare/36", hostname: "linux.do"},
      performance: {getEntriesByType: () => [{responseStatus: status}]},
      URL, Date, Number, String, Boolean, Set, Map, JSON, Math, RegExp, Error, Object, Array, Promise,
    };
    vm.createContext(page);
    vm.runInContext(fs.readFileSync(path.join(EXT, "forum-reddit.js"), "utf8"), page);
    return page.YangmaoForumReddit.extractInPage("forum", "listing");
  }
  function extractorStop(title, body, status) {
    return extractorResult(title, body, status, []).stop;
  }
  ck("空壳 Cloudflare 403 也落成访问停点", extractorStop("请稍候…", "", 403)?.reason === "challenge");
  ck("Reddit network-security 拦截落成访问停点", extractorStop("", "You've been blocked by network security. File a ticket", 403)?.reason === "challenge");
  const normalLinuxBody = `福利羊毛 登录 验证码 ${"正常讨论内容 ".repeat(240)}`;
  ck("linux.do 长列表页含验证码字样不误判停点", extractorStop("最新福利羊毛话题 - LINUX DO", normalLinuxBody, 200) === null);

  function v2exTopicStop(body) {
    const page = {
      document: {title: "做了一个偷懒摸鱼的 ADE - V2EX", body: {innerText: body, querySelector: () => null}, visibilityState: "visible",
        querySelector: sel => sel.includes(".topic_content") ?
          {querySelectorAll: () => [], closest: () => null} : null,
        querySelectorAll: () => []},
      location: {href: "https://www.v2ex.com/t/1268020", hostname: "www.v2ex.com"},
      performance: {getEntriesByType: () => [{responseStatus: 200}]},
      URL, Date, Number, String, Boolean, Set, Map, JSON, Math, RegExp, Error, Object, Array, Promise,
    };
    vm.createContext(page);
    vm.runInContext(fs.readFileSync(path.join(EXT, "forum-reddit.js"), "utf8"), page);
    return page.YangmaoForumReddit.extractInPage("forum", "topic").stop;
  }
  ck("V2EX 短详情页页眉登录/注册不误判登录墙", v2exTopicStop("首页 注册 登录 V2EX › 分享创造 做了一个偷懒摸鱼的 ADE 以前用 AI 开发") === null);

  const outlierFixture = transportWorld(url => {
    if (url.includes("p=2")) return {items: [
      {url: "https://www.v2ex.com/t/1268000", title: "窗内话题", active_at: "2026-12-28T06:00:00+08:00", reported_replies: 1},
      {url: "https://www.v2ex.com/t/1267000", title: "窗前旧帖", active_at: "2026-12-27T06:00:00+08:00", reported_replies: 1},
    ]};
    return {items: [
      {url: "https://www.v2ex.com/t/1268291", title: "窗后新帖", active_at: "2026-12-28T12:39:12.000Z", reported_replies: 1},
      {url: "https://www.v2ex.com/t/1260000", title: "被顶起的窗前旧帖", active_at: "2026-12-26T13:48:58.000Z", reported_replies: 1},
      {url: "https://www.v2ex.com/t/1268087", title: "列表尾部仍晚于窗口起点", active_at: "2026-12-28T09:01:18.000Z", reported_replies: 1},
    ]};
  });
  const outlierTransport = outlierFixture.sandbox.YangmaoForumRedditTransport.create({
    engine: () => "chrome", pairingToken: async () => "token", waiting: async () => {}, reloading: () => false, stops: new Map(),
  });
  await outlierTransport.poll();
  const outlierFinish = outlierFixture.world.finishBodies[0] || {};
  const outlierListingPages = ((outlierFinish.capture || {}).pages || []).filter(page => page.page_kind === "listing").length;
  ck("V2EX 被顶起旧帖不提前证毕窗口且继续翻下一页", outlierListingPages === 2 &&
    outlierFinish.capture && outlierFinish.capture.coverage && outlierFinish.capture.coverage.window_proven === true,
    JSON.stringify({listingPages: outlierListingPages, coverage: outlierFinish.capture && outlierFinish.capture.coverage}));

  const link = {innerText: "测试话题", textContent: "测试话题", getAttribute: name => name === "href" ? "/t/topic/123" : null};
  const timeEl = {innerText: "1 分钟", textContent: "1 分钟", getAttribute: () => null};
  const countEl = {innerText: "7", textContent: "7", getAttribute: () => null};
  const row = {querySelector: sel => {
    if (sel === "a.title") return link;
    if (sel === ".replies,.count_livid,a.count_livid,.posts-map,.number") return countEl;
    if (sel === "span.small.fade,td.last-updated,td.activity,.activity") return timeEl;
    return null;
  }};
  const linuxListing = extractorResult("最新福利羊毛话题 - LINUX DO", normalLinuxBody, 200, [row]);
  const linuxAt = Date.parse(linuxListing.items && linuxListing.items[0] && linuxListing.items[0].active_at || "");
  ck("linux.do 无“前”的相对时间可解析", Number.isFinite(linuxAt) && Date.now() - linuxAt >= 45000 && Date.now() - linuxAt < 120000,
    String(linuxListing.items && linuxListing.items[0] && linuxListing.items[0].active_at));

  function mockEl(textValue, options = {}) {
    return {
      innerText: textValue || "", textContent: textValue || "",
      getAttribute: name => (options.attrs || {})[name] ?? null,
      querySelector: sel => (options.one || {})[sel] || null,
      querySelectorAll: sel => (options.all || {})[sel] || [],
      closest: sel => (options.closestTo || {})[sel] || null,
    };
  }
  const authorSelector = ".names .username,a[href^='/u/']";
  const topicPost = mockEl("", {all: {[authorSelector]: [mockEl(""), mockEl("linuxuser")]}});
  const bodyEl = mockEl("真实正文", {closestTo: {".topic-post": topicPost}, all: {"a[href]": [], "img[src]": []}});
  const replyPost = mockEl("", {all: {[authorSelector]: [mockEl(""), mockEl("replyuser")]}});
  const replyBody = mockEl("真实回复");
  replyPost.querySelector = sel => sel === ".cooked,.post,.reply_content,.markdown_body" ? replyBody : null;
  const titleEl = mockEl("真实标题");
  const detailDocument = {
    title: "真实标题 - LINUX DO", visibilityState: "visible",
    body: {innerText: `普通讨论 ${"内容 ".repeat(80)}`, querySelector: () => null},
    querySelector: sel => {
      if (sel === "#topic,.topic-post,.topic-body,article") return topicPost;
      if (sel === "#post_1 .cooked,article[data-post-number='1'] .cooked,.topic-post:first-child .cooked,.cooked,.topic-post .post,.post") return bodyEl;
      if (sel === "h1,.topic-title,.header .item_title") return titleEl;
      return null;
    },
    querySelectorAll: sel => sel === ".topic-post:not(:first-child)" ? [replyPost] : [],
  };
  const detailPage = {
    document: detailDocument,
    location: {href: "https://linux.do/t/topic/123", hostname: "linux.do"},
    performance: {getEntriesByType: () => [{responseStatus: 200}]},
    URL, Date, Number, String, Boolean, Set, Map, JSON, Math, RegExp, Error, Object, Array, Promise,
  };
  vm.createContext(detailPage);
  vm.runInContext(fs.readFileSync(path.join(EXT, "forum-reddit.js"), "utf8"), detailPage);
  const linuxDetail = detailPage.YangmaoForumReddit.extractInPage("forum", "topic");
  ck("linux.do 作者取真实用户名而不是空头像链接", linuxDetail.topic && linuxDetail.topic.author === "linuxuser" &&
    linuxDetail.replies && linuxDetail.replies[0] && linuxDetail.replies[0].author === "replyuser",
    JSON.stringify({topic: linuxDetail.topic && linuxDetail.topic.author, reply: linuxDetail.replies && linuxDetail.replies[0] && linuxDetail.replies[0].author}));

  const nowMs = Date.now();
  const isoHours = h => new Date(nowMs - h * 3600000).toISOString();
  const scrollStates = [
    [1, 2, 3], [4, 5, 6], [7, 8, 9], [20, 25, 26],
  ].map(group => group.map(h => ({getAttribute: name => name === "created-timestamp" ? isoHours(h) : null})));
  let scrollState = 0, scrolls = 0;
  const expansionDocument = {
    body: {scrollHeight: 1000},
    documentElement: {scrollHeight: 1000},
    querySelectorAll: sel => sel === "shreddit-post" ? scrollStates[scrollState] : [],
  };
  const expansionPage = {
    document: expansionDocument, setTimeout, URL, Date, Number, String, Boolean, Set, Map, JSON, Math, RegExp, Error, Object, Array, Promise,
  };
  expansionPage.window = Object.assign(expansionPage, {scrollTo: () => {scrolls += 1; scrollState = Math.min(scrollState + 1, scrollStates.length - 1);}});
  vm.createContext(expansionPage);
  vm.runInContext(fs.readFileSync(path.join(EXT, "forum-reddit.js"), "utf8"), expansionPage);
  const expanded = await expansionPage.YangmaoForumReddit.expandInPage("reddit", nowMs - 24 * 3600000, 10, 1);
  ck("Reddit 虚拟列表数量不变时仍按最旧时间继续翻页", Number.isFinite(expanded.oldest) && expanded.oldest <= nowMs - 24 * 3600000 && scrolls >= 3,
    JSON.stringify({oldest: expanded.oldest, scrolls}));

  const createdOnlyStates = [
    [1, 2, 3], [4, 5, 6], [20, 25, 26],
  ].map(group => group.map(h => ({getAttribute: name => name === "created" ? isoHours(h) : null, querySelector: () => null})));
  let createdOnlyState = 0, createdOnlyScrolls = 0;
  const createdOnlyDocument = {
    body: {scrollHeight: 1000},
    documentElement: {scrollHeight: 1000},
    querySelectorAll: sel => sel === "shreddit-post" ? createdOnlyStates[createdOnlyState] : [],
  };
  const createdOnlyPage = {
    document: createdOnlyDocument, setTimeout, URL, Date, Number, String, Boolean, Set, Map, JSON, Math, RegExp, Error, Object, Array, Promise,
  };
  createdOnlyPage.window = Object.assign(createdOnlyPage, {scrollTo: () => {
    createdOnlyScrolls += 1;
    createdOnlyState = Math.min(createdOnlyState + 1, createdOnlyStates.length - 1);
  }});
  vm.createContext(createdOnlyPage);
  vm.runInContext(fs.readFileSync(path.join(EXT, "forum-reddit.js"), "utf8"), createdOnlyPage);
  const createdOnlyExpanded = await createdOnlyPage.YangmaoForumReddit.expandInPage("reddit", nowMs - 24 * 3600000, 10, 1);
  ck("Reddit created fallback 时间也驱动虚拟列表继续翻页", Number.isFinite(createdOnlyExpanded.oldest) && createdOnlyExpanded.oldest <= nowMs - 24 * 3600000 && createdOnlyScrolls >= 2,
    JSON.stringify({oldest: createdOnlyExpanded.oldest, scrolls: createdOnlyScrolls}));

  console.log(`PASS ${pass} checks`);
  if (fail) process.exit(1);
})().catch(error => {console.error(error); process.exit(1);});
