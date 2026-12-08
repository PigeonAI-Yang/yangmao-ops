// coverOnly reconciliation counterexamples: a cover already present must
// reconcile along its journal credential (no re-upload); evidence-insufficient
// covers stop without uploading.
const fs=require("fs");
const vm=require("vm");
const path=require("path");
const crypto=require("crypto");
const {JSDOM}=require(path.join("J:/PigeonYang/yangmao-ops/checks/harness-env","node_modules","jsdom"));

const FILE="J:/PigeonYang/yangmao-ops/target/article-pending-reconcile-20261201/extension/articles.js";
const src=fs.readFileSync(FILE,"utf8");
const startMark="  function page(input) {";
const endMark="  function expected(packet) {";
const pageSrc=src.slice(src.indexOf(startMark),src.indexOf(endMark)).trimEnd();

const frozen=JSON.parse(fs.readFileSync("J:/PigeonYang/yangmao-ops/checks/frozen_blocks_3133.json","utf8"));
const TITLE="开源贡献者申请 Qoder 通行证：过审能拿 20,000 Credits，新户多一个月 Ultra".trim();
const EDIT_URL="https://x.com/compose/articles/edit/2126728992799731712";

let pass=0,failn=0;
function ck(name,cond,extra){ if(cond){pass++}else{failn++;console.log("FAIL",name,extra===undefined?"":JSON.stringify(extra).slice(0,200))} }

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
function editorDom(coverId){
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
</body></html>`;
  const dom=new JSDOM(html,{url:EDIT_URL,pretendToBeVisual:true});
  const w=dom.window;
  Object.defineProperty(w.HTMLElement.prototype,"innerText",{get(){return this.textContent},configurable:true});
  w.Element.prototype.getClientRects=function(){return [{x:0,y:0,width:10,height:10}]};
  Object.defineProperty(w.document,"readyState",{get(){return "complete"}});
  w.DataTransfer=class{constructor(){this.items={add:f=>{this.files.push(f)}};this.files=[]}};
  const input=w.document.querySelector('input[type="file"]');
  Object.defineProperty(input,"files",{value:[],writable:true,configurable:true});
  const img=w.document.querySelector(".coverimg");
  if(img){Object.defineProperty(img,"complete",{value:true});Object.defineProperty(img,"naturalWidth",{value:800});}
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

function loadModule(dom,{journal={}}={}){
  const pageCtx=makePageContext(dom.window);
  const injected=new Proxy({},{get:()=>undefined});
  const chrome={
    storage:{local:{
      _s:{...journal},
      async get(k){const keys=Array.isArray(k)?k:[k];const out={};for(const key of keys)if(key in this._s)out[key]=this._s[key];return out},
      async set(v){Object.assign(this._s,v)},
    }},
    scripting:{executeScript:async({func,args})=>{
      const serialized=vm.runInContext("("+func.toString()+")",pageCtx);
      const result=serialized(...(args||[]));
      return [{frameId:0,documentId:"doc-1",result}];
    }},
  };
  const sandbox={
    chrome, setTimeout:(f,ms)=>setTimeout(f,0),clearTimeout,
    crypto:crypto.webcrypto, Uint8Array,ArrayBuffer,
    btoa:s=>Buffer.from(s,"binary").toString("base64"),atob:s=>Buffer.from(s,"base64").toString("binary"),
    console, globalThis:null,
  };
  sandbox.globalThis=sandbox;
  const ctx=vm.createContext(sandbox);
  vm.runInContext(src,ctx);
  return sandbox.YangmaoArticles;
}

const coverBytes=Buffer.alloc(64,7);
const coverSha=crypto.createHash("sha256").update(coverBytes).digest("hex");
const FP="a".repeat(64);
const OP="0123456789abcdef0123456789abcdef0123456789abcdef";
const material=()=>({title:TITLE,blocks:frozen,cover:{id:coverSha,mime:"image/png",
  href:"/api/days/2026-11-28/media/P-20261128-01/"+coverSha},images:[]});
function packet(){return{operation:OP,editor:EDIT_URL,draft_id:"2126728992799731712",account:"@ymtuanlive",
  execution:"legacy_cover_only",material:material(),revision:2,fingerprint:FP,
  expires_at:new Date(Date.now()+600000).toISOString()};}
function journalKey(){return "article-layout:"+OP}
function baseJournal(extra){return {draft_id:"2126728992799731712",fingerprint:FP,text:true,cover:null,images:[],pending:null,...extra}}

(async()=>{
// F: cover already present AND matches journal credential -> reconcile, NO upload
{
  const dom=editorDom("ABCdef123");
  const journal={[journalKey()]:baseJournal({cover:{id:"ABCdef123",source_sha:coverSha}})};
  const M=loadModule(dom,{journal});
  const posts=[],mediaCalls=[];
  const adapter={guard:async()=>true,post:async c=>{posts.push(c);return{}},
    media:async()=>{mediaCalls.push(1);return new Uint8Array(coverBytes)}};
  const r=await M.run({action:"layout",tabId:1,packet:packet()},adapter);
  ck("F1 reconcile succeeds",r.status==="layout_observed",r.status+" "+(r.reason||""));
  ck("F2 no media fetch — never re-uploaded",mediaCalls.length===0,"media calls "+mediaCalls.length);
  ck("F3 no cover_file action dispatched",r.reason!=="cover",r.reason);
  ck("F4 cover evidence carries source_sha",r.observed&&r.observed.cover&&r.observed.cover.source_sha===coverSha,JSON.stringify((r.observed||{}).cover));
}
// G: cover present but journal empty — untracked, must stop without uploading
{
  const dom=editorDom("XYZunknown9");
  const journal={[journalKey()]:baseJournal({})};
  const M=loadModule(dom,{journal});
  const mediaCalls=[];
  const adapter={guard:async()=>true,post:async()=>({}),
    media:async()=>{mediaCalls.push(1);return new Uint8Array(coverBytes)}};
  const r=await M.run({action:"layout",tabId:1,packet:packet()},adapter);
  ck("G1 untracked cover stops",r.status==="not_completed",r.status);
  ck("G2 reason is untracked media",String(r.reason).includes("untracked")||String(r.reason).includes("no_longer_proven"),r.reason);
  ck("G3 no media fetch — never uploaded",mediaCalls.length===0);
  ck("G4 phase is text or initial (pre-cover)",["initial_read","text"].includes(r.phase),r.phase);
}
console.log(pass+" passed, "+failn+" failed");
process.exit(failn?1:0);
})().catch(e=>{console.error("harness error",e);process.exit(1)});
