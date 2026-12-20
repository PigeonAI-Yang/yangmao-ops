// 恢复死锁回归(2026-12-21 生产实证:x-unfollow 台账一条 browser_run 失配的
// 死会话孤儿让 recoverTemporary 每 30s 早退 blocked=true,351 单 queued 零领取
// 14 小时)。验证:死会话孤儿(browser_restarted_ownership_unconfirmed)只记
// anomalies 不阻断;活动期异常(ambiguous_creation/close_failed 等)仍阻断。
const fs = require("fs");
const vm = require("vm");
const path = require("path");

const SRC = path.join(__dirname, "..", "browser-extension", "tab-ledger.js");

function makeWorld(seedTabs = [], seedStore = {}) {
  const tabs = new Map(seedTabs.map(t => [t.id, t]));
  const localStore = { ym_tab_ledger: {}, ...seedStore };
  const sessionStore = {};
  const chrome = {
    storage: {
      local: {
        get: async key => ({ [key]: localStore[key] }),
        set: async obj => { Object.assign(localStore, obj); },
      },
      session: {
        get: async key => ({ [key]: sessionStore[key] }),
        set: async obj => { Object.assign(sessionStore, obj); },
        remove: async key => { delete sessionStore[key]; },
      },
    },
    tabs: {
      get: async id => {
        const t = tabs.get(id);
        if (!t) { const e = new Error("No tab with id: " + id); e.missing = true; throw e; }
        return { ...t };
      },
      query: async ({ windowId } = {}) => [...tabs.values()]
        .filter(t => windowId == null || t.windowId === windowId).map(t => ({ ...t })),
      remove: async id => { tabs.delete(id); },
      onActivated: { addListener: () => {} },
    },
    windows: {
      get: async () => ({ focused: false }),
      getAll: async () => [],
      onFocusChanged: { addListener: () => {} },
    },
    scripting: {
      // 活文档不可达:document_id 绑定的探针一律抛错 → document_unreachable。
      executeScript: async () => { throw new Error("No frame with id in document"); },
    },
  };
  return { chrome, tabs, localStore, sessionStore };
}

async function loadLedger(world) {
  const sandbox = {
    chrome: world.chrome, console, Date, Number, Object, String, JSON, Math,
    Promise, Map, Set, Array, Error, RegExp, Boolean, Symbol, URL,
    structuredClone, crypto: { randomUUID: () => "uuid-" + Math.random().toString(16).slice(2) },
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync(SRC, "utf8"), sandbox);
  return sandbox.YangmaoTabLedger;
}

const tab = (id, url, windowId = 1) => ({
  id, windowId, url, pendingUrl: null, incognito: false,
  active: false, pinned: false, groupId: -1, status: "complete",
});

const baseEntry = {
  lane: "x-unfollow", key: "2026-12-20:8753", url: "https://x.com/target_user",
  start_url: "https://x.com/target_user", window_id: 7,
  opened_at: "2026-12-20T15:00:00.000Z", retention: "in_progress",
  reason: "temporary_created", managed: "tabfix-r49",
  browser_run: "dead-run-uuid", document_id: null,
  last_seen_at: "2026-12-20T15:00:00.000Z",
};

const results = [];
async function check(name, fn) {
  try {
    const detail = await fn();
    results.push({ name, pass: detail === true, detail: detail === true ? undefined : detail });
  } catch (e) {
    results.push({ name, pass: false, detail: String(e.message || e) });
  }
}

(async () => {

// 1. 死会话孤儿(document_id=null,marker 匹配不到)→ soft 异常,不阻断
await check("restart orphan without document_id does not block", async () => {
  const w = makeWorld([], { ym_tab_ledger: { "555001": { ...baseEntry } } });
  const L = await loadLedger(w);
  const r = await L.recoverTemporary("x-unfollow");
  const ok = r.blocked === false && r.anomalies.length === 1 &&
    r.anomalies[0].reason === "browser_restarted_ownership_unconfirmed" &&
    r.anomalies[0].soft === true && r.anomalies[0].key === "2026-12-20:8753";
  return ok || { blocked: r.blocked, anomalies: r.anomalies };
});

// 2. 死会话孤儿(document_id 有值,探针不可达)→ 同样 soft,不阻断
await check("restart orphan with document_id does not block", async () => {
  const w = makeWorld(
    [tab(555002, "https://x.com/target_user", 7)],
    { ym_tab_ledger: { "555002": { ...baseEntry, document_id: "doc-dead" } } });
  const L = await loadLedger(w);
  const r = await L.recoverTemporary("x-unfollow");
  const ok = r.blocked === false && r.anomalies.length === 1 &&
    r.anomalies[0].reason === "browser_restarted_ownership_unconfirmed" &&
    r.anomalies[0].soft === true;
  return ok || { blocked: r.blocked, anomalies: r.anomalies };
});

// 3. 活动期异常(create: 占位两 tab 同 URL 歧义)→ 仍阻断
await check("ambiguous creation still blocks", async () => {
  const w = makeWorld(
    [tab(601, "https://x.com/shared", 1), tab(602, "https://x.com/shared", 2)],
    { ym_tab_ledger: { "create:tok1": {
        lane: "x-unfollow", key: "k1", url: "https://x.com/shared",
        start_url: "https://x.com/shared", window_id: null,
        opened_at: "2026-12-20T15:00:00.000Z", retention: "in_progress",
        reason: "temporary_created", managed: "tabfix-r49",
        browser_run: "dead-run-uuid", document_id: null,
        last_seen_at: "2026-12-20T15:00:00.000Z" } } });
  const L = await loadLedger(w);
  const r = await L.recoverTemporary("x-unfollow");
  const ok = r.blocked === true && r.anomalies.some(a => a.reason === "ambiguous_creation");
  return ok || { blocked: r.blocked, anomalies: r.anomalies };
});

// 4. 混合:soft 孤儿 + hard 歧义 → 仍阻断(hard 一票否决)
await check("hard anomaly still blocks when mixed with soft orphan", async () => {
  const w = makeWorld(
    [tab(601, "https://x.com/shared", 1), tab(602, "https://x.com/shared", 2)],
    { ym_tab_ledger: {
        "555001": { ...baseEntry },
        "create:tok1": {
          lane: "x-unfollow", key: "k1", url: "https://x.com/shared",
          start_url: "https://x.com/shared", window_id: null,
          opened_at: "2026-12-20T15:00:00.000Z", retention: "in_progress",
          reason: "temporary_created", managed: "tabfix-r49",
          browser_run: "dead-run-uuid", document_id: null,
          last_seen_at: "2026-12-20T15:00:00.000Z" } } });
  const L = await loadLedger(w);
  const r = await L.recoverTemporary("x-unfollow");
  const ok = r.blocked === true &&
    r.anomalies.some(a => a.soft === true) &&
    r.anomalies.some(a => a.reason === "ambiguous_creation");
  return ok || { blocked: r.blocked, anomalies: r.anomalies };
});

// 5. 干净台账 → 不阻断、零异常(不回归正常路径)
await check("clean ledger does not block", async () => {
  const w = makeWorld([]);
  const L = await loadLedger(w);
  const r = await L.recoverTemporary("x-unfollow");
  return r.blocked === false && r.anomalies.length === 0 ||
    { blocked: r.blocked, anomalies: r.anomalies };
});

let failed = 0;
for (const r of results) {
  console.log((r.pass ? "PASS" : "FAIL") + " " + r.name + (r.detail ? " :: " + JSON.stringify(r.detail) : ""));
  if (!r.pass) failed++;
}
console.log(`recovery-blocked-check: ${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
})();
