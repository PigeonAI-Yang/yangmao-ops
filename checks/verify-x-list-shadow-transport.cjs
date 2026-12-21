// x-list-transport changed-surface harness（影子车道停用后改写）。
// 站长裁定影子自动任务彻底停用：本文件验证 authority 车道独立运行、
// authority 空档时扩展对 x-list-intake-shadow 零调用（无 next/claim/
// finish），窗口纪律与账本语义不受影响；在途影子单的 finish/visibility
// 端点路由（endpointHint）原样保留。
// Chrome APIs are fully scripted fakes; YangmaoLists capture engine stubbed.
const fs = require("fs");
const path = require("path");
const transportSrc = fs.readFileSync(
  path.join(__dirname, "..", "browser-extension", "x-list-transport.js"), "utf8");
const xlistsSrc = fs.readFileSync(
  path.join(__dirname, "..", "browser-extension", "x-lists.js"), "utf8");

globalThis.__ymHarnessJobs = {};
const AUTH = "http://127.0.0.1:8774/api/x-list-intake";
const SHADOW = "http://127.0.0.1:8774/api/x-list-intake-shadow";

let pass = 0, fail = 0;
const results = [];
function check(name, cond, extra) {
  if (cond) { pass++; results.push(`PASS ${name}`); }
  else { fail++; results.push(`FAIL ${name}${extra ? " :: " + extra : ""}`); }
}

// ---------- shared chrome/server fake ----------
// claimAuth/claimShadow 可选：提供时 claim 直接返回该值（用于拒收场景）。
function makeWorld({ nextAuth, nextShadow, claimAuth, claimShadow }) {
  const calls = [];          // {url, action, body}
  const createdWindows = []; // windows.create args
  const tab = { id: 901, incognito: false, pinned: false, windowId: null,
    url: "", pendingUrl: undefined, status: "complete" };
  const win = { id: 77, incognito: false, tabs: [] };
  let navigated = false;

  const server = (url, action, body) => {
    if (action === "next") {
      const job = url === AUTH ? nextAuth.shift() : nextShadow.shift();
      return { ok: true, job: job || null };
    }
    if (action === "claim") {
      if (url === AUTH && claimAuth !== undefined) return { ok: true, job: claimAuth };
      if (url === SHADOW && claimShadow !== undefined) return { ok: true, job: claimShadow };
      // echo the job the poll cycle claimed; server ties lease to id
      const job = globalThis.__ymHarnessJobs[body.id];
      return { ok: true, job };
    }
    if (action === "finish") {
      return { ok: true, receipt: { file: `${body.id}-capture.json`,
        source_sha256: "a".repeat(64), stop_scope: null, stop: null } };
    }
    return { ok: true };
  };


  globalThis.chrome = {
    system: { display: { getInfo: async () => ([
      { bounds: { left: 0, top: 0, width: 1920, height: 1080 } },
      { bounds: { left: 1920, top: 0, width: 1720, height: 1440 } },
    ]) } },
    windows: {
      create: async (args) => {
        createdWindows.push(args);
        win.tabs.length = 0;
        win.left = args.left; win.top = args.top;
        win.width = args.width; win.height = args.height; win.state = args.state || "normal";
        tab.windowId = win.id;
        tab.url = args.url;
        tab.pendingUrl = undefined;
        win.tabs.push({ ...tab });
        return win;
      },
      get: async (id) => (id === win.id ? { ...win } : null),
    },
    tabs: {
      query: async () => win.tabs.map(t => ({ ...t })),
      get: async (id) => {
        if (id !== tab.id) throw new Error("unknown tab");
        // after navigation the document is the list page
        return { ...tab, windowId: win.id,
          url: navigated ? "https://x.com/i/lists/123456" : tab.url,
          pendingUrl: undefined, status: "complete" };
      },
      update: async (id, { url }) => { navigated = true; tab.url = url; return { ...tab }; },
    },
    scripting: {
      executeScript: async ({ target, func, args }) => {
        const body = String(func);
        const documentId = target.documentIds ? target.documentIds[0] : "doc-1";
        if (body.includes("document.visibilityState")) {
          return [{ frameId: 0, documentId, result: "visible", error: null }];
        }
        if (body.includes("location.href===url")) {
          return [{ frameId: 0, documentId, result: true, error: null }];
        }
        if (func === world.inspect) {
          return [{ frameId: 0, documentId, result: { proofReady: true }, error: null }];
        }
        // scroll/evalIn capture helpers: benign pass-through
        return [{ frameId: 0, documentId, result: { pass: true }, error: null }];
      },
    },
  };

  globalThis.fetch = async (url, init) => {
    const body = JSON.parse(init.body);
    calls.push({ url, action: body.action, body });
    return { ok: true, status: 200, json: async () => server(url, body.action, body) };
  };

  const world = {
    calls, createdWindows,
    inspect: function harnessInspect() { throw new Error("never runs in page"); },
  };
  return world;
}

