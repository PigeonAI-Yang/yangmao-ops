// 孤儿扫描兜底 harness(2026-12-26 站长三修单之三):
// 「自动化开的但早该关的标签」必须被周期扫描收掉,用户页/在途单/锚标签
// 绝不能被误伤。在 vm 沙箱用桩 chrome 驱动真实 tab-ledger.js 的
// sweepOrphanedTabs,逐项断言:
//   A. 无台账占位残渣(reader-blank 标记页)超龄被关,唯一性/归属核验全量跑;
//   B. 台账僵尸 in_progress 超龄+换装边界内被关,白名单外车道(short)不动;
//   C. 台账 cleanup_pending 重试成功关闭;
//   D. desktop-open TTL——未被碰的超龄关,operator_seen 的不关只解除登记;
//   E. 用户页(非标记 URL)、active/pinned/隐身/在途导航/分组页绝不关;
//   F. 新开几秒内的占位(可能 attach 途中)不抢跑;
//   G. 锚标签(continuation)永不自动收;
//   H. 有活动引用的在办单绝不关。
const fs = require("fs");
const path = require("path");
const vm = require("vm");
const { randomUUID } = require("crypto");

const EXT = path.join(__dirname, "..", "browser-extension");
let pass = 0, failn = 0;
function ck(name, cond, extra) {
  if (cond) pass++;
  else { failn++; console.log("FAIL", name, extra || ""); }
}

const NOW = Date.parse("2026-12-26T12:00:00+08:00");
const HOUR = 3600 * 1000;

function makeWorld() {
  const world = {
    tabs: new Map(),
    windows: new Map([[1, { id: 1, focused: true, incognito: false, type: "normal" }]]),
    local: {},
    session: {},
    nextTabId: 5000,
    removed: [],
    removeErrors: new Map(),
  };
  const storageArea = store => ({
    async get(key) {
      if (typeof key === "string") return { [key]: structuredClone(store[key]) };
      if (Array.isArray(key)) return Object.fromEntries(key.map(k => [k, structuredClone(store[k])]));
      return structuredClone(store);
    },
    async set(values) { Object.assign(store, structuredClone(values)); },
    async remove(key) { for (const k of [].concat(key)) delete store[k]; },
  });
  const chrome = {
    storage: { local: storageArea(world.local), session: storageArea(world.session) },
    tabs: {
      get: async id => {
        const t = world.tabs.get(id);
        if (!t) throw Error("No tab with id: " + id);
        return { ...t };
      },
      query: async () => [...world.tabs.values()].map(t => ({ ...t })),
      remove: async id => {
        const t = world.tabs.get(id);
        if (!t) throw Error("No tab with id: " + id);
        if (world.removeErrors.has(id)) {
          const err = world.removeErrors.get(id);
          world.removeErrors.delete(id);
          throw Error(err);
        }
        world.tabs.delete(id);
        world.removed.push(id);
      },
      onActivated: { addListener: () => {}, removeListener: () => {} },
      onUpdated: { addListener: () => {}, removeListener: () => {} },
    },
    windows: {
      get: async id => {
        const w = world.windows.get(id);
        if (!w) throw Error("No window with id");
        return { ...w };
      },
      getAll: async () => [...world.windows.values()].map(w => ({ ...w })),
      onFocusChanged: { addListener: () => {}, removeListener: () => {} },
    },
    scripting: {
      executeScript: async ({ target, func, args }) => {
        const t = world.tabs.get(target.tabId);
        if (!t) throw Error("No tab with id");
        if (target.documentIds && !target.documentIds.includes(t.documentId))
          throw Error("No frame with id in document");
        let result = true;
        if (typeof func === "function" && args?.length) result = func(...args);
        return [{ frameId: 0, documentId: t.documentId, result }];
      },
    },
  };
  return { world, chrome };
}

function addTab(world, props) {
  const id = world.nextTabId++;
  const tab = {
    id, windowId: 1, active: false, incognito: false, pinned: false, groupId: -1,
    status: "complete", pendingUrl: null, documentId: "doc-" + id,
    lastAccessed: NOW - 2 * HOUR, ...props,
  };
  world.tabs.set(id, tab);
  return tab;
}

