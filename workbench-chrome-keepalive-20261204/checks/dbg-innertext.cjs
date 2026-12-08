const { JSDOM } = require("./harness-env/node_modules/jsdom");
const dom = new JSDOM(`<button id="b"><div><span>别人</span><span>@someoneelse</span></div></button>`, { runScripts: "outside-only" });
const el = dom.window.document.getElementById("b");
console.log("innerText:", JSON.stringify(el.innerText));
console.log("textContent:", JSON.stringify(el.textContent));
