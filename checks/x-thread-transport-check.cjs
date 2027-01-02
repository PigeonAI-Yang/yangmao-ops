// x_thread managed executor lane regression (issue #256): transport wiring,
// root orchestration consumes prepare_thread_root exactly once per intent,
// unknown outcomes go reconcile-only and never re-post, segments 2-5 bind
// the parent permalink in order. Stateful Chrome+transport mock mimics the
// server ledger; no browser or network needed. The in-page inspector itself
// is covered by other suites — here it is stubbed through the lane's deps
// seam so the tests exercise the lane's own sequencing and one-shot ledger.
// Identity gate: the lane's home-confirmation runs the REAL identity-proof.js
// inside jsdom pages shaped like production /home and /compose/post (dialog
// from job501), proving the old null-URL /compose/post gate could only yield
// unconfirmed/wrong and the fixed lane confirms on exact /home first.
// Failure evidence: every non-confirmed result carries expected/observed
// anchors, and diagnostics keeps a bounded recent_results ring.
const fs = require("fs");
const vm = require("vm");
const path = require("path");
// jsdom 只在 harness-env 依赖已安装时可用（check-all.ps1 对 jsdom 套件同口径
// 条件运行）。缺席时 9-12 的真实 identity-proof 夹具段跳过，1-5/13-14 的
// 契约忠实桩与证据/环形记录断言仍全量执行。
const {JSDOM} = (() => {
  try { return require(path.join(__dirname, "harness-env", "node_modules", "jsdom")); }
  catch { return {JSDOM: null}; }
})();

const EXT = path.join(__dirname, "..", "browser-extension");
const IDENTITY_SRC = fs.readFileSync(path.join(EXT, "identity-proof.js"), "utf8");
const HOME_URL = "https://x.com/home";
const COMPOSE_URL = "https://x.com/compose/post";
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
const SEG3_BODY = "第三段正文：继续补充。";
// 雪片 ID 必须落在 intent 之后、校验余量之内：按当前时刻+240s 生成
// （上限是 snowflakeIso 的 now+300s 拒绝线；60s 余量在夹具套件随真实
// 扫描器/发现循环变重后会在时间敏感用例上产生时序假阴性）。
const flake = ms => String((BigInt(ms - 1288834974657) << 22n) | 1n);
const ROOT_PERMALINK = "https://x.com/ymtuanlive/status/" + flake(Date.now() + 240000);
const SEG2_PERMALINK = "https://x.com/ymtuanlive/status/" + flake(Date.now() + 241000);
const SEG3_PERMALINK = "https://x.com/ymtuanlive/status/" + flake(Date.now() + 242000);
const OPENS = new Date(Date.now() - 60000).toISOString();
const EXPIRES = new Date(Date.now() + 3600000).toISOString();

