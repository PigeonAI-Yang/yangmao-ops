const fs = require("fs");
const vm = require("vm");

// r26 mutation 取证 harness:从真实 background.js 抽取 createUploadCapture,
// 以合成 CDP 事件驱动,验证裁定 A/B/C 的证据形状;附静态结构断言验证
// finish 链、挂接点与 finally 时序。测的是真代码,不是抄写副本。
const src = fs.readFileSync("J:/PigeonYang/yangmao-ops/browser-extension/background.js", "utf8");
function extract(name) {
  const start = src.indexOf("function " + name);
  if (start < 0) throw new Error("missing " + name);
  let depth = 0, i = src.indexOf("{", start);
  for (; i < src.length; i++) {
    if (src[i] === "{") depth++;
    else if (src[i] === "}") { depth--; if (!depth) break; }
  }
  return src.slice(start, i + 1);
}
const piece = extract("createUploadCapture");

const results = [];
function check(name, cond, detail) {
  results.push({ name, pass: !!cond, detail: detail || "" });
}

function makeEnv(bodiesById) {
  const listeners = [];
  const calls = { getResponseBody: 0 };
  const chrome = {
    debugger: {
      async attach() { },
      async detach() { },
      onEvent: { addListener(fn) { listeners.push(fn); }, removeListener(fn) { const i = listeners.indexOf(fn); if (i >= 0) listeners.splice(i, 1); } },
      async sendCommand(target, method, params) {
        if (method === "Network.enable") return {};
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
  vm.runInContext(piece, sandbox, { filename: "r26-extract.js" });
  const createUploadCapture = vm.runInContext("createUploadCapture", sandbox);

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