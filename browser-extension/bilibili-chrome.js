(() => {
  const ORIGIN="https://member.bilibili.com";
  const LIST=ORIGIN+"/platform/upload-manager/article";
  const SPACE="https://space.bilibili.com/";
  const BV=/^BV[a-zA-Z0-9]{10}$/;
  const SLOTS=new Set(["scheduled-bili-evening","scheduled-bili-late"]);
  const STOP=new Set(["login","login_required","forbidden","rate_limit","challenge","verification_required","access_stop"]);
  const IDENTITY=new Set(["creator_own_work_list_bv_match","creator_self_space_redirect","creator_avatar_space_link","creator_avatar_popover_space_link",
    "creator_avatar_popover_space_value","creator_avatar_uid_attribute",
    "creator_avatar_panel_uid_attribute","creator_runtime_uid",
    "current_account_menu_space_link"]);

  function dayAt(ms) {
    const parts=new Intl.DateTimeFormat("en-CA",{timeZone:"Asia/Shanghai",year:"numeric",month:"2-digit",day:"2-digit"})
      .formatToParts(new Date(ms));
    return ["year","month","day"].map(key=>parts.find(part=>part.type===key).value).join("-");
  }

  function packetTarget(packet) {
    const t=packet?.target;
    const now=Date.now(),due=Date.parse(packet?.planned_at),published=Date.parse(t?.published_at);
    const search=Array.isArray(t?.titles)&&t.titles.length>0&&t.titles.every(s=>typeof s==="string"&&s.trim())
      &&t.work_id===""&&t.url==null&&t.published_at==null;
    const prior=BV.test(t?.work_id||"")&&Array.isArray(t?.titles)&&typeof t?.verified_list_title==="string"&&t.titles.includes(t.verified_list_title);
    const manual=packet?.manual_supplement===true&&/^manual-bili-[A-Za-z0-9-]{1,48}$/.test(packet.slot||"")&&Number.isSafeInteger(packet.source_task_run)&&packet.source_task_run>0&&!search&&!prior;
    if(packet?.purpose!=="bilibili_creator_capture"||(!SLOTS.has(packet.slot)&&!manual)||
      typeof packet.lease!=="string"||!packet.lease||
      !Number.isFinite(due)||due>now||dayAt(due)!==packet.business_day||dayAt(now)!==packet.business_day||
      (!search&&!prior&&(!Number.isFinite(published)||published>due))||!/^[1-9]\d{0,23}$/.test(t?.account||"")||
      (!search&&(!BV.test(t?.work_id||"")||!/^https:\/\/www\.bilibili\.com\/video\/BV[a-zA-Z0-9]{10}\/?$/.test(t?.url||"")||
      t.url.replace(/\/$/,"")!=="https://www.bilibili.com/video/"+t.work_id))||
      !/^\d{4}-\d{2}-\d{2}$/.test(t.episode||"")||(!search&&!prior&&!/^[0-9a-f]{64}$/i.test(t.receipt_sha256||"")))
      return null;
    return {...t};
  }

  function analysisUrl(raw,bvid) {
    try {
      const u=new URL(raw);
      if(u.origin!==ORIGIN||u.username||u.password||u.hash||
        !/^\/platform\/[\w/-]*(?:analysis|analytics|data)[\w/-]*$/i.test(u.pathname))return null;
      const workIds=[...u.searchParams].filter(([key])=>key.toLowerCase()==="bvid").map(([,value])=>value);
      workIds.push(...u.pathname.split("/").filter(part=>BV.test(part)));
      return workIds.length>0&&workIds.every(id=>id===bvid)?u.href:null;
    }catch{return null;}
  }
  function receiptUrl(raw){
    try{
      const u=new URL(raw);
      if(u.origin!==ORIGIN)return null;
      const safe=new URL(ORIGIN);
      safe.pathname=u.pathname;
      for(const [key,id] of u.searchParams)if(key.toLowerCase()==="bvid"&&BV.test(id))safe.searchParams.set("bvid",id);
      return safe.href;
    }catch{return null;}
  }
  function savedSurface(raw){
    if(!raw)return raw;
    const value={...raw};
    if(value.backend_url)value.backend_url=receiptUrl(value.backend_url);
    if(value.analysis_entry?.url)value.analysis_entry={...value.analysis_entry,url:receiptUrl(value.analysis_entry.url)};
    return value;
  }

  function boundSelfAvatarPoint(expected){
    if(window!==window.top||location.href!==expected.url||document.readyState==="loading")return null;
    const visible=node=>node.getClientRects().length&&!node.closest('[hidden],[inert],[aria-hidden="true"]')&&
      getComputedStyle(node).visibility==="visible";
    const choices=[...document.querySelectorAll('a.avatar.el-popover__reference')].filter(a=>
      visible(a)&&a.closest('header,[role="banner"],.bcc-header,.header')&&a.querySelector("img")&&
      a.parentElement?.classList.contains("el-popover__reference-wrapper"));
    if(choices.length!==1||choices[0].href!=="https://space.bilibili.com/"||
      [...document.querySelectorAll('[role="dialog"]')].some(visible))return null;
    const a=choices[0],r=a.getBoundingClientRect(),x=r.left+r.width/2,y=r.top+r.height/2;
    return r.width>0&&r.height>0&&x>=0&&y>=0&&x<innerWidth&&y<innerHeight&&
      a.contains(document.elementFromPoint(x,y))?{x,y,href:a.href}:null;
  }

  function validNumbers(result,want,surface) {
    const source=surface==="analysis"?"bilibili_creator_analysis":"bilibili_creator_visible_work_row";
    if(result.status!=="observed")return result;
    if(result.uid!==want.account||!IDENTITY.has(result.identity_source)||result.bvid!==want.work_id||
      result.source!==source||!Array.isArray(result.metrics)||!result.metrics.length||
      result.metrics.some(field=>!field||typeof field.label!=="string"||!field.label||
        typeof field.raw!=="string"||!/^\d+(?:\.\d+)?$/.test(field.value)||
        ![null,"%","秒","分钟","小时","次","个","人"].includes(field.unit)))
      return {status:surface==="analysis"?"analysis_evidence_unconfirmed":"work_list_evidence_unconfirmed"};
    return result;
  }

  function readPublicVideo(args){
    const end=(status,fields={})=>JSON.stringify({status,...fields});
    const shown=n=>n.getClientRects().length&&!n.closest('[hidden],[aria-hidden=true]')&&getComputedStyle(n).visibility!=="hidden";
    if(location.href!==args.url)return end("target_changed");
    const notices=[...document.querySelectorAll('h1,h2,[role="alert"],[role="dialog"]')].filter(shown).map(n=>n.innerText.trim());
    if(notices.some(s=>/^(请完成验证|安全验证|验证码|访问受限|风控校验失败)/.test(s)))return end("verification_required");
    if(notices.some(s=>/^(请先登录|扫码登录)/.test(s)))return end("login_required");
    const authors=[...document.querySelectorAll('.up-info-container a.up-name,.up-info a.up-name,a.up-name[href]')].filter(shown);
    if(!authors.length||!authors.every(a=>a.href.replace(/\?.*$/,"").replace(/\/$/,"")==="https://space.bilibili.com/"+args.uid))return end("public_author_unconfirmed");
    const counts=[...document.querySelectorAll('.video-info-detail .view,.video-info-detail .view-text,.video-info-detail-list .view-text')].filter(shown)
      .map(n=>n.getAttribute('title')||n.innerText).map(s=>s.trim().match(/^(?:总播放数?[:：]?\s*|播放量[:：]?\s*)?([0-9]+(?:,[0-9]{3})*)(?:\s*次)?$/)?.[1]).filter(Boolean);
    const unique=[...new Set(counts.map(s=>Number(s.replaceAll(",",""))))];
    if(unique.length!==1||!Number.isSafeInteger(unique[0]))return end("public_count_unavailable");
    return end("observed",{uid:args.uid,bvid:args.bvid,url:args.url,plays:unique[0],source:"public_video_page"});
  }

  async function capture(packet,adapter) {
    const want=packetTarget(packet);
    if(!want)return {status:"scheduled_target_unconfirmed",analysis:{status:"analysis_not_attempted",reason:"scheduled_target_unconfirmed"}};
    const admit=async()=>{
      const decision=await adapter.guard(packet);
      if(decision?.allowed===true)return null;
      return decision?.stop&&STOP.has(decision.stop.status)?decision.stop:{status:"capture_not_authorized"};
    };
    const current=async(tab,doc,url)=>{
      const status=await adapter.current(tab,url,doc);
      if(status?.stop&&STOP.has(status.stop.status))return status.stop;
      if(status?.document_id!==doc||status?.url!==url)
        return {status:"backend_route_unconfirmed",route_stage:status?.route_stage||"reader_document_unconfirmed"};
      return null;
    };
    const opened=async(tab,href)=>{
      const status=await adapter.navigate(tab,href);
      if(status?.stop&&STOP.has(status.stop.status))return {error:status.stop};
      if(status?.url!==href||typeof status?.document_id!=="string"||!status.document_id)
        return {error:{status:"backend_route_unconfirmed",route_stage:status?.route_stage||"navigation_unconfirmed"}};
      return {document_id:status.document_id};
    };
    const read=async(tab,doc,args,readFunc)=>{
      const refuse=await admit()||await current(tab,doc,args.url);
      if(refuse)return refuse;
      let reply;
      try{reply=await adapter.evaluate(tab,doc,readFunc,args);}
      catch{
        const stop=await current(tab,doc,args.url);
        return stop||{status:"backend_route_unconfirmed",route_stage:"reader_injection_unavailable"};
      }
      if(reply?.document_id!==doc){
        const stop=await current(tab,doc,args.url);
        return stop||{status:"backend_route_unconfirmed",route_stage:"reader_document_changed"};
      }
      let value=reply.value;
      if(readFunc!==boundSelfAvatarPoint){
        try {value=JSON.parse(value);}
        catch {return {status:"observer_error"};}
        if(STOP.has(value?.status))return value;
      }
      const stop=await current(tab,doc,args.url);
      return stop||value;
    };
    let selfSpace=null;
    const readCreator=async(tab,doc,args)=>{
      const raw=await read(tab,doc,selfSpace?.status==="matched"?{...args,self_space_uid:want.account}:args,BiliChromeView);
      return raw.identity_source==="creator_self_space_redirect"?{...raw,self_space:selfSpace}:raw;
    };
    const observed=(raw,url)=>({...raw,backend_url:url,observed_at:new Date().toISOString(),engine:"chrome"});
    let ownedTab=null;
    async function publicPage(tab){
      if(!await adapter.publicAllowed?.())return {status:"public_permission_unavailable"};
      const url="https://www.bilibili.com/video/"+want.work_id+"/";
      const stop=await admit();if(stop)return stop;
      const openedPage=await opened(tab,url);if(openedPage.error)return openedPage.error;
      const obs=await read(tab,openedPage.document_id,{url,uid:want.account,bvid:want.work_id},readPublicVideo);
      return {...obs,observed_at:new Date().toISOString()};
    }
    let list=null,surface="work_list";
    function result(workList,analysis) {
      const status=workList.status;
      const stopped=STOP.has(status)?workList:STOP.has(analysis?.status)?analysis:null;
      return {...savedSurface(workList),public_surface:{status:"not_read"},engine:"chrome",self_space:selfSpace,analysis:savedSurface(analysis),
        access_stop:stopped?{status:stopped.status,http_status:[401,403,429].includes(stopped.http_status)?stopped.http_status:null}:null};
    }
    const absent=(why)=>({status:"analysis_not_attempted",reason:why});
    const stopEarly=(raw)=>result(raw,absent(raw.status));
    async function creator(){try {
      const guard=await admit();
      if(guard)return stopEarly(guard);
      // On an ambiguous return after claim, the caller must not call capture again.
      const tab=await adapter.reserve(packet);
      if(!Number.isSafeInteger(tab)||tab<0)return stopEarly({status:"chrome_tab_unavailable"});
      ownedTab=tab;
      const guardBeforeList=await admit();
      if(guardBeforeList)return stopEarly(guardBeforeList);
      const first=await opened(tab,LIST);
      if(first.error)return stopEarly(first.error);
      const doc=first.document_id;
      const args={url:LIST,fixture:false,background:true,uid:want.account,bvid:want.work_id,titles:want.titles,surface:"work_list"};
      list=await readCreator(tab,doc,args);
      if(STOP.has(list.status))return stopEarly(observed(list,LIST));
      if(list.status==="account_mismatch")return stopEarly(observed(list,LIST));
      if(["bili-self-space-v1","bili-creator-row-v1","bili-ready-row-v1"].includes(packet.identity_protocol)||list.status==="account_unconfirmed"){
        if(typeof adapter.openSelfSpace!=="function")return stopEarly(observed(list,LIST));
        let point=null,hoverAttempted=false;
        // A completed top-level navigation can precede the SPA header mount.
        // Only re-read the already owned, document-pinned page; never re-open it.
        for(let n=0;n<=20;n++){
          if(STOP.has(list.status)||list.status==="account_mismatch"||
            (list.diagnostic?.creator_avatar_controls??0)>1)break;
          // The bound popover may mount after the first document read.
          // Scheduled and manual reads share the same single identity probe.
          if(!packet.identity_protocol&&!hoverAttempted&&list.status==="account_unconfirmed"&&list.may_hover_avatar){
            hoverAttempted=true;
            const menu=await readCreator(tab,doc,{...args,action:"avatar_hover_once"});
            if(menu.status!=="account_unconfirmed")return stopEarly(observed(menu,LIST));
            if(menu.menu_action==="dispatched"){
              for(let i=0;i<6&&list.status==="account_unconfirmed";i++){
                await new Promise(resolve=>setTimeout(resolve,250));
                list=await readCreator(tab,doc,args);
              }
              if(STOP.has(list.status)||list.status==="account_mismatch")return stopEarly(observed(list,LIST));
              if(list.uid===want.account&&IDENTITY.has(list.identity_source))break;
              if(list.status!=="account_unconfirmed"||(list.diagnostic?.creator_avatar_controls??0)>1)break;
            }
          }
          point=await read(tab,doc,args,boundSelfAvatarPoint);
          if(point?.status)return stopEarly(observed(point,LIST));
          if(point?.href===SPACE||n===20||
             (!packet.identity_protocol&&list.uid===want.account&&IDENTITY.has(list.identity_source)))break;
          await new Promise(resolve=>setTimeout(resolve,500));
          list=await readCreator(tab,doc,args);
        }
        if(STOP.has(list.status)||list.status==="account_mismatch")return stopEarly(observed(list,LIST));
        if(packet.identity_protocol||list.uid!==want.account||!IDENTITY.has(list.identity_source)){
          selfSpace=point?.href===SPACE?await adapter.openSelfSpace(tab,doc,want.account,point):
            {status:"control_unconfirmed",creator_url:LIST};
          if(selfSpace.stop)return stopEarly({...list,...selfSpace.stop});
          if(selfSpace.status!=="matched")return stopEarly({...list,status:selfSpace.status==="mismatch"?"account_mismatch":"account_unconfirmed"});
          list=await readCreator(tab,doc,args);
        }
        for(let n=0;n<20&&["work_unconfirmed","metric_unconfirmed"].includes(list.status);n++){
          // Wait for the current document's list to render; never navigate again.
          await new Promise(resolve=>setTimeout(resolve,500));
          list=await readCreator(tab,doc,args);
        }
      }
      if(STOP.has(list.status))return stopEarly(observed(list,LIST));
      if(list.identity_source==="creator_navigation_space_link")
        return stopEarly(observed({status:"account_unconfirmed",reason:"navigation_identity_not_bound",
          diagnostic:list.diagnostic},LIST));
      const hasIdentity=list.uid===want.account&&IDENTITY.has(list.identity_source);
      if(!want.work_id){
        if(!hasIdentity||!want.titles.includes(list.discovered_title)||!BV.test(list.bvid||"")||
            list.discovered_url!=="https://www.bilibili.com/video/"+list.bvid||list.published_row!==true)
          return stopEarly(observed({status:hasIdentity?"work_unconfirmed":list.status,diagnostic:list.diagnostic},LIST));
        want.work_id=list.bvid; args.bvid=list.bvid;
        adapter.bindDiscovered?.(list.bvid);
      }
      list=observed(validNumbers(list,want,"work_list"),LIST);
      if(!hasIdentity)return stopEarly(list);
      // Save the verified list observation before any analysis navigation.
      if(Number.isSafeInteger(packet.task_run)&&list.status==="observed"){
        if(typeof adapter.checkpoint!=="function")return result(list,{status:"analysis_not_attempted",reason:"observer_error"});
        const saved=await adapter.checkpoint(packet,list);
        if(saved?.recorded!==true)return result(list,{status:"analysis_not_attempted",reason:"observer_error"});
      }
      const entry=list.analysis_entry;
      const link=entry?.status==="identified"?analysisUrl(entry.url,want.work_id):null;
      if(["work_unconfirmed","metric_unconfirmed"].includes(list.status)&&!link&&!["bili-self-space-v1","bili-creator-row-v1","bili-ready-row-v1"].includes(packet.identity_protocol)){
        const archives=await readCreator(tab,doc,{...args,action:"archives_once"});
        if(STOP.has(archives.status))return stopEarly({...list,status:archives.status,http_status:archives.http_status,
          archive_status:archives.status});
        list.archive_lookup=archives;
      }
      if(!link)return result(list,entry?.status==="identified"?
        {status:"analysis_entry_unconfirmed"}:(entry||absent(list.status)));
      surface="analysis";
      const guardBeforeAnalysis=await admit()||await current(tab,doc,LIST);
      if(guardBeforeAnalysis)return result(list,guardBeforeAnalysis);
      const analysis=await opened(tab,link);
      if(analysis.error)return result(list,analysis.error);
      const raw=await readCreator(tab,analysis.document_id,{...args,url:link,surface:"analysis"});
      return result(list,observed(validNumbers(raw,want,"analysis"),link));
    }catch {
      const failure={status:"observer_error",phase:surface};
      return list?result(list,surface==="analysis"?failure:absent(failure.status)):stopEarly(failure);
    }
    }
    const r=await creator();
    if(!packet.manual_supplement && ownedTab!=null && want.work_id && r.uid===want.account && IDENTITY.has(r.identity_source) && !r.access_stop && ["observed","metric_unconfirmed"].includes(r.status)){
      try{r.public_surface=await publicPage(ownedTab);}catch{r.public_surface={status:"public_read_unavailable"}}
      if(STOP.has(r.public_surface.status))r.access_stop=r.public_surface;
    }
    return r;
  }

  function chromeAdapter(hooks) {
    if(hooks?.engine!=="chrome"||!Number.isSafeInteger(hooks.windowId)||
      ["guard","bindTab","stopForTab"].some(key=>typeof hooks[key]!=="function"))
      throw Error("B 站统计没有已配对的 Chrome 窗口与停点记录");
    const reserved=new Set(); let workId=hooks.workId;
    async function tab(id) {
      if(!reserved.has(id))throw Error("B 站统计标签未绑定");
      const found=await chrome.tabs.get(id);
      if(found.incognito||found.windowId!==hooks.windowId)throw Error("B 站统计标签已换窗口");
      return found;
    }
    const delay=()=>new Promise(resolve=>setTimeout(resolve,250));
    async function probe(request){
      let timer;
      try{
        return await Promise.race([chrome.scripting.executeScript(request),
          new Promise((_,reject)=>{timer=setTimeout(()=>reject(Error("reader_injection_timeout")),8000);})]);
      }finally{clearTimeout(timer);}
    }
    async function observe(id,expected,prior,doc) {
      const stop=await hooks.stopForTab(id);
      if(stop)return {stop};
      const info=await tab(id);
      if(info.pendingUrl&&info.pendingUrl!==expected)return {route_stage:"target_route_changed"};
      if(info.url!==expected){
        if(!doc&&(!info.url||info.url===prior))return {pending:true,route_stage:"target_navigation_pending"};
        return {route_stage:"target_route_changed"};
      }
      // The target URL can appear while the initial document is still loading.
      // Wait on this tab only; no additional navigation or page request is sent.
      if(info.pendingUrl||info.status!=="complete")return {pending:true,route_stage:"target_document_loading"};
      let reply;
      try{
        [reply]=await probe({target:doc?{tabId:id,documentIds:[doc]}:{tabId:id,frameIds:[0]},
          injectImmediately:true,func:()=>({url:location.href,top:window===window.top,ready:document.readyState})});
      }catch(error){
        if(error.message==="reader_injection_timeout")return {route_stage:"reader_injection_unavailable"};
        const stop=await hooks.stopForTab(id);
        return stop?{stop}:doc?{route_stage:"reader_document_unreachable"}:{pending:true,route_stage:"target_document_unreachable"};
      }
      const after=await hooks.stopForTab(id);
      if(after)return {stop:after};
      if(reply?.frameId!==0||typeof reply.documentId!=="string"||reply.result?.top!==true)
        return doc?{route_stage:"reader_document_unconfirmed"}:{pending:true,route_stage:"target_document_unconfirmed"};
      if(reply.result.url!==expected)return {route_stage:"target_route_changed"};
      if(doc&&reply.documentId!==doc)return {route_stage:"reader_document_changed"};
      if(reply.result.ready==="loading")return {pending:true,route_stage:"target_document_loading"};
      return {url:expected,document_id:reply.documentId};
    }
    async function settled(id,expected,prior,doc){
      let view;
      for(let round=0;round<24;round++){
        view=await observe(id,expected,prior,doc);
        if(!view.pending)return view;
        if(round<23)await delay();
      }
      return {route_stage:view?.route_stage||"navigation_unconfirmed"};
    }
    const current=(id,expected,doc)=>settled(id,expected,null,doc);
    async function evaluate(id,doc,func,args) {
      await tab(id);
      const [reply]=await probe({target:{tabId:id,documentIds:[doc]},func,args:[args]});
      return {document_id:reply?.documentId,value:reply?.result};
    }
    return {
      publicAllowed:()=>chrome.permissions.contains({origins:["https://www.bilibili.com/*"]}),
      bindDiscovered(id){if(!BV.test(id)||workId&&workId!==id)throw Error("作品已变");workId=id;},
      guard:packet=>hooks.guard(packet),
      checkpoint:typeof hooks.checkpoint==="function"?((packet,workList)=>hooks.checkpoint(packet,savedSurface(workList))):null,
      async reserve(packet) {
        const window=await chrome.windows.get(hooks.windowId);
        if(window.incognito||window.type!=="normal")return null;
        const created=Number.isSafeInteger(hooks.initialTabId)?
          await chrome.tabs.get(hooks.initialTabId):
          await chrome.tabs.create({windowId:hooks.windowId,url:"about:blank",active:false});
        const initialUrl=hooks.initialUrl||"about:blank";
        if(created.incognito||created.windowId!==hooks.windowId||
          (hooks.initialUrl?created.url!==initialUrl:created.url&&created.url!==initialUrl)||
          (created.pendingUrl&&created.pendingUrl!==initialUrl))return null;
        reserved.add(created.id);
        if(await hooks.bindTab(created.id,packet)!==true)return null;
        return created.id;
      },
      current,
      evaluate,
      async navigate(id,url) {
        const previous=await tab(id);
        const before=await hooks.stopForTab(id);
        if(before)return {stop:before};
        if(url!==LIST&&analysisUrl(url,workId)!==url&&!(BV.test(workId)&&url==="https://www.bilibili.com/video/"+workId+"/"&&await chrome.permissions.contains({origins:["https://www.bilibili.com/*"]})))return {url:null};
        await chrome.tabs.update(id,{url});
        return settled(id,url,previous.url,null);
      },
      async openSelfSpace(id,doc,uid,point) {
        const target={tabId:id};
        const send=(to,method,params={})=>chrome.debugger.sendCommand(to,method,params);
        const proof={status:"control_unconfirmed",creator_url:LIST,avatar_href:SPACE,opener_tab_id:id,
          window_id:hooks.windowId,tab_id:null,disposition:"not_created",window_closed:false};
        const targetUrl=SPACE+uid;
        let owned=null, sourceAttached=false, childAttached=false, snapshot=null, childStop=null;
        let clicking=false, ambiguous=false;
        const onCreated=child=>{
          if(!clicking||child.openerTabId!==id)return;
          if(child.windowId!==hooks.windowId||child.incognito||!Number.isSafeInteger(child.id)||owned!==null){
            ambiguous=true;return;
          }
          owned=child.id;
          proof.tab_id=owned;
          proof.disposition="ownership_unconfirmed";
        };
        const onNetwork=(source,method,params)=>{
          if(source.tabId!==owned||method!=="Network.responseReceived"||params.type!=="Document")return;
          const reason={401:"login_required",403:"forbidden",429:"rate_limit"}[params.response?.status];
          if(reason)childStop={status:reason,http_status:params.response.status};
        };
        const childProbe=async()=>{
          const frame=(await send({tabId:owned},"Page.getFrameTree"))?.frameTree?.frame;
          if(!frame?.id||!frame.loaderId)return null;
          const url=frame.url;
          if(![SPACE,targetUrl].includes(url)&&!/^https:\/\/space\.bilibili\.com\/[1-9]\d{0,23}$/.test(url||"")){
            if(url==="about:blank")return {url,id:frame.id,loaderId:frame.loaderId};
            if(!url)return null;
            const stop=/^https:\/\/passport\.bilibili\.com\/(?:login|web\/login)(?:[/?#]|$)/i.test(url)?
              {status:"login_required"}:null;
            return {url,id:frame.id,loaderId:frame.loaderId,stop,unexpected:true};
          }
          const {result}=await send({tabId:owned},"Runtime.evaluate",{returnByValue:true,expression:
            `JSON.stringify({top:window===window.top,href:location.href,ready:document.readyState,
              code:performance.getEntriesByType("navigation")[0]?.responseStatus,
              wall:[...document.querySelectorAll('h1,h2,[role=alert],[role=dialog]')].some(n=>
                n.getClientRects().length&&/^(?:安全验证|访问验证|请完成验证|验证码|访问受限|请先登录|扫码登录)[。！!]?$/u.test(n.innerText.trim())),
              login:[...document.querySelectorAll('[role=dialog] input[type=password]')].some(n=>n.getClientRects().length)})`});
          const observed=JSON.parse(result?.value||"null");
          if(observed?.top!==true||observed.href!==url)return null;
          const code=observed.code;
          const reason={401:"login_required",403:"forbidden",429:"rate_limit"}[code];
          return {url,id:frame.id,loaderId:frame.loaderId,ready:observed.ready,code,
            stop:reason?{status:reason,http_status:code}:observed.login?{status:"login_required"}:
              observed.wall?{status:"verification_required"}:null};
        };
        chrome.tabs.onCreated.addListener(onCreated);
        chrome.debugger.onEvent.addListener(onNetwork);
        try{
          await tab(id);
          const admitted=await hooks.guard();
          if(admitted?.allowed!==true){proof.stop=admitted?.stop;return proof;}
          const start=await current(id,LIST,doc);
          if(start.stop){proof.stop=start.stop;return proof;}
          if(start.document_id!==doc)return proof;
          await chrome.debugger.attach(target,"1.3");
          sourceAttached=true;
          const fresh=await evaluate(id,doc,boundSelfAvatarPoint,{url:LIST});
          const p=fresh?.value;
          if(fresh.document_id!==doc||p?.href!==SPACE||point?.href!==SPACE||
             !Number.isFinite(p.x)||!Number.isFinite(p.y)||await hooks.stopForTab(id))return proof;
          const beforeClick=await hooks.guard();
          if(beforeClick?.allowed!==true){proof.stop=beforeClick?.stop;return proof;}
          clicking=true;
          await send(target,"Input.dispatchMouseEvent",{type:"mousePressed",button:"left",clickCount:1,x:p.x,y:p.y});
          await send(target,"Input.dispatchMouseEvent",{type:"mouseReleased",button:"left",clickCount:1,x:p.x,y:p.y});
          proof.status="popup_unconfirmed";
          for(let i=0;i<32&&!ambiguous;i++){
            const stop=await hooks.stopForTab(id)||childStop;
            if(stop){proof.status="access_stop";proof.stop=stop;break;}
            if(owned!==null){
              const popup=await chrome.tabs.get(owned).catch(()=>null);
              if(!popup||popup.incognito||popup.windowId!==hooks.windowId||popup.openerTabId!==id){
                proof.status="popup_unconfirmed";break;
              }
              if(!childAttached){
                await chrome.debugger.attach({tabId:owned},"1.3");
                childAttached=true;
                await send({tabId:owned},"Network.enable");
              }
              snapshot=await childProbe();
              if(snapshot?.stop||childStop){proof.status="access_stop";proof.stop=snapshot?.stop||childStop;break;}
              if(snapshot?.unexpected){proof.status="wrong_destination";break;}
              if(snapshot?.url!==SPACE&&snapshot?.ready==="complete"){
                if(snapshot.url!==targetUrl){proof.status="mismatch";break;}
                if(snapshot.code!==200&&snapshot.code!==304){proof.status="response_unconfirmed";break;}
                proof.status="matched";
                proof.final_url=targetUrl;
                proof.http_status=snapshot.code;
                proof.observed_at=new Date().toISOString();
                break;
              }
            }
            await delay();
          }
        }catch{
          proof.status="popup_unconfirmed";
        }finally{
          clicking=false;
          chrome.tabs.onCreated.removeListener(onCreated);
          if(owned!==null&&childAttached&&!ambiguous){
            try{
              const popup=await chrome.tabs.get(owned);
              const end=await childProbe();
              const alreadyStopped=proof.stop||childStop||end?.stop||await hooks.stopForTab(id);
              if(alreadyStopped){proof.status="access_stop";proof.stop=alreadyStopped;proof.disposition="access_stop_retained";}
              else if(snapshot&&end?.id===snapshot.id&&end.loaderId===snapshot.loaderId&&end.url===snapshot.url&&
                popup.windowId===hooks.windowId&&popup.openerTabId===id&&!popup.incognito){
                await chrome.tabs.remove(owned);
                try{await chrome.tabs.get(owned);}
                catch(error){if(/^No tab with id:/.test(error.message||""))proof.disposition="closed";}
              }
            }catch{}
          }
          if(proof.status==="matched"&&proof.disposition!=="closed")proof.status="popup_cleanup_unconfirmed";
          if(childAttached)await chrome.debugger.detach({tabId:owned}).catch(()=>{});
          if(sourceAttached)await chrome.debugger.detach(target).catch(()=>{});
          chrome.debugger.onEvent.removeListener(onNetwork);
        }
        return proof;
      },
    };
  }

  globalThis.YangmaoBiliChrome=Object.freeze({capture,chromeAdapter});
})();