function makeLedger() {
  const events=[];
  const wrap=name=>async(...a)=>{events.push(name);return true;};
  return {
    events,reserveList:wrap("reserveList"),registerListWindow:wrap("registerListWindow"),
    attachList:wrap("attachList"),use:wrap("use"),annotate:wrap("annotate"),
    issueList:wrap("issueList"),release:wrap("release"),settleList:wrap("settleList"),
    closeReceivedList:async()=>{events.push("closeReceivedList");return {closed:true};},
    closeOwned:async()=>{events.push("closeOwned");return {closed:true};},
    listOpeningFailed:wrap("listOpeningFailed"),
    settleListBeforeClaim:async()=>({held:[]}),retain:wrap("retain"),
  };
}

function makeRealLedger() {
  delete globalThis.YangmaoTabLedger;
  const savedChrome=globalThis.chrome;
  const ledgerSrc=fs.readFileSync(
    path.join(__dirname,"..","browser-extension","tab-ledger.js"),"utf8");
  globalThis.chrome={...savedChrome,
    tabs:{...savedChrome.tabs,onActivated:{addListener:()=>{}}},
    windows:{...savedChrome.windows,onFocusChanged:{addListener:()=>{}}},
    storage:{local:{get:async k=>{const s=globalThis.__ledgerStore||{};return typeof k==="string"?{[k]:s[k]}:{...s};},
      set:async o=>{globalThis.__ledgerStore={...(globalThis.__ledgerStore||{}),...o};},
      remove:async k=>{const s={...(globalThis.__ledgerStore||{})};delete s[k];globalThis.__ledgerStore=s;}},
      session:{get:async()=>({}),set:async()=>{},remove:async()=>{}}},
  };
  eval(ledgerSrc);
  globalThis.chrome=savedChrome;
  const g=globalThis.YangmaoTabLedger;
  return {api:g,snapshot:async()=>{await new Promise(r=>setTimeout(r,0));const raw=await chrome.storage.local.get("ym_tab_ledger");const s=(raw&&raw["ym_tab_ledger"])||{};return typeof s==="object"?s:{};}};
}
function makeJob(id, shift) {
  const intId = typeof id === "number" ? id : Math.abs([...String(id)].reduce((h,c)=>h*31+c.charCodeAt(0)|0,7)) % 100000 + 100;
  const deadline = new Date(Date.now() + 3600e3).toISOString();
  const job = {
    id: intId, lease: "lease-" + id, deadline,
    packet: {
      readonly: true, account: "@ymtuanlive",
      list_id: "123456", list_url: "https://x.com/i/lists/123456",
      window: { date: "2026-12-12", start: "2026-12-11T23:30:00Z", end: deadline,
        shift: shift || "morning", previous_receipt: null, history_gaps_before_read: [] },
      shift: shift || "morning",
    },
  };
  globalThis.__ymHarnessJobs[intId] = JSON.parse(JSON.stringify(job));
  return job;
}

function loadTransport() {
  // fresh module evaluation each scenario
  delete globalThis.YangmaoListTransport;
  eval(transportSrc);
  return globalThis.YangmaoListTransport;
}

function stubCaptureEngine() {
  globalThis.YangmaoLists = {
    run: async (args, helpers) => {
      await helpers.navigate(args.tabId, args.packet.list_url);
      return {
        count: 3,
        boundary: { stop_reason: "coverage_window_met", network_stop_evidence: null },
        window: args.packet.window,
      };
    },
  };
}

function makeLane(t, ledger, world) {
  return t.create({ engine: () => "chrome", pairingToken: async () => "tok", stops: new Map(),
    inspect: world.inspect, waiting: async () => {}, reloading: () => {}, tabLedger: ledger });
}

