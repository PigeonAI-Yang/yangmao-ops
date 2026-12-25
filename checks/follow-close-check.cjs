// follow 降级车道财产关闭单元验证（12-26 站长死标准配套）。
// 静态+沙箱双验证：finishFollowTab 内 finishAuto 失败后的降级关闭逻辑。
const fs = require("fs");
const vm = require("vm");
const path = require("path");

const SRC = fs.readFileSync(path.join(__dirname, "..", "browser-extension", "relationship-follow.js"), "utf8");
let pass = 0, failn = 0;
function ck(name, cond, extra) {
  if (cond) pass++;
  else { failn++; console.log("FAIL", name, extra || ""); }
}

// 提取 finishFollowTab 函数
function extractFn(src, signature) {
  const start = src.indexOf(signature);
  if (start < 0) throw Error("signature not found");
  let depth = 0, i = src.indexOf("{", start);
  for (let j = i; j < src.length; j++) {
    if (src[j] === "{") depth++;
    else if (src[j] === "}") { depth--; if (!depth) return src.slice(start, j + 1); }
  }
  throw Error("unbalanced");
}

(async () => {
  const fnSrc = extractFn(SRC, "async function finishFollowTab");

  function makeWorld({ live, auditRows, finishAutoResult }) {
    const removed = [];
    const unregistered = [];
    const ledger = {
      release: async () => {},
      finishAuto: async () => finishAutoResult,
      audit: async () => ({ audited_at: "t", rows: auditRows, receipts: [] }),
      unregister: async (id) => { unregistered.push(id); },
      verifyMine: async () => ({ mine: false, reason: "url_drifted" }),
      retain: async () => {},
      closeOwned: async () => ({ closed: false, reason: "x" }),
      noteSelfActivation: () => () => {},
    };
    const chrome = {
      tabs: {
        get: async (id) => { if (!live) throw Error("No tab with id"); return { ...live, id }; },
        remove: async (id) => { removed.push(id); },
        query: async () => [],
        update: async () => {},
      },
      storage: { session: { remove: async () => {}, set: async () => {}, get: async () => ({}) } },
    };
    const sandbox = {
      chrome, stops: new Map(), waiting: async () => {}, saveFollowTab: async () => {}, console,
    };
    sandbox.globalThis = sandbox;
    vm.createContext(sandbox);
    const fn = vm.runInContext("(" + fnSrc + ")", sandbox);
    return { fn, removed, unregistered, ledger };
  }

  function makeHandle(tabId, windowId) {
    return {
      lane: "x-follow", caseKey: "2026-12-26:1",
      binding: { tab_id: tabId, window_id: windowId, profile_url: "https://x.com/target",
        document_id: "abc-doc", ledger_opened_at: "t", managed: true },
      referenced: false, ledger: null, key: "ym_follow:2026-12-26:1",
    };
  }

  async function runCase(name, { live, auditRows, finishAutoResult, expectRemoved }) {
    const { fn, removed, unregistered, ledger } = makeWorld({ live, auditRows, finishAutoResult });
    const h = makeHandle(55, 100);
    h.ledger = ledger;
    const cleanup = await fn(h, true, "relationship_readback_confirmed");
    ck(name + " removed=" + expectRemoved, (removed.length > 0) === expectRemoved,
      JSON.stringify({ removed, cleanup }));
    return { removed, unregistered, cleanup };
  }

  // A. finishAuto url_changed（X SPA 漂移）+ lane 财产齐备 → 降级关
  await runCase("A 漂移降级关", {
    live: { windowId: 100, url: "https://x.com/target", incognito: false, pinned: false },
    auditRows: [{ tab_id: 55, lane: "x-follow", key: "2026-12-26:1", operator_seen: false }],
    finishAutoResult: { closed: false, reason: "url_changed" },
    expectRemoved: true,
  });

  // B. operator_seen=true → 坚决不关
  await runCase("B operator_seen 不交", {
    live: { windowId: 100, url: "https://x.com/target", incognito: false, pinned: false },
    auditRows: [{ tab_id: 55, lane: "x-follow", key: "2026-12-26:1", operator_seen: true }],
    finishAutoResult: { closed: false, reason: "url_changed" },
    expectRemoved: false,
  });

  // C. 出车道窗 → 坚决不关
  await runCase("C 出窗不交", {
    live: { windowId: 999, url: "https://x.com/target", incognito: false, pinned: false },
    auditRows: [{ tab_id: 55, lane: "x-follow", key: "2026-12-26:1", operator_seen: false }],
    finishAutoResult: { closed: false, reason: "url_changed" },
    expectRemoved: false,
  });

  // D. 外站 → 坚决不关
  await runCase("D 外站不交", {
    live: { windowId: 100, url: "https://evil.example.com/", incognito: false, pinned: false },
    auditRows: [{ tab_id: 55, lane: "x-follow", key: "2026-12-26:1", operator_seen: false }],
    finishAutoResult: { closed: false, reason: "url_changed" },
    expectRemoved: false,
  });

  // E. 台账无登记（audit 无此行）→ 坚决不关
  await runCase("E 无登记不交", {
    live: { windowId: 100, url: "https://x.com/target", incognito: false, pinned: false },
    auditRows: [],
    finishAutoResult: { closed: false, reason: "url_changed" },
    expectRemoved: false,
  });

  // F. finishAuto 正常关闭 → 不走降级（无 remove 调用,finishAuto 内部已关）
  await runCase("F 严核验正常关", {
    live: { windowId: 100, url: "https://x.com/target", incognito: false, pinned: false },
    auditRows: [{ tab_id: 55, lane: "x-follow", key: "2026-12-26:1", operator_seen: false }],
    finishAutoResult: { closed: true, reason: "closed_and_absent" },
    expectRemoved: false,
  });

  // G. pinned → 坚决不关
  await runCase("G pinned 不交", {
    live: { windowId: 100, url: "https://x.com/target", incognito: false, pinned: true },
    auditRows: [{ tab_id: 55, lane: "x-follow", key: "2026-12-26:1", operator_seen: false }],
    finishAutoResult: { closed: false, reason: "url_changed" },
    expectRemoved: false,
  });

  // H. 他单 key → 坚决不关
  await runCase("H 他单不交", {
    live: { windowId: 100, url: "https://x.com/target", incognito: false, pinned: false },
    auditRows: [{ tab_id: 55, lane: "x-follow", key: "2026-12-26:OTHER", operator_seen: false }],
    finishAutoResult: { closed: false, reason: "url_changed" },
    expectRemoved: false,
  });

  // I. ownership_changed（operator_seen 在 finishAuto 内部已判）→ 不走降级
  await runCase("I ownership_changed 不降级", {
    live: { windowId: 100, url: "https://x.com/target", incognito: false, pinned: false },
    auditRows: [{ tab_id: 55, lane: "x-follow", key: "2026-12-26:1", operator_seen: false }],
    finishAutoResult: { closed: false, reason: "ownership_changed" },
    expectRemoved: false,
  });

  // J. awaiting_operation (人工两步关注/取关观察后待执行) → 必须保留不关
  {
    let retainedReason = null;
    const { fn, removed, ledger } = makeWorld({
      live: { windowId: 100, url: "https://x.com/target", incognito: false, pinned: false },
      auditRows: [{ tab_id: 55, lane: "x-follow", key: "2026-12-26:1", operator_seen: false }],
      finishAutoResult: { closed: true, reason: "closed_and_absent" },
    });
    ledger.retain = async (_id, r) => { retainedReason = r; };
    const h = makeHandle(55, 100);
    h.ledger = ledger;
    const cleanup = await fn(h, false, "awaiting_operation");
    ck("J awaiting_operation 保留不关", removed.length === 0 && cleanup?.status === "retained" && retainedReason === "awaiting_operation",
      JSON.stringify({ removed, cleanup, retainedReason }));
  }

  // K. result_pending / 普通终态即使传 close=false → 仍强制走关闭(随用随关，零堆积)
  {
    let finishAutoCalled = false;
    const { fn, ledger } = makeWorld({
      live: { windowId: 100, url: "https://x.com/target", incognito: false, pinned: false },
      auditRows: [{ tab_id: 55, lane: "x-follow", key: "2026-12-26:1", operator_seen: false }],
      finishAutoResult: { closed: true, reason: "closed_and_absent" },
    });
    ledger.finishAuto = async () => { finishAutoCalled = true; return { closed: true, reason: "closed_and_absent" }; };
    const h = makeHandle(55, 100);
    h.ledger = ledger;
    const cleanup = await fn(h, false, "result_pending");
    ck("K result_pending 仍走随用随关", finishAutoCalled && cleanup?.status === "closed",
      JSON.stringify({ finishAutoCalled, cleanup }));
  }

  // L. 静态核对：人工关注 observe / 人工取关 night_review 第一步观察后保留原标签供第二步执行
  const NIGHT_SRC = fs.readFileSync(path.join(__dirname, "..", "browser-extension", "night-review.js"), "utf8");
  ck("L1 relationFollowCommand 保留 observe observed",
    SRC.includes('const awaitingManual=message.command==="observe"&&outcome.status==="observed"') &&
    SRC.includes('reason!=="awaiting_operation"'));
  ck("L2 night-review 人工观察保留用 awaiting_operation",
    NIGHT_SRC.includes('why=close?r.status:"awaiting_operation";'));

  console.log(`\nfollow-close-check: ${pass} pass, ${failn} fail`);
  process.exit(failn ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
