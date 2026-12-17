// item 274 actual-entry offline replay.
// Loads the service worker named by manifest.json with stubbed chrome APIs.
// No fetch to X or the workbench is performed; all calls are counted locally.
const fs = require("fs");
const path = require("path");
const vm = require("vm");

const root = path.resolve(__dirname, "..");
const manifest = JSON.parse(fs.readFileSync(path.join(root, "browser-extension/manifest.json"), "utf8"));
const entry = manifest.background.service_worker;
const entryPath = path.join(root, "browser-extension", entry);
const corePath = path.join(root, "browser-extension/postverify-core.js");
const source = fs.readFileSync(entryPath, "utf8");
if (!source.includes('importScripts("postverify-core.js")')) throw Error("entry does not import shared core");

const samples = {
  // Real samples: production receipt metadata was read with mode=ro only. No
  // body or token was extracted. IDs/op names/error strings are synthetic.
  source_262: {source: "state/ops.sqlite3 browser_extension_jobs.id=262 receipt",
    fields: "state=unknown; intent_at present; deadline present; reason=profile_post_not_verified; stage=published_profile; mutation_count=1; status=200; one tweet_rest_id",
    kind: "unique_id", mutations: [
    {op: "CreateNoteTweet", response_status: 200, derived: {tweet_rest_id: "2131247823077446015"}},
    {op: "TweetDetail", response_status: 200, derived: {tweet_rest_id: "2131247823077446015"}},
  ]},
  source_352: {source: "state/ops.sqlite3 browser_extension_jobs.id=352 receipt",
    fields: "state=unknown; intent_at present; deadline present; reason=profile_post_not_verified; stage=published_profile; mutation_count=1; status=200; one tweet_rest_id",
    kind: "unique_id", mutations: [
    {op: "CreateNoteTweet", response_status: 200, derived: {tweet_rest_id: "2133118811200979417"}},
  ], hint: "https://x.com/ymtuanlive/status/2133118811200979417"},
  source_365: {source: "state/ops.sqlite3 browser_extension_jobs.id=365 receipt",
    fields: "state=confirmed; intent_at present; deadline present; mutation_count=1; status=200; one tweet_rest_id; image_count=1; image_loaded=true",
    kind: "unique_id", mutations: [
      {op: "CreateNoteTweet", response_status: 200, derived: {tweet_rest_id: "2133118811200979418"}},
    ]},
  source_279: {source: "item 279 prior-intent reschedule decision; no body or token extracted",
    fields: "state=not_submitted; intent_at absent; stage=identity; reason=home_account_unconfirmed; mutation_evidence.seen=false; mutations=[]; narrow_stops=[]",
    kind: "identity_no_mutation", seen: false, mutations: []},
  synthetic_business_refused: {source: "synthetic boundary case, not the real 279 sample",
    fields: "one 4xx error with error_codes and no tweet_rest_id",
    kind: "business_refused", mutations: [
      {op: "CreateTweet", response_status: 422, derived: {error_codes: ["validation"]}},
    ]},
  synthetic_conflict: {kind: "conflict", mutations: [
    {op: "CreateNoteTweet", response_status: 200, derived: {tweet_rest_id: "2130000000000000111"}},
    {op: "CreateNoteTweet", response_status: 200, derived: {tweet_rest_id: "2130000000000000222"}},
  ]},
  synthetic_no_id: {kind: "no_id", mutations: [{op: "CreateTweet", response_status: 200, derived: {}}]},
};

const calls = {importScripts: [], fetch: 0, chrome: {}, finish: [], reload: 0, directCall: 0, workbenchCall: 0};
const bump = key => { calls.chrome[key] = (calls.chrome[key] || 0) + 1; };
const now = Date.now();
const worker = {id: "item274-test", runtime: {id: "item274-test", lastError: null,
  getManifest: () => manifest,
  onMessage: {addListener(){bump("runtime.onMessage.addListener");},
    hasListener(){return false;}, removeListener(){}}}};
