// item 274: run the production post-submit settle function from the manifest
// service-worker VM. Only external edges are injected: page reader, navigation,
// clock, waiting, original-link check and the single finish recorder.
const fs = require("fs");
const path = require("path");
const vm = require("vm");

const root = path.resolve(__dirname, "..");
const manifest = JSON.parse(fs.readFileSync(path.join(root, "browser-extension/manifest.json"), "utf8"));
const entry = manifest.background.service_worker;
const source = fs.readFileSync(path.join(root, "browser-extension", entry), "utf8");

const calls = {readPage: [], navigate: [], finish: [], mutation: 0, waits: 0};
let nowMs = 0;
const clockNow = () => nowMs;
const results = [];
const assert = (name, ok, detail) => results.push({name, ok: Boolean(ok), detail});
function assertSource(name, ok) { results.push({name, ok: Boolean(ok), detail: "source assertion"}); }

function makeChrome() {
  const event = {addListener(){}, removeListener(){}, hasListener(){return false;}};
  return {
    runtime: {id: "item274-test", lastError: null, getManifest: () => manifest, onMessage: event},
    storage: {local: {get: async () => ({}), set: async () => {}, remove: async () => {}},
      session: {get: async () => ({}), set: async () => {}, remove: async () => {}}},
    tabs: {get: async id => ({id, windowId: 1, url: "about:blank", active: true, incognito: false}),
      query: async () => [], sendMessage: async () => ({ok: true}),
      onUpdated: event, onDetached: event, onActivated: event},
    windows: {getLastFocused: async () => ({id: 1, incognito: false}), onFocusChanged: event},
    scripting: {executeScript: async () => []},
    webRequest: {onBeforeRequest: event, onHeadersReceived: event, onErrorOccurred: event},
    debugger: {onEvent: event, sendCommand: async () => {}},
    alarms: {create(){}, onAlarm: event},
  };
}

const context = {
  chrome: makeChrome(), globalThis: {}, console: {log(){}, warn(){}, error(){}},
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
  },
  self: null,
};
context.globalThis = context; context.self = context;
vm.createContext(context);
vm.runInContext(fs.readFileSync(path.join(root, "browser-extension/postverify-core.js"), "utf8"), context);
vm.runInContext(source, context, {filename: entry});

const settle = vm.runInContext("settlePublishedReadback", context);
if (typeof settle !== "function") throw Error("settlePublishedReadback is not a function");
assertSource("execute awaits the shared settle function",
  /publicDocument=await settlePublishedReadback\(\{[\s\S]*?job,expected,known,intentAt:filedIntentAt,deadline:job\.deadline[\s\S]*?finish,mark,checked,[\s\S]*?\}\);/.test(source));
assertSource("no preset post-submit test switch", !/__YM_TEST|testMode|enableTestHook/.test(source));

const ID = "2133118811200979417";
const STATUS_URL = `https://x.com/ymtuanlive/status/${ID}`;
const EXPECTED = {origin: "https://x.com", account: "@ymtuanlive", body: "sample"};
const FINISH_DEADLINE = Date.parse("2026-12-16T09:00:00Z");
const job = {id: 274, purpose: "publish"};

function reset() {
  calls.readPage.length = 0; calls.navigate.length = 0; calls.finish.length = 0;
  calls.mutation = 0; calls.waits = 0; nowMs = Date.parse("2026-12-16T08:00:00Z");
}
function edge(opts = {}) {
  const capture = opts.capture === false ? null : {async mutationEvidence(){
    calls.mutation++;
    return {seen: true, mutations: [{response_status: 200, derived: {tweet_rest_id:
      Object.prototype.hasOwnProperty.call(opts,"id") ? opts.id : ID}}]};
  }};
  const readPost = opts.readPost || (async input => {
    calls.readPage.push({url: input.permalink, at: nowMs});
    return {media_verified: true, author: "ymtuanlive", permalink: input.permalink,
      posted_at: "2026-12-16T08:02:00Z", text: "sample", image_count: 0, image_loaded: false};
  });
  return {
    job, expected: EXPECTED, known: opts.known || STATUS_URL, intentAt: "2026-12-16T08:01:00Z",
    deadline: "2026-12-16T09:00:00Z", daily: false, capture,
    finish: async (state, receipt) => {calls.finish.push({state, receipt, at: nowMs}); return {state, recorded: true};},
    mark(){}, checked: opts.checked || (() => null), readPost,
    navigate: async url => {calls.navigate.push({url, at: nowMs});},
    annotate: async () => {}, now: clockNow, waiting: async ms => {calls.waits++; nowMs += ms;},
    tab: {id: 1}, tabLedger: null,
    originalLink: (value, account) => typeof value === "string" && new URL(value).pathname.startsWith("/" + account.slice(1) + "/status/"),
  };
}

