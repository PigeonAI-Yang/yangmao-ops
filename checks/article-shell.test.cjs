const test=require("node:test"),assert=require("node:assert/strict"),vm=require("node:vm");
const fs=require("node:fs"),path=require("node:path");
const draft="https://x.com/compose/articles/edit/1234567890123456789";
const post="https://x.com/ymtuanlive/status/1234567890123456789";
// Exercise the same identity signals the service worker passes to the page.
function identity(href,handles="",links=["https://x.com/ymtuanlive"],dialogs=0){
  class Element{
    getClientRects(){return [{}];}
    closest(){return null;}
    getAttribute(name){return name==="href"?this.href:null;}
    querySelectorAll(){return [];}
  }
  const profileAnchors=links.map(href=>Object.assign(new Element(),{href}));
  // 账号主导航夹具必须带运营静态路由：identity-proof 现在把个人资料页
  // 页签 nav（只含 /target）排除在 nav_profile_href 外，避免扫描对象误作切号。
  const homeAnchor=Object.assign(new Element(),{href:"https://x.com/home"});
  const navAnchors=[homeAnchor,...profileAnchors];
  const nav=Object.assign(new Element(),{querySelectorAll:()=>navAnchors});
  const switcher=Object.assign(new Element(),{innerText:handles});
  const ctx={Element,URL,location:new URL(href),getComputedStyle:()=>({visibility:"visible"}),
    document:{querySelectorAll:q=>q==="nav"?[nav]:q.includes("Profile_Link")?profileAnchors:
      q.includes("AccountSwitcher")?[switcher]:q.includes("alertdialog")?Array.from({length:dialogs},()=>new Element()):[]}};
  vm.runInNewContext(fs.readFileSync(path.join(__dirname,"../browser-extension/identity-proof.js"),"utf8"),ctx);
  return ctx.YangmaoIdentityProof.inPage("@ymtuanlive",href);
}
async function replay({note="# Title\n\none\n\ntwo\n\n![[image.png]]\n\nthree",stop,read=false,truncate=false,partialOnce=false,loseOnImage=false,healOnImage=false,verifyOnly=true,drift=false,quote=false,notReady=false,badProbe=false,dropAt=0,dropAlways=false,stealFocus=false,lateCrop=false,missingCover=false,confirmLost=false,confirmError=null,confirmInjectionError=null,releaseLost=false,publishNav=true,timelineScan=null,netEvents=null,netPending=null,liveCoverRace=0,legacyTarget=false,unstableAim=false,noHit=false,neverClose=false,focusFails=false,createMode="url",transientDialog=false,stuckCrop=false,lingeringCrop=false,flakyControl=false,revertListPaste=false,loseBeforeImage=false,quoteReadOnly=false,quoteExisting=false,postSubmitUrl=null,quoteScanStuck=false,quoteScanAmbiguous=false,quoteCandidate=false,quoteApiHit=false,quoteApiResult=null,quoteDetailDelay=0,quoteStealBeforeScan=false,quoteDomReadbackMiss=false,quoteApiPostSubmitSequence=null,serverRace=false}={}){
  let cropAt=Infinity,applied=false,appliedAt=0,raceLeft=0,transientUntil=0;
  const {material}=await import("../tools/x-article-publish/managed-shell.mjs");
  const packet=material(note,ref=>{
    if(!process.env.ARTICLE_REPLAY_NOTE||note!==fs.readFileSync(process.env.ARTICLE_REPLAY_NOTE,"utf8"))
      return {name:ref,b64:"AQ==",mime:"image/png"};
    const file=path.join(path.dirname(process.env.ARTICLE_REPLAY_NOTE),ref);
    const bytes=fs.readFileSync(file);
    assert.ok(bytes.length>0);
    return {name:path.basename(ref),b64:bytes.toString("base64"),mime:/\.png$/i.test(ref)?"image/png":"image/jpeg"};
  },verifyOnly);
  if(quote)Object.assign(packet,{quote:{postUrl:post,text:"quote"},note:"",verifyOnly:quoteReadOnly===true});
  let now=Date.now(),seq=0,imgs=0,title="",cover=false,checks=0,partialUsed=false,undoCalls=0,undoSnapshot=[],pasteCount=0,heal=null,revertPaste=null,revertUsed=false,lateLoss=null;
  let createdId=null,createNavTicks=0,createInvocations=0,scanInvocations=0,candidateReads=0,quoteStealUsed=false,tabActivations=0,apiPostSubmitCalls=0;
  let serverProbeReads=0,mainDegraded=false;
  const scanActivationStates=[];
  const snowflakeId=ms=>String((BigInt(ms-1288834974657)<<22n)+1n);
  const oldDraftId=draft.split("/").pop();
  const calls=[],texts=[],tabs=new Map(),tabEvents=[],publishTabs=[];
  const visibleTexts=()=>texts.filter(x=>String(x.text||"").trim()).map(x=>({...x}));
  const degradedTexts=()=>visibleTexts().slice(0,Math.max(0,visibleTexts().length-9));
  const raceTextBlocks=id=>!serverRace?texts.length:
    ((id===1&&mainDegraded)||(id===2&&serverProbeReads===0)?degradedTexts().length:texts.length);
  const stops=new Map();
  // 受管窗口焦点夹具：初始 unfocused；windows.update({focused:true}) 是
  // 唯一置位途径。stealFocus 模拟其他车道在文本粘贴间隙抢走 OS 焦点，
  // 只有插图前的重新聚焦能让 pasteImage 看到 focused=true。
  const win={focused:false,calls:[],atImage:null};
  if(read)Object.assign(packet,{readDraft:draft,sourceNote:note,note:"read-only"});
  const ctx=vm.createContext({Date:{now:()=>now,parse:Date.parse},setTimeout:(fn,ms)=>{now+=ms;fn();},URL,
    ...(netEvents?{YangmaoNetLedger:{snapshot:()=>netEvents.slice(),pending:()=>(netPending||[]).slice()}}:{}),
    YangmaoDesktopIdentity:{workWindow:async()=>({id:9,focused:win.focused})},
    chrome:{debugger:{attach:async()=>{},detach:async()=>{},sendCommand:async(target,__,p)=>{
      calls.push(p.type);if(releaseLost&&p.type==="mouseReleased")throw Error("lost response");
      if(postSubmitUrl&&p.type==="mouseReleased"){const t=tabs.get(target.tabId);if(t)t.url=postSubmitUrl;}
    }},tabs:{
      async create({url,windowId}){assert.equal(windowId,9);const t={url,id:++seq,windowId,status:"complete",active:true};
        if(createMode==="homeSlash"&&url==="https://x.com/compose/articles")t.url=url+"/";
        tabEvents.push({event:"create",id:seq,url:t.url});
        tabs.set(seq,t);return t;},
      async update(id,{url,active}){
        const t=tabs.get(id);
        if(typeof url==="string"){
          // liveCoverRace: 发布后导航到 status 页时先挂 pendingUrl，模拟 Chrome 导航未提交。
          if(liveCoverRace>0&&/\/status\/\d+$/.test(url)){t.pendingUrl=url;t.url="https://x.com/ymtuanlive";raceLeft=liveCoverRace;}
          else t.url=url;
        }
        if(active===true){t.active=true;tabActivations++;}
      },
      async get(id){if(stop)stops.set(id,stop);if(!tabs.has(id))throw Error("closed");
        const t=tabs.get(id);
        if(quoteStealBeforeScan&&quote&&id===1&&!quoteStealUsed){
          quoteStealUsed=true;
          t.active=false;
          win.focused=false;
        }
        if(createNavTicks>0&&t.url==="https://x.com/compose/articles"&&--createNavTicks===0)t.url=draft;
        if(t.pendingUrl&&--raceLeft<=0){t.url=t.pendingUrl;delete t.pendingUrl;}
        return t;},
      async remove(id){tabEvents.push({event:"remove",id});assert.ok(tabs.delete(id));},
      async reload(id){tabEvents.push({event:"reload",id});assert.equal(id,2);}
    },windows:{
      async get(id){assert.equal(id,9);return {id,focused:win.focused};},
      async update(id,props){assert.equal(id,9);win.calls.push({...props});
        if(typeof props.focused==="boolean")win.focused=focusFails?false:props.focused;
        return {id,focused:win.focused};},
      async getAll(){return [{id:9,focused:win.focused,tabs:[...tabs.values()]}];}
    },scripting:{async executeScript({target,args=[],func}){
      if(func?.name==="apiQuoteScan"){
        const submitted=calls.includes("submit")||calls.includes("mouseReleased");
        if(quoteApiPostSubmitSequence&&submitted){
          const index=Math.min(apiPostSubmitCalls,quoteApiPostSubmitSequence.length-1);
          apiPostSubmitCalls++;
          return [{result:quoteApiPostSubmitSequence[index]}];
        }
        return [{result:quoteApiResult||(quoteApiHit?{status:"hit",url:post+"1",diag:{target_quotes:1}}:{status:"template_missing"})}];
      }
      const [cmd,arg]=args;
      if(cmd===undefined)return [{result:timelineScan||{posts:[]}}];
      const tab=tabs.get(target.tabId);
      if(["scan","readback","readback_deep"].includes(cmd))
        scanActivationStates.push({cmd,active:tab?.active===true,focused:win.focused===true});
      calls.push(cmd);
      if(cmd==="publish")publishTabs.push(target.tabId);
      switch(cmd){
        case "scan":if(quoteScanAmbiguous)throw Error("quote_ambiguous");return [{result:quoteScanStuck?null:{empty:true}}];
        case "target":{
          if(legacyTarget)return [{result:true}];
          // unstableAim：每次瞄准坐标都漂移（布局/平滑滚动未稳定），绝不允许落点。
          const drift=unstableAim?(calls.filter(c=>c==="target").length%7):0;
          return [{result:{x:30+drift,y:50,w:80,h:30,hit:!noHit}}];
        }
        case "readback":
          if((quoteCandidate||quoteApiHit||quoteApiPostSubmitSequence)&&tab?.url===post+"1"){
            candidateReads++;
            return [{result:candidateReads<=quoteDetailDelay?null:{url:post+"1"}}];
          }
          if(quoteDomReadbackMiss&&(calls.includes("submit")||calls.includes("mouseReleased")))
            return [{result:{diag:{reason:"no_match",articles:4,rows:[],viewports:1}}}];
          return [{result:calls.includes("submit")||calls.includes("mouseReleased")||quoteExisting?{url:post+"1"}:
            quoteReadOnly?{diag:{reason:"no_match",articles:3,rows:[],viewports:2,deep:true}}:null}];
        case "readback_deep":
          if(quoteCandidate)return [{result:{candidate:post+"1",scan:{viewports:1,deep:true}}}];
          return [{result:calls.includes("submit")||calls.includes("mouseReleased")||quoteExisting?{url:post+"1"}:
            quoteReadOnly?{diag:{reason:"no_match",articles:3,rows:[],viewports:2,deep:true}}:null}];
        case "ready":return [{result:notReady?{pending:"button"}:true}];
        case "closed":if(neverClose)return [{result:false}];break;
        case "menu":case "quote":case "paste":case "submit":break;
        case "undo":
          undoCalls++;
          // The simulated editor restores the exact prefix after a partial paste.
          texts.splice(0, texts.length, ...undoSnapshot);
          if(partialOnce) texts.length=0;
          return [{result:{ok:true}}];
        case "ensureTail":{
          // 与 engine appendEmpty 同义：末块已是空文本块则无操作
          if(stealFocus)win.focused=false;
          const last=texts[texts.length-1];
          if(!last||last.text)texts.push({text:"",type:"unstyled"});
          return [{result:{ok:true}}];
        }
        case "create_scan":scanInvocations++;return [{result:{ids:createdId?[createdId]:[],
          control:true,via:flakyControl&&createInvocations?(scanInvocations%2?"mock_a":"mock_b"):"mock",
          counts:{},busy:false,ready:"complete",dialogs:0}}];
        case "create":{
          createInvocations++;
          let clicks=0;
          const button={tagName:"BUTTON",innerText:"",getAttribute:name=>name==="aria-label"?"create":null,closest:()=>null,click:()=>clicks++};
          const runWithDocument=(handles,links,document)=>vm.runInNewContext("("+func.toString()+")('create',location.href,'',proof)",{
            proof:identity(tab.url,handles,links),location:{href:tab.url},document
          });
          const run=(handles,links)=>runWithDocument(handles,links,{
            querySelector:()=>({innerText:handles}),
            querySelectorAll:s=>s.includes("AccountSwitcher")?[{innerText:handles}]:
              s.includes("Profile_Link")?links.map(href=>({href})):s.includes("button")?[button]:[]
          });
          const own="https://x.com/ymtuanlive",other="https://x.com/other";
          assert.equal(run("",[]),false);
          assert.throws(()=>run("@other",[own]),/wrong_account/);
          assert.throws(()=>run("@ymtuanlive",[other]),/wrong_account/);
          assert.throws(()=>run("",[own,other]),/wrong_account/);
          assert.equal(clicks,0);
          const hit=run("",[own]);
          assert.equal(hit.clicked,true);
          assert.equal(hit.via,"aria_create");
          assert.equal(clicks,1);
          const fakeEl=(attrs,text,inNav,clicks)=>({tagName:attrs.href?"A":"BUTTON",innerText:text,
            getAttribute:name=>attrs[name]??null,closest:()=>inNav?{}:null,click:()=>clicks.n++,
            getBoundingClientRect:()=>({x:0,y:0,width:1,height:1}),dispatchEvent:()=>true});
          const docFor=(mainEls,navEls)=>({
            querySelector:()=>null,
            querySelectorAll:sel=>{
              if(sel==='[role="dialog"]')return [];
              if(sel==='button,[role=button]')return [];
              if(sel.startsWith("main button"))return mainEls;
              if(sel.startsWith("main a[href]"))return [...mainEls,...navEls];
              if(sel==="a[href]")return [...mainEls,...navEls];
              return [];
            }
          });
          const navClicks={n:0},mainClicks={n:0},draftClicks={n:0};
          const navSelf=()=>fakeEl({href:"/compose/articles"},"文章",true,navClicks);
          const navOnly=runWithDocument("",[own],docFor([],[navSelf()]));
          assert.equal(navOnly.clicked,false);
          assert.equal(navClicks.n,0);
          const mainWrite=fakeEl({},"撰写",false,mainClicks);
          const mainHit=runWithDocument("",[own],docFor([mainWrite],[navSelf()]));
          assert.equal(mainHit.clicked,true);
          assert.equal(mainHit.via,"main_label");
          assert.equal(mainClicks.n,1);
          assert.equal(navClicks.n,0);
          const oldDraft=fakeEl({href:"/compose/articles/edit/2138532361008717824"},"",false,draftClicks);
          const draftOnly=runWithDocument("",[own],docFor([oldDraft],[navSelf()]));
          assert.equal(draftOnly.clicked,false);
          assert.equal(draftClicks.n,0);
          assert.equal(navClicks.n,0);
          const mainSelf=fakeEl({href:"/compose/articles"},"文章",false,draftClicks);
          const mainSelfOnly=runWithDocument("",[own],docFor([mainSelf],[navSelf()]));
          assert.equal(mainSelfOnly.clicked,false);
          assert.equal(draftClicks.n,0);
          assert.equal(navClicks.n,0);
          if(!(createMode==="swallowed"&&createInvocations===1)){
            if(["url","swallowed","homeSlash"].includes(createMode))tab.url=draft;
            else if(createMode==="slash")tab.url=draft+"/?compose=1";
            else if(createMode==="late")createNavTicks=5;
            else if(createMode==="adopt")createdId=snowflakeId(now+2000);
            else if(createMode==="adopt_old")createdId=oldDraftId;
          }
          return [{result:hit}];
        }
        case "state":{
          // loseBeforeImage：segment5 已经通过 2 秒稳定复核后，才在 segment6
          // 插图前的焦点/state 读取间隙回滚两条 bullet，用来钉住
          // pre_image_text_reverted 与 image_changed_text 的分流。
          if(lateLoss&&target.tabId===1&&imgs===2){
            lateLoss.reads++;
            if(lateLoss.reads===2){
              texts.splice(-2);
              lateLoss=null;
            }
          }
          return [{result:{title,hasCover:cover&&(target.tabId===1||(!missingCover&&(!lateCrop||applied))),
            dialogs:Number((!applied&&now>=cropAt)||now<transientUntil||(applied&&lingeringCrop&&now<appliedAt+1500)),composer:true,draftOk:true,textBlocks:raceTextBlocks(target.tabId),imgs,
            focus:{docHasFocus:true,activeElement:"composer",activeInComposer:true,domSelCollapsed:true,
              domSelInComposer:true,draftHasFocus:true,draftCollapsed:true,draftAnchorKey:"tail",
              draftAnchorOffset:0,lastBlockKey:"tail",lastBlockType:"unstyled",lastBlockLen:0}}}];
        }
        case "setTitle":title=arg;break;
        case "setCover":cover=true;if(lateCrop)cropAt=now+1800;if(stuckCrop)cropAt=now;
          if(transientDialog)transientUntil=now+1200;
          return [{result:{ok:true,via:"image_only"}}];
        case "applyDialog":
          if(stuckCrop)return [{result:{clicked:false,crop:true,isCropDialog:true,dialogs:1,dialogCount:1,cropDialogs:1,appliers:0,buttons:["保存"],dialogTitles:["裁剪封面"]}}];
          if(now<transientUntil)return [{result:{clicked:false,crop:false,isCropDialog:false,dialogs:1,dialogCount:1,cropDialogs:0,appliers:0,buttons:["Learn more"],dialogTitles:["Learn more"]}}];
          applied=true;appliedAt=now;return [{result:{clicked:true,crop:true,isCropDialog:true,dialogs:1,dialogCount:1,cropDialogs:1,appliers:1,buttons:["保存"],dialogTitles:["裁剪封面"]}}];
        case "dialogScan":
          return [{result:{clicked:false,crop:true,isCropDialog:true,dialogs:1,dialogCount:1,cropDialogs:1,appliers:1,buttons:["保存"],dialogTitles:["裁剪封面"]}}];
        case "pasteImage":win.atImage=win.focused;imgs++;
          // loseOnImage=永久改写（必须失败）；healOnImage=前 3 次 texts 读到空、
          // 第 3 次读时恢复原块（模拟 Draft 异步回写后自愈），验证轮询容忍瞬态改写。
          if(loseOnImage)texts.splice(0);
          if(healOnImage){heal={saved:texts.slice(),reads:0};texts.splice(0);}
          break;
        case "pasteHTML":{
          if(stealFocus)win.focused=false;
          const seg=ctx.YangmaoArticleCore.parseNote(note).segments.find(s=>s.html===arg);
          const blocks=seg.texts.map(x=>({text:x.t.replace(/\u200b/g,"").trim(),type:x.type})).filter(x=>x.text);
          const partial=partialOnce&&!partialUsed;
          if(partial)partialUsed=true;
          // dropAt/dropAlways 模拟粘贴零插入：不写块也不更新 undo 快照，
          // 等价于真实编辑器没产生新 undo 级，undo 会吃掉上一层真实编辑。
          const drop=dropAlways||(++pasteCount===dropAt);
          if(drop)break;
          undoSnapshot=texts.slice();
          const inserted=(partial||truncate?blocks.slice(0,1):blocks).map(x=>({...x}));
          const startsWithList=/list-item/.test(inserted[0]?.type||"");
          texts.push(...inserted.map(x=>({text:x.text})));
          if(revertListPaste&&startsWithList&&!revertUsed){
            revertPaste={snapshot:undoSnapshot.map(x=>({...x})),reads:0};
            revertUsed=true;
          }
          if(loseBeforeImage&&startsWithList&&imgs===2)lateLoss={reads:0};
          break;
        }
        // 真实 engine 每次返回新数组；这里必须复制，否则粘贴前后签名永远相等
        case "texts":{
          if(serverRace&&target.tabId===2){
            serverProbeReads++;
            if(serverProbeReads===1){
              mainDegraded=true;
              return [{result:degradedTexts()}];
            }
            return [{result:visibleTexts()}];
          }
          if(serverRace&&target.tabId===1&&mainDegraded)return [{result:degradedTexts()}];
          if(heal){heal.reads++;if(heal.reads>=3){texts.splice(0);texts.push(...heal.saved);heal=null;}}
          // revertListPaste：第一次命中后的下一路读取才回滚到粘贴前快照，
          // 模拟 X/Draft 在 2 秒静置/autosave 窗口里撤销纯 list 片段。
          if(revertPaste){
            revertPaste.reads++;
            if(revertPaste.reads>=2){
              texts.splice(0,texts.length,...revertPaste.snapshot.map(x=>({...x})));
              revertPaste=null;
            }
          }
          return [{result:(badProbe&&target.tabId===2?[]:texts).slice()}];}
        case "confirm":
          if(confirmError)return [{result:{ok:false,error:confirmError}}];
          if(confirmInjectionError)return [{error:{message:confirmInjectionError}}];
          if(publishNav)tab.url=post;if(confirmLost)return [{result:null}];break;
        case "cover":return [{result:{confirmed:true}}];
        case "dialog":case "publish":case "cleanup":break;
        default:throw Error(cmd);
      }
      return [{result:true}];
    }}}
  });
  for(const file of ["x-access-stops","x-read-scan","article-core","article-quote","article-shell"])vm.runInContext(fs.readFileSync(path.join(__dirname,"../browser-extension/"+file+".js"),"utf8"),ctx);
  if(read){
    const core=ctx.YangmaoArticleCore,parsed=core.parseNote(note);
    title=parsed.title;cover=!!parsed.coverRef;imgs=parsed.segments.filter(s=>s.type==="image").length;
    texts.push(...parsed.segments.filter(s=>s.type==="html").flatMap(core.expectedTexts).map(text=>({text})));
    if(truncate)texts.pop();
  }
  const result=await ctx.YangmaoArticleShell.execute(packet,async action=>{if(action==="confirm")calls.push("reserved");if(drift&&++checks===3)throw Error("drift");},stops);
  return {result,calls,tabs,undoCalls,win,createdId,scanActivationStates,tabEvents,publishTabs,
    get tabActivations(){return tabActivations},get apiPostSubmitCalls(){return apiPostSubmitCalls}};
}
const badge={http_status:429,endpoint:"/i/api/graphql/abc_123-/ViewerBadgeCounts",network:{request_type:"page_api"}};
test("badge 429 is recorded; document and save stops still block",async()=>{
  const {result}=await replay({stop:{narrow:[badge]}});
  assert.equal(result.stage,"verified");assert.equal(result.badgeWarning.status,429);
  for(const stop of [{...badge,reason:"rate_limit"},{reason:"login",http_status:401},
    {narrow:[badge,{...badge,endpoint:"/i/api/graphql/abc/UpdateArticle"}]}]){
    const {result,calls}=await replay({stop});
    assert.equal(result.error,"access_stopped");assert.equal(calls.length,0);
  }
});
test("quote tolerates only the badge API 429 and never retries submit",async()=>{
  const ok=await replay({quote:true,stop:{narrow:[badge]}});
  assert.equal(ok.result.ok,true,JSON.stringify(ok.result));
  assert.equal(ok.result.badgeWarning.status,429);
  assert.equal(ok.calls.filter(c=>c==="mouseReleased").length,1);
  assert.equal(ok.tabs.size,0);
  for(const stop of [{reason:"rate_limit",http_status:429},
    {narrow:[badge,{...badge,endpoint:"/i/api/graphql/abc/CreateTweet"}]},
    {narrow:[{...badge,http_status:403}]},{narrow:[{...badge,network:{request_type:"document"}}]}]){
    const blocked=await replay({quote:true,stop});
    assert.equal(blocked.result.error,"access_stopped");
    assert.equal(blocked.calls.length,0);
    assert.equal(blocked.tabs.size,0);
  }
});
test("existing draft readback never creates, writes or publishes",async()=>{
  for(const truncate of [false,true]){
    const {result,calls,tabs}=await replay({read:true,truncate});
    assert.equal(result.ok,!truncate);assert.equal(tabs.size,0);
    assert.ok(calls.every(c=>["state","texts"].includes(c)));
  }
  await assert.rejects(replay({read:true,verifyOnly:false}),/invalid_readback/);
});
test("cover preview before the crop dialog is not a completed upload",async()=>{
  const note="---\ncover: c.png\n---\n# Title\n\none\n\n![[i.png]]\n\ntwo";
  const {result,calls}=await replay({note,lateCrop:true});
  assert.equal(result.ok,true,JSON.stringify(result));
  assert.equal(calls.filter(c=>c==="applyDialog").length,1);
  assert.ok(calls.indexOf("applyDialog")<calls.indexOf("pasteHTML"));
  assert.equal(result.coverUpload.cropSeen,true);
  assert.equal(result.coverUpload.applied,true);
  assert.equal(result.coverUpload.apply.crop,true);
  assert.equal(result.verify.cover_ok,true);
  const lost=await replay({note,missingCover:true,verifyOnly:false});
  assert.equal(lost.result.ok,false);
  assert.equal(lost.result.tries.at(-1).hasCover,false);
  assert.equal(lost.result.error,"server_cover_missing");
  assert.equal(lost.calls.filter(c=>c==="setCover").length,1);
  assert.ok(!lost.calls.includes("publish")&&!lost.calls.includes("reserved"));
});
test("an applied crop dialog that lingers is not clicked a second time",async()=>{
  const note="---\ncover: c.png\n---\n# Title\n\none\n\n![[i.png]]\n\ntwo";
  const {result,calls}=await replay({note,lateCrop:true,lingeringCrop:true});
  assert.equal(result.ok,true,JSON.stringify(result));
  assert.equal(calls.filter(c=>c==="applyDialog").length,1);
  assert.equal(result.coverUpload.applied,true);
});
test("a transient non-crop dialog neither marks cropSeen nor deadlocks a stable cover",async()=>{
  const note="---\ncover: c.png\n---\n# Title\n\none\n\n![[i.png]]\n\ntwo";
  const {result,calls}=await replay({note,transientDialog:true});
  assert.equal(result.ok,true,JSON.stringify(result));
  assert.equal(calls.filter(c=>c==="applyDialog").length,2);
  assert.notEqual(result.coverUpload.cropSeen,true);
  assert.equal(result.coverUpload.applied,false);
  assert.equal(result.coverUpload.apply.crop,false);
  assert.equal(result.verify.cover_ok,true);
});
test("a crop dialog without an enabled apply control fails with final dialog evidence",async()=>{
  const note="---\ncover: c.png\n---\n# Title\n\none\n\n![[i.png]]\n\ntwo";
  const {result,calls}=await replay({note,stuckCrop:true});
  assert.equal(result.ok,false);
  assert.equal(result.stage,"load");
  assert.equal(result.error,"cover_pending");
  assert.equal(result.coverUpload.cropSeen,true);
  assert.equal(result.coverUpload.applied,false);
  assert.equal(result.coverUpload.apply.crop,true);
  assert.ok(result.coverUpload.apply.buttons.includes("保存"));
  assert.equal(result.coverUpload.final.dialogs,1);
  assert.equal(result.coverUpload.final.hasCover,true);
  assert.equal(result.coverUpload.final.busy,false);
  assert.ok(!calls.includes("pasteHTML")&&!calls.includes("publish")&&!calls.includes("confirm"));
});
test("a missing confirm response is resolved by URL, without another publish",async()=>{
  const {result,calls}=await replay({verifyOnly:false,confirmLost:true});
  assert.equal(result.postUrl,post);
  assert.equal(result.confirmResultLost,true);
  assert.equal(calls.filter(c=>c==="confirm").length,1);
});
test("a published article is recovered from the profile timeline when the tab does not navigate",async()=>{
  const note="# 年底这波免费云赠金别浪费\n\n年底各大厂商扎堆撒钱拉新，光是十二月下旬这波免费云额度就超过一千一百美元。\n\n第二段正文";
  const scanPost="https://x.com/ymtuanlive/status/1234567890123456790";
  const scan={posts:[{author:"ymtuanlive",status_id:"1234567890123456790",url:scanPost,
    posted_at:"2026-12-27T12:48:52.735Z",
    text:"文章 年底这波免费云赠金别浪费 年底各大厂商扎堆撒钱拉新，光是十二月下旬这波免费云额度就超过一千一百美元。"}]};
  const {result,calls,tabs}=await replay({note,verifyOnly:false,publishNav:false,timelineScan:scan,
    netEvents:[{op:"ArticleEntityPublish",type:"xmlhttprequest",status:200,ended_at:"2026-12-27T12:48:52.735Z"}]});
  assert.equal(result.ok,true,JSON.stringify(result));
  assert.equal(result.stage,"published");
  assert.equal(result.postUrl,scanPost);
  assert.equal(result.confirmClick.navigation,"missing");
  assert.equal(result.confirmClick.readback,"profile_timeline_fingerprint");
  assert.equal(result.articleReadback.matched,scanPost);
  assert.equal(result.confirmNetwork.status,"publish_accepted");
  assert.equal(result.readbackNavigated,true);
  assert.equal(calls.filter(c=>c==="confirm").length,1);
  assert.equal(tabs.size,0);
});
test("live cover read retries transient pendingUrl after readback navigation",async()=>{
  const note="---\ncover: cover.png\n---\n# 年底这波免费云赠金别浪费\n\n年底各大厂商扎堆撒钱拉新，光是十二月下旬这波免费云额度就超过一千一百美元。\n\n第二段正文";
  const scanPost="https://x.com/ymtuanlive/status/1234567890123456790";
  const scan={posts:[{author:"ymtuanlive",status_id:"1234567890123456790",url:scanPost,
    posted_at:"2026-12-28T18:11:58.000Z",
    text:"文章 年底这波免费云赠金别浪费 年底各大厂商扎堆撒钱拉新，光是十二月下旬这波免费云额度就超过一千一百美元。"}]};
  const {result,calls,tabs}=await replay({note,verifyOnly:false,publishNav:false,timelineScan:scan,liveCoverRace:2,
    netEvents:[{op:"ArticleEntityPublish",type:"xmlhttprequest",status:200,ended_at:"2026-12-28T18:11:58.000Z"}]});
  assert.equal(result.ok,true,JSON.stringify(result));
  assert.equal(result.stage,"published");
  assert.equal(result.readbackNavigated,true);
  assert.equal(result.liveCover.confirmed,true,JSON.stringify(result.liveCover));
  assert.ok(calls.includes("cover"));
  assert.equal(tabs.size,0);
});
test("timeline readback refuses stale or ambiguous article candidates",async()=>{
  const note="# 年底这波免费云赠金别浪费\n\n年底各大厂商扎堆撒钱拉新，光是十二月下旬这波免费云额度就超过一千一百美元。\n\n第二段正文";
  const text="文章 年底这波免费云赠金别浪费 年底各大厂商扎堆撒钱拉新，光是十二月下旬这波免费云额度就超过一千一百美元。";
  const row=id=>({author:"ymtuanlive",status_id:id,url:"https://x.com/ymtuanlive/status/"+id,posted_at:"2026-12-27T12:48:52.735Z",text});
  for(const posts of [[row("1234567890123456789")],[row("1234567890123456790"),row("1234567890123456791")]]){
    const {result,tabs}=await replay({note,verifyOnly:false,publishNav:false,timelineScan:{posts}});
    assert.equal(result.ok,false);
    assert.equal(result.error,"post_unknown");
    assert.equal(result.postUrl,undefined);
    assert.equal(result.confirmClick.navigation,"missing");
    assert.equal(tabs.size,0);
  }
});
test("confirm page failure is explicit and never treated as a lost click",async()=>{
  for(const mode of [{confirmError:"account_unconfirmed"},{confirmInjectionError:"account_unconfirmed"}]){
    const {result,calls}=await replay({verifyOnly:false,...mode});
    assert.equal(result.error,"confirm_page_error:account_unconfirmed");
    assert.equal(result.confirmPageError,"account_unconfirmed");
    assert.equal(result.confirmResultLost,undefined);
    assert.equal(result.postUrl,undefined);
    assert.equal(calls.filter(c=>c==="confirm").length,1);
  }
});
test("post-submit quote readback retries api recognition through rate-limit and hydration delay",async()=>{
  const hit={status:"hit",url:post+"1",diag:{target_quotes:1}};
  const {result,calls,apiPostSubmitCalls}=await replay({quote:true,quoteDomReadbackMiss:true,
    quoteApiPostSubmitSequence:[
      {status:"api_http_error",http_status:429,template_source:"captured_xhr",response_excerpt:"rate limited"},
      {status:"empty",diag:{target_quotes:0}},
      hit,
    ]});
  assert.equal(result.ok,true,JSON.stringify(result));
  assert.equal(result.quoteUrl,post+"1");
  assert.equal(apiPostSubmitCalls,3,"post-submit readback must back off and retry the readonly quote search scan");
  assert.equal(calls.filter(c=>c==="mouseReleased").length,1,"readback retries must never click submit again");
  assert.equal(result.readback?.api_attempts,3);
  assert.equal(result.readback?.rate_limited,1);
  assert.equal(result.readback?.deadline_ms,300000);
  assert.equal(result.readback?.attempts[0]?.next_delay_ms,30000);
  assert.equal(result.readback?.attempts[1]?.next_delay_ms,20000);
  assert.equal(typeof result.readback?.attempts[0]?.at_ms,"number");
});

