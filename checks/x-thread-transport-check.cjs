// x_thread managed executor lane regression (issue #256): transport wiring,
// root orchestration consumes prepare_thread_root exactly once per intent,
// unknown outcomes go reconcile-only and never re-post, segments 2-5 bind
// the parent permalink in order. Stateful Chrome+transport mock mimics the
// server ledger; no browser or network needed. The in-page inspector itself
// is covered by other suites — here it is stubbed through the lane's deps
// seam so the tests exercise the lane's own sequencing and one-shot ledger.
const fs = require("fs");
const vm = require("vm");
const path = require("path");

const EXT = path.join(__dirname, "..", "browser-extension");
let pass = 0, fail = 0;
function ck(name, cond, extra) {
  if (cond) pass++;
  else {fail++; console.log("FAIL", name, extra == null ? "" : JSON.stringify(extra).slice(0, 300));}
}

const HEX48 = "a".repeat(48);
const HEX64 = "b".repeat(64);
const DAY = "2026-12-28";
const ROOT_BODY = "首段正文：今天的第一段。";
const SEG2_BODY = "第二段正文：补充细节。";
// 雪片 ID 必须落在 intent 之后、校验余量之内：按当前时刻+60s 生成。
const flake = ms => String((BigInt(ms - 1288834974657) << 22n) | 1n);
const ROOT_PERMALINK = "https://x.com/ymtuanlive/status/" + flake(Date.now() + 60000);
const SEG2_PERMALINK = "https://x.com/ymtuanlive/status/" + flake(Date.now() + 61000);
const OPENS = new Date(Date.now() - 60000).toISOString();
const EXPIRES = new Date(Date.now() + 3600000).toISOString();

function transportMock() {
  const calls = [];
  const state = {nextJobs: [], inspectPublicUrl: null};
  const fetch = async (url, init) => {
    const body = JSON.parse(init.body);
    calls.push(body);
    const reply = obj => ({ok: true, json: async () => obj});
    if (body.action === "next")
      return reply({job: state.nextJobs.length ? state.nextJobs[0] : null});
    if (body.action === "prepare_root")
      return reply({preparation: {
        execution: "prepare_thread_root", day: DAY, task: 900, release_id: 1, revision: 2,
        fingerprint: HEX64, index: 1, parent_url: null, account: "@ymtuanlive",
        body: ROOT_BODY, media: [], opens_at: OPENS, expires_at: EXPIRES,
      }});
    if (body.action === "begin_root")
      return reply({dispatch: {
        execution: "submit_thread_root_once", day: DAY, task: 900, release_id: 1, revision: 2,
        fingerprint: HEX64, index: 1, parent_url: null, account: "@ymtuanlive",
        body: ROOT_BODY, media: [], opens_at: OPENS, expires_at: EXPIRES,
        tab_id: body.observed.tab_id, document_id: body.observed.document_id,
        attempt_id: HEX48, intent_at: new Date().toISOString(),
      }});
    if (body.action === "inspect_root")
      return reply({preparation: {
        execution: "reconcile_thread_root_only", day: DAY, task: 900, release_id: 1, revision: 2,
        fingerprint: HEX64, index: 1, parent_url: null, account: "@ymtuanlive",
        body: ROOT_BODY, media: [], opens_at: OPENS, expires_at: EXPIRES,
        attempt_id: HEX48, intent_at: new Date().toISOString(), public_url: state.inspectPublicUrl,
      }});
    if (body.action === "begin_segment")
      return reply({dispatch: {
        release_id: 1, index: body.index, body: SEG2_BODY,
        parent_url: ROOT_PERMALINK, media: [], attempt_id: HEX48,
        intent_at: new Date().toISOString(), expires_at: EXPIRES,
      }});
    if (body.action === "reconcile_segment") {
      const segCount = 5;
      return reply({releases: [{id: 1, segments: Array.from({length: segCount}, (_, i) => ({
        progress: i + 1 === body.index
          ? {state: "confirmed", attempt_id: body.attempt_id, permalink: body.observation.permalink}
          : {state: "pending"},
      }))}]});
    }
    throw new Error("unexpected transport action " + body.action);
  };
  return {calls, state, fetch};
}

