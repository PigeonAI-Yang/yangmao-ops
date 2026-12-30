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
const end = src.indexOf("// 启动即补一次", start);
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
    jobs: new Map(),
    directCall,
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(span + "\n;globalThis.__api={markInflight,clearInflight,recoverInterruptedJobs};", sandbox);
  return { api: sandbox.__api, localBacking, sessionBacking, jobs: sandbox.jobs };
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
    check("T3b 网络失败保留标记待下一次启动或业务心跳重试",
      world.localBacking["ym_inflight_592"]?.lease === "lease-592", JSON.stringify(world.localBacking));
  }

  // ————— T3c:同一 SW 的后续心跳可补跑网络失败留下的标记 —————
  {
    const calls = [];
    let fail = true;
    const world = makeWorld(async body => {
      calls.push(body);
      if (fail) throw new TypeError("fetch failed");
      return { recorded: true };
    });
    seed(world.localBacking, 596, "lease-596");
    await world.api.recoverInterruptedJobs();
    fail = false;
    await world.api.recoverInterruptedJobs();
    check("T3c 后续心跳重试同一 local 标记并在落账后删键",
      calls.length === 2 && calls.every(c => c.id === 596 && c.lease === "lease-596") && !("ym_inflight_596" in world.localBacking),
      `calls=${calls.length} keys=${Object.keys(world.localBacking).length}`);
  }

  // ————— T3d:本 worker 仍在执行的长单不是孤儿,心跳补跑绝不能误结案 —————
  {
    const calls = [];
    const world = makeWorld(async body => { calls.push(body); return { recorded: true }; });
    seed(world.localBacking, 598, "lease-598");
    world.jobs.set(598, { lease: "lease-598" });
    await world.api.recoverInterruptedJobs();
    check("T3d 内存活跃 jobs 中的 in-flight 标记跳过且零 finish",
      calls.length === 0 && world.localBacking["ym_inflight_598"]?.lease === "lease-598",
      `calls=${calls.length} keys=${Object.keys(world.localBacking).length}`);
    world.jobs.delete(598);
    await world.api.recoverInterruptedJobs();
    check("T3e 执行帧释放后同一标记才按孤儿结算",
      calls.length === 1 && calls[0].state === "not_submitted" && !("ym_inflight_598" in world.localBacking),
      `calls=${calls.length} keys=${Object.keys(world.localBacking).length}`);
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
    check("T5e 业务心跳周期补跑 in-flight recovery",
      /void recoverInterruptedJobs\(\)\.catch\(\(\)=>\{\}\);[\s\S]{0,120}void pollDue\(\);/.test(src),
      "alarm heartbeat wiring missing");
    const startupAt = src.indexOf("void recoverInterruptedJobs().catch(()=>{});", end);
    const workbenchAt = src.indexOf("async function workbenchCall(", end);
    check("T5f 启动重放接线在函数/守卫/jobs 初始化之后",
      startupAt > end && workbenchAt > startupAt,
      `startup=${startupAt} extract_end=${end} workbench=${workbenchAt}`);
  }

  // ————— T6:finish 的 HTTP 5xx 是暂态不可达,不得被当成业务拒绝补试 unknown —————
  {
    const dcStart = src.indexOf("async function directCall(body,options={}){");
    const dcEnd = src.indexOf("const waiting =", dcStart);
    check("T6a directCall 抽取边界完整", dcStart >= 0 && dcEnd > dcStart, `start=${dcStart} end=${dcEnd}`);
    const directSpan = src.slice(dcStart, dcEnd);
    async function directWorld(status) {
      const sandbox = {
        ORIGIN: "http://127.0.0.1:8774", BUILD_ID: "test", VERSION: 3, BOOTED_AT: "boot",
        chrome: { runtime: { getURL: () => "chrome-extension://test/" } },
        YangmaoDesktopIdentity: { shared: () => ({ fields: async () => null }) },
        engine: () => "chrome", pairingToken: async () => null,
        fetch: async () => ({ ok: false, status, json: async () => ({ error: "db busy" }) }),
        AbortSignal, Error, Object, Number, String, JSON, Promise, Uint8Array, btoa,
      };
      sandbox.globalThis = sandbox;
      vm.createContext(sandbox);
      vm.runInContext(directSpan + "\n;globalThis.__directCall=directCall;", sandbox);
      try {
        await sandbox.__directCall({ action: "finish", id: 597, lease: "lease-597", state: "not_submitted" });
        return null;
      } catch (error) { return error; }
    }
    const transient = await directWorld(500);
    check("T6b finish 500 保持 localUnavailable 传输失败语义",
      transient?.localUnavailable === true && !String(transient?.message || "").startsWith("refused:"),
      String(transient && transient.message));
    const refused = await directWorld(409);
    check("T6c finish 409 仍保留 refused 业务拒绝前缀",
      String(refused?.message || "").startsWith("refused:"), String(refused && refused.message));
  }

  const failed = results.filter(r => !r.pass);
  for (const r of results) console.log(`${r.pass ? "PASS" : "FAIL"} ${r.name}${r.detail ? " — " + r.detail : ""}`);
  if (failed.length) {
    console.error(`verify-inflight-recovery: ${failed.length}/${results.length} failed`);
    process.exit(1);
  }
  console.log(`verify-inflight-recovery: ${results.length}/${results.length} passed`);
})().catch(error => { console.error(error && error.stack || error); process.exit(1); });
