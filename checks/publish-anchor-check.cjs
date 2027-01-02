'use strict';
/*
 * publish-anchor-check.cjs — publish 长文车道 testid-free 重建 harness（12-20）
 *
 * 覆盖对象（main HEAD 实读切片，绝不触生产目录）：
 *   articles.js        page()        — profile 场景 / 编辑器族 / crop_cover 弹层
 *   article-shell.js   page()        — create 入口 / cover 读视图 / publish-confirm
 *   article-quote.js   page()        — scan / menu / ready-submit / closed
 *   background-sw-r78  inspect()     — identity / open_native / hint /
 *                                     delete_open|pick|confirm|verify /
 *                                     public / published_profile 核验扫描
 *
 * 断言矩阵（spec 硬约束逐条落位）：
 *   A. 新版 testid-free markup 三族（编辑器/弹层/时间线）各至少一形态 → 正路命中
 *   B. legacy testid 并联兼容 → 同结果
 *   C. 降级形态（单锚缺席走兜底）→ 仍命中或如实 unconfirmed 不判死
 *   D. 写入路径「错号/缺控件/多候选」三形态 → 不动作（exactly-1 门）
 *   E. 只读探测多候选 → not_verified/pending 走重试不终态
 *
 * jsdom 适配：innerText 按块级边界补 \\n（真实 innerText 语义近似），
 * getClientRects/getBoundingClientRect 返回固定 rect，img.complete/
 * naturalWidth 打桩，offsetParent 打桩（jsdom 无布局）。snowflake 用
 * ms=(id>>22)+1288834974657 反解真实 X ID 形态。
 */
const fs=require('node:fs');
const path=require('node:path');
const assert=require('node:assert/strict');
const {JSDOM}=require(path.join(__dirname,'harness-env','node_modules','jsdom'));

