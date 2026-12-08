const fs = require("fs");
const { JSDOM } = require("./harness-env/node_modules/jsdom");
const SRC = fs.readFileSync("J:/PigeonYang/yangmao-ops/target/identity-patch-20261201/background.js", "utf8");
const inspectMatch = /async function inspect\(phase, expected\)[\s\S]*?\n\}\n/.exec(SRC);
const inspectSrc = inspectMatch[0];
const switcherFull = `<button data-testid="SideNav_AccountSwitcher_Button"><div><span>羊毛团</span><span>@ymtuanlive</span></div></button>`;
const profileOk = `<a data-testid="AppTabBar_Profile_Link" href="/ymtuanlive"></a>`;
const dom = new JSDOM(`<!DOCTYPE html><html><body>${switcherFull}${profileOk}</body></html>`, { url: "https://x.com/home" });
dom.window.Element.prototype.getClientRects = function () { return [{}]; };
dom.window.eval(inspectSrc);
const expected = { origin: "https://x.com", account: "@ymtuanlive", startURL: "https://x.com/home", composePath: "/compose/post", nonce: "n" };
(async () => {
  const r = await dom.window.eval("inspect('identity', " + JSON.stringify(expected) + ")");
  console.log("result:", JSON.stringify(r));
})();
