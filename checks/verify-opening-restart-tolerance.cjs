// 同 URL 加载重启容忍 harness（node）：witness.track 的重启容忍语义、敌对导航
// 判死不退化、重启计数上限、trace document_id 落证、重绑定一次性闸门移除、
// 探针复核按 epoch 重武装。生产事故背景：X SPA connectivity watchdog 的
// location.reload 触发 documentId 变更的真重载，witness 零容忍把它当敌对
// 导航判 opening_conflict=wrong_page，是 wrong_page 连环死亡的第一根因。
// 用法: node checks/verify-opening-restart-tolerance.cjs
const fs = require("fs");
const path = require("path");
const vm = require("vm");

const src = fs.readFileSync(path.join(__dirname, "..", "browser-extension", "growth-chrome.js"), "utf8");
// 同脚本作用域内追加导出桥——const 顶层声明不进 context 对象。
const exportBridge = `
;globalThis.__ymTestHooks = {
  trackGrowthOpening, growthOpeningReadOnly, scheduleGrowthDocumentCheck,
  growthUrl, growthOpenings, recordHomeOpening
};`;

function makeChrome(scriptResults) {
  const listeners = { updated: [], detached: [] };
  return {
    listeners,
    tabs: {
      onUpdated: { addListener: f => listeners.updated.push(f), removeListener: () => {} },
      onDetached: { addListener: f => listeners.detached.push(f) },
      query: async () => [],
      get: async () => null,
      create: async () => ({ id: 99 }),
      update: async () => ({}),
      reload: async () => {},
    },
    windows: { create: async () => ({ id: 7, incognito: false }) },
    scripting: {
      executeScript: async (injection) => {
        const out = scriptResults.shift() || [{ frameId: 0, result: true, documentId: "DOCBOUND" }];
        return out;
      }
    },
    storage: { local: { get: async () => ({}), set: async () => {} }, session: { get: async () => ({}), set: async () => {} } },
    alarms: { create: () => {}, onAlarm: { addListener: () => {} } },
    runtime: { onMessage: { addListener: () => {} } },
  };
}

