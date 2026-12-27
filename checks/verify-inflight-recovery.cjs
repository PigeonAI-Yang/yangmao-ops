// issue #207 in-flight 孤儿回收 harness(node):从真实 background.js 抽取
// markInflight/clearInflight/recoverInterruptedJobs 原字节,验证 SW 换装
// 重载后 chrome.storage.local 里的无意图 preparing 单秒级按 not_submitted
// 退回;若服务端证明提交意图已落库,同一重放链退而按 unknown 进入对账。
// 承重判据:
//   T1 local 标记重放首选 not_submitted,成功后删键
//   T2 服务端以业务拒绝证明已有 intent 时补试 unknown,成功后删键
//   T3 网络/非业务失败不误报 unknown、不删键,留待下次启动
//   T4 已有终态/租约失效是永久结局,清键且不再重试
//   T5 生产接线在业务副作用前 await markInflight,且不再使用 session 存储
// 用法: node checks/verify-inflight-recovery.cjs [background.js 路径覆盖]
const fs = require("fs");
const vm = require("vm");

const SRC_PATH = process.argv[2] || require("path").join(__dirname, "..", "browser-extension", "background.js");
const src = fs.readFileSync(SRC_PATH, "utf8").replace(/\r\n/g, "\n");
const start = src.indexOf("async function markInflight(jobId,lease){");
const end = src.indexOf("async function workbenchCall(", start);
if (start < 0 || end < 0) { console.error("in-flight recovery extract failed"); process.exit(1); }
const span = src.slice(start, end);

const results = [];
function check(name, cond, detail) {
  results.push({ name, pass: !!cond, detail: detail || "" });
}

function area(backing) {
  return {
    get: async key => key === null ? { ...backing } : { [key]: backing[key] },
    set: async obj => { Object.assign(backing, obj); },
    remove: async key => { delete backing[key]; },
  };
}

