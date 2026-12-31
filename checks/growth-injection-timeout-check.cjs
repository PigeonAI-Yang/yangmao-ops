// Issue #192 回归门：growth_poll busy 锁永悬。
// 生产事故链：growthProbe 直接 await chrome.scripting.executeScript；目标页冻结时
// 注入 promise 永不 settle，catch 永远等不到，chromeGrowthJobs 永久非空，后续
// growth_poll 全部 stage=skipped/reason=busy。发布链已有 runInjection 超时闸，
// 本测试锁定三件事：
//   1. growth-chrome.js 不再有任何绕过 runInjection 的裸注入；
//   2. 注入超时真实发生时 growthProbe 立即按 browser_tab_error 收口，不悬挂；
//   3. 超时上限来自关注运行参数（前端可见），原帖扫描注入吃剩余扫描预算。

const fs = require("fs");
const vm = require("vm");
const path = require("path");

const ROOT = path.join(__dirname, "..");
const GC_SRC = fs.readFileSync(path.join(ROOT, "browser-extension", "growth-chrome.js"), "utf8");
const BG_SRC = fs.readFileSync(path.join(ROOT, "browser-extension", "background.js"), "utf8");
const TASK_PARAMS_SRC = fs.readFileSync(path.join(ROOT, "src", "task_parameters.rs"), "utf8");
const GROWTH_RS_SRC = fs.readFileSync(path.join(ROOT, "src", "growth_chrome.rs"), "utf8");
const FOLLOW_UI_SRC = fs.readFileSync(path.join(ROOT, "workbench-next", "follow-parameters.tsx"), "utf8");

let pass = 0, failn = 0;
function ck(name, cond, extra) {
  if (cond) pass++;
  else { failn++; console.log("FAIL", name, extra === undefined ? "" : String(extra).slice(0, 400)); }
}

function stripComments(src) {
  return src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
}

