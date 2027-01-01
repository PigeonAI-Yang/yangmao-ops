// lane-window 车道分窗 harness（12-21 站长铁律恢复「每车道一窗口/context」回归门，
// 规格 msg_466c839ca18c 返工版）。relationshipLaneWindow 几何/找窗逻辑已从独立
// lane-windows.js 模块并入 relationship-follow.js 自用函数（统一重构归后续批次，
// x-list-transport.js 今晚零字节）。覆盖：
//  A. relationship-follow.js 提取的 relationshipLaneWindowGeometry/relationshipLaneWindow——
//     find-or-create 幂等、两 lane 窗 distinct、几何在显示器矩形内、复用路径、
//     窗关闭自愈、永不采纳 sender/他人窗、不校验 sender 窗。
//  B. loadFollowTab 全局找（窗口偶发属性）——跨窗既存绑定不判死，tab_gone/incognito 判死。
//  C. 接线源级断言——四处窗口来源统一走 relationshipLaneWindow，sender.tab.windowId 退役，
//     lane-windows.js 已删、YangmaoLaneWindows 零引用、growth 车道零依赖。
const fs = require("fs");
const vm = require("vm");
const path = require("path");
const crypto = require("crypto");

const EXT = path.join(__dirname, "..", "browser-extension");
let pass = 0, failn = 0;
function ck(name, cond, extra) {
  if (cond) pass++;
  else { failn++; console.log("FAIL", name, extra || ""); }
}

const SRC = fs.readFileSync(path.join(EXT, "relationship-follow.js"), "utf8");
// 提取 12-21 车道分窗代码块：注册表 + marker + geometry + find-or-create。
const LW_A = SRC.indexOf("const RELATIONSHIP_LANE_WINDOW_SLOTS");
const LW_B = SRC.indexOf("async function openFollowTab(");
ck("A 提取边界 lane-window 块", LW_A >= 0 && LW_B > LW_A, `a=${LW_A} b=${LW_B}`);
const LW_SRC = SRC.slice(LW_A, LW_B).trim();

// ============ A. relationshipLaneWindow（真实源提取 + 状态化 chrome mock）============
function makeWorld({windows = [], tabs = [], displays = [], session = {}} = {}) {
  const world = {
    windows: new Map(windows.map(w => [w.id, {...w}])),
    tabs: new Map(tabs.map(t => [t.id, {...t}])),
    session: {...session},
    nextWindowId: 1000, nextTabId: 5000,
    display: displays, displayError: false,
    ledgerOpens: [],
  };
  const chrome = {
    storage: {session: {
      get: async (k) => { const o = {}; for (const key of [].concat(k)) o[key] = world.session[key]; return o; },
      set: async (o) => { Object.assign(world.session, o); },
      remove: async (k) => { for (const key of [].concat(k)) delete world.session[k]; },
    }},
    system: {display: {getInfo: async () => { if (world.displayError) throw new Error("no display"); return world.display; }}},
    windows: {
      getAll: async () => [...world.windows.values()].map(w => ({...w})),
      get: async (id) => { const w = world.windows.get(id); if (!w) throw new Error("No window with id: " + id); return {...w}; },
      create: async (opts) => {
        const id = world.nextWindowId++;
        const tab = {id: world.nextTabId++, windowId: id, url: opts.url || "", pendingUrl: "",
          active: true, incognito: false, pinned: false, groupId: -1, status: "complete"};
        world.tabs.set(tab.id, tab);
        const win = {id, type: opts.type || "normal", incognito: !!opts.incognito,
          state: opts.state || "normal", width: opts.width, height: opts.height,
          left: opts.left, top: opts.top, focused: !!opts.focused};
        world.windows.set(id, win);
        return {...win};
      },
      update: async () => ({}),
      remove: async (id) => {
        world.windows.delete(id);
        for (const [tid, t] of [...world.tabs]) if (t.windowId === id) world.tabs.delete(tid);
      },
    },
    tabs: {
      get: async (id) => { const t = world.tabs.get(id); if (!t) throw new Error("No tab with id: " + id); return {...t}; },
      query: async ({windowId, active} = {}) => [...world.tabs.values()]
        .filter(t => (windowId == null || t.windowId === windowId) && (active == null || t.active === active))
        .map(t => ({...t})),
      create: async ({windowId, url, active}) => {
        const t = {id: world.nextTabId++, windowId, url, pendingUrl: "", active: !!active,
          incognito: false, pinned: false, groupId: -1, status: "complete"};
        world.tabs.set(t.id, t); return {...t};
      },
      update: async () => ({}),
    },
  };
  return {world, chrome};
}

