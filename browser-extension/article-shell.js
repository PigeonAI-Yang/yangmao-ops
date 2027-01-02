(() => {
  const home="https://x.com/compose/articles";
  const editor=/^https:\/\/x\.com\/compose\/articles\/edit\/(\d{15,20})\/?(?:[?#].*)?$/;
  const editorUrl=u=>{
    const m=typeof u==="string"?editor.exec(u):null;
    return m?"https://x.com/compose/articles/edit/"+m[1]:null;
  };
  const snowflakeMs=id=>{
    try{return Number((BigInt(id)>>22n)+1288834974657n);}catch{return null;}
  };
  const published=/^https:\/\/x\.com\/ymtuanlive\/status\/\d{15,20}(?:[?#].*)?$/i;
  const sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms));
  async function until(read,ms,reason){
    const end=Date.now()+ms;
    do {
      const result=await read();
      if(result)return result;
      await sleep(700);
    } while(Date.now()<end);
    throw Error(reason);
  }
  // 正文签名（忽略 key、零宽占位字符和无正文 unstyled 块）：粘贴前后比对，
  // 签名没变=编辑器零插入或完整回滚；atomic 空块保留，图片缺失不会混进来。
  const blockSig=blocks=>blocks
    .filter(b=>b.type!=="unstyled"||(b.text||"").replace(/\u200b/g,"").trim())
    .map(b=>b.type+"\u0001"+(b.text||"").replace(/\u200b/g,"")).join("\u0002");

  // Serialized by chrome.scripting. No caller-supplied selectors or expressions.
  // 身份证明已迁 identity-proof.js（12-20 testid 灭绝重建）：identitySrc 由
  // SW 侧 YangmaoIdentityProof.source 传入，页内 eval 取回（单源无副本）。
  function page(action,url,identitySrc,identityProof){
    try{
    const stripSlash=u=>String(u||"").replace(/\/+(?=[?#]|$)/,"");
    const here=stripSlash(location.href), want=stripSlash(url);
    if(here!==want&&!here.startsWith(want+"?")&&!here.startsWith(want+"#"))throw Error("page_changed");
    const buttons=root=>[...root.querySelectorAll("button,[role=button]")];
    const label=b=>(b.getAttribute("aria-label")||b.innerText||"").trim();
    const dialogs=document.querySelectorAll('[role="dialog"]');
    if(["create","publish","confirm"].includes(action)){
      let proof;
      try{
        if(identityProof&&typeof identityProof==="object"&&typeof identityProof.verdict==="string")proof=identityProof;
        else{const fn=(0,eval)("("+(identitySrc||"")+")");
        proof=fn("@ymtuanlive",location.href)||{verdict:"unconfirmed"};}
      }catch(e){proof={verdict:"unconfirmed",error:String(e&&e.message||e).slice(0,80)};}
      if(proof.verdict==="wrong")throw Error("wrong_account");
      // The shared reader marks any modal unconfirmed. Modal layout can hide
      // every positive account anchor; exact URL plus no contradiction is fixed evidence.
      const expectedConfirm=action==="confirm"&&dialogs.length===1&&proof.dialogs===1&&
        proof.verdict==="unconfirmed"&&proof.account==="@ymtuanlive"&&proof.exact_url===true&&
        proof.url===location.href&&proof.contradictions===0;
      if(proof.verdict!=="confirmed"&&!expectedConfirm){
        if(action==="create")return false;
        throw Error(proof.verdict==="uncertain"?"account_uncertain":"account_unconfirmed");
      }
    }
    if(action==="create"||action==="create_scan"){
      const createLabel=/^(?:create|write|new article|撰写|撰寫|创建|創建|新建|写文章|寫文章|compose articles?)$/i;
      const composePath=/^\/compose\/articles\/?(?:[?#]|$)/;
      const editPath=/^\/compose\/articles\/edit\/(\d{15,20})(?:[/?#]|$)/;
      const pathOf=el=>{try{return new URL(el.getAttribute("href")||"",location.href).pathname;}catch{return "";}};
      const createResolution=()=>{
        const aria=buttons(document).filter(b=>b.getAttribute("aria-label")==="create");
        if(aria.length===1)return {target:aria[0],via:"aria_create",counts:{aria_create:1}};
        if(aria.length>1)return {target:null,via:null,counts:{aria_create:aria.length}};
        const empty=[...document.querySelectorAll('a[data-testid="empty_state_button_text"]')];
        if(empty.length===1)return {target:empty[0],via:"empty_state",counts:{empty_state:1}};
        if(empty.length>1)return {target:null,via:null,counts:{empty_state:empty.length}};
        // 12-23 新 DOM（testid 灭绝）：文章列表页主区有唯一「撰写」按钮。
        // 主区 create 语义按钮 exactly-1 优先（nav 的「文章」链接指向本页，点了原地无操作）。
        // 同页 compose/articles 链接不再当作创建控件（无论是否在 nav，点自链都是 no-op）；
        // 只允许剩余候选里的语义新建控件 exactly-1。多候选一律 false 不动作。
        const mainScope=[...document.querySelectorAll('main button,main [role="button"],main a[href],[role="main"] button,[role="main"] [role="button"],[role="main"] a[href]')].filter(el=>!el.closest("nav"));
        const mainCreate=mainScope.filter(el=>createLabel.test(label(el)));
        if(mainCreate.length===1)return {target:mainCreate[0],via:"main_label",counts:{main_create:1}};
        const scoped=[...document.querySelectorAll('main a[href],main button,main [role="button"],nav a[href],nav button,nav [role="button"],[role="navigation"] a[href],[role="navigation"] button,[role="navigation"] [role="button"]')];
        const inNav=el=>!!el.closest('nav,[role="navigation"]');
        const navSelf=scoped.filter(el=>inNav(el)&&composePath.test(pathOf(el)));
        const candidates=scoped.filter(el=>!(inNav(el)&&composePath.test(pathOf(el))));
        const dest=candidates.filter(el=>composePath.test(pathOf(el)));
        const labeled=candidates.filter(el=>createLabel.test(label(el)));
        const counts={compose_dest:dest.length,labeled:labeled.length,nav_self:navSelf.length};
        const target=labeled.length===1?labeled[0]:null;
        return {target,via:target?"labeled":null,counts};
      };
      const clickTarget=target=>{
        if(typeof HTMLAnchorElement!=="undefined"&&target instanceof HTMLAnchorElement){
          const r=target.getBoundingClientRect();
          for(const type of ["pointerdown","mousedown","pointerup","mouseup","click"])
            target.dispatchEvent(new MouseEvent(type,{bubbles:true,cancelable:true,view:window,clientX:r.x+r.width/2,clientY:r.y+r.height/2}));
        }else target.click();
      };
      const targetSummary=el=>el?{
        tag:String(el.tagName||"").toLowerCase(),
        label:label(el).slice(0,80),
        aria:(el.getAttribute("aria-label")||"").slice(0,80),
        text:(el.innerText||"").trim().slice(0,80),
        href:(()=>{try{const raw=el.getAttribute("href");return raw?new URL(raw,location.href).pathname:null;}catch{return null;}})(),
        inNav:!!el.closest('nav,[role="navigation"]'),
      }:null;
      const resolution=createResolution();
      if(action==="create_scan"){
        const ids=[...new Set([...document.querySelectorAll("a[href]")].map(a=>{
          const m=editPath.exec(pathOf(a));
          return m?m[1]:null;
        }).filter(Boolean))].sort();
        return {
          ids,
          control:!!resolution.target,
          via:resolution.via,
          counts:resolution.counts,
          target:targetSummary(resolution.target),
          busy:document.querySelectorAll('[aria-busy="true"],[role="progressbar"],[data-testid*="skeleton" i]').length>0,
          ready:document.readyState,
          dialogs:document.querySelectorAll('[role="dialog"],[role="alertdialog"]').length,
        };
      }
      if(!resolution.target)return {ok:true,clicked:false,via:null,counts:resolution.counts};
      clickTarget(resolution.target);
      return {ok:true,clicked:true,via:resolution.via,counts:resolution.counts,target:targetSummary(resolution.target)};
    }
    if(action==="cover"){
      const view=document.querySelector('[data-testid="twitterArticleReadView"]')||
        document.querySelector('article')||document.querySelector('main,[role="main"]');
      const title=view?.querySelector('[data-testid="twitter-article-title"],h1,h2,h3,[role="heading"]');
      const img=title&&[...view.querySelectorAll("img")].find(i=>
        (i.currentSrc||i.src).includes("pbs.twimg.com/media/")&&(i.compareDocumentPosition(title)&Node.DOCUMENT_POSITION_FOLLOWING));
      return {readView:!!view,confirmed:!!img,coverBeforeTitle:!!img,coverUrl:img?.currentSrc||img?.src||null};
    }
    if(action==="dialog")return dialogs.length===1;
    if(action==="publish"||action==="confirm"){
      if(dialogs.length!==(action==="publish"?0:1))throw Error("unexpected_dialog");
      const candidates=buttons(dialogs[0]||document).filter(b=>["发布","Publish"].includes(label(b))&&b.offsetParent!==null&&!b.disabled&&b.getAttribute("aria-disabled")!=="true");
      if(candidates.length!==1)throw Error("publish_control_not_unique");
      candidates[0].click();
      return true;
    }
    throw Error("invalid_page_action");
    }catch(error){
      if(action==="confirm")return {ok:false,error:String(error&&error.message||error).slice(0,120)};
      throw error;
    }
  }

  async function execute(packet,check,stops){
    const {parseNote,xEngine,waitForBlocks,expectedTexts,compareBlocks,probeServerReadback}=globalThis.YangmaoArticleCore;
    const quote=packet.quote;
    const readback=Object.hasOwn(packet,"readDraft");
    if(readback&&(!packet.verifyOnly||quote||!editor.test(packet.readDraft)||packet.note!=="read-only"))
      throw Error("invalid_readback");
    const parsed=parseNote(readback?packet.sourceNote:packet.note);
    const expected=parsed.segments.filter(s=>s.type==="html").flatMap(expectedTexts);
    const images=parsed.segments.filter(s=>s.type==="image");
    const cover=parsed.coverRef&&packet.media[parsed.coverRef];
    if(!quote&&(!parsed.title||[...parsed.title].length>100||!expected.length||typeof packet.verifyOnly!=="boolean"||
      parsed.segments.some(s=>s.type!=="html"&&s.type!=="image")||
      (parsed.coverRef&&!cover)||images.some(s=>!packet.media[s.ref])))throw Error("incomplete_material");
    await check();
    const win=await YangmaoDesktopIdentity.workWindow();
    const articleWriteish=e=>{
      const text=(e.op||"")+"/"+(e.path||"");
      return /(?:Create|Update|Delete|Publish)/i.test(text)&&/(?:Article|Draft|NoteTweet)/i.test(text);
    };
    const owned=new Map(), outcome={ok:false,stage:"create",cleanup:[],
      env:{window:{id:win.id,focused:win.focused===true}}};
    let main;
    const sameUrl=(cur,want)=>{
      if(!cur||!want)return false;
      const strip=u=>u.replace(/\/+(?=[?#]|$)/,"");
      cur=strip(cur);want=strip(want);
      return cur===want||cur.startsWith(want+"?")||cur.startsWith(want+"#");
    };
    const canonUrl=u=>typeof u==="string"?u.replace(/\?+$/,""):u;
    async function open(url){
      const tab=await chrome.tabs.create({windowId:win.id,url,active:true});
      owned.set(tab.id,url);
      stops.set(tab.id,{});
      return tab;
    }
    async function inspect(id){
      const t=await chrome.tabs.get(id);
      if(!owned.has(id)||t.windowId!==win.id||t.pinned||t.incognito)throw Error("tab_moved");
      const stop=stops.get(id);
      const cause=stop?.reason?stop:stop?.narrow?.find(e=>{
        if(globalThis.YangmaoAccessStops.isViewerBadgeCountsBypass429(e)){
          outcome.badgeWarning={endpoint:e.endpoint,status:429};
          return false;
        }
        return true;
      });
      if(cause||/x\.com\/(?:account\/access|i\/flow\/)/.test(t.url||"")){
        outcome.access={reason:cause?.reason||"access_redirect",status:cause?.http_status,
          endpoint:cause?.endpoint,type:cause?.network?.request_type};
        throw Error("access_stopped");
      }
      return t;
    }
    async function close(id){
      // 任务结束一律关闭自有临时页：草稿在 X 端 autosave，draftUrl 在
      // outcome 里可找回，证据留在 finish 回执/publish-evidence，不留标签。
      if(!owned.has(id))return;
      const urls=[owned.get(id)];
      if(quote)urls.push(quote.postUrl,"https://x.com/compose/post");
      const ledger=globalThis.YangmaoTabLedger;
      const options={created:true,windowId:win.id,urls,
        expectedLane:quote?"x-quote":"x-article",expectedKey:outcome.draftUrl?.split("/").pop()||quote?.postUrl?.split("/").pop()||id,
        reason:[outcome.stage,outcome.error].filter(Boolean).join(":")};
      const result=typeof ledger?.finishAuto==="function"?await ledger.finishAuto(id,options).catch(()=>null):
        await chrome.tabs.remove(id).then(()=>({closed:true}),()=>null);
      outcome.cleanup.push({id,closed:result?.closed===true,reason:result?.reason||null});
      owned.delete(id);
      stops.delete(id);
    }
    async function ensureActive(id){
      let t=await inspect(id);
      for(let k=0;k<3&&!t.pendingUrl&&sameUrl(t.url,owned.get(id))&&!t.active;k++){
        try{await chrome.tabs.update(id,{active:true});}catch(e){}
        await sleep(180);
        t=await inspect(id);
      }
      return t;
    }
    async function invoke(id,func,...args){
      const t=await ensureActive(id);
      if(t.pendingUrl||!sameUrl(t.url,owned.get(id))||!t.active){
        const detail={action:args[0]??null,cur_url:t.url||null,owned_url:owned.get(id)||null,
          pending_url:t.pendingUrl||null,active:t.active===true,status:t.status||null};
        throw Error("tab_changed:"+JSON.stringify(detail));
      }
      let res;
      try{
        [res]=await chrome.scripting.executeScript({target:{tabId:id,frameIds:[0]},world:"MAIN",func,args});
      }catch(error){
        if(args[0]!=="confirm"||!/frame.*removed|context.*destroyed|document.*unloaded/i.test(error.message))throw error;
      }
      if(res?.result===null&&quote)return null;
      if(args[0]==="confirm"){
        let detail=null;
        if(res?.result?.ok===false&&typeof res.result.error==="string")detail=res.result.error.slice(0,120);
        else if(res?.error)detail=String(res.error.description||res.error.message||res.error||"injection_error").slice(0,120);
        if(detail){
          outcome.confirmPageError=detail;
          throw Error("confirm_page_error:"+detail);
        }
      }
      if(res?.result==null&&args[0]==="confirm"){
        // Navigation can discard the result of a click. Resolve it by URL, never a second click.
        outcome.confirmResultLost=true;
        return true;
      }
      if(args[0]==="setCover"&&res?.result?.ok===false&&/^cover_\w+$/.test(res.result.error))
        throw Error(res.result.error);
      if(res?.result==null||res.result?.ok===false)throw Error("editor_action_failed:"+args[0]);
      return res.result;
    }
    const exec=(id,cmd,arg=null)=>invoke(id,xEngine,cmd,arg);
    const act=async action=>{
      let proof=null;
      try{
        const cur=await chrome.tabs.get(main).then(t=>t.url).catch(()=>null);
        const [r]=await chrome.scripting.executeScript({target:{tabId:main,frameIds:[0]},world:"MAIN",func:globalThis.YangmaoIdentityProof.inPage,args:["@ymtuanlive",cur||owned.get(main)]});
        if(r&&r.result&&typeof r.result==="object")proof=r.result;
      }catch(e){}
      if(action==="create"){
        const p=proof||{};
        outcome.createProof={v:p.verdict||null,ex:p.exact_url??null,d:p.dialogs??null,h:p.hits??null,c:p.contradictions??null,u:p.url||null};
      }
      return invoke(main,page,action,owned.get(main),globalThis.YangmaoIdentityProof?.source||"",proof);
    };
    async function ready(id){
      const t=await inspect(id);
      return sameUrl(t.url,owned.get(id))&&!t.pendingUrl&&t.status==="complete";
    }
    try{
      if(quote){
        if(typeof packet.verifyOnly!=="boolean")throw Error("invalid_quote_mode");
        outcome.stage="quote";
        // Quote reconciliation depends on timeline hydration. An owned tab in an
        // unfocused/occluded managed window can remain a zero-link shell even
        // though its text is visible, so activate the window before scanning.
        // This is browser-window activation only; the read-only path still never
        // opens the repost menu or clicks any platform control.
        try{await chrome.windows.update(win.id,{focused:true});}catch(e){}
        try{outcome.env.window.focused=(await chrome.windows.get(win.id)).focused===true;}catch(e){}
        const quotePacket={...quote,readOnly:packet.verifyOnly===true};
        const result=await YangmaoArticleQuote.run(quotePacket,{open,inspect,invoke,check,until,sleep,owned,
          markDirty:id=>{main=id;}});
        return Object.assign(outcome,result);
      }
      if(readback){
        outcome.stage="server_verify";
        outcome.draftUrl=packet.readDraft;
        main=(await open(packet.readDraft)).id;
        await until(async()=>{
          if(!await ready(main))return false;
          const state=await exec(main,"state");
          if(!state.composer||!state.draftOk||state.busy)return false;
          const result=compareBlocks(expected,await exec(main,"texts"));
          const v=outcome.verify={expected:expected.length,actual:result.actual.length,
            missing:result.missing.length,mismatched:result.mismatched.length,title_ok:state.title===parsed.title,
            cover_ok:!cover||state.hasCover,expected_inline:images.length,observed_imgs:state.imgs};
          return !v.missing&&!v.mismatched&&v.title_ok&&v.cover_ok&&v.expected_inline===v.observed_imgs;
        },45000,"server_mismatch");
        await check();
        return Object.assign(outcome,{ok:true,stage:"verified"});
      }
      main=(await open(home)).id;
      let createDiag={}, createBaseline=[], createWaitDiag={};
      const netEvent=e=>({op:e.op||null,status:e.status??null,type:e.type||null,error:e.error||null,path:e.path||null});
      const createOp=e=>{
        const text=(e.op||"")+"/"+(e.path||"");
        return /create/i.test(text)&&/(?:article|draft|notetweet)/i.test(text);
      };
      const writeish=articleWriteish;
      const controlKey=scan=>JSON.stringify({via:scan?.via||null,counts:scan?.counts||{},target:scan?.target||null});
      const noteControl=scan=>{
        const key=controlKey(scan);
        if(createDiag.controlKey!==key){createDiag.controlKey=key;createDiag.controlStable=0;}
        else createDiag.controlStable=(createDiag.controlStable||0)+1;
        return createDiag.controlStable;
      };
      const createNetwork=()=>{
        const ledger=globalThis.YangmaoNetLedger;
        if(typeof ledger?.snapshot!=="function")return {status:"ledger_missing"};
        const mark=createDiag.netMark;
        const events=(ledger.snapshot(main)||[]).filter(e=>!mark||!e.started_at||e.started_at>=mark);
        const pendingEvents=(typeof ledger.pending==="function"?ledger.pending(main):[])
          .filter(e=>!mark||!e.started_at||e.started_at>=mark);
        const creates=events.filter(createOp);
        const createsPending=pendingEvents.filter(createOp);
        return {
          status:creates.some(e=>e.status>=200&&e.status<300)?"create_accepted":creates.length?"create_seen":
            createsPending.length?"create_pending":"no_create_seen",
          writeFree:!events.some(writeish)&&!pendingEvents.some(writeish),
          create:creates.slice(-4).map(netEvent),
          pending:pendingEvents.slice(-4).map(netEvent),
          tail:events.slice(-8).map(netEvent),
        };
      };
      try{
        await until(async()=>{
          const t=await inspect(main);
          createDiag.u=t?.url||null;createDiag.p=t?.pendingUrl||null;createDiag.s=t?.status||null;
          createDiag.a=t?.active??null;createDiag.called=!!createDiag.called;
          if(!t||!sameUrl(t.url,owned.get(main))||t.pendingUrl||t.status!=="complete")return false;
          const scan=await act("create_scan");
          createDiag.scan=scan&&typeof scan==="object"?{
            ids:Array.isArray(scan.ids)?scan.ids.length:null,control:scan.control===true,via:scan.via||null,
            busy:scan.busy===true,ready:scan.ready||null,dialogs:scan.dialogs??null,counts:scan.counts||{},
            target:scan.target||null,
          }:null;
          if(!scan||scan.busy||scan.dialogs||!scan.control||!Array.isArray(scan.ids))return false;
          noteControl(scan);
          const key=scan.ids.join(",");
          if(createDiag.key!==key){createDiag.key=key;createDiag.same=0;return false;}
          createDiag.same=(createDiag.same||0)+1;
          createBaseline=scan.ids.slice();
          createDiag.via=scan.via||null;
          createDiag.clickedAt=Date.now();
          try{createDiag.netMark=new Date(createDiag.clickedAt).toISOString();}catch{createDiag.netMark=null;}
          let result=null,ok=false;
          try{result=await act("create");}catch(e){createDiag.err=String(e.message||e).slice(0,60);throw e;}
          ok=result===true||result?.clicked===true;
          createDiag.called=true;createDiag.act=ok;
          createDiag.click=result&&typeof result==="object"?{clicked:result.clicked===true,via:result.via||null,
            counts:result.counts||{},target:result.target||null}:null;
          outcome.createClick=createDiag.click;
          return ok;
        },30000,"no_create");
      }catch(e){
        if(e.message==="no_create")throw Error(e.message+"@"+JSON.stringify({...createDiag,proof:outcome.createProof||null}));
        throw e;
      }
      const createEvidence=()=>({clickedAt:createDiag.clickedAt||null,netMark:createDiag.netMark||null,
        retried:createDiag.retried===true,retryAt:createDiag.retryAt||null,retryAct:createDiag.retryAct??null,
        via:createDiag.via||null,scan:createDiag.scan||null,click:createDiag.click||null,retryClick:createDiag.retryClick||null});
      let found=null;
      try{
        found=await until(async()=>{
          const t=await inspect(main);
          createWaitDiag={u:t?.url||null,p:t?.pendingUrl||null,s:t?.status||null,a:t?.active??null,
            polls:(createWaitDiag.polls||0)+1,scan:createWaitDiag.scan||null,scanErr:createWaitDiag.scanErr||null};
          if(!t)return false;
          const direct=!t.pendingUrl&&editorUrl(t.url);
          if(direct)return {url:direct,via:"tab_url"};
          if(!t.pendingUrl&&sameUrl(t.url,home)&&t.status==="complete"){
            let scan=null;
            try{scan=await act("create_scan");}catch(e){createWaitDiag.scanErr=String(e.message||e).slice(0,80);}
            if(scan&&Array.isArray(scan.ids)){
              const controlStable=noteControl(scan);
              const fresh=scan.ids.filter(id=>!createBaseline.includes(id));
              const recent=fresh.filter(id=>{
                const stamp=snowflakeMs(id);
                return stamp!=null&&typeof createDiag.clickedAt==="number"&&stamp>=createDiag.clickedAt-10000;
              });
              const network=createNetwork();
              createWaitDiag.scan={ids:scan.ids.length,fresh,recent,control:scan.control===true,via:scan.via||null,
                busy:scan.busy===true,dialogs:scan.dialogs??null,network:network.status,target:scan.target||null,
                controlStable};
              if(fresh.length===1&&recent.length===1&&network.status==="create_accepted")
                return {url:"https://x.com/compose/articles/edit/"+fresh[0],via:"create_home_diff"};
              const elapsed=typeof createDiag.clickedAt==="number"?Date.now()-createDiag.clickedAt:0;
              if(!createDiag.retried&&elapsed>=8000&&elapsed<=20000&&!recent.length&&network.writeFree&&
                network.status==="no_create_seen"&&scan.control&&controlStable>=1&&!scan.busy&&!scan.dialogs){
                createDiag.retried=true;
                createDiag.retryAt=Date.now();
                const retryResult=await act("create");
                createDiag.retryAct=retryResult===true||retryResult?.clicked===true;
                createDiag.retryClick=retryResult&&typeof retryResult==="object"?{clicked:retryResult.clicked===true,
                  via:retryResult.via||null,counts:retryResult.counts||{},target:retryResult.target||null}:null;
                outcome.createRetryClick=createDiag.retryClick;
                if(createDiag.retryAct){
                  createDiag.clickedAt=Date.now();
                  try{createDiag.netMark=new Date(createDiag.clickedAt).toISOString();}catch{createDiag.netMark=null;}
                  createBaseline=scan.ids.slice();
                }
              }
            }
          }
          return false;
        },45000,"no_editor");
      }catch(e){
        if(e.message==="no_editor"){
          let dom=null;
          try{dom=await exec(main,"diag");}catch(x){dom={diagErr:String(x.message||x).slice(0,80)};}
          outcome.createWait={...createWaitDiag,baseline:createBaseline,create:createEvidence(),network:createNetwork(),dom};
        }
        throw e;
      }
      if(!sameUrl((await inspect(main)).url,found.url))await chrome.tabs.update(main,{url:found.url});
      const draftUrl=found.url;
      owned.set(main,draftUrl);
      outcome.draftUrl=draftUrl;
      outcome.createWait={polls:createWaitDiag.polls||0,via:found.via,baseline:createBaseline.length,create:createEvidence()};
      outcome.stage="load";
      const state=()=>exec(main,"state");
      // 窗口级聚焦（统一受管 Chrome 修复）：workWindow 可能命中未聚焦窗口，
      // 后台窗口里 synthetic paste 的 Draft 提交时序不同（与
      // article-transport repairOrderSurgery 同一前提）。聚焦同一窗口并回读
      // focused；页面级 hasFocus/activeElement/Draft selection 由 state.focus
      // 随每次轮询留痕，成功失败都进 outcome。
      async function focusWindow(){
        try{await chrome.windows.update(win.id,{focused:true});}catch(e){
          return {focused:null,error:String(e&&e.message||e).slice(0,120)};}
        try{const w=await chrome.windows.get(win.id);return {focused:w.focused===true};}
        catch(e){return {focused:null,error:String(e&&e.message||e).slice(0,120)};}
      }
      const readWindowFocus=async()=>{try{const w=await chrome.windows.get(win.id);return {focused:w.focused===true};}catch(e){return {focused:null};}};
      const pageFocus=async()=>{const s=await state().catch(()=>null);return s&&s.focus?s.focus:null;};
      await until(()=>ready(main),25000,"editor_not_loaded");
      if(!(await state()).composer){
        await sleep(2000);
        if(!(await state()).composer){
          await chrome.tabs.reload(main);
          await sleep(2000);
        }
      }
      let loadDiag={}, initial;
      try{
        initial=await until(async()=>{
          const rdy=await ready(main);
          let s=null;
          try{s=await state();}catch(e){loadDiag.stateErr=String(e.message||e).slice(0,80);return false;}
          loadDiag={ready:rdy,url:s.url||null,composer:s.composer??null,draftOk:s.draftOk??null,blocks:s.blocks??null,dialogs:s.dialogs??null,busy:s.busy??null};
          return rdy&&s.composer&&s.draftOk&&s;
        },30000,"editor_not_ready");
      }catch(e){
        if(e.message==="editor_not_ready"){
          let d=null;
          try{d=await exec(main,"diag");}catch(x){d={diagErr:String(x.message||x).slice(0,80)};}
          throw Error(e.message+"@"+JSON.stringify({load:loadDiag,diag:d}).slice(0,700));
        }
        throw e;
      }
      if(initial.textBlocks||initial.title||initial.imgs||initial.hasCover)throw Error("not_blank");
      await check();
      outcome.windowFocus=await focusWindow();
      await exec(main,"setTitle",parsed.title);
      if(cover){
        const upload=await exec(main,"setCover",cover);
        const evidence=outcome.coverUpload={via:upload.via,cropSeen:false,applied:false};
        let stableAt;
        // A preview may render before the crop dialog or its enabled button.
        try{
          await until(async()=>{
            const s=await state();
            if(s.dialogs){
              stableAt=undefined;
              if(!evidence.applied){
                const apply=await exec(main,"applyDialog");
                evidence.apply={clicked:apply.clicked===true,crop:apply.crop===true,isCropDialog:apply.isCropDialog===true,
                  dialogs:apply.dialogs??null,dialogCount:apply.dialogCount??null,cropDialogs:apply.cropDialogs??null,
                  appliers:apply.appliers??null,buttons:apply.buttons||[],dialogTitles:apply.dialogTitles||[]};
                evidence.dialogDiag={titles:apply.dialogTitles||[],buttons:apply.buttons||[]};
                if(apply.crop===true)evidence.cropSeen=true;
                evidence.applied=apply.clicked===true;
              }else{
                const scan=await exec(main,"dialogScan");
                evidence.dialogScan={crop:scan.crop===true,isCropDialog:scan.isCropDialog===true,
                  dialogs:scan.dialogs??null,dialogCount:scan.dialogCount??null,cropDialogs:scan.cropDialogs??null,
                  appliers:scan.appliers??null,buttons:scan.buttons||[],dialogTitles:scan.dialogTitles||[]};
                evidence.dialogDiag={titles:scan.dialogTitles||[],buttons:scan.buttons||[]};
              }
              return false;
            }
            if(!s.hasCover||s.busy){stableAt=undefined;return false;}
            stableAt??=Date.now();
            return Date.now()-stableAt>=2000;
          },30000,"cover_pending");
        }catch(e){
          if(e.message==="cover_pending"){
            const final=await state().catch(()=>null);
            if(final)evidence.final={dialogs:final.dialogs??null,hasCover:final.hasCover===true,busy:final.busy===true};
          }
          throw e;
        }
      }
      const loaded=[];
      for(const [index,seg] of parsed.segments.entries()){
        outcome.segment=index+1;
        await check();
        if(seg.type==="image"){
          const before=(await state()).imgs;
          outcome.windowFocus=await focusWindow();
          const imageEvidence={segment:outcome.segment,before:{window:await readWindowFocus(),page:await pageFocus()}};
          (outcome.imageEvidence??=[]).push(imageEvidence);
          // 插图之前先核验已装载正文。Draft 可能在两段之间异步回滚；
          // 不把这步分开时，段前丢文本会被误记成插图改坏正文。
          const preImage=await waitForBlocks(loaded,()=>exec(main,"texts"),sleep,8000);
          imageEvidence.before.expected=loaded.length;
          imageEvidence.before.actual=preImage.actual.length;
          if(preImage.missing.length||preImage.mismatched.length){
            imageEvidence.before.diff={missing:preImage.missing.slice(0,5),mismatched:preImage.mismatched.slice(0,5)};
            throw Error("pre_image_text_reverted");
          }
          await exec(main,"pasteImage",packet.media[seg.ref]);
          await until(async()=>{const s=await state();return s.imgs===before+1&&!s.busy;},60000,"image_missing");
          await sleep(6000);
          // 插图的合成粘贴可能触发 Draft 异步重提交/旧 editorState 回写，
          // 单次读取会读到中间态。轮询到前缀逐字稳定（或超时）再判改写；
          // 与文本分支 waitForBlocks 同一语义，真实改写仍会超时判负。
          const after=await waitForBlocks(loaded,()=>exec(main,"texts"),sleep,15000);
          imageEvidence.after={window:await readWindowFocus(),page:await pageFocus(),
            expected:loaded.length,actual:after.actual.length};
          if(after.missing.length||after.mismatched.length){
            imageEvidence.after.diff={missing:after.missing.slice(0,5),mismatched:after.mismatched.slice(0,5)};
            throw Error("image_changed_text");
          }
        }else{
          const segmentTexts=expectedTexts(seg);
          const before=loaded.slice();
          const imgsBefore=(await state()).imgs;
          const pasteDebug={segment:outcome.segment,attempts:0,zeroInsert:0,missing:0,mismatched:0};
          outcome.pasteDebug=pasteDebug;
          let pasted=false;
          for(let attempt=1;attempt<=3&&!pasted;attempt++){
            // 图片等原子块可能顶在末尾让光标无处安放、粘贴被丢弃，先垫空文本块
            await exec(main,"ensureTail");
            const prePaste=await exec(main,"texts");
            await exec(main,"pasteHTML",seg.html);
            const candidate=before.concat(segmentTexts);
            const result=await waitForBlocks(candidate,()=>exec(main,"texts"),sleep);
            pasteDebug.attempts=attempt;
            pasteDebug.missing=result.missing.length;
            pasteDebug.mismatched=result.mismatched.length;
            let postPaste=null;
            if(!result.missing.length&&!result.mismatched.length){
              // 单次命中不等于落地：X/Draft 可能在 autosave/重提交时把刚粘贴的
              // 片段回滚。沿用原 2 秒静置窗口后连续读两次，读数一致且仍逐字
              // 匹配才允许进入下一段；回滚按本次粘贴失败走同一 retry/undo 路径。
              await sleep(2000);
              const settledFirst=await exec(main,"texts");
              await sleep(250);
              const settledSecond=await exec(main,"texts");
              const consistent=blockSig(settledFirst)===blockSig(settledSecond);
              const settled=compareBlocks(candidate,settledSecond);
              pasteDebug.stability={consistent,missing:settled.missing.length,mismatched:settled.mismatched.length};
              pasteDebug.missing=settled.missing.length;
              pasteDebug.mismatched=settled.mismatched.length;
              postPaste=settledSecond;
              if(consistent&&!settled.missing.length&&!settled.mismatched.length){
                loaded.push(...segmentTexts);
                pasted=true;
                break;
              }
            }
            // 粘贴零插入或静置期完整回滚时编辑器没有保留新 undo 级，此时 undo
            // 会吃掉上一次真实编辑（图片块或前段文字）。签名没变=零插入/完整
            // 回滚，跳过撤销直接重试；签名变了才是真实的部分插入，撤销并核对
            // 恢复到精确前缀。
            postPaste??=await exec(main,"texts");
            if(blockSig(prePaste)===blockSig(postPaste)){
              pasteDebug.zeroInsert++;
              await sleep(500);
              continue;
            }
            // A partial paste must be removed before retrying.  Verify that the
            // editor returned to the exact prefix; otherwise stop rather than
            // stacking duplicate or truncated blocks into the draft.
            const undone=await exec(main,"undo").catch(()=>({ok:false}));
            if(!undone?.ok)throw Error("text_paste_incomplete");
            const restored=await waitForBlocks(before,()=>exec(main,"texts"),sleep,8000);
            if(restored.missing.length||restored.mismatched.length||(await state()).imgs!==imgsBefore)
              throw Error("text_paste_incomplete");
            await sleep(500);
          }
          if(!pasted)throw Error("text_paste_incomplete");
        }
      }
      await exec(main,"cleanup");
      outcome.stage="client_verify";
      async function readEditor(){
        const blocks=await exec(main,"texts");
        const result=compareBlocks(expected,blocks);
        const s=await state();
        return {blocks,result,s};
      }
      async function verifyEditor(postServer=false){
        const {result,s}=await readEditor();
        const evidence={expected:expected.length,actual:result.actual.length,missing:result.missing.length,
          mismatched:result.mismatched.length,title_ok:s.title===parsed.title,cover_ok:!cover||s.hasCover};
        if(postServer)outcome.postServerVerify=evidence;
        else outcome.client=evidence;
        if(!evidence.cover_ok)throw Error(postServer?"post_server_verify_cover_missing":"cover_missing");
        if(result.missing.length||result.mismatched.length||s.title!==parsed.title||s.imgs!==images.length||s.busy)
          throw Error(postServer?"post_server_verify_main_mismatch":"editor_mismatch");
      }
      async function waitForAutosaveIdle(){
        const ledger=globalThis.YangmaoNetLedger;
        const wait=outcome.autosaveWait={status:"waiting",min_quiet_ms:12000,max_wait_ms:35000,polls:0,
          stable_reads:0,network:"unavailable",pending_writes:0};
        const started=Date.now();
        let signature=null,stableSince=null,pendingWrites=0,writeAge=null;
        while(Date.now()-started<wait.max_wait_ms){
          wait.polls++;
          const {blocks,result,s}=await readEditor();
          const complete=!result.missing.length&&!result.mismatched.length&&s.title===parsed.title&&
            s.imgs===images.length&&!s.busy&&(!cover||s.hasCover);
          if(!complete){
            wait.status="editor_unstable";
            wait.failure={missing:result.missing.length,mismatched:result.mismatched.length,
              title_ok:s.title===parsed.title,cover_ok:!cover||s.hasCover,imgs:s.imgs??null,busy:s.busy===true};
            throw Error("editor_autosave_unstable");
          }
          const sig=blockSig(blocks)+"\u0003"+s.title+"\u0003"+s.imgs+"\u0003"+(s.hasCover?"1":"0");
          if(sig!==signature){signature=sig;stableSince=Date.now();wait.stable_reads=1;}
          else wait.stable_reads++;
          writeAge=null;
          if(typeof ledger?.snapshot==="function"){
            const events=ledger.snapshot(main)||[];
            const pending=typeof ledger.pending==="function"?ledger.pending(main)||[]:[];
            const writes=events.filter(articleWriteish);
            const waitingWrites=pending.filter(articleWriteish);
            pendingWrites=waitingWrites.length;
            const ended=writes.map(e=>Date.parse(e.ended_at||"")).filter(Number.isFinite);
            if(ended.length)writeAge=Math.max(0,Date.now()-Math.max(...ended));
            wait.network=writes.length?"write_seen":"no_write_seen";
            wait.pending_writes=pendingWrites;
            wait.write_age_ms=writeAge;
            wait.last_write_status=writes.at(-1)?.status??null;
          }
          const networkQuiet=!pendingWrites&&(writeAge==null||writeAge>=1200);
          if(stableSince!=null&&Date.now()-stableSince>=wait.min_quiet_ms&&networkQuiet){
            wait.status="settled";
            wait.elapsed_ms=Date.now()-started;
            return;
          }
          await sleep(700);
        }
        wait.status="timeout";
        throw Error(pendingWrites?"autosave_write_pending":"autosave_not_idle");
      }
      await verifyEditor();
      outcome.stage="server_verify";
      await waitForAutosaveIdle();
      const staleMain=main;
      await close(staleMain);
      const closure=outcome.cleanup.at(-1);
      outcome.serverVerifyClosure={id:staleMain,closed:closure?.closed===true,reason:closure?.reason||null};
      if(closure?.closed!==true)throw Error("main_close_unconfirmed");
      main=null;
      let probeError;
      const probe=await probeServerReadback({draftUrl,expectCover:!!cover,expect:{texts:expected,title:parsed.title},
        adoptOnPass:true,openTabFn:open,closeTabFn:close,execFn:async(id,cmd)=>{
          if(probeError)throw probeError;
          try{
            if(!await ready(id))return null;
            const value=await exec(id,cmd);
            if(cmd==="state"&&(value.busy||value.imgs!==images.length))return null;
            return value;
          }
          catch(e){probeError=e;throw e;}
        },evaluateFn:async id=>{if(!probeError&&await ready(id))await chrome.tabs.reload(id);}});
      outcome.tries=probe.tries;
      if(probeError||!probe.ok||probe.state.imgs!==images.length){
        const last=probe.tries.findLast(t=>t.hydrated);
        const coverOnly=cover&&last?.hasCover===false&&last.title_ok&&last.imgs===images.length&&
          last.missing===0&&last.mismatched===0;
        throw probeError||Error(coverOnly?"server_cover_missing":"server_mismatch");
      }
      main=probe.probeTabId;
      outcome.serverVerifyTabId=main;
      outcome.verify={...outcome.client,cover_ok:!cover||probe.state.hasCover,observed_imgs:probe.state.imgs,
        expected_inline:images.length,cover_evidence:cover?"server_probe_readback":"no_cover",server_probe_tries:probe.tries.length};
      await check();
      if(!(await ensureActive(main)).active)throw Error("editor_no_longer_active");
      await verifyEditor(true);
      if(packet.verifyOnly)return Object.assign(outcome,{ok:true,stage:"verified"});
      outcome.stage="publish";
      outcome.windowFocus=await focusWindow();
      await act("publish");
      await until(()=>act("dialog"),12000,"publish_dialog_missing");
      await verifyEditor();
      await check("confirm");
      outcome.stage="unknown";
      const netLedger=globalThis.YangmaoNetLedger;
      const netMark=(()=>{try{return new Date().toISOString();}catch{return null;}})();
      await act("confirm");
      outcome.confirmClick={dispatched:true,response:outcome.confirmResultLost===true?"lost":"returned",navigation:"pending"};
      const scanFn=globalThis.YangmaoReadScan?.readScanBatchInPage;
      const compact=s=>String(s??"").replace(/[\u00a0\u202f]/g," ").replace(/\u200b/g,"").replace(/\s+/g,"");
      const units=(s,n)=>[...s].slice(0,n).join("");
      const fingerprint={title:units(compact(parsed.title),24),body:units(expected.map(compact).join(""),32)};
      const draftId=(draftUrl.match(editor)||[])[1]||null;
      const profile="https://x.com/ymtuanlive";
      const articleScan=outcome.articleReadback={method:"profile_timeline_fingerprint"};
      const confirmAt=Date.now();
      let scanTab=null,scanSamples=[],scanErrors=[],scanRounds=0,lastScanReload=0,postHitSource=null;
      if(typeof scanFn!=="function")articleScan.unavailable="scanner_missing";
      else if(!draftId)articleScan.unavailable="draft_id_missing";
      else if(fingerprint.title.length<12||fingerprint.body.length<20)articleScan.unavailable="fingerprint_short";
      async function ensureScanTab(){
        if(scanTab||articleScan.unavailable||articleScan.open_error||Date.now()-confirmAt<5000)return;
        try{
          scanTab=(await open(profile)).id;
          lastScanReload=Date.now();
        }catch(e){articleScan.open_error=String(e&&e.message||e).slice(0,120);}
      }
      async function scanHit(){
        if(!scanTab){
          await ensureScanTab();
          if(!scanTab)return null;
        }
        try{
          if(!await ready(scanTab))return null;
          const batch=await invoke(scanTab,scanFn);
          scanRounds++;
          const posts=Array.isArray(batch?.posts)?batch.posts:[];
          const candidates=posts.filter(p=>{
            if(String(p?.author||"").toLowerCase()!=="ymtuanlive"||!published.test(p?.url||""))return false;
            const text=compact(p.text);
            if(!text.includes(fingerprint.title)||!text.includes(fingerprint.body))return false;
            try{return BigInt(p.status_id)>BigInt(draftId);}catch{return false;}
          });
          scanSamples.push({round:scanRounds,posts:posts.length,candidates:candidates.map(p=>p.status_id).slice(0,4)});
          scanSamples=scanSamples.slice(-6);
          if(articleScan.ambiguous)return null;
          if(candidates.length===1)return candidates[0].url;
          if(candidates.length>1)articleScan.ambiguous=candidates.map(p=>p.status_id).slice(0,4);
          if(Date.now()-lastScanReload>=12000){
            lastScanReload=Date.now();
            try{await chrome.tabs.reload(scanTab);}catch(e){}
          }
        }catch(e){
          const message=String(e&&e.message||e).slice(0,120);
          if(scanErrors.length<3&&!scanErrors.includes(message))scanErrors.push(message);
        }
        return null;
      }
      function confirmNetwork(){
        if(typeof netLedger?.snapshot!=="function")return {status:"ledger_missing"};
        const events=(netLedger.snapshot(main)||[])
          .filter(e=>!netMark||!e.ended_at||e.ended_at>=netMark)
          .map(e=>({op:e.op||null,type:e.type||null,status:e.status??null,error:e.error||null})).slice(-12);
        const writes=events.filter(e=>/^(?:ArticleEntity(?:DraftCreate|Update\w*|Publish)|Create|Publish|Update)/i.test(e.op||""));
        const publish=events.filter(e=>/^(?:ArticleEntityPublish|Create(?:Note)?Tweet|PublishArticle|CreateArticle)$/i.test(e.op||""));
        return {status:publish.some(e=>e.status>=200&&e.status<300)?"publish_accepted":
          publish.length?"publish_seen":writes.some(e=>e.status>=200&&e.status<300)?"write_accepted":
          writes.length?"write_seen":"no_write_seen",
          publish:publish.slice(0,4),writes:writes.slice(0,4),tail:events.slice(-8)};
      }
      function settleReadback(){
        outcome.confirmNetwork=confirmNetwork();
        articleScan.rounds=scanRounds;
        if(scanSamples.length)articleScan.samples=scanSamples;
        if(scanErrors.length)articleScan.errors=scanErrors;
      }
      let postUrl;
      try{
        postUrl=await until(async()=>{
          const t=await inspect(main);
          if(!t.pendingUrl&&published.test(t.url)){
            postHitSource="tab_status_url";
            return canonUrl(t.url);
          }
          const hit=await scanHit();
          if(hit){
            postHitSource="profile_timeline_fingerprint";
            return hit;
          }
          return false;
        },60000,"post_unknown");
      }catch(error){
        outcome.confirmClick.navigation="missing";
        settleReadback();
        throw error;
      }
      settleReadback();
      outcome.confirmClick.navigation=postHitSource==="tab_status_url"?"status_url":"missing";
      outcome.confirmClick.readback=postHitSource;
      if(postHitSource==="profile_timeline_fingerprint"){
        articleScan.matched=postUrl;
        try{
          await chrome.tabs.update(scanTab,{url:postUrl});
          owned.set(scanTab,postUrl);
          main=scanTab;
          outcome.readbackNavigated=true;
        }catch(e){articleScan.navigation_error=String(e&&e.message||e).slice(0,120);}
      }else owned.set(main,postUrl);
      outcome.postUrl=postUrl;
      if(cover){
        outcome.liveCover={confirmed:false};
        // 发布落地页可能还在导航（pendingUrl）或尚未激活，首次 act("cover") 会抛
        // tab_changed；按 25s 窗口重试到页面就绪，绝不把瞬态导航当成封面缺失。
        const coverEnd=Date.now()+25000;
        do{
          try{
            const t=await ensureActive(main);
            if(!t.pendingUrl&&sameUrl(t.url,owned.get(main))&&t.status==="complete"){
              const seen=await act("cover");
              outcome.liveCover=seen.confirmed?seen:{...seen,confirmed:false};
              if(outcome.liveCover.confirmed)break;
            }else outcome.liveCover={...outcome.liveCover,confirmed:false,error:"tab_changed"};
          }catch(e){
            outcome.liveCover={...outcome.liveCover,confirmed:false,error:String(e&&e.message||e).slice(0,120)};
            if(e.message==="access_stopped")break;
          }
          await sleep(700);
        }while(Date.now()<coverEnd);
        if(!outcome.liveCover.confirmed&&!outcome.liveCover.error)outcome.liveCover.error="cover_unconfirmed";
      }
      return Object.assign(outcome,{ok:true,stage:"published"});
    }catch(e){
      return Object.assign(outcome,{error:e.message});
    }finally{
      for(const id of [...owned.keys()])await close(id);
    }
  }

  function create({engine,pairingToken,reloading,stops}){
    let busy=false;
    async function poll(){
      if(busy||reloading()||engine()!=="chrome")return;
      busy=true;
      try{
        const token=await pairingToken();
        if(!token)return;
        const browser=await YangmaoDesktopIdentity.caller(engine());
        async function call(action,key,outcome){
          const response=await fetch("http://127.0.0.1:8774/api/article-shell",{
            method:"POST",redirect:"error",signal:AbortSignal.timeout(12000),
            headers:{"Content-Type":"application/json","X-YM-Extension-Pairing":token},
            body:JSON.stringify({action,key,browser,outcome})});
          if(!response.ok)throw Error("article_shell_"+response.status);
          return response.json();
        }
        const {key,packet}=await call("next");
        if(!key||!packet)return;
        const outcome=await execute(packet,(action="check")=>call(action,key),stops).catch(e=>({ok:false,error:e.message}));
        await call("finish",key,outcome);
      }finally{busy=false;}
    }
    return {poll,busy:()=>busy};
  }
  globalThis.YangmaoArticleShell={create,execute};
})();
