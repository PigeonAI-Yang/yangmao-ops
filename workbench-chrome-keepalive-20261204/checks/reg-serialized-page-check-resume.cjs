// Serialization-faithful harness: extract the REAL page() source from the delivery file
// (equivalent to func.toString as chrome.scripting would serialize it), then run it in a
// clean vm context whose only DOM is jsdom — NO worker helpers, NO IIFE scope.
const fs=require("fs");
const vm=require("vm");
const path=require("path");
const {JSDOM}=require(path.join("J:/PigeonYang/yangmao-ops/checks/harness-env","node_modules","jsdom"));

const src=fs.readFileSync("J:/PigeonYang/yangmao-ops/target/article-pending-reconcile-20261201/extension/articles.js","utf8");
const startMark="  function page(input) {";
const endMark="  function expected(packet) {";
const si=src.indexOf(startMark), ei=src.indexOf(endMark);
if(si<0||ei<si){console.error("extraction landmarks missing");process.exit(1)}
let pageSrc=src.slice(si,ei).trimEnd();
if(!pageSrc.endsWith("}")){console.error("extraction does not end with brace");process.exit(1)}
console.log("extracted page source:",pageSrc.length,"chars");

const URLX="https://qoder.com/open-source-activity";
const frozen=JSON.parse(fs.readFileSync("J:/PigeonYang/yangmao-ops/checks/frozen_blocks_3133.json","utf8"));
const TITLE="开源贡献者申请 Qoder 通行证：过审能拿 20,000 Credits，新户多一个月 Ultra";
const EDIT_URL="https://x.com/compose/articles/edit/2126728992799731712";

function esc(s){return s.replace(/&/g,"&amp;").replace(/</g,"&lt;").replace(/>/g,"&gt;")}

function buildDom(blocks){
  // blocks: array of {kind,text,marks?}; render marks as inline elements exactly like X's editor would:
  // a plain-URL link mark covering its own text becomes <a href=that-url>that-url</a>
  const rows=blocks.map(b=>{
    if(b.kind==="hr")return "<div data-block=\"true\"><hr></div>";
    const tag=b.kind==="ul"||b.kind==="ol"?"li":b.kind;
    let inner="";
    if(b.marks&&b.marks.length){
      let at=0;
      const sorted=[...b.marks].sort((x,y)=>x.start-y.start);
      for(const m of sorted){
        inner+=esc(b.text.slice(at,m.start));
        if(m.kind==="link")inner+="<a href=\""+esc(m.href)+"\">"+esc(b.text.slice(m.start,m.end))+"</a>";
        else inner+="<"+m.kind+">"+esc(b.text.slice(m.start,m.end))+"</"+m.kind+">";
        at=m.end;
      }
      inner+=esc(b.text.slice(at));
    }else inner=esc(b.text);
    const content=tag==="li"?inner:inner;
    const el=tag==="hr"?"<hr>":"<"+tag+">"+content+"</"+tag+">";
    if(b.kind==="ul"||b.kind==="ol")return "<div data-block=\"true\"><"+b.kind+">"+el+"</"+b.kind+"></div>";
    return "<div data-block=\"true\">"+el+"</div>";
  }).join("\n");
  const html=`<!doctype html><html><body>
<div data-testid="primaryColumn">
  <div data-testid="SideNav_AccountSwitcher_Button"><span>@ymtuanlive</span></div>
  <textarea placeholder="Add title">${esc(TITLE)}</textarea>
  <div class="editor" contenteditable="true" data-testid="articleBody">
${rows}
  </div>
  <div class="coverarea"><button aria-label="Add photos or video">Add photos or video</button><input type="file" data-testid="fileInput" accept="image/*"></div>
</div>
</body></html>`;
  const dom=new JSDOM(html,{url:EDIT_URL,pretendToBeVisual:true});
  const w=dom.window;
  // jsdom polyfills needed by the page function
  Object.defineProperty(w.HTMLElement.prototype,"innerText",{get(){return this.textContent},configurable:true});
  w.Element.prototype.getClientRects=function(){return [{x:0,y:0,width:10,height:10}]};
  Object.defineProperty(w.document,"readyState",{get(){return "complete"}});
  // minimal DataTransfer shim (environment plumbing; jsdom lacks it)
  w.DataTransfer=class{constructor(){this.items={add:f=>{this.files.push(f)}};this.files=[]}};
  // make input.files writable for the attach path
  const input=w.document.querySelector('input[type="file"]');
  Object.defineProperty(input,"files",{value:[],writable:true,configurable:true});
  return dom;
}

