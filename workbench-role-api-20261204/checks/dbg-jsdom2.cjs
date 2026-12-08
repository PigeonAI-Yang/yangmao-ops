const { JSDOM } = require("./harness-env/node_modules/jsdom");
const dom = new JSDOM(`<!DOCTYPE html><html><body></body></html>`, { url: "https://x.com/home" });
try {
  const r = dom.window.eval("typeof location");
  console.log("no-runScripts eval typeof:", r);
} catch (e) { console.log("err:", e.message); }