test("post-submit quote readback retries a detail page whose permalink hydration lags",async()=>{
  const hit={status:"hit",url:post+"1",diag:{target_quotes:1}};
  const {result,apiPostSubmitCalls}=await replay({quote:true,quoteDomReadbackMiss:true,quoteDetailDelay:13,
    quoteApiPostSubmitSequence:[hit]});
  assert.equal(result.ok,true,JSON.stringify(result));
  assert.equal(result.quoteUrl,post+"1");
  assert.equal(apiPostSubmitCalls,2,"an unconfirmed detail candidate must be re-searched and re-confirmed inside the same bounded window");
  assert.equal(result.readback?.api_attempts,2);
});

test("post-submit quote readback failure preserves bounded retry evidence in the outcome",async()=>{
  const empty={status:"empty",diag:{target_quotes:0}};
  const {result,calls,apiPostSubmitCalls}=await replay({quote:true,quoteDomReadbackMiss:true,
    quoteApiPostSubmitSequence:Array.from({length:8},()=>empty)});
  assert.equal(result.ok,false);
  assert.match(String(result.error),/^quote_readback_unknown:/);
  assert.equal(apiPostSubmitCalls,8);
  assert.equal(result.readback?.api_attempts,8);
  assert.equal(result.readback?.max_api_attempts,8);
  assert.equal(result.readback?.deadline_ms,300000);
  assert.equal(result.readback?.attempts.length,8);
  assert.equal(calls.filter(c=>c==="mouseReleased").length,1,"even exhausted readback retries must never click submit again");
});