(async () => {
  reset();
  const positive = await settle(edge());
  assert("352 confirmed once", positive.state === "confirmed" && calls.finish.length === 1 && calls.finish[0].state === "confirmed", {positive, calls});
  assert("352 reader got status URL", calls.readPage.length === 1 && calls.readPage[0].url === STATUS_URL, calls.readPage);
  assert("352 reader target navigated", calls.navigate.length === 1 && calls.navigate[0].url === STATUS_URL, calls.navigate);
  assert("352 unique id read once", calls.mutation === 1, calls.mutation);

  reset();
  const wrong = await settle(edge({id: "2130000000000000999"}));
  const wrongReceipt = calls.finish[0] && calls.finish[0].receipt;
  assert("wrong id held for review", wrong.state === "unknown" && wrongReceipt && wrongReceipt.reason === "mutation_hint_conflict" && calls.finish.length === 1 && calls.readPage.length === 0, {wrong, finish: calls.finish.slice(), readPage: calls.readPage.slice()});

  reset();
  const conflicting = {seen: true, mutations: [
    {response_status: 200, derived: {tweet_rest_id: ID}},
    {response_status: 200, derived: {tweet_rest_id: "2130000000000000999"}},
  ]};
  const conflictEdge = edge();
  conflictEdge.capture = {async mutationEvidence(){calls.mutation++; return conflicting;}};
  const conflict = await settle(conflictEdge);
  const conflictReceipt = calls.finish[0] && calls.finish[0].receipt;
  assert("conflict held for review", conflict.state === "unknown" && conflictReceipt && conflictReceipt.reason === "mutation_evidence_conflict" && calls.finish.length === 1 && calls.readPage.length === 0, {conflict, finish: calls.finish.slice(), readPage: calls.readPage.slice()});

  reset();
  let resolveLate;
  const hung = new Promise(resolve => {resolveLate = resolve;});
  const hangPromise = settle(edge({readPost: async input => {calls.readPage.push({url: input.permalink, at: nowMs}); return hung;}}));
  nowMs = FINISH_DEADLINE + 1;
  await new Promise(resolve => setTimeout(resolve, 0));
  const deadlineResult = await hangPromise;
  resolveLate({media_verified: true, permalink: STATUS_URL, text: "late", posted_at: "2026-12-16T08:02:00Z"});
  await new Promise(resolve => setTimeout(resolve, 0));
  const deadlineFinish = calls.finish.slice();
  assert("deadline finalizes once and late read is discarded", deadlineResult.state === "unknown" && deadlineFinish.length === 1 && deadlineFinish[0].state === "unknown" && deadlineFinish[0].receipt.reason === "execution_window_elapsed" && deadlineFinish[0].receipt.deadline === "2026-12-16T09:00:00Z", {deadlineResult, finish: deadlineFinish});
  assert("absolute deadline not reset", FINISH_DEADLINE === Date.parse(edge().deadline) && deadlineFinish[0].at === FINISH_DEADLINE + 1, {FINISH_DEADLINE, finishAt: deadlineFinish[0].at});

  for (const r of results) console.log(`${r.ok ? "PASS" : "FAIL"} ${r.name}${r.ok ? "" : ` — ${JSON.stringify(r.detail)}`}`);
  console.log("counts: " + JSON.stringify(calls));
  if (results.some(r => !r.ok)) process.exit(1);
  console.log(`settled-path execution: ${results.length}/${results.length} passed; external writes=0`);
})();
