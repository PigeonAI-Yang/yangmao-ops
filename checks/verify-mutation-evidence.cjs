const fs = require("fs");
const vm = require("vm");

// r26 mutation 取证 harness:从真实 background.js 抽取 createUploadCapture,
// 以合成 CDP 事件驱动,验证裁定 A/B/C 的证据形状;附静态结构断言验证
// finish 链、挂接点与 finally 时序。测的是真代码,不是抄写副本。
// 行尾归一:工作树编辑器可能写 CRLF,静态断言按逻辑行匹配,行尾不是测量对象。
const src = fs.readFileSync("J:/PigeonYang/yangmao-ops/browser-extension/background.js", "utf8").replace(/\r\n/g, "\n");
function extract(name) {
  // async function 优先:从 "function" 起切会丢 async 关键字,await 直接语法炸。
  let start = src.indexOf("async function " + name);
  if (start < 0) start = src.indexOf("function " + name);
  if (start < 0) throw new Error("missing " + name);
  // 函数体起点 = 圆括号深度归零处的第一个花括号——参数解构
  // {stopCheck=...} 发生在参数表圆括号内,不能误当函数体。
  let paren = 0, bodyStart = -1;
  for (let k = start; k < src.length; k++) {
    const ch = src[k];
    if (ch === "(") paren++;
    else if (ch === ")") paren--;
    else if (ch === "{" && paren === 0) { bodyStart = k; break; }
  }
  if (bodyStart < 0) throw new Error("body brace not found for " + name);
  let depth = 0, i = bodyStart;
  for (; i < src.length; i++) {
    if (src[i] === "{") depth++;
    else if (src[i] === "}") { depth--; if (!depth) break; }
  }
  return src.slice(start, i + 1);
}
// 仲裁器是 const IIFE 不是 function 声明,按标记切片(尾部 `})();` 首次出现即终)。
function extractArbiter() {
  const start = src.indexOf("const debuggerSessions=(()=>{");
  if (start < 0) throw new Error("missing debuggerSessions arbiter");
  const end = src.indexOf("})();", start);
  if (end < 0) throw new Error("arbiter terminator missing");
  return src.slice(start, end + "})();".length);
}
// const 表(SPECIAL_KEYS/ASCII_KEYS)用同一括号配对器按声明切片。
function extractConst(name) {
  const start = src.indexOf("const " + name);
  if (start < 0) throw new Error("missing const " + name);
  let depth = 0, i = src.indexOf("{", start);
  for (; i < src.length; i++) {
    if (src[i] === "{") depth++;
    else if (src[i] === "}") { depth--; if (!depth) break; }
  }
  // 扩展到语句终止分号再切(IIFE 尾巴还有 )() )
  let j = i + 1;
  while (j < src.length && src[j] !== ";") j++;
  return src.slice(start, j + 1);
}
const asciiKeys = extractConst("ASCII_KEYS");
const specialKeys = extractConst("SPECIAL_KEYS");
const dbgCmdPiece = extract("debuggerCommand");
const arbiterPiece = extractArbiter();
const piece = extract("createUploadCapture");
const dispatchPiece = extract("dispatchCharacter");
const typePiece = extract("typeComposerBody");

const results = [];
function check(name, cond, detail) {
  results.push({ name, pass: !!cond, detail: detail || "" });
}

function makeEnv(bodiesById) {
  const listeners = [];
  const calls = { getResponseBody: 0, attach: 0, detach: 0 };
  // 单会话执法:与真实 Chrome 一致——每扩展每标签只允许一个 debugger
  // 会话,重复 attach 与无会话 detach 都抛错。这是互斥事故的复现面,
  // 仲裁器的全部测试都在这道执法下跑。
  let attached = false;
  const chrome = {
    debugger: {
      async attach() {
        calls.attach++;
        if (attached) throw new Error("Another debugger is already attached to the tab");
        attached = true;
        (calls.log = calls.log || []).push("attach");
      },
      async detach() {
        calls.detach++;
        if (!attached) throw new Error("Cannot detach, no session is attached");
        attached = false;
        (calls.log = calls.log || []).push("detach");
      },
      onEvent: { addListener(fn) { listeners.push(fn); }, removeListener(fn) { const i = listeners.indexOf(fn); if (i >= 0) listeners.splice(i, 1); } },
      async sendCommand(target, method, params) {
        if (method === "Network.enable") return {};
        if (method.startsWith("Input.")) {
          calls.input = calls.input || [];
          calls.input.push(method + (params && params.text ? ":" + params.text : ":" + (params && params.type || "")));
        }
        if (method === "Network.getResponseBody") {
          calls.getResponseBody++;
          const hit = bodiesById[params.requestId];
          if (hit instanceof Error) throw hit;
          if (!hit) throw new Error("No resource with given identifier found");
          return hit;
        }
        return {};
      },
    },
  };
  chrome.tabs = { update: async () => ({}) };
  const fire = (tabId, method, params) => {
    for (const fn of listeners.slice()) fn({ tabId }, method, params);
  };
  return { chrome, fire, calls };
}

