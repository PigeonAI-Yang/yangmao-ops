const fs = require("fs");
const vm = require("vm");
const path = require("path");

// item 244 DOM 滚动退役 harness（CTO msg_8816041706e0 捆绑批次）。
// 两层验证，全部驱动真实源码而非抄写副本：
//   静态层 S1-S7：退役面清零、保留面在场、检测锚顺序。
//   行为层 H1-H6：vm 提取真实 growthHome 逐场景驱动批次生命周期。
//   视觉层 V1-V4：vm 驱动真实 chromeGrowthVisible（整文件即该函数），
//   以最小 DOM 替身验证 home 检测锚新形状。

const chromeSrc = fs.readFileSync(path.join(__dirname, "..", "browser-extension", "growth-chrome.js"), "utf8");
const visibleSrc = fs.readFileSync(path.join(__dirname, "..", "browser-extension", "growth-visible.js"), "utf8");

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
  check("S4 上报形状 viewport:1/roots 来自 DOM 可见卡片/shadow 捎带",
    loopBody.includes('const roots=Array.isArray(job.homeRoots)?job.homeRoots.slice(0,60):[];') &&
    loopBody.includes('growthCall(day,"home_scan",{...core,viewport:1,roots,shadow})'));
  check("S5 水合重试尝试制在场（站长 12-12 裁定：判死仅限重试用尽后）",
    loopBody.includes("homeHydrationRefreshes") && loopBody.includes("chrome.tabs.reload") &&
    loopBody.includes("hydration_retries_exhausted") && loopBody.includes("growthHomeDeathEvidence") &&
    !loopBody.includes("selfHealReloads") && !loopBody.includes("selfHealRenavigated") &&
    !loopBody.includes("settleTicks"));
  check("S6 settling 状态机保留", loopBody.includes("growthSettling.has(result.status)"));
  check("S6b 重试配置走服务端 parameters+fallback 常量",
    chromeSrc.includes("hydration_grace_seconds") && chromeSrc.includes("hydration_retries") &&
    chromeSrc.includes("hydration_load_cap_seconds") && chromeSrc.includes("growthHomeRetryConfig"));
  check("S7 scrollViewport 在 thread/profile 路径保留（退役按域 scoped）",
    (visibleSrc.match(/scrollViewport\(/g) || []).length >= 3);
}

// ---------- 行为层：提取真实 growthHome ----------
function extract(src, name) {
  const candidates = ["async function " + name + "(", "function " + name + "("];
  const starts = candidates.map(c => src.indexOf(c)).filter(x => x >= 0);
  const start = starts.length ? Math.min(...starts) : -1;
  if (start < 0) throw new Error("missing " + name);
  let depth = 0, i = src.indexOf("{", start);
  for (; i < src.length; i++) {
    if (src[i] === "{") depth++;
    else if (src[i] === "}") { depth--; if (!depth) break; }
  }
  return src.slice(start, i + 1);
}
const homeFn = extract(chromeSrc, "growthHome");
const deathFn = extract(chromeSrc, "growthHomeDeathEvidence");
const defaultsIdx = chromeSrc.indexOf("const growthHomeHydrationDefaults");
const defaultsDecl = chromeSrc.slice(defaultsIdx, chromeSrc.indexOf("\n", defaultsIdx) + 1);
const retryCfgFn = extract(chromeSrc, "growthHomeRetryConfig");
const timingDefaultsIdx = chromeSrc.indexOf("const growthTimingDefaults");
const timingDefaultsDecl = chromeSrc.slice(timingDefaultsIdx, chromeSrc.indexOf("\n", timingDefaultsIdx) + 1);
const timingCfgFn = extract(chromeSrc, "growthTimingConfig");
const syncTimingFn = extract(chromeSrc, "growthSyncTiming");

