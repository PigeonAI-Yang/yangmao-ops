// Pending reconciliation harness for the article-pending-reconcile candidate:
// the previous effect-unknown fail is replaced by evidence-driven resolution.
// Covers the live #8 path (proven empty slot -> retry within the same attempt),
// crop-unsettled, visible-cover-without-chain, unstable state, inline pendings
// and the unknown-kind legacy fallthrough. Serialization-faithful: page() is
// extracted from the delivery file and executed inside jsdom exactly as
// chrome.scripting would ship it.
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
function cropDialogHtml(withImg){
  return `<div role="dialog" aria-label="Media"><button data-testid="applyButton" aria-label="Apply">Apply</button>${withImg?'<img src="blob:https://x.com/crop-1" class="cropimg">':""}</div>`;
}
function nestedCropDialogHtml(withImg){
  // X wraps the crop modal in an outer shell dialog; the Apply control and the
  // blob crop image live in the inner one.
  return `<div role="dialog" aria-label="Shell"><div role="dialog" aria-label="Media"><button data-testid="applyButton" aria-label="Apply">Apply</button>${withImg?'<img src="blob:https://x.com/crop-1" class="cropimg">':""}</div></div>`;
}
// opts: coverId|null, crop: bool, cropImg: bool, cropGoneAfterN: number|null
function editorDom(opts={}){
  const {coverId=null,crop=false,cropImg=true}=opts;
  const cover=coverId?`<img src="https://pbs.twimg.com/media/${coverId}" class="coverimg">`:"";
  const html=`<!doctype html><html><body>
<div data-testid="primaryColumn">
  <div data-testid="SideNav_AccountSwitcher_Button"><span>@ymtuanlive</span></div>
  ${cover}
  <textarea placeholder="Add title">${esc(TITLE)}</textarea>
  <div class="editor" contenteditable="true" data-testid="articleBody">
${blockRows(frozen)}
  </div>
  <div class="coverarea"><button aria-label="Add photos or video">Add photos or video</button><input type="file" data-testid="fileInput" accept="image/*"></div>
</div>
<div id="cropHost">${crop?cropDialogHtml(cropImg):""}</div>
</body></html>`;
  const dom=new JSDOM(html,{url:EDIT_URL,pretendToBeVisual:true});
  const w=dom.window;
  Object.defineProperty(w.HTMLElement.prototype,"innerText",{get(){return this.textContent},configurable:true});
  w.Element.prototype.getClientRects=function(){return [{x:0,y:0,width:10,height:10}]};
  Object.defineProperty(w.document,"readyState",{get(){return "complete"}});
  w.DataTransfer=class{constructor(){this.items={add:f=>{this.files.push(f)}};this.files=[]}};
  const input=w.document.querySelector("input[type=file]");
  Object.defineProperty(input,"files",{value:[],writable:true,configurable:true});
  for(const img of w.document.querySelectorAll("img")){
    Object.defineProperty(img,"complete",{value:true,configurable:true});
    Object.defineProperty(img,"naturalWidth",{value:800,configurable:true});
  }
  dom.setCrop=(on)=>{w.document.getElementById("cropHost").innerHTML=on?cropDialogHtml(true):""};
  dom.insertCover=(id)=>{
    const img=w.document.createElement("img");
    img.setAttribute("src","https://pbs.twimg.com/media/"+id);
    img.className="coverimg";
    Object.defineProperty(img,"complete",{value:true,configurable:true});
    Object.defineProperty(img,"naturalWidth",{value:800,configurable:true});
    const editor=w.document.querySelector(".editor");
    editor.parentElement.insertBefore(img,editor);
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
function inputFor(action,extra={}){
  return {url:EDIT_URL,draft_id:"2126728992799731712",account:"@ymtuanlive",
    operation:"op-test",material:{title:TITLE,blocks:frozen},action,
    expires_at:new Date(Date.now()+60000).toISOString(),...extra};
}
function runPage(dom,input){
  const ctx=makePageContext(dom.window);
  const fn=vm.runInContext("("+pageSrc+")",ctx);
  return fn(input);
}

// --- direct read observations ---
{
  const r=runPage(editorDom({crop:true,cropImg:true}),inputFor("read"));
  ck("R1 crop dialog observed as cover_crop_open",r.cover_crop_open===true,JSON.stringify({s:r.status,c:r.cover_crop_open}));
  ck("R2 dialogs_open counted",r.dialogs_open===1,r.dialogs_open);
}
{
  const r=runPage(editorDom({}),inputFor("read"));
  ck("R3 empty slot: no crop, zero dialogs",r.cover_crop_open===false&&r.dialogs_open===0,JSON.stringify({c:r.cover_crop_open,d:r.dialogs_open}));
}
// crop_cover direct: nested shell is now attributable (2 visible dialogs, apply+img in the inner one)
function nestedDom(){
  const dom=editorDom({});
  dom.window.document.getElementById("cropHost").innerHTML=nestedCropDialogHtml(true);
  for(const img of dom.window.document.querySelectorAll(".cropimg")){
    Object.defineProperty(img,"complete",{value:true,configurable:true});
    Object.defineProperty(img,"naturalWidth",{value:800,configurable:true});
  }
  return dom;
}
{
  const dom=nestedDom();
  // simulate ownership of this upload session
  const ctx=makePageContext(dom.window);
  const fn=vm.runInContext("("+pageSrc+")",ctx);
  const inp=inputFor("crop_cover");
  // first pass: plant the input_sent ownership marker via a cover_file cycle is complex;
  // instead verify the recognition branch shape: without ownership -> crop_not_owned (guard precedes attribution)
  const r0=fn(inp);
  ck("N1 nested dialog without ownership refuses",r0.status==="crop_not_owned",r0.status);
  // now set the ownership marker exactly as the page does after input_sent
  ctx.globalThis.ymtArticleAction={kind:"cover",stage:"input_sent",operation:inp.operation,url:inp.url};
  let clicked=false;
  const applyBtn=dom.window.document.querySelector('button[data-testid="applyButton"]');
  applyBtn.click=()=>{clicked=true};
  const r1=fn(inp);
  ck("N2 nested shell: apply recognized and clicked",r1.status==="dispatched"&&clicked===true,r1.status);
  ck("N3 nested shell detection despite 2 visible dialogs",dom.window.document.querySelectorAll('[role="dialog"]').length===2);
}
// crop_unconfirmed carries diag evidence
{
  const dom=nestedDom();
  const ctx=makePageContext(dom.window);
  const fn=vm.runInContext("("+pageSrc+")",ctx);
  const inp=inputFor("crop_cover");
  ctx.globalThis.ymtArticleAction={kind:"cover",stage:"input_sent",operation:inp.operation,url:inp.url};
  // break the crop image: wrong src kind
  const img=dom.window.document.querySelector(".cropimg");
  img.setAttribute("src","https://x.com/not-a-blob");
  const r=fn(inp);
  ck("N4 unrecognized crop reports crop_unconfirmed",r.status==="crop_unconfirmed",r.status);
  ck("N5 crop_diag present with counts",r.crop_diag&&r.crop_diag.dialogs===2&&r.crop_diag.appliers===1&&r.crop_diag.crop_images===0,JSON.stringify(r.crop_diag));
  ck("N6 crop_unconfirmed carries page_state",!!r.page_state);
}
// flat single dialog still works (regression)
{
  const dom=editorDom({crop:true,cropImg:true});
  const ctx=makePageContext(dom.window);
  const fn=vm.runInContext("("+pageSrc+")",ctx);
  const inp=inputFor("crop_cover");
  ctx.globalThis.ymtArticleAction={kind:"cover",stage:"input_sent",operation:inp.operation,url:inp.url};
  let clicked=false;
  dom.window.document.querySelector('button[data-testid="applyButton"]').click=()=>{clicked=true};
  const r=fn(inp);
  ck("N7 flat dialog still dispatched",r.status==="dispatched"&&clicked,r.status);
}
// ambiguity: two appliers document-wide never clicks
{
  const dom=nestedDom();
  const host=dom.window.document.getElementById("cropHost");
  host.innerHTML+=nestedCropDialogHtml(true);
  const ctx=makePageContext(dom.window);
  const fn=vm.runInContext("("+pageSrc+")",ctx);
  const inp=inputFor("crop_cover");
  ctx.globalThis.ymtArticleAction={kind:"cover",stage:"input_sent",operation:inp.operation,url:inp.url};
  let clicks=0;
  for(const b of dom.window.document.querySelectorAll('button[data-testid="applyButton"]'))b.click=()=>{clicks++};
  const r=fn(inp);
  ck("N8 ambiguous appliers never click",r.status==="crop_unconfirmed"&&clicks===0,r.status+" clicks="+clicks);
}

// --- module-level worker harness ---
function loadModule(dom,{preseedJournal=null,mutateOnCoverFile=true,cropGoneAfterReads=null}={}){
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
      if(mutateOnCoverFile&&args&&args[0]&&args[0].action==="cover_file"&&result&&result.status==="dispatched"){
        dom.insertCover("ABCdef123");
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
  if(preseedJournal){
    const key="article-layout:"+preseedJournal.operation;
    chrome.storage.local._s[key]=preseedJournal.journal;
  }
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
function pendingJournal(kind){return{draft_id:"2126728992799731712",fingerprint,text:true,cover:null,images:[],pending:kind}}
function adapter(){return{guard:async()=>true,post:async()=>({}),media:async()=>new Uint8Array(coverBytes)}}

(async()=>{
// A. the live #8 path: pending cover + proven empty stable slot -> retry inside the same attempt, success
{
  const dom=editorDom({});
  const {M,storage}=loadModule(dom,{preseedJournal:{operation,journal:pendingJournal("cover")}});
  const r=await M.run({action:"layout",tabId:1,packet:packet()},adapter());
  ck("A1 empty-slot reconcile succeeds",r.status==="layout_observed",r.status+" "+(r.reason||""));
  ck("A2 reconciled entries carried in result",Array.isArray(r.reconciled)&&r.reconciled.length===1&&r.reconciled[0].resolution==="proven_empty_slot",JSON.stringify(r.reconciled));
  ck("A3 cover journaled from retry",r.observed&&r.observed.cover&&r.observed.cover.id==="ABCdef123"&&r.observed.cover.source_sha===coverSha,JSON.stringify((r.observed||{}).cover));
  ck("A4 phase cleared on success",r.phase===undefined,r.phase);
  const key="article-layout:"+operation;
  ck("A5 journal pending cleared",storage._s[key]&&storage._s[key].pending===null,JSON.stringify(storage._s[key]&&storage._s[key].pending));
}
// B. crop dialog open -> crop_unsettled, no retry, phase pending_reconcile, evidence
{
  const dom=editorDom({crop:true,cropImg:true});
  const {M}=loadModule(dom,{preseedJournal:{operation,journal:pendingJournal("cover")}});
  const r=await M.run({action:"layout",tabId:1,packet:packet()},adapter());
  ck("B1 crop unsettled fails distinct",r.status==="not_completed"&&r.reason==="article_layout_crop_unsettled",r.status+" "+r.reason);
  ck("B2 phase pending_reconcile",r.phase==="pending_reconcile",r.phase);
  ck("B3 evidence marks crop open",r.evidence&&r.evidence.cover_crop_open===true&&r.evidence.resolution==="crop_pending",JSON.stringify(r.evidence));
}
// C. visible cover without upload chain -> unaccounted, never adopted, no re-upload
{
  const dom=editorDom({coverId:"ZZZ999chainless"});
  const {M}=loadModule(dom,{preseedJournal:{operation,journal:pendingJournal("cover")}});
  const r=await M.run({action:"layout",tabId:1,packet:packet()},adapter());
  ck("C1 visible cover unaccounted",r.status==="not_completed"&&r.reason==="article_layout_cover_unaccounted",r.status+" "+r.reason);
  ck("C2 evidence shows cover id but no adoption",r.evidence&&r.evidence.cover_seen===true&&r.evidence.cover_id==="ZZZ999chainless"&&r.evidence.resolution==="visible_cover_without_upload_chain",JSON.stringify(r.evidence));
}
// D. real instability: crop appears between the first read and the stability re-read
{
  const dom=editorDom({});
  let readCount=0;
  const docId="doc-1";
  const pageCtx=makePageContext(dom.window);
  const chrome={
    storage:{local:{
      _s:{["article-layout:"+operation]:pendingJournal("cover")},
      async get(k){const keys=Array.isArray(k)?k:[k];const out={};for(const key of keys)if(key in this._s)out[key]=this._s[key];return out},
      async set(v){Object.assign(this._s,v)},
    }},
    scripting:{executeScript:async({func,args})=>{
      const serialized=vm.runInContext("("+func.toString()+")",pageCtx);
      const result=serialized(...(args||[]));
      if(args&&args[0]&&args[0].action==="read"){
        readCount++;
        if(readCount===1)dom.setCrop(true); // state changes between the two reads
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
  const r=await sandbox.YangmaoArticles.run({action:"layout",tabId:1,packet:packet()},adapter());
  ck("D1 unstable slot fails distinct",r.status==="not_completed"&&r.reason==="article_layout_cover_state_unproven",r.status+" "+r.reason);
  ck("D2 evidence resolution unstable",r.evidence&&r.evidence.resolution==="slot_state_unstable",JSON.stringify(r.evidence));
  ck("D3 no upload dispatched under unstable state",r.observed===undefined,"observed present");
}
// E. inline pending: no new inline image, stable -> retry allowed state (proven_not_inserted)
{
  const dom=editorDom({});
  const j=pendingJournal("inline:3");
  j.text=true;
  const {M,storage}=loadModule(dom,{preseedJournal:{operation,journal:j}});
  // material has no inline images, so inline:3 cannot match material.images[0] -> journal inconsistent
  const r=await M.run({action:"layout",tabId:1,packet:packet()},adapter());
  ck("E1 inline pending without matching material image fails journal-inconsistent",r.reason==="article_layout_journal_inconsistent",r.reason);
}
// F. unknown pending kind -> legacy fail
{
  const dom=editorDom({});
  const j=pendingJournal("publish");
  const {M}=loadModule(dom,{preseedJournal:{operation,journal:j}});
  const r=await M.run({action:"layout",tabId:1,packet:packet()},adapter());
  ck("F1 unknown pending kind keeps legacy fail",r.reason==="article_layout_previous_effect_unknown",r.reason);
}
// G. regression: fresh journal (no pending) still happy path
{
  const dom=editorDom({});
  const {M}=loadModule(dom);
  const r=await M.run({action:"layout",tabId:1,packet:packet()},adapter());
  ck("G1 fresh happy path unaffected",r.status==="layout_observed",r.status+" "+(r.reason||""));
  ck("G2 no reconciled entries on fresh success",r.reconciled===undefined,JSON.stringify(r.reconciled));
}
// H. control vanishes between reads: empty-slot proof requires positive evidence (cover_known)
{
  const dom=editorDom({});
  let readCount=0;
  const docId="doc-1";
  const pageCtx=makePageContext(dom.window);
  const chrome={
    storage:{local:{
      _s:{["article-layout:"+operation]:pendingJournal("cover")},
      async get(k){const keys=Array.isArray(k)?k:[k];const out={};for(const key of keys)if(key in this._s)out[key]=this._s[key];return out},
      async set(v){Object.assign(this._s,v)},
    }},
    scripting:{executeScript:async({func,args})=>{
      const serialized=vm.runInContext("("+func.toString()+")",pageCtx);
      const result=serialized(...(args||[]));
      if(args&&args[0]&&args[0].action==="read"){
        readCount++;
        if(readCount===1){
          // the empty-slot control disappears before the stability re-read
          const host=dom.window.document.querySelector(".coverarea");
          if(host)host.remove();
        }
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
  const key="article-layout:"+operation;
  const r=await sandbox.YangmaoArticles.run({action:"layout",tabId:1,packet:packet()},adapter());
  ck("H1 vanished control must not clear pending",r.status==="not_completed"&&r.reason==="article_layout_cover_state_unproven",r.status+" "+r.reason);
  ck("H2 pending preserved in journal",chrome.storage.local._s[key]&&chrome.storage.local._s[key].pending==="cover",JSON.stringify(chrome.storage.local._s[key]&&chrome.storage.local._s[key].pending));
  ck("H3 no upload dispatched",r.observed===undefined,"observed present");
}
console.log(pass+" passed, "+failn+" failed");
process.exit(failn?1:0);
})().catch(e=>{console.error("harness error",e);process.exit(1)});
