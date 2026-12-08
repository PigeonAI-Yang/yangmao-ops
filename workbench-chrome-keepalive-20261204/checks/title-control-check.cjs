// CONTROL RUN against unfixed live version — expected failures at cases 2/3: runs the REAL injected page() from the
// candidate file against jsdom-built preview DOMs. Covers the exact #8 failure mode
// (generic heading count != 1) and the approved-text location logic.
const fs=require("fs");
const vm=require("vm");
const path=require("path");
const {JSDOM}=require(path.join("J:/PigeonYang/yangmao-ops/checks/harness-env","node_modules","jsdom"));

const src=fs.readFileSync("J:/PigeonYang/yangmao-ops/browser-extension/articles.js","utf8");
const startMark="  function page(input) {";
const endMark="  function expected(packet) {";
const si=src.indexOf(startMark), ei=src.indexOf(endMark);
if(si<0||ei<si){console.error("extraction landmarks missing");process.exit(1)}
let pageSrc=src.slice(si,ei).trimEnd();
if(!pageSrc.endsWith("}")){console.error("extraction does not end with brace");process.exit(1)}

const TITLE="开源贡献者申请 Qoder 通行证：过审能拿 20,000 Credits，新户多一个月 Ultra";
const EDIT="https://x.com/compose/articles/edit/2126728992799731712";
const PREVIEW=EDIT+"/preview";
const frozen=JSON.parse(fs.readFileSync("J:/PigeonYang/yangmao-ops/checks/frozen_blocks_3133.json","utf8"));

function esc(s){return s.replace(/&/g,"&amp;").replace(/</g,"&lt;").replace(/>/g,"&gt;")}

function bodyRows(){
  return frozen.map(b=>{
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
    const el="<"+tag+">"+inner+"</"+tag+">";
    if(b.kind==="ul"||b.kind==="ol")return "<div data-block=\"true\"><"+b.kind+">"+el+"</"+b.kind+"></div>";
    return "<div data-block=\"true\">"+el+"</div>";
  }).join("\n");
}

// titleMarkup variants; extraMarkup simulates X UI headings before the viewer
function buildPreview({titleMarkup,extraMarkup="",url=PREVIEW}){
  const html=`<!doctype html><html><body>
<div data-testid="primaryColumn">
  <div data-testid="SideNav_AccountSwitcher_Button"><span>@ymtuanlive</span></div>
  ${extraMarkup}
  ${titleMarkup}
  <div data-testid="twitterArticleRichTextView">
${bodyRows()}
  </div>
</div>
</body></html>`;
  const dom=new JSDOM(html,{url,pretendToBeVisual:true});
  const w=dom.window;
  Object.defineProperty(w.HTMLElement.prototype,"innerText",{get(){return this.textContent},configurable:true});
  w.Element.prototype.getClientRects=function(){return [{x:0,y:0,width:10,height:10}]};
  Object.defineProperty(w.document,"readyState",{get(){return "complete"}});
  return dom;
}

function runPage(dom,input){
  const w=dom.window;
  const sandbox={
    window:w,
    document:w.document, location:w.location,
    Element:w.Element, Node:w.Node,
    HTMLInputElement:w.HTMLInputElement, HTMLImageElement:w.HTMLImageElement,
    HTMLTextAreaElement:w.HTMLTextAreaElement, HTMLElement:w.HTMLElement,
    getComputedStyle:w.getComputedStyle.bind(w),
    DataTransfer:w.DataTransfer, File:w.File, Event:w.Event, InputEvent:w.InputEvent,
    Uint8Array,atob:s=>Buffer.from(s,"base64").toString("binary"),
    console,setTimeout,clearTimeout,Date,Math,JSON,Number,Array,Object,Set,Map,Promise,
    globalThis:null,
  };
  sandbox.globalThis=sandbox;
  const ctx=vm.createContext(sandbox);
  const fn=vm.runInContext("("+pageSrc+")",ctx);
  return fn(input);
}

const material={title:TITLE,blocks:frozen,images:[]};
const input={url:PREVIEW,scene:"preview",draft_id:"2126728992799731712",account:"@ymtuanlive",
  operation:"op-test",material,action:"read"};

let pass=0,failn=0;
function ck(name,cond,extra){ if(cond){pass++;console.log("PASS",name)}else{failn++;console.log("FAIL",name,extra||"")} }

