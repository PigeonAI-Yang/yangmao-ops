// 随用随关降级车道财产关闭的单元验证（12-26 站长死标准配套）。
// 从修复后的 growth-chrome.js 提取 growthCleanupReader 及其依赖闭包，在 vm 沙箱里
// 用假 chrome/ledger 跑关键场景：
//   A. URL 漂移（X SPA 剥查询参数）的 managed 标签——必须关（修复前永留）
//   B. 仍停 reader-blank 占位的 managed 标签——必须关
//   C. operator_seen=true 的标签——坚决不关（真人接管）
//   D. 漂移出车道窗的标签——坚决不关
//   E. 非 x.com 外站 URL——坚决不关
//   F. pinned 标签——坚决不关
//   G. closeOwned 正常通过（未漂移）——原严核验路径关，不走降级
//   H. 作者循环随用随关调用点存在性（源码静态检查）
const fs = require("fs");
const vm = require("vm");
const path = require("path");

const SRC = fs.readFileSync(path.join(__dirname, "..", "browser-extension", "growth-chrome.js"), "utf8");
let pass = 0, failn = 0;
function ck(name, cond, extra) {
  if (cond) pass++;
  else { failn++; console.log("FAIL", name, extra || ""); }
}

// 提取 growthCleanupReader 函数体（含注释，从 async function 到配平闭括号）。
function extractFn(src, signature) {
  const start = src.indexOf(signature);
  if (start < 0) throw Error("signature not found: " + signature);
  let depth = 0, i = src.indexOf("{", start);
  for (let j = i; j < src.length; j++) {
    if (src[j] === "{") depth++;
    else if (src[j] === "}") { depth--; if (!depth) return src.slice(start, j + 1); }
  }
  throw Error("unbalanced: " + signature);
}

const fnSrc = extractFn(SRC, "async function growthCleanupReader");

