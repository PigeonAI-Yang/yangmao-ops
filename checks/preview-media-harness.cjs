const path=require("path");
const {JSDOM}=require(path.join(process.cwd(),"checks/harness-env/node_modules/jsdom"));

const COVER_ID="HYZ_R1faAAA95yH";
const DRAFT="2126728992799731712";
const EDIT="https://x.com/compose/articles/edit/";
const PREVIEW=EDIT+DRAFT+"/preview";
const TITLE="Qoder 开源活动后记";
const BLOCKS=[{kind:"p",text:"第一段正文。"},{kind:"p",text:"第二段正文。"}];
const MATERIAL={title:TITLE,blocks:BLOCKS,cover:{id:"fd61f78358ee51d54dfdd0ea3ee3c80c1a8c1a63e7c52be8cba8055cd5f4eedf"},images:[]};
const OP="a".repeat(48);

function buildDom(stage,acct){
  // stage: 0 = no cover element; 1-2 = mounted but not loaded; 3+ = loaded with correct id
  const dom=new JSDOM(`<!DOCTYPE html><html><body>
    <div data-testid="SideNav_AccountSwitcher_Button">羊毛团 @${acct||"ymtuanlive"}</div>
    <a data-testid="AppTabBar_Profile_Link" href="https://x.com/${acct||"ymtuanlive"}">p</a>
    <div data-testid="primaryColumn">
      <h1>${TITLE}</h1>
      <div data-testid="twitterArticleRichTextView">
        <div data-block="true"><p>第一段正文。</p></div>
        <div data-block="true"><p>第二段正文。</p></div>
      </div>
    </div>
  </body></html>`,{url:PREVIEW,pretendToBeVisual:true,runScripts:"outside-only"});
  const w=dom.window;
  Object.defineProperty(w.document,"readyState",{get:()=>"complete"});
  // jsdom lacks layout: make everything "visible"
  w.Element.prototype.getClientRects=function(){return [{}];};
  // jsdom has no innerText implementation; harness DOM is plain text, so
  // textContent is an exact stand-in for these nodes.
  Object.defineProperty(w.HTMLElement.prototype,"innerText",{
    get(){return this.textContent;},set(v){this.textContent=v;},configurable:true});
  const origGCS=w.getComputedStyle.bind(w);
  w.getComputedStyle=(el,pseudo)=>{const r=origGCS(el,pseudo);return new Proxy(r,{get:(t,k)=>k==="visibility"?"visible":t[k]});};
  if(stage>=1){
    const viewer=w.document.querySelector('[data-testid="twitterArticleRichTextView"]');
    const img=w.document.createElement("img");
    img.setAttribute("src",`https://pbs.twimg.com/media/${COVER_ID}?format=jpg&name=large`);
    Object.defineProperty(img,"complete",{get:()=>stage>=3});
    Object.defineProperty(img,"naturalWidth",{get:()=>stage>=3?1200:0});
    viewer.parentElement.insertBefore(img,viewer);
  }
  return dom;
}

