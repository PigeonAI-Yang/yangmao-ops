// 收尾链路 harness（CTO 12-13 三次评审裁,不能只测页内函数）:
// 从真实 background.js 提取 shortFailurePageState→execute 之间的完整
// 函数区(shortFailurePageState/shortCleanupDeadline/closeEmptyShortFailure/
// closeoutShortTab),在 vm 沙箱用桩 chrome/ledger 驱动两条收尾路——
// 已落库 unknown 回收路与无意图未提交关闭路。r41 缺陷形态:finally
// 读 try 内 const 的 expected 必死 ReferenceError,关页函数从未执行,
// 此 harness 断言 closeEmptyShortFailure 的页内核验真实跑过。
const fs = require("fs");
const vm = require("vm");

const SRC_PATH = process.argv[2] || require("path").join(__dirname, "..", "browser-extension", "background.js");
const src = fs.readFileSync(SRC_PATH, "utf8");
const start = src.indexOf("function shortFailurePageState(");
const end = src.indexOf("async function execute(message,workbench");
if (start < 0 || end < 0) { console.error("extract failed"); process.exit(1); }
const span = src.slice(start, end);

// 接线断言:finally 必须传 closeoutAccount,且 closeoutAccount 在 execute
// 顶层声明、try 内赋值。
const wiring = {
  finally_passes_closeoutAccount: src.includes("possibleDraftEdit,account:closeoutAccount"),
  hoisted_decl: /let closeoutAccount=null;/.test(src),
  assigned_in_try: src.includes("closeoutAccount=params.account||null;"),
  no_expected_in_finally: !/closeoutShortTab\(tabLedger,tab,job,\{intent,durableTerminal,outcomeState,\s*possibleDraftEdit,account:expected/.test(src),
  confirmed_close_failure_releases_ownership: /if\(!closed&&tabLedger\)await closeoutShortTab\(tabLedger,tab,job,\{intent:true,durableTerminal:true,outcomeState:"confirmed"/.test(src),
};

function makeEl(text) {
  return { getClientRects: () => [{}], closest: () => null, querySelector: () => null,
    matches: () => false, value: text || "", textContent: text || "", files: [], contains: () => false };
}

// scene: {href, editors, modals} 描述页内 DOM
function makeWorld(scene) {
  const probe = { invoked: 0 };
  const document = {
    readyState: "complete",
    querySelectorAll: sel => {
      if (sel.includes("tweetTextarea_0")) return scene.editors || [];
      if (sel.includes('input[type="file"]')) return [];
      if (sel.includes("alertdialog")) return scene.modals || [];
      if (sel.includes("attachments")) return [];
      return [];
    },
  };
  const chrome = {
    scripting: { executeScript: async ({ target, func, args }) => {
      probe.invoked++;
      const docId = target.documentIds ? target.documentIds[0] : "doc1";
      return [{ documentId: docId, frameId: 0, result: func(...args) }];
    }},
    tabs: { get: async () => { throw new Error("No tab with id"); } },
  };
  const sandbox = {
    chrome, console, Date, Number, Object, String, JSON, Math, Boolean,
    Promise, Map, Set, Array, Error, RegExp, setTimeout, clearTimeout,
    document, location: { href: scene.href },
    runInjection: async p => await p,
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(span + "\n;globalThis.__api={closeoutShortTab,closeEmptyShortFailure,shortFailurePageState};", sandbox);
  return { api: sandbox.__api, probe, sandbox };
}

function makeLedger(tabUrl) {
  const calls = { retain: [], unregister: 0, release: 0, closeOwned: 0 };
  const tab = { id: 7, url: tabUrl, windowId: 3, pinned: false, incognito: false };
  return {
    calls, tab,
    verifyMine: async () => ({ mine: true, entry: { lane: "short", key: "42", document_id: "doc1" }, tab }),
    release: async () => { calls.release++; },
    retain: async (id, reason, cls) => { calls.retain.push({ reason, cls }); },
    unregister: async () => { calls.unregister++; },
    closeOwned: async () => { calls.closeOwned++; return { closed: true }; },
  };
}

const results = [];
async function check(name, fn) {
  try { results.push({ name, pass: (await fn()) === true }); }
  catch (e) { results.push({ name, pass: false, error: String(e && e.message || e) }); }
}

(async () => {
  const PROFILE = "https://x.com/ymtuanlive";

  // C1 已落库 unknown 回收路(冤案单主路径):profile 干净页,账号供应正常
  // → 页内核验真实执行、closeOwned 调用、unregister 收尾。
  await check("C1_durable_unknown_profile_close_runs", async () => {
    const w = makeWorld({ href: PROFILE, editors: [], modals: [] });
    const l = makeLedger(PROFILE);
    const out = await w.api.closeoutShortTab(l, l.tab, { id: 42 }, {
      intent: true, durableTerminal: true, outcomeState: "unknown",
      possibleDraftEdit: false, account: "@ymtuanlive" });
    return out.disposition === "closeout_recyclable" && out.closed.closed === true
      && w.probe.invoked >= 1 && l.calls.closeOwned === 1 && l.calls.unregister === 1;
  });

  // C2 无意图未提交关闭路(CTO 点名的第二条死路)
  await check("C2_not_submitted_close_runs", async () => {
    const w = makeWorld({ href: "https://x.com/home", editors: [], modals: [] });
    const l = makeLedger("https://x.com/home");
    const out = await w.api.closeoutShortTab(l, l.tab, { id: 42 }, {
      intent: false, durableTerminal: false, outcomeState: "not_submitted",
      possibleDraftEdit: false, account: "@ymtuanlive" });
    return out.disposition === "closeout_plain" && w.probe.invoked >= 1;
  });

  // C3 reuse_tab 保留 continuation,绝不关
  await check("C3_reuse_tab_retained", async () => {
    const w = makeWorld({ href: "https://x.com/home", editors: [], modals: [] });
    const l = makeLedger("https://x.com/home");
    const out = await w.api.closeoutShortTab(l, l.tab, { id: 42, reuse_tab: { tab_id: 7 } }, {
      intent: false, durableTerminal: false, outcomeState: "not_submitted",
      possibleDraftEdit: false, account: "@ymtuanlive" });
    return out.disposition === "retain_continuation" && l.calls.closeOwned === 0;
  });

  // C4 未落库 unknown(写账失败)照旧留证据,回收不发生
  await check("C4_non_durable_unknown_retained", async () => {
    const w = makeWorld({ href: PROFILE, editors: [], modals: [] });
    const l = makeLedger(PROFILE);
    const out = await w.api.closeoutShortTab(l, l.tab, { id: 42 }, {
      intent: true, durableTerminal: false, outcomeState: "unknown",
      possibleDraftEdit: false, account: "@ymtuanlive" });
    return out.disposition === "retain" && out.reason === "short_unknown" && l.calls.closeOwned === 0;
  });

  // C5 账号缺失(异常早退)保守处理:profile 宽松面失效,页内核验
  // 返回 uncertain,关闭被拒,留 short_unknown_close_unconfirmed
  await check("C5_missing_account_conservative", async () => {
    const w = makeWorld({ href: PROFILE, editors: [], modals: [] });
    const l = makeLedger(PROFILE);
    const out = await w.api.closeoutShortTab(l, l.tab, { id: 42 }, {
      intent: true, durableTerminal: true, outcomeState: "unknown",
      possibleDraftEdit: false, account: null });
    return out.disposition === "closeout_recyclable" && out.closed.closed !== true
      && l.calls.closeOwned === 0 && l.calls.retain.some(r => r.reason === "short_unknown_close_unconfirmed");
  });

  // C6 confirmed 只 release
  await check("C6_confirmed_release_only", async () => {
    const w = makeWorld({ href: PROFILE, editors: [], modals: [] });
    const l = makeLedger(PROFILE);
    const out = await w.api.closeoutShortTab(l, l.tab, { id: 42 }, {
      intent: true, durableTerminal: true, outcomeState: "confirmed",
      possibleDraftEdit: false, account: "@ymtuanlive" });
    return out.disposition === "release_confirmed" && l.calls.release === 1 && l.calls.closeOwned === 0;
  });

  await check("C6b_confirmed_close_failure_still_releases_ownership", async () => {
    const w = makeWorld({ href: PROFILE, editors: [], modals: [] });
    const l = makeLedger(PROFILE);
    const out = await w.api.closeoutShortTab(l, l.tab, { id: 42 }, {
      intent: true, durableTerminal: true, outcomeState: "confirmed",
      possibleDraftEdit: false, account: "@ymtuanlive" });
    return out.disposition === "release_confirmed" && l.calls.release === 1 && l.calls.closeOwned === 0;
  });

  await check("C8_profile_post_not_verified_uses_actual_url_document_and_draft_state", async () => {
    // 307 first_finish: unknown/profile_post_not_verified on the account
    // profile page, not on a status page. The status URL arrived later from
    // read_scan_verify; it must not be invented as the page closeout URL.
    const URL307 = "https://x.com/ymtuanlive";
    const w = makeWorld({ href: URL307, editors: [], modals: [] });
    const l = makeLedger(URL307);
    l.verifyMine = async () => ({ mine: true,
      entry: { lane: "short", key: "307", document_id: "doc307" }, tab: l.tab });
    const out = await w.api.closeoutShortTab(l, l.tab, { id: 307 }, {
      intent: true, durableTerminal: true, outcomeState: "unknown",
      possibleDraftEdit: false, account: "@ymtuanlive" });
    return out.disposition === "closeout_recyclable" && out.closed.closed === true
      && w.probe.invoked >= 1 && l.calls.closeOwned === 1 && l.calls.unregister === 1;
  });

  await check("C9_uncertain_draft_never_released_or_closed", async () => {
    const w = makeWorld({ href: "https://x.com/home", editors: [makeEl("用户写了字")], modals: [] });
    const l = makeLedger("https://x.com/home");
    const out = await w.api.closeoutShortTab(l, l.tab, { id: 298 }, {
      intent: true, durableTerminal: true, outcomeState: "unknown",
      possibleDraftEdit: true, account: "@ymtuanlive" });
    return out.closed?.closed !== true && l.calls.closeOwned === 0
      && l.calls.retain.some(r => r.reason === "short_unknown_close_unconfirmed");
  });

  // C7 脏页(home 有撰写内容)即便落库 unknown 也不关——草稿保护贯穿收尾路
  await check("C7_dirty_page_never_closed", async () => {
    const w = makeWorld({ href: "https://x.com/home", editors: [makeEl("用户写了字")], modals: [] });
    const l = makeLedger("https://x.com/home");
    const out = await w.api.closeoutShortTab(l, l.tab, { id: 42 }, {
      intent: true, durableTerminal: true, outcomeState: "unknown",
      possibleDraftEdit: false, account: "@ymtuanlive" });
    return out.closed && out.closed.closed !== true && l.calls.closeOwned === 0;
  });

  for (const [k, v] of Object.entries(wiring)) check("wiring_" + k, async () => v === true);

  let pass = 0;
  for (const r of results) {
    console.log((r.pass ? "PASS" : "FAIL") + " " + r.name + (r.pass ? "" : " " + (r.error || "assertion failed")));
    if (r.pass) pass++;
  }
  console.log(pass + "/" + results.length);
  process.exit(pass === results.length ? 0 : 1);
})();