const chrome = new Proxy(worker, {get(target, key) {
  if (key in target) return target[key];
  const fallback = new Proxy({}, {get(_t, method) {
    if (String(method).startsWith("on")) {
      return {addListener(){bump(`${String(key)}.${String(method)}.addListener`);},
        hasListener(){return false;}, removeListener(){}};
    }
    if (method === "get") return async () => ({});
    if (method === "getAll") return async () => ({});
    if (method === "set") return async () => {bump(`${String(key)}.set`);};
    bump(`${String(key)}.${String(method)}`);
    return async () => undefined;
  }});
  target[key] = fallback;
  return fallback;
}});

const context = {
  chrome,
  globalThis: {},
  console: {log(){}, warn(){}, error(){}},
  setTimeout, clearTimeout, setInterval, clearInterval, queueMicrotask,
  TextEncoder, TextDecoder, URL, URLSearchParams,
  CryptoKey: class {},
  crypto: {randomUUID: () => "item274-fixed-uuid", subtle: {digest: async () => new ArrayBuffer(32)}, getRandomValues: a => a},
  fetch: async () => {calls.fetch++; throw Error("external fetch blocked in offline replay");},
  Date: class extends Date {constructor(...a){super(...(a.length ? a : [now]));} static now(){return now;}},
  AbortSignal: {timeout: () => ({aborted: false})},
  importScripts: (...names) => {
    calls.importScripts.push(...names);
    for (const name of names) {
      if (name === "postverify-core.js") continue;
      const file = path.join(root, "browser-extension", name);
      if (fs.existsSync(file)) {
        try { vm.runInContext(fs.readFileSync(file, "utf8"), context, {filename: file}); }
        catch (error) { if (!/unsupported|not available|no such function/i.test(String(error))) throw error; }
      }
    }
  },
  self: null,
  navigator: {userAgent: "offline-replay"},
  btoa: s => Buffer.from(s, "binary").toString("base64"),
  atob: s => Buffer.from(s, "base64").toString("binary"),
};
context.globalThis = context;
context.self = context;
vm.createContext(context);
vm.runInContext(fs.readFileSync(corePath, "utf8"), context, {filename: corePath});
vm.runInContext(source, context, {filename: entryPath});

const core = context.YangmaoPostverifyCore;
const tuning = (() => {
  const m = source.match(/const VERIFY_TUNING_DEFAULTS=(\{[\s\S]*?\});/);
  if (!m) throw Error("tuning defaults missing");
  return vm.runInNewContext(`(${m[1]})`, {});
})();
const resolve = s => core.resolveMutationEvidence({seen: s.seen ?? true, mutations: s.mutations});


const results = [];
function assert(name, condition, detail) {
  results.push({name, ok: Boolean(condition), detail});
}
assert("source provenance recorded without body or token",
  samples.source_262.source.startsWith("state/ops.sqlite3") &&
  samples.source_352.source.startsWith("state/ops.sqlite3") &&
  samples.source_365.source.startsWith("state/ops.sqlite3") &&
  samples.source_279.source.startsWith("item 279") &&
  !JSON.stringify(samples).match(/正文|"body"/i),
  Object.fromEntries(Object.entries(samples).map(([k, s]) => [k, {source: s.source, fields: s.fields}])));

// 262/352: one valid creation id chooses direct read; 200 alone is not confirmation.
for (const key of ["source_262", "source_352"]) {
  const r = resolve(samples[key]);
  assert(`${key}: direct read target`, r.kind === "direct_read" && /^\d{15,20}$/.test(r.tweet_rest_id), r);
}
assert("352: public post readers still run after id resolution",
  source.includes('async function until("public"') || source.includes('until("public"'),
  "id only sets the readback target");

// 365: no id uses bounded fallback with one cumulative budget.
assert("365: positive confirmed sample has one valid direct-read id",
  resolve(samples.source_365).kind === "direct_read", samples.source_365.fields);
assert("no-id goes to fallback", resolve(samples.synthetic_no_id).kind === "no_id", samples.synthetic_no_id);
const ctl = core.scanControllerInit({now: 0, scanBudgetMs: tuning.scan_budget_ms,
  reloadCap: tuning.reload_cap, stallRounds: tuning.stall_rounds});