(async () => {
  // ---- S1: authoritative job exists -> claimed and finished on authority lane ----
  {
    const world = makeWorld({ nextAuth: [makeJob("auth-1")], nextShadow: [makeJob("shad-s1")] });
    stubCaptureEngine();
    const t = loadTransport();
    const lane = makeLane(t, makeLedger(), world);
    try { await lane.poll(); } catch(e) { results.push("POLLERR "+String(e&&e.stack||e).slice(0,300)); }
    const shadowCalls = world.calls.filter(c => c.url === SHADOW);
    const authNext = world.calls.filter(c => c.url === AUTH && c.action === "next");
    const authClaim = world.calls.filter(c => c.url === AUTH && c.action === "claim");
    const finishCalls = world.calls.filter(c => c.action === "finish");
    check("S1.authoritative-next-polled", authNext.length === 1);
    check("S1.shadow-never-called", shadowCalls.length === 0, JSON.stringify(shadowCalls));
    check("S1.authority-claim", authClaim.length === 1);
    check("S1.finish-to-authoritative", finishCalls.length === 1 && finishCalls[0].url === AUTH,
      finishCalls.map(c => c.url).join(","));
    check("S1.capture-outcome", finishCalls[0] && finishCalls[0].body.outcome === "capture");
  }

  // ---- S2: authoritative empty -> shadow endpoint never contacted at all ----
  // 影子停用核心回归：即使影子队列有可办单，扩展也不得向
  // x-list-intake-shadow 发出任何 next/claim/finish。
  {
    const world = makeWorld({ nextAuth: [null], nextShadow: [makeJob("shad-2","midday"),makeJob("shad-2b","evening")] });
    stubCaptureEngine();
    const t = loadTransport();
    const lane = makeLane(t, makeLedger(), world);
    try { await lane.poll(); } catch(e) { results.push("POLLERR "+String(e&&e.stack||e).slice(0,300)); }
    const shadowCalls = world.calls.filter(c => c.url === SHADOW);
    const authActions = world.calls.filter(c => c.url === AUTH).map(c => c.action);
    const diag = lane.diagnostics();
    check("S2.authoritative-next-only", authActions.length === 1 && authActions[0] === "next",
      authActions.join(","));
    check("S2.shadow-zero-calls", shadowCalls.length === 0, JSON.stringify(shadowCalls));
    check("S2.no-claim-anywhere", !world.calls.some(c => c.action === "claim"));
    check("S2.no-window-created", world.createdWindows.length === 0);
    check("S2.next_empty-diagnosed", diag.last && diag.last.result === "next_empty",
      JSON.stringify(diag.last));
  }

  // ---- S3: claim rejected -> no run, diagnostics claim_not_accepted ----
  {
    const world = makeWorld({ nextAuth: [makeJob("auth-rej")], nextShadow: [makeJob("shad-3")] , claimAuth: null});
    stubCaptureEngine();
    const t = loadTransport();
    const lane = makeLane(t, makeLedger(), world);
    try { await lane.poll(); } catch(e) { results.push("POLLERR "+String(e&&e.stack||e).slice(0,300)); }
    const diag = lane.diagnostics();
    check("S3.no-finish", !world.calls.some(c => c.action === "finish"));
    check("S3.no-window", world.createdWindows.length === 0);
    check("S3.shadow-zero-calls", world.calls.filter(c => c.url === SHADOW).length === 0);
    check("S3.claim_not_accepted", diag.last && diag.last.result === "claim_not_accepted",
      JSON.stringify(diag.last));
  }

  // ---- L1: real transport + real ledger: reservation binds lease at creation. ----
  {
    const realJob1=makeJob("auth-real-1","morning");
    const world=makeWorld({nextAuth:[realJob1,makeJob("auth-real-2","midday")],nextShadow:[makeJob("shad-real")]});
    globalThis.__ledgerStore={};
    globalThis.chrome.storage={local:{get:async k=>{const s=globalThis.__ledgerStore||{};return typeof k==="string"?{[k]:s[k]}:{...s};},
      set:async o=>{globalThis.__ledgerStore={...(globalThis.__ledgerStore||{}),...o};},
      remove:async k=>{const s={...(globalThis.__ledgerStore||{})};delete s[k];globalThis.__ledgerStore=s;}},
      session:{get:async()=>({}),set:async()=>{},remove:async()=>{}}};
    globalThis.chrome.windows.getAll=async()=>[];
    stubCaptureEngine();
    const t=loadTransport();
    const ledger=makeRealLedger();
    const lane=makeLane(t,ledger.api,world);
    try{await lane.poll();}catch(e){results.push("L1POLLERR "+String(e&&e.stack||e).slice(0,300));}
    const before=await ledger.snapshot();
    const reservation=Object.values(before).find(e=>e.lane==="x-list");
    check("L1.reservation_bound_during_poll",Boolean(reservation&&reservation.list?.claimLease==="lease-auth-real-1"&&reservation.list.claimId===String(realJob1.id)));
    check("L1.family-authority",reservation&&reservation.list?.family==="authority",JSON.stringify(reservation&&reservation.list));
    const recentCalls=JSON.stringify(world.calls.slice(-1));
    check("L1.no_full_lease_disclosed_outside_paired_call",!recentCalls.includes("\"detail\"")&&!recentCalls.includes("\"report\""));
    check("L1.shadow-zero-calls",world.calls.filter(c=>c.url===SHADOW).length===0);
  }

  // ---- S4: window discipline: normal state, corner slot inside union ----
  {
    const world = makeWorld({ nextAuth: [makeJob("auth-geo")], nextShadow: [makeJob("shad-geo")] });
    stubCaptureEngine();
    const t = loadTransport();
    const lane = makeLane(t, makeLedger(), world);
    try { await lane.poll(); } catch(e) { results.push("POLLERR "+String(e&&e.stack||e).slice(0,300)); }
    const w = world.createdWindows[0];
    // per-display-center rule: mock lacks isPrimary so first display wins; slot0=右下角 800x1000
    // r29 修订：屏外被 chrome.windows 硬拒（"50% within visible screen space"），
    // 合法位置钳回完全可见——断言完全落在并集内且不重叠角落才是正确纪律。
    check("S4.create-state-normal", w && w.state === "normal", w && w.state);
    check("S4.corner-slot0-left", w && w.left === 1096, w && String(w.left));
    check("S4.corner-slot0-top", w && w.top === 16, w && String(w.top));
    check("S4.inside-union", w && w.left + w.width <= 3640 && w.top + w.height <= 1440,
      w && `${w.left}+${w.width} ${w.top}+${w.height}`);
    check("S4.not-focused", w && w.focused === false);
    check("S4.not-incognito", w && w.incognito === false);
    check("S4.explicit-size", w && w.width === 800 && w.height === 1000, w && `${w.width}x${w.height}`);
  }

  // ---- S5: geometry fallback when display info unavailable ----
  {
    const world = makeWorld({ nextAuth: [makeJob("auth-geo2")], nextShadow: [] });
    globalThis.chrome.system.display.getInfo = async () => { throw new Error("no display api"); };
    stubCaptureEngine();
    const t = loadTransport();
    const lane = makeLane(t, makeLedger(), world);
    try { await lane.poll(); } catch(e) { results.push("POLLERR "+String(e&&e.stack||e).slice(0,300)); }
    const w = world.createdWindows[0];
    check("S5.fallback-left", w && w.left === 1096 && w.top === 16, w && `${w.left},${w.top}`);
  }

  // ---- S6: artifact shift echo in x-lists.js capture output ----
  {
    const echoIdx = xlistsSrc.indexOf('shift:win.shift||"morning"');
    const artifactIdx = xlistsSrc.indexOf("morning:{");
    check("S6.shift-echo-present", echoIdx > 0 && artifactIdx > echoIdx);
    check("S6.win-shift-source", /const win=packet\.window\|\|\{\}/.test(xlistsSrc));
  }

  // ---- S7: empty everywhere -> no claim/finish/window, shadow untouched ----
  {
    const world = makeWorld({ nextAuth: [null], nextShadow: [null] });
    stubCaptureEngine();
    const t = loadTransport();
    const lane = makeLane(t, makeLedger(), world);
    try { await lane.poll(); } catch(e) { results.push("POLLERR "+String(e&&e.stack||e).slice(0,300)); }
    check("S7.no-claim", !world.calls.some(c => c.action === "claim"));
    check("S7.no-window-created", world.createdWindows.length === 0);
    check("S7.shadow-zero-calls", world.calls.filter(c => c.url === SHADOW).length === 0);
  }

  // ---- S8: real L-shaped monitor layout regression (production shadow job4/5/6/7) ----
  {
    // production machine layout 2026-12-12: primary 0,0-3440,1440; secondary 653,1440-2573,2520.
    // union bbox bottom-right (3416,2456) is inside NO monitor — r29 failed here.
    // note: S5 left a permanent throwing override on the SAME chrome object; restore a real one first.
    const world = makeWorld({ nextAuth: [makeJob("auth-lshape","midday")], nextShadow: [] });
    globalThis.chrome.system.display.getInfo = async () => ([
      { bounds: { left: 0, top: 0, width: 3440, height: 1440 }, isPrimary: true },
      { bounds: { left: 653, top: 1440, width: 1920, height: 1080 }, isPrimary: false },
    ]);
    stubCaptureEngine();
    const t = loadTransport();
    const lane = makeLane(t, makeLedger(), world);
    try { await lane.poll(); } catch(e) { results.push("POLLERR "+String(e&&e.stack||e).slice(0,300)); }
    const w = world.createdWindows[0];
    // secondary-first ordering: slot0 = secondary bottom-right corner 800x1000
    check("S8.lshape-slot0-left", w && w.left === 653 + 1920 - 800 - 24, w && String(w.left));
    check("S8.lshape-slot0-top", w && w.top === 1440 + 1080 - 1000 - 64, w && String(w.top));
    // window must be fully inside secondary monitor rect
    check("S8.inside-secondary", w && w.left >= 653 && w.top >= 1440 && w.left + w.width <= 2573 && w.top + w.height <= 2520,
      w && `${w.left},${w.top},${w.width},${w.height}`);
    // must NOT be the old union-corner position that failed in production
    check("S8.not-union-corner", w && !(w.left === 3416 && w.top === 2456));
  }

  // ---- D1: settle held short-circuits before next; diagnostics report settle_held ----
  // item 373: a held ledger entry must stop the poll before next/claim and the
  // short-circuit reason must surface through diagnostics() for telemetry.
  {
    const world = makeWorld({ nextAuth: [makeJob("auth-held")], nextShadow: [makeJob("shad-held")] });
    stubCaptureEngine();
    const t = loadTransport();
    const ledger = makeLedger();
    ledger.settleListBeforeClaim = async () => ({held:[
      {tab_id:47,window_id:9,key:"47",reason:"list_capture_unrecorded",why:"authority_terminal_unconfirmed"},
      {tab_id:48,window_id:9,key:"48",reason:"list_window_opening",why:"active_references"},
    ]});
    const lane = makeLane(t, ledger, world);
    try { await lane.poll(); } catch(e) { results.push("D1POLLERR "+String(e&&e.stack||e).slice(0,300)); }
    const diag = lane.diagnostics();
    check("D1.settle_held_reported", diag.last && diag.last.result === "settle_held", JSON.stringify(diag.last));
    check("D1.held_details_present", Array.isArray(diag.last?.held_details) && diag.last.held_details.length === 2 &&
      diag.last.held_details[0].why === "authority_terminal_unconfirmed" &&
      diag.last.held_details[1].why === "active_references", JSON.stringify(diag.last?.held_details));
    check("D1.held_count", diag.held === 2, String(diag.held));
    check("D1.calls_counted", diag.calls === 1, String(diag.calls));
    check("D1.next_not_called", world.calls.filter(c => c.action === "next").length === 0,
      JSON.stringify(world.calls.map(c => c.action)));
    check("D1.no_claim", !world.calls.some(c => c.action === "claim"));
    check("D1.no_window_created", world.createdWindows.length === 0);
    check("D1.shadow-zero-calls", world.calls.filter(c => c.url === SHADOW).length === 0);
  }

  // ---- D2: consecutive polls stay authority-only while authority keeps empty ----
  // 权威空档连续两轮：两轮都不得触碰影子端点（防「下一轮才 fallback」回归）。
  {
    const world = makeWorld({ nextAuth: [null, null], nextShadow: [makeJob("shad-d2")] });
    stubCaptureEngine();
    const t = loadTransport();
    const lane = makeLane(t, makeLedger(), world);
    try { await lane.poll(); await lane.poll(); } catch(e) { results.push("D2POLLERR "+String(e&&e.stack||e).slice(0,300)); }
    check("D2.two-authority-nexts", world.calls.filter(c => c.url === AUTH && c.action === "next").length === 2);
    check("D2.shadow-zero-calls", world.calls.filter(c => c.url === SHADOW).length === 0,
      JSON.stringify(world.calls.filter(c => c.url === SHADOW)));
    check("D2.no-claim", !world.calls.some(c => c.action === "claim"));
  }

  console.log(results.join("\n"));
  if(process.env.DEBUG_FINISH){for(const c of (globalThis.__allCalls||[])) console.log("CALL",c.url,c.action,JSON.stringify(c.body).slice(0,240));}
  console.log(`total: ${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error("harness error:", e); process.exit(2); });