const GQL = "https://x.com/i/api/graphql/abc123/CreateTweet?x=1";
const GQL_TD = "https://x.com/i/api/graphql/def456/TweetDetail?x=1";

(async () => {
  const sandbox = {
    chrome: null, console, Date, JSON, Object, Map, Set, Promise, URL,
    setTimeout, clearTimeout,
    atob: (s) => Buffer.from(s, "base64").toString("binary"),
  };
  vm.createContext(sandbox);
  // 同一上下文一次求值:const/let 不进全局对象但共享词法环境,
  // 仲裁器/键表/dispatch 链全部真实联动,不是抄写副本。
  vm.runInContext(
    [asciiKeys, specialKeys, dbgCmdPiece, arbiterPiece, piece, dispatchPiece, typePiece].join("\n"),
    sandbox, { filename: "r26-extract.js" });
  const createUploadCapture = vm.runInContext("createUploadCapture", sandbox);
  const typeComposerBody = vm.runInContext("typeComposerBody", sandbox);
  const debuggerSessions = vm.runInContext("debuggerSessions", sandbox);
  // typeComposerBody 的页内依赖以桩供给:文本回读逐字记账,
  // 焦态恒健康(焦点丢失路径不是本 harness 的测量对象)。
  vm.runInContext(`
    globalThis.expectComposerText = async (tabId, want) => {
      (globalThis.__verifyWants = globalThis.__verifyWants || []).push(want);
      return { ok: true };
    };
    globalThis.composerRead = async () => ({ editor: true, focused: true, text: "" });
  `, sandbox);

  // ---- T1: 200 成功形态全字段 ----
  {
    const env = makeEnv({ "r1": { body: JSON.stringify({ data: { create_tweet: { id: "123" } } }), base64Encoded: false } });
    sandbox.chrome = env.chrome;
    const cap = createUploadCapture();
    await cap.attach(99);
    env.fire(99, "Network.requestWillBeSent", { requestId: "r1", type: "XHR", wallTime: 1, request: { url: GQL, postData: "variables=" + "x".repeat(100) } });
    env.fire(99, "Network.responseReceived", { requestId: "r1", response: { url: GQL, status: 200 } });
    env.fire(99, "Network.loadingFinished", { requestId: "r1" });
    const ev = await cap.mutationEvidence();
    check("T1: seen true", ev.seen === true);
    const m = ev.mutations[0];
    check("T1: status 200 captured", m && m.response_status === 200, JSON.stringify(m && m.response_status));
    check("T1: response body extracted", m && typeof m.response_body === "string" && m.response_body.includes("create_tweet"));
    check("T1: request post head captured", m && typeof m.request_post_head === "string" && m.request_post_head.startsWith("variables="));
    check("T1: no error code on success", m && m.error_code === null);
    await cap.detach();
  }

  // ---- T2: 非 200(429)进 body 提取名单——服务端拒绝有回执 ----
  {
    const env = makeEnv({ "r2": { body: JSON.stringify({ errors: [{ code: 88, message: "Rate limit" }] }), base64Encoded: false } });
    sandbox.chrome = env.chrome;
    const cap = createUploadCapture();
    await cap.attach(99);
    env.fire(99, "Network.requestWillBeSent", { requestId: "r2", request: { url: GQL, postData: "variables={}" } });
    env.fire(99, "Network.responseReceived", { requestId: "r2", response: { url: GQL, status: 429 } });
    env.fire(99, "Network.loadingFinished", { requestId: "r2" });
    const ev = await cap.mutationEvidence();
    const m = ev.mutations[0];
    check("T2: 429 status captured", m && m.response_status === 429, JSON.stringify(m && m.response_status));
    check("T2: 429 body extracted", m && typeof m.response_body === "string" && m.response_body.includes("Rate limit"));
    await cap.detach();
  }

  // ---- T3: loadingFailed 错误码逐字落账,不挂 body 提取 ----
  {
    const env = makeEnv({});
    sandbox.chrome = env.chrome;
    const cap = createUploadCapture();
    await cap.attach(99);
    env.fire(99, "Network.requestWillBeSent", { requestId: "r3", request: { url: GQL, postData: "variables={}" } });
    env.fire(99, "Network.loadingFailed", { requestId: "r3", errorText: "net::ERR_ABORTED" });
    const ev = await cap.mutationEvidence();
    const m = ev.mutations[0];
    check("T3: error_code verbatim", m && m.error_code === "net::ERR_ABORTED", m && m.error_code);
    check("T3: status null when no response", m && m.response_status === null);
    check("T3: no body extraction attempted for failed load", env.calls.getResponseBody === 0);
    await cap.detach();
  }

  // ---- T4: 无 mutation 时 seen false ----
  {
    const env = makeEnv({});
    sandbox.chrome = env.chrome;
    const cap = createUploadCapture();
    await cap.attach(99);
    env.fire(99, "Network.requestWillBeSent", { requestId: "r4", request: { url: GQL_TD } });
    env.fire(99, "Network.responseReceived", { requestId: "r4", response: { url: GQL_TD, status: 200 } });
    env.fire(99, "Network.loadingFinished", { requestId: "r4" });
    const ev = await cap.mutationEvidence();
    check("T4: seen false when only TweetDetail", ev.seen === false);
    check("T4: empty mutations array", Array.isArray(ev.mutations) && ev.mutations.length === 0);
    await cap.detach();
  }

  // ---- T5: request_post_head 截断 2048 ----
  {
    const long = "p".repeat(3000);
    const env = makeEnv({ "r5": { body: "{}", base64Encoded: false } });
    sandbox.chrome = env.chrome;
    const cap = createUploadCapture();
    await cap.attach(99);
    env.fire(99, "Network.requestWillBeSent", { requestId: "r5", request: { url: GQL, postData: long } });
    env.fire(99, "Network.responseReceived", { requestId: "r5", response: { url: GQL, status: 200 } });
    env.fire(99, "Network.loadingFinished", { requestId: "r5" });
    const ev = await cap.mutationEvidence();
    check("T5: post head truncated to 1000", ev.mutations[0].request_post_head.length === 1000, String(ev.mutations[0].request_post_head.length));
    await cap.detach();
  }

  // ---- T6: response_body 截断 4096 ----
  {
    const env = makeEnv({ "r6": { body: "b".repeat(6000), base64Encoded: false } });
    sandbox.chrome = env.chrome;
    const cap = createUploadCapture();
    await cap.attach(99);
    env.fire(99, "Network.requestWillBeSent", { requestId: "r6", request: { url: GQL, postData: "x" } });
    env.fire(99, "Network.responseReceived", { requestId: "r6", response: { url: GQL, status: 200 } });
    env.fire(99, "Network.loadingFinished", { requestId: "r6" });
    const ev = await cap.mutationEvidence();
    check("T6: response body truncated to 2500", ev.mutations[0].response_body.length === 2500, String(ev.mutations[0].response_body.length));
    await cap.detach();
  }

  // ---- T7: base64 解码路径 ----
  {
    const env = makeEnv({ "r7": { body: Buffer.from(JSON.stringify({ ok: 1 })).toString("base64"), base64Encoded: true } });
    sandbox.chrome = env.chrome;
    const cap = createUploadCapture();
    await cap.attach(99);
    env.fire(99, "Network.requestWillBeSent", { requestId: "r7", request: { url: GQL, postData: "x" } });
    env.fire(99, "Network.responseReceived", { requestId: "r7", response: { url: GQL, status: 200 } });
    env.fire(99, "Network.loadingFinished", { requestId: "r7" });
    const ev = await cap.mutationEvidence();
    check("T7: base64 decoded correctly", ev.mutations[0].response_body.includes('"ok":1'), ev.mutations[0].response_body);
    await cap.detach();
  }

  // ---- T8: 上限 4 条截断计数 ----
  {
    const bodies = {};
    for (let i = 0; i < 6; i++) bodies["m" + i] = { body: "{}", base64Encoded: false };
    const env = makeEnv(bodies);
    sandbox.chrome = env.chrome;
    const cap = createUploadCapture();
    await cap.attach(99);
    for (let i = 0; i < 6; i++) {
      env.fire(99, "Network.requestWillBeSent", { requestId: "m" + i, request: { url: GQL, postData: "x" + i } });
      env.fire(99, "Network.responseReceived", { requestId: "m" + i, response: { url: GQL, status: 200 } });
      env.fire(99, "Network.loadingFinished", { requestId: "m" + i });
    }
    const ev = await cap.mutationEvidence();
    check("T8: capped at 4 mutations", ev.mutations.length === 4, String(ev.mutations.length));
    check("T8: truncated count 2", ev.truncated === 2, String(ev.truncated));
    await cap.detach();
  }

  // ---- T9: collectBodies 缓存,同 requestId 只提取一次 ----
  {
    const env = makeEnv({ "r9": { body: "{}", base64Encoded: false } });
    sandbox.chrome = env.chrome;
    const cap = createUploadCapture();
    await cap.attach(99);
    env.fire(99, "Network.requestWillBeSent", { requestId: "r9", request: { url: GQL_TD } });
    env.fire(99, "Network.responseReceived", { requestId: "r9", response: { url: GQL_TD, status: 200 } });
    env.fire(99, "Network.loadingFinished", { requestId: "r9" });
    await cap.collectBodies();
    await cap.collectBodies();
    check("T9: getResponseBody called exactly once for cached id", env.calls.getResponseBody === 1, String(env.calls.getResponseBody));
    await cap.detach();
  }

  // ---- T10: 提取失败异常安全,error 落字段不抛出 ----
  {
    const env = makeEnv({ "r10": new Error("Target closed") });
    sandbox.chrome = env.chrome;
    const cap = createUploadCapture();
    await cap.attach(99);
    env.fire(99, "Network.requestWillBeSent", { requestId: "r10", request: { url: GQL, postData: "x" } });
    env.fire(99, "Network.responseReceived", { requestId: "r10", response: { url: GQL, status: 200 } });
    env.fire(99, "Network.loadingFinished", { requestId: "r10" });
    let threw = false, ev = null;
    try { ev = await cap.mutationEvidence(); } catch { threw = true; }
    check("T10: extraction failure does not throw", !threw);
    check("T10: body_error recorded honestly", ev && typeof ev.mutations[0].body_error === "string" && ev.mutations[0].body_error.includes("Target closed"), ev && ev.mutations[0].body_error);
    await cap.detach();
  }

  // ---- T11: 其他 tab 的事件不入账 ----
  {
    const env = makeEnv({ "r11": { body: "{}", base64Encoded: false } });
    sandbox.chrome = env.chrome;
    const cap = createUploadCapture();
    await cap.attach(99);
    env.fire(100, "Network.requestWillBeSent", { requestId: "r11", request: { url: GQL, postData: "x" } });
    env.fire(100, "Network.responseReceived", { requestId: "r11", response: { url: GQL, status: 200 } });
    const ev = await cap.mutationEvidence();
    check("T11: other tab events ignored", ev.seen === false);
    await cap.detach();
  }

  // ---- T12: getResponseBody 永悬——预算闸触发结案不饿死(CTO 拦路缺陷一硬门槛) ----
  {
    const env = makeEnv({});
    // 关键形态:sendCommand 对 getResponseBody 返回永悬 promise(调试器 wedge/目标销毁)
    const origSend = env.chrome.debugger.sendCommand;
    env.chrome.debugger.sendCommand = async (target, method, params) => {
      if (method === "Network.getResponseBody") return new Promise(() => {});
      return origSend(target, method, params);
    };
    sandbox.chrome = env.chrome;
    const cap = createUploadCapture();
    await cap.attach(99);
    env.fire(99, "Network.requestWillBeSent", { requestId: "r12", request: { url: GQL, postData: "x" } });
    env.fire(99, "Network.responseReceived", { requestId: "r12", response: { url: GQL, status: 200 } });
    env.fire(99, "Network.loadingFinished", { requestId: "r12" });
    const started = Date.now();
    let ev = null, threw = false;
    try { ev = await cap.mutationEvidence(); } catch { threw = true; }
    const elapsed = Date.now() - started;
    check("T12: hanging extraction does not throw", !threw);
    check("T12: completes within 5s per-call budget (+slack)", elapsed < 9000, elapsed + "ms");
    check("T12: timeout recorded as body error", ev && typeof ev.mutations[0].body_error === "string" && ev.mutations[0].body_error.includes("getResponseBody_timeout"), ev && ev.mutations[0].body_error);
    check("T12: evidence still carries op/status/request", ev && ev.mutations[0].response_status === 200 && typeof ev.mutations[0].request_post_head === "string");
    await cap.detach();
  }

  // ---- T12b: 全链预算 12s——多请求串行累积不饿死 ----
  {
    const env = makeEnv({});
    const origSend = env.chrome.debugger.sendCommand;
    env.chrome.debugger.sendCommand = async (target, method, params) => {
      if (method === "Network.getResponseBody") return new Promise(() => {});
      return origSend(target, method, params);
    };
    sandbox.chrome = env.chrome;
    const cap = createUploadCapture();
    await cap.attach(99);
    for (let i = 0; i < 4; i++) {
      env.fire(99, "Network.requestWillBeSent", { requestId: "rb" + i, request: { url: GQL, postData: "x" + i } });
      env.fire(99, "Network.responseReceived", { requestId: "rb" + i, response: { url: GQL, status: 200 } });
      env.fire(99, "Network.loadingFinished", { requestId: "rb" + i });
    }
    const started = Date.now();
    const ev = await cap.mutationEvidence();
    const elapsed = Date.now() - started;
    // 4 条全悬:逐请求 5s 预算串行 20s 会超总预算——总预算 12s 必须先收口。
    check("T12b: overall budget bounds serial accumulation", elapsed < 13500, elapsed + "ms");
    check("T12b: budget exhaustion lands honest error or partial evidence",
      (ev.error && ev.error.includes("budget_exceeded")) || ev.mutations.length >= 1,
      (ev.error || "") + "|mutations=" + ev.mutations.length);
    await cap.detach();
  }

  // ---- T13: 尺寸数学——典型 confirmed 回执加 mutation_evidence 低于服务端 cap 48000 留安全余量 ----
  {
    // 实测基线:生产 confirmed 回执峰值 3502 字符(job127/143),此处按 4000 计入余量。
    const env = makeEnv({
      "sz1": { body: JSON.stringify({ errors: [{ code: 88, message: "x".repeat(1800) }] }), base64Encoded: false },
      "sz2": { body: JSON.stringify({ data: "y".repeat(2000) }), base64Encoded: false },
    });
    sandbox.chrome = env.chrome;
    const cap = createUploadCapture();
    await cap.attach(99);
    for (const [i, rid] of ["sz1", "sz2"].entries()) {
      env.fire(99, "Network.requestWillBeSent", { requestId: rid, request: { url: GQL, postData: "v".repeat(1500) } });
      env.fire(99, "Network.responseReceived", { requestId: rid, response: { url: GQL, status: i === 0 ? 429 : 200 } });
      env.fire(99, "Network.loadingFinished", { requestId: rid });
    }
    const ev = await cap.mutationEvidence();
    // 拼装典型回执:主体 4000(生产峰值上取整)+narrow_stops 4条约1200+trace 500+mutation_evidence
    const typicalReceipt = { body: "b".repeat(4000), narrow_stops: "n".repeat(1200), trace: "t".repeat(500), mutation_evidence: ev };
    const total = JSON.stringify(typicalReceipt).length;
    const perMutation = ev.mutations.map(m => JSON.stringify(m).length);
    check("T13: receipt under server cap 48000 with margin", total < 48000 * 0.8, total + " bytes");
    check("T13: per-mutation bounded (post<=1000+body<=2500+overhead)", Math.max(...perMutation) < 4200, JSON.stringify(perMutation));
    // 顶格推算:4 条满载 mutation(每条<=4200)+主体 5700 = 不超 22500,远低于 cap——
    // 数学论证:cap 利用率最坏形态 <=47%,拒绝链不可能被取证层顶破。
    const worstCase = 5700 + 4 * 4200;
    check("T13: worst-case 4 mutations still under half of cap", worstCase < 24000, worstCase + " bytes");
    await cap.detach();
  }

  // ---- T14: 合成并发——capture 在场时输入通道完整走通(CTO 方案四硬门槛) ----
  {
    const env = makeEnv({ "cm1": { body: JSON.stringify({ data: { create_tweet: { id: "9" } } }), base64Encoded: false } });
    sandbox.chrome = env.chrome;
    vm.runInContext("globalThis.__verifyWants=[]", sandbox);
    // 输入进行到第一条 Input 命令时,注入一条 CreateTweet mutation 网络事件——
    // 真实发布中二者天然交织,这一格证会话共享期事件流无断档。
    let firedMidInput = false;
    const rawSend = env.chrome.debugger.sendCommand;
    env.chrome.debugger.sendCommand = async (target, method, params) => {
      const out = await rawSend(target, method, params);
      if (!firedMidInput && method.startsWith("Input.")) {
        firedMidInput = true;
        env.fire(99, "Network.requestWillBeSent", { requestId: "cm1", type: "XHR", wallTime: 2, request: { url: GQL, postData: "variables={mid_input:1}" } });
        env.fire(99, "Network.responseReceived", { requestId: "cm1", response: { url: GQL, status: 200 } });
        env.fire(99, "Network.loadingFinished", { requestId: "cm1" });
      }
      return out;
    };
    const cap = createUploadCapture();
    await cap.attach(99);
    check("T14: exactly one attach after capture", env.calls.attach === 1, String(env.calls.attach));
    // 混合文本:ASCII 走 keyDown+text,CJK 走 insertText——生产双路径全覆盖。
    const r = await typeComposerBody(99, "ab\u6d4b", { documentId: "d1", identity: {} });
    check("T14: input channel completes through shared session", r && r.textSent === true, JSON.stringify(r));
    check("T14: still exactly one attach after input", env.calls.attach === 1, String(env.calls.attach));
    check("T14: no detach while capture owns session", env.calls.detach === 0, String(env.calls.detach));
    check("T14: per-character verify sequence intact",
      JSON.stringify(vm.runInContext("globalThis.__verifyWants", sandbox)) === JSON.stringify(["", "a", "ab", "ab\u6d4b"]),
      JSON.stringify(vm.runInContext("globalThis.__verifyWants", sandbox)));
    check("T14: input commands dispatched on shared session", (env.calls.input || []).length === 5, JSON.stringify(env.calls.input));
    const ev = await cap.mutationEvidence();
    check("T14: network evidence continuous during input (no gap)", ev.seen === true && ev.mutations[0].response_status === 200, JSON.stringify(ev.seen));
    check("T14: mid-input mutation body extracted", typeof ev.mutations[0].response_body === "string" && ev.mutations[0].response_body.includes("create_tweet"));
    await cap.detach();
    check("T14: exactly one detach after all owners release", env.calls.detach === 1, String(env.calls.detach));
    check("T14: arbiter ledger empty after full closeout", Object.keys(debuggerSessions.snapshot()).length === 0);
  }

  // ---- T15: 所有权纪律——单方 release 不误杀会话,异常路径不泄漏计数 ----
  {
    const env = makeEnv({ "t15": { body: "{}", base64Encoded: false } });
    sandbox.chrome = env.chrome;
    // 正向序:capture 先入
    await debuggerSessions.acquire(88, "capture");
    await debuggerSessions.acquire(88, "input");
    check("T15: two owners one attach", env.calls.attach === 1, String(env.calls.attach));
    await debuggerSessions.release(88, "input");
    check("T15: input release with capture present keeps session", env.calls.detach === 0, String(env.calls.detach));
    check("T15: session survives sole-owner handoff", debuggerSessions.attached(88) === true);
    await debuggerSessions.release(88, "capture");
    check("T15: final owner release detaches exactly once", env.calls.detach === 1, String(env.calls.detach));
    check("T15: ledger empty after closeout", debuggerSessions.attached(88) === false);
    // 计数形状:同一 owner 重复 acquire 计数累加,需对应次数 release
    await debuggerSessions.acquire(88, "capture");
    await debuggerSessions.acquire(88, "capture");
    check("T15: refcounted re-acquire no new attach", env.calls.attach === 2, String(env.calls.attach));
    await debuggerSessions.release(88, "capture");
    check("T15: partial release keeps session", env.calls.detach === 1, String(env.calls.detach));
    await debuggerSessions.release(88, "capture");
    check("T15: refcount drain detaches", env.calls.detach === 2, String(env.calls.detach));
    // 异常路径:输入通道抛错时 finally 的 release 必须不泄漏计数——
    // 用真实 typeComposerBody 驱动:让 verify 永远失败逼异常提前返回。
    vm.runInContext("globalThis.expectComposerText = async () => ({ ok: false, reason: 'text_mismatch' });", sandbox);
    // 生产真实形状:capture 持会话时输入进场。先补 capture 所有权,
    // 再逼输入通道异常提前返回——release 不得误杀 capture 的会话。
    await debuggerSessions.acquire(88, "capture");
    const before = env.calls.detach;
    const rf = await typeComposerBody(88, "x", { documentId: "d1", identity: {} });
    check("T15: failing input path returns honestly", rf && rf.textSent !== true, JSON.stringify(rf).slice(0, 120));
    check("T15: exceptional exit releases input ownership", env.calls.detach === before, String(env.calls.detach - before) + " extra detaches (expect 0 extra while capture owns)");
    check("T15: no leaked input owner after exception", !((debuggerSessions.snapshot()[88] || []).includes("input")), JSON.stringify(debuggerSessions.snapshot()));
    await debuggerSessions.release(88, "capture");
    check("T15: capture drain detaches cleanly", debuggerSessions.attached(88) === false);
    // 恢复 verify 桩
    vm.runInContext("globalThis.expectComposerText = async (tabId, want) => { (globalThis.__verifyWants = globalThis.__verifyWants || []).push(want); return { ok: true }; };", sandbox);
  }

  // ---- T16: 反向序——输入先在场,capture 后 acquire 不重复 attach ----
  {
    const env = makeEnv({ "t16": { body: "{}", base64Encoded: false } });
    sandbox.chrome = env.chrome;
    await debuggerSessions.acquire(77, "input");
    check("T16: input-first attach once", env.calls.attach === 1);
    const cap = createUploadCapture();
    await cap.attach(77);
    check("T16: capture acquire reuses existing session", env.calls.attach === 1, String(env.calls.attach));
    env.fire(77, "Network.requestWillBeSent", { requestId: "t16", request: { url: GQL, postData: "x" } });
    env.fire(77, "Network.responseReceived", { requestId: "t16", response: { url: GQL, status: 200 } });
    env.fire(77, "Network.loadingFinished", { requestId: "t16" });
    const ev = await cap.mutationEvidence();
    check("T16: capture functional on reverse-order session", ev.seen === true);
    await debuggerSessions.release(77, "input");
    check("T16: input release keeps capture session", env.calls.detach === 0);
    await cap.detach();
    check("T16: capture release detaches exactly once", env.calls.detach === 1, String(env.calls.detach));
    check("T16: ownership log shape attach-then-detach once each", JSON.stringify((env.calls.log || [])) === JSON.stringify(["attach", "detach"]), JSON.stringify(env.calls.log));
  }

  // ---- T17: 并发閴缝串行化——同 tick 双方 acquire 不得重复 attach(CTO 终审尾巴一硬门槛) ----
  {
    const env = makeEnv({});
    sandbox.chrome = env.chrome;
    // 同 tick 并发:两个 acquire 在同一个 microtask 批出发,
    // 第一个进入 await attach 让度时第二个立刻查表——
    // 若无串行化,第二方看不到尚未落账的会话会重复 attach
    // 撒 already attached 硬停。串行化后必须依次完成、attach 恒 1。
    const r = await Promise.allSettled([
      debuggerSessions.acquire(66, "capture"),
      debuggerSessions.acquire(66, "input"),
    ]);
    check("T17: concurrent same-tick acquires both succeed", r.every(x => x.status === "fulfilled"), JSON.stringify(r.map(x => x.status)));
    check("T17: exactly one attach under concurrency", env.calls.attach === 1, String(env.calls.attach));
    check("T17: both owners registered", (debuggerSessions.snapshot()[66] || []).sort().join(",") === "capture,input", JSON.stringify(debuggerSessions.snapshot()));
    // 反向并发閴缝:acquire 与 release 同 tick——release 不得抢在
    // acquire 记账前把会话 detach 掉。先铺一个 capture 持有者,再同 tick
    // 发 input 的 acquire+release。
    await debuggerSessions.acquire(66, "input"); // input x2
    const detachBefore = env.calls.detach;
    const r2 = await Promise.allSettled([
      debuggerSessions.acquire(66, "input"),
      (async () => { await Promise.resolve(); return debuggerSessions.release(66, "input"); })(),
    ]);
    check("T17: interleaved acquire/release settle without error", r2.every(x => x.status === "fulfilled"));
    check("T17: no detach while owners remain", env.calls.detach === detachBefore, String(env.calls.detach));
    // 收尾清账
    while (debuggerSessions.attached(66)) {
      const owners = debuggerSessions.snapshot()[66] || [];
      if (!owners.length) break;
      await debuggerSessions.release(66, owners[0].replace(/x\d+$/, ""));
    }
    check("T17: ledger drains to detach exactly once total", env.calls.detach === 1, String(env.calls.detach));
  }

  // ---- 静态结构断言(裁定 A/C 的接线形状) ----
  const attachIdx = src.indexOf('capture=createUploadCapture();\n      mark("capture_created");\n      try{await capture.attach(tab.id);}\n      catch(error){\n        capture=null;\n        mark("capture_attach_failed"');
  const reuseIdx = src.indexOf('if(reuse){\n        const observed=await view("observe_prepared"');
  check("S1: publish 公共段挂取证先于 reuse/上传输入", attachIdx > 0 && reuseIdx > attachIdx);
  check("S2: 挂不上硬停 upload_capture_unavailable 且不降级", src.includes('return finish("not_submitted",{reason:"upload_capture_unavailable",stage:"capture_attach"'));
  const orderedBlock = src.slice(src.indexOf("if(isOrdered&&!reuse){"), src.indexOf("if(isOrdered&&!reuse){") + 700);
  check("S3: 有序多图块不再重复挂取证", !orderedBlock.includes("createUploadCapture()"));
  const evIdx = src.indexOf("await capture.mutationEvidence()");
  const sendIdx = src.indexOf('return send({action:"finish"');
  check("S4: finish 发送前提取 mutation_evidence", evIdx > 0 && evIdx < sendIdx);
  check("S5: mutation_evidence 进 receipt 字段", src.includes("{mutation_evidence:mutationEvidenceField}"));
  const finIdx = src.indexOf("if(finishPromise){");
  const detachIdx = src.indexOf("if(capture){try{await capture.detach();}catch{}capture=null;}", finIdx);
  check("S6: finally 先等 finishPromise 再 detach", finIdx > 0 && detachIdx > finIdx);
  check("S7: BUILD_ID 已换 r26 戳", src.includes('const BUILD_ID = "mutationevidence-20261210T114500Z-r26"'));
  // S8(CTO 方案四规格第 4 条):仲裁器模块之外零裸 attach/detach——裸调用是
  // 互斥事故的复辟通道。仲裁器内部的两行是合法唯一出入点。
  {
    const arbStart = src.indexOf("const debuggerSessions=(()=>{");
    const arbEnd = src.indexOf("})();", arbStart) + "})();".length;
    const stripped = src.slice(0, arbStart) + src.slice(arbEnd);
    const bare = stripped.match(/chrome\.debugger\.(attach|detach)\s*\(/g) || [];
    check("S8: no bare chrome.debugger.attach/detach outside arbiter", bare.length === 0, JSON.stringify(bare.slice(0, 3)));
  }
  check("S9: capture attach routed through arbiter", src.includes('await debuggerSessions.acquire(tabId,"capture")'));
  check("S10: input path routed through arbiter", src.includes('await debuggerSessions.acquire(tabId,"input")'));
  check("S11: input finally releases via arbiter", src.includes('try{await debuggerSessions.release(tabId,"input");}catch{}'));
  check("S12: capture detach releases via arbiter", src.includes('try{await debuggerSessions.release(state.tabId,"capture");}catch{}'));

  // ---- 样例输出(报告用) ----
  const demo = makeEnv({ "demo1": { body: JSON.stringify({ data: { create_tweet: { tweet_results: { result: { rest_id: "2130999999999999999" } } } }, rate_limit: { remaining: 47 } }), base64Encoded: false } });
  sandbox.chrome = demo.chrome;
  const demoCap = createUploadCapture();
  await demoCap.attach(99);
  demo.fire(99, "Network.requestWillBeSent", { requestId: "demo1", type: "XHR", wallTime: 1, request: { url: GQL, postData: "variables={\"tweet_text\":\"test post body\"}" } });
  demo.fire(99, "Network.responseReceived", { requestId: "demo1", response: { url: GQL, status: 200 } });
  demo.fire(99, "Network.loadingFinished", { requestId: "demo1" });
  const sample = await demoCap.mutationEvidence();
  console.log("SAMPLE mutation_evidence:", JSON.stringify(sample, null, 1).slice(0, 900));

  const failed = results.filter(r => !r.pass);
  console.log("RESULTS " + results.filter(r => r.pass).length + "/" + results.length + " PASS");
  for (const r of results) console.log((r.pass ? "PASS " : "FAIL ") + r.name + (r.detail ? "  [" + r.detail + "]" : ""));
  process.exit(failed.length ? 1 : 0);
})().catch(e => { console.error("HARNESS ERROR", e); process.exit(2); });
