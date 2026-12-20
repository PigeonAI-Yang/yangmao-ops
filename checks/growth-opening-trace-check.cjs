// growth openingTrace 滑窗逐出豁免验证（12-21 forensics 事故回归门）。
// 背景：trace 满 16 条时旧实现 splice(8,1) 逐出中段——refresh/death 事件
// 恰好落在被逐出区，「死亡批零 refresh」是假象。现实现上限 48 且
// hydration_refresh/hydration_retries_exhausted 两类事件永不被逐出。
// 测试方法：从 growth-chrome.js 源码切出 recordHomeOpening 函数体，
// vm 沙箱注入桩依赖（growthHomeRoute/Date.now）后行为级驱动。

const fs = require("fs");
const vm = require("vm");
const path = require("path");
const assert = require("node:assert/strict");

const REPO = path.join(__dirname, "..");
const GC_SRC = fs.readFileSync(path.join(REPO, "browser-extension", "growth-chrome.js"), "utf8");

let pass = 0, failn = 0;
function ck(name, cond, extra) {
  if (cond) pass++;
  else { failn++; console.log("FAIL", name, extra === undefined ? "" : JSON.stringify(extra).slice(0, 300)); }
}

// —— 切出 recordHomeOpening 函数体（到下一个顶层 function 声明为止）——
const FN_HEAD = "function recordHomeOpening(job,stage,tab,document=\"none\",documentId){";
const headIdx = GC_SRC.indexOf(FN_HEAD);
ck("extract.head_found", headIdx >= 0);
const tailMarker = "\nfunction trackGrowthOpening(";
const tailIdx = GC_SRC.indexOf(tailMarker, headIdx);
ck("extract.tail_found", tailIdx > headIdx);
const FN_SRC = GC_SRC.slice(headIdx, tailIdx);

// —— 沙箱：桩 growthHomeRoute + 可控 Date.now ——
let nowMs = 1_000_000;
const sandbox = {
  growthHomeRoute: (u) => (typeof u === "string" && u.includes("x.com") ? "x_home" : "other"),
  Date: { now: () => nowMs },
};
vm.createContext(sandbox);
vm.runInContext(FN_SRC + "\nthis.__fn = recordHomeOpening;", sandbox);
const recordHomeOpening = sandbox.__fn;
ck("extract.fn_loaded", typeof recordHomeOpening === "function");

function mkJob() {
  return { openingAt: nowMs - 1000, openingTrace: [] };
}
function tab(url, status, pendingUrl) {
  return { url, status, pendingUrl };
}

// ── 断言 1：上限 48 且滚动窗只逐最旧的普通事件 ──
{
  const job = mkJob();
  // 灌入 60 条互不相同的普通事件（交替 stage 避开同键去重）
  for (let i = 0; i < 60; i++) {
    nowMs += 1000;
    recordHomeOpening(job, i % 2 ? "probe" : "tab_updated", tab("https://x.com/home", i % 3 ? "loading" : "complete"));
  }
  ck("cap.len_48", job.openingTrace.length === 48, job.openingTrace.length);
  ck("cap.stages_present", job.openingTrace.some(e => e.stage === "probe") && job.openingTrace.some(e => e.stage === "tab_updated"));
}

// ── 断言 2：refresh 事件在 trace 满员后仍保留（核心回归）──
{
  const job = mkJob();
  for (let i = 0; i < 60; i++) {
    nowMs += 1000;
    recordHomeOpening(job, i % 2 ? "probe" : "tab_updated", tab("https://x.com/home", "loading"));
  }
  const lenBefore = job.openingTrace.length;
  nowMs += 1000;
  recordHomeOpening(job, "hydration_refresh", tab("https://x.com/home", "loading"), "none", { refresh: 1, of: 4, timed_out: "load_cap" });
  const refreshIdx = job.openingTrace.findIndex(e => e.stage === "hydration_refresh");
  ck("refresh.present_after_full", refreshIdx >= 0, job.openingTrace.map(e => e.stage).slice(-6));
  ck("refresh.kept_fields", job.openingTrace[refreshIdx]?.refresh === 1 && job.openingTrace[refreshIdx]?.timed_out === "load_cap");
  ck("cap.still_48", job.openingTrace.length === 48, job.openingTrace.length);
  // 再灌 20 条普通事件：refresh 必须仍在（旧实现此处必被逐出）
  for (let i = 0; i < 20; i++) {
    nowMs += 1000;
    recordHomeOpening(job, "probe", tab("https://x.com/home", "complete", i % 2 ? "https://x.com/i/bookmarks" : undefined));
  }
  ck("refresh.survives_churn", job.openingTrace.some(e => e.stage === "hydration_refresh"),
    job.openingTrace.map(e => e.stage).slice(-8));
  ck("cap.still_48_after_churn", job.openingTrace.length === 48, job.openingTrace.length);
}

