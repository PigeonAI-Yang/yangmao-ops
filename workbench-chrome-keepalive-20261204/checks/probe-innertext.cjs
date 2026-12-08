const path=require("path");
const {JSDOM}=require(path.join(process.cwd(),"checks/harness-env/node_modules/jsdom"));
const dom=new JSDOM(`<div id="x">羊毛团 @ymtuanlive</div>`,{url:"https://x.com/",runScripts:"outside-only"});
const el=dom.window.document.getElementById("x");
console.log("innerText:",JSON.stringify(el.innerText));
console.log("textContent:",JSON.stringify(el.textContent));
const pkg=require(path.join(process.cwd(),"checks/harness-env/node_modules/jsdom/package.json"));
console.log("jsdom version:",pkg.version);