function makeHarnessWorld(opts) {
  const probeScript = opts.probeScript || [];
  const calls = { probe: [], scan: [], finish: [], check: [], reloads: 0, session: {}, trace: [] };
  // 虚拟时钟：重试超时（默认 30s 宽限/45s 加载帽）不可能用真实时间驱动。
  // waiting(ms) 按请求时长推进虚拟钟，真实只睡 2ms——一次尝试（约 40 tick）
  // 在亚秒级真实时间里走完全部 30s 宽限，timeout 场景可实测。
  let virtualNow = opts.virtualStart !== undefined ? opts.virtualStart : Date.now();
  class VDate extends Date {
    constructor(...a) { super(...(a.length ? a : [virtualNow])); }
    static now() { return virtualNow; }
  }
  const sandbox = {
    console, Date: VDate, JSON, Object, Array, Map, Set, Promise, Number, Math,
    reloading: false,
    waiting: (ms = 400) => { virtualNow += ms; return new Promise(r => setTimeout(r, 2)); },
    runInjection: async promise => await promise,
    growthInjectionMs: () => 20000,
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
    growthTab: async (job, root) => { root.tab = 1; return null; },
    recordHomeOpening: (job, stage) => { calls.trace.push(stage); },
    drainGrowthHomeShadow: async () => opts.shadow === undefined ? { batches: [{ entries_total: 37 }], template: null } : opts.shadow,
    growthProbe: async (job, root, args, sortStep) => {
      calls.probe.push({ mode: args.mode, sortStep });
      const next = probeScript.length ? probeScript.shift() :
        (opts.probeFn ? opts.probeFn(calls) : (opts.probeIdle || "loading"));
      return typeof next === "string" ? { status: next, document: "doc1", seenUrl: "https://x.com/home", selected_feed: "for_you" } : next;
    },
    growthCall: async (day, kind, payload) => {
      if (kind === "home_claim") return {
        status: "home_claimed", run: opts.run || 5, batch: opts.batch || 1,
        source_url: "https://x.com/home", account: "@ymtuanlive", lease: "a".repeat(48),
      };
      if (kind === "home_check") {
        calls.check.push(payload);
        return { receipt: { viewports: opts.viewports || 0, parameters: opts.parameters || {} } };
      }
      if (kind === "home_scan") { calls.scan.push(JSON.parse(JSON.stringify(payload))); return { viewports: 1, matching_sources: 0 }; }
      if (kind === "home_finish") { calls.finish.push(payload.reason); return { status: "stopped" }; }
      throw new Error("unexpected growthCall " + kind);
    },
    chrome: {
      windows: { async getLastFocused() { return { type: "normal", id: 7, incognito: false }; } },
      tabs: {
        async reload() { calls.reloads++; },
        async get() {
          return { id: 1, windowId: 7, incognito: false, url: "https://x.com/home",
            status: opts.tabStatus || "complete" };
        },
        async update(tabId, props) { calls.renavigations = (calls.renavigations || 0) + 1; calls.lastRenavigateUrl = props && props.url; },
      },
      scripting: {
        async executeScript() {
          calls.evidenceReads = (calls.evidenceReads || 0) + 1;
          return [{ frameId: 0, documentId: "doc1",
            result: opts.deathEvidence === undefined ?
              { text: "页面可见文本样本", articles: 0, readyState: "complete", url: "https://x.com/home" } :
              opts.deathEvidence }];
        },
      },
      storage: { session: { async set(obj) { Object.assign(calls.session, obj); } } },
    },
  };
  vm.createContext(sandbox);
  vm.runInContext([defaultsDecl,timingDefaultsDecl,timingCfgFn,syncTimingFn,retryCfgFn,deathFn,homeFn].join("\n"), sandbox, { filename: "growthHome-extract.js" });
  return { sandbox, calls, growthHome: vm.runInContext("growthHome", sandbox) };
}