function makeSandbox(scriptResults = []) {
  const chrome = makeChrome(scriptResults);
  const sandbox = {
    chrome, console,
    URL,
    crypto: { randomUUID: () => "00000000-0000-4000-8000-000000000001" },
    WORKBENCH: "http://127.0.0.1:8774",
    waiting: ms => new Promise(r => setTimeout(r, Math.min(ms, 1))),
    YangmaoXRequestPacer: { consume: async () => ({ ok: true }), defaults: {} },
    chromeGrowthVisible: () => "{}",
    stops: new Map(),
    globalThis: null,
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(src + exportBridge, sandbox);
  return sandbox;
}

let pass = 0, fail = 0;
const results = [];
function T(name, cond, extra) {
  if (cond) { pass++; results.push("PASS " + name); }
  else { fail++; results.push("FAIL " + name + (extra ? " :: " + extra : "")); }
}

const WAIT = "http://127.0.0.1:8774/reader-blank#ym-growth-reader-x";
const HOME = "https://x.com/home";

function makeFixture(sandbox) {
  const H = sandbox.__ymTestHooks;
  const job = { lease: "L1", windowId: 7, openingAt: Date.now(), openingTrace: [], deadline: Date.now() + 60000 };
  const reader = { waitUrl: WAIT, ledgerManaged: true };
  const tab = { id: 42, windowId: 7, status: "complete", url: WAIT, pendingUrl: undefined, incognito: false };
  const witness = H.trackGrowthOpening(job, reader, tab, HOME);
  return { H, job, reader, tab, witness };
}

function live(tab, over = {}) {
  return { id: tab.id, windowId: 7, incognito: false, url: HOME, pendingUrl: undefined, status: "loading", ...over };
}

// T1 文件可求值且导出桥就位
{
  const sandbox = makeSandbox();
  T("T1 module evaluates and hooks export", !!sandbox.__ymTestHooks?.trackGrowthOpening);
}

// T2 单次同 URL 重启被容忍（事故核心形状：watchdog reload 不得判死）
{
  const sandbox = makeSandbox();
  const { job, tab, witness } = makeFixture(sandbox);
  witness.started = true;
  witness.track(tab.id, { url: HOME }, live(tab, { status: "loading" })); // 提交导航
  const committed = witness.committed === true && !witness.conflict;
  witness.track(tab.id, { status: "loading" }, live(tab)); // reload，无 url 字段
  T("T2 single same-URL restart tolerated, no conflict", committed && !witness.conflict && (witness.restarts || []).length === 1,
    "conflict=" + witness.conflict + " restarts=" + JSON.stringify(witness.restarts));
}

// T3 90 秒窗口内 6 次重启仍容忍（第 6 次不越限）
{
  const sandbox = makeSandbox();
  const { tab, witness } = makeFixture(sandbox);
  witness.started = true;
  witness.track(tab.id, { url: HOME }, live(tab));
  witness.track(tab.id, { status: "loading" }, live(tab)); // 第一次重启
  for (let i = 0; i < 5; i++) {
    witness.restarts[witness.restarts.length - 1] -= 2000; // 拉开 debounce 间距
    witness.track(tab.id, { status: "loading" }, live(tab));
  }
  T("T3 six restarts within cap tolerated", !witness.conflict && witness.restarts.length === 6,
    "count=" + witness.restarts.length + " conflict=" + witness.conflict);
}

// T4 第 7 次重启越限判死（崩溃/重载循环兜底不丢）
{
  const sandbox = makeSandbox();
  const { tab, witness } = makeFixture(sandbox);
  witness.started = true;
  witness.track(tab.id, { url: HOME }, live(tab));
  witness.track(tab.id, { status: "loading" }, live(tab)); // 第一次重启
  for (let i = 0; i < 6; i++) {
    witness.restarts[witness.restarts.length - 1] -= 2000;
    witness.track(tab.id, { status: "loading" }, live(tab));
  }
  T("T4 seventh restart conflicts (cap enforced)", witness.conflict === true && witness.restarts.length === 7,
    "count=" + witness.restarts.length + " conflict=" + witness.conflict);
}

// T5 90 秒窗滑动：旧重启出窗后计数重置
{
  const sandbox = makeSandbox();
  const { tab, witness } = makeFixture(sandbox);
  witness.started = true;
  witness.track(tab.id, { url: HOME }, live(tab));
  witness.track(tab.id, { status: "loading" }, live(tab)); // 第一次重启
  witness.restarts[0] = Date.now() - 95000; // 第一次重启已出 90 秒窗
  witness.track(tab.id, { status: "loading" }, live(tab));
  T("T5 restart window slides, aged entries pruned", !witness.conflict && witness.restarts.length === 1,
    "count=" + witness.restarts.length);
}

// T6 debounce：url+loading 与纯 loading 同一次 reload 的两帧只计一次
{
  const sandbox = makeSandbox();
  const { tab, witness } = makeFixture(sandbox);
  witness.started = true;
  witness.track(tab.id, { url: HOME }, live(tab));
  witness.track(tab.id, { url: HOME, status: "loading" }, live(tab)); // 帧一
  witness.track(tab.id, { status: "loading" }, live(tab));            // 帧二（<1.5s）
  T("T6 two frames of one reload count once", !witness.conflict && witness.restarts.length === 1,
    "count=" + witness.restarts.length);
}

// T7 敌对判据不退化：committed 后异 URL 变更即判死
{
  const sandbox = makeSandbox();
  const { tab, witness } = makeFixture(sandbox);
  witness.started = true;
  witness.track(tab.id, { url: HOME }, live(tab, { status: "complete" }));
  witness.track(tab.id, { url: "https://x.com/evil" }, live(tab, { url: "https://x.com/evil" }));
  T("T7 hostile cross-URL navigation still conflicts", witness.conflict === true);
}

// T8 敌对判据不退化：pendingUrl 漂移即判死
{
  const sandbox = makeSandbox();
  const { tab, witness } = makeFixture(sandbox);
  witness.started = true;
  witness.track(tab.id, { url: HOME }, live(tab));
  witness.track(tab.id, { status: "loading" }, live(tab, { pendingUrl: "https://x.com/other" }));
  T("T8 pendingUrl drift still conflicts", witness.conflict === true);
}

// T9 committed 前 loading 信号不判死不计重启（等待页导航在途语义不变）
{
  const sandbox = makeSandbox();
  const { tab, witness } = makeFixture(sandbox);
  witness.started = true;
  witness.track(tab.id, { status: "loading" }, live(tab, { url: WAIT, pendingUrl: HOME }));
  T("T9 pre-commit loading neither conflicts nor counts restart",
    !witness.conflict && !witness.committed && witness.loading === true && !witness.restarts?.length,
    "loading=" + witness.loading + " restarts=" + JSON.stringify(witness.restarts));
}

// T10 trace 承重：load_restart 事件落证 + capture 绑定带 document_id
{
  const sandbox = makeSandbox([[{ frameId: 0, result: true, documentId: "DOC-A1" }]]);
  const { job, tab, witness } = makeFixture(sandbox);
  witness.started = true;
  witness.track(tab.id, { url: HOME }, live(tab));
  witness.track(tab.id, { status: "loading" }, live(tab));
  const stages = job.openingTrace.map(e => e.stage);
  const boundEvent = job.openingTrace.find(e => e.stage === "target_bound");
  // capture 是异步 promise，等一拍
  return Promise.resolve().then(() => new Promise(r => setTimeout(r, 30))).then(() => {
    const boundAfter = job.openingTrace.find(e => e.stage === "target_bound");
    T("T10 load_restart traced and target_bound carries document_id",
      stages.includes("load_restart") && boundAfter && boundAfter.document_id === "DOC-A1",
      "stages=" + stages.join(",") + " docid=" + (boundAfter && boundAfter.document_id));
    finishSync();
  });
}

function finishSync() {
  // T11 重绑定闸门移除：readOnly 不因一次性标记关闭
  {
    const sandbox = makeSandbox();
    const H = sandbox.__ymTestHooks;
    const job = { homeReadDispatched: false, deadline: Date.now() + 60000 };
    const read = { owned: true, openingReloadUsed: true }; // 旧语义下这个标记直接关门
    const ok = H.growthOpeningReadOnly(job, read, { mode: "home", homeMayRebind: true }, null);
    T("T11 one-shot rebind gate removed (reloadUsed no longer closes)", ok === true);
  }

  // T12 探针复核按 epoch 重武装
  {
    const sandbox = makeSandbox();
    const H = sandbox.__ymTestHooks;
    const job = { homeReadDispatched: false, deadline: Date.now() + 60000 };
    const read = { owned: true, ledgerManaged: true };
    const witness = { committed: true, conflict: false, loadEpoch: 3, expected: HOME };
    const tab = { url: HOME, pendingUrl: undefined };
    const first = H.scheduleGrowthDocumentCheck(job, read, tab, witness, { mode: "home", homeMayRebind: true }, null);
    const secondSameEpoch = H.scheduleGrowthDocumentCheck(job, read, tab, witness, { mode: "home", homeMayRebind: true }, null);
    witness.loadEpoch = 7; // 一次同 URL 重启推进 epoch
    const rearmed = H.scheduleGrowthDocumentCheck(job, read, tab, witness, { mode: "home", homeMayRebind: true }, null);
    T("T12 probe recheck re-arms per load epoch", first === true && secondSameEpoch === false && rearmed === true,
      "first=" + first + " second=" + secondSameEpoch + " rearmed=" + rearmed);
  }

  // T13 提交后同 URL 的 change.url（无 loading 状态）走容忍不判死（reload 事件的另一帧形）
  {
    const sandbox = makeSandbox();
    const { tab, witness } = makeFixture(sandbox);
    witness.started = true;
    witness.track(tab.id, { url: HOME }, live(tab));
    witness.track(tab.id, { url: HOME }, live(tab, { status: "complete" }));
    T("T13 same-URL change.url after commit tolerated", !witness.conflict);
  }

  // T14 提交前异 URL 立即判死（等待页语义不退化）
  {
    const sandbox = makeSandbox();
    const { tab, witness } = makeFixture(sandbox);
    witness.started = true;
    witness.track(tab.id, { url: "https://x.com/evil" }, live(tab, { url: WAIT }));
    T("T14 pre-commit foreign url still conflicts", witness.conflict === true);
  }

  // T15 windowId 不符即判死（跨窗劫持不退化）
  {
    const sandbox = makeSandbox();
    const { tab, witness } = makeFixture(sandbox);
    witness.started = true;
    witness.track(tab.id, { url: HOME }, live(tab));
    witness.track(tab.id, { status: "loading" }, live(tab, { windowId: 8 }));
    T("T15 window mismatch still conflicts", witness.conflict === true);
  }

  // T16 incognito 即判死
  {
    const sandbox = makeSandbox();
    const { tab, witness } = makeFixture(sandbox);
    witness.started = true;
    witness.track(tab.id, { url: HOME }, live(tab));
    witness.track(tab.id, { status: "loading" }, live(tab, { incognito: true }));
    T("T16 incognito still conflicts", witness.conflict === true);
  }

  // T17 承重格：每次重启逐次记录且带计数，不被 trace 去重吃掉
  {
    const sandbox = makeSandbox();
    const { job, tab, witness } = makeFixture(sandbox);
    witness.started = true;
    witness.track(tab.id, { url: HOME }, live(tab));
    witness.track(tab.id, { status: "loading" }, live(tab));
    witness.restarts[witness.restarts.length - 1] -= 2000;
    witness.track(tab.id, { status: "loading" }, live(tab));
    witness.restarts[witness.restarts.length - 1] -= 2000;
    witness.track(tab.id, { status: "loading" }, live(tab));
    const restarts = job.openingTrace.filter(e => e.stage === "load_restart");
    const counts = restarts.map(e => e.restarts);
    T("T17 every restart individually traced with count", restarts.length === 3 &&
      JSON.stringify(counts) === JSON.stringify([1, 2, 3]), "events=" + JSON.stringify(counts));
  }

  console.log(results.join("\n"));
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
}
