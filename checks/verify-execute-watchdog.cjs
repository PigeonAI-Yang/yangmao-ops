// item 235 execute 悬挂硬化 harness(node):从真实 background.js 抽取
// jobs 看门狗区块与 finish 单发令牌闭包,以可控时钟驱动,验证 CTO
// 设计评审(2026-12-11 msg_3cbafaa042fd 预派)预先钉死的三格承重:
//   T1 永悬 promise 五分钟级内强制结案 unknown/execute_watchdog_stall
//   T2 僵尸 continuation 苏醒再 finish 直接丢弃(不调 send、不覆写)
//   T3 慢速前进(每 4 分钟一 mark)永不被误杀
// 生产事故背景:execute() 内部任何永不 resolve 的 await 让 jobs.size
// 永久非零,pollDue 首行闸静默掐死发布车道——无告警、无自愈、无
// 观测面。生死判据是进步(last_progress_at)而非耗时。
// 用法: node checks/verify-execute-watchdog.cjs [background.js 路径覆盖]
const fs = require("fs");
const vm = require("vm");

const SRC_PATH = process.argv[2] || require("path").join(__dirname, "..", "browser-extension", "background.js");
const src = fs.readFileSync(SRC_PATH, "utf8").replace(/\r\n/g, "\n");

// —— 提取:jobs 看门狗区块(finishSealed 声明到 jobsWatchdog 函数尾,连续)——
function extractJobsBlock() {
  const start = src.indexOf("const finishSealed = new Set();");
  if (start < 0) throw new Error("missing finishSealed declaration");
  const fnStart = src.indexOf("async function jobsWatchdog(){", start);
  if (fnStart < 0) throw new Error("missing jobsWatchdog");
  let depth = 0, i = src.indexOf("{", fnStart);
  for (; i < src.length; i++) {
    if (src[i] === "{") depth++;
    else if (src[i] === "}") { depth--; if (!depth) break; }
  }
  return src.slice(start, i + 1);
}
// —— 提取:execute 的 finish 闭包(真字节,不是抄写副本)——
function extractFinishClosure() {
  const start = src.indexOf("const finish=(state,receipt)=>{");
  if (start < 0) throw new Error("missing finish closure");
  let depth = 0, i = src.indexOf("{", start);
  for (; i < src.length; i++) {
    if (src[i] === "{") depth++;
    else if (src[i] === "}") {
      depth--;
      if (!depth) {
        let j = i + 1;
        while (j < src.length && src[j] !== ";") j++;
        return src.slice(start, j + 1);
      }
    }
  }
  throw new Error("finish closure unterminated");
}

const jobsBlock = extractJobsBlock();
const finishPiece = extractFinishClosure();

const results = [];
function check(name, cond, detail) {
  results.push({ name, pass: !!cond, detail: detail || "" });
}