// 1. baseline: title in plain h1, exactly one candidate — observed with correct title
{
  const dom=buildPreview({titleMarkup:"<h1>"+esc(TITLE)+"</h1>"});
  const r=runPage(dom,input);
  ck("1 基线 h1 标题可观测",r.status==="observed"&&r.observed.title===TITLE,r.status+" "+JSON.stringify(r.title_evidence||""));
}

// 2. the #8 failure mode: X UI renders extra headings before the viewer — old code counted !=1
//    and died blind; approved-text location must see through them
{
  const dom=buildPreview({
    titleMarkup:"<h1>"+esc(TITLE)+"</h1>",
    extraMarkup:'<h2>预览</h2><div role="heading">文章</div>'});
  const r=runPage(dom,input);
  ck("2 多标题候选下按审定文本定位",r.status==="observed"&&r.observed.title===TITLE,r.status+" "+JSON.stringify(r.title_evidence||""));
}

// 3. title inside dedicated testid container (nested structure): container excluded as ancestor,
//    inner h2 is the innermost candidate — exact text must match either way
{
  const dom=buildPreview({
    titleMarkup:'<div data-testid="twitterArticleTitle"><h2>'+esc(TITLE)+"</h2></div>",
    extraMarkup:'<h2>预览</h2>'});
  const r=runPage(dom,input);
  ck("3 testid 容器内标题按审定文本定位",r.status==="observed"&&r.observed.title===TITLE,r.status+" "+JSON.stringify(r.title_evidence||""));
}

// 4. approved title genuinely absent (title changed): structural single fallback reads it,
//    worker-side assertExpected must reject — harness replicates the verbatim comparison
{
  const WRONG="一个完全不同的标题";
  const dom=buildPreview({titleMarkup:"<h1>"+esc(WRONG)+"</h1>"});
  const r=runPage(dom,input);
  ck("4 标题被改读出真实文本",r.status==="observed"&&r.observed.title===WRONG,r.status);
  ck("4b assertExpected 逐字拒绝(worker 侧等价比较)",r.status!=="observed"||r.observed.title!==material.title?"rejected":"ERROR-accepts-wrong-title"==="rejected"?(r.observed.title!==material.title):false,"worker comparison must fail");
}

// 5. no approved text anywhere AND multiple structural candidates: unconfirmed WITH evidence
{
  const dom=buildPreview({
    titleMarkup:"<h1>"+esc("别的标题")+"</h1>",
    extraMarkup:'<h2>预览</h2>'});
  const r=runPage(dom,input);
  ck("5 审定文本缺失且多候选→unconfirmed 带证据",r.status==="article_title_unconfirmed"&&r.title_evidence&&r.title_evidence.candidate_count===2&&r.title_evidence.exact_match_count===0,r.status+" "+JSON.stringify(r.title_evidence||""));
}

// 6. two different nodes both render the approved text (no testid): ambiguous — must not guess
{
  const dom=buildPreview({
    titleMarkup:"<h1>"+esc(TITLE)+"</h1><h2>"+esc(TITLE)+"</h2>"});
  const r=runPage(dom,input);
  ck("6 两处同文命中不猜测",r.status==="article_title_unconfirmed"&&r.title_evidence&&r.title_evidence.exact_match_count===2,r.status+" "+JSON.stringify(r.title_evidence||""));
}

// 7. testid-scoped hit wins over an untagged duplicate of the same text
{
  const dom=buildPreview({
    titleMarkup:"<h1>"+esc(TITLE)+"</h1>"+'<div data-testid="twitterArticleTitle"><h2>'+esc(TITLE)+"</h2></div>"});
  const r=runPage(dom,input);
  ck("7 testid 命中优先于无标签重复",r.status==="observed"&&r.observed.title===TITLE,r.status+" "+JSON.stringify(r.title_evidence||""));
}

// 8. whitespace normalization: platform renders NBSP/窄空格变体——clean() 归一化后命中
{
  const nbspTitle=TITLE.replace(/ /g," ");
  const dom=buildPreview({titleMarkup:"<h1>"+esc(nbspTitle)+"</h1>"});
  const r=runPage(dom,input);
  ck("8 NBSP 变体按归一化命中",r.status==="observed"&&r.observed.title===TITLE,r.status);
}

console.log(pass+" passed, "+failn+" failed");
process.exit(failn?1:0);
