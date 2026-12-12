const fs = require("fs");
const vm = require("vm");

// item 244 DOM 滚动退役 harness（CTO msg_8816041706e0 捆绑批次）。
// 两层验证，全部驱动真实源码而非抄写副本：
//   静态层 S1-S7：退役面清零、保留面在场、检测锚顺序。
//   行为层 H1-H6：vm 提取真实 growthHome 逐场景驱动批次生命周期。
//   视觉层 V1-V4：vm 驱动真实 chromeGrowthVisible（整文件即该函数），
//   以最小 DOM 替身验证 home 检测锚新形状。

const chromeSrc = fs.readFileSync("J:/PigeonYang/yangmao-ops/browser-extension/growth-chrome.js", "utf8");
const visibleSrc = fs.readFileSync("J:/PigeonYang/yangmao-ops/browser-extension/growth-visible.js", "utf8");

const results = [];
function check(name, cond, detail) {
  results.push({ name, pass: !!cond, detail: detail || "" });
}

// ---------- 静态层 ----------
{
  const homeIdx = visibleSrc.indexOf('if(expected.mode==="home")');
  const cardsIdx = visibleSrc.indexOf("const cards=articles.flatMap");
  check("S1 visible 无 home_scroll 痕迹", !visibleSrc.includes("home_scroll"));
  check("S2 home 检测先于 cards 提取（home 不再走 DOM 扫描注入）", homeIdx > 0 && cardsIdx > 0 && homeIdx < cardsIdx,
    `home@${homeIdx} cards@${cardsIdx}`);
  check("S3 chrome 主循环滚动痕迹清零",
    !chromeSrc.includes("home_scroll") && !chromeSrc.includes("homeScrollReadyAt") &&
    !chromeSrc.includes("scrollStalls") && !chromeSrc.includes("scrollReloaded") &&
    !chromeSrc.includes("scrolledThrough"));
  const loopStart = chromeSrc.indexOf("async function growthHome");
  const loopBody = chromeSrc.slice(loopStart);
  check("S4 上报形状 viewport:1/roots 空数组/shadow 捎带",
    loopBody.includes('growthCall(day,"home_scan",{...core,viewport:1,roots:[],shadow})'));
  check("S5 hydration 自救阶梯保留", loopBody.includes("selfHealReloads") &&
    loopBody.includes("chrome.tabs.reload") && loopBody.includes("settleTicks>=20"));
  check("S6 settling 状态机保留", loopBody.includes("growthSettling.has(result.status)") &&
    loopBody.includes("job.settleTicks=0"));
  check("S7 scrollViewport 在 thread/profile 路径保留（退役按域 scoped）",
    (visibleSrc.match(/scrollViewport\(/g) || []).length >= 3);
}

// ---------- 行为层：提取真实 growthHome ----------
function extract(src, name) {
  const start = src.indexOf("async function " + name);
  if (start < 0) throw new Error("missing " + name);
  let depth = 0, i = src.indexOf("{", start);
  for (; i < src.length; i++) {
    if (src[i] === "{") depth++;
    else if (src[i] === "}") { depth--; if (!depth) break; }
  }
  return src.slice(start, i + 1);
}
const homeFn = extract(chromeSrc, "growthHome");

function makeHarnessWorld(opts) {
  const probeScript = opts.probeScript || [];
  const calls = { probe: [], scan: [], finish: [], check: [], reloads: 0, session: {} };
  const sandbox = {
    console, Date, JSON, Object, Array, Map, Set, Promise, Number, Math,
    reloading: false,
    // 必须真实耗时:重新导航会把期限放满+43s,零耗时等待在 deadline 前会把微任务
    // 循环打到内存耗尽(真实浏览器里 waiting 是 400ms 实体等待,不存在该问题)。
    waiting: () => new Promise(r => setTimeout(r, 5)),
    growthStops: new Set(["login", "challenge", "forbidden", "rate_limit"]),
    growthSettling: new Set(["loading", "account_unconfirmed", "page_unconfirmed",
      "profile_unconfirmed", "uid_unconfirmed", "thread_unconfirmed", "latest_sort_unconfirmed"]),
    growthHomePrefix: "ym_growth_home:",
    YangmaoXRequestPacer: { defaults: {}, async config() { return {}; } },
    growthNetworkStop: () => null,
    growthReadAffected: () => false,
    rememberGrowthStop: (job, reason) => ({ reason }),
    growthRequestIssues: () => [],
    growthCleanup: async () => { },
    recordHomeOpening: () => { },
    growthTab: async (job, root) => { root.tab = 1; return null; },
    drainGrowthHomeShadow: async () => opts.shadow === undefined ? { batches: [{ entries_total: 37 }], template: null } : opts.shadow,
    growthProbe: async (job, root, args, sortStep) => {
      calls.probe.push({ mode: args.mode, sortStep });
      const next = probeScript.length ? probeScript.shift() : (opts.probeIdle || "loading");
      return typeof next === "string" ? { status: next, document: "doc1", seenUrl: "https://x.com/home", selected_feed: "for_you" } : next;
    },
    growthCall: async (day, kind, payload) => {
      if (kind === "home_claim") return {
        status: "home_claimed", run: opts.run || 5, batch: opts.batch || 1,
        source_url: "https://x.com/home", account: "@ymtuanlive", lease: "a".repeat(48),
      };
      if (kind === "home_check") { calls.check.push(payload); return { receipt: { viewports: opts.viewports || 0 } }; }
      if (kind === "home_scan") { calls.scan.push(JSON.parse(JSON.stringify(payload))); return { viewports: 1, matching_sources: 0 }; }
      if (kind === "home_finish") { calls.finish.push(payload.reason); return { status: "stopped" }; }
      throw new Error("unexpected growthCall " + kind);
    },
    chrome: {
      windows: { async getLastFocused() { return { type: "normal", id: 7, incognito: false }; } },
      tabs: {
        async reload() { calls.reloads++; },
        async get() { return { id: 1, windowId: 7, incognito: false, url: "https://x.com/home", status: "complete" }; },
        async update(tabId, props) { calls.renavigations = (calls.renavigations || 0) + 1; calls.lastRenavigateUrl = props && props.url; },
      },
      storage: { session: { async set(obj) { Object.assign(calls.session, obj); } } },
    },
  };
  vm.createContext(sandbox);
  vm.runInContext(homeFn, sandbox, { filename: "growthHome-extract.js" });
  return { sandbox, calls, growthHome: vm.runInContext("growthHome", sandbox) };
}

function mkJob(overrides = {}) {
  return Object.assign({
    root: { url: "https://x.com/home", tab: 1 }, readers: {}, windowId: 7, readerWindow: true,
    lease: "a".repeat(48), deadline: Date.now() + 5000, openingAt: Date.now(), openingTrace: [],
    homeDocumentProtocol: 1, readerKey: "k", requestPacing: {}, pacingTrace: [],
  }, overrides);
}

(async () => {
  // H1: 新批从头走完——单次 probe 命中 home、单次 drain、单次上报 viewport:1/roots[]
  {
    const w = makeHarnessWorld({ probeScript: ["home"] });
    await w.growthHome("2026-12-10", 5, 1, null);
    check("H1 恰好一次 home_scan 上报", w.calls.scan.length === 1, "scan=" + w.calls.scan.length);
    const scan = w.calls.scan[0];
    check("H1 上报 viewport 恒 1", scan && scan.viewport === 1);
    check("H1 上报 roots 为空数组", scan && Array.isArray(scan.roots) && scan.roots.length === 0);
    check("H1 shadow 捎带在场", scan && scan.shadow && scan.shadow.batches && scan.shadow.batches[0].entries_total === 37);
    check("H1 收口原因 observation_window_elapsed", w.calls.finish[0] === "observation_window_elapsed", JSON.stringify(w.calls.finish));
    check("H1 probe 从未携带 home_scroll sortStep", w.calls.probe.every(p => p.sortStep === undefined),
      JSON.stringify(w.calls.probe));
  }
  // H2: 收据已记 viewport=1 的续办批——零 probe 零上报直接收口
  {
    const w = makeHarnessWorld({ probeScript: ["home"], viewports: 1 });
    await w.growthHome("2026-12-10", 5, 1, mkJob());
    check("H2 续办批零 probe", w.calls.probe.length === 0, "probe=" + w.calls.probe.length);
    check("H2 续办批零 scan", w.calls.scan.length === 0);
    check("H2 续办批收口 observation_window_elapsed", w.calls.finish[0] === "observation_window_elapsed");
  }
  // H3: 持续 loading+自救耗尽——按技术死亡落账，零上报
  {
    const w = makeHarnessWorld({ probeScript: [], probeIdle: "loading" });
    const job = mkJob({ settleTicks: 19, selfHealReloads: 2, deadline: Date.now() + 60 });
    await w.growthHome("2026-12-10", 5, 1, job);
    check("H3 技术死亡零上报", w.calls.scan.length === 0);
    check("H3 技术死亡落账 loading", w.calls.finish[0] === "loading", JSON.stringify(w.calls.finish));
    check("H3 自救耗尽后不再 reload", w.calls.reloads === 0, "reloads=" + w.calls.reloads);
  }
  // H4: hydration 失效自救阶梯——settleTicks 到阈值 reload 一次，救回后正常收口
  {
    const w = makeHarnessWorld({ probeScript: ["loading", "home"] });
    const job = mkJob({ settleTicks: 19, deadline: Date.now() + 3000 });
    await w.growthHome("2026-12-10", 5, 1, job);
    check("H4 自救 reload 恰好一次", w.calls.reloads === 1, "reloads=" + w.calls.reloads);
    check("H4 救回后正常单次上报", w.calls.scan.length === 1);
    check("H4 救回后收口 observation_window_elapsed", w.calls.finish[0] === "observation_window_elapsed");
  }
  // H5: forbidden 停点直通落账，零上报零滚动
  {
    const w = makeHarnessWorld({ probeScript: ["forbidden"] });
    await w.growthHome("2026-12-10", 5, 1, mkJob());
    check("H5 forbidden 直通", w.calls.finish[0] === "forbidden", JSON.stringify(w.calls.finish));
    check("H5 零上报", w.calls.scan.length === 0);
  }
  // H6: 非 settling 异常页——wrong_page 落账
  {
    const w = makeHarnessWorld({ probeScript: [{ status: "wrong_page" }] });
    await w.growthHome("2026-12-10", 5, 1, mkJob());
    check("H6 wrong_page 落账", w.calls.finish[0] === "wrong_page", JSON.stringify(w.calls.finish));
    check("H6 零上报", w.calls.scan.length === 0);
  }
  // H7: 站长 12-12 死命令——两次 reload 耗尽后必须强制重新导航 x.com/home 一次再判死，
  //     而不是直接期限死账。selfHealReloads=2 起始+持续 loading：第一格触发重新导航。
  {
    const w = makeHarnessWorld({ probeScript: [], probeIdle: "loading" });
    const job = mkJob({ settleTicks: 19, selfHealReloads: 2, deadline: Date.now() + 60 });
    await w.growthHome("2026-12-10", 5, 1, job);
    check("H7 重新导航恰好一次", w.calls.renavigations === 1, "renav=" + w.calls.renavigations);
    check("H7 重新导航目标是 x.com/home", w.calls.lastRenavigateUrl === "https://x.com/home",
      String(w.calls.lastRenavigateUrl));
    check("H7 重新导航后技术死亡落账 loading", w.calls.finish[0] === "loading", JSON.stringify(w.calls.finish));
    check("H7 零上报", w.calls.scan.length === 0);
  }
  // H8: 重新导航救回——导航后 probe 转 home，批次正常单次上报收口，不再死账。
  {
    const w = makeHarnessWorld({ probeScript: ["loading", "home"], probeIdle: "loading" });
    const job = mkJob({ settleTicks: 19, selfHealReloads: 2, deadline: Date.now() + 3000 });
    await w.growthHome("2026-12-10", 5, 1, job);
    check("H8 重新导航后救回上报一次", w.calls.scan.length === 1, "scan=" + w.calls.scan.length);
    check("H8 收口 observation_window_elapsed", w.calls.finish[0] === "observation_window_elapsed");
  }

  // ---------- 视觉层：真实 chromeGrowthVisible + 最小 DOM 替身 ----------
  function el(opts = {}) {
    const e = {
      isConnected: true, innerText: opts.text || "", children: [],
      getClientRects: () => [{}],
      getBoundingClientRect: () => ({ top: 10, bottom: 50, x: 0, width: 100 }),
      closest: () => null,
      querySelectorAll: (sel) => (opts.buckets && opts.buckets[sel]) || [],
      getAttribute: (k) => (opts.attrs || {})[k] || null,
      parentElement: { closest: () => null },
    };
    return e;
  }
  function visibleDom({ feedLabel = "For you", articles = 5, switcherText = "@ymtuanlive" } = {}) {
    const tab = el({ attrs: { "aria-label": feedLabel, "aria-selected": "true" } });
    const arts = Array.from({ length: articles }, () => el());
    const buckets = {
      '[role="tab"][aria-selected="true"]': feedLabel ? [tab] : [],
      "article": arts,
    };
    const column = el({ buckets });
    const switcher = el({ text: switcherText });
    const ownLink = el({ attrs: { href: "https://x.com/ymtuanlive" } });
    ownLink.href = "https://x.com/ymtuanlive";
    const docBuckets = {
      '[role="alert"],[role="dialog"] h1,[role="dialog"] h2,main h1,main h2': [],
      'iframe[src*="arkoselabs"],iframe[src*="hcaptcha.com"],iframe[src*="recaptcha"]': [],
      'input[autocomplete="current-password"]': [],
      '[data-testid="SideNav_AccountSwitcher_Button"]': [switcher],
      'a[data-testid="AppTabBar_Profile_Link"][href]': [ownLink],
      '[data-testid="primaryColumn"]': [column],
    };
    const document = {
      readyState: "complete",
      querySelectorAll: (sel) => docBuckets[sel] || [],
    };
    return { document };
  }
  async function runVisible(dom) {
    const sandbox = {
      console, JSON, Object, Array, Map, Set, Promise, Date, Math, Number, RegExp, URL,
      location: { pathname: "/home", origin: "https://x.com", href: "https://x.com/home" },
      document: dom.document,
      window: { scrollY: 0, innerHeight: 900 },
      getComputedStyle: () => ({ visibility: "visible" }),
      setTimeout,
    };
    vm.createContext(sandbox);
    vm.runInContext(visibleSrc, sandbox, { filename: "growth-visible.js" });
    const out = await vm.runInContext(
      "chromeGrowthVisible({origin:'https://x.com',account:'@ymtuanlive',mode:'home',path:'/home'})", sandbox);
    return JSON.parse(out);
  }
  {
    const r = await runVisible(visibleDom({ articles: 5 }));
    check("V1 home 态检测成立", r.status === "home", JSON.stringify(r).slice(0, 120));
    check("V1 selected_feed 锚正确", r.selected_feed === "for_you");
    check("V1 article_count 上报", r.article_count === 5, "count=" + r.article_count);
    check("V1 无 cards 字段（DOM 扫描注入已退役）", !("cards" in r));
  }
  {
    const r = await runVisible(visibleDom({ articles: 0 }));
    check("V2 零 article 报 loading（水合未递交）", r.status === "loading", JSON.stringify(r).slice(0, 80));
  }
  {
    const r = await runVisible(visibleDom({ feedLabel: null, articles: 5 }));
    check("V3 无 feed 标签报 page_unconfirmed", r.status === "page_unconfirmed", JSON.stringify(r).slice(0, 80));
  }
  {
    const r = await runVisible(visibleDom({ switcherText: "@someoneelse", articles: 5 }));
    check("V4 账号不符先于 home 检测", r.status === "account_mismatch", JSON.stringify(r).slice(0, 80));
  }

  // ---------- 汇总 ----------
  const failed = results.filter(r => !r.pass);
  for (const r of results) console.log((r.pass ? "PASS" : "FAIL") + " " + r.name + (r.detail ? "  " + r.detail : ""));
  console.log(`\n${results.length - failed.length}/${results.length} PASS`);
  process.exit(failed.length ? 1 : 0);
})().catch(e => { console.error("harness error", e); process.exit(2); });
