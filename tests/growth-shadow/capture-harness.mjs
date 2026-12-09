
import fs from "fs";
import path from "path";
import vm from "vm";
import { fileURLToPath } from "url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, "../..");

// 捕获钩集成 harness：vm 内构造 MAIN world 假环境（window/fetch/XMLHttpRequest），
// 驱动真实 growthInstallApiCapture 的 record() 捕获路径，验证 shadow 缓冲与
// chromeGrowthHomeShadowDrain 的交付语义。不抄写任何解析副本。
const failures = [];
const check = (name, cond, detail) => {
  if (cond) console.log("PASS " + name);
  else { console.log("FAIL " + name + (detail ? " | " + detail : "")); failures.push(name); }
};

const htBody = fs.readFileSync(path.join(HERE, "ht-full-body.json"), "utf8");
const source = fs.readFileSync(path.join(REPO, "browser-extension/growth-api.js"), "utf8");

function makeWorld() {
  const listeners = [];
  function FakeXHR() {}
  FakeXHR.prototype.open = function () {};
  FakeXHR.prototype.send = function () {};
  FakeXHR.prototype.addEventListener = function (ev, fn) { listeners.push(fn); };
  let responseText = "";
  const platformFetch = async () => ({
    status: 200,
    clone: () => ({ text: async () => responseText }),
  });
  const win = {
    fetch: platformFetch,
    __setResponseText(t) { responseText = t; },
  };
  const context = {
    console, JSON, URL, Date, Set, Math, Promise, Object, Array, String, Number,
    XMLHttpRequest: FakeXHR,
    window: win,
    document: { visibilityState: "hidden" },
    location: { hostname: "x.com" },
    setTimeout, clearTimeout, AbortController,
  };
  vm.createContext(context);
  context.__win = win;
  return context;
}

const ctx = makeWorld();
vm.runInContext(source, ctx);

// T1: hook 安装（页面守卫 location.hostname=x.com 触发）
check("T1-hook-installed", !!ctx.window.__ymGqlHook && ctx.window.__ymGqlHook.version === 1);

// T2: fetch 捕获路径——HomeTimeline 200 响应进 shadow 缓冲（平台 fetch
// 在装钩前已就位，钩包装它；调用走钩→record→原平台 fetch 的形状）。
ctx.__win.__setResponseText(htBody);
const gqlUrl = "https://x.com/i/api/graphql/AbCdEf/HomeTimeline?variables=" +
  encodeURIComponent(JSON.stringify({ count: 20 })) + "&features=" + encodeURIComponent("{}");
const before = ctx.window.__ymGqlHook.shadow.batches.length;
await ctx.window.fetch(gqlUrl, {});
await new Promise(r => setTimeout(r, 200));
const shadow = ctx.window.__ymGqlHook.shadow;
check("T2-shadow-batch-captured", shadow.batches.length > before,
  "batches=" + shadow.batches.length);
if (shadow.batches.length) {
  const b = shadow.batches[shadow.batches.length - 1];
  check("T2-batch-entries-37", b.entries === 37, "entries=" + b.entries);
  check("T2-batch-candidates", (b.candidates || []).length >= 10, "candidates=" + (b.candidates || []).length);
  check("T2-batch-no-body", !("body" in b) && JSON.stringify(b).length < 80000,
    "batch may retain body");
}

// T3: 非 HomeTimeline op 不进 shadow
const before3 = shadow.batches.length;
await ctx.window.fetch("https://x.com/i/api/graphql/XyZ/TweetDetail?variables=%7B%7D", {});
await new Promise(r => setTimeout(r, 100));
check("T3-other-op-ignored", shadow.batches.length === before3);

// T4: cursor 模板留档——带 cursor 变量的请求更新 template
const cursorUrl = "https://x.com/i/api/graphql/AbCdEf/HomeTimeline?variables=" +
  encodeURIComponent(JSON.stringify({ count: 20, cursor: "CURSOR123" }));
await ctx.window.fetch(cursorUrl, {});
await new Promise(r => setTimeout(r, 150));
check("T4-template-recorded", !!shadow.template && shadow.template.url.includes("cursor"),
  shadow.template ? shadow.template.url.slice(0, 80) : "no template");

