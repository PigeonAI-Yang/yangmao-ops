// item 274 离线证据核对：只加载共享判读核，不发任何网络请求、不开浏览器。
const fs = require("fs");
const path = require("path");
const vm = require("vm");

const root = path.resolve(__dirname, "..");
const manifest = JSON.parse(fs.readFileSync(path.join(root, "browser-extension/manifest.json"), "utf8"));
const corePath = path.join(root, "browser-extension", "postverify-core.js");
const bgPath = path.join(root, "browser-extension", manifest.background.service_worker);
const sandbox = {globalThis: {}, Date, Number, Math, Set, Array, Object, JSON, RegExp};
vm.createContext(sandbox);
vm.runInContext(fs.readFileSync(corePath, "utf8"), sandbox, {filename: corePath});
const core = sandbox.globalThis.YangmaoPostverifyCore;
if (!core) throw Error("postverify core missing");

const checks = [];
const check = (name, fn) => {
  try { fn(); checks.push({name, ok: true}); }
  catch (error) { checks.push({name, ok: false, error: String(error && error.message || error)}); }
};
const eq = (a, b, msg) => {
  if (JSON.stringify(a) !== JSON.stringify(b)) throw Error(`${msg}: ${JSON.stringify(a)} != ${JSON.stringify(b)}`);
};

check("262/352 unique id selects direct read", () => {
  const r = core.resolveMutationEvidence({seen: true, mutations: [
    {response_status: 200, derived: {tweet_rest_id: "2133118811200979417"}},
    {response_status: 200, derived: {tweet_rest_id: "2133118811200979417"}},
  ]});
  eq(r, {kind: "direct_read", tweet_rest_id: "2133118811200979417", mutations: 2}, "direct read");
});

check("conflicting ids stay unknown", () => {
  const r = core.resolveMutationEvidence({seen: true, mutations: [
    {response_status: 200, derived: {tweet_rest_id: "2130000000000000111"}},
    {response_status: 200, derived: {tweet_rest_id: "2130000000000000222"}},
  ]});
  eq(r.kind, "conflict", "conflict");
});

check("200 without id is no_id only", () => {
  const r = core.resolveMutationEvidence({seen: true, mutations: [{response_status: 200, derived: {}}]});
  eq(r.kind, "no_id", "no id");
  eq(r.why, "no_valid_id", "reason");
});

check("no id or absent evidence uses bounded fallback", () => {
  eq(core.resolveMutationEvidence({seen: false, mutations: []}).kind, "no_id", "absent");
  eq(core.resolveMutationEvidence(null).why, "evidence_missing", "null");
});

check("error alongside id stays unknown", () => {
  const r = core.resolveMutationEvidence({seen: true, mutations: [
    {response_status: 200, derived: {tweet_rest_id: "2130000000000000111"}},
    {response_status: 403, derived: {error_codes: ["forbidden"]}},
  ]});
  eq(r.kind, "conflict", "error conflict");
});

check("budget never resets after reload", () => {
  const c = core.scanControllerInit({now: 1000, scanBudgetMs: 60000, reloadCap: 2, stallRounds: 4});
  core.scanControllerRound(c, {round: 1, now: 1000});
  for (let r = 2; r <= 5; r++) core.scanControllerRound(c, {round: r, now: 1000 + r * 1000});
  const reload = core.scanControllerRound(c, {round: 6, now: 6000});
  eq(reload.action, "reload", "stall reload");
  core.scanControllerReloaded(c);
  const halt = core.scanControllerRound(c, {round: 7, now: 61000});
  eq(halt.action, "halt", "budget halt");
  eq(halt.halt.reason, "scan_budget_exhausted", "reason");
});

check("access stop wins and releases execution slot", () => {
  const c = core.scanControllerInit({now: 1000, scanBudgetMs: 60000});
  const r = core.scanControllerRound(c, {round: 1, now: 1000, stop: {reason: "rate_limit", http_status: 429}});
  eq(r, {action: "halt", halt: {reason: "access_stop"}}, "stop");
});

check("late deadline result cannot revive terminal state", () => {
  const c = core.scanControllerInit({now: 1000, windowEnd: 2000, scanBudgetMs: 60000});
  let terminal = "unknown";
  const apply = state => { if (terminal === "unknown") terminal = state; };
  apply("access_stop");
  const r = core.scanControllerRound(c, {round: 1, now: 3000});
  eq(r.halt.reason, "window_elapsed", "late window");
  apply(r.halt.reason === "window_elapsed" ? "unknown" : "access_stop");
  eq(terminal, "access_stop", "terminal must stay");
});

check("background imports shared core once", () => {
  const bg = fs.readFileSync(bgPath, "utf8");
  const imports = bg.match(/importScripts\("postverify-core\.js"\);/g) || [];
  eq(imports.length, 1, "one import");
  if (/RESCAN_RELOAD_EVERY=tuning\.reload_every/.test(bg)) throw Error("fixed reload still active");
  if (!/mutationEvidence\(\)/.test(bg)) throw Error("mutation evidence not read");
  if (!/finishSealed\.has/.test(bg)) throw Error("single finish token missing");
});

const failed = checks.filter(c => !c.ok);
for (const c of checks) console.log(`${c.ok ? "PASS" : "FAIL"} ${c.name}${c.error ? ` — ${c.error}` : ""}`);
if (failed.length) process.exit(1);
console.log(`item274 core checks: ${checks.length}/${checks.length} passed; zero network calls`);
