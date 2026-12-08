import io
harness='''// 业务标签台账决策验证:桩 Chrome API,隔离验证归属、复用、关闭与处置。
// 不模拟平台、不发网络请求;验证的是台账自己的决策逻辑。
const fs = require("fs");
const vm = require("vm");

function makeWorld(seedTabs) {
  // tabs: Map(id -> {id,windowId,url,pendingUrl,incognito,status})
  const tabs = new Map(Object.entries(seedTabs).map(([k, v]) => [Number(k), v]));
  const windows = new Map();
  const store = {};
  const closed = [];
  const injected = [];
  const state = { removeError: null, docCheckResult: true };
  const chrome = {
    storage: { local: {
      get: async key => ({ [key]: store[key] }),
      set: async obj => { Object.assign(store, obj); },
    }},
    tabs: {
      get: async id => {
        const t = tabs.get(id);
        if (!t) throw new Error("No tab with id: " + id);
        return { ...t };
      },
      query: async ({ windowId } = {}) => [...tabs.values()].filter(t => windowId == null || t.windowId === windowId),
      remove: async id => {
        if (state.removeError) throw new Error(state.removeError);
        if (!tabs.has(id)) throw new Error("No tab with id: " + id);
        tabs.delete(id); closed.push(id);
      },
    },
    windows: {
      remove: async id => {
        for (const [tid, t] of [...tabs]) if (t.windowId === id) { tabs.delete(tid); closed.push(tid); }
        windows.delete(id);
      },
    },
    scripting: { executeScript: async ({ target, func, args }) => {
      injected.push({ tabId: target.tabId, documentIds: target.documentIds });
      const t = tabs.get(target.tabId);
      if (!t) throw new Error("No tab with id");
      const result = args && args[0] ? t.url === args[0] : false;
      return [{ documentId: target.documentIds ? target.documentIds[0] : "doc-" + target.tabId, result: state.docCheckResult && result }];
    }},
  };
  return { chrome, tabs, closed, injected, state, store };
}

async function loadLedger(world) {
  const sandbox = { chrome: world.chrome, console, Date, Number, Object, String, JSON, Math, Promise, Map, Set, Array, Error, globalThis: null };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync("J:/PigeonYang/yangmao-ops/browser-extension-tabs/tab-ledger.js", "utf8"), sandbox);
  return sandbox.YangmaoTabLedger;
}

const results = [];
async function check(name, fn) {
  try {
    const detail = await fn();
    results.push({ name, pass: detail === true ? true : false, detail: detail === true ? undefined : detail });
  } catch (e) {
    results.push({ name, pass: false, detail: String(e.message || e) });
  }
}

(async () => {

// 1. 归属核验通过时关闭,台账清除
await check("settled close removes registered tab", async () => {
  const w = makeWorld({ 11: { id: 11, windowId: 1, url: "https://x.com/a/status/1", incognito: false } });
  const L = await loadLedger(w);
  await L.open(11, { lane: "short", key: 5, url: "https://x.com/a/status/1", windowId: 1, documentId: "doc-11", retention: "in_progress" });
  await L.release(11);
  const r = await L.closeOwned(11);
  return r.closed === true && w.closed.includes(11) && !(await L.audit()).rows.length;
});

// 2. 用户导航走(漂移):不关闭,登记解除,交还用户
await check("drifted tab never closed and unregistered", async () => {
  const w = makeWorld({ 12: { id: 12, windowId: 1, url: "https://x.com/someone-else", incognito: false } });
  const L = await loadLedger(w);
  await L.open(12, { lane: "short", key: 5, url: "https://x.com/a/status/1", windowId: 1, retention: "evidence" });
  const r = await L.closeOwned(12);
  const audit = await L.audit();
  return r.closed === false && r.reason === "url_drifted" && !w.closed.includes(12) && audit.rows[0]?.live_state === "url_drifted";
});

// 3. 在途导航中:不关闭
await check("navigation in flight never closed", async () => {
  const w = makeWorld({ 13: { id: 13, windowId: 1, url: "https://x.com/a/status/1", pendingUrl: "https://x.com/other", incognito: false } });
  const L = await loadLedger(w);
  await L.open(13, { lane: "x-list", key: 7, url: "https://x.com/a/status/1", windowId: 1, retention: "evidence" });
  const r = await L.closeOwned(13);
  return r.closed === false && !w.closed.includes(13);
});

// 4. 活跃引用未归零:不关闭
await check("active references block close", async () => {
  const w = makeWorld({ 14: { id: 14, windowId: 1, url: "https://x.com/a/status/1", incognito: false } });
  const L = await loadLedger(w);
  await L.open(14, { lane: "short", key: 5, url: "https://x.com/a/status/1", windowId: 1 });
  await L.open(14, { lane: "short", key: 5, url: "https://x.com/a/status/1", windowId: 1 });
  await L.release(14);
  const r = await L.closeOwned(14);
  return r.closed === false && r.reason === "active_references" && !w.closed.includes(14);
});

// 5. 同单复用:同 lane 同 key 同 URL 且归属通过即复用
await check("same job reuses retained tab", async () => {
  const w = makeWorld({ 15: { id: 15, windowId: 1, url: "https://x.com/a/status/9", incognito: false } });
  const L = await loadLedger(w);
  await L.open(15, { lane: "short", key: 3, url: "https://x.com/a/status/9", windowId: 1, retention: "evidence", reason: "short_unknown" });
  const found = await L.reusable("short", 3, "https://x.com/a/status/9");
  return found?.tabId === 15;
});

// 6. 复用拒绝:URL 不符(用户换了内容)或另一单,不复用且漂移登记解除
await check("foreign or drifted tab not reused", async () => {
  const w = makeWorld({ 16: { id: 16, windowId: 1, url: "https://x.com/user-browsed", incognito: false } });
  const L = await loadLedger(w);
  await L.open(16, { lane: "short", key: 3, url: "https://x.com/a/status/9", windowId: 1, retention: "evidence" });
  const found = await L.reusable("short", 3, "https://x.com/a/status/9");
  const audit = await L.audit();
  return found === null && audit.rows.length === 0; // drift unregisters — returned to user
});

// 7. 关闭失败可追踪:错误落台账,标签仍在
await check("close failure stays traceable", async () => {
  const w = makeWorld({ 17: { id: 17, windowId: 1, url: "https://x.com/a/status/1", incognito: false } });
  w.state.removeError = "tabs.remove blocked";
  const L = await loadLedger(w);
  await L.open(17, { lane: "x-list", key: 7, url: "https://x.com/a/status/1", windowId: 1, retention: "evidence" });
  const r = await L.closeOwned(17);
  const audit = await L.audit();
  return r.closed === false && r.reason === "close_failed" && audit.rows[0]?.close_error === "tabs.remove blocked" && !w.closed.includes(17);
});

// 8. 标签已消失:清扫只清登记,不碰别的
await check("sweep removes gone registrations only", async () => {
  const w = makeWorld({ 18: { id: 18, windowId: 1, url: "https://x.com/a/status/1", incognito: false } });
  const L = await loadLedger(w);
  await L.open(18, { lane: "x-list", key: 7, url: "https://x.com/a/status/1", windowId: 1, retention: "evidence" });
  await L.open(99, { lane: "x-list", key: 8, url: "https://x.com/a/status/2", windowId: 1, retention: "evidence" });
  const r = await L.sweep();
  const audit = await L.audit();
  return r.removed === 1 && audit.rows.length === 1 && audit.rows[0].tab_id === 18;
});

// 9. 人工处置:close 带空窗关闭窗口;release 只解除登记
await check("dispose close window when sole; release returns to user", async () => {
  const w = makeWorld({
    20: { id: 20, windowId: 5, url: "https://x.com/i/lists/1", incognito: false },
    21: { id: 21, windowId: 6, url: "https://x.com/i/lists/2", incognito: false },
  });
  const L = await loadLedger(w);
  await L.open(20, { lane: "x-list", key: 7, url: "https://x.com/i/lists/1", windowId: 5, retention: "evidence" });
  const c = await L.dispose(20, "close");
  await L.open(21, { lane: "x-list", key: 8, url: "https://x.com/i/lists/2", windowId: 6, retention: "evidence" });
  const rl = await L.dispose(21, "release");
  const stillThere = await w.chrome.tabs.get(21).then(() => true).catch(() => false);
  return c.disposed === true && c.window_closed === true && rl.disposed === true && stillThere === true;
});

// 10. 文档级核验失败(同 URL 不同文档):不关闭
await check("same URL different document never closed", async () => {
  const w = makeWorld({ 22: { id: 22, windowId: 1, url: "https://x.com/a/status/1", incognito: false } });
  const L = await loadLedger(w);
  await L.open(22, { lane: "short", key: 5, url: "https://x.com/a/status/1", windowId: 1, documentId: "doc-22", retention: "in_progress" });
  await L.release(22);
  w.state.docCheckResult = false;
  const r = await L.closeOwned(22);
  return r.closed === false && !w.closed.includes(22);
});

for (const r of results) console.log((r.pass ? "PASS" : "FAIL"), r.name, r.pass ? "" : "-- " + r.detail);
const failed = results.filter(r => !r.pass).length;
console.log(`\\n${results.length - failed} pass, ${failed} fail`);
fs.writeFileSync("J:/PigeonYang/yangmao-ops/browser-extension-tabs/tab-ledger-readback.json",
  JSON.stringify({ checks: results.map(r => ({ name: r.name, pass: r.pass })), mode: "isolated decision and Chrome API stub; no live visits" }, null, 2));
process.exit(failed ? 1 : 0);
})();
'''
io.open(r'J:\PigeonYang\yangmao-ops\checks\tab-ledger-check.cjs','w',encoding='utf-8').write(harness)
print('harness written')
