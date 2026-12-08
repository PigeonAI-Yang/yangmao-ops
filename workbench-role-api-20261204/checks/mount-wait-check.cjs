// mountWait 修正版离线验证:抽取候选真实代码,桩 view 序列 + 可控时钟。
// 关键反例(CTO 指定):结构静止超过原 24 轮后编辑器才就绪——必须通过。
const fs = require("fs");
const src = fs.readFileSync("J:/PigeonYang/yangmao-ops/browser-extension-composer/background.js", "utf8");
const start = src.indexOf("      const mountWait=(deadlineMs=>{");
const endMarker = "      const visible=await mountWait();";
const end = src.indexOf(endMarker);
if (start < 0 || end < 0) { console.error("mountWait block not found"); process.exit(1); }
const block = src.slice(start, end).trim();

const results = [];
async function check(name, fn) {
  try { const r = await fn(); results.push({ name, pass: r === true, detail: r === true ? undefined : "false: " + JSON.stringify(r).slice(0, 160) }); }
  catch (e) { results.push({ name, pass: false, detail: String(e.message || e) }); }
}

function makeRunner(viewSeq, { deadlineMs = Date.now() + 3600000 } = {}) {
  let calls = 0;
  const waiting = async () => {};
  const view = async () => viewSeq[Math.min(calls++, viewSeq.length - 1)];
  // block 是 "const mountWait=(deadlineMs=>{...})(Date.parse(job.deadline));"
  // 去掉尾部实参注入,改为测试注入
  const body = block.replace(/\)\(Date\.parse\(job\.deadline\)\);?\s*$/, ")(deadlineMs);") + "\nreturn mountWait();";
  const run = new Function("waiting", "view", "deadlineMs", "return (async()=>{" + body + "})()");
  return { run: () => run(waiting, view, deadlineMs), calls: () => calls };
}
const sig = s => ({ diagnostics: { mount_signature: s } });
const still = n => new Array(n).fill(sig("static-shell"));

(async () => {

await check("editor present on first read returns immediately", async () => {
  const r = makeRunner([{ editor: true }]);
  const v = await r.run();
  return v.editor === true && r.calls() === 1;
});

// 关键反例:静止超过原 24 轮(30 轮同签名)后编辑器就绪——必须通过,
// 证明结构静止不再被判死。
await check("CTO counterexample: static shell past 24 rounds then ready passes", async () => {
  const r = makeRunner([...still(30), { editor: true }]);
  const v = await r.run();
  return v.editor === true && r.calls() === 31;
});

await check("evolving mount keeps waiting until editor", async () => {
  const r = makeRunner([sig("a"), sig("b"), sig("c"), sig("d"), { editor: true }]);
  const v = await r.run();
  return v.editor === true && r.calls() === 5;
});

await check("wrong_account terminates immediately", async () => {
  const r = makeRunner([sig("x"), { reason: "wrong_account" }]);
  const v = await r.run();
  return v.reason === "wrong_account" && r.calls() === 2;
});

await check("local wait bound exhausts with observation not verdict", async () => {
  const r = makeRunner(still(200));
  const v = await r.run();
  return r.calls() === 120 && !v.editor && v.mount_observation?.bound === "local_wait"
    && v.mount_observation.stable_rounds > 100 && typeof v.mount_observation.elapsed_ms === "number"
    && v.reason !== "composer_mount_stalled";
});

await check("execution window bounds wait before local rounds", async () => {
  // deadline 只剩 400ms:第一轮后 windowLeft<=500 即耗尽
  const r = makeRunner(still(200), { deadlineMs: Date.now() + 400 });
  const v = await r.run();
  return r.calls() === 1 && v.mount_observation?.bound === "execution_window";
});

await check("no stall-verdict reason ever emitted", async () => {
  const r = makeRunner(still(200));
  const v = await r.run();
  return !("composer_mount_stalled" === v.reason);
});

for (const r of results) console.log((r.pass ? "PASS" : "FAIL"), r.name, r.pass ? "" : "-- " + r.detail);
const failed = results.filter(r => !r.pass).length;
console.log(`\n${results.length - failed} pass, ${failed} fail`);
fs.writeFileSync("J:/PigeonYang/yangmao-ops/browser-extension-composer/mount-wait-readback.json",
  JSON.stringify({ checks: results.map(r => ({ name: r.name, pass: r.pass })), mode: "extracted real mountWait + scripted view; no live visits" }, null, 2));
process.exit(failed ? 1 : 0);
})();