test("first-run quote child timeout covers the bounded post-submit readback window",()=>{
  const src=fs.readFileSync(path.join(__dirname,"../tools/x-article-publish/publish-article.mjs"),"utf8");
  const call=src.match(/spawnSync\(process\.execPath,\s*\[join\(HERE,\s*"quote-post\.mjs"\)[\s\S]{0,1200}?timeout:\s*(\d+)/);
  assert.ok(call,"publish-article must spawn quote-post with an explicit timeout");
  assert.ok(Number(call[1])>=600000,"quote readback may use a five-minute hydration window after the write path; the child timeout must not kill it first");
});

test("quote post-submit navigation still reaches readback instead of dying on tab_changed",async()=>{
  const {result,calls}=await replay({quote:true,postSubmitUrl:"https://x.com/explore"});
  assert.equal(result.ok,true,JSON.stringify(result));
  assert.equal(result.quoteUrl,post+"1");
  assert.equal(calls.filter(c=>c==="mouseReleased").length,1);
  assert.match(String(result.closeTabChanged),/^tab_changed:/);
  assert.match(String(result.closeTabChanged),/"action":"closed"/);
  assert.match(String(result.closeTabChanged),/x\.com\/explore/);
});
test("quote readonly scan finds an existing quote without any write step",async()=>{
  const {result,calls}=await replay({quote:true,quoteReadOnly:true,quoteExisting:true});
  assert.equal(result.ok,true,JSON.stringify(result));
  assert.equal(result.quoteUrl,post+"1");
  assert.equal(result.dedup,true);
  for(const write of ["menu","quote","paste","ready","reserved","mousePressed","mouseReleased","submit"])
    assert.ok(!calls.includes(write),"read-only scan ran write step "+write);
});
test("quote readonly scan still uses profile evidence when /quotes never hydrates",async()=>{
  const {result,calls}=await replay({quote:true,quoteReadOnly:true,quoteExisting:true,quoteScanStuck:true});
  assert.equal(result.ok,true,JSON.stringify(result));
  assert.equal(result.quoteUrl,post+"1");
  assert.equal(result.dedup,true);
  assert.ok(calls.includes("readback_deep"));
  for(const write of ["menu","quote","paste","ready","reserved","mousePressed","mouseReleased","submit"])
    assert.ok(!calls.includes(write),"read-only scan ran write step "+write);
});
test("quote readonly profile candidate waits for detail hydration before closing",async()=>{
  const {result,calls}=await replay({quote:true,quoteReadOnly:true,quoteScanStuck:true,quoteCandidate:true,quoteDetailDelay:2});
  assert.equal(result.ok,true,JSON.stringify(result));
  assert.equal(result.quoteUrl,post+"1");
  assert.equal(result.dedup,true);
  assert.equal(result.scan?.found,"profile_candidate");
  assert.ok(calls.filter(c=>c==="readback").length>=3);
  for(const write of ["menu","quote","paste","ready","reserved","mousePressed","mouseReleased","submit"])
    assert.ok(!calls.includes(write),"candidate read-only scan ran write step "+write);
});

test("quote readonly zero evidence is impossible while /quotes hydration is unknown",async()=>{
  const {result,calls}=await replay({quote:true,quoteReadOnly:true,quoteScanStuck:true});
  assert.equal(result.ok,false);
  assert.match(String(result.error),/^quote_readonly_scan_uncertain:/);
  assert.match(String(result.error),/quotes_scan_error/);
  assert.ok(!result.scanClear);
  for(const write of ["menu","quote","paste","ready","reserved","mousePressed","mouseReleased","submit"])
    assert.ok(!calls.includes(write),"uncertain read-only scan ran write step "+write);
});
test("quote readonly ambiguous /quotes evidence remains fatal",async()=>{
  const {result,calls}=await replay({quote:true,quoteReadOnly:true,quoteExisting:true,quoteScanAmbiguous:true});
  assert.equal(result.ok,false);
  assert.equal(result.error,"quote_ambiguous");
  assert.ok(!calls.includes("readback_deep"),"ambiguous scoped evidence must not fall through to a profile closeout");
  for(const write of ["menu","quote","paste","ready","reserved","mousePressed","mouseReleased","submit"])
    assert.ok(!calls.includes(write),"ambiguous read-only scan ran write step "+write);
});
test("quote readonly zero scan is explicit evidence and never clicks",async()=>{
  const {result,calls,win}=await replay({quote:true,quoteReadOnly:true});
  assert.ok(win.calls.some(c=>c.focused===true),"read-only quote scan must activate the managed window before relying on timeline hydration");
  assert.equal(result.ok,true,JSON.stringify(result));
  assert.equal(result.scanClear,true);
  assert.equal(result.quoteUrl,undefined);
  for(const write of ["menu","quote","paste","ready","reserved","mousePressed","mouseReleased","submit"])
    assert.ok(!calls.includes(write),"read-only zero scan ran write step "+write);
});
test("quote readonly scan reactivates its managed tab before relying on hydration",async()=>{
  const {result,scanActivationStates,tabActivations,win}=await replay({quote:true,quoteReadOnly:true,quoteStealBeforeScan:true});
  assert.equal(result.ok,true,JSON.stringify(result));
  assert.ok(scanActivationStates.length>0);
  assert.ok(scanActivationStates.every(s=>s.active&&s.focused),JSON.stringify(scanActivationStates));
  assert.ok(tabActivations>0,"scan tab reactivated after a competing lane steals it");
  assert.ok(win.calls.filter(c=>c.focused===true).length>=2,"initial activation plus bounded scan reactivation");
});

test("quote-post existing intent switches to readonly scan and closes ALREADY QUOTED",async()=>{
  const {createHash}=await import("node:crypto");
  const http=await import("node:http");
  const os=await import("node:os");
  const {spawn}=await import("node:child_process");
  const tmp=fs.mkdtempSync(path.join(os.tmpdir(),"ym-quote-post-"));
  const postId=post.split("/").pop();
  const intent=createHash("sha256").update(`quote:${postId}`).digest("hex");
  fs.writeFileSync(path.join(tmp,intent),"");
  const textPath=path.join(tmp,"quote-copy.txt");
  fs.writeFileSync(textPath,"quote\n");
  const submitPackets=[];
  const server=http.createServer((req,res)=>{
    let body="";
    req.on("data",chunk=>body+=chunk);
    req.on("end",()=>{
      const v=JSON.parse(body||"{}");
      if(v.action==="submit"){
        submitPackets.push(v.packet);
        res.end(JSON.stringify({queued:true}));
      }else if(v.action==="result")res.end(JSON.stringify({outcome:{ok:true,quoteUrl:post+"1",dedup:true}}));
      else res.end(JSON.stringify({ok:true}));
    });
  });
  await new Promise(resolve=>server.listen(0,"127.0.0.1",resolve));
  const port=server.address().port;
  const args=[path.join(__dirname,"../tools/x-article-publish/quote-post.mjs"),
    "--url",post,"--text",textPath,"--day","2026-12-30","--fact","fact-q","--task","13069",
    "--digest","b".repeat(64),"--shell-dir",tmp,"--api-base","http://127.0.0.1:"+port,"--label","test"];
  const child=spawn(process.execPath,args,{stdio:["ignore","pipe","pipe"]});
  let stdout="",stderr="";
  child.stdout.on("data",chunk=>stdout+=chunk);
  child.stderr.on("data",chunk=>stderr+=chunk);
  const code=await new Promise(resolve=>child.on("close",resolve));
  server.close();
  const evidence=(stdout.match(/^evidence=(.+)$/m)||[])[1]?.trim();
  if(evidence&&fs.existsSync(evidence)&&/quote-test-\d+\.json$/.test(evidence))fs.unlinkSync(evidence);
  fs.rmSync(tmp,{recursive:true,force:true});
  assert.equal(code,0,stdout+stderr);
  assert.match(stdout,/write_intent_present/);
  assert.match(stdout,new RegExp("ALREADY QUOTED "+post.replace(/[/.]/g,"\\$&")+"1"));
  assert.equal(submitPackets.length,1);
  assert.equal(submitPackets[0].verifyOnly,true,"existing intent must not even attempt the write submit");
});
test("quote mouse release without a response cannot fall through to a second submit",async()=>{
  const {result,calls}=await replay({quote:true,releaseLost:true});
  assert.equal(calls.filter(c=>c==="mouseReleased").length,1);
  assert.ok(!calls.includes("submit"));
  assert.equal(result.ok,false);
  assert.equal(result.error,"quote_submit_click_failed");
});
test("quote click requires a focused window, stable aim and a verified hit",async()=>{
  // 12-29 实盘事故根因回归：未聚焦窗口里 CDP 点击不进真实焦点链（窗口
  // focused=false），点击未生效、composer 不关闭，旧链只能报笼统的
  // quote_submit_unknown。新链在点击前核验焦点/稳定瞄准/命中，不满足即
  // 以各自明确错误收场，绝不盲点、绝不二次点击。
  const unfocused=await replay({quote:true,focusFails:true});
  assert.equal(unfocused.result.error,"quote_window_unfocused");
  assert.ok(!unfocused.calls.includes("mousePressed"),"no click in an unfocused window");
  assert.ok(unfocused.win.calls.some(c=>c.focused===true),"focus requested before clicking");
  const unstable=await replay({quote:true,unstableAim:true});
  assert.equal(unstable.result.error,"quote_target_unstable");
  assert.ok(!unstable.calls.includes("mousePressed"),"stale coordinates never clicked");
  const covered=await replay({quote:true,noHit:true});
  assert.equal(covered.result.error,"quote_target_unstable");
  assert.ok(!covered.calls.includes("mousePressed"),"covered button never clicked");
  const stuck=await replay({quote:true,neverClose:true});
  assert.equal(stuck.result.error,"quote_close_timeout");
  assert.equal(stuck.calls.filter(c=>c==="mouseReleased").length,1,"one click, never a second");
  assert.ok(!stuck.calls.includes("submit"));
});
test("quote legacy target falls back to the synthetic submit path",async()=>{
  const {result,calls}=await replay({quote:true,legacyTarget:true});
  assert.equal(result.ok,true,JSON.stringify(result));
  assert.equal(calls.filter(c=>c==="submit").length,1);
});
test("the expected publish dialog does not require modal-hidden account hits",()=>{
  const src=fs.readFileSync(path.join(__dirname,"../browser-extension/article-shell.js"),"utf8");
  let clicks=0;
  const btn={getAttribute:()=>"Publish",offsetParent:{},click(){clicks++;}};
  const dialog={querySelectorAll:()=>[btn]};
  const page=vm.runInNewContext("("+src.slice(src.indexOf("function page("),src.indexOf("async function execute(")).trim()+")",{
    location:{href:draft},document:{querySelectorAll:()=>[dialog]}});
  const proof=identity(draft,"",undefined,1);
  assert.equal(proof.verdict,"unconfirmed");
  for(const bad of [{...proof,url:post},{...proof,dialogs:2},{...proof,verdict:"wrong",contradictions:1},{...proof,contradictions:1},identity(draft,"@other",undefined,1)]){
    const denied=page("confirm",draft,"",bad);
    assert.equal(denied.ok,false,JSON.stringify(denied));
  }
  assert.equal(clicks,0);
  for(const live of [{...proof,hits:1},{...proof,hits:0}])
    assert.equal(page("confirm",draft,"",live),true);
  assert.equal(clicks,2);
});
test("late editor navigation is waited without a second create click",async()=>{
  const {result,calls,tabs}=await replay({createMode:"late"});
  assert.equal(result.stage,"verified",JSON.stringify(result));
  assert.equal(result.createWait.via,"tab_url");
  assert.equal(result.createClick.via,"aria_create");
  assert.equal(result.createClick.target.aria,"create");
  assert.ok(result.createWait.polls>1);
  assert.equal(calls.filter(c=>c==="create").length,1);
  assert.equal(tabs.size,0);
});
test("a swallowed first create click retries once only after positive no-write evidence",async()=>{
  const netEvents=[{op:"ViewerBadgeCounts",type:"xmlhttprequest",status:200,
    started_at:"2026-12-31T07:00:01.000Z",ended_at:"2026-12-31T07:00:01.300Z"}];
  const {result,calls,tabs}=await replay({createMode:"swallowed",netEvents});
  assert.equal(result.stage,"verified",JSON.stringify(result));
  assert.equal(calls.filter(c=>c==="create").length,2);
  assert.equal(result.createWait.create.retried,true);
  assert.equal(result.createWait.create.retryAct,true);
  assert.equal(tabs.size,0);
});
test("an unstable create control blocks the bounded retry",async()=>{
  const netEvents=[{op:"ViewerBadgeCounts",type:"xmlhttprequest",status:200,
    started_at:"2026-12-31T07:00:01.000Z",ended_at:"2026-12-31T07:00:01.300Z"}];
  const {result,calls,tabs}=await replay({createMode:"swallowed",flakyControl:true,netEvents});
  assert.equal(result.ok,false);
  assert.equal(result.error,"no_editor");
  assert.equal(result.createWait.create.retried,false);
  assert.equal(calls.filter(c=>c==="create").length,1);
  assert.equal(tabs.size,0);
});
test("a still-pending creation mutation blocks any second click",async()=>{
  const netEvents=[{op:"ViewerBadgeCounts",type:"xmlhttprequest",status:200,
    started_at:"2026-12-31T07:00:01.000Z",ended_at:"2026-12-31T07:00:01.300Z"}];
  const netPending=[{op:"ArticleEntityDraftCreate",type:"xmlhttprequest",status:null,
    started_at:"2026-12-31T07:00:01.100Z"}];
  const {result,calls,tabs}=await replay({createMode:"swallowed",netEvents,netPending});
  assert.equal(result.ok,false);
  assert.equal(result.error,"no_editor");
  assert.equal(result.createWait.network.status,"create_pending");
  assert.equal(calls.filter(c=>c==="create").length,1);
  assert.equal(tabs.size,0);
});
test("a created draft link is adopted when client navigation never commits",async()=>{
  const netEvents=[{op:"CreateArticleDraft",type:"xmlhttprequest",status:200,
    started_at:"2026-12-31T07:00:01.000Z",ended_at:"2026-12-31T07:00:01.300Z"}];
  const {result,calls,tabs,createdId}=await replay({createMode:"adopt",netEvents});
  assert.equal(result.stage,"verified",JSON.stringify(result));
  assert.equal(result.draftUrl,"https://x.com/compose/articles/edit/"+createdId);
  assert.equal(result.createWait.via,"create_home_diff");
  assert.equal(calls.filter(c=>c==="create").length,1);
  assert.equal(tabs.size,0);
});
test("a stale lazy-loaded draft link is not adopted as the new creation",async()=>{
  const netEvents=[{op:"ArticleEntityDraftCreate",type:"xmlhttprequest",status:200,
    started_at:"2026-12-31T07:00:01.000Z",ended_at:"2026-12-31T07:00:01.300Z"}];
  const {result,calls,tabs}=await replay({createMode:"adopt_old",netEvents});
  assert.equal(result.ok,false);
  assert.equal(result.error,"no_editor");
  assert.equal(result.createWait.scan.network,"create_accepted");
  assert.deepEqual(result.createWait.scan.recent,[]);
  assert.ok(!calls.includes("setTitle")&&!calls.includes("publish")&&!calls.includes("confirm"));
  assert.equal(tabs.size,0);
});
test("a trailing-slash create home URL is still the same owned page",async()=>{
  const {result,tabs}=await replay({createMode:"homeSlash"});
  assert.equal(result.stage,"verified",JSON.stringify(result));
  assert.equal(tabs.size,0);
});
test("editor URLs with trailing slash and query are canonicalized",async()=>{
  const {result,tabs}=await replay({createMode:"slash"});
  assert.equal(result.stage,"verified",JSON.stringify(result));
  assert.equal(result.draftUrl,draft);
  assert.equal(tabs.size,0);
});
test("no editor transition fails closed with creation evidence and no write or publish intent",async()=>{
  const netEvents=[{op:"ArticleEntityDraftCreate",type:"xmlhttprequest",status:200,
    started_at:"2026-12-31T07:00:01.000Z",ended_at:"2026-12-31T07:00:01.300Z"}];
  const {result,calls,tabs}=await replay({createMode:"never",netEvents});
  assert.equal(result.ok,false);
  assert.equal(result.stage,"create");
  assert.equal(result.error,"no_editor");
  assert.equal(result.createWait.network.status,"create_accepted");
  assert.equal(calls.filter(c=>c==="create").length,1);
  assert.ok(!calls.includes("setTitle")&&!calls.includes("publish")&&!calls.includes("confirm"));
  assert.equal(tabs.size,0);
});
test("verify only: client and server, close both, no publish",async()=>{
  const {result,calls,tabs}=await replay();
  assert.equal(result.stage,"verified",JSON.stringify(result));assert.equal(result.verify.actual,3);
  assert.equal(tabs.size,0);assert.ok(!calls.includes("publish"));
});
test("truncated paste stops before next segment and closes the tab",async()=>{
  const {result,calls,tabs}=await replay({truncate:true,verifyOnly:false});
  assert.equal(result.error,"text_paste_incomplete");assert.equal(tabs.size,0);assert.ok(!calls.includes("pasteImage"));
  assert.equal(result.pasteDebug.attempts,3);
});
test("partial paste is undone and retried once",async()=>{
  const {result,calls,tabs,undoCalls}=await replay({partialOnce:true,verifyOnly:true});
  assert.equal(result.ok,true,JSON.stringify({result,calls,undoCalls}));
  assert.equal(calls.filter(c=>c==="pasteHTML").length,3);
  assert.equal(undoCalls,1);
  assert.equal(tabs.size,0);
});
test("zero-insert paste on third html segment retries without undo",async()=>{
  // 三个 html 段（段内多文本块）夹两张图；第 3 段首次粘贴零插入。
  const note="# T\n\none\n\ntwo\n\n![[a.png]]\n\nthree\n\nfour\n\nfive\n\n![[b.png]]\n\nsix\n\nseven\n\neight";
  const {result,calls,tabs,undoCalls}=await replay({note,dropAt:3,verifyOnly:true});
  assert.equal(result.ok,true,JSON.stringify(result));
  assert.equal(result.stage,"verified");
  assert.equal(result.verify.actual,8);
  // 零插入不产生 undo 级：签名比对跳过撤销，直接重试成功
  assert.equal(undoCalls,0);
  assert.equal(calls.filter(c=>c==="pasteHTML").length,4);
  assert.equal(calls.filter(c=>c==="ensureTail").length,4);
  assert.equal(tabs.size,0);
});
test("persistent zero-insert rejects without eating content or leaving tabs",async()=>{
  const {result,tabs,undoCalls}=await replay({dropAlways:true,verifyOnly:true});
  assert.equal(result.error,"text_paste_incomplete");
  assert.equal(undoCalls,0);
  assert.equal(tabs.size,0);
  assert.equal(result.pasteDebug.segment,1);
  assert.equal(result.pasteDebug.attempts,3);
  assert.equal(result.pasteDebug.zeroInsert,3);
});
test("server mismatch never reaches submit",async()=>{
  const {result,calls,tabs}=await replay({badProbe:true,verifyOnly:false});
  assert.equal(result.error,"server_mismatch");assert.ok(!calls.includes("publish"));assert.equal(tabs.size,0);
});
test("pending autosave write blocks probe creation and publish",async()=>{
  const netPending=[{op:"UpdateArticle",type:"xmlhttprequest",status:null,
    started_at:"2027-01-02T14:30:01.100Z"}];
  const {result,calls,tabs,tabEvents}=await replay({netEvents:[],netPending,verifyOnly:false});
  assert.equal(result.error,"autosave_write_pending");
  assert.equal(result.stage,"server_verify");
  assert.equal(result.autosaveWait.status,"timeout");
  assert.ok(!tabEvents.some(e=>e.event==="create"&&e.id===2),"server probe must not open while an article write is pending");
  assert.ok(!calls.includes("publish"));
  assert.equal(tabs.size,0);
});
test("issue 412 server verify closes the stale editor and publishes only from the verified unique tab",async()=>{
  const imageAfter=new Set([21,38,40,47,51,58,72]);
  const parts=["---","cover: cover.png","---","# Issue 412 race"];
  let image=0;
  for(let block=1;block<=81;block++){
    parts.push("race block "+block);
    if(imageAfter.has(block))parts.push(`![[inline-${++image}.png]]`);
  }
  const {result,calls,tabs,tabEvents,publishTabs}=await replay({note:parts.join("\n\n"),verifyOnly:false,serverRace:true});
  assert.equal(result.ok,true,JSON.stringify(result));
  assert.equal(result.stage,"published");
  assert.equal(result.verify.actual,81);
  assert.equal(result.verify.expected_inline,7);
  assert.equal(result.verify.cover_ok,true);
  assert.equal(result.tries.length,2);
  assert.equal(result.tries[0].missing,9);
  assert.equal(result.tries[1].missing,0);
  assert.equal(result.serverVerifyClosure.closed,true);
  assert.equal(result.serverVerifyTabId,2);
  assert.equal(result.postServerVerify.actual,81);
  assert.equal(result.postServerVerify.missing,0);
  assert.equal(result.postServerVerify.mismatched,0);
  const closeOriginal=tabEvents.findIndex(e=>e.event==="remove"&&e.id===1);
  const openProbe=tabEvents.findIndex(e=>e.event==="create"&&e.id===2);
  assert.ok(closeOriginal>=0,"stale main editor must be closed before server verification");
  assert.ok(openProbe>closeOriginal,"the probe must become the only live editor for the draft");
  assert.ok(!tabEvents.some(e=>e.event==="reload"&&e.id===1),"stale main is never reloaded or reused");
  assert.deepEqual(publishTabs,[2],"publish click must happen on the freshly server-verified unique tab");
  assert.equal(calls.filter(c=>c==="publish").length,1);
  assert.equal(tabs.size,0);
});
test("browser changed",async()=>assert.equal((await replay({drift:true})).result.error,"drift"));
test("simulated publication confirms once after two reads",async()=>{
  const {result,calls,tabs}=await replay({verifyOnly:false});
  assert.equal(result.postUrl,post);assert.equal(calls.filter(x=>x==="confirm").length,1);assert.equal(tabs.size,0);
});
test("quote confirms once after reservation and cleans up",async()=>{
  const {result,calls,tabs}=await replay({quote:true});
  assert.equal(result.ok,true,JSON.stringify(result));
  assert.deepEqual(calls,["scan","menu","quote","paste","ready","reserved","target","target","target","mouseMoved","mousePressed","mouseReleased","closed","readback"]);
  assert.equal(tabs.size,0);
});
if(process.env.ARTICLE_REPLAY_NOTE)test("local article with original media, simulated Chrome",async()=>{
  const {result,calls,tabs}=await replay({note:fs.readFileSync(process.env.ARTICLE_REPLAY_NOTE,"utf8")});
  const count=Number(process.env.ARTICLE_REPLAY_INLINE||9);
  assert.equal(result.stage,"verified",JSON.stringify(result));
  assert.equal(result.verify.actual,Number(process.env.ARTICLE_REPLAY_BLOCKS||129));
  assert.equal(result.verify.cover_ok,true);
  assert.equal(result.verify.expected_inline,count);
  assert.equal(calls.filter(x=>x==="pasteImage").length,count);
  assert.equal(calls.filter(x=>x==="pasteHTML").length,count+1);
  assert.equal(tabs.size,0);assert.ok(!calls.includes("publish"));
});
test("network ledger watches the current api.x.com GraphQL domain and exposes pending writes",()=>{
  const src=fs.readFileSync(path.join(__dirname,"../browser-extension/background.js"),"utf8");
  const pair='urls: ["https://x.com/*", "https://api.x.com/*"]';
  assert.equal(src.split(pair).length-1,3);
  assert.ok(src.includes("pending(tabId)"));
});
test("local timeout: query only the existing result; never resubmit",async()=>{
  const {waitForReceipt,driveShell,submitCauseOf}=await import("../tools/x-article-publish/managed-shell.mjs");
  const calls=[],pause=async()=>{};
  const timeout=()=>{throw new DOMException("timeout","TimeoutError")};
  const result=await waitForReceipt(async action=>{
    calls.push(action);
    if(calls.length===1)timeout();
    return calls.length===2?{pending:true}:{outcome:{ok:true}};
  },pause,"timeout");
  assert.deepEqual(calls,["result","result","result"]);
  assert.deepEqual(result,{ok:true,transport:{submitCause:"timeout",resultTimeouts:1}});
  await assert.rejects(waitForReceipt(timeout,pause),/result_timeout_outcome_unknown/);
  let denied=0;
  await assert.rejects(waitForReceipt(async()=>{denied++;throw Error("403")},pause),/403/);
  assert.equal(denied,1);

  // submit 应答丢失（500/超时/断网）不等于未提交：只轮询 result，绝不重发。
  const http=n=>{const e=Error("local_submit_article_shell_submit_"+n+"_1ms");e.httpStatus=n;return e;};
  const lost=[];
  const r=await driveShell(async action=>{lost.push(action);return lost.length===1?{pending:true}:{outcome:{ok:true}};},
    {},pause,null,http(500));
  assert.deepEqual(lost,["result","result"]);
  assert.equal(r.transport.submitCause,500);
  const r2=await driveShell(async()=>({outcome:{ok:true}}),{},pause,null,new DOMException("t","TimeoutError"));
  assert.equal(r2.transport.submitCause,"timeout");
  // 4xx 是服务端明确拒绝：直接失败，不发起任何轮询
  const refused=[];
  await assert.rejects(driveShell(async action=>{refused.push(action);},{},pause,{queued:true},http(409)),/409/);
  assert.deepEqual(refused,[]);
  // 200 但未入队同样是确定性失败
  await assert.rejects(driveShell(async()=>({queued:false}),{},pause,{queued:false},null),/article_not_queued/);
  // 应答性质分类
  assert.equal(submitCauseOf(http(503)),503);
  assert.equal(submitCauseOf(http(409)),null);
  assert.equal(submitCauseOf(new DOMException("t","TimeoutError")),"timeout");
  assert.equal(submitCauseOf(Error("fetch failed")),"unconfirmed");
});
test("scheduled relationship pages wait for the editor even across alarm ticks",async()=>{
  const src=fs.readFileSync(path.join(__dirname,"../browser-extension/background.js"),"utf8");
  let tick,release,busy=false;
  const events=[],noop=async()=>{},transport={poll:noop,busy:()=>false};
  const context={chrome:{alarms:{onAlarm:{addListener:f=>tick=f}}},POLL:"tick",CLOSEOUT_ALARM:"ym-tab-closeout-sweep",wakeBudgetTickWaiters(){},growthPollFromAlarm:noop,
    jobs:new Map(),reloading:false,jobsWatchdog:noop,pollDue:noop,reportTelemetry:noop,recoverInterruptedJobs:noop,listTransport:transport,biliTransport:transport,
    readScanTransport:transport,desktopTransport:transport,screenshotTransport:transport,postMetrics:transport,articleTransport:transport,forumRedditTransport:transport,xThreadTransport:transport,w1RenderTransport:transport,wechatMp:transport,
    tabLedger:null,followDispatchBusy:false,unfollowDispatchBusy:true,followReadbackBusy:false,followingScanTransport:transport,
    followJobs:new Set(),nightReviewJobs:new Set(),pollPendingFollowReadback:noop,pollGrowthObservation:noop,
    pollScheduledFollow:async()=>events.push("follow"),pollScheduledUnfollow:async()=>events.push("unfollow"),
    articleShell:{busy:()=>busy,poll:async()=>{busy=true;events.push("article");
      await new Promise(resolve=>release=resolve);busy=false;}}};
  vm.runInNewContext(src.slice(src.indexOf("chrome.alarms.onAlarm.addListener")),context);
  await tick({name:"tick"});
  assert.deepEqual(events,[]);
  context.unfollowDispatchBusy=false;
  const first=tick({name:"tick"});
  await tick({name:"tick"});
  assert.deepEqual(events,["article"]);
  release();await first;
  assert.deepEqual(events.slice(1),["follow","unfollow"]);
  context.articleShell=transport;
  context.articleTransport={busy:()=>true,poll:noop};
  await tick({name:"tick"});
  context.articleTransport=transport;
  context.jobs.set(1,{});
  await tick({name:"tick"});
  assert.deepEqual(events,["article","follow","unfollow"]);
});

test("empty following-scan probe releases the article lane in the same alarm tick",async()=>{
  const src=fs.readFileSync(path.join(__dirname,"../browser-extension/background.js"),"utf8");
  let tick;
  const events=[],noop=async()=>{},transport={poll:noop,busy:()=>false};
  let scanBusy=false;
  const scanTransport={
    busy:()=>scanBusy,
    poll:async()=>{
      if(scanBusy)return;
      scanBusy=true;
      events.push("scan-probe");
      await new Promise(resolve=>setTimeout(resolve,0));
      scanBusy=false;
    },
  };
  const context={chrome:{alarms:{onAlarm:{addListener:f=>tick=f}}},POLL:"tick",CLOSEOUT_ALARM:"ym-tab-closeout-sweep",wakeBudgetTickWaiters(){},growthPollFromAlarm:noop,
    jobs:new Map(),reloading:false,jobsWatchdog:noop,pollDue:noop,reportTelemetry:noop,recoverInterruptedJobs:noop,listTransport:transport,biliTransport:transport,
    readScanTransport:transport,desktopTransport:transport,screenshotTransport:transport,postMetrics:transport,articleTransport:transport,forumRedditTransport:transport,xThreadTransport:transport,w1RenderTransport:transport,wechatMp:transport,
    tabLedger:null,followDispatchBusy:false,unfollowDispatchBusy:false,followReadbackBusy:false,followingScanTransport:scanTransport,
    followJobs:new Set(),nightReviewJobs:new Set(),pollPendingFollowReadback:noop,pollGrowthObservation:noop,
    pollScheduledFollow:noop,pollScheduledUnfollow:noop,
    articleShell:{busy:()=>false,poll:async()=>events.push("article")}};
  vm.runInNewContext(src.slice(src.indexOf("chrome.alarms.onAlarm.addListener")),context);
  await tick({name:"tick"});
  assert.deepEqual(events,["scan-probe","article"],"空 scan next 探针不得把 article 车道永久饿死");
  scanBusy=true;
  await tick({name:"tick"});
  assert.deepEqual(events,["scan-probe","article"],"scan 真正在执行时仍必须挡住 editor 前台车道");
});

test("quote page checks compact account, explicit empty state and existing quotes",async()=>{
  const src=fs.readFileSync(path.join(__dirname,"../browser-extension/article-quote.js"),"utf8");
  const scan=vm.runInNewContext("("+src.slice(src.indexOf("function page("),src.indexOf("async function run(")).trim()+")",context());
  function context(){
    const account={innerText:"",querySelectorAll:()=>[]};
    const profile={href:"https://x.com/ymtuanlive"};
    const root={innerText:"还没有引用",querySelector:()=>null,closest:()=>null,getClientRects:()=>[{}],
      querySelectorAll:q=>q==="article"?[]:[root]};
    const select=q=>q.includes("AccountSwitcher")?[account]:q.includes("Profile_Link")?[profile]:
      q.includes("primaryColumn")?[root]:[];
    return {location:{href:post+"/quotes"},document:{querySelectorAll:select,querySelector:q=>select(q)[0]}};
  }
  assert.equal(scan("scan",post+"/quotes","quote","",identity(post+"/quotes"))?.empty,true);
  const read=(change)=>{
    const ctx=context();
    change(ctx.document);
    ctx.proof=identity(ctx.location.href,ctx.document.querySelector("AccountSwitcher").innerText,[ctx.document.querySelector("Profile_Link").href]);
    return vm.runInNewContext("("+scan.toString()+")('scan',location.href,'quote','',proof)",ctx);
  };
  assert.throws(()=>read(d=>d.querySelector("Profile_Link").href="https://x.com/other"),/wrong_account/);
  assert.throws(()=>read(d=>d.querySelector("AccountSwitcher").innerText="@other"),/wrong_account/);
  assert.equal(read(d=>d.querySelector("primaryColumn").innerText="请稍后再试"),null);
  assert.equal(read(d=>d.querySelector("primaryColumn").querySelector=()=>({})),null);
  assert.equal(read(d=>d.querySelector("primaryColumn").querySelectorAll=()=>[{querySelector:()=>null,querySelectorAll:()=>[]}]),null);
  assert.equal(read(d=>d.querySelector("primaryColumn").querySelectorAll=()=>[{
    querySelector:q=>q==="time"?{closest:()=>({href:post+"1"})}:{innerText:"quote"}
  }]).url,post+"1");
  assert.equal(read(d=>d.querySelector("primaryColumn").innerText="帖子中写着还没有引用"),null);
});

test("a clipped quote, unrelated profile post or duplicate is not a verified quote",()=>{
  const src=fs.readFileSync(path.join(__dirname,"../browser-extension/article-quote.js"),"utf8");
  const source="("+src.slice(src.indexOf("function page("),src.indexOf("async function run(")).trim()+")";
  const body="内容".repeat(40)+"正确结尾",profile=post.split("/status/")[0],clip=body.slice(0,45)+"…显示更多";
  const row=(href,text,links=[])=>({querySelector:q=>q==="time"?{closest:()=>({href})}:{innerText:text},
    querySelectorAll:q=>q==='a[href]'?links.map(href=>({href})):[]});
  const scan=(href,articles,action="readback")=>{
    const page=vm.runInNewContext(source,{URL,location:{href},document:{querySelector:()=>({querySelectorAll:()=>articles})}});
    return page(action,href,body,"",identity(href),post);
  };
  const item=row(post+"1",body,[post]);
  assert.equal(scan(profile,[item]).url,post+"1");
  assert.equal(scan(profile,[row(post+"1",body)]).url,undefined);
  assert.equal(scan(profile,[row(post+"1",clip,[post])]).url,undefined);
  const wrapped=body.slice(0,18)+"\n"+body.slice(18,45)+"…more";
  assert.equal(scan(profile,[row(post+"1",wrapped,[post])]).candidate,post+"1");
  assert.equal(scan(post+"/quotes",[item,row(post+"2",body)]).url,undefined);
  // r162：scan 遇截断命中不再直接抛 ambiguous，而是交出 candidate 由编排层导航 detail 页
  // 逐字坐实（exact 才 dedup 关账，否则 quote_scan_candidate_unconfirmed fail-closed 不点发）。
  assert.equal(scan(post+"/quotes",[row(post+"1",clip)],"scan").candidate,post+"1");
  assert.equal(scan(post+"/quotes",[item,item]).url,post+"1");
});

test("a quote row whose longest leaf is the embedded article card still matches the comment leaf",()=>{
  // r162 实证回归（quote_readback_unknown, 2026-12-29 11589）：引用长文的钩帖在时间线
  // 被截断渲染，截断评论叶比内嵌文章卡摘要叶更短，最长叶pick拿到卡片文本导致 no_match。
  // 逐叶候选匹配后：评论叶 clipped_prefix 命中 → candidate（detail 页全文本核验链已有）。
  const src=fs.readFileSync(path.join(__dirname,"../browser-extension/article-quote.js"),"utf8");
  const source="("+src.slice(src.indexOf("function page("),src.indexOf("async function run(")).trim()+")";
  const body="内容".repeat(40)+"正确结尾",profile=post.split("/status/")[0];
  const clippedComment=body.slice(0,45)+"…显示更多";
  const cardExcerpt="文章 卡片标题"+"摘录".repeat(60);
  const leafRow=(href,leafTexts,links=[])=>{
    const article={parentElement:null};
    const leaves=leafTexts.map(text=>({
      innerText:text,tagName:"DIV",hasAttribute:n=>n==="lang",
      closest:sel=>sel==="article"?article:null,
      contains:()=>false,parentElement:null}));
    article.querySelector=q=>q==="time"?{closest:()=>({href})}:null;
    article.querySelectorAll=q=>{
      if(q==="div,span,p")return leaves;
      if(q==="a[href]")return links.map(href=>({href}));
      return [];
    };
    return article;
  };
  const scan=(href,articles,action="readback")=>{
    const page=vm.runInNewContext(source,{URL,location:{href},document:{querySelector:()=>({querySelectorAll:()=>articles})}});
    return page(action,href,body,"",identity(href),post);
  };
  // 卡片摘要叶最长 + 截断评论叶：命中必须来自评论叶而非被卡片淹没。
  const mixed=leafRow(post+"1",[cardExcerpt,clippedComment],[post]);
  assert.equal(scan(profile,[mixed]).candidate,post+"1");
  // 全文本评论叶 + 卡片叶：exact 命中直接坐实。
  const full=leafRow(post+"1",[cardExcerpt,body],[post]);
  assert.equal(scan(profile,[full]).url,post+"1");
  // 只有卡片叶、无评论叶：绝不能误判命中。
  const cardOnly=leafRow(post+"1",[cardExcerpt],[post]);
  assert.equal(scan(profile,[cardOnly]).url,undefined);
  assert.equal(scan(profile,[cardOnly]).candidate,undefined);
});

test("a timeline clipped candidate uses a canonical status link outside the quote card",()=>{
  const src=fs.readFileSync(path.join(__dirname,"../browser-extension/article-quote.js"),"utf8");
  const source="("+src.slice(src.indexOf("function page("),src.indexOf("async function run(")).trim()+")";
  const body="内容".repeat(40)+"正确结尾",profile=post.split("/status/")[0];
  const clipped=body.slice(0,45)+"…显示更多";
  const candidate=post+"1",candidateHref="/ymtuanlive/status/"+candidate.split("/status/")[1]+"?sort_replies=recency";
  const article={parentElement:null};
  const leaf={innerText:clipped,tagName:"DIV",hasAttribute:n=>n==="lang",closest:sel=>sel==="article"?article:null,contains:()=>false,parentElement:null};
  const quoteBox={};
  const embeddedArticle={};
  const embeddedLink={href:post+"/",getAttribute:()=>post+"/",closest:sel=>sel==='[role="link"],[data-testid="quoteTweet"],[data-testid="quote_tweet"]'?quoteBox:sel==="article"?embeddedArticle:null};
  const ownLink={href:"https://x.com"+candidateHref,getAttribute:()=>candidateHref,querySelector:()=>null,closest:sel=>sel==="article"?article:null};
  quoteBox.querySelector=q=>q==='a[href*="/status/"]'?embeddedLink:null;
  const bareTime={closest:()=>null};
  article.querySelector=q=>{
    if(q==="time")return bareTime;
    return null;
  };
  article.querySelectorAll=q=>{
    if(q==="time")return [bareTime];
    if(q==='a[href*="/status/"]'||q==='a[href]')return [embeddedLink,ownLink];
    if(q==='[role="link"],[data-testid="quoteTweet"],[data-testid="quote_tweet"]')return [quoteBox];
    if(q==="div,span,p")return [leaf];
    return [];
  };
  const page=vm.runInNewContext(source,{URL,location:{href:profile},document:{querySelector:()=>({querySelectorAll:()=>[article]})}});
  const result=page("readback",profile,body,"",identity(profile),post);
  assert.equal(result.candidate,candidate,JSON.stringify(result));
});

test("a confirmed quote hit wins over another linkless hydrating match",()=>{
  const src=fs.readFileSync(path.join(__dirname,"../browser-extension/article-quote.js"),"utf8");
  const source="("+src.slice(src.indexOf("function page("),src.indexOf("async function run(")).trim()+")";
  const body="内容".repeat(40)+"正确结尾",profile=post.split("/status/")[0],clip=body.slice(0,45)+"…显示更多";
  const row=(href,text,links=[])=>({querySelector:q=>q==="time"?{closest:()=>({href})}:{innerText:text},
    querySelectorAll:q=>q==='a[href]'?links.map(href=>({href})):[]});
  const linkless={querySelector:q=>q==="time"?{closest:()=>null}:{innerText:clip},querySelectorAll:()=>[]};
  const scan=(articles)=>{
    const page=vm.runInNewContext(source,{URL,location:{href:profile},document:{querySelector:()=>({querySelectorAll:()=>articles})}});
    return page("readback",profile,body,"",identity(profile),post);
  };
  assert.equal(scan([linkless,row(post+"1",body,[post])]).url,post+"1");
  assert.equal(scan([linkless,row(post+"1",clip,[post])]).candidate,post+"1");
});

test("quote detail confirmation accepts the focal article and reads emoji alt text",()=>{
  const src=fs.readFileSync(path.join(__dirname,"../browser-extension/article-quote.js"),"utf8");
  const source="("+src.slice(src.indexOf("function page("),src.indexOf("async function run(")).trim()+")";
  const body="内容".repeat(40)+"正确结尾👇";
  const withoutEmoji=body.replace(/👇$/u,"");
  const detail=post+"1";
  const article={parentElement:null};
  const textSpan={nodeType:1,tagName:"SPAN",childNodes:[{nodeType:3,nodeValue:withoutEmoji}]};
  const tweetText={nodeType:1,tagName:"DIV",innerText:withoutEmoji,querySelector:q=>q==="img[alt]"?{}:null,
    childNodes:[textSpan,{nodeType:1,tagName:"IMG",getAttribute:n=>n==="alt"?"👇":null,childNodes:[]}]};
  const quoteBox={};
  const embeddedArticle={};
  const embeddedLink={href:post,closest:sel=>sel==='[role="link"],[data-testid="quoteTweet"],[data-testid="quote_tweet"]'?quoteBox:sel==="article"?embeddedArticle:null};
  quoteBox.querySelector=q=>q==='a[href*="/status/"]'?embeddedLink:null;
  const time={closest:()=>null};
  let embeddedTime=null;
  article.querySelector=q=>{
    if(q==="time")return time;
    if(q==='[data-testid="tweetText"]')return tweetText;
    return null;
  };
  article.querySelectorAll=q=>{
    if(q==='a[href]')return [embeddedLink];
    if(q==='[role="link"],[data-testid="quoteTweet"],[data-testid="quote_tweet"]')return [quoteBox];
    if(q==="time")return embeddedTime?[embeddedTime]:[];
    return [];
  };
  const column={querySelectorAll:q=>q==="article"?[article]:[],querySelector:()=>null};
  const page=vm.runInNewContext(source,{URL,location:{href:detail},document:{querySelector:()=>column,querySelectorAll:()=>[column]}});
  const result=page("readback",detail,body,"",identity(detail),post);
  assert.equal(result.url,detail,JSON.stringify(result));
  embeddedTime={closest:sel=>sel==="a"?embeddedLink:null};
  const embeddedTimeResult=page("readback",detail,body,"",identity(detail),post);
  assert.equal(embeddedTimeResult.url,detail,JSON.stringify(embeddedTimeResult));
});

test("readonly deep scan picks up a quote revealed only after scrolling",async()=>{
  const src=fs.readFileSync(path.join(__dirname,"../browser-extension/article-quote.js"),"utf8");
  const source="("+src.slice(src.indexOf("function page("),src.indexOf("async function run(")).trim()+")";
  const body="内容".repeat(40)+"正确结尾",profile=post.split("/status/")[0];
  const row=(href,text,links=[])=>({querySelector:q=>q==="time"?{closest:()=>({href})}:{innerText:text},
    querySelectorAll:q=>q==='a[href]'?links.map(href=>({href})):[]});
  const unrelated=row(post+"9","unrelated"),hit=row(post+"1",body,[post]);
  const visible=[unrelated];
  let scrolls=0;
  const column={querySelectorAll:q=>q==="article"?visible.slice():[],querySelector:()=>null};
  const win={innerHeight:800,scrollY:0,scrollBy(){scrolls++;win.scrollY+=680;if(scrolls===1)visible.push(hit);}};
  const document={querySelector:()=>column,querySelectorAll:()=>[column],scrollingElement:{scrollTop:0},documentElement:{scrollTop:0}};
  const page=vm.runInNewContext(source,{URL,location:{href:profile},document,window:win,setTimeout:fn=>fn()});
  const result=await page("readback_deep",profile,body,"",identity(profile),post);
  assert.equal(result.url,post+"1",JSON.stringify(result));
  assert.equal(scrolls,1);
  assert.equal(result.scan.deep,true);
});

test("readonly deep scan waits for a matched row permalink to hydrate",async()=>{
  const src=fs.readFileSync(path.join(__dirname,"../browser-extension/article-quote.js"),"utf8");
  const source="("+src.slice(src.indexOf("function page("),src.indexOf("async function run(")).trim()+")";
  const body="内容".repeat(40)+"正确结尾",profile=post.split("/status/")[0];
  const clipped=body.slice(0,45)+"…显示更多",candidate=post+"1";
  const article={parentElement:null};
  const leaf={innerText:clipped,tagName:"DIV",hasAttribute:n=>n==="lang",closest:sel=>sel==="article"?article:null,contains:()=>false,parentElement:null};
  const quoteBox={};
  const embeddedArticle={};
  const embeddedLink={href:post,getAttribute:()=>post,closest:sel=>sel==='[role="link"],[data-testid="quoteTweet"],[data-testid="quote_tweet"]'?quoteBox:sel==="article"?embeddedArticle:null};
  const ownLink={href:"https://x.com/ymtuanlive/status/"+candidate.split("/status/")[1],getAttribute:()=>"/ymtuanlive/status/"+candidate.split("/status/")[1],querySelector:()=>null,closest:sel=>sel==="article"?article:null};
  quoteBox.querySelector=q=>q==='a[href*="/status/"]'?embeddedLink:null;
  const bareTime={closest:()=>null};
  let bodyReads=0,hydrated=false;
  article.querySelector=q=>q==="time"?bareTime:null;
  article.querySelectorAll=q=>{
    if(q==="div,span,p"){
      bodyReads++;
      if(bodyReads>=2)hydrated=true;
      return [leaf];
    }
    if(q==="time")return [bareTime];
    if(q==='a[href*="/status/"]'||q==='a[href]')return hydrated?[embeddedLink,ownLink]:[];
    if(q==='[role="link"],[data-testid="quoteTweet"],[data-testid="quote_tweet"]')return [quoteBox];
    return [];
  };
  const column={querySelectorAll:q=>q==="article"?[article]:[],querySelector:()=>null};
  const win={innerHeight:800,scrollY:0,scrollBy(){win.scrollY+=680;}};
  const document={querySelector:()=>column,querySelectorAll:()=>[column],scrollingElement:{scrollTop:0},documentElement:{scrollTop:0}};
  const page=vm.runInNewContext(source,{URL,location:{href:profile},document,window:win,setTimeout:fn=>fn()});
  const result=await page("readback_deep",profile,body,"",identity(profile),post);
  assert.equal(result.candidate,candidate,JSON.stringify(result));
  assert.equal(win.scrollY,0,"matched row permalink hydration must be waited for in place before scrolling away");
});

test("a vanished linkless text match still blocks negative quote evidence",async()=>{
  const src=fs.readFileSync(path.join(__dirname,"../browser-extension/article-quote.js"),"utf8");
  const source="("+src.slice(src.indexOf("function page("),src.indexOf("async function run(")).trim()+")";
  const body="内容".repeat(40)+"正确结尾",profile=post.split("/status/")[0];
  const clipped=body.slice(0,45)+"…显示更多";
  const article={parentElement:null};
  const leaf={innerText:clipped,tagName:"DIV",hasAttribute:n=>n==="lang",closest:sel=>sel==="article"?article:null,contains:()=>false,parentElement:null};
  const bareTime={closest:()=>null};
  let bodyReads=0;
  article.querySelector=q=>q==="time"?bareTime:null;
  article.querySelectorAll=q=>{
    if(q==="div,span,p")return ++bodyReads===1?[leaf]:[];
    if(q==="time")return [bareTime];
    return [];
  };
  const column={querySelectorAll:q=>q==="article"?[article]:[],querySelector:()=>null};
  const win={innerHeight:800,scrollY:0,scrollBy(){win.scrollY+=680;}};
  const document={querySelector:()=>column,querySelectorAll:()=>[column],scrollingElement:{scrollTop:0},documentElement:{scrollTop:0}};
  const page=vm.runInNewContext(source,{URL,location:{href:profile},document,window:win,setTimeout:fn=>fn()});
  const result=await page("readback_deep",profile,body,"",identity(profile),post);
  assert.equal(result.diag?.reason,"quote_link_unconfirmed",JSON.stringify(result));
});

test("the server probe stops at the first access denial without reloading",async()=>{
  const {probeServerReadback}=await import("../tools/x-article-publish/cover-verify.mjs");
  for(const step of ["state","texts"]){
    const calls=[];
    await assert.rejects(()=>probeServerReadback({draftUrl:draft,hydrateTimeoutMs:5,retryGapMs:1,attempts:2,
      openTabFn:async()=>({id:1}),closeTabFn:async()=>calls.push("closed"),evaluateFn:async()=>calls.push("reload"),
      execFn:async(id,cmd)=>{calls.push(cmd);if(cmd===step)throw Error("access_stopped");return {composer:true,draftOk:true};}
    }),/access_stopped/);
    assert.deepEqual(calls,step==="state"?["state","closed"]:["state","texts","closed"]);
  }
});
test("quote waits before reservation and rechecks Draft blocks on submit",async()=>{
  const {calls}=await replay({quote:true,notReady:true});
  assert.ok(calls.includes("ready")&&!calls.includes("reserved")&&!calls.includes("submit"));
  const src=fs.readFileSync(path.join(__dirname,"../browser-extension/article-quote.js"),"utf8");
  let clicks=0;
  const btn={click:()=>++clicks,getAttribute:()=>"Post",getClientRects:()=>[{}]};
  const blocks=["first","","second"].map(textContent=>({textContent}));
  const ed={innerText:"first\n\n\nsecond",querySelector:()=>blocks[0],querySelectorAll:()=>blocks};
  const dialog={querySelectorAll:q=>q.includes("contenteditable")?[ed]:q.includes("button")?[btn]:[]};
  const invoke=vm.runInNewContext("("+src.slice(src.indexOf("function page("),src.indexOf("async function run(")).trim()+")",{
    URL,location:{href:post},document:{querySelector:()=>null,
      querySelectorAll:q=>q.includes("sheetDialog")?[dialog]:[]}});
  const page=(action,url,text)=>invoke(action,url,text,"",identity(url));
  const body="first\n\nsecond";
  assert.equal(page("ready",post,body),true);
  // UIA may omit empty Draft.js blocks altogether; layout-only blank lines
  // must not block a quote whose non-empty text is unchanged.
  ed.querySelectorAll=()=>[blocks[0],blocks[2]];
  assert.equal(page("ready",post,body),true);
  assert.equal(page("submit",post,"first").pending,"text");
  btn.disabled=true;
  assert.equal(page("submit",post,body).pending,"button");
  assert.equal(clicks,0);
  btn.disabled=false;
  assert.equal(page("submit",post,body),true);
  assert.equal(clicks,1);
});

test("image erasing earlier blocks fails closed at that image, without replay",async()=>{
  // 结局一（本实现）：插图后前序文本被改写且无法证明恢复 → 明确失败不发布。
  // 结局二（快照恢复加固，后续项）：恢复到图片前快照重插后逐字通过。
  // 本用例钉死结局一：error/imageEvidence/不发布/标签清理全部显式断言。
  const {result,calls,tabs,win}=await replay({loseOnImage:true});
  assert.equal(result.error,"image_changed_text");
  assert.equal(result.segment,2);
  assert.equal(calls.filter(c=>c==="pasteHTML").length,1);
  assert.ok(!calls.includes("publish"));
  assert.ok(!calls.includes("confirm"));
  assert.equal(tabs.size,0);
  // 聚焦证据链：窗口被聚焦、pasteImage 时 focused=true、前后证据落账含 diff
  assert.ok(win.calls.some(c=>c.focused===true),"windows.update focused:true issued");
  assert.equal(win.atImage,true,"window focused when pasteImage ran");
  assert.equal(result.imageEvidence?.length,1,"one evidence record per image segment");
  assert.equal(result.imageEvidence[0].segment,2);
  assert.equal(result.imageEvidence[0].after.diff.missing.length>0,true,"diff captured on failure");
  assert.equal(result.imageEvidence[0].after.expected,2);
  assert.equal(result.imageEvidence[0].after.actual,0);
});
test("unfocused managed window is focused before image paste; prefix stays verbatim",async()=>{
  // 结局一回归：初始 unfocused → 外壳聚焦同一窗口 → pasteImage 时 focused=true
  // → 前序文本逐字保持 → verified。stealFocus 在每次文本粘贴后抢走 OS 焦点，
  // 只有插图前的重新聚焦能让 atImage=true，钉住逐图聚焦而非只聚焦一次。
  const {result,calls,tabs,win}=await replay({verifyOnly:true,stealFocus:true});
  assert.equal(result.ok,true,JSON.stringify(result));
  assert.equal(result.stage,"verified");
  assert.equal(result.verify.actual,3);
  assert.ok(win.calls.length>=2,"focus requested at editor-ready and before image");
  assert.equal(win.atImage,true,"window re-focused for image paste after steal");
  assert.equal(result.imageEvidence?.length,1);
  assert.equal(result.imageEvidence[0].after.diff,undefined,"no diff on success");
  assert.equal(tabs.size,0);
  assert.ok(!calls.includes("publish"));
});
test("transient rewrite after image heals under polling; prefix verified verbatim",async()=>{
  // 插图后前序文本瞬态被清空、第 3 次 texts 读取恢复：waitForBlocks 轮询容忍
  // 瞬态改写，稳定后逐字通过 → verified。与 loseOnImage（永久改写判负）
  // 构成对照，证明修复不是忽略校验也不是单纯拉长等待。
  const {result,calls,tabs}=await replay({verifyOnly:true,healOnImage:true});
  assert.equal(result.ok,true,JSON.stringify(result));
  assert.equal(result.stage,"verified");
  assert.equal(result.verify.actual,3);
  assert.equal(result.imageEvidence?.length,1);
  assert.equal(result.imageEvidence[0].after.diff,undefined,"healed before timeout, no diff");
  assert.equal(tabs.size,0);
  assert.ok(!calls.includes("publish"));
});

test("issue 360 bullet paste rollback is repasted before the next image",async()=>{
  // CTO 口径复现：纯 list 片段第一次读取命中，随后在 2 秒静置窗口被
  // Draft/autosave 完整回滚。外壳必须把这视为本次粘贴失败并沿 attempt<=3
  // 补贴；未补贴前不得进入 segment6 插图。
  const note=fs.readFileSync(path.join(__dirname,"fixtures/issue-360-note.md"),"utf8");
  const {result,calls,tabs,undoCalls}=await replay({note,revertListPaste:true});
  assert.equal(result.ok,true,JSON.stringify(result));
  assert.equal(result.stage,"verified");
  assert.equal(result.verify.actual,19);
  assert.equal(calls.filter(c=>c==="pasteHTML").length,6,"five html segments plus one repaste");
  assert.equal(calls.filter(c=>c==="pasteImage").length,4);
  const imagePositions=calls.map((cmd,index)=>cmd==="pasteImage"?index:-1).filter(index=>index>=0);
  const beforeSegment6Image=calls.slice(0,imagePositions[2]).filter(cmd=>cmd==="pasteHTML").length;
  assert.equal(beforeSegment6Image,4,"the reverted bullet segment is repasted before the image that split it");
  assert.equal(undoCalls,0,"a complete rollback is a zero-insert retry, not an undo of prior content");
  const segment6=result.imageEvidence.find(x=>x.segment===6);
  assert.equal(segment6.before.expected,6);
  assert.equal(segment6.before.actual,6);
  assert.equal(segment6.before.diff,undefined);
  assert.equal(tabs.size,0);
  assert.ok(!calls.includes("publish"));
});

test("issue 360 pre-image rollback is distinct from image mutation",async()=>{
  // 若正文在稳定复核之后、pasteImage 之前仍回滚，必须停在插图前并给出
  // pre_image_text_reverted/before.diff；不得把这段缺失混记为插图本身改写。
  const note=fs.readFileSync(path.join(__dirname,"fixtures/issue-360-note.md"),"utf8");
  const {result,calls,tabs}=await replay({note,loseBeforeImage:true});
  assert.equal(result.ok,false);
  assert.equal(result.error,"pre_image_text_reverted");
  assert.equal(result.segment,6);
  assert.equal(calls.filter(c=>c==="pasteImage").length,2,"the third image is never pasted");
  const segment6=result.imageEvidence.find(x=>x.segment===6);
  assert.equal(segment6.before.expected,6);
  assert.equal(segment6.before.actual,4);
  assert.equal(segment6.before.diff.missing.length,2);
  assert.equal(segment6.after,undefined);
  assert.equal(tabs.size,0);
  assert.ok(!calls.includes("publish"));
});

test("generated extension article core parses markdown hard breaks as one newline block",()=>{
  const ctx=vm.createContext({});
  vm.runInContext(fs.readFileSync(path.join(__dirname,"../browser-extension/article-core.js"),"utf8"),ctx);
  const parsed=ctx.YangmaoArticleCore.parseNote(`# T\n\n**真实边界**${String.fromCharCode(92)}\n正文继续`);
  const seg=parsed.segments.find(x=>x.type==="html");
  assert.equal(seg.html,"<p><strong>真实边界</strong><br>正文继续</p>");
  assert.equal(seg.texts.length,1);
  assert.equal(seg.texts[0].t,"真实边界"+String.fromCharCode(10)+"正文继续");
  assert.equal(seg.texts[0].type,"unstyled");
});

test("a matched hydration shell is scrolled into view before waiting for its permalink",async()=>{
  const src=fs.readFileSync(path.join(__dirname,"../browser-extension/article-quote.js"),"utf8");
  const source="("+src.slice(src.indexOf("function page("),src.indexOf("async function run(")).trim()+")";
  const body="内容".repeat(40)+"正确结尾",profile=post.split("/status/")[0];
  const clipped=body.slice(0,45)+"…显示更多";
  let wakeCount=0;
  const article={parentElement:null,scrollIntoView(){wakeCount++;}};
  const leaf={innerText:clipped,tagName:"DIV",hasAttribute:n=>n==="lang",closest:sel=>sel==="article"?article:null,contains:()=>false,parentElement:null};
  const bareTime={closest:()=>null};
  article.querySelector=q=>q==="time"?bareTime:null;
  article.querySelectorAll=q=>{
    if(q==="div,span,p")return [leaf];
    if(q==="time")return [bareTime];
    return [];
  };
  const column={querySelectorAll:q=>q==="article"?[article]:[],querySelector:()=>null};
  const win={innerHeight:800,scrollY:0,scrollBy(){win.scrollY+=680;}};
  const document={querySelector:()=>column,querySelectorAll:()=>[column],scrollingElement:{scrollTop:0},documentElement:{scrollTop:0}};
  const page=vm.runInNewContext(source,{URL,location:{href:profile},document,window:win,setTimeout:fn=>fn()});
  const result=await page("readback_deep",profile,body,"",identity(profile),post);
  assert.equal(result.diag.reason,"quote_link_unconfirmed",JSON.stringify(result));
  assert.equal(wakeCount,1,"the linkless matched row must be pulled into the viewport before hydration waits");
});

test("quote api scan uses the captured raw-search template and requires quoted-target evidence",async()=>{
  const src=fs.readFileSync(path.join(__dirname,"../browser-extension/article-quote.js"),"utf8");
  const start=src.indexOf("async function apiQuoteScan(");
  assert.notEqual(start,-1,"apiQuoteScan must exist");
  const end=src.indexOf("\n  globalThis.YangmaoArticleQuote",start);
  const source="("+src.slice(start,end).trim()+")";
  const target=post.split("/status/")[1],quoteId="1234567890123456790",quoteUrl="https://x.com/ymtuanlive/status/"+quoteId;
  const quoteText="这篇把 4 步部署流程、模型选型门槛和必须避开的安全红线全拆清了，收藏备查👇";
  const tweet=(id,text,quoted)=>({rest_id:id,legacy:{full_text:text,...(quoted?{quoted_status_id_str:quoted}:{})},
    core:{user_results:{result:{core:{screen_name:"ymtuanlive"}}}}});
  const modernNoteQuote=(id,text,quoted)=>({rest_id:id,legacy:{},
    note_tweet:{note_tweet_results:{result:{text}}},
    quoted_tweet_results:{result:{rest_id:quoted}},
    core:{user_results:{result:{core:{screen_name:"ymtuanlive"}}}}});
  const payload=tweets=>({data:{search_by_raw_query:{search_timeline:{timeline:{instructions:[
    {__typename:"TimelineAddEntries",entries:tweets.map((tw,i)=>({entry_id:"tweet-"+i,
      content:{__typename:"TimelineTimelineItem",content:{__typename:"TimelineTweet",tweet_results:{result:tw}}}}))}
  ]}}}}});
  const variables={rawQuery:"quoted_tweet_id:0",count:20,cursor:"CURSOR",querySource:"typed_query",product:"Latest"};
  const template="https://api.x.com/graphql/query123/SearchByRawQuery?variables="+encodeURIComponent(JSON.stringify(variables));
  const runScan=async(tweets,options={})=>{
    const requests=[];
    const hookEntries=options.hookEntries??[{op:"SearchByRawQuery",status:200,url:template}];
    const scripts=options.scripts||[];
    const sandbox={
      URL,
      window:{__ymGqlHook:{entries:hookEntries}},
      document:{cookie:"ct0=test-csrf",getElementsByTagName:()=>scripts.map(text=>({textContent:text}))},
      fetch:async(url,init)=>{
        requests.push({url,headers:init&&init.headers||{}});
        if(options.hang){
          if(init?.signal?.aborted){const error=Error("aborted");error.name="AbortError";throw error;}
          if(!init?.signal)throw Error("missing_abort_signal");
          return new Promise(()=>{});
        }
        if(options.failFirst&&requests.length===1)return {status:422,text:async()=>'{"errors":[{"code":"GRAPHQL_VALIDATION_FAILED","message":"must be defined"}]}'};
        if(options.hangText)return {status:200,text:async()=>{
          const error=Error("aborted");error.name="AbortError";
          if(init?.signal?.aborted)throw error;
          await new Promise((resolve,reject)=>init.signal.addEventListener("abort",()=>reject(error),{once:true}));
        }};
        const body=JSON.stringify(payload(tweets));
        return {status:200,text:async()=>body};
      },
      AbortController,
      setTimeout:options.instantTimeout?(fn=>{fn();return 1;}):setTimeout,
      clearTimeout,
    };
    const fn=vm.runInNewContext(source,sandbox);
    const result=await fn(post,quoteText);
    return {result,requests};
  };
  const hit=await runScan([modernNoteQuote(quoteId,quoteText,target)]);
  assert.equal(hit.result.status,"hit",JSON.stringify(hit.result));
  assert.equal(hit.result.url,quoteUrl);
  const capturedQuote=modernNoteQuote(quoteId,quoteText,target);
  const capturedBodyEntry={op:"SearchTimeline",status:200,url:template,
    body:JSON.stringify(payload([capturedQuote]))};
  const capturedBodyHit=await runScan([modernNoteQuote(quoteId,quoteText,target)],{hookEntries:[capturedBodyEntry]});
  assert.equal(capturedBodyHit.result.status,"hit",JSON.stringify(capturedBodyHit.result));
  assert.equal(capturedBodyHit.result.url,quoteUrl);
  assert.equal(capturedBodyHit.requests.length,0,
    "a successful /quotes search response already captured by the page must be reused without replaying the transaction-gated request");
  const sent=JSON.parse(new URL(hit.requests[0].url).searchParams.get("variables"));
  assert.equal(sent.rawQuery,"quoted_tweet_id:"+target);
  assert.equal(sent.cursor,undefined);
  assert.equal(sent.count,20);
  assert.equal(sent.querySource,"tdqt");
  assert.equal(sent.product,"Top");
  const ssrVariables='{rawQuery:"quoted_tweet_id:0",count:20,product:"Latest",cursor:"CURSOR",'+
    '__relay_internal__pv__quote_search:!0,optional:void 0}';
  const ssrScript='window.x={id:"query1234567",name:"SearchByRawQuery",variables:'+ssrVariables+'};';
  const legacyTimelineScript='window.x={id:"legacyquery",name:"SearchTimeline",variables:{rawQuery:"legacy",count:20}};';
  const ssrHit=await runScan([modernNoteQuote(quoteId,quoteText,target)],{hookEntries:[],scripts:[legacyTimelineScript,ssrScript]});
  const requestUrl=request=>typeof request==="string"?request:request.url;
  assert.equal(ssrHit.result.status,"hit",JSON.stringify(ssrHit.result));
  assert.equal(ssrHit.result.url,quoteUrl);
  assert.match(requestUrl(ssrHit.requests[0]),/\/graphql\/query1234567\/SearchByRawQuery\?/);
  const ssrRequestUrl=new URL(requestUrl(ssrHit.requests[0]));
  assert.equal(ssrRequestUrl.origin,"https://api.x.com","current x-web GraphQL traffic uses the api.x.com host");
  assert.equal(ssrRequestUrl.pathname,"/graphql/query1234567/SearchByRawQuery");
  assert.equal(ssrHit.requests[0].headers.authorization,
    "Bearer AAAAAAAAAAAAAAAAAAAAANRILgAAAAAAnNwIzUejRCOuH5E6I8xnZz4puTs%3D1Zv7ttfk8LF81IUq16cHjhLTvJu4FA33AGWWjCpTnA",
    "current x-web sends the percent-encoded bearer verbatim");
  assert.equal(ssrRequestUrl.searchParams.get("features"),null,
    "current x-web SSR templates carry relay switches inside variables; an empty features parameter must not be synthesized");
  const ssrSent=JSON.parse(ssrRequestUrl.searchParams.get("variables"));
  assert.equal(ssrSent.rawQuery,"quoted_tweet_id:"+target);
  assert.equal(ssrSent.cursor,undefined);
  assert.equal(ssrSent.__relay_internal__pv__quote_search,true);
  assert.equal(ssrSent.optional,null);
  const escapedB=JSON.stringify({rawQuery:"quoted_tweet_id:0",count:20,product:"Latest",cursor:"CURSOR"}).replaceAll('"','\\"');
  const ssrScriptB='key:"query7654321'+escapedB+'",name:"SearchByRawQuery"';
  const ssrBHit=await runScan([modernNoteQuote(quoteId,quoteText,target)],{hookEntries:[],scripts:[ssrScriptB]});
  assert.equal(ssrBHit.result.status,"hit",JSON.stringify(ssrBHit.result));
  assert.match(requestUrl(ssrBHit.requests[0]),/\/graphql\/query7654321\/SearchByRawQuery\?/);
  assert.equal(new URL(requestUrl(ssrBHit.requests[0])).searchParams.get("features"),null);

  const retryHit=await runScan([modernNoteQuote(quoteId,quoteText,target)],{scripts:[ssrScript],failFirst:true});
  assert.equal(retryHit.result.status,"hit",JSON.stringify(retryHit.result));
  assert.equal(retryHit.requests.length,2);
  assert.match(requestUrl(retryHit.requests[1]),/\/graphql\/query1234567\/SearchByRawQuery\?/);
  assert.equal(new URL(requestUrl(retryHit.requests[1])).searchParams.get("features"),null);

  const failed=await runScan([], {hookEntries:[],scripts:[ssrScript],failFirst:true});
  assert.equal(failed.result.status,"api_http_error");
  assert.equal(failed.result.http_status,422);
  assert.equal(failed.result.template_source,"ssr_operation_A");
  assert.match(String(failed.result.response_excerpt||""),/GRAPHQL_VALIDATION_FAILED/);
  const timed=await runScan([], {hookEntries:[],scripts:[ssrScript],hang:true,instantTimeout:true});
  assert.equal(timed.result.status,"api_timeout",JSON.stringify(timed.result));
  assert.equal(timed.result.template_source,"ssr_operation_A");
  const bodyTimed=await runScan([], {hookEntries:[],scripts:[ssrScript],hangText:true,instantTimeout:true});
  assert.equal(bodyTimed.result.status,"api_timeout",JSON.stringify(bodyTimed.result));
  assert.equal(bodyTimed.result.template_source,"ssr_operation_A");

  const missingEvidence=await runScan([tweet(quoteId,quoteText,null)]);
  assert.notEqual(missingEvidence.result.status,"hit","same text without quoted-target evidence must never close the scan");
  const wrongTarget=await runScan([tweet(quoteId,quoteText,"999999999999999999")]);
  assert.notEqual(wrongTarget.result.status,"hit","a quote of another post must never close this scan");
});

test("readonly quote scan preserves api failure diagnostics",async()=>{
  const failure={status:"api_http_error",http_status:422,template_source:"ssr_operation_A",response_excerpt:"GRAPHQL_VALIDATION_FAILED"};
  const {result,calls}=await replay({quote:true,quoteReadOnly:true,quoteScanStuck:true,quoteApiResult:failure});
  assert.match(String(result.error),/quote_readonly_scan_uncertain:/);
  assert.match(String(result.error),/"http_status":422/);
  assert.match(String(result.error),/ssr_operation_A/);
  assert.match(String(result.error),/GRAPHQL_VALIDATION_FAILED/);
  for(const write of ["menu","quote","paste","ready","reserved","mousePressed","mouseReleased","submit"])
    assert.ok(!calls.includes(write),"api diagnostic scan ran write step "+write);
});

test("readonly quote reconciliation confirms an api-discovered quote on its detail page",async()=>{
  const {result,calls}=await replay({quote:true,quoteReadOnly:true,quoteApiHit:true});
  assert.equal(result.ok,true);
  assert.equal(result.dedup,true);
  assert.equal(result.quoteUrl,post+"1");
  assert.equal(result.scan.found,"api_candidate");
  assert.ok(!calls.includes("menu"),"an api-discovered existing quote must never enter the publishing chain");
  assert.ok(!calls.includes("submit"),"an api-discovered existing quote must never be reposted");
});

test("write-path quote preflight also stops at an api-confirmed existing quote",async()=>{
  const {result,calls}=await replay({quote:true,quoteApiHit:true});
  assert.equal(result.ok,true);
  assert.equal(result.dedup,true);
  assert.equal(result.quoteUrl,post+"1");
  assert.equal(result.scan.found,"api_candidate");
  for(const write of ["menu","quote","paste","ready","reserved","mousePressed","mouseReleased","submit"])
    assert.ok(!calls.includes(write),"api preflight ran write step "+write);
});

test("write-path /quotes hydration uncertainty still yields to an api-confirmed existing quote",async()=>{
  const {result,calls}=await replay({quote:true,quoteScanStuck:true,quoteApiHit:true});
  assert.equal(result.ok,true);
  assert.equal(result.dedup,true);
  assert.equal(result.quoteUrl,post+"1");
  assert.equal(result.scan.found,"api_candidate");
  for(const write of ["menu","quote","paste","ready","reserved","mousePressed","mouseReleased","submit"])
    assert.ok(!calls.includes(write),"uncertain preflight with api hit ran write step "+write);
});
