// Harness for the 0.3.55 candidate: verifies (a) page_state evidence on mounting
// failures, (b) phase propagation into failure receipts, (c) a mocked cover_only
// happy path end-to-end. Serialization-faithful: page() is extracted from the real
// delivery file and run inside jsdom exactly as chrome.scripting would ship it.
const fs=require("fs");
const vm=require("vm");
const path=require("path");
const crypto=require("crypto");
const {JSDOM}=require(path.join("J:/PigeonYang/yangmao-ops/checks/harness-env","node_modules","jsdom"));

const FILE="J:/PigeonYang/yangmao-ops/target/article-pending-reconcile-20261201/extension/articles.js";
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
function ck(name,cond,extra){ if(cond){pass++}else{failn++;console.log("FAIL",name,extra===undefined?"":JSON.stringify(extra).slice(0,220))} }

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
function editorDom(blocks,{mounted=true,withCover=false}={}){
  const inner=mounted?`
<div data-testid="primaryColumn">
  <div data-testid="SideNav_AccountSwitcher_Button"><span>@ymtuanlive</span></div>
  ${withCover?'<img src="https://pbs.twimg.com/media/ABCdef123" class="coverimg">':""}
  <textarea placeholder="Add title">${esc(TITLE)}</textarea>
  <div class="editor" contenteditable="true" data-testid="articleBody">
${blockRows(blocks)}
  </div>
  <div class="coverarea"><button aria-label="Add photos or video">Add photos or video</button><input type="file" data-testid="fileInput" accept="image/*"></div>
</div>`:`<div class="shell"><span>loading</span></div>`;
  const html=`<!doctype html><html><body>${inner}</body></html>`;
  const dom=new JSDOM(html,{url:EDIT_URL,pretendToBeVisual:true});
  const w=dom.window;
  Object.defineProperty(w.HTMLElement.prototype,"innerText",{get(){return this.textContent},configurable:true});
  w.Element.prototype.getClientRects=function(){return [{x:0,y:0,width:10,height:10}]};
  Object.defineProperty(w.document,"readyState",{get(){return "complete"}});
  w.DataTransfer=class{constructor(){this.items={add:f=>{this.files.push(f)}};this.files=[]}};
  const input=w.document.querySelector('input[type="file"]');
  if(input)Object.defineProperty(input,"files",{value:[],writable:true,configurable:true});
  const img=w.document.querySelector(".coverimg");
  if(img){Object.defineProperty(img,"complete",{value:true});Object.defineProperty(img,"naturalWidth",{value:800});}
  return dom;
}
function bareDom(){return editorDom([],{mounted:false})}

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

// --- direct page() checks ---
function runPage(dom,input){
  const ctx=makePageContext(dom.window);
  const fn=vm.runInContext("("+pageSrc+")",ctx);
  return fn(input);
}
function inputFor(action,extra={}){
  return {url:EDIT_URL,draft_id:"2126728992799731712",account:"@ymtuanlive",
    operation:"op-test",material:{title:TITLE,blocks:frozen},action,
    expires_at:new Date(Date.now()+60000).toISOString(),...extra};
}

// A. bare page -> controls_missing WITH page_state
{
  const r=runPage(bareDom(),inputFor("read"));
  ck("A1 bare page reports controls_missing",r.status==="controls_missing",r.status);
  ck("A2 controls_missing carries page_state",!!r.page_state);
  if(r.page_state){
    ck("A3 page_state mains/primary counts are zero",r.page_state.mains===0&&r.page_state.primary_column===0,JSON.stringify(r.page_state));
    ck("A4 page_state has readyState+visibility+counts",typeof r.page_state.readyState==="string"&&typeof r.page_state.visibility==="string"&&typeof r.page_state.buttons==="number"&&typeof r.page_state.retry_control==="boolean",JSON.stringify(r.page_state));
  }
}
// B. mounted editor -> observed, no regression
{
  const r=runPage(editorDom(frozen),inputFor("read"));
  ck("B1 mounted editor observed",r.status==="observed",r.status);
  ck("B2 cover_known true via control",r.cover_known===true,String(r.cover_known));
  ck("B3 title read matches",r.observed&&r.observed.title===TITLE,(r.observed||{}).title);
  ck("B4 blocks count 44",r.observed&&r.observed.blocks.length===44,r.observed&&r.observed.blocks.length);
}