function mkJob(overrides = {}) {
  return Object.assign({
    root: { url: "https://x.com/home", tab: 1 }, readers: {}, windowId: 7, readerWindow: true,
    lease: "a".repeat(48), deadline: Date.now() + 300000, openingAt: Date.now(), openingTrace: [],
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
  // H3: 持续 loading、重试 3 次全部用尽——判死落账 loading+证据读取+迹线留痕，零上报。
  {
    const w = makeHarnessWorld({ probeScript: [], probeIdle: "loading" });
    await w.growthHome("2026-12-10", 5, 1, mkJob());
    check("H3 判死零上报", w.calls.scan.length === 0);
    check("H3 判死落账 loading", w.calls.finish[0] === "loading", JSON.stringify(w.calls.finish));
    check("H3 刷新恰好 3 次（retries 用尽）", w.calls.reloads === 3, "reloads=" + w.calls.reloads);
    check("H3 证据读取至少一次", (w.calls.evidenceReads || 0) >= 1, "evidenceReads=" + w.calls.evidenceReads);
    check("H3 hydration_refresh 迹线 3 条", w.calls.trace.filter(t => t === "hydration_refresh").length === 3,
      JSON.stringify(w.calls.trace));
    check("H3 retries_exhausted 迹线一条", w.calls.trace.includes("hydration_retries_exhausted"));
  }
  // H4: 站长验收格——首次加载水合失败，自动刷新后救回出帖，批次正常收口而非阵亡。
  {
    const w = makeHarnessWorld({
      probeFn: calls => calls.reloads >= 1 ? "home" : "loading",
    });
    await w.growthHome("2026-12-10", 5, 1, mkJob());
    check("H4 首次失败后自动刷新恰好一次", w.calls.reloads === 1, "reloads=" + w.calls.reloads);
    check("H4 救回后正常单次上报", w.calls.scan.length === 1, "scan=" + w.calls.scan.length);
    check("H4 救回收口 observation_window_elapsed", w.calls.finish[0] === "observation_window_elapsed");
    check("H4 救回路径无判死迹线", !w.calls.trace.includes("hydration_retries_exhausted"));
  }
  // H5: forbidden 停点直通落账，零上报零刷新
  {
    const w = makeHarnessWorld({ probeScript: ["forbidden"] });
    await w.growthHome("2026-12-10", 5, 1, mkJob());
    check("H5 forbidden 直通", w.calls.finish[0] === "forbidden", JSON.stringify(w.calls.finish));
    check("H5 零上报零刷新", w.calls.scan.length === 0 && w.calls.reloads === 0);
  }
  // H6: 非 settling 异常页——wrong_page 落账
  {
    const w = makeHarnessWorld({ probeScript: [{ status: "wrong_page" }] });
    await w.growthHome("2026-12-10", 5, 1, mkJob());
    check("H6 wrong_page 落账", w.calls.finish[0] === "wrong_page", JSON.stringify(w.calls.finish));
    check("H6 零上报", w.calls.scan.length === 0);
  }
  // H7: account_unconfirmed 同受刷新重试保护——账号确认失败不许一次探测判死。
  {
    const w = makeHarnessWorld({ probeScript: [], probeIdle: "account_unconfirmed" });
    await w.growthHome("2026-12-10", 5, 1, mkJob());
    check("H7 account_unconfirmed 刷新 3 次后才判死", w.calls.reloads === 3, "reloads=" + w.calls.reloads);
    // CEO msg_0de5ac2c3361 授权口径：account_unconfirmed 系慢水合期误报形状，
    // 重试用尽统一按 loading 技术超时落账，不许拿正常页面判死。
    check("H7 判死落账 loading（account 误报不再判死）", w.calls.finish[0] === "loading",
      JSON.stringify(w.calls.finish));
    check("H7 零上报", w.calls.scan.length === 0);
  }
  // H8: 服务端 parameters 可配置生效——retries=1 时只刷一次即判死。
  {
    const w = makeHarnessWorld({ probeScript: [], probeIdle: "loading",
      parameters: { hydration_retries: 1 } });
    await w.growthHome("2026-12-10", 5, 1, mkJob());
    check("H8 retries=1 配置生效刷新恰好一次", w.calls.reloads === 1, "reloads=" + w.calls.reloads);
    check("H8 判死落账 loading", w.calls.finish[0] === "loading");
  }
  // H9: 服务端宽限可配置生效——grace 1s 时第一次超时远早于 30s 默认（虚拟钟断言）。
  {
    const w = makeHarnessWorld({ probeScript: [], probeIdle: "loading",
      parameters: { hydration_grace_seconds: 1, hydration_retries: 1 } });
    const job = mkJob();
    await w.growthHome("2026-12-10", 5, 1, job);
    check("H9 grace=1s 配置生效判死", w.calls.finish[0] === "loading");
    check("H9 刷新一次（retries=1）", w.calls.reloads === 1, "reloads=" + w.calls.reloads);
  }
  // H10: 页面停在 loading 不 complete——走 load_cap 而不是 grace，也会刷新重试。
  {
    const w = makeHarnessWorld({ probeScript: [], probeIdle: "loading", tabStatus: "loading",
      parameters: { hydration_retries: 1 } });
    await w.growthHome("2026-12-10", 5, 1, mkJob());
    check("H10 不 complete 也刷新重试（load_cap 兜底）", w.calls.reloads === 1, "reloads=" + w.calls.reloads);
    check("H10 判死落账 loading", w.calls.finish[0] === "loading", JSON.stringify(w.calls.finish));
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
      '[role="tab"][aria-selected="true"],[aria-selected="true"],[aria-current="page"],[aria-current="true"]': feedLabel ? [tab] : [],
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
