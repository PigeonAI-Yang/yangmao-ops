// item 274: deterministic offline replay of the production post-submit path.
const fs = require("fs");
const path = require("path");
const vm = require("vm");
const root = path.resolve(__dirname, "..");
const manifest = JSON.parse(fs.readFileSync(path.join(root, "browser-extension/manifest.json"), "utf8"));
const entry = manifest.background.service_worker;
const source = fs.readFileSync(path.join(root, "browser-extension", entry), "utf8");
const calls = {readPage: [], readLimits: [], navigate: [], finish: [], mutation: 0, waits: 0, reloads: []};
const results = [];
const assert = (name, ok, detail) => results.push({name, ok: Boolean(ok), detail});
function assertSource(name, ok) { results.push({name, ok: Boolean(ok), detail: "source assertion"}); }
let nowMs = 0;
const clockNow = () => nowMs;
const event = {addListener(){}, removeListener(){}, hasListener(){return false;}};
const chrome = {
  runtime: {id: "item274-test", lastError: null, getManifest: () => manifest, onMessage: event, onStartup: event},
  storage: {local: {get: async () => ({}), set: async () => {}, remove: async () => {}},
    session: {get: async () => ({}), set: async () => {}, remove: async () => {}}},
  tabs: {get: async id => ({id, windowId: 1, url: "about:blank", active: true, incognito: false, status: "complete"}),
    reload: async id => {calls.reloads.push(id);},
    query: async () => [], sendMessage: async () => ({ok: true}),
    onUpdated: event, onDetached: event, onActivated: event},
  windows: {getLastFocused: async () => ({id: 1, incognito: false}), onFocusChanged: event},
  scripting: {executeScript: async () => []},
  webRequest: {onBeforeRequest: event, onHeadersReceived: event, onErrorOccurred: event},
  debugger: {onEvent: event, sendCommand: async () => {}},
  alarms: {create(){}, onAlarm: event},
};
const context = {
  chrome, globalThis: {}, console: {log(){}, warn(){}, error(){}},
  setTimeout: fn => setTimeout(fn, 0), clearTimeout, setInterval, clearInterval, queueMicrotask,
  TextEncoder, TextDecoder, URL, URLSearchParams,
  HTMLAnchorElement: class {}, HTMLButtonElement: class {}, CryptoKey: class {},
  Node: {ELEMENT_NODE: 1, TEXT_NODE: 3, COMMENT_NODE: 8},
  crypto: {randomUUID: () => "fixed-uuid", subtle: {digest: async () => new ArrayBuffer(32)}, getRandomValues: a => a},
  navigator: {userAgent: "Chrome/130 offline"},
  btoa: s => Buffer.from(s, "binary").toString("base64"), atob: s => Buffer.from(s, "base64").toString("binary"),
  fetch: async () => {throw Error("external fetch blocked");},
  importScripts: (...names) => {
    for (const name of names) {
      const file = path.join(root, "browser-extension", name);
      if (!fs.existsSync(file) || name === "postverify-core.js") continue;
      try { vm.runInContext(fs.readFileSync(file, "utf8"), context, {filename: file}); }
      catch (error) { if (!/unsupported|not available|no such function/i.test(String(error))) throw error; }
    }
  }, self: null,
};
context.globalThis = context; context.self = context;
vm.createContext(context);
vm.runInContext(fs.readFileSync(path.join(root, "browser-extension/postverify-core.js"), "utf8"), context);
vm.runInContext(source, context, {filename: entry});
const settle = vm.runInContext("settlePublishedReadback", context);
if (typeof settle !== "function") throw Error("settlePublishedReadback is not a function");
assertSource("execute awaits the shared settle function",
  /const settledReadback=await settlePublishedReadback\(\{[\s\S]*?job,expected,known,intentAt:filedIntentAt,deadline:job\.deadline[\s\S]*?finish,mark,checked,[\s\S]*?\}\);/.test(source));
