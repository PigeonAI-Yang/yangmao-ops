const path=require("path");
const fs=require("fs");
const {JSDOM}=require(path.join(process.cwd(),"checks/harness-env/node_modules/jsdom"));

const COVER_ID="HYZ_R1faAAA95yH";
const DRAFT="2126728992799731712";
const EDIT="https://x.com/compose/articles/edit/";
const PREVIEW=EDIT+DRAFT+"/preview";
const TITLE="Qoder 开源活动后记";
const BLOCKS=[{kind:"p",text:"第一段正文。"},{kind:"p",text:"第二段正文。"}];
const MATERIAL={title:TITLE,blocks:BLOCKS,cover:{id:"fd61f78358ee51d54dfdd0ea3ee3c80c1a8c1a63e7c52be8cba8055cd5f4eedf"},images:[]};

const dom=new JSDOM(`<!DOCTYPE html><html><body>
  <div data-testid="SideNav_AccountSwitcher_Button">羊毛团 @ymtuanlive</div>
  <a data-testid="AppTabBar_Profile_Link" href="https://x.com/ymtuanlive">p</a>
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
w.Element.prototype.getClientRects=function(){return [{}];};
const origGCS=w.getComputedStyle.bind(w);
w.getComputedStyle=(el,p)=>{const r=origGCS(el,p);return new Proxy(r,{get:(t,k)=>k==="visibility"?"visible":t[k]});};

// extract page func from articles.js
const src=fs.readFileSync("target/article-readonly-resume-20261201/browser-extension/articles.js","utf8");
const start=src.indexOf("  function page(input) {");
const end=src.indexOf("\n  }\n",start)+5;
const fnSrc=src.slice(start,end).trim().replace(/^function page/,"function page");
const input={url:PREVIEW,draft_id:DRAFT,account:"@ymtuanlive",material:MATERIAL,scene:"preview",action:"read",operation:"a".repeat(48)};
try{
  const code="("+fnSrc.replace(/^function page/,"function page")+")";
  // easier: eval declaration then call
  const result=w.eval("("+fnSrc+")("+JSON.stringify(input)+")");
  console.log("RESULT:",JSON.stringify(result).slice(0,600));
}catch(e){
  console.log("THREW:",e.message);
  console.log(e.stack.split("\n").slice(0,6).join("\n"));
}