// ── 静态承重：growth 车道零裸注入，全部走发布链同款 runInjection ──
const bare = stripComments(GC_SRC);
const injectionHits = [...bare.matchAll(/chrome\.scripting\.executeScript\s*\(/g)];
const rawHits = injectionHits.filter(hit => !bare.slice(Math.max(0, hit.index - 24), hit.index).endsWith("runInjection(")).length;
const wrappedHits = [...bare.matchAll(/runInjection\s*\(/g)].length;
ck("static.no_bare_execute_script", rawHits === 0, `raw_hits=${rawHits}`);
ck("static.runInjection_covering_growth", wrappedHits >= 10, `runInjection_hits=${wrappedHits}`);
ck("static.growth_api_scan_uses_remaining_scan_budget",
  /const scanBudget=scan\.deadline-Date\.now\(\);[\s\S]{0,360}"growth_api_scan",scanBudget\)/.test(GC_SRC),
  "api scan is not bounded by the scan deadline");
ck("static.runInjection_accepts_caller_budget",
  BG_SRC.includes("async function runInjection(init,phase,budgetMs)") && BG_SRC.includes("budget_ms:budget"),
  "runInjection caller budget missing");
ck("static.growth_timeouts_are_server_configured",
  TASK_PARAMS_SRC.includes("growth_injection_timeout_seconds") &&
    TASK_PARAMS_SRC.includes("growth_thread_scan_timeout_seconds") &&
    TASK_PARAMS_SRC.includes('"growth_injection_timeout_seconds":[5,120]') &&
    TASK_PARAMS_SRC.includes('"growth_thread_scan_timeout_seconds":[30,240]'),
  "server parameter/range missing");
ck("static.growth_timeouts_visible_in_follow_parameters_ui",
  FOLLOW_UI_SRC.includes("growth_injection_timeout_seconds") && FOLLOW_UI_SRC.includes("growth_thread_scan_timeout_seconds"),
  "follow parameter UI rows missing");
ck("static.check_readships_frozen_follow_parameters",
  GROWTH_RS_SRC.includes("follow_at_version(c, job.parameter_version)") &&
    GROWTH_RS_SRC.includes('"parameters":parameters') &&
    (GROWTH_RS_SRC.match(/parameter_version/g) || []).length >= 8,
  "growth check parameter plumbing missing");

// Issue #353 证据链回归：growthProbe 必须把身份闸逐项证据带到 wrong_account 的
// stop_evidence，服务端回执与 canonical 停点审查才有得看，而不是只剩一个 reason。
ck("static.growth_probe_stores_identity_proof_for_account_mismatch",
  /job\.identityProof\s*=\s*result\.identity_proof/.test(GC_SRC),
  "growthProbe does not store result.identity_proof");
{
  const start = GC_SRC.indexOf("function rememberGrowthStop(job,reason){");
  const end = GC_SRC.indexOf("\nfunction growthUrl", start);
  ck("harness.remember_growth_stop_extractable", start >= 0 && end > start, {start, end});
  if (start >= 0 && end > start) {
    const sandbox = {growthNetworkEvent: () => null};
    vm.createContext(sandbox);
    vm.runInContext(GC_SRC.slice(start, end) + "\nthis.__remember=rememberGrowthStop;", sandbox);
    const proof = {verdict:"wrong",evidence:[{signal:"account_row_href",state:"contradiction",href:"/recommended"}]};
    const job = {identityProof: proof};
    const observed = sandbox.__remember(job, "wrong_account");
    ck("behavior.wrong_account_stop_evidence_carries_identity_proof",
      observed?.identity_proof?.evidence?.[0]?.href === "/recommended",
      JSON.stringify(observed));
  }
}

// ── 行为承重：注入永悬 + runInjection 超时 → growthProbe 立刻返回，不等冻结页 ──
function extractGrowthProbe() {
  const start = GC_SRC.indexOf("async function growthProbe(job,read,args,sortStep) {");
  if (start < 0) throw Error("growthProbe head missing");
  const end = GC_SRC.indexOf("\nfunction replyEvidence", start);
  if (end < 0) throw Error("growthProbe tail missing");
  return GC_SRC.slice(start, end);
}

async function behaviorCase() {
  const probeSrc = extractGrowthProbe();
  const injectionCalls = [];
  const never = () => new Promise(() => {});
  const liveTab = {
    id: 55,
    windowId: 100,
    incognito: false,
    pendingUrl: undefined,
    url: "https://x.com/alice/status/2137054628370071835?sort_replies=recency",
    status: "complete",
  };
  const sandbox = {
    chrome: {
      tabs: { get: async () => ({ ...liveTab }) },
      scripting: { executeScript: never },
    },
    stops: new Map(),
    growthStops: new Set(["login", "challenge", "forbidden", "rate_limit"]),
    growthHomeRoute: () => "other",
    growthOpeningProof: () => null,
    growthNetworkStop: () => null,
    growthReadAffected: () => false,
    checkGrowthOpeningDocument: async () => "ready",
    scheduleGrowthDocumentCheck: () => false,
    growthSurface: () => "thread",
    chromeGrowthVisible: function () { return "unused"; },
    growthInjectionMs: () => 5,
    runInjection: async (_promise, phase) => {
      injectionCalls.push(phase || "read");
      throw Object.assign(new Error("script_injection_timeout"), { code: "script_injection_timeout" });
    },
    console,
  };
  sandbox.globalThis = sandbox;
  sandbox.YangmaoIdentityProof = { inPage: function () { return null; }, source: "identity" };
  vm.createContext(sandbox);
  vm.runInContext(probeSrc + "\nthis.__probe=growthProbe;", sandbox);

  const job = { readerWindow: true, windowId: 100, replyScan: null, lease: "lease" };
  const read = {
    tab: 55,
    url: "https://x.com/alice/status/2137054628370071835",
    navRequested: true,
    owned: true,
    document: "doc-1",
  };
  const args = {
    origin: "https://x.com",
    account: "@ymtuanlive",
    mode: "thread",
    path: "/alice/status/2137054628370071835",
  };
  let result = null, harnessTimeout = false;
  await Promise.race([
    sandbox.__probe(job, read, args).then(value => { result = value; }),
    new Promise(resolve => setTimeout(() => { harnessTimeout = true; resolve(); }, 80)),
  ]);
  ck("behavior.probe_returns_before_harness_timeout", !harnessTimeout, "growthProbe still hung");
  ck("behavior.timeout_maps_browser_tab_error", result?.status === "browser_tab_error", JSON.stringify(result));
  ck("behavior.identity_and_visible_injections_wrapped", injectionCalls.length === 2,
    `wrapped_calls=${injectionCalls.length}`);
}


// 配置解析用真实源码：服务端下发秒数，扩展换成毫秒；缺字段落默认，
// 出界值钳回服务端同域，绝不因为旧回执/坏缓存重新变成无界等待。
function timingConfigCase() {
  const start = GC_SRC.indexOf("const growthTimingDefaults=");
  const end = GC_SRC.indexOf("function growthHomeRetryConfig", start);
  ck("harness.growth_timing_extractable", start >= 0 && end > start);
  if (!(start >= 0 && end > start)) return;
  const sandbox = {};
  vm.createContext(sandbox);
  vm.runInContext(GC_SRC.slice(start, end) + "\nthis.__cfg=growthTimingConfig;", sandbox);
  const configured = sandbox.__cfg({ growth_injection_timeout_seconds: 7, growth_thread_scan_timeout_seconds: 91 });
  ck("behavior.growth_timing_uses_server_seconds",
    configured.injectionMs === 7000 && configured.threadScanMs === 91000,
    JSON.stringify(configured));
  const fallback = sandbox.__cfg({});
  ck("behavior.growth_timing_defaults_bound_legacy_receipts",
    fallback.injectionMs === 20000 && fallback.threadScanMs === 75000,
    JSON.stringify(fallback));
}

// 用 background.js 的真实字节验证 runInjection 本体：永悬 promise 必须按调用方
// 预算 reject，错误带 budget_ms；这是 busy 锁最终能进 finally 的物理前提。
async function realRunInjectionCase() {
  const start = BG_SRC.indexOf("function injectionBudget(phase){");
  const end = BG_SRC.indexOf("function isInjectionTimeout", start);
  ck("harness.runInjection_extractable", start >= 0 && end > start);
  if (!(start >= 0 && end > start)) return;
  const sandbox = { console, setTimeout, clearTimeout };
  vm.createContext(sandbox);
  vm.runInContext(BG_SRC.slice(start, end) + "\nthis.__runInjection=runInjection;", sandbox);
  const started = Date.now();
  let error = null;
  try {
    await sandbox.__runInjection(new Promise(() => {}), "growth_api_scan", 5);
  } catch (caught) { error = caught; }
  ck("behavior.real_runInjection_times_out_never_settling_injection",
    error?.code === "script_injection_timeout" && error?.budget_ms === 5 && Date.now() - started < 500,
    JSON.stringify({ code: error?.code, budget: error?.budget_ms, elapsed: Date.now() - started }));
}

(async () => {
  await behaviorCase();
  timingConfigCase();
  await realRunInjectionCase();
  console.log(`growth-injection-timeout-check: ${pass} pass, ${failn} fail`);
  process.exit(failn ? 1 : 0);
})().catch(error => {
  console.error(error);
  process.exit(1);
});