function makeWorld() {
  const sendLog = [];
  const sandbox = {
    console, JSON, Object, Map, Set, Promise, Array, Number, String, Math, Date,
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(jobsBlock, sandbox);
  return { sandbox, sendLog };
}

// finish 工厂:把真实闭包源码嵌进合成 execute 帧作用域——闭包引用的
// 外部变量全部在帧内声明,测的是真闭包字节。env 对象挂到 globalThis
// 再让沙箱内工厂读取——避开对象序列化问题。
function makeFinish(sandbox, env) {
  sandbox.__finishEnv = env;
  const factorySrc = `
    globalThis.__finishResult = (function(){
      const env = globalThis.__finishEnv;
      const job = env.job, core = env.core, send = env.send;
      let outcomeState = null, dailyFinish = null, dailyTerminal = false, finishPromise = null;
      const trace = [];
      const daily = false, tab = null, capture = null, composeNavigation = null, composerInput = null;
      const publicDocument = null, dailyProfileDocument = null;
      const narrowEvidence = () => null;
      const clearInflight = () => {};
      ${finishPiece}
      return { finish, trace };
    })();
  `;
  vm.runInContext(factorySrc, sandbox);
  return sandbox.__finishResult;
}

// 生产注册块同型的桥:把 finish 闭包与 lease 写入 jobs 条目。
function registerInWatchdog(sandbox, id, finish, lease) {
  sandbox.__bridgeFinish = finish;
  vm.runInContext(`
    jobsTrack(${id});
    const e = jobs.get(${id});
    e.lease = ${JSON.stringify(lease)};
    e.finish = globalThis.__bridgeFinish;
  `, sandbox);
}
async function tick(sandbox) {
  await vm.runInContext("jobsWatchdog()", sandbox);
  // finish 内部 mutation 提取+send 是微任务链,让出两轮宏任务
  await new Promise(r => setTimeout(r, 0));
  await new Promise(r => setTimeout(r, 0));
}

(async () => {
  const realNow = Date.now;
  let clock = realNow();
  const setNow = (ms) => { clock = ms; Date.now = () => clock; };
  const advance = (ms) => { clock += ms; Date.now = () => clock; };
  setNow(realNow());

  // ————— T1:永悬 execute 五分钟级内被看门狗强制结案 —————
  {
    const { sandbox, sendLog } = makeWorld();
    const job = { id: 501, lease: "lease-501" };
    const send = async (body) => { sendLog.push(body); return { recorded: true, id: job.id, state: body.state }; };
    const { finish, trace } = makeFinish(sandbox, { job, core: { id: job.id, lease: job.lease }, send });
    registerInWatchdog(sandbox, 501, finish, "lease-501");

    // 悬挂:零进步,快进 5 分 01 秒(恰好越过停滞阈值一拍)
    advance(5 * 60 * 1000 + 1000);
    await tick(sandbox);
    const finishCalls = sendLog.filter(b => b.action === "finish");
    check("T1a 永悬单被强制结案(恰好一次 finish 落账)",
      finishCalls.length === 1, "finish_calls=" + finishCalls.length);
    const fc = finishCalls[0];
    check("T1b 结案 unknown + reason=execute_watchdog_stall",
      !!fc && fc.state === "unknown" && fc.receipt && fc.receipt.reason === "execute_watchdog_stall",
      fc ? `state=${fc.state} reason=${fc.receipt && fc.receipt.reason}` : "no finish call");
    check("T1c 结案收据带停滞证据(stall_ms/last_mark 键在场)",
      !!fc && !!fc.receipt && "stall_ms" in fc.receipt && "last_mark" in fc.receipt && fc.receipt.stall_ms >= 5 * 60 * 1000,
      fc ? `stall_ms=${fc.receipt && fc.receipt.stall_ms}` : "");

    const jobsSize = vm.runInContext("jobs.size", sandbox);
    const sealed = vm.runInContext("finishSealed.has(501)", sandbox);
    check("T1d 结案成功后条目释放+墓碑封口(车道闸门重开)",
      jobsSize === 0 && sealed === true, `jobs.size=${jobsSize} sealed=${sealed}`);

    // ———— T2:僵尸 continuation 苏醒再 finish ————
    const beforeCount = sendLog.filter(b => b.action === "finish").length;
    const zombieResult = await finish("confirmed", { permalink: "https://x.com/ymtuanlive/status/2139999999999999999" });
    await new Promise(r => setTimeout(r, 10));
    const afterCount = sendLog.filter(b => b.action === "finish").length;
    check("T2a 僵尸 finish 被丢弃(零新增落账调用)",
      afterCount === beforeCount && !!zombieResult && zombieResult.discarded === true,
      `before=${beforeCount} after=${afterCount} discarded=${zombieResult && zombieResult.discarded}`);
    const zombTrace = trace.filter(t => t.step === "finish_discarded_zombie");
    check("T2b 僵尸丢弃落 trace 注记(finish_discarded_zombie)",
      zombTrace.length >= 1, `trace_hits=${zombTrace.length}`);
    const lastZombie = vm.runInContext("lastZombie ? lastZombie.id : null", sandbox);
    check("T2c 僵尸丢弃暴露遥测(lastZombie=501)",
      lastZombie === 501, `lastZombie=${lastZombie}`);
  }

  // ————— T3:慢速前进不误杀 —————
  {
    const { sandbox, sendLog } = makeWorld();
    const job = { id: 502, lease: "lease-502" };
    const send = async (body) => { sendLog.push(body); return { recorded: true, id: job.id, state: body.state }; };
    const { finish } = makeFinish(sandbox, { job, core: { id: job.id, lease: job.lease }, send });
    registerInWatchdog(sandbox, 502, finish, "lease-502");

    // 慢重扫:每 4 分钟一次进步心跳,总跨度 20 分钟远超 5 分钟阈值
    for (let round = 0; round < 5; round++) {
      advance(4 * 60 * 1000);
      vm.runInContext(`jobsProgress(502,"slow_round_${round}")`, sandbox);
      await tick(sandbox);
    }
    const finishCalls = sendLog.filter(b => b.action === "finish");
    check("T3a 慢速前进 20 分钟零误杀(无强制结案)",
      finishCalls.length === 0, `finish_calls=${finishCalls.length}`);
    const stillTracked = vm.runInContext("jobs.has(502)", sandbox);
    const lastMark = vm.runInContext("jobs.has(502) ? jobs.get(502).last_mark : null", sandbox);
    check("T3b 慢速单条目在场且 last_mark 跟到末轮",
      stillTracked === true && lastMark === "slow_round_4",
      `tracked=${stillTracked} last_mark=${lastMark}`);

    // ———— T4 附格:正常帧首次 finish 真实生效、二次被单发令牌丢弃 ————
    const ok = await finish("confirmed", { permalink: "https://x.com/ymtuanlive/status/2131111111111111111" });
    await new Promise(r => setTimeout(r, 10));
    const firstCalls = sendLog.filter(b => b.action === "finish").length;
    const dup = await finish("unknown", { reason: "zombie_test" });
    await new Promise(r => setTimeout(r, 10));
    const secondCalls = sendLog.filter(b => b.action === "finish").length;
    check("T4a 正常帧首次 finish 真实落账(recorded=true)",
      firstCalls === 1 && !!ok && ok.recorded === true,
      `first=${firstCalls} recorded=${ok && ok.recorded}`);
    check("T4b 正常帧二次 finish 被单发令牌丢弃(零新增)",
      secondCalls === 1 && !!dup && dup.discarded === true,
      `second=${secondCalls} discarded=${dup && dup.discarded}`);
  }

  // ————— T5:lease/finish 未注册的超龄条目被跳过(注册前窗口防误杀)—————
  {
    const { sandbox, sendLog } = makeWorld();
    vm.runInContext("jobsTrack(503)", sandbox);
    advance(6 * 60 * 1000);
    await tick(sandbox);
    check("T5a 未注册条目停滞超龄也零结案",
      sendLog.filter(b => b.action === "finish").length === 0, "");
    check("T5b 未注册条目不被误删", vm.runInContext("jobs.has(503)", sandbox) === true, "");
  }

  // ————— T6:遥测明细形状(车道观测面)—————
  {
    const { sandbox } = makeWorld();
    vm.runInContext("jobsTrack(504)", sandbox);
    advance(90 * 1000);
    vm.runInContext('jobsProgress(504,"compose_click")', sandbox);
    const tele = vm.runInContext("JSON.stringify(jobsTelemetry())", sandbox);
    const rows = JSON.parse(tele);
    const row = rows.find(r => r.id === 504);
    check("T6a 遥测带 jobs 明细(id/last_mark/age/stall)",
      !!row && row.last_mark === "compose_click" && row.age_ms >= 90000 && typeof row.stall_ms === "number",
      row ? `mark=${row.last_mark} age=${row.age_ms}` : "row missing");
    check("T6b 遥测时刻为 ISO 串(服务端可读)", !!row && /^\d{4}-\d{2}-\d{2}T/.test(row.entered_at), "");
  }

  // ————— S1-S6 静态结构断言:生产接线在位 —————
  check("S1 看门狗挂入 POLL alarm 监听",
    /void jobsWatchdog\(\)\.catch/.test(src), "");
  check("S2 telemetry 上行带 jobs 明细",
    /action:"telemetry",jobs:jobsTelemetry\(\)/.test(src), "");
  check("S3 mark() 同步刷新进步心跳",
    /jobsProgress\(job\.id,step\)/.test(src), "");
  const finPos = src.indexOf("const finish=(state,receipt)=>{");
  const regPos = src.indexOf("watchdogEntry.lease=job.lease;watchdogEntry.finish=finish;");
  const tryPos = src.indexOf("try{", regPos);
  check("S4 注册块在 finish 定义之后、业务 try 段之前",
    finPos > 0 && regPos > finPos && tryPos > regPos && tryPos - regPos < 400,
    `fin=${finPos} reg=${regPos} try=${tryPos}`);
  check("S5 注册点全切 jobsTrack(jobs.add 清零)",
    !/[^a-zA-Z]jobs\.add\(/.test(src), "");
  check("S6 pollDue 不被其他任务的 jobs.size 全局阻塞",
    !/async function pollDue\(\)\{\s*\n?\s*if\(jobs\.size\)return;/.test(src) &&
      /async function pollDue\(\)[\s\S]{0,500}directCall\(\{action:"next"/.test(src), "");
  // CTO msg_ee16bc344c94 粒度硬前置:mark 必须下沉到循环内部——粗粒度
  // 阶段打点会让健康但慢的重扫在第五分钟被看门狗误杀(误杀确定性,
  // 不是风险)。S7 抽查承重循环体的打点存在性。
  const rescanBody = src.slice(src.indexOf("for(let round=1;round<=SCAN_ROUNDS"), src.indexOf("for(let round=1;round<=SCAN_ROUNDS") + 2000);
  check("S7a rescan 循环体内存在 mark 调用(粒度硬前置)",
    /mark\("profile_rescan_round"/.test(rescanBody), "");
  check("S7b reloadAndSettle 尝试循环打点",
    /mark\("profile_reload_attempt"/.test(src), "");
  check("S7c composer 挂载轮询打点", /mark\("composer_mount_poll"/.test(src), "");
  check("S7d 附件上传等待循环打点", /mark\("upload_wait_round"/.test(src), "");
  check("S7e 高频同型 mark 折叠机制在场(回执帽保护)",
    /last\.step===step/.test(src) && /last\.count/.test(src), "");

  Date.now = realNow;

  let pass = 0, fail = 0;
  for (const r of results) {
    if (r.pass) { pass++; console.log(`PASS ${r.name}${r.detail ? " — " + r.detail : ""}`); }
    else { fail++; console.log(`FAIL ${r.name}${r.detail ? " — " + r.detail : ""}`); }
  }
  console.log(`\n${pass}/${pass + fail} PASS`);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error("harness error:", e); process.exit(2); });