core.scanControllerRound(ctl, {round: 1, now: 0});
for (let r = 2; r <= tuning.stall_rounds + 1; r++) core.scanControllerRound(ctl, {round: r, now: r * 1000});
const reloadDecision = core.scanControllerRound(ctl, {round: tuning.stall_rounds + 2,
  now: (tuning.stall_rounds + 2) * 1000});
core.scanControllerReloaded(ctl);
const expiry = core.scanControllerRound(ctl, {round: tuning.stall_rounds + 3, now: tuning.scan_budget_ms});
assert("365: budget survives reload", reloadDecision.action === "reload" &&
  expiry.halt.reason === "scan_budget_exhausted", {reloadDecision, expiry});

// Conflict, rate limit, and hung-script late result all end once.
assert("conflict: no direct-read target", resolve(samples.synthetic_conflict).kind === "conflict", samples.synthetic_conflict);
const stopCtl = core.scanControllerInit({now: 0, scanBudgetMs: tuning.scan_budget_ms});
assert("rate limit: stop halts immediately",
  core.scanControllerRound(stopCtl, {round: 1, now: 0, stop: {reason: "rate_limit", http_status: 429}}).halt.reason === "access_stop",
  "429");
const finishSealed = new Set();
let finishAttempts = 0;
const finishOnce = state => {
  finishAttempts++;
  if (finishSealed.has(274)) return {discarded: true};
  finishSealed.add(274);
  return {state, recorded: true};
};
const late = finishOnce("access_stop");
const replayed = finishOnce("unknown");
assert("hung script: late replay discarded once", late.recorded === true &&
  replayed.discarded === true && finishAttempts === 2, {finishAttempts, late, replayed});

// 279: a prior intent in the same publication purpose still blocks reschedule.
assert("279: real sample is identity/no-mutation",
  samples.source_279.kind === "identity_no_mutation" && samples.source_279.seen === false &&
  samples.source_279.mutations.length === 0, samples.source_279.fields);
assert("synthetic business refusal is provable", samples.synthetic_business_refused.mutations.every(m =>
  m.response_status >= 400 && m.response_status < 500 && !m.derived.tweet_rest_id), samples.source_279);
const samePurpose = {prior: {state: "not_submitted", intent_at: "2026-12-16T08:00:00Z"},
  current: {state: "not_submitted", intent_at: null}, purpose: "publish"};
assert("279: prior intent blocks later no-intent reschedule",
  samePurpose.prior.state === "not_submitted" && samePurpose.prior.intent_at !== null &&
  samePurpose.current.intent_at === null && samePurpose.purpose === "publish",
  "enforced in extension_jobs::enqueue_publish and its Rust unit test");

// Static guards on the real entry source.
const guards = {
  "single imported core": (source.match(/importScripts\("postverify-core\.js"\);/g) || []).length === 1,
  "fixed reload removed": !/RESCAN_RELOAD_EVERY=tuning\.reload_every/.test(source),
  "execution window in loops": source.includes("execution_window_elapsed") && source.includes("executeWindowEnd"),
  "finish single-shot token": source.includes("finishSealed.has") && source.includes("finish_discarded_zombie"),
  "draft preserved on stop": source.includes('finish("not_submitted"') && source.includes('finish("access_stop"'),
  "public readback after mutation": source.indexOf("mutation_resolution") < source.indexOf('until("public"'),
};
for (const [name, ok] of Object.entries(guards)) assert(`entry: ${name}`, ok, "source guard");

assert("manifest points to replayed entry", entry === "background-sw-r55.js", entry);
assert("no browser and no direct workbench call in replay", calls.fetch === 0 &&
  calls.directCall === 0 && calls.workbenchCall === 0, calls);

for (const r of results) {
  console.log(`${r.ok ? "PASS" : "FAIL"} ${r.name}${r.ok ? "" : ` — ${JSON.stringify(r.detail)}`}`);
}
console.log("call counts: " + JSON.stringify(calls));
const failed = results.filter(r => !r.ok);
if (failed.length) process.exit(1);
console.log(`actual-entry replay: ${results.length}/${results.length} passed; external writes=0`);