// Chrome mock. executeScript dispatch keys off the argument shapes, which are
// distinct per injected function: inspect(phase,expected), scanPostsInPage(spec),
// seedFn(account,nonce,src), replyTrigger(parentUrl), rootShape(url,scene),
// and the no-arg hydration/document probes.
function chromeMock(scan) {
  const world = {tabs: new Map(), nextTabId: 500, clicks: 0, createdTabs: []};
  const chrome = {
    windows: {
      getAll: async () => [{id: 7, incognito: false, focused: true, tabs: [{id: 1, url: "http://127.0.0.1:8774/"}]}],
    },
    tabs: {
      create: async opts => {
        const tab = {id: world.nextTabId++, windowId: opts.windowId, url: opts.url, active: true, incognito: false, pendingUrl: ""};
        world.tabs.set(tab.id, tab);
        world.createdTabs.push(tab.id);
        return {...tab};
      },
      update: async (id, opts) => {
        const tab = world.tabs.get(id);
        if (!tab) throw new Error("missing tab");
        Object.assign(tab, opts);
        tab.pendingUrl = "";
        return {...tab};
      },
      get: async id => {
        const tab = world.tabs.get(id);
        if (!tab) throw new Error("missing tab");
        return {...tab};
      },
    },
    scripting: {executeScript: async ({target, func, args}) => {
      const a = args || [];
      const docId = (target.documentIds && target.documentIds[0]) || "dddddddddddddddddddddddddddddddd";
      const ret = result => [{frameId: 0, documentId: docId, result}];
      // inspect 相位桩（经 deps 注入，源码含 FAKE_INSPECT 注释）
      if (typeof a[0] === "string" && ["composer", "prepare_text", "upload", "act"].includes(a[0])) {
        const [phase, expected] = a;
        if (phase === "composer") return ret({
          editor: true, ready: true, body: expected.body, textMatches: true,
          attachmentCount: 0, uploadError: false, previewSrc: null, orderedTiles: null,
        });
        if (phase === "prepare_text") return ret({focused: true});
        if (phase === "upload") return ret({imageSent: true});
        if (phase === "act") {world.clicks++; return ret({clicked: true});}
      }
      // scanPostsInPage(spec)
      if (a[0] && typeof a[0] === "object" && typeof a[0].mode === "string") {
        const spec = a[0];
        if (spec.mode === "find_root")
          return ret({permalink: scan.rootVisible ? ROOT_PERMALINK : null, scanned: 5});
        if (spec.mode === "find_reply")
          return ret({permalink: scan.replyVisible ? SEG2_PERMALINK : null, scanned: 5});
        if (spec.mode === "read_post") {
          if (!scan.readConfirmed) return ret({found: false, scanned: 5});
          const isRoot = spec.permalink === ROOT_PERMALINK;
          return ret({
            found: true, permalink: spec.permalink, author: "ymtuanlive",
            body: isRoot ? ROOT_BODY : SEG2_BODY,
            replyContext: !isRoot, replyTo: isRoot ? null : "ymtuanlive",
            imageCount: 0, loadedCount: 0, first: true,
          });
        }
      }
      // rootShape(url, scene) — x-post-forms 的独立形状核验
      if (typeof a[0] === "string" && a[0].startsWith("https://x.com/") && typeof a[1] === "string" &&
          ["compose", "public"].includes(a[1]))
        return ret(true);
      // identityProofInPage(account, null) — 身份证明函数引用注入
      if (typeof a[0] === "string" && a[0].startsWith("@") && a.length === 2 && a[1] === null)
        return ret({verdict: "confirmed", display_name: "羊毛团", portrait: null});
      // seedFn(nonce, account, displayName, portrait)
      if (a.length === 4 && typeof a[0] === "string" && typeof a[1] === "string" && a[1].startsWith("@"))
        return ret({seeded: true});
      // replyTrigger(parentUrl)
      if (typeof a[0] === "string" && a[0].includes("/status/") && a.length === 1)
        return ret({clicked: true});
      // 无参探针：文档探针 () => 1 与水合探针
      const src = String(func).replace(/\s+/g, "");
      if (src === "()=>1") return [{frameId: 0, documentId: "dddddddddddddddddddddddddddddddd", result: 1}];
      return ret({hydrated: true, article: true, href: "https://x.com/x"});
    }},
  };
  return {world, chrome};
}