async function loadLaneWin(chrome, {workbench, withLedger = true} = {}) {
  const ledgerCalls = [];
  const sandbox = {chrome, console, crypto: {randomUUID: () => crypto.randomUUID()}};
  if (workbench !== undefined) sandbox.WORKBENCH = workbench;
  if (withLedger) sandbox.YangmaoTabLedger = {open: async (...a) => { ledgerCalls.push(a); return {}; }};
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(LW_SRC + "\n;globalThis.__rlw=relationshipLaneWindow;globalThis.__rlg=relationshipLaneWindowGeometry;globalThis.__slots=RELATIONSHIP_LANE_WINDOW_SLOTS;", sandbox);
  return {fn: sandbox.__rlw, geo: sandbox.__rlg, slots: sandbox.__slots, ledgerCalls};
}

const WB = "http://127.0.0.1:8774/browser-extension";
const DISP = [{id: "1", isPrimary: true, bounds: {left: 0, top: 0, width: 3440, height: 1440}},
              {id: "2", isPrimary: false, bounds: {left: 653, top: 1440, width: 1920, height: 1080}}];

(async () => {
  // ---- A1 注册表 + geometry：显式槽位、800x600、中心在显示器矩形内 ----
  {
    const {world, chrome} = makeWorld({displays: DISP});
    const M = await loadLaneWin(chrome, {workbench: WB});
    ck("A1 注册表 x-follow=1 x-unfollow=2 x-following-scan=3", M.slots["x-follow"] === 1 && M.slots["x-unfollow"] === 2 && M.slots["x-following-scan"] === 3, JSON.stringify(M.slots));
    const inside = (g) => DISP.some(d => {
      const cx = g.left + g.width / 2, cy = g.top + g.height / 2;
      return cx >= d.bounds.left && cx <= d.bounds.left + d.bounds.width &&
             cy >= d.bounds.top && cy <= d.bounds.top + d.bounds.height &&
             g.left >= d.bounds.left && g.top >= d.bounds.top &&
             g.left + g.width <= d.bounds.left + d.bounds.width &&
             g.top + g.height <= d.bounds.top + d.bounds.height;
    });
    for (const s of [0, 1, 2, 3, 4, 5, 6, 7]) {
      const g = await M.geo(s);
      ck(`A1 geometry slot${s} 800x600 在显示器矩形内`, g.width === 800 && g.height === 600 && inside(g), JSON.stringify(g));
    }
    // 非法 lane → null（注册表外）。
    ck("A1 非法 lane 拒绝", (await M.fn("x-list")) === null);
    ck("A1 空 lane 拒绝", (await M.fn("")) === null);
  }

  // ---- A2 geometry 兜底：display.getInfo 抛错 → 1920x1080 ----
  {
    const {world, chrome} = makeWorld({displays: []});
    world.displayError = true;
    const M = await loadLaneWin(chrome, {workbench: WB});
    const g = await M.geo(1);
    ck("A2 geometry 兜底 800x600", g.width === 800 && g.height === 600, JSON.stringify(g));
    ck("A2 geometry 兜底在 1920x1080 内", g.left >= 0 && g.top >= 0 && g.left + 800 <= 1920 && g.top + 600 <= 1080, JSON.stringify(g));
  }

  // ---- A3 创建路径：focused:false + marker URL + 几何落位 + 台账登记 ----
  {
    const {world, chrome} = makeWorld({displays: DISP, windows: [{id: 7, type: "normal"}], tabs: [{id: 70, windowId: 7, url: WB + "/home", active: true}]});
    const M = await loadLaneWin(chrome, {workbench: WB});
    const winId = await M.fn("x-follow");
    ck("A3 x-follow 新建返回窗 id", Number.isSafeInteger(winId) && winId >= 1000, "id=" + winId);
    const win = world.windows.get(winId);
    ck("A3 新窗 type=normal 非 incognito", win && win.type === "normal" && !win.incognito);
    const anchor = [...world.tabs.values()].find(t => t.windowId === winId);
    ck("A3 锚 tab url 含 #ym-lane-x-follow", !!anchor && anchor.url.includes("#ym-lane-x-follow"), anchor && anchor.url);
    ck("A3 锚 tab 是 reader-blank", !!anchor && anchor.url.startsWith(WB + "/reader-blank"), anchor && anchor.url);
    ck("A3 几何落位 800x600 在显示器内", win && win.width === 800 && win.height === 600 &&
       DISP.some(d => win.left >= d.bounds.left && win.top >= d.bounds.top &&
         win.left + 800 <= d.bounds.left + d.bounds.width && win.top + 600 <= d.bounds.top + d.bounds.height),
       JSON.stringify(win && {left: win.left, top: win.top}));
    ck("A3 会话绑定写入 anchor_tab_id", Number.isSafeInteger(world.session["ym_lane_window:x-follow"]?.anchor_tab_id));
    ck("A3 锚台账登记 open()", M.ledgerCalls.length === 1 && M.ledgerCalls[0][1]?.lane === "x-follow" && M.ledgerCalls[0][1]?.key === "window-anchor", JSON.stringify(M.ledgerCalls[0] && M.ledgerCalls[0][1]));
    ck("A3 锚 retention=continuation（两收割器显式排除，永不自动收）", M.ledgerCalls[0]?.[1]?.retention === "continuation", M.ledgerCalls[0]?.[1]?.retention);
    // 不采纳既有非 lane 窗：预存的窗7（无 marker）不被复用。
    ck("A3 未采纳无 marker 的既有窗7", winId !== 7, "winId=" + winId);
  }

  // ---- A4 复用路径 + 两 lane distinct + 幂等 ----
  {
    const {world, chrome} = makeWorld({displays: DISP});
    const M = await loadLaneWin(chrome, {workbench: WB});
    const f1 = await M.fn("x-follow");
    const u1 = await M.fn("x-unfollow");
    ck("A4 两 lane 窗 distinct", f1 !== u1 && Number.isSafeInteger(f1) && Number.isSafeInteger(u1), `f=${f1} u=${u1}`);
    const createsAfter2 = world.nextWindowId - 1000;
    const f2 = await M.fn("x-follow");
    const u2 = await M.fn("x-unfollow");
    ck("A4 二次调用幂等同窗", f2 === f1 && u2 === u1, `f2=${f2} u2=${u2}`);
    ck("A4 幂等零新建（仅首调各建一窗）", world.nextWindowId - 1000 === createsAfter2, "created=" + (world.nextWindowId - 1000));
    // 会话丢失 → marker 扫描兜底仍找回同窗。
    for (const k of Object.keys(world.session)) if (k.startsWith("ym_lane_window:")) delete world.session[k];
    const f3 = await M.fn("x-follow");
    ck("A4 会话丢失后 marker 扫描复用同窗", f3 === f1, `f3=${f3} f1=${f1}`);
  }

  // ---- A5 预存 marker 窗 → 复用不新建（台账标签=窗口属主语义）----
  {
    const {world, chrome} = makeWorld({
      displays: DISP,
      windows: [{id: 8, type: "normal", incognito: false}],
      tabs: [{id: 80, windowId: 8, url: WB + "/reader-blank#ym-lane-x-unfollow", active: true}],
    });
    const M = await loadLaneWin(chrome, {workbench: WB});
    const id = await M.fn("x-unfollow");
    ck("A5 预存 marker 窗复用 id=8", id === 8, "id=" + id);
    ck("A5 复用路径零 windows.create", world.nextWindowId === 1000, "nextWindowId=" + world.nextWindowId);
    // incognito marker 窗不算数 → 新建。
    world.windows.set(9, {id: 9, type: "normal", incognito: true});
    world.tabs.set(90, {id: 90, windowId: 9, url: WB + "/reader-blank#ym-lane-x-follow", active: true});
    const fid = await M.fn("x-follow");
    ck("A5 incognito marker 窗跳过→新建", fid >= 1000, "id=" + fid);
  }

  // ---- A6 窗关闭自愈：窗+锚 tab 全灭 → 下次调用重建 ----
  {
    const {world, chrome} = makeWorld({displays: DISP});
    const M = await loadLaneWin(chrome, {workbench: WB});
    const w1 = await M.fn("x-follow");
    // 模拟用户关窗：窗口与其内全部标签消失。
    await chrome.windows.remove(w1);
    const w2 = await M.fn("x-follow");
    ck("A6 窗关闭后自愈重建", Number.isSafeInteger(w2) && w2 !== w1, `w1=${w1} w2=${w2}`);
    ck("A6 重建窗含新锚 marker", [...world.tabs.values()].some(t => t.windowId === w2 && t.url.includes("#ym-lane-x-follow")));
  }

  // ---- A7 创建失败降级 → null 不抛 ----
  {
    const {world, chrome} = makeWorld({displays: DISP});
    chrome.windows.create = async () => { throw new Error("create denied"); };
    const M = await loadLaneWin(chrome, {workbench: WB});
    ck("A7 windows.create 失败返回 null", (await M.fn("x-follow")) === null);
  }

  // ---- A8 WORKBENCH 缺省退回 8774 默认 base ----
  {
    const {world, chrome} = makeWorld({displays: DISP});
    const M = await loadLaneWin(chrome, {workbench: undefined});
    await M.fn("x-follow");
    const anchor = [...world.tabs.values()].find(t => t.url && t.url.includes("#ym-lane-x-follow"));
    ck("A8 无 WORKBENCH 退回 8774 默认", !!anchor && anchor.url.startsWith("http://127.0.0.1:8774/browser-extension/reader-blank#ym-lane-x-follow"), anchor && anchor.url);
  }

  // ============ B. loadFollowTab 全局找（窗口偶发属性）============
  {
    const a = SRC.indexOf("async function loadFollowTab(");
    const b = SRC.indexOf("async function observeFollowTab(");
    ck("B loadFollowTab 提取边界", a >= 0 && b > a, `a=${a} b=${b}`);
    const FN = SRC.slice(a, b).trim();

    async function runCase({binding, tab, paramWindowId, ledger, context}) {
      const sandbox = {
        console,
        chrome: {
          storage: {session: {
            get: async () => binding ? {k: binding} : {},
            set: async () => {}, remove: async () => {},
          }},
          tabs: {get: async () => tab === undefined ? null : tab},
        },
        followTabHandle: (key, b, lane) => ({key: "k", lane: lane || "x-follow", binding: b, ledger, blocked: null, tab: null, referenced: false}),
        saveFollowTab: async () => {},
        followProfileRoute: (u) => u,
        managedTemporary: () => false,
        sameFollowTab: () => true,
        followOpeningReservation: async () => true,
      };
      sandbox.globalThis = sandbox;
      vm.createContext(sandbox);
      vm.runInContext(FN + "\n;globalThis.__lf=loadFollowTab;", sandbox);
      const h = await sandbox.__lf("k", paramWindowId, context || {profile_url: "https://x.com/t", status: "normal"}, "x-follow", false);
      return h;
    }
    const baseLedger = {reusable: async () => null, verifyMine: async () => null, use: async () => {}};

    // B1 规格⑥核心：binding.window_id=5，tab 实际漂到窗7（跨窗），param=lane窗9 → 不判死。
    {
      const h = await runCase({
        binding: {tab_id: 42, window_id: 5, profile_url: "https://x.com/t", document_id: "d1"},
        tab: {id: 42, windowId: 7, url: "https://x.com/t", incognito: false},
        paramWindowId: 9, ledger: baseLedger,
      });
      ck("B1 跨窗既存绑定(窗7≠binding窗5≠lane窗9)不判死", h && !h.blocked, h && h.blocked);
    }
    // B2 binding 无 window_id（对账重建）+ tab 在任意窗 → 不判死。
    {
      const h = await runCase({
        binding: {tab_id: 42, document_id: "d1"},
        tab: {id: 42, windowId: 3, url: "https://x.com/t", incognito: false},
        paramWindowId: 9, ledger: baseLedger,
      });
      ck("B2 无 window_id binding 跨窗也不判死", h && !h.blocked, h && h.blocked);
    }
    // B3 tab 缺失 → tab_gone。
    {
      const h = await runCase({
        binding: {tab_id: 42, window_id: 5, profile_url: "https://x.com/t", document_id: "d1"},
        tab: null, paramWindowId: 9, ledger: baseLedger,
      });
      ck("B3 tab 缺失→tab_gone", h && h.blocked === "tab_gone", h && h.blocked);
    }
    // B4 incognito tab → tab_gone。
    {
      const h = await runCase({
        binding: {tab_id: 42, window_id: 5, profile_url: "https://x.com/t", document_id: "d1"},
        tab: {id: 42, windowId: 5, url: "https://x.com/t", incognito: true},
        paramWindowId: 9, ledger: baseLedger,
      });
      ck("B4 incognito tab→tab_gone", h && h.blocked === "tab_gone", h && h.blocked);
    }
    // B5 无 binding → null。
    {
      const h = await runCase({binding: null, tab: null, paramWindowId: 9, ledger: baseLedger});
      ck("B5 无 binding→null", h === null, typeof h);
    }
    // B6 ledger_opened_at 路径：verifyMine mine + sameFollowTab → 放行且 referenced。
    {
      const ledger = {reusable: async () => null,
        verifyMine: async () => ({mine: true, entry: {lane: "x-follow", key: "k", window_id: 7}}),
        use: async () => {}};
      const h = await runCase({
        binding: {tab_id: 42, window_id: 7, profile_url: "https://x.com/t", document_id: "d1", ledger_opened_at: 123},
        tab: {id: 42, windowId: 7, url: "https://x.com/t", incognito: false, pendingUrl: ""},
        paramWindowId: 9, ledger,
      });
      ck("B6 ledger_opened_at 路径放行+referenced", h && !h.blocked && h.referenced === true, h && (h.blocked || h.referenced));
    }
  }

  // ============ C. 接线源级断言 ============
  {
    const night = fs.readFileSync(path.join(EXT, "night-review.js"), "utf8");
    const bg = fs.readFileSync(path.join(EXT, "background.js"), "utf8");
    const growth = fs.readFileSync(path.join(EXT, "growth-chrome.js"), "utf8");

    // 规格①：四处窗口来源统一走 relationshipLaneWindow，sender.tab.windowId 退役。
    ck("C pollScheduledFollow 走 relationshipLaneWindow(followTabLane)", /relationshipLaneWindow\(followTabLane\)/.test(SRC));
    ck("C relationFollowCommand 走 relationshipLaneWindow 不读 sender.tab.windowId", /relationshipLaneWindow\(followTabLane\)/.test(SRC) && !/const windowId=sender\.tab\.windowId/.test(SRC));
    ck("C pollScheduledUnfollow 走 relationshipLaneWindow(nightLane)", /relationshipLaneWindow\(nightLane\)/.test(night));
    ck("C nightReviewCommand 用 laneWindowId 不读 sender.tab.windowId", /laneWindowId/.test(night) && !/loadFollowTab\(key,sender\.tab\.windowId/.test(night) && !/openFollowTab\(key,sender\.tab\.windowId/.test(night));
    ck("C pollScheduledFollow/Unfollow 不再 getLastFocused 选窗", !/pollScheduledFollow[\s\S]*?getLastFocused/.test(SRC.slice(SRC.indexOf("async function pollScheduledFollow"))) && !/pollScheduledUnfollow[\s\S]*?getLastFocused/.test(night.slice(night.indexOf("async function pollScheduledUnfollow"))));
    // 注册表与 marker 常量在 relationship-follow.js。
    ck("C 注册表 RELATIONSHIP_LANE_WINDOW_SLOTS 在 relationship-follow.js", /RELATIONSHIP_LANE_WINDOW_SLOTS=\{"x-follow":1,"x-unfollow":2,"x-following-scan":3\}/.test(SRC));
    ck("C 几何 fork 自 x-list laneWindowGeometry 注释在", /fork 自 x-list-transport\.js laneWindowGeometry|x-list-transport\.js laneWindowGeometry 的 fork/.test(SRC));
    // lane-windows.js 已删、YangmaoLaneWindows 零引用、background 不再 import。
    ck("C lane-windows.js 文件已删除", !fs.existsSync(path.join(EXT, "lane-windows.js")));
    ck("C background.js importScripts 不含 lane-windows.js", !/importScripts\([^)]*lane-windows\.js/.test(bg));
    ck("C background.js importScripts 含 relationship-follow.js", /importScripts\([^)]*relationship-follow\.js/.test(bg));
    const allJs = fs.readdirSync(EXT).filter(f => f.endsWith(".js"))
      .map(f => fs.readFileSync(path.join(EXT, f), "utf8")).join("\n");
    ck("C YangmaoLaneWindows 全仓零引用", !allJs.includes("YangmaoLaneWindows"));
    ck("C growth-chrome.js 无车道窗依赖", !growth.includes("relationshipLaneWindow") && !growth.includes("YangmaoLaneWindows"));
    // x-list-transport.js 今晚零字节：laneWindowGeometry 仍是闭包私有、slot0 唯一调用。
    const xlt = fs.readFileSync(path.join(EXT, "x-list-transport.js"), "utf8");
    ck("C x-list-transport.js laneWindowGeometry 仍私有未导出", !/globalThis\.\w*[Ll]aneWindow|exports\.laneWindowGeometry/.test(xlt));
  }

  console.log(`lane-window-check: ${pass} pass, ${failn} fail`);
  process.exit(failn ? 1 : 0);
})().catch(e => { console.error("HARNESS ERROR", e); process.exit(1); });