const ROOT=path.resolve(__dirname,'..','browser-extension');
const read=f=>fs.readFileSync(path.join(ROOT,f),'utf8');
function slice(file,startRe,endRe){
  const src=read(file);
  const s=src.search(startRe);
  assert.ok(s>=0,file+' start marker missing: '+startRe);
  const rest=src.slice(s);
  const e=rest.search(endRe);
  assert.ok(e>0,file+' end marker missing after start: '+endRe);
  return rest.slice(0,e);
}
const SRC={
  articles:slice('articles.js',/function page\(input\) \{/,/function expected\(packet\) \{/),
  shell:slice('article-shell.js',/function page\(action,url,identitySrc(?:,identityProof)?\)\{/,/async function execute\(packet,check,stops\)\{/),
  quote:slice('article-quote.js',/function page\(action,url,text,identitySrc,identityProof,postUrl\)\{/,/async function run\(\{postUrl,text(?:,readOnly)?\}/),
  inspect:slice('background.js',/async function inspect\(phase, expected\) \{/,/const bytesOf=/),
};
for(const [k,v] of Object.entries(SRC))assert.ok(v.length>500,k+' slice too small: '+v.length);

/* ---------- jsdom 引导 ---------- */
const BLOCK=new Set(['ADDRESS','ARTICLE','ASIDE','BLOCKQUOTE','BODY','DD','DETAILS','DIALOG','DIV','DL','DT',
  'FIELDSET','FIGCAPTION','FIGURE','FOOTER','FORM','H1','H2','H3','H4','H5','H6','HEADER','HGROUP','HR','HTML',
  'LI','MAIN','NAV','OL','P','PRE','SECTION','SUMMARY','TABLE','TBODY','TD','TFOOT','TH','THEAD','TR','UL']);
const RECT={x:0,y:0,width:8,height:8,top:0,left:0,right:8,bottom:8,toJSON(){return{};}};
function boot(html,url,opts={}){
  const dom=new JSDOM('<!doctype html><html><body>'+html+'</body></html>',
    {url:url||'https://x.com/',pretendToBeVisual:true,runScripts:'dangerously'});
  const w=dom.window;
  const gcs=el=>{try{return w.getComputedStyle(el);}catch(e){return {display:'',visibility:'visible'};}};
  if(!w.HTMLElement.prototype.hasOwnProperty('innerText')||true){
    Object.defineProperty(w.HTMLElement.prototype,'innerText',{
      configurable:true,
      get(){
        const out=[];
        const rec=n=>{
          if(n.nodeType===3){out.push(n.nodeValue);return;}
          if(n.nodeType!==1)return;
          const tag=n.tagName;
          if(tag==='BR'){out.push('\n');return;}
          if(n.hasAttribute&&(n.hasAttribute('hidden')||n.hasAttribute('inert')||
             n.getAttribute('aria-hidden')==='true'))return;
          const cs=gcs(n);
          if(cs.display==='none'||cs.visibility==='hidden'||cs.visibility==='collapse')return;
          const block=BLOCK.has(tag);
          if(block)out.push('\n');
          for(const c of n.childNodes)rec(c);
          if(block)out.push('\n');
        };
        rec(this);
        return out.join('')
          .replace(/\r/g,'')
          .replace(/[ \t]+\n/g,'\n').replace(/\n[ \t]+/g,'\n')
          .replace(/\n{3,}/g,'\n\n')
          .replace(/^\n+/,'').replace(/\n+$/,'');
      }
    });
  }
  try{Object.defineProperty(w.document,'readyState',{configurable:true,get(){return 'complete';}});}catch(e){}
  w.Element.prototype.getClientRects=function(){return [RECT];};
  w.Element.prototype.getBoundingClientRect=function(){return RECT;};
  if(opts.offsetParent)Object.defineProperty(w.HTMLElement.prototype,'offsetParent',{configurable:true,get(){return {};}});
  if(opts.imgLoaded){
    Object.defineProperty(w.HTMLImageElement.prototype,'complete',{configurable:true,get(){return true;}});
    Object.defineProperty(w.HTMLImageElement.prototype,'naturalWidth',{configurable:true,get(){return 100;}});
    Object.defineProperty(w.HTMLImageElement.prototype,'naturalHeight',{configurable:true,get(){return 100;}});
  }
  return {dom,w,document:w.document};
}
// jsdom eval 返回的对象带 jsdom realm 原型，assert.deepEqual(strict) 跨 realm
// 判「not reference-equal」。断言意图是值相等——plain-object 结果 JSON 往返归一。
const call=(w,src,...args)=>{const r=w.eval('('+src+')')(...args);
  if(r&&typeof r==='object'){
    if(typeof r.then==='function')return r;
    return JSON.parse(JSON.stringify(r));
  }
  return r;};

/* ---------- 夹具常量 ---------- */
const ORIGIN='https://x.com';
const ACCOUNT='@ymtuanlive';
const PROFILE=ORIGIN+'/ymtuanlive';
const EPOCH=1288834974657n;
const snowflake=ms=>String(((BigInt(ms)-EPOCH)<<22n)|1n);
const NOW=Date.now();
const POST_MS=NOW-5*60*1000;          // 5 分钟前发布
const INTENT_MS=NOW-10*60*1000;       // 10 分钟前意图
const INTENT=new Date(INTENT_MS).toISOString();
const LATEST=new Date(NOW+60*1000).toISOString();
const SID=snowflake(POST_MS);
const PERMALINK=PROFILE+'/status/'+SID;
const SID2=snowflake(POST_MS-60*1000);
const PERMALINK2=PROFILE+'/status/'+SID2;
const BODY='第一行正文内容\n\n第二行补充说明';
const TITLE='测试长文标题';
const QUOTE_TEXT='引用原文的关键句子内容';
const IDENTITY='function(account,url){return {verdict:"confirmed",display_name:"羊毛团",portrait:null}}';
const IDENTITY_UNCERTAIN='function(account,url){return {verdict:"uncertain"}}';
const IDENTITY_WRONG='function(account,url){return {verdict:"wrong",wrong_handle:"@other"}}';

const EXP_BASE={origin:ORIGIN,account:ACCOUNT,composePath:'/compose/articles',identity_src:IDENTITY,nonce:'n1'};

/* ---------- 新版 testid-free 时间线行（job46 实证形态） ---------- */
// header 叶（名+@handle+相对时间）与正文叶互为兄弟；status 锚承载 snowflake。
const tlRow=(permalink,body,handle='@ymtuanlive',profile=PROFILE)=>`
 <div><a href="${profile}"><div>羊毛团</div></a><div>${handle}</div><div>3小时</div></div>
 <div><div>${body.replace(/\n/g,'<br>')}</div></div>
 <a href="${permalink}"><div>3小时</div></a>`;
const tlSplitRow=(permalink,body,handle='@ymtuanlive',profile=PROFILE)=>{
  const parts=body.split('\n\n');
  return `
 <div><a href="${profile}"><div>羊毛团</div></a><div>${handle}</div><div>3小时</div></div>
 <div lang="zh">${parts.map((part,i)=>`${i?'<br><br>':''}<span>${part}</span>`).join('')}</div>
 <a href="${permalink}"><div>3小时</div></a>`;
};
const TL_NEW=`<main><article>${tlRow(PERMALINK,BODY)}</article></main>`;
const TL_NEW_TWO=`<main><article>${tlRow(PERMALINK,BODY)}</article><article>${tlRow(PERMALINK,BODY)}</article></main>`;
// legacy 并联：testid 组全套 + time[datetime] 在 status 锚内
const TL_LEGACY=`<main><div data-testid="primaryColumn"><article data-testid="tweet">
 <div data-testid="User-Name"><a href="${PROFILE}">羊毛团</a><span>@ymtuanlive</span></div>
 <div data-testid="tweetText">${BODY.replace(/\n/g,'<br>')}</div>
 <a href="${PERMALINK}"><time datetime="${new Date(POST_MS).toISOString()}">3小时</time></a>
</article></div></main>`;

let pass=0,fail=0;
const failures=[];
function t(name,fn){
  try{fn();pass++;console.log('  ok  '+name);}
  catch(e){fail++;failures.push(name+': '+(e&&e.message||e));console.log('  FAIL '+name+' :: '+(e&&e.message||e));}
}
async function ta(name,fn){
  try{await fn();pass++;console.log('  ok  '+name);}
  catch(e){fail++;failures.push(name+': '+(e&&e.message||e));console.log('  FAIL '+name+' :: '+(e&&e.message||e));}
}

(async()=>{
/* ================= articles.js page() ================= */
console.log('articles.js page()');
{
  const url=PROFILE;
  const input={scene:'profile',url,account:ACCOUNT,operation:'op-prof',identity_src:IDENTITY,
    material:{title:TITLE},lookup:{intent_at:INTENT,window_end:LATEST}};
  // 新版：无 time 元素，snowflake status 锚 + 行级标题命中
  const row=`<article>
    <div><a href="${PROFILE}"><span>羊毛团</span></a><span>@ymtuanlive</span><span>3小时</span></div>
    <div><div>${TITLE}<br>正文第一段内容</div></div>
    <a role="link" href="${PERMALINK}"><span>3小时</span></a></article>`;
  t('profile/new-dom snowflake+line-title → profile_candidate',()=>{
    const {w}=boot(`<main>${row}</main>`,url);
    const r=call(w,SRC.articles,input);
    assert.equal(r.status,'profile_candidate');
    assert.equal(r.candidate.url,PERMALINK);
  });
  // legacy：time[datetime] 在 status 锚内，datetime 与 snowflake 一致
  t('profile/legacy time[datetime] → profile_candidate',()=>{
    const rowL=`<article data-testid="tweet">
      <div data-testid="User-Name"><a href="${PROFILE}">羊毛团</a><span>@ymtuanlive</span></div>
      <div data-testid="tweetText"><span>${TITLE}</span><br>正文</div>
      <a role="link" href="${PERMALINK}"><time datetime="${new Date(POST_MS).toISOString()}">3小时</time></a></article>`;
    const {w}=boot(`<main>${rowL}</main>`,url);
    const r=call(w,SRC.articles,input);
    assert.equal(r.status,'profile_candidate');
    assert.equal(r.candidate.url,PERMALINK);
  });
  // 降级：identity uncertain → account_unconfirmed（不判死形态）
  t('profile/identity uncertain → account_unconfirmed',()=>{
    const {w}=boot(`<main>${row}</main>`,url);
    const r=call(w,SRC.articles,{...input,identity_src:IDENTITY_UNCERTAIN});
    assert.equal(r.status,'account_unconfirmed');
  });
  // 多候选：两条都命中 → profile_match_ambiguous（存疑不终态语义=明确上报）
  t('profile/two matching rows → profile_match_ambiguous',()=>{
    const {w}=boot(`<main>${row}${row.replace(PERMALINK,PERMALINK2)}</main>`,url);
    const r=call(w,SRC.articles,input);
    assert.equal(r.status,'profile_match_ambiguous');
  });
}
{
  // 编辑器族：新 DOM contenteditable+data-block/DraftEditor 签名
  const edUrl='https://x.com/compose/articles/edit/'+snowflake(NOW-86400000);
  const mk=input=>({url:edUrl,account:ACCOUNT,operation:'op-ed',identity_src:IDENTITY,...input});
  t('editor/new-dom DraftEditor+spare title → 不报 editor_controls_unconfirmed',()=>{
    const html=`<main>
      <div contenteditable="true" class="DraftEditor">
        <div data-block="true">第一段正文</div><div data-block="true">第二段正文</div>
      </div>
      <div contenteditable="true" aria-label="标题">旧标题文本</div></main>`;
    const {w}=boot(html,edUrl);
    const r=call(w,SRC.articles,mk({}));
    assert.notEqual(r.status,'editor_controls_unconfirmed','editor/title 锚应解析成功: '+JSON.stringify(r).slice(0,200));
  });
  t('editor/legacy textarea title + single ce → 不报 editor_controls_unconfirmed',()=>{
    const html=`<main>
      <div contenteditable="true" class="public-DraftEditor-content"><div data-block="true">正文</div></div>
      <textarea placeholder="Add title">标题</textarea></main>`;
    const {w}=boot(html,edUrl);
    const r=call(w,SRC.articles,mk({}));
    assert.notEqual(r.status,'editor_controls_unconfirmed','editor/title 锚应解析成功: '+JSON.stringify(r).slice(0,200));
  });
  // 写入路径三形态：双 contenteditable 无 Draft 签名 → exactly-1 门判存疑
  t('editor/two bare contenteditables → editor_controls_unconfirmed（不动作）',()=>{
    const html=`<main>
      <div contenteditable="true"><div>甲</div></div>
      <div contenteditable="true"><div>乙</div></div></main>`;
    const {w}=boot(html,edUrl);
    const r=call(w,SRC.articles,mk({}));
    assert.equal(r.status,'editor_controls_unconfirmed');
  });
  // crop_cover：新 DOM role=dialog+Apply 文本+data: 预览图（写入 exactly-1）
  const cropUrl='https://x.com/compose/articles/edit/'+snowflake(NOW-3600000);
  const cropInput=extra=>({action:'crop_cover',url:cropUrl,account:ACCOUNT,operation:'op-crop',identity_src:IDENTITY,...extra});
  const cropMarker=w=>w.eval('globalThis.ymtArticleAction={kind:"cover",stage:"input_sent",operation:"op-crop",url:"'+cropUrl+'"}');
  t('crop_cover/new-dom Apply+data img → dispatched',()=>{
    const html=`<div role="dialog"><h2>裁剪封面</h2><img src="data:image/png;base64,AAA"><button>Apply</button></div>`;
    const {w}=boot(html,cropUrl,{imgLoaded:true});
    cropMarker(w);
    const r=call(w,SRC.articles,cropInput({}));
    assert.equal(r.status,'dispatched');
  });
  t('crop_cover/two Apply candidates → crop_unconfirmed（不盲点）',()=>{
    const html=`<div role="dialog"><img src="data:image/png;base64,AAA"><button>Apply</button><button>Apply</button></div>`;
    const {w}=boot(html,cropUrl,{imgLoaded:true});
    cropMarker(w);
    const r=call(w,SRC.articles,cropInput({}));
    assert.equal(r.status,'crop_unconfirmed');
  });
  t('crop_cover/legacy testid → dispatched（并联兼容）',()=>{
    const html=`<div data-testid="sheetDialog"><img src="data:image/png;base64,AAA"><button data-testid="applyButton">Apply</button></div>`;
    const {w}=boot(html,cropUrl,{imgLoaded:true});
    cropMarker(w);
    const r=call(w,SRC.articles,cropInput({}));
    assert.equal(r.status,'dispatched');
  });
  t('crop_cover/未持有 input_sent → crop_not_owned（不动作）',()=>{
    const html=`<div role="dialog"><img src="data:image/png;base64,AAA"><button>Apply</button></div>`;
    const {w}=boot(html,cropUrl,{imgLoaded:true});
    const r=call(w,SRC.articles,cropInput({}));
    assert.equal(r.status,'crop_not_owned');
  });
}

/* ================= article-shell.js page() ================= */
console.log('article-shell.js page()');
{
  const home='https://x.com/home';
  t('shell/create/new-dom Create link → true',()=>{
    const {w}=boot(`<main><a href="/compose/articles/new">Create</a></main>`,home);
    const r=call(w,SRC.shell,'create',home,IDENTITY);
    assert.equal(r.clicked,true);
    assert.equal(r.via,'main_label');
    assert.equal(r.target.label,'Create');
  });
  t('shell/create/two candidates → false（不动作）',()=>{
    const {w}=boot(`<main><a href="/a">Create</a><a href="/b">New article</a></main>`,home);
    assert.equal(call(w,SRC.shell,'create',home,IDENTITY).clicked,false);
  });
  t('shell/create/legacy empty_state → true（并联兼容）',()=>{
    const {w}=boot(`<main><a data-testid="empty_state_button_text" href="/compose/articles">Create</a></main>`,home);
    const r=call(w,SRC.shell,'create',home,IDENTITY);
    assert.equal(r.clicked,true);
    assert.equal(r.via,'empty_state');
  });
  t('shell/create/nav self-link and same-page compose link stay inert',()=>{
    const {w}=boot(`<nav><a id=navself href="/compose/articles">文章</a></nav><main><a id=mainself href="/compose/articles">文章</a></main>`,home);
    let clicks=0;
    w.document.querySelector('#navself').addEventListener('click',()=>clicks++);
    w.document.querySelector('#mainself').addEventListener('click',()=>clicks++);
    const scan=call(w,SRC.shell,'create_scan',home,IDENTITY);
    assert.equal(scan.control,false);
    assert.equal(scan.counts.nav_self,1);
    const r=call(w,SRC.shell,'create',home,IDENTITY);
    assert.equal(r.clicked,false);
    assert.equal(clicks,0);
  });
  t('shell/create/nav self-link never shadows a unique main write control',()=>{
    const {w}=boot(`<nav><a href="/compose/articles">文章</a></nav><main><button>撰写</button></main>`,home);
    let navClicks=0;
    w.document.querySelector('nav a').addEventListener('click',()=>navClicks++);
    const r=call(w,SRC.shell,'create',home,IDENTITY);
    assert.equal(r.clicked,true);
    assert.equal(r.via,'main_label');
    assert.equal(navClicks,0);
  });
  t('shell/create/wrong account → throw（不动作）',()=>{
    const {w}=boot(`<main><a href="/compose/articles/new">Create</a></main>`,home);
    assert.throws(()=>call(w,SRC.shell,'create',home,IDENTITY_WRONG));
  });
  t('shell/create_scan/reports sorted draft ids and the unique create control',()=>{
    const older=snowflake(NOW-7200000),newer=snowflake(NOW-3600000);
    const html=`<main><a href="/compose/articles/edit/${newer}/">draft newer</a><a href="/compose/articles/edit/${older}">draft older</a><button>撰写</button></main>`;
    const {w}=boot(html,home);
    const r=call(w,SRC.shell,'create_scan',home,IDENTITY);
    assert.deepEqual(r.ids,[older,newer].sort());
    assert.equal(r.control,true);
    assert.equal(r.via,'main_label');
    assert.equal(r.busy,false);
  });
  t('shell/create_scan/ambiguous create controls stay inert',()=>{
    const {w}=boot(`<main><button>撰写</button><button>Create</button></main>`,home);
    const r=call(w,SRC.shell,'create_scan',home,IDENTITY);
    assert.equal(r.control,false);
    assert.equal(call(w,SRC.shell,'create',home,IDENTITY).clicked,false);
  });
  const postUrl=PERMALINK;
  t('shell/cover/new-dom article+h1+media img → confirmed',()=>{
    const html=`<main><article><img src="https://pbs.twimg.com/media/ABC123/x.jpg"><h1>${TITLE}</h1><p>body</p></article></main>`;
    const {w}=boot(html,postUrl);
    const r=call(w,SRC.shell,'cover',postUrl,IDENTITY);
    assert.equal(r.confirmed,true);assert.equal(r.readView,true);
  });
  t('shell/cover/legacy testid → confirmed（并联兼容）',()=>{
    const html=`<div data-testid="twitterArticleReadView"><img src="https://pbs.twimg.com/media/ABC123/x.jpg"><h2 data-testid="twitter-article-title">T</h2></div>`;
    const {w}=boot(html,postUrl);
    const r=call(w,SRC.shell,'cover',postUrl,IDENTITY);
    assert.equal(r.confirmed,true);
  });
  t('shell/confirm/dialog+发布 button → true（写入 exactly-1）',()=>{
    const {w}=boot(`<div role="dialog"><button>发布</button></div>`,postUrl,{offsetParent:true});
    assert.equal(call(w,SRC.shell,'confirm',postUrl,IDENTITY),true);
  });
  t('shell/confirm/two 发布 buttons → explicit error（不盲点）',()=>{
    const {w}=boot(`<div role="dialog"><button>发布</button><button>发布</button></div>`,postUrl,{offsetParent:true});
    const denied=call(w,SRC.shell,'confirm',postUrl,IDENTITY);
    assert.equal(denied.ok,false);
    assert.equal(denied.error,'publish_control_not_unique');
  });
}

/* ================= article-quote.js page() ================= */
console.log('article-quote.js page()');
{
  const quotesUrl=PERMALINK+'/quotes';
  const quoteRow=extra=>`<article>
    <div><a href="${PROFILE}"><span>羊毛团</span></a><span>@ymtuanlive</span><span>2小时</span></div>
    <div><div>${QUOTE_TEXT}</div></div>
    <a role="link" href="${PERMALINK2}"><span>2小时</span></a>${extra||''}</article>`;
  t('quote/scan/new-dom → {url:引用帖链接}',()=>{
    const {w}=boot(`<main>${quoteRow()}</main>`,quotesUrl);
    const r=call(w,SRC.quote,'scan',quotesUrl,QUOTE_TEXT,IDENTITY);
    assert.deepEqual(r,{url:PERMALINK2});
  });
  t('quote/scan/legacy tweetText+time → {url}',()=>{
    const row=`<article data-testid="tweet">
      <div data-testid="User-Name"><a href="${PROFILE}">羊毛团</a></div>
      <div data-testid="tweetText">${QUOTE_TEXT}</div>
      <a role="link" href="${PERMALINK2}"><time datetime="${new Date(POST_MS-60000).toISOString()}"></time></a></article>`;
    const {w}=boot(`<main>${row}</main>`,quotesUrl);
    const r=call(w,SRC.quote,'scan',quotesUrl,QUOTE_TEXT,IDENTITY);
    assert.deepEqual(r,{url:PERMALINK2});
  });
  // 语义钉死：quote_text_ambiguous 只在「前缀命中但全文不等」时抛——
  // 前缀不相干的文本根本不进比对（返回 null=未找到，走重试不终态）。
  t('quote/scan/前缀命中但全文不符 → quote_text_ambiguous（不动作）',()=>{
    const {w}=boot(`<main>${quoteRow()}</main>`,quotesUrl);
    assert.throws(()=>call(w,SRC.quote,'scan',quotesUrl,'引用原文的关键句子',IDENTITY),/quote_text_ambiguous/);
  });
  t('quote/scan/全文不相干 → null（未找到走重试）',()=>{
    const {w}=boot(`<main>${quoteRow()}</main>`,quotesUrl);
    assert.equal(call(w,SRC.quote,'scan',quotesUrl,'完全不同的文本内容哦',IDENTITY),null);
  });
  t('quote/menu/new-dom Repost aria → true（写入 exactly-1）',()=>{
    const row=`<article>
      <div><a href="${PROFILE}">羊毛团</a> @ymtuanlive</div>
      <a href="${PERMALINK}"><time datetime="${new Date(POST_MS).toISOString()}"></time></a>
      <button aria-label="Repost">🔁</button></article>`;
    const {w}=boot(`<main>${row}</main>`,PERMALINK);
    assert.equal(call(w,SRC.quote,'menu',PERMALINK,'',IDENTITY),true);
  });
  t('quote/menu/two repost candidates → diagnostic, no clicks',()=>{
    const row=`<article>
      <div><a href="${PROFILE}">羊毛团</a> @ymtuanlive</div>
      <a href="${PERMALINK}"><time datetime="${new Date(POST_MS).toISOString()}"></time></a>
      <button aria-label="Repost">🔁</button><button aria-label="Repost">🔁</button></article>`;
    const {w}=boot(`<main>${row}</main>`,PERMALINK);
    let clicks=0;
    w.document.querySelectorAll("article button").forEach(button=>button.addEventListener("click",()=>clicks++));
    const r=call(w,SRC.quote,'menu',PERMALINK,'',IDENTITY);
    assert.equal(clicks,0);
    assert.equal(r?.diag?.reason,"repost_control_not_found");
  });
  t('quote/submit/dialog+data-block+回复 → true（写入 exactly-1）',()=>{
    const html=`<div role="dialog"><div contenteditable="true"><div data-block="true">${QUOTE_TEXT}</div></div><button>回复</button></div>`;
    const {w}=boot(html,'https://x.com/compose/post');
    assert.equal(call(w,SRC.quote,'submit','https://x.com/compose/post',QUOTE_TEXT,IDENTITY),true);
  });
  t('quote/submit/two 回复 buttons → pending button（不动作）',()=>{
    const html=`<div role="dialog"><div contenteditable="true"><div data-block="true">${QUOTE_TEXT}</div></div><button>回复</button><button>回复</button></div>`;
    const {w}=boot(html,'https://x.com/compose/post');
    const r=call(w,SRC.quote,'submit','https://x.com/compose/post',QUOTE_TEXT,IDENTITY);
    assert.deepEqual(r,{pending:'button'});
  });
  t('quote/closed/无 dialog → true',()=>{
    const {w}=boot(`<main><p>nothing</p></main>`,quotesUrl);
    assert.equal(call(w,SRC.quote,'closed',quotesUrl,QUOTE_TEXT,IDENTITY),true);
  });
}

/* ================= background-sw-r78.js inspect() ================= */
console.log('background-sw-r78.js inspect()');
{
  const home='https://x.com/home';
  const exp=ph=>({...EXP_BASE,startURL:home,...ph});
  // identity：stub confirmed
  await ta('sw/identity/confirmed → proofReady',async()=>{
    const {w}=boot(`<main><p>home</p></main>`,home);
    const r=await call(w,SRC.inspect,'identity',exp({}));
    assert.equal(r.proofReady,true);
  });
  // open_native 新版：a[href] composePath 精确匹配
  await ta('sw/open_native/new-dom compose link → opened',async()=>{
    const html=`<nav><a href="/compose/articles">文章</a><a href="/home">首页</a></nav><main><p>tl</p></main>`;
    const {w}=boot(html,home);
    const r=await call(w,SRC.inspect,'open_native',exp({}));
    assert.equal(r.opened,true);
  });
  await ta('sw/open_native/two compose anchors → native_compose_unconfirmed（不盲点）',async()=>{
    const html=`<nav><a href="/compose/articles">文章</a><a href="/compose/articles">写文章</a></nav>`;
    const {w}=boot(html,home);
    const r=await call(w,SRC.inspect,'open_native',exp({}));
    assert.equal(r.reason,'native_compose_unconfirmed');
  });
  await ta('sw/open_native/identity uncertain → home_account_unconfirmed',async()=>{
    const html=`<nav><a href="/compose/articles">文章</a></nav>`;
    const {w}=boot(html,home);
    const r=await call(w,SRC.inspect,'open_native',{...exp({}),identity_src:IDENTITY_UNCERTAIN});
    assert.equal(r.reason,'home_account_unconfirmed');
  });
  // hint：role=status toast 内 status 锚
  await ta('sw/hint/new-dom role=status → permalink',async()=>{
    const html=`<div role="status"><a href="${PERMALINK}">3小时</a></div>`;
    const {w}=boot(html,PROFILE);
    const r=await call(w,SRC.inspect,'hint',exp({}));
    assert.equal(r.permalink,PERMALINK);
  });
  await ta('sw/hint/legacy toast testid → permalink（并联兼容）',async()=>{
    const html=`<div data-testid="toast"><a href="${PERMALINK}">3小时</a></div>`;
    const {w}=boot(html,PROFILE);
    const r=await call(w,SRC.inspect,'hint',exp({}));
    assert.equal(r.permalink,PERMALINK);
  });
  // delete 四段式
  const delRow=(permalink,extra='')=>`<article>
    <div><a href="${PROFILE}">羊毛团</a><span>@ymtuanlive</span></div>
    <div>帖子正文内容</div>
    <a href="${permalink}"><span>3小时</span></a>
    <button aria-label="More">⋯</button>${extra}</article>`;
  const delExp=ph=>({origin:ORIGIN,account:ACCOUNT,permalink:PERMALINK,...ph});
  await ta('sw/delete_open/new-dom More caret → clicked',async()=>{
    const {w}=boot(`<main>${delRow(PERMALINK)}</main>`,PERMALINK);
    const r=await call(w,SRC.inspect,'delete_open',delExp({}));
    assert.equal(r.delete_open_clicked,true);
  });
  await ta('sw/delete_open/two carets → unconfirmed（不盲点）',async()=>{
    const row=delRow(PERMALINK).replace('</article>','<button aria-label="More options">⋯</button></article>');
    const {w}=boot(`<main>${row}</main>`,PERMALINK);
    const r=await call(w,SRC.inspect,'delete_open',delExp({}));
    assert.equal(r.reason,'delete_caret_unconfirmed');
  });
  await ta('sw/delete_pick/menuitem 删除 → clicked',async()=>{
    const menu=`<div role="menu"><div role="menuitem">删除</div><div role="menuitem">静音</div></div>`;
    const {w}=boot(`<main>${delRow(PERMALINK)}</main>${menu}`,PERMALINK);
    const r=await call(w,SRC.inspect,'delete_pick',delExp({}));
    assert.equal(r.delete_pick_clicked,true);
  });
  await ta('sw/delete_pick/two 删除 items → unconfirmed（不盲点）',async()=>{
    const menu=`<div role="menu"><div role="menuitem">删除</div><div role="menuitem">删除</div></div>`;
    const {w}=boot(`<main>${delRow(PERMALINK)}</main>${menu}`,PERMALINK);
    const r=await call(w,SRC.inspect,'delete_pick',delExp({}));
    assert.equal(r.reason,'delete_menu_item_unconfirmed');
  });
  await ta('sw/delete_confirm/alertdialog+删除 → clicked',async()=>{
    const dlg=`<div role="alertdialog"><div>删除帖子？</div><button>取消</button><button>删除</button></div>`;
    const {w}=boot(`<main>${delRow(PERMALINK)}</main>${dlg}`,PERMALINK);
    const r=await call(w,SRC.inspect,'delete_confirm',delExp({}));
    assert.equal(r.delete_confirm_clicked,true);
  });
  await ta('sw/delete_confirm/two 删除 buttons → unconfirmed（不盲点）',async()=>{
    const dlg=`<div role="alertdialog"><div>删除帖子？</div><button>删除</button><button>删除</button></div>`;
    const {w}=boot(`<main>${delRow(PERMALINK)}</main>${dlg}`,PERMALINK);
    const r=await call(w,SRC.inspect,'delete_confirm',delExp({}));
    assert.equal(r.reason,'delete_confirm_unconfirmed');
  });
  await ta('sw/delete_verify/行消失 → deleted',async()=>{
    const {w}=boot(`<main><article><div>别的帖</div></article></main>`,PERMALINK);
    const r=await call(w,SRC.inspect,'delete_verify',delExp({}));
    assert.equal(r.deleted,true);
  });
  await ta('sw/delete_verify/行仍在 → tweet_still_present',async()=>{
    const {w}=boot(`<main>${delRow(PERMALINK)}</main>`,PERMALINK);
    const r=await call(w,SRC.inspect,'delete_verify',delExp({}));
    assert.equal(r.deleted,false);assert.equal(r.reason,'tweet_still_present');
  });
  await ta('sw/delete_target_missing/无目标行 → delete_target_missing',async()=>{
    const {w}=boot(`<main><article><div>别的帖</div><a href="${PERMALINK2}">t</a></article></main>`,PERMALINK);
    const r=await call(w,SRC.inspect,'delete_open',delExp({}));
    assert.equal(r.reason,'delete_target_missing');
  });
  // public 核验扫描（direct）
  const pubExp=extra=>({origin:ORIGIN,account:ACCOUNT,permalink:PERMALINK,body:BODY,
    intentAt:INTENT,latestAt:LATEST,daily:false,expectsImage:false,identity_src:IDENTITY,...extra});
  await ta('sw/public/new-dom snowflake → 帖回执',async()=>{
    const {w}=boot(`<main>${`<article>${tlRow(PERMALINK,BODY)}</article>`}</main>`,PERMALINK);
    const r=await call(w,SRC.inspect,'public',pubExp({}));
    assert.equal(r.permalink,PERMALINK);
    assert.equal(r.body,BODY);
    assert.equal(r.media_verified,true);
    assert.equal(r.body_readback,'rendered_exact');
  });
  await ta('sw/public/新DOM lang 容器分段正文 → 帖回执',async()=>{
    const {w}=boot(`<main><article>${tlSplitRow(PERMALINK,BODY)}</article></main>`,PERMALINK);
    const r=await call(w,SRC.inspect,'public',pubExp({}));
    assert.equal(r.permalink,PERMALINK);
    assert.equal(r.body,BODY);
    assert.equal(r.media_verified,true);
  });
  await ta('sw/public/legacy testid+time → 帖回执（并联兼容）',async()=>{
    const {w}=boot(TL_LEGACY,PERMALINK);
    const r=await call(w,SRC.inspect,'public',pubExp({}));
    assert.equal(r.permalink,PERMALINK);
    assert.equal(r.media_verified,true);
  });
  await ta('sw/public/两条同文 → original_post_not_verified（不误判）',async()=>{
    const {w}=boot(`<main><article>${tlRow(PERMALINK,BODY)}</article><article>${tlRow(PERMALINK,BODY)}</article></main>`,PERMALINK);
    const r=await call(w,SRC.inspect,'public',pubExp({}));
    assert.equal(r.reason,'original_post_not_verified');
  });
  await ta('sw/public/正文不符 → original_body_mismatch 诊断',async()=>{
    const {w}=boot(`<main><article>${tlRow(PERMALINK,'完全不同的正文内容')}</article></main>`,PERMALINK);
    const r=await call(w,SRC.inspect,'public',pubExp({}));
    assert.equal(r.reason,'original_body_mismatch');
  });
  await ta('sw/public/缺 status 锚 → not_verified（存疑重试）',async()=>{
    const row=`<article><div><a href="${PROFILE}">羊毛团</a><span>@ymtuanlive</span></div><div><div>${BODY.replace(/\n/g,'<br>')}</div></div></article>`;
    const {w}=boot(`<main>${row}</main>`,PERMALINK);
    const r=await call(w,SRC.inspect,'public',pubExp({}));
    assert.equal(r.reason,'original_post_not_verified');
  });
  // published_profile（非 direct）
  const profExp=extra=>({origin:ORIGIN,account:ACCOUNT,body:BODY,intentAt:INTENT,latestAt:LATEST,
    daily:false,expectsImage:false,identity_src:IDENTITY,...extra});
  await ta('sw/published_profile/主页新 DOM → candidate_url',async()=>{
    const other=`<article><div><a href="https://x.com/other">别人</a><span>@other</span></div><div><div>别人的帖</div></div><a href="https://x.com/other/status/${SID2}">t</a></article>`;
    const {w}=boot(`<main>${`<article>${tlRow(PERMALINK,BODY)}</article>`}${other}</main>`,PROFILE);
    const r=await call(w,SRC.inspect,'published_profile',profExp({}));
    assert.equal(r.candidate_url,PERMALINK);
  });
  await ta('sw/published_profile/主页 lang 容器分段正文 → candidate_url',async()=>{
    const {w}=boot(`<main><article>${tlSplitRow(PERMALINK,BODY)}</article></main>`,PROFILE);
    const r=await call(w,SRC.inspect,'published_profile',profExp({}));
    assert.equal(r.candidate_url,PERMALINK);
  });
  await ta('sw/published_profile/截断前缀+显示更多 → candidate_url',async()=>{
    const longBody='第一段用于回读核验的长正文内容，需要超过时间线截断阈值。第二段继续补足长度，直到完整正文结尾，并带公布后补充说明。';
    const prefix=longBody.slice(0,54);
    const row=`
      <div><a href="${PROFILE}"><div>羊毛团</div></a><div>@ymtuanlive</div><div>3小时</div></div>
      <div lang="zh"><span>${prefix.slice(0,27)}</span><span>${prefix.slice(27)}</span><a href="${PERMALINK}"><span>显示更多</span></a></div>
      <a href="${PERMALINK}"><div>3小时</div></a>`;
    const {w}=boot(`<main><article>${row}</article></main>`,PROFILE);
    const r=await call(w,SRC.inspect,'published_profile',profExp({body:longBody}));
    assert.equal(r.candidate_url,PERMALINK);
  });
  await ta('sw/published_profile/无匹配 → profile_post_not_verified',async()=>{
    const {w}=boot(`<main><article><div><a href="${PROFILE}">羊毛团</a><span>@ymtuanlive</span></div><div><div>别的正文</div></div><a href="${PERMALINK}">t</a></article></main>`,PROFILE);
    const r=await call(w,SRC.inspect,'published_profile',profExp({}));
    assert.equal(r.reason,'profile_post_not_verified');
  });
}

console.log(`\n${pass} passed, ${fail} failed`);
if(fail){console.log('FAILURES:');for(const f of failures)console.log('  - '+f);process.exit(1);}
})();
