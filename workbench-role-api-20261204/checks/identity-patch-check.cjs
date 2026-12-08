// identity 补丁离线验证:
// A) inspect 真实函数在 jsdom 中跑六种身份形态(显示名缺席必须过,
//    单项缺失必须带分项布尔诊断,错位必须 wrong_account)。
// B) identityWait 真实块桩 view 序列:迟到证明必须通过(旧 24 轮必败)、
//    耗尽记轮次与边界、wrong_account 立即返回。
const fs = require("fs");
const path = require("path");
const { JSDOM } = require("./harness-env/node_modules/jsdom");

const SRC = fs.readFileSync("J:/PigeonYang/yangmao-ops/target/identity-patch-20261201/background.js", "utf8");

// ---- 抽取 inspect 函数(平衡括号) ----
function extractFunction(src, signature) {
  const start = src.indexOf(signature);
  if (start < 0) throw new Error("signature not found: " + signature);
  const open = src.indexOf("{", start);
  let depth = 0;
  for (let i = open; i < src.length; i++) {
    const ch = src[i];
    if (ch === "{") depth++;
    else if (ch === "}") { depth--; if (depth === 0) return src.slice(start, i + 1); }
    else if (ch === "`") { // 跳过模板串
      for (i++; i < src.length && src[i] !== "`"; i++) if (src[i] === "\\") i++;
    } else if (ch === "'" || ch === "\"") {
      const q = ch;
      for (i++; i < src.length && src[i] !== q; i++) if (src[i] === "\\") i++;
    }
  }
  throw new Error("unbalanced");
}
const inspectMatch = /async function inspect\(phase, expected\)[\s\S]*?\n\}\n/.exec(SRC);
if (!inspectMatch) throw new Error("inspect not found");
const inspectSrc = inspectMatch[0];

// jsdom 全局可见性:getClientRects 在 jsdom 永远空,补桩。
function makeDom(html) {
  const dom = new JSDOM(`<!DOCTYPE html><html><body>${html}</body></html>`, { url: "https://x.com/home", runScripts: "outside-only" });
  dom.window.Element.prototype.getClientRects = function () { return [{}]; };
  // jsdom 无 innerText;生产 Chrome 中 innerText 反映视觉换行。
  // 最小桩:直接子元素间以换行连接,后代递归拼接(块级近似)。
  Object.defineProperty(dom.window.Element.prototype, "innerText", {
    get() {
      const parts = [];
      for (const child of this.childNodes) {
        if (child.nodeType === 3) parts.push(child.data);
        else if (child.nodeType === 1) parts.push(child.innerText || "");
      }
      return parts.filter(p => p).join("\n");
    },
    configurable: true
  });
  dom.window.eval(inspectSrc);
  return dom;
}

const ACCOUNT = "ymtuanlive";
const expected = {
  origin: "https://x.com", account: "@" + ACCOUNT,
  startURL: "https://x.com/home", composePath: "/compose/post", nonce: "n"
};
const switcherFull = `<button data-testid="SideNav_AccountSwitcher_Button"><div><span>羊毛团</span><span>@ymtuanlive</span></div></button>`;
const switcherNarrow = `<button data-testid="SideNav_AccountSwitcher_Button"><div><span>@ymtuanlive</span></div></button>`;
const switcherWrong = `<button data-testid="SideNav_AccountSwitcher_Button"><div><span>别人</span><span>@someoneelse</span></div></button>`;
const profileOk = `<a data-testid="AppTabBar_Profile_Link" href="/ymtuanlive"></a>`;
const profileWrong = `<a data-testid="AppTabBar_Profile_Link" href="/someoneelse"></a>`;

const results = [];
async function check(name, fn) {
  try { const r = await fn(); results.push([name, r === true ? "PASS" : "FAIL: " + JSON.stringify(r).slice(0, 200)]); }
  catch (e) { results.push([name, "ERROR: " + String(e.message || e).slice(0, 200)]); }
}