// T5: drain 语义——取走全部批次、candidateTotal 归零、template 随附
// 直接调用上下文内的函数引用
const drainFn = vm.runInContext("chromeGrowthHomeShadowDrain", ctx);
check("T5-drain-fn-exported", typeof drainFn === "function");
if (typeof drainFn === "function") {
  // drain 在 MAIN world 执行——vm 内直接调，this 语义无关
  const batchesBefore = shadow.batches.length;
  const totalBefore = shadow.candidateTotal;
  const result = JSON.parse(drainFn());
  check("T5-drain-status", result.status === "drained", result.status);
  check("T5-drain-batches", Array.isArray(result.batches) && result.batches.length === batchesBefore,
    "got " + (result.batches || []).length + " want " + batchesBefore);
  check("T5-drain-total", result.candidate_total === totalBefore,
    "got " + result.candidate_total + " want " + totalBefore);
  check("T5-drain-template", !!result.template, "template missing");
  check("T5-buffer-emptied", shadow.batches.length === 0 && shadow.candidateTotal === 0,
    "batches=" + shadow.batches.length + " total=" + shadow.candidateTotal);
  // 二次 drain 返回空批次数组
  const again = JSON.parse(drainFn());
  check("T5-second-drain-empty", again.status === "drained" && again.batches.length === 0);
  // seenIds 跨 drain 保留
  check("T5-seen-retained", ctx.window.__ymGqlHook.shadow.seenIds.size > 0,
    "size=" + ctx.window.__ymGqlHook.shadow.seenIds.size);
}

// T6: hook 缺席/无 shadow 的结构化失败（新干净上下文）
const ctx2 = { window: {}, JSON };
vm.createContext(ctx2);
vm.runInContext(source + "\n;this.__d = chromeGrowthHomeShadowDrain;", ctx2);
const d2 = JSON.parse(ctx2.__d());
check("T6-hook-uninstalled", d2.status === "hook_uninstalled", d2.status);
ctx2.window.__ymGqlHook = { entries: [] };
const d3 = JSON.parse(ctx2.__d());
check("T6-shadow-absent", d3.status === "shadow_absent", d3.status);


// T7: CTO 签发硬条件 2（msg_1330bd3008fa）——status 200 但形状不匹配（无
// instructions 形状漂移）必须 push parse_failed 标记批次，不再双零静默。
{
  const ctx3 = makeWorld();
  vm.runInContext(source, ctx3);
  ctx3.__win.__setResponseText(JSON.stringify({ data: { home: {} } }));
  const url = "https://x.com/i/api/graphql/AbCdEf/HomeTimeline?variables=%7B%7D";
  await ctx3.window.fetch(url, {});
  await new Promise(r => setTimeout(r, 200));
  const sh = ctx3.window.__ymGqlHook.shadow;
  const marker = sh.batches.find(b => b.parse_failed === true);
  check("T7-shape-mismatch-marker", !!marker, "no parse_failed batch: " + JSON.stringify(sh.batches));
  if (marker) {
    check("T7-marker-shape", marker.entries === 0 && marker.malformed === 1 &&
      (marker.candidates || []).length === 0 && marker.status === 200,
      JSON.stringify(marker).slice(0, 200));
  }
  // 正常形状后随到的一批不受影响
  ctx3.__win.__setResponseText(htBody);
  await ctx3.window.fetch(url, {});
  await new Promise(r => setTimeout(r, 200));
  const good = sh.batches.find(b => !b.parse_failed && b.entries === 37);
  check("T7-good-batch-after-marker", !!good, "good batch missing after marker");
}

// T8: 响应体非 JSON（JSON.parse 失败）同样落 parse_failed 标记
{
  const ctx4 = makeWorld();
  vm.runInContext(source, ctx4);
  ctx4.__win.__setResponseText("<<not json>>");
  await ctx4.window.fetch("https://x.com/i/api/graphql/AbCdEf/HomeTimeline?variables=%7B%7D", {});
  await new Promise(r => setTimeout(r, 200));
  const sh = ctx4.window.__ymGqlHook.shadow;
  check("T8-bad-json-marker", sh.batches.some(b => b.parse_failed === true && b.malformed === 1),
    JSON.stringify(sh.batches).slice(0, 200));
}

console.log(failures.length ? "RESULT: FAIL " + failures.length : "RESULT: ALL PASS");
process.exit(failures.length ? 1 : 0);
