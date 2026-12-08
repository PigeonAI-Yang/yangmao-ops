// 业务标签台账决策验证:桩 Chrome API,隔离验证归属、复用、关闭与处置。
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
  // docs: 活动文档存根。键 "doc-xxx" 存在即文档可到达;登记核验
  // 注入旧文档 ID 时若文档已灭失(导航后旧文档失效)必须抛错,
  // 复刻 Chrome documentIds 语义——不抛错会让反例误判可复用。
  const docs = new Map();
  const state = { removeError: null, docCheckResult: true, docs };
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
      const docId = target.documentIds ? target.documentIds[0] : "doc-" + target.tabId;
      if (target.documentIds && state.strictDocs && !state.docs.has(docId)) throw new Error("No frame with id in document");
      return [{ documentId: docId, result: state.docCheckResult && result }];
    }},
  };
  return { chrome, tabs, closed, injected, state, store, docs };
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
  // 漂移即灭失归属:登记解除交还用户,不留在台账里误导审计。
  return r.closed === false && r.reason === "url_drifted" && !w.closed.includes(12) && audit.rows.length === 0;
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
  await L.use(14);
  await L.use(14);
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

// 11. 无继续用途的终态:归属核验通过即关闭(收尾矩阵核心)
await check("no-continuation outcome closes via ownership", async () => {
  const w = makeWorld({ 30: { id: 30, windowId: 1, url: "https://x.com/compose/post", incognito: false } });
  const L = await loadLedger(w);
  await L.open(30, { lane: "short", key: 9, url: "https://x.com/compose/post", windowId: 1, documentId: "doc-30", retention: "in_progress" });
  await L.release(30);
  const r = await L.closeOwned(30);
  return r.closed === true && w.closed.includes(30);
});

// 12. 关闭路径上漂移的登记被解除(不冒领),标签留着
await check("close path unregisters drifted without touching tab", async () => {
  const w = makeWorld({ 31: { id: 31, windowId: 2, url: "https://x.com/user-went-elsewhere", incognito: false } });
  const L = await loadLedger(w);
  await L.open(31, { lane: "short", key: 9, url: "https://x.com/compose/post", windowId: 1, retention: "in_progress" });
  await L.release(31);
  const r = await L.closeOwned(31);
  const audit = await L.audit();
  // drifted: window changed AND url drifted — either way unregistered, tab untouched
  return r.closed === false && !w.closed.includes(31) && audit.rows.length === 0;
});

// 13. 幂等重登记不覆盖业务归属(opened_at/reason 保留,url 可刷新)
await check("re-registration preserves attribution", async () => {
  const w = makeWorld({ 32: { id: 32, windowId: 1, url: "https://x.com/a/status/9", incognito: false } });
  const L = await loadLedger(w);
  await L.open(32, { lane: "short", key: 3, url: "https://x.com/a/status/9", windowId: 1, retention: "evidence", reason: "short_unknown" });
  await L.open(32, { lane: "short", key: 3, url: undefined, windowId: 1, retention: "in_progress" });
  const audit = await L.audit();
  const row = audit.rows[0];
  return row?.url === "https://x.com/a/status/9" && row?.reason === "short_unknown";
});

// 14. 定向核对:编辑页→跳原帖→落 unknown→再对账。导航到原帖后按
// V1 修复重绑(annotate 带真实原帖文档 ID),reusable 必须命中复用,
// 不开新页;登记 URL 是精确原帖地址,文档是原帖文档。
await check("compose-to-failed-permalink rebind enables reconcile reuse", async () => {
  const permalink = "https://x.com/ymtuanlive/status/123";
  const w = makeWorld({ 40: { id: 40, windowId: 1, url: "https://x.com/compose/post", incognito: false } });
  w.state.strictDocs = true;
  const L = await loadLedger(w);
  // 撰写阶段:登记与文档绑定
  await L.open(40, { lane: "short", key: 6, url: "about:blank", windowId: 1, retention: "in_progress" });
  await L.annotate(40, { url: "https://x.com/compose/post", document_id: "doc-compose-40" });
  w.docs.set("doc-compose-40", true);
  // 发布点击后导航原帖:旧文档灭失,新文档活动;先 annotate url(导航证明),
  // 然后 V1 修复在 public 相位注入成功后重绑真实原帖文档。
  w.docs.delete("doc-compose-40");
  w.docs.set("doc-post-40", true);
  const tab = w.tabs.get(40); tab.url = permalink;
  await L.annotate(40, { url: permalink }); // 不含 document_id,合并语义不清旧值
  await L.annotate(40, { url: permalink, document_id: "doc-post-40" }); // public 相位重绑
  await L.release(40);
  await L.retain(40, "short_unknown", "evidence");
  const audit = await L.audit();
  const row = audit.rows[0];
  // 对账:同单同链探查必须复用这一页
  const found = await L.reusable("short", 6, permalink);
  return row.url === permalink && found?.tabId === 40;
});

// 15. 反例:缺了 V1 重绑时,登记仍指撰写页旧文档,文档已灭失,
// reusable 因 document_unreachable 解除登记并返回 null——正是 #6 之后
// 会再开新页的旧缺陷;此例锁死回归。
await check("without rebind reconcile would reopen new page", async () => {
  const permalink = "https://x.com/ymtuanlive/status/124";
  const w = makeWorld({ 41: { id: 41, windowId: 1, url: permalink, incognito: false } });
  w.state.strictDocs = true;
  const L = await loadLedger(w);
  await L.open(41, { lane: "short", key: 6, url: permalink, windowId: 1, documentId: "doc-compose-41", retention: "evidence" });
  // 文档已灭失(导航后),注入目标不存在
  const found = await L.reusable("short", 6, permalink);
  const audit = await L.audit();
  return found === null && audit.rows.length === 0;
});

for (const r of results) console.log((r.pass ? "PASS" : "FAIL"), r.name, r.pass ? "" : "-- " + r.detail);
const failed = results.filter(r => !r.pass).length;
console.log(`\n${results.length - failed} pass, ${failed} fail`);
fs.writeFileSync("J:/PigeonYang/yangmao-ops/browser-extension-tabs/tab-ledger-readback.json",
  JSON.stringify({ checks: results.map(r => ({ name: r.name, pass: r.pass })), mode: "isolated decision and Chrome API stub; no live visits" }, null, 2));
process.exit(failed ? 1 : 0);
})();
