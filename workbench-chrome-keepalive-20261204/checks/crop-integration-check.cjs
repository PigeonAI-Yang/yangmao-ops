// Integration-level crop verification for the article-crop-attribution candidate:
// simulates the modal lifecycle exactly as X behaves — the file input change
// opens a nested crop modal and aria-hides the editor underneath; Apply closes
// the modal and the cover image appears. Verifies (1) the full happy path now
// completes end-to-end, (2) an unrecognizable crop produces
// article_layout_crop_unrecognized with diagnosis evidence instead of the
// masked controls_missing, (3) single flat dialog regression.
const fs=require("fs");
const vm=require("vm");
const path=require("path");
const crypto=require("crypto");
const {JSDOM}=require(path.join("J:/PigeonYang/yangmao-ops/checks/harness-env","node_modules","jsdom"));

const FILE="J:/PigeonYang/yangmao-ops/target/article-crop-attribution-20261201/extension/articles.js";
const src=fs.readFileSync(FILE,"utf8");
const startMark="  function page(input) {";
const endMark="  function expected(packet) {";
const si=src.indexOf(startMark), ei=src.indexOf(endMark);
if(si<0||ei<si){console.error("extraction landmarks missing");process.exit(1)}
const pageSrc=src.slice(si,ei).trimEnd();

const frozen=JSON.parse(fs.readFileSync("J:/PigeonYang/yangmao-ops/checks/frozen_blocks_3133.json","utf8"));
const TITLE="开源贡献者申请 Qoder 通行证：过审能拿 20,000 Credits，新户多一个月 Ultra".trim();
const EDIT_URL="https://x.com/compose/articles/edit/2126728992799731712";
let pass=0,failn=0;
function ck(name,cond,extra){ if(cond){pass++}else{failn++;console.log("FAIL",name,extra===undefined?"":JSON.stringify(extra).slice(0,240))} }
function esc(s){return s.replace(/&/g,"&amp;").replace(/</g,"&lt;").replace(/>/g,"&gt;")}
function blockRows(blocks){
  return blocks.map(b=>{
    if(b.kind==="hr")return "<div data-block=\"true\"><hr></div>";
    const tag=(b.kind==="ul"||b.kind==="ol")?"li":b.kind;
    const el="<"+tag+">"+esc(b.text)+"</"+tag+">";
    if(b.kind==="ul"||b.kind==="ol")return "<div data-block=\"true\"><"+b.kind+">"+el+"</"+b.kind+"></div>";
    return "<div data-block=\"true\">"+el+"</div>";
  }).join("\n");
}
function editorDom(){
  const html=`<!doctype html><html><body>
<div id="shell">
<div data-testid="primaryColumn">
  <div data-testid="SideNav_AccountSwitcher_Button"><span>@ymtuanlive</span></div>
  <textarea placeholder="Add title">${esc(TITLE)}</textarea>
  <div class="editor" contenteditable="true" data-testid="articleBody">
${blockRows(frozen)}
  </div>
  <div class="coverarea"><button aria-label="Add photos or video">Add photos or video</button><input type="file" data-testid="fileInput" accept="image/*"></div>
</div>
</div>
<div id="cropHost"></div>
</body></html>`;
  const dom=new JSDOM(html,{url:EDIT_URL,pretendToBeVisual:true});
  const w=dom.window;
  Object.defineProperty(w.HTMLElement.prototype,"innerText",{get(){return this.textContent},configurable:true});
  w.Element.prototype.getClientRects=function(){return [{x:0,y:0,width:10,height:10}]};
  Object.defineProperty(w.document,"readyState",{get(){return "complete"}});
  w.DataTransfer=class{constructor(){this.items={add:f=>{this.files.push(f)}};this.files=[]}};
  const input=w.document.querySelector("input[type=file]");
  Object.defineProperty(input,"files",{value:[],writable:true,configurable:true});
  dom.openCrop=(nested,brokenSrc)=>{
    const inner=`<button data-testid="applyButton" aria-label="Apply">Apply</button><img src="${brokenSrc?"https://x.com/not-a-blob":"blob:https://x.com/crop-1"}" class="cropimg">`;
    const innerDialog=`<div role="dialog" aria-label="Media">${inner}</div>`;
    w.document.getElementById("cropHost").innerHTML=nested?`<div role="dialog" aria-label="Shell">${innerDialog}</div>`:innerDialog;
    for(const img of w.document.querySelectorAll(".cropimg")){
      Object.defineProperty(img,"complete",{value:true,configurable:true});
      Object.defineProperty(img,"naturalWidth",{value:800,configurable:true});
    }
    // X aria-hides the underlying editor while the modal is open
    w.document.getElementById("shell").setAttribute("aria-hidden","true");
    const btn=w.document.querySelector('button[data-testid="applyButton"]');
    btn.click=()=>{
      w.document.getElementById("cropHost").innerHTML="";
      w.document.getElementById("shell").removeAttribute("aria-hidden");
      const img=w.document.createElement("img");
      img.setAttribute("src","https://pbs.twimg.com/media/ABCdef123");
      img.className="coverimg";
      Object.defineProperty(img,"complete",{value:true,configurable:true});
      Object.defineProperty(img,"naturalWidth",{value:800,configurable:true});
      const editor=w.document.querySelector(".editor");
      editor.parentElement.insertBefore(img,editor);
    };
  };
  return dom;
}
function makePageContext(w){
  const sandbox={
    document:w.document, location:w.location,
    window:{innerWidth:w.innerWidth||1024},
    Element:w.Element, Node:w.Node,
    HTMLInputElement:w.HTMLInputElement, HTMLImageElement:w.HTMLImageElement,
    HTMLTextAreaElement:w.HTMLTextAreaElement, HTMLElement:w.HTMLElement,
    getComputedStyle:w.getComputedStyle.bind(w),
    DataTransfer:w.DataTransfer, File:w.File, Event:w.Event, InputEvent:w.InputEvent, ClipboardEvent:w.Event,
    Uint8Array,atob:s=>Buffer.from(s,"base64").toString("binary"),btoa:s=>Buffer.from(s,"binary").toString("base64"),
    console,setTimeout:(f)=>{f();return 0},clearTimeout:()=>{},
    globalThis:null,
  };
  sandbox.globalThis=sandbox;
  return vm.createContext(sandbox);
}
function loadModule(dom,{cropNested=true,cropBroken=false,preseedJournal=null}={}){
  const docId="doc-1";
  const pageCtx=makePageContext(dom.window);
  const chrome={
    storage:{local:{
      _s:{},
      async get(k){const keys=Array.isArray(k)?k:[k];const out={};for(const key of keys)if(key in this._s)out[key]=this._s[key];return out},
      async set(v){Object.assign(this._s,v)},
    }},
    scripting:{executeScript:async({func,args})=>{
      const serialized=vm.runInContext("("+func.toString()+")",pageCtx);
      const result=serialized(...(args||[]));
      // the platform effect: file input change opens the crop modal
      if(args&&args[0]&&args[0].action==="cover_file"&&result&&result.status==="dispatched"){
        dom.openCrop(cropNested,cropBroken);
      }
      return [{frameId:0,documentId:docId,result}];
    }},
  };
  const sandbox={
    chrome,
    setTimeout:(f,ms)=>setTimeout(f,0),clearTimeout,
    crypto:crypto.webcrypto,
    Uint8Array,ArrayBuffer,btoa:s=>Buffer.from(s,"binary").toString("base64"),atob:s=>Buffer.from(s,"base64").toString("binary"),
    console,globalThis:null,
  };
  sandbox.globalThis=sandbox;
  const ctx=vm.createContext(sandbox);
  vm.runInContext(src,ctx);
  if(preseedJournal)chrome.storage.local._s["article-layout:"+preseedJournal.operation]=preseedJournal.journal;
  return {M:sandbox.YangmaoArticles,storage:chrome.storage.local};
}
const coverBytes=Buffer.alloc(64,7);
const coverSha=crypto.createHash("sha256").update(coverBytes).digest("hex");
const fingerprint="a".repeat(64);
const operation="0123456789abcdef0123456789abcdef0123456789abcdef";
function material(){return{title:TITLE,blocks:frozen,cover:{id:coverSha,mime:"image/png",
  href:"/api/days/2026-11-28/media/P-20261128-01/"+coverSha},images:[]}}