async function bootLane(scan, transport) {
  const {world, chrome} = chromeMock(scan);
  const sandbox = {
    console, chrome, AbortSignal, URL, Date, Number, String, Boolean, Set, Map, JSON, Math, RegExp, Error,
    Object, Array, Promise, Intl, BigInt, btoa, atob,
    crypto: {randomUUID: () => "uuid-1", subtle: {}},
    fetch: transport.fetch,
    setTimeout, clearTimeout,
    YangmaoIdentityProof: {source: "/*identity*/", inPage: (account, url) => ({})},
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  for (const file of ["desktop-identity.js", "x-post-forms.js", "x-thread-transport.js"])
    vm.runInContext(fs.readFileSync(path.join(EXT, file), "utf8"), sandbox, {filename: file});
  sandbox.__waiting = ms => new Promise(resolve => setTimeout(resolve, Math.min(ms, 5)));
  sandbox.__fakeInspect = eval("(" + "(phase, expected) => ({})" + ")");
  sandbox.__typer = async () => ({textSent: true});
  // 生产同款注入：background.js 的 desktopIdentity 是 YangmaoDesktopIdentity.shared()
  // （只有 fields，没有 workWindow），取窗口走 workWindow 访问器。
  sandbox.__desktopIdentity = sandbox.YangmaoDesktopIdentity.shared();
  const lane = vm.runInContext(`YangmaoXThreadTransport.create({
    engine: () => "chrome", pairingToken: async () => "tok",
    waiting: globalThis.__waiting, reloading: () => false, stops: new Map(),
    inspect: globalThis.__fakeInspect, typeComposerBody: globalThis.__typer,
    tabLedger: null, desktopIdentity: globalThis.__desktopIdentity,
    workWindow: () => globalThis.YangmaoDesktopIdentity.workWindow(),
  })`, sandbox);
  return {world, sandbox, lane};
}

function jobRoot(state) {
  return {day: DAY, task: 900, release_id: 1, account: "@ymtuanlive", publisher: "CEO",
    index: 1, total: 3, state, parent_url: null, body: ROOT_BODY, media: [],
    opens_at: OPENS, expires_at: EXPIRES,
    ...(state === "reconcile" ? {attempt_id: HEX48, intent_at: new Date().toISOString()} : {})};
}

function jobSeg2(state) {
  return {day: DAY, task: 900, release_id: 1, account: "@ymtuanlive", publisher: "CEO",
    index: 2, total: 3, state, parent_url: ROOT_PERMALINK, body: SEG2_BODY, media: [],
    opens_at: OPENS, expires_at: EXPIRES,
    ...(state === "reconcile" ? {attempt_id: HEX48, intent_at: new Date().toISOString()} : {})};
}

(async () => {
  // ── 0. production injection: desktopIdentity=shared() (fields only) must not break workWindow ──
  {
    const transport = transportMock();
    transport.state.nextJobs = [jobRoot("execute")];
    const scan = {rootVisible: true, replyVisible: true, readConfirmed: true};
    const {lane, world, sandbox} = await bootLane(scan, transport);
    const shared = sandbox.YangmaoDesktopIdentity.shared();
    ck("prodwire: shared() exposes fields only (no workWindow)",
       typeof shared.fields === "function" && shared.workWindow === undefined, Object.keys(shared));
    await lane.poll();
    const diag = lane.diagnostics();
    ck("prodwire: work window resolved without TypeError", diag.last_error == null, diag.last_error);
    const tabs = [...world.tabs.values()];
    ck("prodwire: tab opened inside managed work window",
       tabs.length === 1 && tabs[0].windowId === 7, tabs);
    ck("prodwire: root posting reaches confirmed",
       diag.last_result?.status === "confirmed" && diag.last_result?.permalink === ROOT_PERMALINK, diag.last_result);
  }

  // ── 1. executor wiring: root execute consumes prepare→begin→one click→reconcile ──
  {
    const transport = transportMock();
    transport.state.nextJobs = [jobRoot("execute")];
    const scan = {rootVisible: true, replyVisible: true, readConfirmed: true};
    const {lane, world} = await bootLane(scan, transport);
    await lane.poll();
    const actions = transport.calls.map(c => c.action);
    ck("root: polls next first", actions[0] === "next", actions);
    ck("root: prepare_root exactly once", actions.filter(a => a === "prepare_root").length === 1, actions);
    ck("root: begin_root exactly once", actions.filter(a => a === "begin_root").length === 1, actions);
    ck("root: exactly one submit click", world.clicks === 1, {clicks: world.clicks});
    ck("root: reconcile exactly once", actions.filter(a => a === "reconcile_segment").length === 1, actions);
    const rec = transport.calls.find(c => c.action === "reconcile_segment");
    ck("root: reconcile carries permalink+attempt", rec && rec.attempt_id === HEX48 &&
       rec.observation.permalink === ROOT_PERMALINK && rec.observation.parent_url === null, rec);
    ck("root: never touches segment commands", !actions.includes("begin_segment"), actions);
    const result = lane.diagnostics().last_result;
    ck("root: result confirmed", result && result.status === "confirmed" && result.permalink === ROOT_PERMALINK, result);
  }

  // ── 2. unknown outcome → reconcile-only, never re-posts ──
  {
    const transport = transportMock();
    transport.state.nextJobs = [jobRoot("execute")];
    // 候选能发现、公开回读核验不过=未知结果：车道只能如实待核。
    const scan = {rootVisible: true, replyVisible: false, readConfirmed: false};
    const {lane, world} = await bootLane(scan, transport);
    await lane.poll();
    const clicks1 = world.clicks;
    ck("unknown: first pass clicked at most once", clicks1 <= 1, {clicks: clicks1});
    ck("unknown: begin_root at most once ever",
       transport.calls.filter(c => c.action === "begin_root").length <= 1);
    ck("unknown: no reconcile while unverified",
       transport.calls.filter(c => c.action === "reconcile_segment").length === 0);
    const result1 = lane.diagnostics().last_result;
    ck("unknown: honest awaiting outcome", result1 && result1.status === "awaiting_public_readback", result1);
    // 第二圈：服务端对在办意图只给 reconcile——车道绝不重走 prepare/begin/点击。
    transport.state.nextJobs = [jobRoot("reconcile")];
    scan.readConfirmed = true;
    await lane.poll();
    const actions2 = transport.calls.map(c => c.action);
    ck("unknown: reconcile pass uses inspect_root", actions2.includes("inspect_root"), actions2);
    ck("unknown: prepare_root never re-issued",
       transport.calls.filter(c => c.action === "prepare_root").length === 1, actions2);
    ck("unknown: begin_root never re-issued",
       transport.calls.filter(c => c.action === "begin_root").length === 1, actions2);
    ck("unknown: no second click ever", world.clicks === clicks1, {clicks: world.clicks, clicks1});
    ck("unknown: reconcile eventually lands the one intent",
       transport.calls.filter(c => c.action === "reconcile_segment").length === 1, actions2);
  }

  // ── 3. segment 2 execute: binds parent permalink, one click, reconcile ──
  {
    const transport = transportMock();
    transport.state.nextJobs = [jobSeg2("execute")];
    const scan = {rootVisible: true, replyVisible: true, readConfirmed: true};
    const {lane, world} = await bootLane(scan, transport);
    await lane.poll();
    const actions = transport.calls.map(c => c.action);
    ck("seg2: begin_segment exactly once with index 2",
       transport.calls.filter(c => c.action === "begin_segment" && c.index === 2).length === 1, actions);
    ck("seg2: exactly one click", world.clicks === 1, {clicks: world.clicks});
    const rec = transport.calls.find(c => c.action === "reconcile_segment");
    ck("seg2: reconcile binds parent_url",
       rec && rec.index === 2 && rec.observation.parent_url === ROOT_PERMALINK &&
       rec.observation.permalink === SEG2_PERMALINK, rec);
    ck("seg2: no root-form commands", !actions.includes("begin_root") && !actions.includes("prepare_root"), actions);
    const result = lane.diagnostics().last_result;
    ck("seg2: result confirmed", result && result.status === "confirmed" && result.index === 2, result);
  }

  // ── 4. segment 2 reconcile-only: never re-begins, never clicks ──
  {
    const transport = transportMock();
    transport.state.nextJobs = [jobSeg2("reconcile")];
    const scan = {rootVisible: true, replyVisible: true, readConfirmed: true};
    const {lane, world} = await bootLane(scan, transport);
    await lane.poll();
    const actions = transport.calls.map(c => c.action);
    ck("seg2recon: zero clicks", world.clicks === 0, {clicks: world.clicks});
    ck("seg2recon: never re-begins segment", !actions.includes("begin_segment"), actions);
    ck("seg2recon: reconciles once", actions.filter(a => a === "reconcile_segment").length === 1, actions);
  }

  // ── 5. evidence fails verification: honest awaiting, no reconcile, no repost ──
  {
    const transport = transportMock();
    transport.state.nextJobs = [jobSeg2("reconcile")];
    const scan = {rootVisible: false, replyVisible: true, readConfirmed: false};
    const {lane, world} = await bootLane(scan, transport);
    await lane.poll();
    const actions = transport.calls.map(c => c.action);
    ck("seg2wait: zero clicks", world.clicks === 0);
    ck("seg2wait: no reconcile without verification", !actions.includes("reconcile_segment"), actions);
    const result = lane.diagnostics().last_result;
    ck("seg2wait: honest awaiting outcome", result && result.status === "awaiting_public_readback", result);
  }

  // ── 6. invalid jobs refused locally, zero execution side effects ──
  {
    const transport = transportMock();
    const badJob = jobSeg2("execute");
    badJob.parent_url = "https://evil.example.com/status/123";
    transport.state.nextJobs = [badJob];
    const scan = {rootVisible: true, replyVisible: true, readConfirmed: true};
    const {lane, world} = await bootLane(scan, transport);
    await lane.poll();
    ck("badjob: no clicks", world.clicks === 0);
    ck("badjob: no commands beyond next",
       transport.calls.filter(c => c.action !== "next").length === 0, transport.calls);
    ck("badjob: lane notes invalid", lane.diagnostics().note === "job_invalid", lane.diagnostics());
  }

  // ── 7. static wiring: importScripts, instantiation, alarm poll, telemetry ──
  {
    const bg = fs.readFileSync(path.join(EXT, "background.js"), "utf8");
    ck("wiring: x-post-forms imported", /importScripts\("x-post-forms\.js"\)/.test(bg));
    ck("wiring: x-thread-transport imported", /importScripts\("x-thread-transport\.js"\)/.test(bg));
    ck("wiring: lane instantiated", /YangmaoXThreadTransport\.create\(\{/.test(bg));
    ck("wiring: lane polled in alarm", /xThreadTransport\.poll\(\)/.test(bg));
    ck("wiring: lane in telemetry diagnostics", /x_thread_transport:xThreadTransport\.diagnostics/.test(bg));
    ck("wiring: composer machinery passed to lane", /stops,inspect,typeComposerBody,/.test(bg));
    const xThreadCreate = (bg.match(/const xThreadTransport = globalThis\.YangmaoXThreadTransport\.create\(\{[\s\S]*?\}\);/) || [""])[0];
    ck("wiring: lane receives workWindow accessor",
       /workWindow:\(\)=>globalThis\.YangmaoDesktopIdentity\.workWindow\(\)/.test(xThreadCreate), xThreadCreate);
    ck("wiring: lane not handed shared() identity as window provider",
       !/desktopIdentity/.test(xThreadCreate), xThreadCreate);
    const manifest = JSON.parse(fs.readFileSync(path.join(EXT, "manifest.json"), "utf8"));
    ck("wiring: manifest valid", Boolean(manifest.manifest_version));
  }

  // ── 8. server route + safety invariants ──
  {
    const main = fs.readFileSync(path.join(__dirname, "..", "src", "main.rs"), "utf8");
    ck("server: transport route", main.includes('"/api/x-thread/transport"'));
    ck("server: module declared", /mod x_thread_transport;/.test(main));
    const transport = fs.readFileSync(path.join(__dirname, "..", "src", "x_thread_transport.rs"), "utf8");
    ck("server: release never proxied", !/"release"/.test(transport));
    ck("server: actor force-injected", transport.includes('command["actor"] = json!(role.publisher)'));
    ck("server: day/task stripped before ledger", transport.includes('obj.remove("day")'));
    const lane = fs.readFileSync(path.join(EXT, "x-thread-transport.js"), "utf8");
    ck("lane: no direct production writes", !/sqlite|state\/ops/.test(lane));
    ck("lane: no devtools/gui bypass", !/chrome\.devtools|puppeteer|playwright/i.test(lane));
    ck("lane: never calls workWindow on shared() identity", !/desktopIdentity\.workWindow/.test(lane));
  }

  console.log(`x-thread-transport-check: ${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch(error => {console.error("x-thread-transport-check crashed:", error); process.exit(1);});