assertSource("confirmed booked is returned, not assigned to document", /const booked=settledReadback\.booked;[\s\S]*?return booked;/.test(source));
assertSource("no preset post-submit test switch", !/__YM_TEST|testMode|enableTestHook/.test(source));
const ID = "2133118811200979417";
const STATUS_URL = `https://x.com/ymtuanlive/status/${ID}`;
const EXPECTED = {origin: "https://x.com", account: "@ymtuanlive", body: "sample"};
const FINISH_DEADLINE = Date.parse("2026-12-16T09:00:00Z");
function reset() {
  calls.readPage.length = 0; calls.readLimits.length = 0; calls.navigate.length = 0; calls.finish.length = 0;
  calls.mutation = 0; calls.waits = 0; calls.reloads.length = 0; nowMs = Date.parse("2026-12-16T08:00:00Z");
}
function edge(opts = {}) {
  const edgeFinish={__last:null};
  const capture = opts.capture === false ? null : {mutationEvidence(){
    calls.mutation++;
    return {seen: true, mutations: [{response_status: 200, derived: {tweet_rest_id:
      Object.prototype.hasOwnProperty.call(opts, "id") ? opts.id : ID}}]};
  }};
  if (capture) {capture.collectBodies=async()=>[];capture.detach=async()=>{};}
  const readPost = opts.readPost || (async (input, limit) => {
    calls.readPage.push({url: input.permalink, at: nowMs});
    calls.readLimits.push(limit);
    return {media_verified: true, author: "ymtuanlive", permalink: input.permalink,
      posted_at: "2026-12-16T08:02:00Z", text: "sample", image_count: 0, image_loaded: false,
      documentId: opts.documentId || "doc-status"};
  });
  const job = {id: 274, purpose: opts.purpose || "publish", deadline: "2026-12-16T09:00:00Z",
    readback_deadline: "2026-12-17T09:00:00Z"};
  return {
    job, expected: {...EXPECTED, ...(opts.expectedExtra || {})}, known: opts.known || STATUS_URL, intentAt: "2026-12-16T08:01:00Z",
    deadline: job.deadline, daily: opts.daily || false, capture,
    finish: edgeFinish.fn = async (state, receipt) => {const rec={state, receipt, at: nowMs};calls.finish.push(rec);edgeFinish.__last=rec;return {state, recorded: true, id: 274};},
    mark(){}, checked: opts.checked || (() => null), readPost,
    navigate: async url => {calls.navigate.push({url, at: nowMs});},
    annotate: async () => {}, now: clockNow, waiting: opts.waiting || (async () => {calls.waits++;}),
    tab: {id: 1}, tabLedger: null, onPublicReload: opts.onPublicReload || null,
    originalLink: (value, account) => typeof value === "string" && new URL(value).pathname.startsWith("/" + account.slice(1) + "/status/"),
  };
}
async function replay() {
  reset();
  await settle(edge()); const positive = calls.finish[0];
  assert("352 confirmed once", positive.state === "confirmed" && calls.finish.length === 1 && calls.finish[0].state === "confirmed", {positive, calls});
  assert("352 reader got status URL", calls.readPage.length === 1 && calls.readPage[0].url === STATUS_URL, calls.readPage);
  assert("352 reader target navigated", calls.navigate.length === 1 && calls.navigate[0].url === STATUS_URL, calls.navigate);
  assert("352 unique id read once", calls.mutation === 1, calls.mutation);
  assert("plain-text direct readback keeps bounded polling window", calls.readLimits[0] === 24, calls.readLimits);
  reset();
  await settle(edge({expectedExtra: {expectsImage: true}}));
  assert("single-image direct readback extends polling window", calls.readLimits[0] === 48, calls.readLimits);
  reset();
  await settle(edge({id: "2130000000000000999"})); const wrong = calls.finish[0];
  const wrongReceipt = calls.finish[0] && calls.finish[0].receipt;
  assert("wrong id held for review", wrong.state === "unknown" && wrongReceipt && wrongReceipt.reason === "mutation_hint_conflict" && calls.finish.length === 1 && calls.readPage.length === 0, {wrong, finish: calls.finish.slice(), readPage: calls.readPage.slice()});
  reset();
  const conflicting = {seen: true, mutations: [
    {response_status: 200, derived: {tweet_rest_id: ID}},
    {response_status: 200, derived: {tweet_rest_id: "2130000000000000999"}},
  ]};
  const conflictEdge = edge();
  conflictEdge.capture = {mutationEvidence(){calls.mutation++; return conflicting;}};
  await settle(conflictEdge); const conflict = calls.finish[0];
  const conflictReceipt = calls.finish[0] && calls.finish[0].receipt;
  assert("conflict held for review", conflict.state === "unknown" && conflictReceipt && conflictReceipt.reason === "mutation_evidence_conflict" && calls.finish.length === 1 && calls.readPage.length === 0, {conflict, finish: calls.finish.slice(), readPage: calls.readPage.slice()});
  reset();
  let lateResolve;
  const late = new Promise(resolve => {lateResolve = resolve;});
  let ticks = 0;
  const hangEdge = edge({readPost: async input => {calls.readPage.push({url: input.permalink, at: nowMs}); return late;}});
  const hangFinish = hangEdge.finish;
  await settle(hangEdge); const deadlineResult = calls.finish.length === 1 ? calls.finish[0] : hangFinish.__last;
  lateResolve({media_verified: true, permalink: STATUS_URL, text: "late", posted_at: "2026-12-16T08:02:00Z"});
  await new Promise(resolve => setTimeout(resolve, 0));
  const deadlineFinish = calls.finish.slice();
  assert("deadline finalizes once and late read is discarded", deadlineResult.state === "unknown" && deadlineFinish.length === 1 && deadlineFinish[0].state === "unknown" && deadlineFinish[0].receipt.reason === "execution_window_elapsed", {deadlineResult, finish: deadlineFinish});
  assert("absolute deadline not reset", FINISH_DEADLINE === Date.parse(edge().deadline), {finishAt: deadlineResult.at});
  reset();
  let publicRoundHook = null;
  let publicReloadBindings = 0;
  const staleEdge = edge({expectedExtra: {expectsImage: true}, onPublicReload: () => {publicReloadBindings++;}, waiting: async ms => {
    calls.waits++;
    // bounded() 的整窗超时也走同一个 waiting；本例专门检验逐轮 hook，
    // 不让测试时钟的整窗 race 抢在 24 轮模拟读之前收口。
    if(ms>10000)await new Promise(()=>{});
  }, readPost: async (input, limit, onRound) => {
    calls.readPage.push({url: input.permalink, at: nowMs});
    publicRoundHook = onRound;
    if(onRound){
      for(let round = 0; round < 24; round++) {
        await onRound({reason: "original_media_unconfirmed", image_count: 0,
          public_diagnostics: {normal_count: 1, row_marks: [], columns: 1}});
      }
    }
    return {media_verified: true, author: "ymtuanlive", permalink: input.permalink,
      posted_at: "2026-12-16T08:02:00Z", text: "sample", image_count: 1, image_loaded: true,
      documentId: "doc-status"};
  }});
  await settle(staleEdge);
  assert("public media stale poll triggers one bounded reload", typeof publicRoundHook === "function" &&
    calls.reloads.length === 1 && calls.reloads[0] === 1 && publicReloadBindings === 1,
    {hook: typeof publicRoundHook, reloads: calls.reloads.slice(), publicReloadBindings});

  reset();
  await settle(edge({purpose: "reconcile", daily: true})); const reconcile = calls.finish[0];
  assert("readback uses readback_deadline after publish deadline", reconcile.state === "confirmed" && calls.finish.length === 1, {reconcile, calls});
  reset();
  const orderedEdge = edge({readPost: async input => {
    calls.readPage.push({url: input.permalink, at: nowMs});
    return {media_verified: true, permalink: STATUS_URL, text: "sample", image_count: 2,
      media_items: [{position: 1, loaded: true, media_id: "wrong-1"}, {position: 2, loaded: true, media_id: "wrong-2"}],
      documentId: "doc-status"};
  }});
  orderedEdge.isOrdered = true;
  orderedEdge.orderedApproved = [{id: "ok-1"}, {id: "ok-2"}];
  orderedEdge.mergeBindings = () => {};
  orderedEdge.orderedTileFacts = [
    {chain: "upload_session_md5", media_id: "ok-1"},
    {chain: "upload_session_md5", media_id: "ok-2"},
  ];
  orderedEdge.view = async phase => {calls.readPage.push({url: "phase:" + phase, at: nowMs}); return {reason: "not_observed"};};
  const ordered = await settle(orderedEdge);
assert("ordered media mismatch follows existing policy, never confirms", calls.finish.length === 1 &&
    calls.finish[0].state !== "confirmed" &&
    ["published_deleted", "published_unverified_delete_failed", "unknown"].includes(calls.finish[0].state), {finish: calls.finish.slice(), result: ordered});
  reset();
  nowMs = Date.parse("2026-12-16T10:00:00Z");
  const reconcileExpired = await settle(edge({purpose: "reconcile", daily: true}));
  assert("reconcile survives expired publish deadline", calls.finish.length === 1 &&
    calls.finish[0].state === "confirmed", {finish: calls.finish.slice(), result: reconcileExpired});
  for (const r of results) console.log(`${r.ok ? "PASS" : "FAIL"} ${r.name}${r.ok ? "" : ` — ${JSON.stringify(r.detail)}`}`);
  console.log("counts: " + JSON.stringify(calls));
  if (results.some(r => !r.ok)) process.exit(1);
  console.log(`settled-path execution: ${results.length}/${results.length} passed; external writes=0`);
}
replay().catch(e=>{console.error("REPLAY_FATAL",e&&e.stack||e);process.exit(9)});
