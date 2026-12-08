const fs = require("fs");
const src = fs.readFileSync("J:/PigeonYang/yangmao-ops/browser-extension-composer/background.js", "utf8");
const start = src.indexOf("const mountWait=(()=>{");
const endMarker = "})();\n      const visible=await mountWait();";
const end = src.indexOf(endMarker);
const block = src.slice(start, end) + "})();";
console.log("extracted len:", block.length);
console.log("tail:", JSON.stringify(block.slice(-80)));
// 直接 eval 全块(不改写),定义后运行
async function test() {
  let calls = 0;
  const waiting = async () => {};
  const seq = new Array(20).fill({ diagnostics: { mount_signature: "x" } });
  const view = async () => seq[Math.min(calls++, seq.length - 1)];
  eval(block);
  const v = await mountWait();
  console.log("result:", JSON.stringify({ reason: v.reason, iters: v.mount_iterations }), "calls:", calls);
}
test().catch(e => console.log("err", e.message));