// --- module-level: runner/wait evidence + layout phases ---
function loadModule(dom,{mutateOnCoverFile=false}={}){
  const docId="doc-1";
  const pageCtx=makePageContext(dom.window);
  const pageFn=vm.runInContext("("+pageSrc+")",pageCtx);
  const chrome={
    storage:{local:{
      _s:{},
      async get(k){const keys=Array.isArray(k)?k:[k];const out={};for(const key of keys)if(key in this._s)out[key]=this._s[key];return out},
      async set(v){Object.assign(this._s,v)},
    }},
    scripting:{executeScript:async({func,args})=>{
      // serialization-faithful: re-parse the function in the page context,
      // then if a cover_file dispatch succeeded and mutation is requested,
      // simulate X inserting the cover img element.
      const serialized=vm.runInContext("("+func.toString()+")",pageCtx);
      const result=serialized(...(args||[]));
      if(mutateOnCoverFile&&args&&args[0]&&args[0].action==="cover_file"&&result&&result.status==="dispatched"){
        const w=dom.window;
        const img=w.document.createElement("img");
        img.setAttribute("src","https://pbs.twimg.com/media/ABCdef123");
        img.className="coverimg";
        Object.defineProperty(img,"complete",{value:true});
        Object.defineProperty(img,"naturalWidth",{value:800});
        const editor=w.document.querySelector(".editor");
        editor.parentElement.insertBefore(img,editor);
      }
      return [{frameId:0,documentId:docId,result}];
    }},
  };
  const sandbox={
    chrome,
    setTimeout:(f,ms)=>setTimeout(f,0),clearTimeout,
    crypto:crypto.webcrypto,
    Uint8Array,ArrayBuffer,btoa:s=>Buffer.from(s,"binary").toString("base64"),atob:s=>Buffer.from(s,"base64").toString("binary"),
    console,
    globalThis:null,
  };
  sandbox.globalThis=sandbox;
  const ctx=vm.createContext(sandbox);
  vm.runInContext(src,ctx);
  return sandbox.YangmaoArticles;
}

// cover bytes whose sha256 matches material.cover.id
const coverBytes=crypto.randomBytes?crypto.randomBytes(64):Buffer.alloc(64,7);
const coverSha=crypto.createHash("sha256").update(coverBytes).digest("hex");
const material=()=>({title:TITLE,blocks:frozen,cover:{id:coverSha,mime:"image/png",
  href:"/api/days/2026-11-28/media/P-20261128-01/"+coverSha},images:[]});
function packet(){return{operation:"0123456789abcdef0123456789abcdef0123456789abcdef",
  editor:EDIT_URL,draft_id:"2126728992799731712",account:"@ymtuanlive",
  execution:"legacy_cover_only",material:material(),revision:2,
  fingerprint:"a".repeat(64),expires_at:new Date(Date.now()+600000).toISOString()};}

(async()=>{
// C. initial_read failure: bare DOM -> not_completed + phase initial_read + evidence
{
  const M=loadModule(bareDom());
  const adapter={guard:async()=>true,post:async()=>({}),media:async()=>{throw new Error("unused")}};
  const r=await M.run({action:"layout",tabId:1,packet:packet()},adapter);
  ck("C1 bare run returns not_completed",r.status==="not_completed",r.status);
  ck("C2 reason controls_missing",r.reason==="controls_missing",r.reason);
  ck("C3 phase is initial_read",r.phase==="initial_read",r.phase);
  ck("C4 evidence carries page_state",r.evidence&&r.evidence.page_state&&r.evidence.page_state.mains===0,JSON.stringify(r.evidence).slice(0,160));
  ck("C5 evidence status controls_missing",r.evidence&&r.evidence.status==="controls_missing");
}
// D. cover-phase failure: mounted editor, adapter.media throws -> phase cover
{
  const M=loadModule(editorDom(frozen));
  const adapter={guard:async()=>true,post:async()=>({}),media:async()=>{throw new Error("media pipe down")}};
  const r=await M.run({action:"layout",tabId:1,packet:packet()},adapter);
  ck("D1 media failure not_completed",r.status==="not_completed",r.status+" "+r.reason);
  ck("D2 reason surfaces adapter error",String(r.reason).includes("media pipe down"),r.reason);
  ck("D3 phase is cover",r.phase==="cover",r.phase);
}
// E. happy path: mounted editor + mutation -> layout_observed, cover journaled
{
  const M=loadModule(editorDom(frozen),{mutateOnCoverFile:true});
  const posts=[];
  const adapter={guard:async()=>true,
    post:async c=>{posts.push(c);return{}},
    media:async()=>new Uint8Array(coverBytes)};
  const r=await M.run({action:"layout",tabId:1,packet:packet()},adapter);
  ck("E1 layout_observed success",r.status==="layout_observed",r.status+" "+(r.reason||""));
  ck("E2 no failure phase on success",r.phase===undefined,r.phase);
  ck("E3 cover id captured",r.observed&&r.observed.cover&&r.observed.cover.id==="ABCdef123",JSON.stringify((r.observed||{}).cover));
  ck("E4 cover source_sha journaled",r.observed&&r.observed.cover&&r.observed.cover.source_sha===coverSha);
  ck("E5 readback posted once",posts.filter(p=>p.step==="readback").length===1,posts.map(p=>p.step).join(","));
  ck("E6 success has no evidence field",r.evidence===undefined);
}
console.log(pass+" passed, "+failn+" failed");
process.exit(failn?1:0);
})().catch(e=>{console.error("harness error",e);process.exit(1)});