function packet(){return{operation,editor:EDIT_URL,draft_id:"2126728992799731712",account:"@ymtuanlive",
  execution:"legacy_cover_only",material:material(),revision:2,fingerprint,
  expires_at:new Date(Date.now()+600000).toISOString()}}
function adapter(){return{guard:async()=>true,post:async()=>({}),media:async()=>new Uint8Array(coverBytes)}}

(async()=>{
// A. full happy path: upload -> nested crop recognized -> Apply -> cover appears -> layout completes
{
  const dom=editorDom();
  const {M}=loadModule(dom,{cropNested:true,cropBroken:false});
  const r=await M.run({action:"layout",tabId:1,packet:packet()},adapter());
  ck("A1 nested crop happy path completes",r.status==="layout_observed",r.status+" "+(r.reason||""));
  ck("A2 cover journaled",r.observed&&r.observed.cover&&r.observed.cover.id==="ABCdef123"&&r.observed.cover.source_sha===coverSha,JSON.stringify((r.observed||{}).cover));
}
// A2. flat single dialog regression
{
  const dom=editorDom();
  const {M}=loadModule(dom,{cropNested:false,cropBroken:false});
  const r=await M.run({action:"layout",tabId:1,packet:packet()},adapter());
  ck("A3 flat dialog happy path still completes",r.status==="layout_observed",r.status+" "+(r.reason||""));
}
// B. unrecognizable crop: failure is article_layout_crop_unrecognized with evidence, never masked as controls_missing
{
  const dom=editorDom();
  const {M}=loadModule(dom,{cropNested:true,cropBroken:true});
  const r=await M.run({action:"layout",tabId:1,packet:packet()},adapter());
  ck("B1 unrecognized crop reclassified",r.status==="not_completed"&&r.reason==="article_layout_crop_unrecognized",r.status+" "+r.reason);
  ck("B2 masked reason preserved in evidence",r.evidence&&r.evidence.masked_reason==="controls_missing",JSON.stringify(r.evidence&&r.evidence.masked_reason));
  ck("B3 crop diag present",r.evidence&&r.evidence.crop_diag&&r.evidence.crop_diag.crop_images===0,JSON.stringify(r.evidence&&r.evidence.crop_diag));
  ck("B4 crop rounds recorded",r.evidence&&typeof r.evidence.crop_rounds==="number"&&r.evidence.crop_rounds>0,r.evidence&&r.evidence.crop_rounds);
  ck("B5 phase is cover",r.phase==="cover",r.phase);
}
console.log(pass+" passed, "+failn+" failed");
process.exit(failn?1:0);
})().catch(e=>{console.error("harness error",e);process.exit(1)});