function runPage(dom,input){
  const w=dom.window;
  const sandbox={
    document:w.document, location:w.location,
    Element:w.Element, Node:w.Node,
    HTMLInputElement:w.HTMLInputElement, HTMLImageElement:w.HTMLImageElement,
    HTMLTextAreaElement:w.HTMLTextAreaElement, HTMLElement:w.HTMLElement,
    getComputedStyle:w.getComputedStyle.bind(w),
    DataTransfer:w.DataTransfer, File:w.File, Event:w.Event, InputEvent:w.InputEvent,
    Uint8Array,atob:s=>Buffer.from(s,"base64").toString("binary"),
    console,setTimeout,clearTimeout,
    globalThis:null,
  };
  sandbox.globalThis=sandbox;
  const ctx=vm.createContext(sandbox);
  const fn=vm.runInContext("("+pageSrc+")",ctx);
  return fn(input);
}

function obs(withRedirect,textMutation){
  const blocks=JSON.parse(JSON.stringify(frozen));
  blocks[33].marks=[{kind:"link",start:0,end:38,href:withRedirect?"https://t.co/redirected":URLX}];
  blocks[43].marks=[{kind:"link",start:26,end:64,href:URLX}];
  if(textMutation)blocks[12].text=blocks[12].text.replace("依赖","依賴",1);
  return blocks;
}
const pack={title:TITLE,blocks:frozen};
function inputFor(action,extra={}){
  return {url:EDIT_URL,draft_id:"2126728992799731712",account:"@ymtuanlive",
    operation:"op-test",material:pack,scene:undefined,action,
    expires_at:new Date(Date.now()+60000).toISOString(),
    file:{name:"cover.png",mime:"image/png",data:"AA=="},...extra};
}

let pass=0,failn=0;
function ck(name,cond,extra){ if(cond){pass++}else{failn++;console.log("FAIL",name,extra||"")} }

// --- Case 1: read action on platform-linked draft (the exact #8 real situation) ---
{
  const dom=buildDom(obs(false));
  const r=runPage(dom,inputFor("read"));
  ck("read action returns observed (no ReferenceError)",r.status==="observed",r.status);
  ck("read observed title matches",r.observed&&r.observed.title===TITLE);
  ck("read blocks captured with marks",r.observed&&r.observed.blocks&&r.observed.blocks[33]&&r.observed.blocks[33].marks&&r.observed.blocks[33].marks.length===1,
    JSON.stringify((r.observed||{blocks:[]}).blocks?.[33]?.marks));
  if(r.observed&&r.observed.blocks&&r.observed.blocks[33]&&r.observed.blocks[33].marks){
    const m=r.observed.blocks[33].marks[0];
    ck("block34 mark start/end/href correct",m.kind==="link"&&m.start===0&&m.end===38&&m.href===URLX,JSON.stringify(m));
  }
  if(r.observed&&r.observed.blocks&&r.observed.blocks[43]&&r.observed.blocks[43].marks){
    const m=r.observed.blocks[43].marks[0];
    ck("block44 mark start/end correct",m.start===26&&m.end===64,JSON.stringify(m));
  }
}

// --- Case 2: cover_file on platform-linked draft — must reach control judgment, not text gate ---
{
  const dom=buildDom(obs(false));
  const r=runPage(dom,inputFor("cover_file"));
  ck("cover_file reaches control judgment",["dispatched","cover_slot_unconfirmed","file_input_unconfirmed"].includes(r.status),r.status);
  ck("cover_file NOT blocked at text gate",r.status!=="article_text_unconfirmed");
  ck("cover_file dispatch succeeded end-to-end",r.status==="dispatched",r.status);
}

// --- Case 3: redirected link — still blocked at the text gate ---
{
  const dom=buildDom(obs(true));
  const r=runPage(dom,inputFor("cover_file"));
  ck("redirected link blocked",r.status==="article_text_unconfirmed",r.status);
}

// --- Case 4: text mutation — still blocked ---
{
  const dom=buildDom(obs(false,true));
  const r=runPage(dom,inputFor("cover_file"));
  ck("text mutation blocked",r.status==="article_text_unconfirmed",r.status);
}

// --- Case 5: unlinked pristine draft — cover_file also passes (no regression) ---
{
  const dom=buildDom(JSON.parse(JSON.stringify(frozen)));
  const r=runPage(dom,inputFor("cover_file"));
  ck("pristine draft cover_file dispatched",r.status==="dispatched",r.status);
}

console.log(pass+" passed, "+failn+" failed");
process.exit(failn?1:0);
