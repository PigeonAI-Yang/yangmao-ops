// 僵尸 in_progress 收割器 harness（P2,12-13 事故配套）:桩 Chrome API,
// 驱动真实 tab-ledger.js 的 sweepZombieInProgress,验证收割边界逐条。
const fs = require("fs");
const vm = require("vm");

function makeWorld(seedTabs) {
  const tabs = new Map(Object.entries(seedTabs).map(([k, v]) => [Number(k), v]));
  const store = {};
  const closed = [];
  const chrome = {
    storage: { local: {
      get: async key => ({ [key]: store[key] }),
      set: async obj => { Object.assign(store, obj); },
    }},
    tabs: {
      onUpdated: { addListener: () => {}, removeListener: () => {} },
      onDetached: { addListener: () => {}, removeListener: () => {} },
      onActivated: { addListener: () => {}, removeListener: () => {} },
      query: async () => [],
      create: async () => { throw new Error("not in harness"); },
      update: async () => { throw new Error("not in harness"); },
      get: async id => {
        const t = tabs.get(id);
        if (!t) throw new Error("No tab with id: " + id);
        return { ...t };
      },
      remove: async id => {
        if (!tabs.has(id)) throw new Error("No tab with id: " + id);
        tabs.delete(id); closed.push(id);
      },
    },
    windows: {
      onFocusChanged: { addListener: () => {}, removeListener: () => {} },
      get: async () => ({ focused: false }),
      getAll: async () => [],
      remove: async () => {},
    },
    scripting: { executeScript: async ({ target, args }) => {
      const t = tabs.get(target.tabId);
      if (!t) throw new Error("No tab with id");
      const result = args && args[0] ? t.url === args[0] : false;
      const docId = target.documentIds ? target.documentIds[0] : "doc-" + target.tabId;
      if (target.documentIds) throw new Error("No frame with id in document");
      return [{ documentId: docId, result, frameId: 0 }];
    }},
  };
  return { chrome, tabs, closed, store };
}

async function loadLedger(world) {
  const sandbox = { chrome: world.chrome, console, Date, Number, Object, String, JSON, Math, Promise, Map, Set, Array, Error, crypto: require("crypto").webcrypto, globalThis: null };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync("J:/PigeonYang/yangmao-ops/browser-extension/tab-ledger.js", "utf8"), sandbox);
  return sandbox.YangmaoTabLedger;
}

const results = [];
async function check(name, fn) {
  try { results.push({ name, pass: (await fn()) === true }); }
  catch (e) { results.push({ name, pass: false, detail: String(e.message || e) }); }
}

const HOUR = 3600e3;
// sinceMs 取「4 小时前」模拟换装时刻;fresh 是换装后 1 小时登记、
// 距今已超 2 小时的僵尸时间戳——相对于真实 Date.now() 成立,
// 不依赖测试运行的具体时刻。
const sinceMs = Date.now() - 4 * HOUR;
const fresh = new Date(sinceMs + HOUR).toISOString();