function transportMock(bodies = {}) {
  const rootBody = bodies.rootBody || ROOT_BODY;
  const calls = [];
  const state = {nextJobs: [], inspectPublicUrl: null};
  const fetch = async (url, init) => {
    // 媒体取件（GET，无 body）：按 scan 注入的字节回源，content-type 决定 blob.type。
    if (!init || !init.body) {
      if (bodies.mediaBytes)
        return new Response(bodies.mediaBytes, {status: 200, headers: {"content-type": bodies.mediaMime || "image/png"}});
      throw new Error("unexpected GET " + url);
    }
    const body = JSON.parse(init.body);
    calls.push(body);
    const reply = obj => ({ok: true, json: async () => obj});
    if (body.action === "next")
      return reply({job: state.nextJobs.length ? state.nextJobs[0] : null});
    if (body.action === "prepare_root")
      return reply({preparation: {
        execution: "prepare_thread_root", day: DAY, task: 900, release_id: 1, revision: 2,
        fingerprint: HEX64, index: 1, parent_url: null, account: "@ymtuanlive",
        body: rootBody, media: [], opens_at: OPENS, expires_at: EXPIRES,
      }});
    if (body.action === "begin_root")
      return reply({dispatch: {
        execution: "submit_thread_root_once", day: DAY, task: 900, release_id: 1, revision: 2,
        fingerprint: HEX64, index: 1, parent_url: null, account: "@ymtuanlive",
        body: rootBody, media: [], opens_at: OPENS, expires_at: EXPIRES,
        tab_id: body.observed.tab_id, document_id: body.observed.document_id,
        attempt_id: HEX48, intent_at: new Date().toISOString(),
      }});
    if (body.action === "inspect_root")
      return reply({preparation: {
        execution: "reconcile_thread_root_only", day: DAY, task: 900, release_id: 1, revision: 2,
        fingerprint: HEX64, index: 1, parent_url: null, account: "@ymtuanlive",
        body: rootBody, media: [], opens_at: OPENS, expires_at: EXPIRES,
        attempt_id: HEX48, intent_at: new Date().toISOString(), public_url: state.inspectPublicUrl,
      }});
    if (body.action === "begin_segment")
      return reply({dispatch: {
        release_id: 1, index: body.index, body: body.index === 2 ? SEG2_BODY : SEG3_BODY,
        parent_url: body.index === 2 ? ROOT_PERMALINK : SEG2_PERMALINK,
        // 媒体逐字段回放在队 job——车道核验 issued.media 与 job.media 的
        // id 序列一致才点击，echo 空数组会让媒体段测试必死。
        media: (state.nextJobs[0] && state.nextJobs[0].media) || [], attempt_id: HEX48,
        intent_at: new Date().toISOString(),
        // 回放在队 job 的 expires：缩短窗的取证回归依赖一致窗口，
        // 否则 begin 包核验必然 thread_begin_packet_changed。
        expires_at: (state.nextJobs[0] && state.nextJobs[0].expires_at) || EXPIRES,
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
// identityProofInPage(account,expectedUrl), seedFn(nonce,account,displayName,portrait),
// replyTrigger(parentUrl), rootShape(url,scene), and the no-arg hydration/document probes.
// When `pages` (url -> {window, documentId}) is given, the identity call runs the
// real jsdom-realm identity-proof function against the page the tab currently
// shows, and stale documentIds are rejected like real chrome.scripting.
function chromeMock(scan, pages) {
  const world = {tabs: new Map(), nextTabId: 500, clicks: 0, openTrustedClicks: 0, mouseEvents: [],
    windowFocused: false, windowFocusUpdates: [], debuggerEvents: [], createdTabs: [],
    navigations: [], identityCalls: [], seeds: [], inspectCalls: [], scanResults: [], scrolls: 0};
  const pageFor = url => pages && Object.prototype.hasOwnProperty.call(pages, url) ? pages[url] : null;
  const chrome = {
    windows: {
      getAll: async () => [{id: 7, incognito: false, focused: world.windowFocused, state: "normal", type: "normal",
        tabs: [{id: 1, url: "http://127.0.0.1:8774/"}]}],
      get: async id => ({id, incognito: false, focused: world.windowFocused, state: "normal", type: "normal"}),
      update: async (id, opts) => {
        if (opts && Object.prototype.hasOwnProperty.call(opts, "focused")) {
          if (!scan.focusBlocked) world.windowFocused = Boolean(opts.focused);
          world.windowFocusUpdates.push({id, focused: world.windowFocused, attempted: Boolean(opts.focused)});
          if (scan.focusBlocked) return null;
        }
        return {id, incognito: false, focused: world.windowFocused, state: "normal", type: "normal"};
      },
    },
    debugger: {
      attach: async () => {},
      detach: async () => {},
      sendCommand: async ({tabId}, method, params = {}) => {
        world.debuggerEvents.push({tabId, method, type: params.type || null});
        if (method !== "Input.dispatchMouseEvent") return {};
        world.mouseEvents.push({tabId, type: params.type, x: params.x, y: params.y});
        if (params.type !== "mouseReleased") return {};
        // 555/555 是下方 act 桩给出的提交钮坐标；其余坐标按回复 opener 计。
        if (params.x === 555 && params.y === 555) world.clicks++;
        else {
          world.openTrustedClicks++;
          const tab = world.tabs.get(tabId);
          const page = tab ? pageFor(tab.url) : null;
          const hit = page?.window?.document?.elementFromPoint?.(params.x, params.y);
          if (hit && typeof hit.click === "function") hit.click();
        }
        return {};
      },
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
        if (typeof opts?.url === "string") world.navigations.push(opts.url);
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
      const tab = target && target.tabId != null ? world.tabs.get(target.tabId) : null;
      const page = tab ? pageFor(tab.url) : null;
      if (target?.documentIds && target.documentIds[0] && page && target.documentIds[0] !== page.documentId)
        throw new Error("No document with id " + target.documentIds[0]);
      const docId = (target?.documentIds && target.documentIds[0]) ||
        (page ? page.documentId : "dddddddddddddddddddddddddddddddd");
      const ret = result => [{frameId: 0, documentId: docId, result}];
      // 台账 annotate/verifyMine 的同文档 URL 探针：url => location.href === url。
      const probeSource = String(func).replace(/\s+/g, "");
      if (probeSource === "url=>location.href===url" && a.length === 1 && typeof a[0] === "string")
        return ret(true);
      // inspect 相位桩（经 deps 注入，源码含 FAKE_INSPECT 注释）
      if (typeof a[0] === "string" && ["composer", "prepare_text", "upload", "act"].includes(a[0])) {
        const [phase, expected] = a;
        world.inspectCalls.push({phase, identity_verdict: expected?.identity_proof?.verdict ?? null,
          compose_path: expected?.composePath ?? null, reply_to: expected?.reply_to ?? null,
          parent_url: expected?.parent_url ?? null});
        if (scan.inspectStop && scan.inspectStop.phase === phase) return ret({stop: scan.inspectStop.stop});
        if (phase === "composer") return ret({
          editor: true, ready: true, body: expected.body, textMatches: true,
          attachmentCount: 0, uploadError: false, previewSrc: null, orderedTiles: null,
        });
        if (phase === "prepare_text") return ret({focused: true});
        if (phase === "upload") return ret({imageSent: true});
        if (phase === "act") {
          if (expected?.trusted_click === true) return ret({click_target: true, x: 555, y: 555,
            width: 72, height: 32, hit: true, visible: true, visibility_state: "visible", label: "回复"});
          world.clicks++;
          return ret({clicked: true});
        }
      }
      if (scan.realScanner && page && a.length === 0 && String(func).includes("scrollBy")) {
        world.scrolls++;
        const result = page.window.eval("(" + String(func) + ")()");
        return ret(result);
      }
      // scanPostsInPage(spec)
      if (a[0] && typeof a[0] === "object" && typeof a[0].mode === "string") {
        const spec = a[0];
        // 长帖折叠回归：让生产 scanPostsInPage 真在 jsdom 页面里跑，
        // 不用桩绕过候选发现逻辑本身。
        if (scan.realScanner && page) {
          const result = page.window.eval("(" + String(func) + ")(" + JSON.stringify(spec) + ")");
          world.scanResults.push({spec, result: JSON.parse(JSON.stringify(result))});
          return ret(result);
        }
        if (spec.mode === "find_root")
          return ret({permalink: scan.rootVisible ? ROOT_PERMALINK : null, scanned: 5});
        if (spec.mode === "find_reply")
          return ret({permalink: scan.replyVisible ?
            (spec.parent_url === ROOT_PERMALINK ? SEG2_PERMALINK : SEG3_PERMALINK) : null, scanned: 5});
        if (spec.mode === "read_post") {
          if (!scan.readConfirmed) return ret({found: false, scanned: 5});
          const isRoot = spec.permalink === ROOT_PERMALINK;
          return ret({
            found: true, permalink: spec.permalink, author: "ymtuanlive",
            body: isRoot ? ROOT_BODY : (spec.permalink === SEG2_PERMALINK ? SEG2_BODY : SEG3_BODY),
            replyContext: !isRoot, replyTo: isRoot ? null : "ymtuanlive",
            imageCount: 0, loadedCount: 0, first: true,
          });
        }
      }
      // rootShape(url, scene) — x-post-forms 的独立形状核验。realScanner
      // 夹具同样执行生产函数本身，避免扫描器已承认焦距帖、独立形状闸却仍按
      // 时间线卡片结构误拒。
      if (typeof a[0] === "string" && a[0].startsWith("https://x.com/") && typeof a[1] === "string" &&
          ["compose", "public"].includes(a[1])) {
        if (scan.realScanner && page) {
          const result = page.window.eval("(" + String(func) + ")(" + JSON.stringify(a[0]) + "," + JSON.stringify(a[1]) + ")");
          return ret(result);
        }
        return ret(true);
      }
      // identityProofInPage(account, expectedUrl) — 身份证明函数引用注入。
      // pages 在场时直接调用该 jsdom 页面 realm 的真实 identity-proof 函数；
      // 否则用契约忠实桩：expectedUrl 必须是精确 /home URL 才可能 confirmed，
      // 非字符串（null）恒不可能 confirmed（exact_url 规则）。旧车道在
      // /compose/post 上以 null 调用永远无法确认。
      if (typeof a[0] === "string" && a[0].startsWith("@") && a.length === 2) {
        world.identityCalls.push({account: a[0], expected_url: a[1] ?? null, document_id: docId});
        if (page && typeof page.window?.YangmaoIdentityProof?.inPage === "function")
          return ret(page.window.YangmaoIdentityProof.inPage(a[0], a[1]));
        if (typeof a[1] !== "string")
          return ret({verdict: "unconfirmed", exact_url: false, dialogs: 0, hits: 0, contradictions: 0});
        if (a[1] !== HOME_URL)
          return ret({verdict: "unconfirmed", exact_url: false, dialogs: 0, hits: 0, contradictions: 0, url: a[1]});
        if (scan.homeVerdict === "wrong")
          return ret({verdict: "wrong", exact_url: true, dialogs: 0, hits: 1, contradictions: 1,
            wrong_handle: "@other", url: a[1],
            evidence: [{signal: "nav_profile_href", state: "contradiction", href: "/other", handle: "@other"}]});
        if (scan.homeVerdict === "unconfirmed")
          return ret({verdict: "unconfirmed", exact_url: true, dialogs: 0, hits: 1, contradictions: 0, url: a[1], evidence: []});
        return ret({verdict: "confirmed", exact_url: true, dialogs: 0, hits: 3, contradictions: 0,
          display_name: "羊毛团", portrait: null, url: a[1]});
      }
      // seedFn(nonce, account, displayName, portrait)
      if (a.length === 4 && typeof a[0] === "string" && typeof a[1] === "string" && a[1].startsWith("@")) {
        world.seeds.push({nonce: a[0], account: a[1], displayName: a[2], portrait: a[3], document_id: docId});
        return ret({seeded: true});
      }
      // replyTriggerTarget(parentUrl)
      if (typeof a[0] === "string" && a[0].includes("/status/") && a.length === 1) {
        if (scan.realReplyTrigger && page) {
          const result = page.window.eval("(" + String(func) + ")(" + JSON.stringify(a[0]) + ")");
          return ret(result);
        }
        return ret({x: 111, y: 111, width: 44, height: 24, hit: true, visible: true,
          visibility_state: "visible", label: "回复"});
      }
      // postSubmitProbe() — 提交后原地取证探针（无参，源码含 toast_status_links）。
      // scan.postSubmit 控制返回形状：toast 文本/错误 toast/成功 toast 链接/
      // dialog 计数，默认空页（无 toast、无 dialog）。
      if (a.length === 0 && String(func).includes("toast_status_links")) {
        const shape = scan.postSubmit || {};
        return ret({
          dialog_count: shape.dialog_count ?? 0,
          composer_open: shape.composer_open ?? false,
          toast_texts: shape.toast_texts || [],
          error_toasts: shape.error_toasts || [],
          toast_status_links: shape.toast_status_links || [],
          visibility_state: "visible",
        });
      }
      // scrollTimelineForScan()（非 realScanner 路径）：首轮滚动即到底，
      // 避免扫描候选缺失时在压缩等待里空转到实时截止。
      if (a.length === 0 && String(func).includes("scrollBy"))
        return ret({before: 0, after: 0, step: 0, height: 0});
      // 无参探针：文档探针 () => 1 与水合探针
      const src = String(func).replace(/\s+/g, "");
      if (src === "()=>1") return [{frameId: 0, documentId: docId, result: 1}];
      return ret({hydrated: true, article: true, href: "https://x.com/x"});
    }},
  };
  return {world, chrome};
}

// 生产 tab-ledger 的最小忠实契约：open 登记 about:blank，annotate 只能由同 lane/key
// 更新业务终态 URL/文档，verifyMine 严格核对当前 tab 与登记值。这个 mock 专门复现
// 「车道导航了但台账没跟随 → url_drifted → thread_guard_refused」的接线缺陷。
function tabLedgerMock(world, chrome) {
  const entries = new Map();
  const calls = [];
  const api = {
    entries, calls,
    open: async (tabId, opts) => {
      entries.set(tabId, {lane: opts.lane, key: String(opts.key ?? ""), url: opts.url,
        window_id: opts.windowId ?? null, document_id: null, retention: opts.retention || "in_progress"});
      calls.push({op: "open", tabId, url: opts.url});
      return true;
    },
    use: async tabId => { calls.push({op: "use", tabId}); },
    release: async tabId => { calls.push({op: "release", tabId}); },
    annotate: async (tabId, fields, owner = {}) => {
      const entry = entries.get(tabId);
      const owned = entry && (!owner.expectedLane ||
        (entry.lane === owner.expectedLane && entry.key === owner.expectedKey));
      calls.push({op: "annotate", tabId, fields, owner, accepted: Boolean(owned)});
      if (!owned) return false;
      if (typeof fields.url === "string") entry.url = fields.url;
      if (typeof fields.document_id === "string") entry.document_id = fields.document_id;
      return true;
    },
    verifyMine: async tabId => {
      const entry = entries.get(tabId);
      const tab = world.tabs.get(tabId);
      if (!entry) return {mine: false, reason: "unregistered"};
      if (!tab || tab.incognito) return {mine: false, reason: "incognito"};
      if (entry.window_id != null && tab.windowId !== entry.window_id) return {mine: false, reason: "window_changed"};
      if (tab.url !== entry.url || (tab.pendingUrl && tab.pendingUrl !== entry.url))
        return {mine: false, reason: tab.pendingUrl ? "navigation_in_flight" : "url_drifted"};
      if (entry.document_id) {
        try {
          const [probe] = await chrome.scripting.executeScript({target: {tabId, documentIds: [entry.document_id]},
            func: url => location.href === url, args: [entry.url]});
          if (probe?.documentId !== entry.document_id || probe.result !== true)
            return {mine: false, reason: "document_changed"};
        } catch { return {mine: false, reason: "document_unreachable"}; }
      }
      return {mine: true, entry, tab};
    },
    finishAuto: async (tabId, opts) => {
      calls.push({op: "finishAuto", tabId, opts});
      entries.delete(tabId);
      return {closed: true};
    },
  };
  return api;
}

async function bootLane(scan, transport, pages, useLedger) {
  const {world, chrome} = chromeMock(scan, pages);
  const ledger = useLedger ? tabLedgerMock(world, chrome) : null;
  const nodeCrypto = require("crypto");
  const sandbox = {
    console, chrome, AbortSignal, URL, Date, Number, String, Boolean, Set, Map, JSON, Math, RegExp, Error,
    Object, Array, Promise, Intl, BigInt, btoa, atob, Blob,
    // 媒体取件链在沙箱内跑真 sourceThreadMedia：SHA-256 用 node crypto 对齐
    // WebCrypto 语义，createImageBitmap 是尺寸桩（绑定核验不依赖解码）。
    createImageBitmap: async () => ({width: 100, height: 100, close: () => {}}),
    crypto: {randomUUID: () => "uuid-1",
      subtle: {digest: async (alg, data) => {
        const buf = Buffer.from(data instanceof ArrayBuffer ? data : data.buffer || data);
        const hex = nodeCrypto.createHash("sha256").update(buf).digest("hex");
        return Uint8Array.from(Buffer.from(hex, "hex")).buffer;
      }}},
    fetch: transport.fetch,
    setTimeout, clearTimeout,
    YangmaoIdentityProof: {source: "/*identity*/", inPage: (account, url) => ({})},
  };
  sandbox.__laneTabLedger = ledger;
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  for (const file of ["upload-bind.js", "desktop-identity.js", "x-post-forms.js", "x-thread-transport.js"])
    vm.runInContext(fs.readFileSync(path.join(EXT, file), "utf8"), sandbox, {filename: file});
  sandbox.__waiting = ms => new Promise(resolve => setTimeout(resolve, Math.min(ms, 5)));
  sandbox.__fakeInspect = eval("(" + "(phase, expected) => ({})" + ")");
  sandbox.__typer = async () => ({textSent: true});
  sandbox.__debuggerSessions = {
    acquires: 0, releases: 0,
    acquire: async () => { sandbox.__debuggerSessions.acquires++; return true; },
    release: async () => { sandbox.__debuggerSessions.releases++; return true; },
  };
  // 网络取证桩（issue #256 上传门禁）：scan.capture 控制形状——
  // counts/countsFn 给上传计数，requests 给原始会话 URL，mutation 给
  // CreateTweet 三态证据，attachFails 模拟调试器被占。生命周期计入
  // captureLog 供断言传/收配对。
  sandbox.__captureLog = [];
  sandbox.__createUploadCapture = () => {
    const spec = scan.capture || {};
    const zeros = {init: 0, append: 0, finalize: 0, other: 0, responses: {},
      md5_sessions: 0, first_init_at: null, finalize_events: [], finalize_ms_span: null};
    return {
      attach: async () => {
        sandbox.__captureLog.push("attach");
        if (spec.attachFails) throw new Error("debugger_occupied");
      },
      detach: async () => { sandbox.__captureLog.push("detach"); },
      uploadRequests: () => (spec.requests || []).slice(),
      uploadEvidence: async () => {
        const ev = typeof spec.evidenceFn === "function" ? spec.evidenceFn() : (spec.evidence || []);
        return ev.slice();
      },
      uploadCounts: () => {
        const counts = typeof spec.countsFn === "function" ? spec.countsFn() : (spec.counts || zeros);
        return {...zeros, ...counts, responses: {...(counts.responses || {})}};
      },
      mutationEvidence: async () => spec.mutation ||
        {seen: false, mutations: [], truncated: 0, graphql_tail_sample: {tails: [], truncated: 0}},
    };
  };
  // 生产同款注入：background.js 的 desktopIdentity 是 YangmaoDesktopIdentity.shared()
  // （只有 fields，没有 workWindow），取窗口走 workWindow 访问器。
  sandbox.__desktopIdentity = sandbox.YangmaoDesktopIdentity.shared();
  const lane = vm.runInContext(`YangmaoXThreadTransport.create({
    engine: () => "chrome", pairingToken: async () => "tok",
    waiting: globalThis.__waiting, reloading: () => false, stops: new Map(),
    inspect: globalThis.__fakeInspect, typeComposerBody: globalThis.__typer,
    debuggerSessions: globalThis.__debuggerSessions,
    createUploadCapture: globalThis.__createUploadCapture,
    tabLedger: globalThis.__laneTabLedger, desktopIdentity: globalThis.__desktopIdentity,
    workWindow: () => globalThis.YangmaoDesktopIdentity.workWindow(),
  })`, sandbox);
  return {world, sandbox, lane, ledger};
}

function jobRoot(state, body = ROOT_BODY) {
  return {day: DAY, task: 900, release_id: 1, account: "@ymtuanlive", publisher: "CEO",
    index: 1, total: 3, state, parent_url: null, body, media: [],
    opens_at: OPENS, expires_at: EXPIRES,
    ...(state === "reconcile" ? {attempt_id: HEX48, intent_at: new Date().toISOString()} : {})};
}

function jobSeg2(state, media = []) {
  return {day: DAY, task: 900, release_id: 1, account: "@ymtuanlive", publisher: "CEO",
    index: 2, total: 3, state, parent_url: ROOT_PERMALINK, body: SEG2_BODY, media,
    opens_at: OPENS, expires_at: EXPIRES,
    ...(state === "reconcile" ? {attempt_id: HEX48, intent_at: new Date().toISOString()} : {})};
}

// 单图媒体包：字节在 Node 侧算 sha/md5，href 由 transportMock 的 GET 分支回源。
function mediaPacket() {
  const nodeCrypto = require("crypto");
  const bytes = Buffer.from("fake-png-bytes-for-thread-upload-gate");
  const sha = nodeCrypto.createHash("sha256").update(bytes).digest("hex");
  const md5 = nodeCrypto.createHash("md5").update(bytes).digest("hex");
  const mid = "2199888877766012928";
  const up = "https://upload.x.com/i/media/upload.json?";
  // 链路证据构造器（第二迭代）：init/finalize/status 三段，md5 可选——
  // withMd5=false 即 12-30 段2生产实测形态（URL 无 original_md5，靠字节缝链）。
  // 时间戳取构建时刻的相对值：默认留 1-2s 内的新鲜活动（静默兜底 3s
  // 不触发，裁决只走显式处理终局），stale 时整体后撤 10s 专测静默兜底。
  const evidence = ({withMd5 = true, finalizeBody = "{}", includeStatus = null, stale = false} = {}) => {
    const t0 = Date.now() - (stale ? 10000 : 0);
    const out = [
      {url: up + "command=INIT&total_bytes=" + bytes.length + "&media_type=image%2Fpng",
        command: "INIT", at: t0 - 2000, responseStatus: 200,
        responseBody: JSON.stringify({media_id_string: mid, media_id: Number(mid), size: bytes.length})},
      {url: up + "command=APPEND&media_id=" + mid + "&segment_index=0", command: "APPEND", at: t0 - 1500, responseStatus: 204, responseBody: null},
    ];
    const finUrl = up + "command=FINALIZE&media_id=" + mid + (withMd5 ? "&original_md5=" + md5 : "");
    out.push({url: finUrl, command: "FINALIZE", at: t0 - 1000, responseStatus: 200, responseBody: finalizeBody});
    if (includeStatus)
      out.push({url: up + "command=STATUS&media_id=" + mid, command: "STATUS", at: t0 - 500,
        responseStatus: 200, responseBody: JSON.stringify({processing_info: {state: includeStatus}})});
    return out;
  };
  return {
    bytes, sha, md5, mid, evidence,
    media: [{id: sha, href: "/api/days/" + DAY + "/media/fact1/" + sha, mime: "image/png"}],
    finalizeUrl: up + "command=FINALIZE&media_id=" + mid + "&original_md5=" + md5,
  };
}

function jobSeg3(state) {
  return {day: DAY, task: 900, release_id: 1, account: "@ymtuanlive", publisher: "CEO",
    index: 3, total: 3, state, parent_url: SEG2_PERMALINK, body: SEG3_BODY, media: [],
    opens_at: OPENS, expires_at: EXPIRES,
    ...(state === "reconcile" ? {attempt_id: HEX48, intent_at: new Date().toISOString()} : {})};
}

function xArticleHtml(statusId, body) {
  const esc = value => String(value).replace(/&/g, "&amp;").replace(/</g, "&lt;")
    .replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  return `<article data-testid="tweet"><div><a href="/ymtuanlive"><span>羊毛团 | Dibo</span></a>
    <a href="/ymtuanlive"><span>@ymtuanlive</span></a>
    <a href="/ymtuanlive/status/${statusId}"><time datetime="2026-12-29T13:11:51.000Z">1m</time></a></div>
    <div data-testid="tweetText" dir="auto" lang="zh">${esc(body)}</div></article>`;
}

// X 时间线还可能保留 canonical status 链接、但不再把 time[datetime] 包进链接。
function xArticleUntimedStatusLinkHtml(statusId, body) {
  const esc = value => String(value).replace(/&/g, "&amp;").replace(/</g, "&lt;")
    .replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  return `<article data-testid="tweet"><div><a href="/ymtuanlive"><span>羊毛团 | Dibo</span></a>
    <a href="/ymtuanlive"><span>@ymtuanlive</span></a>
    <a href="/ymtuanlive/status/${statusId}" aria-label="打开帖子" hidden><span>帖子</span></a>
    <time datetime="2026-12-29T13:11:51.000Z">1m</time></div>
    <div data-testid="tweetText" dir="auto" lang="zh">${esc(body)}</div></article>`;
}

// 回复详情页生产形状：父级上下文与焦距帖都只有 untimed canonical status 链接；
// 每行有自己的回复按钮，测试用它分辨点击是否落在正确父帖。
function xReplyContextArticleHtml(statusId, body, marker) {
  const esc = value => String(value).replace(/&/g, "&amp;").replace(/</g, "&lt;")
    .replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  return `<article data-testid="tweet"><div><a href="/ymtuanlive"><span>羊毛团 | Dibo</span></a>
    <a href="/ymtuanlive"><span>@ymtuanlive</span></a>
    <a href="/ymtuanlive/status/${statusId}" aria-label="打开帖子" hidden><span>帖子</span></a>
    <time datetime="2026-12-29T13:11:51.000Z">1m</time></div>
    <div data-testid="tweetText" dir="auto" lang="zh">${esc(body)}</div>
    <button data-testid="reply" data-marker="${esc(marker)}">回复</button></article>`;
}

// 水合早期父帖行：canonical status 链接尚未挂载，但回复按钮已经在。
function xReplyContextArticleNoStatusLinkHtml(body, marker) {
  const esc = value => String(value).replace(/&/g, "&amp;").replace(/</g, "&lt;")
    .replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  return `<article data-testid="tweet"><div><a href="/ymtuanlive"><span>羊毛团 | Dibo</span></a>
    <a href="/ymtuanlive"><span>@ymtuanlive</span></a>
    <time datetime="2026-12-29T13:11:51.000Z">1m</time></div>
    <div data-testid="tweetText" dir="auto" lang="zh">${esc(body)}</div>
    <button data-testid="reply" data-marker="${esc(marker)}">回复</button></article>`;
}

// 自串帖回复行：canonical permalink + 作者锚 + 指定语言的回复上下文。
function xSelfReplyArticleHtml(statusId, body, contextHtml) {
  const esc = value => String(value).replace(/&/g, "&amp;").replace(/</g, "&lt;")
    .replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  return `<article data-testid="tweet"><div><a href="/ymtuanlive"><span>羊毛团 | Dibo</span></a>
    <a href="/ymtuanlive"><span>@ymtuanlive</span></a>
    <a href="/ymtuanlive/status/${statusId}"><time datetime="2026-12-29T13:12:51.000Z">1m</time></a></div>
    <div dir="auto">${contextHtml}</div>
    <div data-testid="tweetText" dir="auto" lang="zh">${esc(body)}</div></article>`;
}

// X 详情页焦距帖的时间戳是纯文本，不像时间线卡片那样包在 status 链接里。
function xDetailArticleHtml(statusId, body) {
  const esc = value => String(value).replace(/&/g, "&amp;").replace(/</g, "&lt;")
    .replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  return `<article data-testid="tweet"><div><a href="/ymtuanlive"><span>羊毛团 | Dibo</span></a>
    <a href="/ymtuanlive"><span>@ymtuanlive</span></a>
    <time datetime="2026-12-29T13:11:51.000Z">2026年12月29日</time></div>
    <div data-testid="tweetText" dir="auto" lang="zh">${esc(body)}</div></article>`;
}

// Issue #401 production shape: the profile timeline timestamp permalink is an
// ordinary <a role="link">, while a real quote card is a <div role="link">.
function xProfileRoleLinkArticleHtml(statusId, body, extra = "") {
  const esc = value => String(value).replace(/&/g, "&amp;").replace(/</g, "&lt;")
    .replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  return `<article data-testid="tweet"><div><a href="/ymtuanlive"><span>羊毛团 | Dibo</span></a>
    <a href="/ymtuanlive"><span>@ymtuanlive</span></a>
    <a role="link" href="/ymtuanlive/status/${statusId}"><time datetime="2027-01-02T01:00:00Z">1h</time></a></div>
    <div data-testid="tweetText" dir="auto" lang="zh">${esc(body)}</div>${extra}</article>`;
}

function xReplyContextRoleLinkArticleHtml(statusId, body, marker, extra = "") {
  const esc = value => String(value).replace(/&/g, "&amp;").replace(/</g, "&lt;")
    .replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  return `<article data-testid="tweet"><div><a href="/ymtuanlive"><span>羊毛团 | Dibo</span></a>
    <a href="/ymtuanlive"><span>@ymtuanlive</span></a>
    <a role="link" href="/ymtuanlive/status/${statusId}"><time datetime="2027-01-02T01:00:00Z">1h</time></a></div>
    <div data-testid="tweetText" dir="auto" lang="zh">${esc(body)}</div>${extra}
    <button data-testid="reply" data-marker="${esc(marker)}">回复</button></article>`;
}

// X 也大量使用 a[role=link] 作为普通站内链接；焦距帖自己的时间戳/浏览数
// 链接不是引用卡。作者详情页还可能出现同 status 的 analytics/query 变体，
// 核验必须 canonical 化，不能把它误判成外链/引用帖。
function xDetailRoleLinkArticleHtml(statusId, body, extra = "") {
  const esc = value => String(value).replace(/&/g, "&amp;").replace(/</g, "&lt;")
    .replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  return `<article data-testid="tweet"><div><a href="/ymtuanlive"><span>羊毛团 | Dibo</span></a>
    <a href="/ymtuanlive"><span>@ymtuanlive</span></a>
    <a href="/ymtuanlive/status/${statusId}" role="link"><time datetime="2026-12-29T13:11:51.000Z">21:11 · 2026年12月29日</time></a></div>
    <div data-testid="tweetText" dir="auto" lang="zh">${esc(body)}</div>
    <a href="/ymtuanlive/status/${statusId}/analytics"><span>查看帖子分析</span></a>
    <a href="/ymtuanlive/status/${statusId}?ref_src=twsrc" role="link"><span>340 浏览</span></a>${extra}</article>
    <article data-testid="tweet"><div><a href="/kuk47377341"><span>Kithe</span></a>
    <a href="/kuk47377341/status/2137905994244165774"><span>3小时</span></a></div>
    <div data-testid="tweetText" dir="auto">Kimi 那价格是真香啊</div></article>`;
}

// ── 生产形状页面夹具：真实 identity-proof.js 在 jsdom 里运行 ─────────────
function makeProofPage(html, url, documentId) {
  const dom = new JSDOM(`<!doctype html><html><body>${html}</body></html>`,
    {url, pretendToBeVisual: true, runScripts: "outside-only"});
  const w = dom.window;
  Object.defineProperty(w.HTMLElement.prototype, "innerText",
    {get() { return this.textContent || ""; }, configurable: true});
  w.Element.prototype.getClientRects = function () {
    return this.closest && this.closest('[hidden],[inert],[aria-hidden="true"]') ? [] :
      [{x: 0, y: 0, width: 10, height: 10, top: 0, left: 0, right: 10, bottom: 10}];
  };
  w.Element.prototype.scrollIntoView = function () {};
  w.eval(IDENTITY_SRC);
  return {window: w, documentId, url};
}

function layoutReplyButtons(page) {
  const buttons = [...page.window.document.querySelectorAll('[data-testid="reply"]')];
  const boxes = new Map();
  buttons.forEach((button, index) => {
    const left = 100 + index * 120, top = 120, width = 48, height = 24;
    const rect = {x: left, y: top, width, height, top, left, right: left + width, bottom: top + height};
    boxes.set(button, rect);
    Object.defineProperty(button, "getBoundingClientRect", {value: () => rect, configurable: true});
  });
  page.window.document.elementFromPoint = (x, y) => buttons.find(button => {
    const rect = boxes.get(button);
    return rect && x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom;
  }) || null;
}

// growth-visible-check 同源生产首页形状：nav 主导航 + header 账号行 + main 时间线。
const HOME_NAV = `<nav role="navigation" aria-label="Primary">
  <a href="/home">Home</a><a href="/explore">Explore</a><a href="/notifications">Notifications</a>
  <a href="/messages">Messages</a><a href="/i/bookmarks">Bookmarks</a><a href="/jobs">Jobs</a>
  <a href="/i/communities">Communities</a><a href="/settings">Settings</a><a href="/more">More</a>
  <a href="/grok">Grok</a><a href="/articles">Articles</a><a href="/spaces">Spaces</a>
  <a href="/ymtuanlive">Profile</a><a href="/compose/post">Post</a></nav>`;
const HOME_CHIP = `<header><a href="/ymtuanlive">羊毛团 | Dibo @ymtuanlive</a><a href="/compose/post">发帖</a></header>`;
const HOME_TIMELINE = `<main role="main"><div role="tablist"><div role="tab" aria-selected="true">For you</div></div>
  <article role="none"><div><div><a href="/author1"><span>author1 name</span></a><a href="/author1"><span>@author1</span></a>
  <a href="/author1/status/1901234567890123456"><span>2h</span></a></div>
  <div lang="en">First post body text.</div></div></article></main>`;
const HOME_PAGE_HTML = `${HOME_NAV}${HOME_CHIP}${HOME_TIMELINE}`;
const HOME_WRONG_HTML = `<nav role="navigation"><a href="/home">Home</a><a href="/explore">Explore</a>
  <a href="/otheruser">Profile</a><a href="/compose/post">Post</a></nav>
  <header><a href="/otheruser">路人甲 @otheruser</a></header>${HOME_TIMELINE}`;
// 单证据首页（仅 nav 命中）→ exact_url 成立但 hits=1 → uncertain，永不 confirmed。
const HOME_THIN_HTML = `<nav role="navigation"><a href="/home">Home</a><a href="/ymtuanlive">Profile</a></nav>${HOME_TIMELINE}`;
// job501 实机 /compose/post dialog 形状（与 shortpost-anchor-check DIALOG_TA 同源）
const COMPOSE_DIALOG = `<div role="dialog" aria-label="发帖">
  <a href="/ymtuanlive"><img src="https://pbs.twimg.com/profile_images/1/x_normal.jpg" alt="羊毛团"></a>
  <textarea placeholder="有什么新鲜事？" aria-label="有什么新鲜事？" rows="4"></textarea>
  <input type="file" accept="image/*" multiple hidden>
  <button aria-label="关闭">×</button>
  <button aria-label="草稿">草稿</button>
  <button aria-label="发帖" disabled>发帖</button>
</div>`;
// 撰写路由页壳：主导航 + 弹层 dialog；DIRTY 版带页脚单段链接（/tos /privacy）。
// 页脚在 main/nav 之外，identity-proof 的 account_row_href 把单段路径当账号
// 锚 → 矛盾优先 → wrong。这复现了「直接导航 /compose/post 调
// inPage(account, null) 判 wrong」的失败形态。
const COMPOSE_CLEAN_HTML = `${HOME_NAV}${COMPOSE_DIALOG}`;
const COMPOSE_DIRTY_HTML = `${HOME_NAV}${COMPOSE_DIALOG}<footer><a href="/tos">服务条款</a><a href="/privacy">隐私政策</a></footer>`;
// Issue #353 现场形态：本号 nav/账号行正常，右侧 Who to follow 推荐另一位作者。
// 推荐链接是内容/推荐位，不是登录账号行；身份证明不得把它当 contradiction。
const HOME_SIDEBAR_RECOMMENDATIONS_HTML = `${HOME_NAV}${HOME_CHIP}${HOME_TIMELINE}
<aside aria-label="Who to follow"><h2>Who to follow</h2>
  <a href="/recommended"><span>Recommended Person</span><span>@recommended</span></a>
</aside>`;
// Issue #353 实盘 stop #38 的更精确形态：推荐模块不是语义 aside，而是与
// 应用根并列的 body 直接子级容器；容器自身的 innerText 汇聚多个推荐 handle。
// 它既不是 nav/main/article，也不是账号 chrome，绝不能被 account_row_text
// 当作登录账号矛盾证据。
const HOME_SIBLING_RECOMMENDATION_ROOT_HTML = `<div id="react-root"><div>
<nav role="navigation" aria-label="Primary"><a href="/home">Home</a><a href="/ymtuanlive" aria-label="Profile"></a>
  <button data-testid="SideNav_AccountSwitcher_Button"><div data-testid="UserAvatar-Container-ymtuanlive"></div></button></nav>
${HOME_TIMELINE}</div></div>
<div><div><section><h2>Who to follow</h2>
  <div><a href="/zhngly165618"><span>Zhang</span><span>@zhngly165618</span></a><button>Follow</button></div>
  <div><a href="/satoruxgojo7"><span>Satoru</span><span>@satoruxgojo7</span></a><button>Follow</button></div>
  <div><a href="/elonmusk"><span>Elon Musk</span><span>@elonmusk</span></a><button>Follow</button></div>
</section></div></div>`;
// Issue #353 实盘 stop #39 形态：扫描对象个人资料页自己的页签 nav
// （Posts/Replies/Media）天然包含 /target 单段链接。它是内容页导航，
// 不是登录账号主导航；不得被 nav_profile_href 当作 wrong-account contradiction。
const PROFILE_TABS_NAV_URL = "https://x.com/ai_earlybird/with_replies";
const PROFILE_TABS_NAV_HTML = `<div id="react-root"><div>
<nav role="navigation" aria-label="Primary"><a href="/home">Home</a><a href="/ymtuanlive" aria-label="Profile"></a>
  <button data-testid="SideNav_AccountSwitcher_Button"><div data-testid="UserAvatar-Container-ymtuanlive"></div></button></nav>
<main role="main"><nav aria-label="Profile tabs"><a href="/ai_earlybird" aria-current="page">Posts</a>
  <a href="/ai_earlybird/with_replies">Replies</a><a href="/ai_earlybird/media">Media</a></nav>
  <article><a href="/ai_earlybird"><span>AI EarlyBird</span><span>@ai_earlybird</span></a></article></main>
</div></div>`;
// 弹层/抽屉/HoverCard 同样不是账号切换区：其中他人链接与 handle 只能被排除，
// 不能压过本号 nav/header 正信号形成 wrong。
const HOME_OVERLAY_RECOMMENDATIONS_HTML = `${HOME_NAV}${HOME_CHIP}${HOME_TIMELINE}
<div id="layers"><div data-testid="HoverCard"><a href="/hovercarduser"><span>Hover Card</span><span>@hovercarduser</span></a></div></div>
<div data-testid="DMDrawer"><a href="/dmuser"><span>DM User</span><span>@dmuser</span></a></div>
<div role="dialog" aria-label="Profile preview"><a href="/dialoguser"><span>Dialog User</span><span>@dialoguser</span></a></div>`;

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

  // ── 1.5 tab-ledger ownership regression: navigation must annotate the business landing ──
  {
    const transport = transportMock();
    transport.state.nextJobs = [jobRoot("execute")];
    const scan = {rootVisible: true, replyVisible: true, readConfirmed: true};
    const {lane, ledger} = await bootLane(scan, transport, null, true);
    await lane.poll();
    const result = lane.diagnostics().last_result;
    ck("ledger: root reaches confirmed with strict ownership guard",
       result && result.status === "confirmed" && result.permalink === ROOT_PERMALINK, result);
    ck("ledger: failure is not thread_guard_refused", result?.reason !== "thread_guard_refused", result);
    const annotated = ledger.calls.filter(c => c.op === "annotate" && c.accepted).map(c => c.fields.url);
    for (const url of [HOME_URL, COMPOSE_URL, "https://x.com/ymtuanlive", ROOT_PERMALINK])
      ck("ledger: business navigation annotated " + url, annotated.includes(url), annotated);
    ck("ledger: annotate scoped to x-thread owner", ledger.calls.filter(c => c.op === "annotate").length > 0 &&
       ledger.calls.filter(c => c.op === "annotate").every(c =>
         c.owner.expectedLane === "x-thread" && c.owner.expectedKey === "900/1"), ledger.calls);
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
    ck("seg2: reply opener uses one trusted CDP mouse click", world.openTrustedClicks === 1,
       {openTrustedClicks: world.openTrustedClicks, mouseEvents: world.mouseEvents});
    ck("seg2: managed window is foreground-activated before interaction",
       world.windowFocusUpdates.some(item => item.focused === true) && world.windowFocused === true,
       {windowFocusUpdates: world.windowFocusUpdates, windowFocused: world.windowFocused});
    const composerCall = world.inspectCalls.find(c => c.phase === "composer");
    ck("seg2: inspector receives exact parent_url binding evidence",
       composerCall && composerCall.reply_to === "ymtuanlive" && composerCall.parent_url === ROOT_PERMALINK,
       composerCall);
    const rec = transport.calls.find(c => c.action === "reconcile_segment");
    ck("seg2: reconcile binds parent_url",
       rec && rec.index === 2 && rec.observation.parent_url === ROOT_PERMALINK &&
       rec.observation.permalink === SEG2_PERMALINK, rec);
    ck("seg2: no root-form commands", !actions.includes("begin_root") && !actions.includes("prepare_root"), actions);
    const result = lane.diagnostics().last_result;
    ck("seg2: result confirmed", result && result.status === "confirmed" && result.index === 2, result);
  }

  // ── 3.5 foreground activation failure closes before reply interaction/intent ──
  {
    const transport = transportMock();
    transport.state.nextJobs = [jobSeg2("execute")];
    const scan = {rootVisible: true, replyVisible: true, readConfirmed: true, focusBlocked: true};
    const {lane, world} = await bootLane(scan, transport);
    await lane.poll();
    const result = lane.diagnostics().last_result;
    ck("activation: failure closes before opener click", result && result.reason === "reply_tab_activation_unconfirmed" &&
       world.openTrustedClicks === 0 && world.clicks === 0,
       {result, openTrustedClicks: world.openTrustedClicks, clicks: world.clicks});
    ck("activation: failure never records segment intent", !transport.calls.some(c => c.action === "begin_segment"),
       transport.calls.map(c => c.action));
  }

  // ── 3.6 upload finalize gate: click waits for bound upload chains ──
  // issue #256 根因回归：FINALIZE 未齐时点击被 X 静默吞掉（无 toast、撰写器
  // 不关）。门禁必须先等链路绑定齐+处理终局再落意图；在飞轮次不得提前放行。
  {
    const pkt = mediaPacket();
    const transport = transportMock({mediaBytes: pkt.bytes, mediaMime: "image/png"});
    transport.state.nextJobs = [jobSeg2("execute", pkt.media)];
    let evidenceCalls = 0;
    const full = pkt.evidence();
    const scan = {rootVisible: true, replyVisible: true, readConfirmed: true,
      capture: {
        evidenceFn: () => {
          evidenceCalls++;
          // 前两轮 FINALIZE 未达（上传在飞），第三轮起齐——门禁必须等到第三轮。
          return evidenceCalls >= 3 ? full : full.slice(0, 2);
        },
        counts: {init: 1, append: 2, finalize: 1, md5_sessions: 1, responses: {200: 2}, finalize_ms_span: 4200},
      }};
    const {lane, sandbox} = await bootLane(scan, transport);
    await lane.poll();
    const result = lane.diagnostics().last_result;
    ck("gate: media reply confirmed after finalize bound", result && result.status === "confirmed", result);
    ck("gate: upload gate observed multiple rounds before click", evidenceCalls >= 3, {evidenceCalls});
    ck("gate: begin_segment exactly once", transport.calls.filter(c => c.action === "begin_segment").length === 1);
    ck("gate: capture attach/detach paired",
       sandbox.__captureLog.filter(x => x === "attach").length === 1 &&
       sandbox.__captureLog.filter(x => x === "detach").length === 1, sandbox.__captureLog);
  }

  // ── 3.6b byte-chain fallback: FINALIZE without md5 binds by INIT bytes+mime ──
  // 12-30 段2生产实测形态：X 客户端对该上传的 FINALIZE URL 根本不带
  // original_md5（md5_sessions=0）。绑定必须靠 INIT 精确字节+MIME 缝链,
  // 绝不能因 md5 缺位把已完成上传误判成未竟。
  {
    const pkt = mediaPacket();
    const transport = transportMock({mediaBytes: pkt.bytes, mediaMime: "image/png"});
    transport.state.nextJobs = [jobSeg2("execute", pkt.media)];
    const scan = {rootVisible: true, replyVisible: true, readConfirmed: true,
      capture: {
        evidence: pkt.evidence({withMd5: false}),
        counts: {init: 1, append: 2, finalize: 2, md5_sessions: 0,
          responses: {200: 2, 201: 1, 202: 1, 204: 1}, finalize_ms_span: 4837},
      }};
    const {lane} = await bootLane(scan, transport);
    await lane.poll();
    const result = lane.diagnostics().last_result;
    ck("bytechain: md5-less finalize still confirmed via byte binding",
       result && result.status === "confirmed", result);
    ck("bytechain: begin_segment exactly once", transport.calls.filter(c => c.action === "begin_segment").length === 1);
  }

  // ── 3.6c async processing: pending blocks until STATUS succeeded ──
  // FINALIZE 响应带 processing_info pending 时上传未竟；STATUS 轮询
  // succeeded 到达才放行——客户端静默吞点击的精确病根就在这个窗口。
  {
    const pkt = mediaPacket();
    const transport = transportMock({mediaBytes: pkt.bytes, mediaMime: "image/png"});
    transport.state.nextJobs = [jobSeg2("execute", pkt.media)];
    let evidenceCalls = 0;
    const pending = pkt.evidence({withMd5: false, finalizeBody: JSON.stringify({processing_info: {state: "pending", check_after_secs: 2}})});
    const scan = {rootVisible: true, replyVisible: true, readConfirmed: true,
      capture: {
        evidenceFn: () => {
          evidenceCalls++;
          // 前两轮只有 pending 的 FINALIZE,第三轮 STATUS succeeded 到达。
          return evidenceCalls >= 3 ? pkt.evidence({withMd5: false, includeStatus: "succeeded"}) : pending;
        },
        counts: {init: 1, append: 1, finalize: 1, other: 1, md5_sessions: 0, responses: {200: 3}},
      }};
    const {lane} = await bootLane(scan, transport);
    await lane.poll();
    const result = lane.diagnostics().last_result;
    ck("asyncproc: confirmed only after STATUS succeeded", result && result.status === "confirmed", result);
    ck("asyncproc: gate waited through pending rounds", evidenceCalls >= 3, {evidenceCalls});
  }

  // ── 3.6d processing failed: hard fail-closed before intent ──
  {
    const pkt = mediaPacket();
    const transport = transportMock({mediaBytes: pkt.bytes, mediaMime: "image/png"});
    transport.state.nextJobs = [jobSeg2("execute", pkt.media)];
    const scan = {rootVisible: true, replyVisible: true, readConfirmed: true,
      capture: {
        evidence: pkt.evidence({withMd5: false, includeStatus: "failed",
          finalizeBody: JSON.stringify({processing_info: {state: "in_progress"}})}),
        counts: {init: 1, append: 1, finalize: 1, other: 1, md5_sessions: 0, responses: {200: 3}},
      }};
    const {lane, world} = await bootLane(scan, transport);
    await lane.poll();
    const result = lane.diagnostics().last_result;
    ck("procfail: processing failed surfaces as thread_upload_processing_failed",
       result && result.reason === "thread_upload_processing_failed", result);
    ck("procfail: never records intent", !transport.calls.some(c => c.action === "begin_segment"));
    ck("procfail: never clicks", world.clicks === 0, {clicks: world.clicks});
    ck("procfail: upload evidence transcript rides the failure",
       result && result.capture_forensics && Array.isArray(result.capture_forensics.upload_evidence) &&
       result.capture_forensics.upload_evidence.some(e => e.command === "FINALIZE") &&
       !result.capture_forensics.upload_evidence.some(e => e.command === "APPEND") &&
       JSON.stringify(result.capture_forensics.upload_evidence).length <= 12000,
       result && result.capture_forensics && result.capture_forensics.upload_evidence);
  }

  // ── 3.7 upload finalize never arrives: fail-closed before intent ──
  {
    const pkt = mediaPacket();
    const transport = transportMock({mediaBytes: pkt.bytes, mediaMime: "image/png"});
    // 缩短窗：门禁空转到窗尾必须 fail-closed，不能无限等。
    const job = jobSeg2("execute", pkt.media);
    job.expires_at = new Date(Date.now() + 3000).toISOString();
    transport.state.nextJobs = [job];
    const scan = {rootVisible: true, replyVisible: true, readConfirmed: true,
      capture: {counts: {init: 1, append: 2, finalize: 0, md5_sessions: 0, responses: {200: 1}}}};
    const {lane, world, sandbox} = await bootLane(scan, transport);
    await lane.poll();
    const result = lane.diagnostics().last_result;
    ck("gateclosed: finalize missing fails as thread_upload_finalize_unconfirmed",
       result && result.reason === "thread_upload_finalize_unconfirmed", result);
    ck("gateclosed: never records intent", !transport.calls.some(c => c.action === "begin_segment"),
       transport.calls.map(c => c.action));
    ck("gateclosed: never clicks", world.clicks === 0, {clicks: world.clicks});
    ck("gateclosed: upload evidence rides the failure",
       result && result.capture_forensics && result.capture_forensics.upload_counts &&
       result.capture_forensics.upload_counts.init === 1, result && result.capture_forensics);
    ck("gateclosed: capture still detached", sandbox.__captureLog.includes("detach"), sandbox.__captureLog);
  }

  // ── 3.8 mutation evidence rides post-submit outcomes ──
  {
    const transport = transportMock();
    transport.state.nextJobs = [jobSeg2("execute")];
    const scan = {rootVisible: true, replyVisible: false, readConfirmed: false,
      capture: {mutation: {seen: true, truncated: 0,
        mutations: [{seen: true, request_id: "r1", response_status: 200, error_code: null,
          derived: {tweet_rest_id: "2199888877766012928", rate_limit_remaining: null, error_codes: null},
          response_body: "{\"data\":{\"create_tweet\":{}}}"}],
        graphql_tail_sample: {tails: [{query_id: "q", op_name: "CreateTweet", request_id: "r1",
          type: "XHR", at: 1, status: 200, error_code: null}], truncated: 0}}}};
    const {lane} = await bootLane(scan, transport);
    await lane.poll();
    const result = lane.diagnostics().last_result;
    ck("mutation: evidence present on awaiting outcome",
       result && result.status === "awaiting_public_readback" &&
       result.mutation_evidence && result.mutation_evidence.seen === true &&
       result.mutation_evidence.mutations.length === 1 &&
       result.mutation_evidence.mutations[0].response_status === 200 &&
       result.mutation_evidence.mutations[0].derived.tweet_rest_id === "2199888877766012928",
       result && result.mutation_evidence);
    ck("mutation: upload counts ride forensics", result && result.upload_counts && typeof result.upload_counts.init === "number",
       result && result.upload_counts);
  }

  // ── 3.9 capture attach failure: fail-closed before any composer action ──
  {
    const transport = transportMock();
    transport.state.nextJobs = [jobSeg2("execute")];
    const scan = {rootVisible: true, replyVisible: true, readConfirmed: true, capture: {attachFails: true}};
    const {lane, world} = await bootLane(scan, transport);
    await lane.poll();
    const result = lane.diagnostics().last_result;
    ck("capfail: upload_capture_unavailable before intent", result && result.reason === "upload_capture_unavailable", result);
    ck("capfail: never records intent", !transport.calls.some(c => c.action === "begin_segment"));
    ck("capfail: never clicks", world.clicks === 0 && world.openTrustedClicks === 0,
       {clicks: world.clicks, openTrustedClicks: world.openTrustedClicks});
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

  // ── 6.5 post-submit forensics: unconfirmed carries click readings + probe/scan evidence ──
  {
    const transport = transportMock();
    const job = jobSeg2("execute");
    job.expires_at = new Date(Date.now() + 4000).toISOString();
    transport.state.nextJobs = [job];
    const scan = {rootVisible: true, replyVisible: false, readConfirmed: true,
      postSubmit: {dialog_count: 0, toast_texts: ["Something went wrong. Try again."],
        error_toasts: ["Something went wrong. Try again."]}};
    const {lane} = await bootLane(scan, transport);
    await lane.poll();
    const result = lane.diagnostics().last_result;
    ck("forensics: honest awaiting when nothing lands",
       result && result.status === "awaiting_public_readback" && result.reason === "permalink_unconfirmed", result);
    ck("forensics: click readings preserved with aim evidence",
       result && result.click && Array.isArray(result.click.readings) && result.click.readings.length >= 2 &&
       result.click.readings.at(-1) && result.click.readings.at(-1).x === 555 &&
       result.click.readings.at(-1).hit === true && result.click.readings.at(-1).label === "回复",
       result && result.click);
    ck("forensics: post_submit summary carries probe rounds, scan rounds and toast evidence",
       result && result.post_submit &&
       result.post_submit.probe_rounds >= 1 && result.post_submit.scan_rounds >= 1 &&
       Array.isArray(result.post_submit.toast_texts) &&
       result.post_submit.toast_texts.some(t => /Something went wrong/.test(t)) &&
       Array.isArray(result.post_submit.error_toasts) &&
       result.post_submit.error_toasts.some(t => /Something went wrong/.test(t)) &&
       result.post_submit.final_dialog_count === 0 && result.post_submit.toast_link_seen === false,
       result && result.post_submit);
    ck("forensics: no reconcile without verified candidate",
       !transport.calls.some(c => c.action === "reconcile_segment"), transport.calls.map(c => c.action));
  }

  // ── 6.6 toast success link is a discovery candidate but still passes the strict readback gate ──
  {
    const transport = transportMock();
    const job = jobSeg2("execute");
    job.expires_at = new Date(Date.now() + 4000).toISOString();
    transport.state.nextJobs = [job];
    const scan = {rootVisible: true, replyVisible: false, readConfirmed: true,
      postSubmit: {dialog_count: 0, toast_texts: ["Your post was sent. View"],
        toast_status_links: [SEG2_PERMALINK]}};
    const {lane} = await bootLane(scan, transport);
    await lane.poll();
    const result = lane.diagnostics().last_result;
    ck("toastlink: toast candidate settles through strict readback",
       result && result.status === "confirmed" && result.permalink === SEG2_PERMALINK, result);
    const rec = transport.calls.find(c => c.action === "reconcile_segment");
    ck("toastlink: reconcile binds toast-discovered permalink with exact observation",
       rec && rec.index === 2 && rec.observation.permalink === SEG2_PERMALINK &&
       rec.observation.body === SEG2_BODY && rec.observation.parent_url === ROOT_PERMALINK, rec);
    ck("toastlink: summary marks toast link seen",
       result && result.post_submit && result.post_submit.toast_link_seen === true, result && result.post_submit);
  }

  // ── 6.7 wrong toast link never passes: strict readback rejects foreign body ──
  {
    const transport = transportMock();
    const job = jobSeg2("execute");
    job.expires_at = new Date(Date.now() + 4000).toISOString();
    transport.state.nextJobs = [job];
    // toast 链接指向段 3 的 permalink——readback 逐字核对正文必然不符。
    const scan = {rootVisible: true, replyVisible: false, readConfirmed: true,
      postSubmit: {dialog_count: 0, toast_texts: ["Your post was sent. View"],
        toast_status_links: [SEG3_PERMALINK]}};
    const {lane} = await bootLane(scan, transport);
    await lane.poll();
    const result = lane.diagnostics().last_result;
    ck("toastwrong: foreign toast candidate never confirms",
       result && result.status !== "confirmed", result);
    ck("toastwrong: no reconcile on readback mismatch",
       !transport.calls.some(c => c.action === "reconcile_segment"), transport.calls.map(c => c.action));
  }

  // ── 7. static wiring: importScripts, instantiation, alarm poll, telemetry ──
  {
    const bg = fs.readFileSync(path.join(EXT, "background.js"), "utf8");
    ck("wiring: x-post-forms imported", /importScripts\("x-post-forms\.js"\)/.test(bg));
    ck("wiring: x-thread-transport imported", /importScripts\("x-thread-transport\.js"\)/.test(bg));
    ck("wiring: lane instantiated", /YangmaoXThreadTransport\.create\(\{/.test(bg));
    ck("wiring: lane polled in alarm", /xThreadTransport\.poll\(\)/.test(bg));
    ck("wiring: lane in telemetry diagnostics", /x_thread_transport:xThreadTransport\.diagnostics/.test(bg));
    const xt = fs.readFileSync(path.join(EXT, "x-thread-transport.js"), "utf8");
    ck("wiring: lane diagnostics expose live busy state", /diagnostics:\s*\(\)\s*=>\s*\(\{[\s\S]*?busy,/.test(xt));
    ck("wiring: composer machinery passed to lane", /stops,inspect,typeComposerBody,/.test(bg));
    ck("wiring: debugger session arbitrator passed to lane", /typeComposerBody,[\s\S]{0,40}debuggerSessions,/.test(bg));
    ck("wiring: upload capture factory passed to lane", /debuggerSessions,tabLedger,createUploadCapture,/.test(bg));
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
    ck("lane: reply opener does not use synthetic DOM click", !/trigger\.click\(\)/.test(lane));
    ck("lane: trusted click uses debugger mouse input", /Input\.dispatchMouseEvent/.test(lane) &&
      /mousePressed/.test(lane) && /mouseReleased/.test(lane));
    const canonicalQuoteSelector = 'div[role="link"],[data-testid="quoteTweet"],[data-testid="quote_tweet"]';
    const bareQuoteSelector = "'[role=\"link\"],[data-testid=\"quoteTweet\"]";
    const quoteSelectorFiles = {
      "x-thread-transport.js": [lane, 2],
      "x-read-scan.js": [fs.readFileSync(path.join(EXT, "x-read-scan.js"), "utf8"), 2],
      "x-post-metrics-reader.js": [fs.readFileSync(path.join(EXT, "x-post-metrics-reader.js"), "utf8"), 2],
      "article-quote.js": [fs.readFileSync(path.join(EXT, "article-quote.js"), "utf8"), 1],
    };
    const selectorDrift = Object.entries(quoteSelectorFiles).map(([file, [src, minimum]]) => ({
      file,
      canonical_count: src.split(canonicalQuoteSelector).length - 1,
      minimum,
      bare_quote_selector: src.includes(bareQuoteSelector),
    })).filter(row => row.canonical_count < row.minimum || row.bare_quote_selector);
    const articlesSrc = fs.readFileSync(path.join(EXT, "articles.js"), "utf8");
    const articlesQuoteSelector = '[data-testid="quoteTweet"],[data-testid="quote_tweet"],div[role="link"]';
    ck("lane: quote extraction selectors stay canonical and never self-match a[role=link]",
       selectorDrift.length === 0 &&
       !articlesSrc.includes('[data-testid="quoteTweet"],[role="link"]') &&
       articlesSrc.split(articlesQuoteSelector).length - 1 >= 3,
       selectorDrift);
  }

  if (JSDOM) {
  // ── 9. real identity-proof contract on production-shaped pages ──
  // 旧车道在 /compose/post 上以 inPage(account, null) 探身份：exact_url 恒
  // false（该页永不 confirmed），页壳任何矛盾锚点都按「矛盾优先」判 wrong。
  {
    const home = makeProofPage(HOME_PAGE_HTML, HOME_URL, "1".repeat(32));
    const hp = home.window.YangmaoIdentityProof.inPage("@ymtuanlive", HOME_URL);
    ck("proof: production-shaped home confirms with exact URL",
       hp.verdict === "confirmed" && hp.exact_url === true && hp.dialogs === 0 && hp.hits >= 2, hp);
    const homeNull = home.window.YangmaoIdentityProof.inPage("@ymtuanlive", null);
    ck("proof: home with null URL can never confirm (exact_url contract)",
       homeNull.verdict !== "confirmed" && homeNull.exact_url === false, homeNull);

    const clean = makeProofPage(COMPOSE_CLEAN_HTML, COMPOSE_URL, "2".repeat(32));
    const cpNull = clean.window.YangmaoIdentityProof.inPage("@ymtuanlive", null);
    ck("proof: clean /compose/post with null URL is not confirmed",
       cpNull.verdict === "unconfirmed" && cpNull.exact_url === false, cpNull);
    const cpExact = clean.window.YangmaoIdentityProof.inPage("@ymtuanlive", COMPOSE_URL);
    ck("proof: even exact /compose/post URL cannot confirm (visible dialog blocks)",
       cpExact.verdict !== "confirmed" && cpExact.dialogs >= 1, cpExact);

    const dirty = makeProofPage(COMPOSE_DIRTY_HTML, COMPOSE_URL, "3".repeat(32));
    const dpNull = dirty.window.YangmaoIdentityProof.inPage("@ymtuanlive", null);
    ck("proof: /compose/post footer static links are not account-row contradictions",
       dpNull.verdict !== "wrong" &&
       !dpNull.evidence.some(e => e.signal === "account_row_href" && e.state === "contradiction" && e.href === "/tos"),
       dpNull);
    const sidebar = makeProofPage(HOME_SIDEBAR_RECOMMENDATIONS_HTML, HOME_URL, "5".repeat(32));
    const sp = sidebar.window.YangmaoIdentityProof.inPage("@ymtuanlive", HOME_URL);
    ck("proof: sidebar who-to-follow recommendations do not contradict own account",
       sp.verdict === "confirmed" && sp.contradictions === 0 &&
       !sp.evidence.some(e => e.state === "contradiction" && (e.href === "/recommended" || (e.handles || []).includes("@recommended"))),
       sp);
    const siblingRoot = makeProofPage(HOME_SIBLING_RECOMMENDATION_ROOT_HTML, HOME_URL, "7".repeat(32));
    const srp = siblingRoot.window.YangmaoIdentityProof.inPage("@ymtuanlive", HOME_URL);
    ck("proof: body-level sibling recommendation root does not contradict own account",
       srp.verdict === "confirmed" && srp.contradictions === 0 &&
       !srp.evidence.some(e => e.state === "contradiction" &&
         (e.handles || []).some(h => ["@zhngly165618", "@satoruxgojo7", "@elonmusk"].includes(h))),
       srp);
    const profileTabs = makeProofPage(PROFILE_TABS_NAV_HTML, PROFILE_TABS_NAV_URL, "a".repeat(32));
    const ptp = profileTabs.window.YangmaoIdentityProof.inPage("@ymtuanlive", PROFILE_TABS_NAV_URL);
    ck("proof: profile-page tab nav does not contradict own account",
       ptp.verdict === "confirmed" && ptp.contradictions === 0 &&
       !ptp.evidence.some(e => e.signal === "nav_profile_href" && e.state === "contradiction" && e.href === "/ai_earlybird"),
       ptp);
    const overlay = makeProofPage(HOME_OVERLAY_RECOMMENDATIONS_HTML, HOME_URL, "6".repeat(32));
    const op = overlay.window.YangmaoIdentityProof.inPage("@ymtuanlive", HOME_URL);
    ck("proof: hovercard/dm/dialog profile links are not account-row contradictions",
       op.verdict !== "wrong" && op.contradictions === 0 &&
       !op.evidence.some(e => e.state === "contradiction" &&
         ["/hovercarduser", "/dmuser", "/dialoguser"].includes(e.href)),
       op);
    const wrongHome = makeProofPage(HOME_WRONG_HTML, HOME_URL, "4".repeat(32));
    const wp = wrongHome.window.YangmaoIdentityProof.inPage("@ymtuanlive", HOME_URL);
    ck("proof: wrong-account home yields wrong with wrong_handle",
       wp.verdict === "wrong" && wp.wrong_handle === "@otheruser", wp);
  }

  // ── 10. root lane with real identity-proof pages: confirm on exact /home first, then compose ──
  {
    const transport = transportMock();
    transport.state.nextJobs = [jobRoot("execute")];
    const scan = {rootVisible: true, replyVisible: true, readConfirmed: true};
    const pages = {
      [HOME_URL]: makeProofPage(HOME_PAGE_HTML, HOME_URL, "1".repeat(32)),
      [COMPOSE_URL]: makeProofPage(COMPOSE_DIRTY_HTML, COMPOSE_URL, "2".repeat(32)),
    };
    const homeProof = pages[HOME_URL].window.YangmaoIdentityProof.inPage("@ymtuanlive", HOME_URL);
    const {lane, world} = await bootLane(scan, transport, pages);
    await lane.poll();
    const diag = lane.diagnostics();
    const result = diag.last_result;
    ck("realid: root reaches confirmed", result && result.status === "confirmed" && result.permalink === ROOT_PERMALINK, result);
    ck("realid: identity proof only runs against exact home URL", world.identityCalls.length >= 1 &&
       world.identityCalls.every(c => c.expected_url === HOME_URL), world.identityCalls);
    ck("realid: home visited before compose",
       world.navigations[0] === HOME_URL && world.navigations.includes(COMPOSE_URL) &&
       world.navigations.indexOf(HOME_URL) < world.navigations.indexOf(COMPOSE_URL), world.navigations);
    ck("realid: composer phase receives carried confirmed identity_proof",
       world.inspectCalls.filter(c => c.phase === "composer").length >= 1 &&
       world.inspectCalls.filter(c => c.phase === "composer").every(c => c.identity_verdict === "confirmed"),
       world.inspectCalls);
    ck("realid: seed carries home display_name",
       world.seeds.length >= 1 && world.seeds.every(s => s.account === "@ymtuanlive" &&
         s.displayName === homeProof.display_name && s.displayName === "羊毛团 | Dibo @ymtuanlive"),
       {seeds: world.seeds, homeDisplay: homeProof.display_name});
    ck("realid: exactly one click and one begin_root", world.clicks === 1 &&
       transport.calls.filter(c => c.action === "begin_root").length === 1,
       {clicks: world.clicks, actions: transport.calls.map(c => c.action)});
  }

  // ── 10.5 reconcile-only root discovery: folded long post still yields its permalink ──
  {
    const longBody = "OpenAI 额度连着 4 天重置！这是一段需要完整公开回读核验的长串帖首段。" +
      "后续内容".repeat(90);
    const statusId = ROOT_PERMALINK.match(/\/(\d+)$/)[1];
    const visiblePrefix = longBody.slice(0, 120);
    const profileHtml = "<main>" + xArticleUntimedStatusLinkHtml(statusId, visiblePrefix + " … Show more") + "</main>";
    const detailHtml = "<main>" + xDetailRoleLinkArticleHtml(statusId, longBody) + "</main>";
    const transport = transportMock({rootBody: longBody});
    transport.state.nextJobs = [jobRoot("reconcile", longBody)];
    const scan = {realScanner: true};
    const pages = {
      ["https://x.com/ymtuanlive"]: makeProofPage(profileHtml, "https://x.com/ymtuanlive", "8".repeat(32)),
      [ROOT_PERMALINK]: makeProofPage(detailHtml, ROOT_PERMALINK, "9".repeat(32)),
    };
    const {lane, world} = await bootLane(scan, transport, pages);
    await lane.poll();
    const result = lane.diagnostics().last_result;
    ck("longroot: reconcile-only folded profile post reaches confirmed",
       result && result.status === "confirmed" && result.permalink === ROOT_PERMALINK, result);
    ck("longroot: reconcile-only never clicks or re-begins", world.clicks === 0 &&
       !transport.calls.some(c => c.action === "begin_root" || c.action === "begin_segment"),
       {clicks: world.clicks, actions: transport.calls.map(c => c.action)});
    const rec = transport.calls.find(c => c.action === "reconcile_segment");
    ck("longroot: reconciliation carries the discovered permalink and exact full body",
       rec && rec.observation && rec.observation.permalink === ROOT_PERMALINK && rec.observation.body === longBody,
       rec && rec.observation && {permalink: rec.observation.permalink, body_len: rec.observation.body.length});
    ck("longroot: text-only root reports zero loaded media to the backend ledger",
       rec && rec.observation && rec.observation.image_count === 0 && rec.observation.loaded_image_count === 0,
       rec && rec.observation && {image_count: rec.observation.image_count, loaded_image_count: rec.observation.loaded_image_count});
  }

  // ── 10.57 issue #401: profile scan keeps ordinary a[role=link] permalinks and excludes quote cards ──
  {
    const body = "Issue 401 首段扫描回归：本帖时间戳是 a role link。";
    const statusId = "2139000000000000001";
    const expectedPermalink = "https://x.com/ymtuanlive/status/" + statusId;
    const quote = `<div role="link" tabindex="0"><a href="/other/status/999">
      <time datetime="2027-01-02T00:30:00Z">2h</time></a>
      <div data-testid="tweetText">引用卡里的他人正文</div></div>`;
    const profileHtml = "<main>" + xProfileRoleLinkArticleHtml(statusId, body, quote) + "</main>";
    const transport = transportMock({rootBody: body});
    const job = jobRoot("reconcile", body);
    job.expires_at = new Date(Date.now() + 2500).toISOString();
    transport.state.nextJobs = [job];
    const scan = {realScanner: true};
    const pages = {
      ["https://x.com/ymtuanlive"]: makeProofPage(profileHtml, "https://x.com/ymtuanlive", "401a".padEnd(32, "0")),
    };
    const {lane, world} = await bootLane(scan, transport, pages);
    await lane.poll();
    const rootScan = world.scanResults.find(entry => entry.spec.mode === "find_root");
    ck("issue401: scanPostsInPage keeps the a[role=link] permalink",
       rootScan && rootScan.result.permalink === expectedPermalink,
       rootScan && rootScan.result);
    ck("issue401: scan telemetry counts one own permalink/status link",
       rootScan && rootScan.result.scan && rootScan.result.scan.status_link_count >= 1 &&
       rootScan.result.scan.permalink_count >= 1 && rootScan.result.scan.timed_status_link_count >= 1,
       rootScan && rootScan.result.scan);
    ck("issue401: quote-card foreign status link stays excluded",
       rootScan && rootScan.result.scan && rootScan.result.scan.status_link_count === 1 &&
       rootScan.result.permalink !== "https://x.com/other/status/999",
       rootScan && {permalink: rootScan.result.permalink, scan: rootScan.result.scan});
  }

  // ── 10.56 quote cards remain fatal even though ordinary a[role=link] self links are accepted ──
  {
    const longBody = "引用卡形状闸回归：" + "正文内容".repeat(90);
    const statusId = ROOT_PERMALINK.match(/\/(\d+)$/)[1];
    const visiblePrefix = longBody.slice(0, 120);
    const quote = `<div role="link" tabindex="0"><a href="/otheruser/status/2137900000000000001">
      <time datetime="2026-12-29T12:00:00.000Z">2h</time></a>
      <div data-testid="tweetText">被引用的另一帖</div></div>`;
    const profileHtml = "<main>" + xArticleUntimedStatusLinkHtml(statusId, visiblePrefix + " … Show more") + "</main>";
    const detailHtml = "<main>" + xDetailRoleLinkArticleHtml(statusId, longBody, quote) + "</main>";
    const transport = transportMock({rootBody: longBody});
    transport.state.nextJobs = [jobRoot("reconcile", longBody)];
    const scan = {realScanner: true};
    const pages = {
      ["https://x.com/ymtuanlive"]: makeProofPage(profileHtml, "https://x.com/ymtuanlive", "e".repeat(32)),
      [ROOT_PERMALINK]: makeProofPage(detailHtml, ROOT_PERMALINK, "f".repeat(32)),
    };
    const {lane} = await bootLane(scan, transport, pages);
    await lane.poll();
    const result = lane.diagnostics().last_result;
    ck("quoteroot: quote card still fails closed with a structured shape reason",
       result && result.status === "awaiting_public_readback" &&
       String(result.reason || "").startsWith("public_root_relation_unconfirmed:related_in_root"),
       result);
    ck("quoteroot: shape rejection happens before backend reconciliation",
       !transport.calls.some(c => c.action === "reconcile_segment"), transport.calls.map(c => c.action));
  }

  // ── 10.55 scan failure evidence exposes bounded row counts without copying post text ──
  {
    const longBody = "扫描诊断回归：" + "没有命中".repeat(80);
    const profileHtml = "<main>" + xArticleHtml("2137900342604144877", "回复 @ymtuanlive 这是正文不是回复上下文") + "</main>";
    const transport = transportMock({rootBody: longBody});
    const job = jobRoot("reconcile", longBody);
    job.expires_at = new Date(Date.now() + 2500).toISOString();
    transport.state.nextJobs = [job];
    const scan = {realScanner: true};
    const pages = {
      ["https://x.com/ymtuanlive"]: makeProofPage(profileHtml, "https://x.com/ymtuanlive", "c".repeat(32)),
    };
    const {lane} = await bootLane(scan, transport, pages);
    await lane.poll();
    const result = lane.diagnostics().last_result;
    const det = result?.evidence?.observed?.detection;
    ck("scandiag: missing candidate remains honest awaiting", result && result.status === "awaiting_public_readback", result);
    ck("scandiag: evidence carries bounded scan counts",
       det && det.phase === "discover_candidate" && det.mode === "find_root" &&
       det.article_count === 1 && det.permalink_count === 1 && det.status_link_count === 1 &&
       det.timed_status_link_count === 1 && det.author_match_count === 1 &&
       det.reply_context_count === 0 && det.eligible_count === 1 && det.exact_count === 0 &&
       det.folded_count === 0 && typeof det.max_overlap === "number" && det.scan_error === null,
       det);
    ck("scandiag: overlap rows carry no post body text",
       det && Array.isArray(det.overlap_rows) && det.overlap_rows.every(row =>
         !("body" in row) && typeof row.probe_len === "number" && typeof row.overlap === "number"),
       det?.overlap_rows);
  }

  // ── 10.6 reconcile-only root discovery: virtualized timeline reveals the folded post after scrolling ──
  {
    const longBody = "OpenAI 额度连着 4 天重置！虚拟化时间线根因回归。" + "后续内容".repeat(90);
    const statusId = ROOT_PERMALINK.match(/\/(\d+)$/)[1];
    const visiblePrefix = longBody.slice(0, 120);
    const initialHtml = "<main>" + xArticleHtml("2137900342604144877", "另一条更新") + "</main>";
    const detailHtml = "<main>" + xArticleHtml(statusId, longBody) + "</main>";
    const profile = makeProofPage(initialHtml, "https://x.com/ymtuanlive", "a".repeat(32));
    let revealed = false;
    let profileScrolls = 0;
    Object.defineProperty(profile.window, "innerHeight", {value: 800, configurable: true});
    Object.defineProperty(profile.window, "scrollY", {value: 0, writable: true, configurable: true});
    profile.window.scrollBy = (x, y) => {
      profile.window.scrollY += y;
      profileScrolls++;
      if (!revealed && profileScrolls >= 7) {
        revealed = true;
        profile.window.document.querySelector("main").insertAdjacentHTML("beforeend",
          xArticleUntimedStatusLinkHtml(statusId, visiblePrefix + " … Show more"));
      }
    };
    const transport = transportMock({rootBody: longBody});
    const job = jobRoot("reconcile", longBody);
    job.expires_at = new Date(Date.now() + 12000).toISOString();
    transport.state.nextJobs = [job];
    const scan = {realScanner: true};
    const pages = {
      ["https://x.com/ymtuanlive"]: profile,
      [ROOT_PERMALINK]: makeProofPage(detailHtml, ROOT_PERMALINK, "b".repeat(32)),
    };
    const {lane} = await bootLane(scan, transport, pages);
    await lane.poll();
    const result = lane.diagnostics().last_result;
    ck("virtualroot: folded candidate below the first viewport is discovered after read-only scrolling",
       result && result.status === "confirmed" && result.permalink === ROOT_PERMALINK, result);
    ck("virtualroot: discovery actually scrolled", revealed === true, {revealed});
  }

  // ── 10.7 bare Chinese「回复 @…」reply context drives discovery and exact readback ──
  {
    const rootId = ROOT_PERMALINK.match(/\/(\d+)$/)[1];
    const seg2Id = SEG2_PERMALINK.match(/\/(\d+)$/)[1];
    const context = `回复 <a href="/ymtuanlive">@ymtuanlive</a>`;
    const parentHtml = "<main>" +
      xReplyContextArticleHtml(rootId, ROOT_BODY, "parent") +
      xSelfReplyArticleHtml(seg2Id, SEG2_BODY, context) +
      "</main>";
    const replyHtml = "<main>" +
      xReplyContextArticleHtml(rootId, ROOT_BODY, "parent-context") +
      xSelfReplyArticleHtml(seg2Id, SEG2_BODY, context) +
      "</main>";
    const transport = transportMock();
    transport.state.nextJobs = [jobSeg2("reconcile")];
    const scan = {realScanner: true};
    const pages = {
      [ROOT_PERMALINK]: makeProofPage(parentHtml, ROOT_PERMALINK, "7".repeat(32)),
      [SEG2_PERMALINK]: makeProofPage(replyHtml, SEG2_PERMALINK, "8".repeat(32)),
    };
    const {lane, world} = await bootLane(scan, transport, pages);
    await lane.poll();
    const result = lane.diagnostics().last_result;
    ck("barectx: segment reconcile reaches confirmed",
       result && result.status === "confirmed" && result.index === 2 && result.permalink === SEG2_PERMALINK, result);
    ck("barectx: no click or re-begin during reconcile-only",
       world.clicks === 0 && !transport.calls.some(c => c.action === "begin_segment"),
       {clicks: world.clicks, actions: transport.calls.map(c => c.action)});
    const rec = transport.calls.find(c => c.action === "reconcile_segment");
    ck("barectx: backend observation binds exact parent and permalink",
       rec && rec.observation.parent_url === ROOT_PERMALINK && rec.observation.permalink === SEG2_PERMALINK,
       rec && rec.observation);
  }

  // ── 10.8 生产形态（2026-12-30 扫描 181/183 实证）：线程页直接回复无「回复 @…」
  //    上下文行、长帖折叠带「显示更多」尾；详情页焦距行无上下文但父帖在上方。
  {
    const rootId = ROOT_PERMALINK.match(/\/(\d+)$/)[1];
    const seg2Id = SEG2_PERMALINK.match(/\/(\d+)$/)[1];
    const longBody = "头条展开·OpenAI 第四次圣诞重置：Codex 团队的 Tibo 前一天预告，" +
      "太平洋时间 12-28 16:00 按下开关。" + "后续细节逐字展开。".repeat(24);
    const folded = longBody.slice(0, 140) + " 显示更多";
    // 生产线程页：根帖 + 外人回复 + 作者自己的另一条不相干回复 + 目标回复，
    // 全部没有任何回复上下文行；目标回复正文折叠。
    const noCtxSelf = (statusId, body) => `<article data-testid="tweet"><div><a href="/ymtuanlive"><span>羊毛团 | Dibo</span></a>
      <a href="/ymtuanlive"><span>@ymtuanlive</span></a>
      <a href="/ymtuanlive/status/${statusId}"><time datetime="2026-12-30T03:03:56.000Z">19m</time></a></div>
      <div data-testid="tweetText" dir="auto" lang="zh">${body}</div></article>`;
    const foreignReply = `<article data-testid="tweet"><div><a href="/kuk47377341"><span>Kithe</span></a>
      <a href="/kuk47377341/status/2137905994244165774"><time datetime="2026-12-30T01:12:00.000Z">2h</time></a></div>
      <div data-testid="tweetText" dir="auto">Kimi 那价格是真香啊</div></article>`;
    const otherSelfReply = noCtxSelf("2137900000000000099", "作者回复外人的另一条不相干内容，正文完全不同。");
    const parentHtml = "<main>" +
      xReplyContextArticleHtml(rootId, ROOT_BODY, "parent") +
      foreignReply +
      otherSelfReply +
      noCtxSelf(seg2Id, folded) +
      "</main>";
    // 生产详情页：父帖在上方上下文区（canonical timed 链接），焦距回复全文
    // 展开、时间戳在 canonical status 链接里，同样没有回复上下文行。
    const detailHtml = "<main>" +
      xReplyContextArticleHtml(rootId, ROOT_BODY, "parent-context") +
      xDetailRoleLinkArticleHtml(seg2Id, longBody) +
      "</main>";
    const transport = transportMock();
    transport.state.nextJobs = [{...jobSeg2("reconcile"), body: longBody}];
    const scan = {realScanner: true};
    const pages = {
      [ROOT_PERMALINK]: makeProofPage(parentHtml, ROOT_PERMALINK, "a".repeat(32)),
      [SEG2_PERMALINK]: makeProofPage(detailHtml, SEG2_PERMALINK, "b".repeat(32)),
    };
    const {lane, world} = await bootLane(scan, transport, pages);
    await lane.poll();
    const result = lane.diagnostics().last_result;
    ck("prodshape: no-context folded thread reply is discovered and confirmed",
       result && result.status === "confirmed" && result.index === 2 && result.permalink === SEG2_PERMALINK, result);
    ck("prodshape: no click or re-begin during reconcile-only",
       world.clicks === 0 && !transport.calls.some(c => c.action === "begin_segment"),
       {clicks: world.clicks, actions: transport.calls.map(c => c.action)});
    const rec = transport.calls.find(c => c.action === "reconcile_segment");
    ck("prodshape: observation binds exact parent, permalink and full unfolded body",
       rec && rec.observation.parent_url === ROOT_PERMALINK && rec.observation.permalink === SEG2_PERMALINK &&
       rec.observation.body === longBody,
       rec && {parent: rec.observation.parent_url, permalink: rec.observation.permalink, body_len: (rec.observation.body || "").length});
  }

  // ── 10.9 负形态：位置证据不得放行正文不符的作者行（防误吞无关回复）──
  {
    const rootId = ROOT_PERMALINK.match(/\/(\d+)$/)[1];
    const noCtxSelf = (statusId, body) => `<article data-testid="tweet"><div><a href="/ymtuanlive"><span>羊毛团 | Dibo</span></a>
      <a href="/ymtuanlive"><span>@ymtuanlive</span></a>
      <a href="/ymtuanlive/status/${statusId}"><time datetime="2026-12-30T03:03:56.000Z">19m</time></a></div>
      <div data-testid="tweetText" dir="auto" lang="zh">${body}</div></article>`;
    const parentHtml = "<main>" +
      xReplyContextArticleHtml(rootId, ROOT_BODY, "parent") +
      noCtxSelf("2137900000000000099", "作者的另一条回复，正文与本段完全不符。") +
      "</main>";
    const transport = transportMock();
    transport.state.nextJobs = [{...jobSeg2("reconcile"),
      expires_at: new Date(Date.now() + 5000).toISOString()}];
    const scan = {realScanner: true};
    const pages = {
      [ROOT_PERMALINK]: makeProofPage(parentHtml, ROOT_PERMALINK, "c".repeat(32)),
    };
    const {lane} = await bootLane(scan, transport, pages);
    await lane.poll();
    const result = lane.diagnostics().last_result;
    ck("negshape: mismatched body below parent never confirms",
       !result || result.status !== "confirmed", result);
    ck("negshape: backend reconcile never called for mismatched body",
       !transport.calls.some(c => c.action === "reconcile_segment"),
       transport.calls.map(c => c.action));
  }

  // ── 11. wrong account on home: rejected at the identity gate with anchors, no side effects ──
  {
    const transport = transportMock();
    transport.state.nextJobs = [jobRoot("execute")];
    const scan = {rootVisible: true, replyVisible: true, readConfirmed: true};
    const pages = {
      [HOME_URL]: makeProofPage(HOME_WRONG_HTML, HOME_URL, "4".repeat(32)),
      [COMPOSE_URL]: makeProofPage(COMPOSE_DIRTY_HTML, COMPOSE_URL, "5".repeat(32)),
    };
    const {lane, world} = await bootLane(scan, transport, pages);
    await lane.poll();
    const diag = lane.diagnostics();
    const result = diag.last_result;
    ck("wronghome: not_submitted wrong_account", result && result.status === "not_submitted" &&
       result.reason === "wrong_account" && result.intent_recorded === false, result);
    ck("wronghome: never navigates to compose", !world.navigations.includes(COMPOSE_URL) &&
       world.navigations[0] === HOME_URL, world.navigations);
    ck("wronghome: zero begin/click", world.clicks === 0 &&
       transport.calls.filter(c => c.action === "begin_root" || c.action === "begin_segment").length === 0,
       transport.calls.map(c => c.action));
    ck("wronghome: identity proof carries contradiction anchor", result?.identity_proof?.verdict === "wrong" &&
       result.identity_proof.wrong_handle === "@otheruser", result?.identity_proof);
    const ev = result?.evidence;
    ck("wronghome: evidence expected vs observed anchors",
       ev && ev.expected && ev.expected.account === "@ymtuanlive" && ev.expected.target_url === HOME_URL &&
       ev.expected.phase === "identity_home" && ev.observed && ev.observed.reason === "wrong_account" &&
       ev.observed.tab_url === HOME_URL && ev.observed.identity && ev.observed.identity.verdict === "wrong" &&
       ev.observed.identity.wrong_handle === "@otheruser" && ev.observed.identity.contradictions >= 1 &&
       Array.isArray(ev.observed.identity.signals) && ev.observed.identity.signals.some(s => s.state === "contradiction"),
       ev);
    ck("wronghome: recent_results records the failure", Array.isArray(diag.recent_results) &&
       diag.recent_results.length === 1 &&
       diag.recent_results[0].status === "not_submitted" && diag.recent_results[0].reason === "wrong_account" &&
       diag.recent_results[0].index === 1 && typeof diag.recent_results[0].at === "string", diag.recent_results);
  }

  // ── 12. reply segment (seg2) with real identity-proof pages: home confirm first, parent path gate ──
  {
    const transport = transportMock();
    transport.state.nextJobs = [jobSeg2("execute")];
    const scan = {rootVisible: true, replyVisible: true, readConfirmed: true};
    const pages = {
      [HOME_URL]: makeProofPage(HOME_PAGE_HTML, HOME_URL, "1".repeat(32)),
      [COMPOSE_URL]: makeProofPage(COMPOSE_DIRTY_HTML, COMPOSE_URL, "2".repeat(32)),
    };
    const {lane, world} = await bootLane(scan, transport, pages);
    await lane.poll();
    const result = lane.diagnostics().last_result;
    const parentPath = new URL(ROOT_PERMALINK).pathname;
    ck("replyid: seg2 confirmed via home-confirmed identity",
       result && result.status === "confirmed" && result.index === 2, result);
    ck("replyid: identity proof only runs against exact home URL", world.identityCalls.length >= 1 &&
       world.identityCalls.every(c => c.expected_url === HOME_URL), world.identityCalls);
    ck("replyid: home visited before parent", world.navigations.indexOf(HOME_URL) >= 0 &&
       world.navigations.indexOf(HOME_URL) < world.navigations.indexOf(ROOT_PERMALINK), world.navigations);
    ck("replyid: reply composer path is the parent permalink path (inspect wrong_composer gate)",
       world.inspectCalls.filter(c => c.phase === "composer").length >= 1 &&
       world.inspectCalls.filter(c => c.phase === "composer").every(c => c.compose_path === parentPath),
       {parentPath, inspectCalls: world.inspectCalls});
    ck("replyid: composer phase carries confirmed identity_proof",
       world.inspectCalls.filter(c => c.phase === "composer").every(c => c.identity_verdict === "confirmed"),
       world.inspectCalls);
  }

  // ── 12.5 seg3 reply opener: untimed canonical links must select the focal parent,
  // not the parent-context article rendered above it on a reply detail page ──
  {
    const rootId = ROOT_PERMALINK.match(/\/(\d+)$/)[1];
    const seg2Id = SEG2_PERMALINK.match(/\/(\d+)$/)[1];
    const detailHtml = "<main>" +
      xReplyContextArticleHtml(rootId, ROOT_BODY, "root-context") +
      xReplyContextArticleHtml(seg2Id, SEG2_BODY, "focal-parent") +
      "</main>";
    const parentPage = makeProofPage(detailHtml, SEG2_PERMALINK, "d".repeat(32));
    layoutReplyButtons(parentPage);
    parentPage.window.document.querySelectorAll('[data-testid="reply"]').forEach(button =>
      button.addEventListener("click", () => {
        parentPage.window.clickedReplyMarker = button.getAttribute("data-marker");
      }));
    const transport = transportMock();
    transport.state.nextJobs = [jobSeg3("execute")];
    const scan = {rootVisible: true, replyVisible: true, readConfirmed: true, realReplyTrigger: true};
    const pages = {
      [HOME_URL]: makeProofPage(HOME_PAGE_HTML, HOME_URL, "1".repeat(32)),
      [SEG2_PERMALINK]: parentPage,
    };
    const {lane} = await bootLane(scan, transport, pages);
    await lane.poll();
    const result = lane.diagnostics().last_result;
    ck("replyparent: canonical opener clicks the focal parent, not context above it",
       parentPage.window.clickedReplyMarker === "focal-parent",
       {clicked: parentPage.window.clickedReplyMarker});
    ck("replyparent: seg3 reaches confirmed through the correctly bound parent",
       result && result.status === "confirmed" && result.index === 3 && result.permalink === SEG3_PERMALINK,
       result);
  }

  // ── 12.65 issue #401: reply opener is not blinded by a[role=link] self permalinks ──
  {
    const rootId = ROOT_PERMALINK.match(/\/(\d+)$/)[1];
    const seg2Id = SEG2_PERMALINK.match(/\/(\d+)$/)[1];
    const quote = `<div role="link" tabindex="0"><a href="/other/status/999">
      <time datetime="2027-01-02T00:30:00Z">2h</time></a>
      <div data-testid="tweetText">引用卡里的他人正文</div></div>`;
    const detailHtml = "<main>" +
      xReplyContextArticleHtml(rootId, ROOT_BODY, "root-context") +
      xReplyContextRoleLinkArticleHtml(seg2Id, SEG2_BODY, "focal-parent", quote) +
      "</main>";
    const parentPage = makeProofPage(detailHtml, SEG2_PERMALINK, "401b".padEnd(32, "0"));
    layoutReplyButtons(parentPage);
    parentPage.window.document.querySelectorAll('[data-testid="reply"]').forEach(button =>
      button.addEventListener("click", () => {
        parentPage.window.clickedReplyMarker = button.getAttribute("data-marker");
      }));
    const transport = transportMock();
    transport.state.nextJobs = [jobSeg3("execute")];
    const scan = {rootVisible: true, replyVisible: true, readConfirmed: true, realReplyTrigger: true};
    const pages = {
      [HOME_URL]: makeProofPage(HOME_PAGE_HTML, HOME_URL, "1".repeat(32)),
      [SEG2_PERMALINK]: parentPage,
    };
    const {lane} = await bootLane(scan, transport, pages);
    await lane.poll();
    const result = lane.diagnostics().last_result;
    ck("issue401: replyTriggerTarget hits the exact a[role=link] parent row",
       parentPage.window.clickedReplyMarker === "focal-parent",
       {clicked: parentPage.window.clickedReplyMarker, result});
    ck("issue401: reply opener is not diverted to the embedded quote card",
       parentPage.window.clickedReplyMarker !== "root-context" &&
       result && result.status === "confirmed" && result.index === 3,
       {clicked: parentPage.window.clickedReplyMarker, result});
  }

  // ── 12.6 reply opener waits through late canonical-link hydration ──
  {
    const rootId = ROOT_PERMALINK.match(/\/(\d+)$/)[1];
    const seg2Id = SEG2_PERMALINK.match(/\/(\d+)$/)[1];
    const detailHtml = "<main>" +
      xReplyContextArticleHtml(rootId, ROOT_BODY, "root-context") +
      xReplyContextArticleNoStatusLinkHtml(SEG2_BODY, "focal-parent") +
      "</main>";
    const parentPage = makeProofPage(detailHtml, SEG2_PERMALINK, "d".repeat(32));
    layoutReplyButtons(parentPage);
    parentPage.window.setTimeout(() => {
      const focal = parentPage.window.document.querySelectorAll('article[data-testid="tweet"]')[1];
      focal?.querySelector("div")?.insertAdjacentHTML("beforeend",
        `<a href="/ymtuanlive/status/${seg2Id}" aria-label="打开帖子" hidden><span>帖子</span></a>`);
    }, 1);
    parentPage.window.document.querySelectorAll('[data-testid="reply"]').forEach(button =>
      button.addEventListener("click", () => {
        parentPage.window.clickedReplyMarker = button.getAttribute("data-marker");
      }));
    const transport = transportMock();
    transport.state.nextJobs = [jobSeg3("execute")];
    const scan = {rootVisible: true, replyVisible: true, readConfirmed: true, realReplyTrigger: true};
    const pages = {
      [HOME_URL]: makeProofPage(HOME_PAGE_HTML, HOME_URL, "1".repeat(32)),
      [SEG2_PERMALINK]: parentPage,
    };
    const {lane} = await bootLane(scan, transport, pages);
    await lane.poll();
    const result = lane.diagnostics().last_result;
    ck("lateparent: canonical opener waits for late link hydration and clicks focal parent",
       parentPage.window.clickedReplyMarker === "focal-parent",
       {clicked: parentPage.window.clickedReplyMarker, result});
    ck("lateparent: seg3 reaches confirmed after hydration wait",
       result && result.status === "confirmed" && result.index === 3 && result.permalink === SEG3_PERMALINK,
       result);
  }

  } else {
    console.log("x-thread-transport-check: jsdom unavailable (checks/harness-env/node_modules/jsdom); real identity-proof fixture sections skipped");
  }

  // ── 13. non-wrong failures also carry evidence: home_account_unconfirmed + access_stop ──
  if (JSDOM) {
    const transport = transportMock();
    transport.state.nextJobs = [jobRoot("execute")];
    const scan = {rootVisible: true, replyVisible: true, readConfirmed: true};
    const pages = {
      [HOME_URL]: makeProofPage(HOME_THIN_HTML, HOME_URL, "6".repeat(32)),
      [COMPOSE_URL]: makeProofPage(COMPOSE_DIRTY_HTML, COMPOSE_URL, "7".repeat(32)),
    };
    const {lane, world} = await bootLane(scan, transport, pages);
    await lane.poll();
    const result = lane.diagnostics().last_result;
    ck("unconfirmed: home_account_unconfirmed without compose/click",
       result && result.status === "not_submitted" && result.reason === "home_account_unconfirmed" &&
       result.intent_recorded === false && !world.navigations.includes(COMPOSE_URL) && world.clicks === 0, result);
    ck("unconfirmed: evidence carries last identity proof summary",
       result?.evidence?.observed?.identity?.verdict === "uncertain" &&
       result.evidence.observed.identity.exact_url === true &&
       result.evidence.expected.phase === "identity_home" &&
       result.evidence.observed.tab_url === HOME_URL, result?.evidence);
  }
  {
    const transport = transportMock();
    transport.state.nextJobs = [jobRoot("execute")];
    const scan = {rootVisible: true, replyVisible: true, readConfirmed: true,
      inspectStop: {phase: "prepare_text", stop: {reason: "rate_limit", http_status: 429, endpoint: "https://x.com/i/api/graphql/x"}}};
    const {lane, world} = await bootLane(scan, transport);
    await lane.poll();
    const result = lane.diagnostics().last_result;
    ck("stop: access_stop propagates with intent_recorded false", result && result.status === "access_stop" &&
       result.intent_recorded === false && world.clicks === 0 &&
       transport.calls.filter(c => c.action === "begin_root").length === 0, result);
    ck("stop: evidence carries stop reason/http/endpoint and phase",
       result?.evidence?.observed?.stop?.reason === "rate_limit" &&
       result.evidence.observed.stop.http_status === 429 &&
       result.evidence.observed.stop.endpoint === "https://x.com/i/api/graphql/x" &&
       result.evidence.expected.phase === "prepare_text" &&
       result.evidence.observed.identity?.verdict === "confirmed", result?.evidence);
  }

  // ── 14. diagnostics recent_results ring buffer (max 10), last_result kept compatible ──
  {
    const transport = transportMock();
    transport.state.nextJobs = [jobSeg2("reconcile")];
    const scan = {rootVisible: true, replyVisible: true, readConfirmed: true};
    const {lane} = await bootLane(scan, transport);
    for (let i = 0; i < 11; i++) {
      if (i === 10) scan.readConfirmed = false;
      await lane.poll();
    }
    const diag = lane.diagnostics();
    const recent = Array.isArray(diag.recent_results) ? diag.recent_results : [];
    ck("recent: ring capped at 10", recent.length === 10, recent.length);
    ck("recent: each entry has at/index/reason/status",
       recent.length === 10 && recent.every(e => typeof e.at === "string" && e.index === 2 &&
         Object.prototype.hasOwnProperty.call(e, "reason") && Object.prototype.hasOwnProperty.call(e, "status")), recent);
    ck("recent: chronological order, newest last",
       recent.length === 10 && recent.every((e, i) => i === 0 || Date.parse(recent[i - 1].at) <= Date.parse(e.at)), recent.map(e => e.at));
    ck("recent: newest entry mirrors last_result",
       recent.length === 10 && recent[9].at === diag.last_result.at && recent[9].status === "awaiting_public_readback" &&
       recent[9].reason === "public_post_unconfirmed" && recent[0].status === "confirmed" &&
       diag.last_result.status === "awaiting_public_readback",
       {head: recent[0], tail: recent[9], last: diag.last_result});
    ck("recent: last_result still present for compatibility",
       diag.last_result && diag.last_result.index === 2 && typeof diag.last_result.at === "string", diag.last_result);
  }

  console.log(`x-thread-transport-check: ${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch(error => {console.error("x-thread-transport-check crashed:", error); process.exit(1);});