(async () => {

await check("A1 full layout (both anchors + displayName) -> proofReady", async () => {
  const dom = makeDom(switcherFull + profileOk);
  const r = await dom.window.eval("inspect('identity', " + JSON.stringify(expected) + ")");
  return r.proofReady === true;
});

await check("A2 narrow layout (no displayName ever) -> proofReady", async () => {
  const dom = makeDom(switcherNarrow + profileOk);
  const r = await dom.window.eval("inspect('identity', " + JSON.stringify(expected) + ")");
  return r.proofReady === true;
});

await check("A3 switcher missing -> unconfirmed + observation switcher:false/profile:true", async () => {
  const dom = makeDom(profileOk);
  const r = await dom.window.eval("inspect('identity', " + JSON.stringify(expected) + ")");
  return r.reason === "home_account_unconfirmed" && r.identity_observation &&
    r.identity_observation.switcher === false && r.identity_observation.profile_link === true;
});

await check("A4 profile missing -> unconfirmed + observation switcher:true/profile:false", async () => {
  const dom = makeDom(switcherFull);
  const r = await dom.window.eval("inspect('identity', " + JSON.stringify(expected) + ")");
  return r.reason === "home_account_unconfirmed" && r.identity_observation &&
    r.identity_observation.switcher === true && r.identity_observation.profile_link === false;
});

await check("A5 wrong handle in switcher -> wrong_account (not unconfirmed)", async () => {
  const dom = makeDom(switcherWrong + profileOk);
  const r = await dom.window.eval("inspect('identity', " + JSON.stringify(expected) + ")");
  return r.reason === "wrong_account";
});

await check("A6 profile href mismatch -> wrong_account", async () => {
  const dom = makeDom(switcherFull + profileWrong);
  const r = await dom.window.eval("inspect('identity', " + JSON.stringify(expected) + ")");
  return r.reason === "wrong_account";
});

await check("A7 narrow open_native stores null displayName safely", async () => {
  const nav = `<nav><a href="/compose/post" aria-disabled="false"></a></nav>`;
  const dom = makeDom(switcherNarrow + profileOk + nav);
  const r = await dom.window.eval("(async()=>{const r=await inspect('open_native', " + JSON.stringify(expected) + "); return {r, dn: globalThis.__ymOwnComposer ? globalThis.__ymOwnComposer.displayName : 'missing'}})()");
  return r.r.opened === true && r.dn === null;
});

// ---- B: identityWait 块 ----
const start = SRC.indexOf("      const identityWait=(deadlineMs=>{");
const endMarker = "      const here=await identityWait();";
const end = SRC.indexOf(endMarker);
if (start < 0 || end < 0) throw new Error("identityWait block not found");
const block = SRC.slice(start, end).trim();

function makeRunner(viewSeq, deadlineMs) {
  let calls = 0;
  const waiting = async () => {};
  const view = async () => viewSeq[Math.min(calls++, viewSeq.length - 1)];
  const body = block.replace(/\)\(Date\.parse\(job\.deadline\)\);?\s*$/, ")(deadlineMs);") + "\nreturn identityWait();";
  const run = new Function("waiting", "view", "deadlineMs", "return (async()=>{" + body + "})()");
  return { run: () => run(waiting, view, deadlineMs), calls: () => calls };
}
const unconfirmed = { reason: "home_account_unconfirmed", identity_observation: { switcher: false, profile_link: true, display_name: false } };

await check("B1 proof arrives at round 40 (beyond old 24-round death) -> returns proof", async () => {
  const seq = new Array(39).fill(unconfirmed).concat([{ proofReady: true }]);
  const r = makeRunner(seq, Date.now() + 3600000);
  const v = await r.run();
  return v.proofReady === true && r.calls() === 40;
});

await check("B2 never ready, far deadline -> exhausts at 120 iterations bound=local_wait with observation", async () => {
  const r = makeRunner([unconfirmed], Date.now() + 3600000);
  const v = await r.run();
  return v.mount_observation && v.mount_observation.iterations === 120 &&
    v.mount_observation.bound === "local_wait" && v.reason === "home_account_unconfirmed";
});

await check("B3 deadline nearly exhausted -> bound=execution_window", async () => {
  const r = makeRunner([unconfirmed], Date.now() + 100);
  const v = await r.run();
  return v.mount_observation && v.mount_observation.bound === "execution_window";
});

await check("B4 wrong_account returns immediately without waiting", async () => {
  const seq = [{ reason: "wrong_account" }];
  const r = makeRunner(seq, Date.now() + 3600000);
  const v = await r.run();
  return v.reason === "wrong_account" && r.calls() === 1;
});

await check("B5 access stop propagates", async () => {
  const r = makeRunner([{ stop: { reason: "rate_limit" } }], Date.now() + 3600000);
  const v = await r.run();
  return v.stop && v.stop.reason === "rate_limit";
});

let pass = 0, fail = 0;
for (const [name, r] of results) {
  const ok = r === "PASS";
  if (ok) pass++; else fail++;
  console.log((ok ? "PASS " : "FAIL ") + name + (ok ? "" : " -- " + r));
}
console.log(`\n${pass}/${pass + fail} passed`);
process.exit(fail ? 1 : 0);
})();
