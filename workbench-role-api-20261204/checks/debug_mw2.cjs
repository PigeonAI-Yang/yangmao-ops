const fs = require("fs");
const src = fs.readFileSync("J:/PigeonYang/yangmao-ops/browser-extension-composer/background.js", "utf8");
const start = src.indexOf("const mountWait=(()=>{");
const endMarker = "})();\n      const visible=await mountWait();";
const end = src.indexOf(endMarker);
const block = src.slice(start, end) + "})();";

async function test() {
  let calls = 0;
  const waiting = async () => {};
  const seq = new Array(20).fill({ diagnostics: { mount_signature: "x" } });
  const view = async () => seq[Math.min(calls++, seq.length - 1)];
  const body = block + "\nreturn mountWait();";
  const fn = new Function("waiting", "view", "return (async()=>{" + body + "})()");
  const v = await fn(waiting, view);
  console.log("result:", JSON.stringify({ reason: v.reason, iters: v.mount_iterations }), "calls:", calls);
}
test().catch(e => console.log("err", e.message));