(async () => {
// Z1. 超龄僵尸(新版后登记、零引用、归属仍在)被关闭并解除登记
await check("Z1 aged zombie closed and unregistered", async () => {
  const w = makeWorld({ 31: { id: 31, windowId: 1, url: "about:blank", incognito: false } });
  const L = await loadLedger(w);
  await L.open(31, { lane: "x-unfollow", key: "4199", url: "about:blank", windowId: 1, retention: "in_progress" });
  await L.release(31);
  // 手工老化时间戳
  const store = w.store["ym_tab_ledger"];
  store["31"].opened_at = fresh; store["31"].last_seen_at = fresh;
  // 把「现在」推到 2 小时后:用 sinceMs+3h 收割不行——收割按真实 Date.now()。
  // 改法:直接传 minAgeMs 缩小,使 1 小时前 opened 的行被命中。
  const r = await L.sweepZombieInProgress({ minAgeMs: 10, sinceMs, intervalMs: 0 });
  const gone = await w.chrome.tabs.get(31).then(() => false).catch(() => true);
  return r.swept === 1 && gone === true && !w.store["ym_tab_ledger"]["31"];
});

// Z2. 年轻 in_progress 不收割
await check("Z2 young in_progress spared", async () => {
  const w = makeWorld({ 32: { id: 32, windowId: 1, url: "about:blank", incognito: false } });
  const L = await loadLedger(w);
  await L.open(32, { lane: "x-unfollow", key: "4200", url: "about:blank", windowId: 1, retention: "in_progress" });
  await L.release(32);
  const r = await L.sweepZombieInProgress({ minAgeMs: HOUR, sinceMs, intervalMs: 0 });
  return r.swept === 0 && await w.chrome.tabs.get(32).then(() => true).catch(() => false);
});

// Z3. 存量行(opened_at 早于 sinceMs)绝不自动碰——站主清扫裁决保留
await check("Z3 pre-deploy stock never auto-swept", async () => {
  const w = makeWorld({ 33: { id: 33, windowId: 1, url: "about:blank", incognito: false } });
  const L = await loadLedger(w);
  await L.open(33, { lane: "x-unfollow", key: "4189", url: "about:blank", windowId: 1, retention: "in_progress" });
  await L.release(33);
  const stockTs = new Date(sinceMs - HOUR).toISOString();
  w.store["ym_tab_ledger"]["33"].opened_at = stockTs;
  w.store["ym_tab_ledger"]["33"].last_seen_at = stockTs;
  const r = await L.sweepZombieInProgress({ minAgeMs: 10, sinceMs, intervalMs: 0 });
  return r.swept === 0 && await w.chrome.tabs.get(33).then(() => true).catch(() => false);
});

// Z4. continuation/evidence 不归收割管
await check("Z4 continuation and evidence spared", async () => {
  const w = makeWorld({
    34: { id: 34, windowId: 1, url: "https://x.com/qiang110", incognito: false },
    35: { id: 35, windowId: 1, url: "https://x.com/compose/post", incognito: false } });
  const L = await loadLedger(w);
  await L.open(34, { lane: "x-follow", key: "4199", url: "https://x.com/qiang110", windowId: 1, retention: "continuation" });
  await L.release(34);
  await L.open(35, { lane: "short", key: "240", url: "https://x.com/compose/post", windowId: 1, retention: "evidence" });
  await L.release(35);
  for (const id of ["34", "35"]) {
    w.store["ym_tab_ledger"][id].opened_at = fresh; w.store["ym_tab_ledger"][id].last_seen_at = fresh;
  }
  const r = await L.sweepZombieInProgress({ minAgeMs: 10, sinceMs, intervalMs: 0 });
  return r.swept === 0;
});

// Z5. 有活动引用的不收割
await check("Z5 active reference spared", async () => {
  const w = makeWorld({ 36: { id: 36, windowId: 1, url: "about:blank", incognito: false } });
  const L = await loadLedger(w);
  await L.open(36, { lane: "x-unfollow", key: "4201", url: "about:blank", windowId: 1, retention: "in_progress" });
  // use 未 release —— 在办引用活着(登记本身不产生引用,use 显式取用)
  await L.use(36);
  w.store["ym_tab_ledger"]["36"].opened_at = fresh; w.store["ym_tab_ledger"]["36"].last_seen_at = fresh;
  const r = await L.sweepZombieInProgress({ minAgeMs: 10, sinceMs, intervalMs: 0 });
  return r.swept === 0;
});

// Z6. 漂移标签(用户已导航走)关不掉,登记按归属语义解除或保留,绝不误关
await check("Z6 drifted tab never force-closed", async () => {
  const w = makeWorld({ 37: { id: 37, windowId: 1, url: "https://x.com/home", incognito: false } });
  const L = await loadLedger(w);
  await L.open(37, { lane: "x-unfollow", key: "4202", url: "about:blank", windowId: 1, retention: "in_progress" });
  await L.release(37);
  w.store["ym_tab_ledger"]["37"].opened_at = fresh; w.store["ym_tab_ledger"]["37"].last_seen_at = fresh;
  const r = await L.sweepZombieInProgress({ minAgeMs: 10, sinceMs, intervalMs: 0 });
  const stillThere = await w.chrome.tabs.get(37).then(() => true).catch(() => false);
  // 归属核验 url_drifted——标签绝不被关;confirmedGone 路径下漂移登记解除
  return r.swept === 1 && r.results[0].outcome !== "closed" && stillThere === true;
});

// Z7. terminal_reader 行排除
await check("Z7 terminal reader rows spared", async () => {
  const w = makeWorld({ 38: { id: 38, windowId: 1, url: "https://x.com/ymtuanlive", incognito: false } });
  const L = await loadLedger(w);
  await L.open(38, { lane: "short", key: "500", url: "https://x.com/ymtuanlive", windowId: 1, retention: "in_progress",
    terminalReader: true, readerAttempt: { id: 9, post_job: 500, claimed_at: fresh } });
  await L.release(38);
  w.store["ym_tab_ledger"]["38"].opened_at = fresh; w.store["ym_tab_ledger"]["38"].last_seen_at = fresh;
  const r = await L.sweepZombieInProgress({ minAgeMs: 10, sinceMs, intervalMs: 0 });
  return r.swept === 0;
});

const pass = results.filter(r => r.pass).length;
console.log(results.map(r => (r.pass ? "PASS " : "FAIL ") + r.name + (r.detail ? " :: " + r.detail : "")).join("\n"));
console.log(pass + "/" + results.length);
process.exit(pass === results.length ? 0 : 1);
})();