async function scenario(label,coverMounts,acct){
  delete require.cache[require.resolve("../target/article-readonly-resume-20261201/browser-extension/articles.js")];
  // fresh module instance per scenario
  const src=require("fs").readFileSync("target/article-readonly-resume-20261201/browser-extension/articles.js","utf8");
  const stageBox={n:0};
  let dom=buildDom(coverMounts?0:99,acct);
  const posts=[];
  const guardCalls=[];
  const mod=new Function("chrome","crypto",src+";return globalThis.YangmaoArticles;");
  const chromeMock={
    scripting:{executeScript:async({target,func,args})=>{
      // advance loading stage per round when the cover eventually mounts
      if(coverMounts){dom=buildDom(Math.min(stageBox.n++,3),acct);}
      else{dom=buildDom(0,acct);} // never mounts
      const w=dom.window;
      const code="("+func.toString()+")("+JSON.stringify(args[0])+")";
      let result;
      try{ result=w.eval(code); }
      catch(e){
        if(!globalThis.__stackPrinted){globalThis.__stackPrinted=true;console.error("PAGE THREW:",e.stack);}
        throw e;
      }
      return [{result,frameId:0,documentId:"0123456789abcdef0123456789abcdef"}];
    }},
    storage:{local:{get:async()=>({}),set:async()=>{}},session:{get:async()=>({}),set:async()=>{}}},
  };
  const YMA=mod(chromeMock,require("crypto").webcrypto);
  const adapter={
    guard:async scope=>{guardCalls.push(scope.action);return true;},
    post:async cmd=>{posts.push(cmd);return {ok:true};},
    navigate:async()=>{},
    media:async()=>{throw new Error("unused");},
    enter:async()=>{throw new Error("unused");},
  };
  const packet={draft_id:DRAFT,editor:EDIT+DRAFT,account:"@ymtuanlive",material:MATERIAL,
    operation:OP,fingerprint:"b".repeat(64),revision:2};
  const outcome=await YMA.run({action:"private_preview",tabId:7,packet},adapter)
    .then(r=>({ok:r})).catch(e=>({err:String(e&&e.message||e)}));
  return {label,outcome,posts,guardCalls};
}

(async()=>{
  const results=[];
  const pos=await scenario("cover mounts round3 (no-cover -> mounted-unloaded -> loaded correct id)",true);
  const posPost=pos.posts.length;
  const posCover=pos.posts[0]?.observed?.cover;
  const posOk=posPost===1&&posCover&&posCover.id===COVER_ID&&posCover.loaded===true
    &&pos.outcome.ok&&pos.outcome.ok.status==="private_preview_observed";
  results.push(["positive: exactly one post, correct cover id, observed status",posOk,
    `posts=${posPost} cover=${JSON.stringify(posCover)} status=${pos.outcome.ok?.status||pos.outcome.err}`]);

  const neg=await scenario("cover never mounts",false);
  const negOk=neg.posts.length===0&&neg.outcome.ok&&neg.outcome.ok.status==="not_completed"&&neg.outcome.ok.reason==="article_media_readback_unconfirmed";
  results.push(["negative: zero posts, media evidence failure",negOk,
    `posts=${neg.posts.length} err=${neg.outcome.err}`]);
  const wa=await scenario("wrong account first round",false,"someoneelse");
  const waR=wa.outcome.ok;
  const waOk=wa.posts.length===0&&waR&&waR.reason==="wrong_account"&&waR.evidence&&waR.evidence.rounds===1;
  results.push(["wrong account: aborts round 1, rounds evidence is 1",!!waOk,
    JSON.stringify({reason:waR?.reason,rounds:waR?.evidence?.rounds,waited:waR?.evidence?.waited_ms})]);

  // evidence detail on negative path is on the module-run result, not error path of run().
  // run() catches and returns {status:not_completed,reason,evidence} — inspect that instead.
  const negResult=neg.outcome.ok;
  const evOk=negResult&&negResult.reason==="article_media_readback_unconfirmed"&&negResult.evidence
    &&negResult.evidence.cover_expected===true&&negResult.evidence.cover_seen===false
    &&typeof negResult.evidence.waited_ms==="number"&&negResult.evidence.waited_ms>1000;
  results.push(["negative: result carries cover_expected/cover_seen/waited_ms evidence",!!evOk,
    JSON.stringify({reason:negResult?.reason,evidence:negResult?.evidence&&{...negResult.evidence,page_state:undefined}})]);

  let pass=0;
  for(const [n,ok,x] of results){if(ok)pass++;console.log((ok?"PASS":"FAIL"),n,"::",x);}
  console.log("TOTAL",pass+"/"+results.length);
  process.exit(pass===results.length?0:1);
})().catch(e=>{console.error("HARNESS ERROR",e);process.exit(2);});