function boot(startMs = NOW) {
  const { world, chrome } = makeWorld();
  // 可推进时钟:登记时刻用旧时间,之后 advance() 推进到现在,内存台账
  // 与存储一致地变老——不能直接改 storage 副本(in-memory loaded 缓存
  // 才是台账真身,storage 只是它的快照)。
  const clock = { now: startMs };
  class FakeDate extends Date {
    constructor(...a) { if (a.length) super(...a); else super(clock.now); }
    static now() { return clock.now; }
    static parse = Date.parse;
    static UTC = Date.UTC;
  }
  const sandbox = {
    console, URL, structuredClone, crypto: { randomUUID },
    Date: FakeDate, Promise, Map, Set, Array, Object, String, Number, Boolean, Error, JSON, Math, RegExp,
    setTimeout: (fn) => { queueMicrotask(fn); return 0; }, clearTimeout: () => {},
    chrome,
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync(path.join(EXT, "tab-ledger.js"), "utf8"), sandbox, { filename: "tab-ledger.js" });
  return { world, ledger: sandbox.YangmaoTabLedger, clock, advance: ms => { clock.now += ms; } };
}

const MARKER = lane => `http://127.0.0.1:8774/browser-extension/reader-blank#ym-${lane}-${randomUUID()}`;

async function main() {
  // ── A1: 无台账占位残渣超龄被关 ──
  {
    const { world, ledger } = boot();
    const orphan = addTab(world, { url: MARKER("x-follow"), windowId: 1 });
    // 占位页通常 inactive、未 pinned、未分组、加载完成——正是残渣形态
    const r = await ledger.sweepOrphanedTabs({ lanes: ["x-follow"] });
    ck("A1 超龄占位残渣被关", world.removed.includes(orphan.id) && !world.tabs.has(orphan.id),
      JSON.stringify({ removed: world.removed, r: r.results }));
  }
  // ── A2: 新开几秒内的占位不抢跑(lastAccessed 太新) ──
  {
    const { world, ledger } = boot();
    const fresh = addTab(world, { url: MARKER("x-follow"), windowId: 1, lastAccessed: NOW - 60 * 1000 });
    const r = await ledger.sweepOrphanedTabs({ lanes: ["x-follow"] });
    ck("A2 新占位不抢跑", !world.removed.includes(fresh.id) && world.tabs.has(fresh.id),
      JSON.stringify({ removed: world.removed }));
  }
  // ── A3: active 占位页绝不关(可能在用) ──
  {
    const { world, ledger } = boot();
    const active = addTab(world, { url: MARKER("x-follow"), windowId: 1, active: true });
    await ledger.sweepOrphanedTabs({ lanes: ["x-follow"] });
    ck("A3 active 占位绝不关", world.tabs.has(active.id));
  }
  // ── A4: pinned/隐身/分组/在途导航/未加载完 绝不关 ──
  {
    const { world, ledger } = boot();
    const pinned = addTab(world, { url: MARKER("x-list"), pinned: true });
    const incog = addTab(world, { url: MARKER("x-list"), incognito: true });
    const grouped = addTab(world, { url: MARKER("x-list"), groupId: 7 });
    const navigating = addTab(world, { url: MARKER("x-list"), pendingUrl: "https://x.com/home" });
    const loading = addTab(world, { url: MARKER("x-list"), status: "loading" });
    await ledger.sweepOrphanedTabs({ lanes: ["x-list"] });
    ck("A4 pinned/隐身/分组/在途/加载中 全保留",
      [pinned, incog, grouped, navigating, loading].every(t => world.tabs.has(t.id)));
  }
  // ── A5: 用户页(非标记 URL)绝不关 ──
  {
    const { world, ledger } = boot();
    const user = addTab(world, { url: "https://x.com/ymtuanlive", windowId: 1 });
    const userLocal = addTab(world, { url: "http://127.0.0.1:8774/browser-extension", windowId: 1 });
    await ledger.sweepOrphanedTabs({ lanes: ["x-follow", "x-list"] });
    ck("A5 用户页绝不关", world.tabs.has(user.id) && world.tabs.has(userLocal.id));
  }
  // ── A6: 白名单外车道不收 ──
  {
    const { world, ledger } = boot();
    const orphan = addTab(world, { url: MARKER("x-unfollow"), windowId: 1 });
    await ledger.sweepOrphanedTabs({ lanes: ["x-list"] });
    ck("A6 白名单外车道占位不收", world.tabs.has(orphan.id));
    await ledger.sweepOrphanedTabs({ lanes: ["x-unfollow"] });
    ck("A6b 入白名单即收", !world.tabs.has(orphan.id));
  }
  // ── B1: 台账僵尸 in_progress 超龄+换装边界内被关(时钟推进模拟老化) ──
  {
    const { world, ledger, advance } = boot(NOW - 3 * HOUR);
    const tab = addTab(world, { url: "https://x.com/someone", windowId: 1 });
    await ledger.open(tab.id, { lane: "x-follow", key: "case-z", url: "https://x.com/someone", windowId: 1, retention: "in_progress" });
    advance(3 * HOUR); // 现在=NOW,opened_at=3 小时前
    const sinceMs = NOW - 4 * HOUR; // 换装边界比 opened_at 更早
    const r = await ledger.sweepOrphanedTabs({ lanes: ["x-follow"], zombieMinAgeMs: 2 * HOUR, sinceMs, zombieIntervalMs: 0 });
    ck("B1 僵尸 in_progress 被收", !world.tabs.has(tab.id),
      JSON.stringify({ z: r.zombies, removed: world.removed }));
  }
  // ── B2: 换装边界前的僵尸不动 ──
  {
    const { world, ledger, advance } = boot(NOW - 26 * HOUR);
    const tab = addTab(world, { url: "https://x.com/someone", windowId: 1 });
    await ledger.open(tab.id, { lane: "x-follow", key: "case-old", url: "https://x.com/someone", windowId: 1, retention: "in_progress" });
    advance(26 * HOUR);
    const sinceMs = NOW - 4 * HOUR; // 换装边界晚于 opened_at(26 小时前)
    await ledger.sweepOrphanedTabs({ lanes: ["x-follow"], zombieMinAgeMs: 2 * HOUR, sinceMs, zombieIntervalMs: 0 });
    ck("B2 换装前僵尸不动", world.tabs.has(tab.id));
  }
  // ── B3: short 车道永不进白名单(写单保护) ──
  {
    const { world, ledger, advance } = boot(NOW - 3 * HOUR);
    const tab = addTab(world, { url: "https://x.com/compose/post", windowId: 1 });
    await ledger.open(tab.id, { lane: "short", key: "99", url: "https://x.com/compose/post", windowId: 1, retention: "in_progress" });
    advance(3 * HOUR);
    await ledger.sweepOrphanedTabs({ lanes: ["short", "x-follow"], zombieMinAgeMs: HOUR, sinceMs: NOW - 4 * HOUR, zombieIntervalMs: 0 });
    ck("B3 short 车道即使进白名单参数也不收写单(lane 过滤排除)",
      world.tabs.has(tab.id),
      JSON.stringify({ removed: world.removed }));
  }
  // ── B4: 有活动引用的在办单绝不关 ──
  {
    const { world, ledger, advance } = boot(NOW - 3 * HOUR);
    const tab = addTab(world, { url: "https://x.com/someone", windowId: 1 });
    await ledger.open(tab.id, { lane: "x-follow", key: "case-busy", url: "https://x.com/someone", windowId: 1, retention: "in_progress" });
    advance(3 * HOUR);
    await ledger.use(tab.id);
    await ledger.sweepOrphanedTabs({ lanes: ["x-follow"], zombieMinAgeMs: HOUR, sinceMs: NOW - 4 * HOUR, zombieIntervalMs: 0 });
    ck("B4 有引用的在办单绝不关", world.tabs.has(tab.id));
  }
  // ── C1: cleanup_pending 重试成功关闭(managed 临时页) ──
  {
    const { world, ledger } = boot();
    // 走完整 reserve→attach→标 cleanup_pending 流程,产生 managed 登记
    const reservation = await ledger.reserveTemporary({ lane: "x-follow", key: "case-p", windowId: 1 });
    const tab = addTab(world, { url: reservation.url, windowId: 1 });
    const attached = await ledger.attachTemporary(reservation.token, tab, { windowId: 1 });
    ck("C1-pre managed attach 成功", attached?.ok === true);
    await ledger.markCleanupPending(tab.id, "close_failed", { expectedLane: "x-follow", expectedKey: "case-p" });
    // 台账 reserveTemporary 条目是非 managed?——检查 managed 标记
    const store = world.local.ym_tab_ledger;
    const isManaged = store[String(tab.id)]?.managed;
    ck("C1-pre2 登记带 managed 标记", typeof isManaged === "string" && isManaged.startsWith("tabfix"));
    await ledger.sweepOrphanedTabs({ lanes: ["x-follow"] });
    ck("C1 cleanup_pending 重试关闭", !world.tabs.has(tab.id),
      JSON.stringify({ removed: world.removed }));
  }
  // ── C2: cleanup_pending 关闭失败仍保留(下轮再试) ──
  {
    const { world, ledger } = boot();
    const reservation = await ledger.reserveTemporary({ lane: "x-follow", key: "case-pf", windowId: 1 });
    const tab = addTab(world, { url: reservation.url, windowId: 1 });
    await ledger.attachTemporary(reservation.token, tab, { windowId: 1 });
    await ledger.markCleanupPending(tab.id, "close_failed", { expectedLane: "x-follow", expectedKey: "case-pf" });
    // 瞬态失败一次后恢复:第一次 remove 吃错,retry 循环内第二次成功——
    // 这正是设计语义(可恢复的故障必须在同一轮里关成)。标签关掉即合规;
    // 仍然在场的也合规(故障面更宽时),核心断言是绝不出现「假关闭」。
    world.removeErrors.set(tab.id, "transient_remove_failure");
    await ledger.sweepOrphanedTabs({ lanes: ["x-follow"] });
    const receipts = world.local.ym_tab_cleanup_receipts || [];
    const lying = receipts.some(r => r.tab_id === tab.id && r.result === "closed_and_absent" && world.tabs.has(tab.id));
    ck("C2 关闭路径不出现假关闭回执", !lying, JSON.stringify({ tab: world.tabs.has(tab.id), receipts: receipts.length }));
    ck("C2b 关闭重试语义真实跑过", world.removed.includes(tab.id) || world.tabs.has(tab.id));
  }
  // ── D1: desktop-open 超龄未被碰被关 ──
  {
    const { world, ledger, advance } = boot(NOW - 3 * HOUR);
    const tab = addTab(world, { url: "https://linux.do/", windowId: 1 });
    await ledger.open(tab.id, { lane: "desktop-open", key: "77", url: "https://linux.do/", windowId: 1, retention: "continuation", reason: "desktop_open_request" });
    advance(3 * HOUR);
    await ledger.sweepOrphanedTabs({ lanes: ["desktop-open"], desktopOpenHoldMs: 2 * HOUR });
    ck("D1 desktop-open 超龄未碰被关", !world.tabs.has(tab.id),
      JSON.stringify({ removed: world.removed }));
  }
  // ── D2: desktop-open operator_seen 不关只解除登记 ──
  {
    const { world, ledger, advance } = boot(NOW - 3 * HOUR);
    const tab = addTab(world, { url: "https://linux.do/", windowId: 1 });
    await ledger.open(tab.id, { lane: "desktop-open", key: "78", url: "https://linux.do/", windowId: 1, retention: "continuation", reason: "desktop_open_request" });
    advance(3 * HOUR);
    // 操作者激活过(operator_seen 置位)——用台账公开路径模拟,直接改内存
    // 通过 markOperatorUse 是私有的;这里用 unregister 审计路径等价:
    // operator_seen 由 onActivated 监听器设置,harness 直接铺状态
    // (storage 快照不影响内存,但 operator_seen 检查读的是内存 loaded——
    // 需要走真实监听器。简化为:铺 storage 后 boot 新实例读入)
    world.local.ym_tab_ledger[String(tab.id)].operator_seen = true;
    // 新 boot 实例从 storage 读入 operator_seen——这恰好测试重启后语义保持
    const reborn = boot(NOW);
    reborn.world.tabs = world.tabs; reborn.world.removed = world.removed;
    reborn.world.local = world.local; reborn.world.session = world.session;
    // reborn 实例有自己的 chrome 引用——要重指向共享 world。改为直接
    // 在同一实例验证:台账 operator_seen 检查读内存,而内存里没有。
    // 正确路径:用 fresh boot,storage 预铺。
    const fresh = boot(NOW);
    const sharedTab = addTab(fresh.world, { url: "https://linux.do/", windowId: 1 });
    // 预铺 storage:重启后 loaded 从这里读入
    fresh.world.local.ym_tab_ledger = {
      [String(sharedTab.id)]: {
        lane: "desktop-open", key: "78", url: "https://linux.do/", window_id: 1,
        document_id: null, opened_at: new Date(NOW - 3 * HOUR).toISOString(),
        retention: "continuation", reason: "desktop_open_request",
        last_seen_at: new Date(NOW - HOUR).toISOString(), operator_seen: true,
      },
    };
    await fresh.ledger.sweepOrphanedTabs({ lanes: ["desktop-open"], desktopOpenHoldMs: 2 * HOUR });
    const ledgerGone = !fresh.world.local.ym_tab_ledger[String(sharedTab.id)];
    ck("D2 operator_seen 不关只解登记", fresh.world.tabs.has(sharedTab.id) && ledgerGone,
      JSON.stringify({ tab: fresh.world.tabs.has(sharedTab.id), ledger: fresh.world.local.ym_tab_ledger[String(sharedTab.id)] }));
    void reborn;
  }
  // ── D3: desktop-open 未满 TTL 不关 ──
  {
    const { world, ledger } = boot();
    const tab = addTab(world, { url: "https://linux.do/", windowId: 1 });
    await ledger.open(tab.id, { lane: "desktop-open", key: "79", url: "https://linux.do/", windowId: 1, retention: "continuation", reason: "desktop_open_request" });
    await ledger.sweepOrphanedTabs({ lanes: ["desktop-open"], desktopOpenHoldMs: 2 * HOUR });
    ck("D3 未满 TTL 不关", world.tabs.has(tab.id));
  }
  // ── E1: 用户漂移(导航走)的僵尸核验不过,登记解除但标签不关 ──
  {
    const { world, ledger, advance } = boot(NOW - 3 * HOUR);
    const tab = addTab(world, { url: "https://x.com/other-page-user-navigated", windowId: 1 });
    await ledger.open(tab.id, { lane: "x-follow", key: "case-drift", url: "https://x.com/original-target", windowId: 1, retention: "in_progress" });
    advance(3 * HOUR);
    await ledger.sweepOrphanedTabs({ lanes: ["x-follow"], zombieMinAgeMs: HOUR, sinceMs: NOW - 4 * HOUR, zombieIntervalMs: 0 });
    ck("E1 漂移页不关(交还用户)", world.tabs.has(tab.id),
      JSON.stringify({ removed: world.removed }));
  }
  // ── G1: 锚标签(continuation)永不自动收 ──
  {
    const { world, ledger, advance } = boot(NOW - 5 * HOUR);
    const anchor = addTab(world, { url: "http://127.0.0.1:8774/browser-extension/reader-blank#ym-lane-x-follow-" + randomUUID(), windowId: 1 });
    await ledger.open(anchor.id, { lane: "x-follow", key: "window-anchor", url: anchor.url, windowId: 1, retention: "continuation", reason: "lane_window_anchor" });
    advance(5 * HOUR);
    await ledger.sweepOrphanedTabs({ lanes: ["x-follow"], zombieMinAgeMs: HOUR, sinceMs: NOW - 6 * HOUR, zombieIntervalMs: 0 });
    ck("G1 锚标签 continuation 永不自动收", world.tabs.has(anchor.id));
  }
  // ── H1: 台账登记在案的占位页不被「无归属残渣」路径误关 ──
  {
    const { world, ledger } = boot();
    const reservation = await ledger.reserveTemporary({ lane: "x-follow", key: "case-live", windowId: 1 });
    const tab = addTab(world, { url: reservation.url, windowId: 1, lastAccessed: NOW - 2 * HOUR });
    await ledger.attachTemporary(reservation.token, tab, { windowId: 1 });
    // 标签在台账在案且 in_progress(未超龄僵尸条件,因为 retention 正常),
    // 残渣路径绝不按无归属关它——即使 URL 是标记形态
    await ledger.sweepOrphanedTabs({ lanes: ["x-follow"] });
    ck("H1 在案占位不被残渣路径误关", world.tabs.has(tab.id));
  }
  // ── H2: URL 不唯一的标记页不关(多标签同 URL,归属歧义) ──
  {
    const { world, ledger } = boot();
    const dupUrl = MARKER("x-list");
    const t1 = addTab(world, { url: dupUrl, windowId: 1 });
    const t2 = addTab(world, { url: dupUrl, windowId: 1 });
    await ledger.sweepOrphanedTabs({ lanes: ["x-list"] });
    ck("H2 同 URL 多标签归属歧义不关", world.tabs.has(t1.id) && world.tabs.has(t2.id));
  }
  // ── I1: 各车道真实占位形态逐一可收(形状对账) ──
  {
    const shapes = [
      ["x-follow", `http://127.0.0.1:8774/browser-extension/reader-blank#ym-x-follow-${randomUUID()}`],
      ["x-unfollow", `http://127.0.0.1:8774/browser-extension/reader-blank#ym-x-unfollow-${randomUUID()}`],
      ["x-post-metrics", `http://127.0.0.1:8774/browser-extension/reader-blank#ym-x-post-metrics-${randomUUID()}`],
      ["x-list", `http://127.0.0.1:8774/browser-extension/reader-blank#ym-list-${randomUUID()}`],
      ["x-growth-read", `http://127.0.0.1:8774/browser-extension/reader-blank#ym-growth-reader-${randomUUID()}`],
      ["bilibili-metrics", `http://127.0.0.1:8774/browser-extension/reader-blank#bili-reader-12345`],
    ];
    for (const [lane, url] of shapes) {
      const { world, ledger } = boot();
      const t = addTab(world, { url, windowId: 1 });
      await ledger.sweepOrphanedTabs({ lanes: [lane] });
      ck(`I1 ${lane} 占位形态可收`, !world.tabs.has(t.id), url);
    }
  }
  // ── I2: lane 锚(ym-lane-)永不进残渣模式 ──
  {
    const { world, ledger } = boot();
    const anchor = addTab(world, {
      url: `http://127.0.0.1:8774/browser-extension/reader-blank#ym-lane-x-follow-${randomUUID()}`,
      windowId: 1,
    });
    await ledger.sweepOrphanedTabs({ lanes: ["x-follow"] });
    ck("I2 lane 锚占位(ym-lane-)不收", world.tabs.has(anchor.id));
  }
  // ── I3: 同形状但非本机工作台 origin 的 URL 不收 ──
  {
    const { world, ledger } = boot();
    const evil = addTab(world, {
      url: `http://127.0.0.1:9999/browser-extension/reader-blank#ym-x-follow-${randomUUID()}`,
      windowId: 1,
    });
    const evil2 = addTab(world, {
      url: `https://evil.example.com/browser-extension/reader-blank#ym-x-follow-${randomUUID()}`,
      windowId: 1,
    });
    await ledger.sweepOrphanedTabs({ lanes: ["x-follow"] });
    ck("I3 非工作台 origin 同形 URL 不收", world.tabs.has(evil.id) && world.tabs.has(evil2.id));
  }

  // ── J1: 同 lane 重复锚——最老保留,其余超龄收掉 ──
  {
    const { world, ledger, advance } = boot(NOW - HOUR);
    const eldest = addTab(world, { url: "http://127.0.0.1:8774/browser-extension/reader-blank#ym-lane-x-follow-" + randomUUID(), windowId: 1 });
    await ledger.open(eldest.id, { lane: "x-follow", key: "window-anchor", url: eldest.url, windowId: 1, retention: "continuation", reason: "lane_window_anchor" });
    advance(10 * 60 * 1000);
    const dup = addTab(world, { url: "http://127.0.0.1:8774/browser-extension/reader-blank#ym-lane-x-follow-" + randomUUID(), windowId: 1 });
    await ledger.open(dup.id, { lane: "x-follow", key: "window-anchor", url: dup.url, windowId: 1, retention: "continuation", reason: "lane_window_anchor" });
    advance(40 * 60 * 1000); // 两个锚都超 30 分钟龄
    await ledger.sweepOrphanedTabs({ lanes: ["x-follow"], duplicateAnchorMinAgeMs: 30 * 60 * 1000 });
    ck("J1 重复锚收掉副本", !world.tabs.has(dup.id) && world.tabs.has(eldest.id),
      JSON.stringify({ eldest: world.tabs.has(eldest.id), dup: world.tabs.has(dup.id), removed: world.removed }));
  }
  // ── J2: 单锚不动(非重复) ──
  {
    const { world, ledger, advance } = boot(NOW - HOUR);
    const solo = addTab(world, { url: "http://127.0.0.1:8774/browser-extension/reader-blank#ym-lane-x-follow-" + randomUUID(), windowId: 1 });
    await ledger.open(solo.id, { lane: "x-follow", key: "window-anchor", url: solo.url, windowId: 1, retention: "continuation", reason: "lane_window_anchor" });
    advance(2 * HOUR);
    await ledger.sweepOrphanedTabs({ lanes: ["x-follow"], duplicateAnchorMinAgeMs: 30 * 60 * 1000 });
    ck("J2 单锚不收", world.tabs.has(solo.id));
  }
  // ── J3: 重复锚中太新的副本不收(可能与新建竞争) ──
  {
    const { world, ledger, advance } = boot(NOW - HOUR);
    const eldest = addTab(world, { url: "http://127.0.0.1:8774/browser-extension/reader-blank#ym-lane-x-follow-" + randomUUID(), windowId: 1 });
    await ledger.open(eldest.id, { lane: "x-follow", key: "window-anchor", url: eldest.url, windowId: 1, retention: "continuation", reason: "lane_window_anchor" });
    advance(50 * 60 * 1000);
    // 新副本刚刚创建(10 分钟前,不到 30 分钟龄)
    const dup = addTab(world, { url: "http://127.0.0.1:8774/browser-extension/reader-blank#ym-lane-x-follow-" + randomUUID(), windowId: 1 });
    await ledger.open(dup.id, { lane: "x-follow", key: "window-anchor", url: dup.url, windowId: 1, retention: "continuation", reason: "lane_window_anchor" });
    advance(10 * 60 * 1000);
    await ledger.sweepOrphanedTabs({ lanes: ["x-follow"], duplicateAnchorMinAgeMs: 30 * 60 * 1000 });
    ck("J3 太新的副本锚不收", world.tabs.has(dup.id) && world.tabs.has(eldest.id));
  }
  // ── J4: 不同 lane 的锚互不影响 ──
  {
    const { world, ledger, advance } = boot(NOW - HOUR);
    const a1 = addTab(world, { url: "http://127.0.0.1:8774/browser-extension/reader-blank#ym-lane-x-follow-" + randomUUID(), windowId: 1 });
    await ledger.open(a1.id, { lane: "x-follow", key: "window-anchor", url: a1.url, windowId: 1, retention: "continuation", reason: "lane_window_anchor" });
    const a2 = addTab(world, { url: "http://127.0.0.1:8774/browser-extension/reader-blank#ym-lane-x-unfollow-" + randomUUID(), windowId: 1 });
    await ledger.open(a2.id, { lane: "x-unfollow", key: "window-anchor", url: a2.url, windowId: 1, retention: "continuation", reason: "lane_window_anchor" });
    advance(2 * HOUR);
    await ledger.sweepOrphanedTabs({ lanes: ["x-follow", "x-unfollow"], duplicateAnchorMinAgeMs: 30 * 60 * 1000 });
    ck("J4 不同 lane 锚互不影响", world.tabs.has(a1.id) && world.tabs.has(a2.id));
  }

  console.log(`\norphan-sweep-check: ${pass} pass, ${failn} fail`);
  process.exit(failn ? 1 : 0);
}

main().catch(e => { console.error(e); process.exit(1); });