// ── 断言 3：death 事件同样豁免逐出 ──
{
  const job = mkJob();
  for (let i = 0; i < 60; i++) {
    nowMs += 1000;
    recordHomeOpening(job, i % 2 ? "probe" : "tab_updated", tab("https://x.com/home", i % 3 ? "loading" : "complete"));
  }
  nowMs += 1000;
  recordHomeOpening(job, "hydration_retries_exhausted", tab("https://x.com/home", "complete"),
    "none", { refreshes: 3, grace_ms: 30000, census: { articles: 0, mains: 1, navAnchors: 14, testids: 0 } });
  for (let i = 0; i < 20; i++) {
    nowMs += 1000;
    recordHomeOpening(job, i % 2 ? "probe" : "tab_updated", tab("https://x.com/home", i % 3 ? "loading" : "complete"));
  }
  const death = job.openingTrace.find(e => e.stage === "hydration_retries_exhausted");
  ck("death.survives_churn", !!death);
  ck("death.fields_intact", death?.census?.articles === 0 && death?.refreshes === 3 && death?.grace_ms === 30000);
}

// ── 断言 4：同键去重仍生效（refresh/death 不参与去重分支）──
{
  const job = mkJob();
  const t = tab("https://x.com/home", "loading");
  nowMs += 1000;
  recordHomeOpening(job, "probe", t);
  const n1 = job.openingTrace.length;
  nowMs += 1000;
  recordHomeOpening(job, "probe", t); // 同 stage/route/pending/document/status → 去重
  ck("dedup.same_event_skipped", job.openingTrace.length === n1, job.openingTrace.length);
  // refresh 不走去重（stage 不在普通集合里才会比对——refresh 本身是新 stage，
  // 连续两条 refresh 字段不同应都保留）
  recordHomeOpening(job, "hydration_refresh", t, "none", { refresh: 1 });
  recordHomeOpening(job, "hydration_refresh", t, "none", { refresh: 2 });
  ck("refresh.no_dedup", job.openingTrace.filter(e => e.stage === "hydration_refresh").length === 2,
    job.openingTrace.map(e => e.stage));
}

// ── 断言 5：满员且全是 pinned 事件时兜底逐出最旧（不死锁不无限增长）──
{
  const job = mkJob();
  // 先塞 46 条普通，再塞 2 条 pinned 凑满 48
  for (let i = 0; i < 46; i++) {
    nowMs += 1000;
    recordHomeOpening(job, i % 2 ? "probe" : "tab_updated", tab("https://x.com/home", "loading"));
  }
  recordHomeOpening(job, "hydration_refresh", tab("https://x.com/home", "loading"), "none", { refresh: 1 });
  recordHomeOpening(job, "hydration_retries_exhausted", tab("https://x.com/home", "complete"), "none", { refreshes: 3 });
  ck("pinned.fills_to_48", job.openingTrace.length === 48, job.openingTrace.length);
  // 再加一条普通事件：无可逐出的普通事件在 i=8.. 之间？普通事件占前 46 条，
  // 逐出循环应找到并移除最旧普通事件，长度仍 48
  nowMs += 1000;
  recordHomeOpening(job, "probe", tab("https://x.com/home", "complete", "https://x.com/i/bookmarks"));
  ck("pinned.evicts_oldest_normal", job.openingTrace.length === 48, job.openingTrace.length);
  ck("pinned.both_survive", job.openingTrace.some(e => e.stage === "hydration_refresh") &&
    job.openingTrace.some(e => e.stage === "hydration_retries_exhausted"));
}

console.log(`growth-opening-trace-check: ${pass} pass, ${failn} fail`);
process.exit(failn ? 1 : 0);