function makeWorld(directCall) {
  const localBacking = {};
  const sessionBacking = {};
  const forbiddenSession = {
    get: async () => { throw new Error("session storage must not be used"); },
    set: async () => { throw new Error("session storage must not be used"); },
    remove: async () => { throw new Error("session storage must not be used"); },
  };
  const sandbox = {
    chrome: { storage: { local: area(localBacking), session: forbiddenSession } },
    console: { warn: () => {} }, Date, JSON, Object, Number, String, Promise, Error, RegExp,
    directCall,
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(span + "\n;globalThis.__api={markInflight,clearInflight,recoverInterruptedJobs};", sandbox);
  return { api: sandbox.__api, localBacking, sessionBacking };
}

function seed(backing, id, lease, at) {
  backing["ym_inflight_" + id] = { id, lease, at: at || new Date().toISOString() };
}

(async () => {
  // ————— T1:无意图 preparing 重放首选 not_submitted —————
  {
    const calls = [];
    const world = makeWorld(async body => { calls.push(body); return { recorded: true }; });
    seed(world.localBacking, 590, "lease-590");
    await world.api.recoverInterruptedJobs();
    check("T1a 重放恰好一次 finish 且首选 not_submitted",
      calls.length === 1 && calls[0].action === "finish" && calls[0].state === "not_submitted",
      "calls=" + JSON.stringify(calls.map(c => [c.action, c.state])));
    check("T1b 无意图快退原因带 preparing_stall 语义与现场时刻",
      calls[0]?.receipt?.reason === "not_submitted_after_preparing_stall" && !!calls[0]?.receipt?.inflight_since,
      calls[0] ? `reason=${calls[0].receipt && calls[0].receipt.reason}` : "no call");
    check("T1c 成功落账后 local 标记删除",
      !("ym_inflight_590" in world.localBacking), JSON.stringify(world.localBacking));
  }

  // ————— T2:服务端拒绝证明 intent 已落库,补试 unknown —————
  {
    const calls = [];
    const world = makeWorld(async body => {
      calls.push(body);
      if (body.state === "not_submitted") throw Error("refused: 回执与已存意图或原稿不符");
      return { recorded: true };
    });
    seed(world.localBacking, 591, "lease-591");
    await world.api.recoverInterruptedJobs();
    check("T2a 已有意图时按 not_submitted→unknown 顺序重放",
      calls.length === 2 && calls[0].state === "not_submitted" && calls[1].state === "unknown",
      "states=" + JSON.stringify(calls.map(c => c.state)));
    check("T2b unknown 回执保留 execute_interrupted 对账语义",
      calls[1]?.receipt?.reason === "execute_interrupted",
      calls[1] ? `reason=${calls[1].receipt && calls[1].receipt.reason}` : "no fallback");
    check("T2c unknown 成功落账后 local 标记删除",
      !("ym_inflight_591" in world.localBacking), JSON.stringify(world.localBacking));
  }

  // ————— T3:网络失败不补试 unknown、不删键 —————
  {
    const calls = [];
    const world = makeWorld(async body => { calls.push(body); throw new TypeError("fetch failed"); });
    seed(world.localBacking, 592, "lease-592");
    await world.api.recoverInterruptedJobs();
    check("T3a 网络失败只尝试 not_submitted,不制造 unknown 误报",
      calls.length === 1 && calls[0].state === "not_submitted",
      "calls=" + calls.length);
    check("T3b 网络失败保留标记待下一次 SW 启动重试",
      world.localBacking["ym_inflight_592"]?.lease === "lease-592", JSON.stringify(world.localBacking));
  }

  // ————— T4:永久结局清键,不反复重放 —————
  {
    const terminalCalls = [];
    const terminal = makeWorld(async body => { terminalCalls.push(body); throw Error("refused: 已有终态"); });
    seed(terminal.localBacking, 593, "lease-593");
    await terminal.api.recoverInterruptedJobs();
    check("T4a 已有终态一次重放后清键且零补试",
      terminalCalls.length === 1 && !("ym_inflight_593" in terminal.localBacking),
      `calls=${terminalCalls.length} keys=${Object.keys(terminal.localBacking).length}`);

    const leaseCalls = [];
    const stale = makeWorld(async body => { leaseCalls.push(body); throw Error("refused: 该扩展未领取此任务"); });
    seed(stale.localBacking, 594, "old-lease");
    await stale.api.recoverInterruptedJobs();
    check("T4b 旧租约失效一次重放后清键且零补试",
      leaseCalls.length === 1 && !("ym_inflight_594" in stale.localBacking),
      `calls=${leaseCalls.length} keys=${Object.keys(stale.localBacking).length}`);
  }

  // ————— T5:存储层与生产接线 —————
  {
    const world = makeWorld(async () => ({ recorded: true }));
    await world.api.markInflight(595, "lease-595");
    check("T5a markInflight 真实写入 chrome.storage.local",
      world.localBacking["ym_inflight_595"]?.lease === "lease-595", JSON.stringify(world.localBacking));
    await world.api.clearInflight(595);
    check("T5b clearInflight 真实清除 chrome.storage.local 键",
      !("ym_inflight_595" in world.localBacking), JSON.stringify(world.localBacking));
    check("T5c 抽取块不再触碰 chrome.storage.session",
      !/chrome\.storage\.session/.test(span), /chrome\.storage\.session/.test(span) ? "session reference in extracted span" : "");
    check("T5d execute 在业务副作用前 await markInflight",
      /if\(!daily\)await markInflight\(job\.id,job\.lease\);/.test(src), /if\(!daily\)await markInflight\(job\.id,job\.lease\);/.test(src) ? "" : "await wiring missing");
  }

  const failed = results.filter(r => !r.pass);
  for (const r of results) console.log(`${r.pass ? "PASS" : "FAIL"} ${r.name}${r.detail ? " — " + r.detail : ""}`);
  if (failed.length) {
    console.error(`verify-inflight-recovery: ${failed.length}/${results.length} failed`);
    process.exit(1);
  }
  console.log(`verify-inflight-recovery: ${results.length}/${results.length} passed`);
})().catch(error => { console.error(error && error.stack || error); process.exit(1); });
