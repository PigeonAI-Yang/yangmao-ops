const { JSDOM } = require("./harness-env/node_modules/jsdom");
const dom = new JSDOM(`<!DOCTYPE html><html><body></body></html>`, { url: "https://x.com/home", runScripts: "outside-only" });
console.log("window.location type:", typeof dom.window.location);
try {
  const r = dom.window.eval("typeof location");
  console.log("eval typeof location:", r);
} catch (e) { console.log("eval err:", e.message); }
