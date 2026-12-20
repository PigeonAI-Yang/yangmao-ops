const path=require("path");const {JSDOM}=require(path.join(__dirname,"harness-env","node_modules","jsdom"));
const dom=new JSDOM("<!doctype html><body><div id=x>hi</div></body>",{url:"https://x.com/home",pretendToBeVisual:true});
const w=dom.window;const el=w.document.getElementById("x");
console.log("visibility=",JSON.stringify(w.getComputedStyle(el).visibility));
console.log("rects=",el.getClientRects().length);
console.log("isContentEditable=",el.isContentEditable);
el.setAttribute("contenteditable","true");
console.log("isContentEditable2=",el.isContentEditable);
console.log("innerText" in el, JSON.stringify(el.innerText));
const sel=w.document.getSelection();console.log("sel=",!!sel, typeof w.document.createRange);
el.focus();console.log("active=",w.document.activeElement===el);
// contenteditable div focus
const ce=w.document.createElement("div");ce.setAttribute("contenteditable","true");ce.textContent="abc";w.document.body.appendChild(ce);
ce.focus();console.log("ce active=",w.document.activeElement===ce,"isCE=",ce.isContentEditable);
const r=w.document.createRange();r.selectNodeContents(ce);r.collapse(true);
sel.removeAllRanges();sel.addRange(r);
console.log("anchorIn=",ce.contains(sel.anchorNode),"collapsed=",sel.isCollapsed);