function makeWorld({ live, entry, closeOwnedResult }) {
  const removed = [];
  const unregistered = [];
  const ledger = {
    release: async () => {},
    closeOwned: async () => closeOwnedResult,
    growthEntries: async () => entry ? [{ tabId: live?.id ?? 1, entry }] : [],
    unregister: async (id) => { unregistered.push(id); },
    observeGrowth: async () => {},
  };
  const chrome = {
    tabs: {
      get: async (id) => { if (!live) throw Error("No tab with id: " + id); return { ...live }; },
      remove: async (id) => { removed.push(id); },
    },
    scripting: { executeScript: async () => [] },
  };
  const growthLedgerReferences = new Set();
  const sandbox = {
    chrome, growthLedgerReferences,
    growthLedger: () => ledger,
    growthReaderLane: "x-growth-read",
    growthUrl: (u) => u,
    legacyHomeCleanupEligible: () => false,
    releaseGrowthOpening: () => {},
    growthOpeningProof: () => null,
    probeGrowthDocument: async () => null,
    waiting: async () => {},
    console,
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  return { sandbox, removed, unregistered };
}

async function runCase(name, { live, entry, closeOwnedResult, expectRemoved, expectCleanup }) {
  const { sandbox, removed, unregistered } = makeWorld({ live, entry, closeOwnedResult });
  const job = { readerKey: "ym_growth:2026-12-26:1", windowId: 100, readers: {} };
  const read = { owned: true, tab: 55, ledgerManaged: true, url: "https://x.com/alice/with_replies" };
  let saved = 0;
  const save = async () => { saved++; };
  const fn = vm.runInContext("(" + fnSrc + ")", sandbox);
  const result = await fn(job, save, "k", read);
  ck(name + " removed=" + expectRemoved, (removed.length > 0) === expectRemoved,
    JSON.stringify({ removed, cleanup: read.cleanup, result }));
  if (expectCleanup !== undefined)
    ck(name + " cleanup=" + expectCleanup, read.cleanup === expectCleanup,
    "got " + JSON.stringify(read.cleanup));
  return { removed, unregistered, read };
}

(async () => {
  // A. URL 漂移（X 剥了 ?sort_replies）——closeOwned 拒（growth_not_owned），降级车道财产必须关
  await runCase("A 漂移页降级关闭", {
    live: { id: 55, windowId: 100, url: "https://x.com/alice/with_replies", incognito: false, pinned: false, discarded: false },
    entry: { lane: "x-growth-read", key: "ym_growth:2026-12-26:1", growth: { role: "page" }, window_id: 100 },
    closeOwnedResult: { closed: false, reason: "growth_not_owned" },
    expectRemoved: true, expectCleanup: "closed",
  });

  // B. 仍停 reader-blank 占位——必须关
  await runCase("B 占位页降级关闭", {
    live: { id: 55, windowId: 100, url: "http://127.0.0.1:8774/browser-extension/reader-blank#ym-growth-reader-abc", incognito: false, pinned: false },
    entry: { lane: "x-growth-read", key: "ym_growth:2026-12-26:1", growth: { role: "page" }, window_id: 100 },
    closeOwnedResult: { closed: false, reason: "growth_not_owned" },
    expectRemoved: true, expectCleanup: "closed",
  });

  // C. operator_seen=true——坚决不关
  await runCase("C operator_seen 不交", {
    live: { id: 55, windowId: 100, url: "https://x.com/alice/with_replies", incognito: false, pinned: false },
    entry: { lane: "x-growth-read", key: "ym_growth:2026-12-26:1", growth: { role: "page" }, window_id: 100, operator_seen: true },
    closeOwnedResult: { closed: false, reason: "growth_not_owned" },
    expectRemoved: false, expectCleanup: "ownership_unconfirmed",
  });

  // D. 漂移出车道窗——坚决不关
  await runCase("D 出窗不交", {
    live: { id: 55, windowId: 999, url: "https://x.com/alice/with_replies", incognito: false, pinned: false },
    entry: { lane: "x-growth-read", key: "ym_growth:2026-12-26:1", growth: { role: "page" }, window_id: 100 },
    closeOwnedResult: { closed: false, reason: "window_changed" },
    expectRemoved: false, expectCleanup: "ownership_unconfirmed",
  });

  // E. 外站 URL——坚决不关
  await runCase("E 外站不交", {
    live: { id: 55, windowId: 100, url: "https://evil.example.com/x", incognito: false, pinned: false },
    entry: { lane: "x-growth-read", key: "ym_growth:2026-12-26:1", growth: { role: "page" }, window_id: 100 },
    closeOwnedResult: { closed: false, reason: "growth_not_owned" },
    expectRemoved: false, expectCleanup: "ownership_unconfirmed",
  });

  // F. pinned——坚决不关
  await runCase("F pinned 不交", {
    live: { id: 55, windowId: 100, url: "https://x.com/alice/with_replies", incognito: false, pinned: true },
    entry: { lane: "x-growth-read", key: "ym_growth:2026-12-26:1", growth: { role: "page" }, window_id: 100 },
    closeOwnedResult: { closed: false, reason: "growth_not_owned" },
    expectRemoved: false, expectCleanup: "ownership_unconfirmed",
  });

  // G. closeOwned 正常关——不走降级也关
  await runCase("G 严核验正常关闭", {
    live: { id: 55, windowId: 100, url: "https://x.com/alice/with_replies", incognito: false, pinned: false },
    entry: { lane: "x-growth-read", key: "ym_growth:2026-12-26:1", growth: { role: "page" }, window_id: 100 },
    closeOwnedResult: { closed: true },
    expectRemoved: false, // closeOwned 内部关,不走我们的 chrome.tabs.remove
    expectCleanup: "closed",
  });

  // H. 别的 lane 的登记（key 不匹配）——坚决不关
  await runCase("H 他单登记不交", {
    live: { id: 55, windowId: 100, url: "https://x.com/alice/with_replies", incognito: false, pinned: false },
    entry: { lane: "x-growth-read", key: "ym_growth:2026-12-26:OTHER", growth: { role: "page" }, window_id: 100 },
    closeOwnedResult: { closed: false, reason: "growth_not_owned" },
    expectRemoved: false, expectCleanup: "ownership_unconfirmed",
  });

  // I. 静态检查：作者循环随用随关调用点存在
  ck("I 作者循环随用随关调用点", /await record\(\);\s*\n\s*\/\/ 随用随关/.test(SRC) ||
    SRC.includes("await record();") && SRC.indexOf("growthCleanupReader(job,save,key,read)") >
    SRC.indexOf("read.result??=read.activity") && SRC.indexOf("growthCleanupReader(job,save,key,read)") <
    SRC.indexOf('return finish("complete")'));

  // J. 静态检查：根帖随用随关调用点存在且在作者循环前
  const rootClose = SRC.indexOf("growthCleanupReader(job,save,key,job.root)");
  const authorLoop = SRC.indexOf("for(const author of job.authors)");
  ck("J 根帖随用随关在作者循环前", rootClose > 0 && authorLoop > 0 && rootClose < authorLoop);

  // K. 静态检查：创建点 finally 兜底存在
  ck("K 创建点 finally 兜底", SRC.includes("if(!handedOff)await closeOrphanedCreated(tab,"));

  // L. 静态检查：僵尸作业 4xx 强制收口存在
  ck("L 僵尸作业强制收口", SRC.includes("resume_dead_force_cleanup"));

  // M. 静态检查：锚窗核验失败整窗收
  ck("M 锚窗核验失败整窗收", /chrome\.windows\.remove\(opened\.id\)/.test(SRC) &&
    /chrome\.windows\.remove\(win\.id\)/.test(SRC));

  console.log(`\nuse-and-close-check: ${pass} pass, ${failn} fail`);
  process.exit(failn ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
