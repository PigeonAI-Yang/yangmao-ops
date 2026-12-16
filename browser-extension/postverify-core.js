// 发帖核验决策核（item 274，CTO 裁决落地）：
// 纯函数、零 chrome 依赖——service worker 与离线对照 harness 共享同一份
// 字节，证据导出形状与预算裁决的判读规则只有这里一份实现。
//
// 裁决要点对照（CTO item 274 原文逐条）：
// 1.不采纳「200+ID 即确认」：mutation 证据只能产出直读目标（同一次创建
//   响应里的唯一有效原帖 ID）或裁决证据矛盾，确认仍须走原帖直读核对。
//   无 ID 才走有界备用扫描；ID 矛盾不是扫描能解的分歧，按待核保留。
// 2.备用扫描：取消固定每八轮刷新；时间预算按本单执行窗累计、跨重载不
//   清零；无进展收尾；访问停点（429/403/登录墙等）立即停止释放执行位。
// 3.与 4 的实现约束写在 background-sw 的调用点（时限透传、写不重试、
//   迟到丢弃、草稿保留），决策核只承诺判读语义，不代替执行纪律。
(() => {
"use strict";

// mutation 证据裁决（r26 取证产物 -> 直读目标）：
// - direct_read:全部 200 成功响应产出同一个合法 ID,且没有任何其他
//   mutation 给出不同的有效 ID。冲突检查看的是「不同 ID」而不是
//   「响应成对」——同一次客户端提交在 GraphQL 层可能拆成多个请求
//   记录,同 ID 的多条响应不矛盾。
// - conflict:两个及以上 mutation 给出不同的有效 ID(创建响应不可能
//   合法地产生两个原帖),或响应里明确错误码与成功 ID 同现。矛盾
//   证据没有直读目标,也没有扫描能消解的分歧,只能待核。
// - no_id:没有任何有效 ID(未观测 mutation、无创建流量、提取失败、
//   200 但拿不到 ID)。裁决原文:「无 ID 才走有界备用查找」。
// ID 合法性:纯数字 15-20 位——与 permalink 形状核验同源。
function resolveMutationEvidence(mev) {
  if (!mev || typeof mev !== "object") return {kind: "no_id", why: "evidence_missing"};
  if (typeof mev.error === "string" && mev.error) return {kind: "no_id", why: "extract_error", error: mev.error};
  const mutations = Array.isArray(mev.mutations) ? mev.mutations : [];
  if (!mutations.length) {
    return {kind: "no_id", why: mev.seen === false ? "no_mutation_observed" : "no_mutations"};
  }
  const valid = /^\d{15,20}$/;
  const entries = mutations.map(m => ({
    status: Number.isSafeInteger(m && m.response_status) ? m.response_status : null,
    id: m && m.derived && typeof m.derived.tweet_rest_id === "string" && valid.test(m.derived.tweet_rest_id) ?
      m.derived.tweet_rest_id : null,
    error_codes: m && m.derived && Array.isArray(m.derived.error_codes) ? m.derived.error_codes : null,
  }));
  const ids = [...new Set(entries.map(e => e.id).filter(Boolean))];
  const hasErrors = entries.some(e =>
    (e.status !== null && e.status !== 200) || (e.error_codes && e.error_codes.length > 0));
  if (ids.length > 1) return {kind: "conflict", ids, mutations: entries.length};
  if (ids.length === 0) return {kind: "no_id", why: "no_valid_id", mutations: entries.length};
  if (hasErrors) return {kind: "conflict", ids, mutations: entries.length, why: "error_codes_alongside_id"};
  const successful = entries.filter(e => e.status === 200 && e.id === ids[0]);
  // 「同一次创建响应」:ID 必须由至少一条 200 成功响应给出。没有 200
  // 记录的 ID(例如状态缺失或传输半截)不构成直读目标,按待核保留——
  // 它既不能证成也不能证否,但也绝不是「无 ID」可以无脑扫主页的情形。
  if (!successful.length) return {kind: "conflict", ids, mutations: entries.length, why: "id_without_success_response"};
  return {kind: "direct_read", tweet_rest_id: ids[0], mutations: entries.length};
}

// 备用扫描预算控制器的纯判读核:
// state 字段全部可 JSON 序列化,逐轮档案(roundsLog)原样可回放。
//   now / windowEnd / budgetEnd 毫秒时间戳;budgetEnd = 进入扫描时刻 +
//   scan_budget_ms,全程只算一次,重载不清零、不延期(裁决第二条原文)。
//   reads:跨轮连续同链读数(判定计数);bestReads:本次扫描见过的最高
//   读数。重载清零 reads 但不清 bestReads——无进展判据看的是「整个扫描
//   生涯有没有接近过命中」,不是当前这轮计数。
//   lastChangeRound:内容面(articles_seen、候选、reads)最后一次变化的轮次。
// 裁决优先级:访问停点 > 执行窗 > 时间预算 > 命中(调用方判) > 无进展。
// 重载许可由控制器的停滞判据单独判:只有「内容面停滞」且重载配额未尽且
// 剩余时间装得下一次重载+后续若干轮,才允许整页重载——固定周期刷新
// 已按裁决取消,重载只是停滞文档的受控纠偏手段。
function scanControllerInit(opts) {
  const now = Number.isFinite(opts && opts.now) ? opts.now : Date.now();
  const windowEnd = Number.isFinite(opts && opts.windowEnd) ? opts.windowEnd : null;
  const budgetMs = Number.isSafeInteger(opts && opts.scanBudgetMs) && opts.scanBudgetMs > 0 ? opts.scanBudgetMs : 6 * 60 * 1000;
  return {
    startedAt: now,
    windowEnd: windowEnd,
    budgetEnd: now + budgetMs,
    scanBudgetMs: budgetMs,
    reloadCap: Number.isSafeInteger(opts && opts.reloadCap) ? Math.max(0, opts.reloadCap) : 2,
    stallRounds: Number.isSafeInteger(opts && opts.stallRounds) ? Math.max(2, opts.stallRounds) : 10,
    reloads: 0,
    rounds: 0,
    bestReads: 0,
    maxArticles: null,
    lastChangeRound: 0,
    halt: null,
    prevArticles: null,
  };
}

// 每轮扫描后的判读(也用于开轮前的预算预检)。input:
//   round         当前轮次(调用方计数;预检传即将开始的轮次,裁决传刚扫完的轮次)
//   now           当前毫秒时间戳
//   articles_seen 本轮实读行数(null=扫描缺席)
//   candidate     本轮候选链接是否成立(布尔)
//   reads         当前连续同链读数
//   stop          访问停点条目(checked() 命中),对象或 null
// 返回指令:{action:"continue"|"reload"|"halt", halt?{reason,...}}
// halt 的 reason 语义:
//   access_stop            停点命中,立即停止释放执行位(裁决第二条)
//   scan_budget_exhausted  累计时间预算耗尽(跨重载不清零的那个预算)
//   window_elapsed         本单执行窗(服务端 deadline)到点
//   no_progress            内容面停滞且重载配额用尽/装不下,无进展收尾
// 轮次由调用方拥有:同一轮可以预检+裁决各调一次,控制器不重复计数;
// 停滞判据依赖轮次差,重复计数会把停滞轮数翻倍误判。
function scanControllerRound(ctrl, input) {
  const round = Number.isSafeInteger(input && input.round) ? input.round : ctrl.rounds + 1;
  ctrl.rounds = Math.max(ctrl.rounds, round);
  const now = Number.isFinite(input && input.now) ? input.now : Date.now();
  if (input && input.stop) {
    ctrl.halt = {reason: "access_stop"};
    return {action: "halt", halt: ctrl.halt};
  }
  if (ctrl.windowEnd !== null && now >= ctrl.windowEnd) {
    ctrl.halt = {reason: "window_elapsed", elapsed_ms: now - ctrl.startedAt};
    return {action: "halt", halt: ctrl.halt};
  }
  if (now >= ctrl.budgetEnd) {
    ctrl.halt = {reason: "scan_budget_exhausted", elapsed_ms: now - ctrl.startedAt, budget_ms: ctrl.scanBudgetMs};
    return {action: "halt", halt: ctrl.halt};
  }
  const articles = Number.isSafeInteger(input && input.articles_seen) ? input.articles_seen : null;
  const reads = Number.isSafeInteger(input && input.reads) ? input.reads : 0;
  ctrl.bestReads = Math.max(ctrl.bestReads, reads);
  // 内容面变化判据:行数变化、候选出现、读数增长,任一即视为页面仍在
  // 演化,停滞计数清零;否则停滞轮数随轮次自然累计。
  if ((articles !== null && articles !== ctrl.prevArticles) || (input && input.candidate === true) || reads > 0) {
    ctrl.lastChangeRound = round;
  }
  if (articles !== null && (ctrl.maxArticles === null || articles > ctrl.maxArticles)) ctrl.maxArticles = articles;
  ctrl.prevArticles = articles;
  const stalledFor = round - ctrl.lastChangeRound;
  // 重载纠偏:内容面停滞达到阈值才考虑。配额消耗与停滞基线重置由
  // scanControllerReloaded 在真实发出 reload 后登记。
  if (stalledFor >= ctrl.stallRounds) {
    const reloadCost = 25000; // 一次重载+稳定+几轮观察的保守成本
    if (ctrl.reloads < ctrl.reloadCap &&
        (ctrl.windowEnd === null || now + reloadCost < ctrl.windowEnd) &&
        now + reloadCost < ctrl.budgetEnd) {
      return {action: "reload"};
    }
    // 配额尽或时间装不下:不是文档刷新能救的局面,无进展如实收尾。
    ctrl.halt = {reason: "no_progress", stalled_rounds: stalledFor,
      reloads_used: ctrl.reloads, best_reads: ctrl.bestReads,
      elapsed_ms: now - ctrl.startedAt};
    return {action: "halt", halt: ctrl.halt};
  }
  return {action: "continue"};
}

// 重载完成登记:配额消耗只在真实发出 reload 后计一次;停滞基线推到
// 当前轮,给新文档 stallRounds 轮的公平观察窗。
function scanControllerReloaded(ctrl) {
  ctrl.reloads++;
  ctrl.lastChangeRound = ctrl.rounds;
  ctrl.prevArticles = null;
}

// 供回执落库的预算快照:去掉内部基线字段,只留判读事实。
function scanControllerSnapshot(ctrl) {
  return {
    budget_ms: ctrl.scanBudgetMs,
    elapsed_ms: ctrl.halt && Number.isFinite(ctrl.halt.elapsed_ms) ? ctrl.halt.elapsed_ms : null,
    reloads: ctrl.reloads,
    reload_cap: ctrl.reloadCap,
    rounds: ctrl.rounds,
    best_reads: ctrl.bestReads,
    max_articles: ctrl.maxArticles,
    halt_reason: ctrl.halt ? ctrl.halt.reason : null,
  };
}

globalThis.YangmaoPostverifyCore = {
  resolveMutationEvidence,
  scanControllerInit,
  scanControllerRound,
  scanControllerReloaded,
  scanControllerSnapshot,
};
})();