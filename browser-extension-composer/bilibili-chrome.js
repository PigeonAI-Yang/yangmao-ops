(() => {
  const ORIGIN="https://member.bilibili.com";
  const LIST=ORIGIN+"/platform/upload-manager/article";
  const BV=/^BV[a-zA-Z0-9]{10}$/;
  const SLOTS=new Set(["scheduled-bili-evening","scheduled-bili-late"]);
  const STOP=new Set(["login","login_required","forbidden","rate_limit","challenge","verification_required","access_stop"]);
  const IDENTITY=new Set(["creator_avatar_space_link","creator_avatar_popover_space_link",
    "current_account_menu_space_link"]);

  function dayAt(ms) {
    const parts=new Intl.DateTimeFormat("en-CA",{timeZone:"Asia/Shanghai",year:"numeric",month:"2-digit",day:"2-digit"})
      .formatToParts(new Date(ms));
    return ["year","month","day"].map(key=>parts.find(part=>part.type===key).value).join("-");
  }

  function packetTarget(packet) {
    const t=packet?.target;
    const now=Date.now(),due=Date.parse(packet?.planned_at),published=Date.parse(t?.published_at);
    if(packet?.purpose!=="bilibili_creator_capture"||!SLOTS.has(packet.slot)||
      typeof packet.lease!=="string"||!packet.lease||
      !Number.isFinite(due)||due>now||dayAt(due)!==packet.business_day||dayAt(now)!==packet.business_day||
      !Number.isFinite(published)||published>due||!/^[1-9]\d{0,23}$/.test(t?.account||"")||
      !BV.test(t?.work_id||"")||!/^https:\/\/www\.bilibili\.com\/video\/BV[a-zA-Z0-9]{10}\/?$/.test(t?.url||"")||
      t.url.replace(/\/$/,"")!=="https://www.bilibili.com/video/"+t.work_id||
      !/^\d{4}-\d{2}-\d{2}$/.test(t.episode||"")||!/^[0-9a-f]{64}$/i.test(t.receipt_sha256||""))
      return null;
    return t;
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

  // This returns only a normal point on the unique, positively bound avatar.
  // It never accepts an arbitrary page element or sends an event by itself.
  function boundAvatarPoint(expected) {
    if(location.href!==expected.url||document.readyState==="loading")return null;
    const visible=node=>node.getClientRects().length&&!node.closest('[hidden],[inert],[aria-hidden="true"]')&&
      getComputedStyle(node).visibility==="visible";
    const inHeader=node=>Boolean(node.closest('header,[role="banner"],.bcc-header,.header'));
    const avatars=[...document.querySelectorAll('a.avatar.el-popover__reference')].filter(anchor=>
      visible(anchor)&&inHeader(anchor)&&anchor.querySelector("img")&&
      anchor.parentElement?.classList.contains("el-popover__reference-wrapper"));
    if(avatars.length!==1||[...document.querySelectorAll('[role="dialog"]')].some(visible))return null;
    const avatar=avatars[0];
    const ids=(avatar.getAttribute("aria-describedby")||"").trim().split(/\s+/).filter(Boolean);
    const linked=ids.length===1?document.getElementById(ids[0]):null;
    const inline=[...(avatar.parentElement.parentElement?.children||[])].filter(el=>el.matches('.el-popover[role="tooltip"]'));
    const panels=[...new Set([linked,...inline].filter(el=>el?.matches('.el-popover[role="tooltip"]')))];
    if(panels.length!==1||visible(panels[0]))return null;
    const rect=avatar.getBoundingClientRect(),x=rect.left+rect.width/2,y=rect.top+rect.height/2;
    const hit=document.elementFromPoint(x,y);
    return rect.width>0&&rect.height>0&&x>=0&&y>=0&&x<innerWidth&&y<innerHeight&&hit&&avatar.contains(hit)?{x,y}:null;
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

  async function capture(packet,adapter) {
    const want=packetTarget(packet);
    if(!want)return {status:"scheduled_target_unconfirmed",analysis:{status:"analysis_not_attempted",reason:"scheduled_target_unconfirmed"}};
    const admit=async()=>{
      const decision=await adapter.guard(packet);
      if(decision?.allowed===true)return null;
      return decision?.stop&&STOP.has(decision.stop.status)?decision.stop:{status:"capture_not_authorized"};
    };
    const current=async(tab,doc,url)=>{
      const status=await adapter.current(tab);
      if(status?.stop&&STOP.has(status.stop.status))return status.stop;
      if(status?.document_id!==doc||status?.url!==url)return {status:"backend_route_unconfirmed"};
      return null;
    };
    const opened=async(tab,href)=>{
      const status=await adapter.navigate(tab,href);
      if(status?.stop&&STOP.has(status.stop.status))return {error:status.stop};
      if(status?.url!==href||typeof status?.document_id!=="string"||!status.document_id)
        return {error:{status:"backend_route_unconfirmed"}};
      return {document_id:status.document_id};
    };
    const read=async(tab,doc,args,readFunc)=>{
      const refuse=await admit()||await current(tab,doc,args.url);
      if(refuse)return refuse;
      const reply=await adapter.evaluate(tab,doc,readFunc,args);
      const stop=await current(tab,doc,args.url);
      if(stop)return stop;
      if(reply?.document_id!==doc)return {status:"backend_route_unconfirmed"};
      if(readFunc===boundAvatarPoint)return reply.value;
      try {return JSON.parse(reply.value);}
      catch{return {status:"observer_error"};}
    };
    const observed=(raw,url)=>({...raw,backend_url:url,observed_at:new Date().toISOString(),engine:"chrome"});
    let list=null,surface="work_list",hover="not_dispatched";
    function result(workList,analysis) {
      const status=workList.status;
      const stopped=STOP.has(status)?workList:STOP.has(analysis?.status)?analysis:null;
      return {...savedSurface(workList),engine:"chrome",menu_attempt:hover,analysis:savedSurface(analysis),
        access_stop:stopped?{status:stopped.status,http_status:[401,403,429].includes(stopped.http_status)?stopped.http_status:null}:null};
    }
    const absent=(why)=>({status:"analysis_not_attempted",reason:why});
    const stopEarly=(raw)=>result(raw,absent(raw.status));
    try {
      const guard=await admit();
      if(guard)return stopEarly(guard);
      // On an ambiguous return after claim, the caller must not call capture again.
      const tab=await adapter.reserve(packet);
      if(!Number.isSafeInteger(tab)||tab<0)return stopEarly({status:"chrome_tab_unavailable"});
      const guardBeforeList=await admit();
      if(guardBeforeList)return stopEarly(guardBeforeList);
      const first=await opened(tab,LIST);
      if(first.error)return stopEarly(first.error);
      const doc=first.document_id;
      const args={url:LIST,fixture:false,background:true,uid:want.account,bvid:want.work_id,surface:"work_list"};
      list=await read(tab,doc,args,BiliChromeView);
      if(STOP.has(list.status))return stopEarly(observed(list,LIST));
      if(list.status==="account_unconfirmed"&&list.may_hover_avatar===true&&typeof adapter.hover==="function"){
        const point=await read(tab,doc,args,boundAvatarPoint);
        if(point?.status)return stopEarly(observed(point,LIST));
        if(point&&Number.isFinite(point.x)&&Number.isFinite(point.y)){
          const guardBeforeHover=await admit()||await current(tab,doc,LIST);
          if(guardBeforeHover)return stopEarly(observed(guardBeforeHover,LIST));
          hover="outcome_unknown";
          const sent=await adapter.hover(tab,doc,point);
          hover=sent?.dispatched===true?"native_hover_dispatched":
            sent?.dispatched===false?"control_changed_no_dispatch":"outcome_unknown";
          if(hover==="outcome_unknown")return stopEarly(observed({...list,hover_result:"outcome_unknown"},LIST));
          if(hover==="native_hover_dispatched"){
            for(let poll=0;poll<6;poll++){
              await new Promise(resolve=>setTimeout(resolve,200));
              list=await read(tab,doc,args,BiliChromeView);
              if(list.status!=="account_unconfirmed")break;
            }
          }
        }
      }
      if(STOP.has(list.status))return stopEarly(observed(list,LIST));
      if(list.identity_source==="creator_navigation_space_link")
        return stopEarly(observed({status:"account_unconfirmed",reason:"navigation_identity_not_bound",
          diagnostic:list.diagnostic},LIST));
      const hasIdentity=list.uid===want.account&&IDENTITY.has(list.identity_source);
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
      if(["work_unconfirmed","metric_unconfirmed"].includes(list.status)&&!link){
        const archives=await read(tab,doc,{...args,action:"archives_once"},BiliChromeView);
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
      const raw=await read(tab,analysis.document_id,{...args,url:link,surface:"analysis"},BiliChromeView);
      return result(list,observed(validNumbers(raw,want,"analysis"),link));
    }catch {
      const failure={status:"observer_error",phase:surface};
      return list?result(list,surface==="analysis"?failure:absent(failure.status)):stopEarly(failure);
    }
  }

  function chromeAdapter(hooks) {
    if(hooks?.engine!=="chrome"||!Number.isSafeInteger(hooks.windowId)||
      ["guard","bindTab","stopForTab"].some(key=>typeof hooks[key]!=="function"))
      throw Error("B 站统计没有已配对的 Chrome 窗口与停点记录");
    const reserved=new Set();
    async function tab(id) {
      if(!reserved.has(id))throw Error("B 站统计标签未绑定");
      const found=await chrome.tabs.get(id);
      if(found.incognito||found.windowId!==hooks.windowId)throw Error("B 站统计标签已换窗口");
      return found;
    }
    async function current(id) {
      const info=await tab(id),stop=await hooks.stopForTab(id);
      if(stop)return {stop};
      if(info.status!=="complete"||!info.url||info.pendingUrl&&info.pendingUrl!==info.url)
        return {url:info.url||null,pending:true};
      const url=new URL(info.url);
      if(url.origin!==ORIGIN)return {url:info.url};
      const [reply]=await chrome.scripting.executeScript({
        target:{tabId:id,frameIds:[0]},func:()=>location.href
      });
      return {url:reply?.result,document_id:reply?.documentId,stop:await hooks.stopForTab(id)};
    }
    async function evaluate(id,doc,func,args) {
      await tab(id);
      const [reply]=await chrome.scripting.executeScript({target:{tabId:id,documentIds:[doc]},func,args:[args]});
      return {document_id:reply?.documentId,value:reply?.result};
    }
    return {
      guard:packet=>hooks.guard(packet),
      checkpoint:typeof hooks.checkpoint==="function"?((packet,workList)=>hooks.checkpoint(packet,savedSurface(workList))):null,
      async reserve(packet) {
        const window=await chrome.windows.get(hooks.windowId);
        if(window.incognito||window.type!=="normal")return null;
        const created=Number.isSafeInteger(hooks.initialTabId)?
          await chrome.tabs.get(hooks.initialTabId):
          await chrome.tabs.create({windowId:hooks.windowId,url:"about:blank",active:true});
        if(created.incognito||created.windowId!==hooks.windowId||
          (created.url&&created.url!=="about:blank")||(created.pendingUrl&&created.pendingUrl!=="about:blank"))return null;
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
        if(url!==LIST&&analysisUrl(url,hooks.workId)!==url)return {url:null};
        await chrome.tabs.update(id,{url});
        for(let poll=0;poll<24;poll++){
          await new Promise(resolve=>setTimeout(resolve,250));
          const view=await current(id);
          if(view.stop||!view.pending&&view.url&&(view.url===url||view.url!==previous.url)&&view.url!=="about:blank")return view;
        }
        return {url:null};
      },
      async hover(id,doc) {
        await tab(id);
        await chrome.debugger.attach({tabId:id},"1.3");
        try {
          const view=await current(id);
          if(view.stop||view.url!==LIST||view.document_id!==doc)return {dispatched:false};
          const fresh=await evaluate(id,doc,boundAvatarPoint,{url:LIST});
          if(fresh.document_id!==doc||!fresh.value||await hooks.stopForTab(id))return {dispatched:false};
          await chrome.debugger.sendCommand({tabId:id},"Input.dispatchMouseEvent",
            {type:"mouseMoved",x:fresh.value.x,y:fresh.value.y});
          return {dispatched:true};
        }finally{
          await chrome.debugger.detach({tabId:id}).catch(()=>{});
        }
      },
    };
  }

  globalThis.YangmaoBiliChrome=Object.freeze({capture,chromeAdapter});
})();
