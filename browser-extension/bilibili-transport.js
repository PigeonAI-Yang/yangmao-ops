(() => {
  const endpoint = "http://127.0.0.1:8774/api/video-metrics/bilibili/chrome";
  const creator = "https://member.bilibili.com/*";
  const entryPage = "http://127.0.0.1:8774/browser-extension/reader-blank";
  const stopReasons = {401:"login_required", 403:"forbidden", 429:"rate_limit"};

  function create({engine, pairingToken, reloading}) {
    let polling = false;
    let ownedTab = null;
    let networkStop = null;
    chrome.webRequest.onHeadersReceived.addListener(response => {
      const status = stopReasons[response.statusCode];
      if (ownedTab !== null && response.tabId === ownedTab && status && !networkStop) {
        networkStop = {status, http_status:response.statusCode};
      }
    }, {urls:[creator,"https://www.bilibili.com/*"], types:["main_frame", "xmlhttprequest"]});

    async function call(token, data) {
      const response = await fetch(endpoint, {method:"POST", signal:AbortSignal.timeout(8000),
        headers:{"Content-Type":"application/json", "X-YM-Extension-Pairing":token}, body:JSON.stringify(data)});
      if (!response.ok) throw Error(`bilibili_transport_http_${response.status}`);
      return response.json();
    }

    async function boundedProbe(request){
      let timer;
      try{
        return await Promise.race([request,new Promise((_,reject)=>{
          timer=setTimeout(()=>reject(Error("reader_probe_timeout")),8000);
        })]);
      }finally{clearTimeout(timer);}
    }
    async function poll() {
      if (engine() !== "chrome" || polling || reloading()) return;
      polling = true;
      let workWindow = null;
      let owned = null;
      let cleaned=false;
      let entryTab=null;
      const ledger = globalThis.YangmaoTabLedger;
      try {
        const token = await pairingToken();
        if (!token || reloading() || !ledger || !await chrome.permissions.contains({origins:[creator]})) return;
        const {job} = await call(token, {action:"claim",manual_supplement:true,browser:await globalThis.YangmaoDesktopIdentity.caller(engine()),identity_protocol:"bili-ready-row-v1"});
        if (!job || !Number.isSafeInteger(job.task_run) || typeof job.lease !== "string") return;
        const binding = {task_run:job.task_run, lease:job.lease};
        const stage=(phase,extra={})=>boundedProbe(chrome.storage.local.set({
          ["ym_bili_last_"+(job.manual_supplement?"manual":job.slot)]:{task_run:job.task_run,phase,at:Date.now(),...extra}
        })).catch(()=>{});
        await stage("claimed");
        let result;
        const waitingPage=entryPage+"#bili-reader-"+job.task_run;
        try {
          const guard = () => call(token, {action:"guard", ...binding});
          const decision = await guard();
          if (!decision.allowed) {
            result = decision.stop ?? {status:"capture_not_authorized"};
          } else {
            workWindow = await chrome.windows.create({type:"normal", url:waitingPage, focused:false, incognito:false});
            if (workWindow.incognito || !Number.isSafeInteger(workWindow.id)) throw Error("bilibili_window_unconfirmed");
            const initial=await boundedProbe(waitForEntry(workWindow.id,waitingPage,tabId=>{entryTab=tabId;}));
            if(!initial)throw Error("bilibili_entry_unconfirmed");
            await ledger.open(initial.id,{lane:"bilibili-metrics",key:job.task_run,url:waitingPage,
              windowId:workWindow.id,documentId:initial.document,retention:"in_progress"});
            ownedTab=initial.id;
            owned={key:String(job.task_run),url:waitingPage,document:initial.document};
            await ledger.use(initial.id);
            const api = globalThis.YangmaoBiliChrome;
            const adapter = api.chromeAdapter({engine:"chrome", windowId:workWindow.id, initialTabId:initial.id, initialUrl:waitingPage,
              workId:job.target?.work_id,
              guard, bindTab:async (id, packet) => id===ownedTab&&packet===job,
              stopForTab:id => id === ownedTab ? networkStop : null,
              checkpoint:(_, list) => call(token, {action:"checkpoint", ...binding, result:list})});
            const read = {...adapter,navigate:async (id,url)=>{
              if(id!==ownedTab)return {route_stage:"reader_tab_unowned"};
              const before=await boundedProbe(ledger.verifyMine(id));
              if(!sameOwner(before,owned,workWindow.id)||before.tab.pendingUrl)return {route_stage:"reader_anchor_unconfirmed"};
              const observed=await adapter.navigate(id,url);
              if(observed?.url!==url||typeof observed.document_id!=="string"||observed.stop)return observed;
              // Confirm the same committed document across late same-address loading.
              // This only uses tabs and document probes; it does not navigate again.
              const confirmed=await adapter.current(id,url,observed.document_id);
              if(confirmed?.stop||confirmed?.document_id!==observed.document_id)return confirmed;
              const live=await chrome.tabs.get(id).catch(()=>null);
              if(live?.url!==url||live.windowId!==workWindow.id||live.incognito||
                live.pendingUrl&&live.pendingUrl!==url)return {route_stage:"reader_target_tab_unconfirmed"};
              await ledger.annotate(id,{url,document_id:observed.document_id});
              owned.url=url;
              owned.document=observed.document_id;
              const after=await boundedProbe(ledger.verifyMine(id));
              if(!sameOwner(after,owned,workWindow.id))return {route_stage:"reader_target_ledger_unconfirmed"};
              return confirmed;
            }};
            await stage("capture");
            result = await api.capture(job, read);
          }
        } catch (error) {
          result = {...(networkStop ?? {status:error.message==="bilibili_entry_unconfirmed"?"chrome_tab_unavailable":"observer_error"}), analysis:{status:"analysis_not_attempted"}};
        }
        const stop=()=>networkStop?.status||result.access_stop?.status||
          (["login","login_required","forbidden","rate_limit","challenge","verification_required","access_stop"].includes(result.status)?result.status:null);
        await stage("cleanup",{status:result.status});
        // A stalled ledger/document check must not swallow the business receipt.
        let timer,lifecycle,expired=false;
        try{
          lifecycle=await Promise.race([
            finishTab(ledger,{windowId:workWindow?.id,entryTab,ownedTab,waitingPage,owned,stop:()=>expired?"timeout":stop()}),
            new Promise(resolve=>{timer=setTimeout(()=>resolve({disposition:"close_unconfirmed",
              binding:owned?(owned.url===waitingPage?"entry_document":"backend_document"):"entry_address",tab_id:ownedTab??entryTab,window_id:workWindow?.id}),8000);})
          ]);
        }finally{expired=true;clearTimeout(timer);}
        cleaned=true;
        if(networkStop&&!result.access_stop){
          if(result.status==="observed"){
            if(result.analysis?.status!=="observed")result.analysis=networkStop;
          }else result={...result,...networkStop};
        }
        await stage("finish",{status:result.status});
        try{
          await call(token, {action:"finish", ...binding, result:{...result,tab_lifecycle:lifecycle}});
          await stage("recorded",{status:result.status});
        }catch(error){
          await stage("finish_failed",{status:result.status,
            error:/^bilibili_transport_http_\d+$/.test(error.message)?error.message:"transport_unavailable"});
          throw error;
        }
      } finally {
        if(!cleaned&&owned&&Number.isSafeInteger(ownedTab)){
          try{await ledger.release(ownedTab);await ledger.retain(ownedTab,"capture_finish_unconfirmed");}catch{}
        }
        ownedTab = null;
        networkStop = null;
        polling = false;
      }
    }
    return {poll, busy:() => polling};
  }

  function sameOwner(check,owned,windowId){
    const e=check?.entry;
    return check?.mine===true&&e.lane==="bilibili-metrics"&&e.key===owned.key&&
      e.window_id===windowId&&e.url===owned.url&&e.document_id===owned.document;
  }

  async function finishTab(ledger,{windowId,entryTab,ownedTab,waitingPage,owned,stop}){
    const id=ownedTab??entryTab;
    const audit={window_id:windowId??null,tab_id:id??null,binding:owned?(owned.url===waitingPage?"entry_document":"backend_document"):"entry_address"};
    const done=(disposition,why=null)=>({...audit,disposition,reason:why});
    if(!Number.isSafeInteger(windowId))return done("not_opened");
    if(!Number.isSafeInteger(id))return done("ownership_unconfirmed");
    const get=async()=>{
      try{return await chrome.tabs.get(id);}
      catch(error){if(/^No tab with id:/.test(error.message||""))return null;throw error;}
    };
    const gone=async disposition=>{
      let window_closed=null;
      try{await chrome.windows.get(windowId);window_closed=false;}
      catch(error){if(/^No window with id:/.test(error.message||""))window_closed=true;}
      return {...done(disposition),window_closed};
    };
    try{
      if(owned){
        await ledger.release(id);
        if(stop()){await ledger.retain(id,stop());return done("access_stop_retained",stop());}
        const proof=await ledger.verifyMine(id);
        if(!sameOwner(proof,owned,windowId)||proof.tab.pendingUrl){
          if(!await get())return done("already_absent");
          await ledger.retain(id,"ownership_unconfirmed");
          return done("ownership_unconfirmed");
        }
        if(stop()){await ledger.retain(id,stop());return done("access_stop_retained",stop());}
        const closed=await ledger.closeOwned(id,{expectedLane:"bilibili-metrics",expectedKey:owned.key,
          expectedDocumentId:owned.document,strictTab:true,mayClose:async tab=>
            !stop()&&!tab.pinned&&!tab.pendingUrl&&tab.groupId<0&&!(await chrome.windows.get(windowId)).focused&&!stop()});
        if(closed?.closed&&!(await get()))return gone("closed");
        if(await get())await ledger.retain(id,"close_unconfirmed");
        return done("close_unconfirmed");
      }
      // No DOM binding was made. Only dispose of this job's marked local anchor.
      const tab=await get();
      if(!tab)return done("already_absent");
      if(tab.windowId!==windowId||tab.incognito||tab.url!==waitingPage||
        tab.pendingUrl&&tab.pendingUrl!==waitingPage)return done("ownership_unconfirmed");
      if(stop())return done("access_stop_retained",stop());
      await chrome.tabs.remove(id);
      return await get()?done("close_unconfirmed"):gone("unbound_anchor_closed");
    }catch{return done("close_unconfirmed");}
  }

  async function waitForEntry(windowId,waitingPage,remember){
    let tabId;
    for(let i=0;i<24;i++){
      const tabs=await chrome.tabs.query({windowId});
      if(tabs.length>1)return null;
      const tab=tabs[0];
      if(tab){
        if(tab.incognito||!Number.isSafeInteger(tab.id)||(tabId!=null&&tab.id!==tabId)||
          (tab.pendingUrl&&tab.pendingUrl!==waitingPage)||(tab.url&&tab.url!==waitingPage&&tab.url!=="about:blank"))return null;
        tabId=tab.id;
        if(tab.url===waitingPage||tab.pendingUrl===waitingPage)remember(tabId);
        if(tab.status==="complete"&&tab.url===waitingPage&&!tab.pendingUrl){
          const [probe]=await chrome.scripting.executeScript({target:{tabId,frameIds:[0]},func:()=>location.href});
          if(probe?.result===waitingPage&&probe.documentId)return {id:tabId,document:probe.documentId};
        }
      }
      await new Promise(resolve=>setTimeout(resolve,250));
    }
    return null;
  }

  globalThis.YangmaoBiliTransport = Object.freeze({create});
})();
