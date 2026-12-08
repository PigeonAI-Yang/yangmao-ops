(() => {
  const endpoint = "http://127.0.0.1:8774/api/video-metrics/bilibili/chrome";
  const creator = "https://member.bilibili.com/*";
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
    }, {urls:[creator], types:["main_frame", "xmlhttprequest"]});

    async function call(token, data) {
      const response = await fetch(endpoint, {method:"POST", signal:AbortSignal.timeout(8000),
        headers:{"Content-Type":"application/json", "X-YM-Extension-Pairing":token}, body:JSON.stringify(data)});
      if (!response.ok) throw Error(`bilibili_transport_http_${response.status}`);
      return response.json();
    }

    async function poll() {
      if (engine() !== "chrome" || polling || reloading()) return;
      polling = true;
      let workWindow = null;
      let owned = null;
      let finished = false;
      let disposition = null;
      const ledger = globalThis.YangmaoTabLedger;
      try {
        const token = await pairingToken();
        if (!token || reloading() || !ledger || !await chrome.permissions.contains({origins:[creator]})) return;
        const {job} = await call(token, {action:"claim"});
        if (!job || !Number.isSafeInteger(job.task_run) || typeof job.lease !== "string") return;
        const binding = {task_run:job.task_run, lease:job.lease};
        let result;
        try {
          const guard = () => call(token, {action:"guard", ...binding});
          const decision = await guard();
          if (!decision.allowed) {
            result = decision.stop ?? {status:"capture_not_authorized"};
          } else {
            workWindow = await chrome.windows.create({type:"normal", url:"about:blank", focused:false});
            if (workWindow.incognito || !Number.isSafeInteger(workWindow.id)) throw Error("bilibili_window_unconfirmed");
            const tabs = await chrome.tabs.query({windowId:workWindow.id});
            const initial = tabs.length===1?tabs[0]:null;
            if (!initial||initial.incognito||!Number.isSafeInteger(initial.id)||
                (initial.url&&initial.url!=="about:blank")||(initial.pendingUrl&&initial.pendingUrl!=="about:blank"))
              throw Error("bilibili_window_unconfirmed");
            const api = globalThis.YangmaoBiliChrome;
            const adapter = api.chromeAdapter({engine:"chrome", windowId:workWindow.id, initialTabId:initial.id,
              workId:job.target?.work_id,
              guard, bindTab:async (id, packet) => {
                if (ownedTab !== null || packet !== job || id!==initial.id) return false;
                await ledger.open(id,{lane:"bilibili-metrics",key:job.task_run,url:"about:blank",
                  windowId:workWindow.id,retention:"in_progress"});
                await ledger.use(id);
                ownedTab = id;
                owned={key:String(job.task_run),url:"about:blank",document:null};
                return true;
              }, stopForTab:id => id === ownedTab ? networkStop : null,
              checkpoint:(_, list) => call(token, {action:"checkpoint", ...binding, result:list})});
            const read = {...adapter,navigate:async (id,url)=>{
              if(id!==ownedTab)return {url:null};
              const before=await ledger.verifyMine(id);
              if(!sameOwner(before,owned,workWindow.id)||before.tab.pendingUrl)return {url:null};
              const observed=await adapter.navigate(id,url);
              if(observed?.url===url&&typeof observed.document_id==="string"&&!observed.stop){
                const live=await chrome.tabs.get(id).catch(()=>null);
                if(live?.url===url&&live.windowId===workWindow.id&&!live.incognito&&!live.pendingUrl){
                  await ledger.annotate(id,{url,document_id:observed.document_id});
                  owned.url=url;
                  owned.document=observed.document_id;
                  const after=await ledger.verifyMine(id);
                  if(sameOwner(after,owned,workWindow.id)&&!after.tab.pendingUrl)return observed;
                }
                return {url:null};
              }
              return observed;
            }};
            result = await api.capture(job, read);
          }
        } catch {
          result = {...(networkStop ?? {status:"observer_error"}), analysis:{status:"analysis_not_attempted"}};
        }
        const receipt=await call(token, {action:"finish", ...binding, result});
        const settled=receipt?.receipt?.result?.chrome_transport;
        finished=settled?.task_run===job.task_run;
        disposition=finished?settled.disposition:null;
      } finally {
        if (owned && Number.isSafeInteger(ownedTab)) {
          try {
            await ledger.release(ownedTab);
            const check=await ledger.verifyMine(ownedTab);
            if(sameOwner(check,owned,workWindow.id)){
              if(disposition==="callback_received"&&!networkStop&&owned.document&&!check.tab.pendingUrl){
                const closed=await ledger.closeOwned(ownedTab);
                if(!closed?.closed){
                  const stillMine=await ledger.verifyMine(ownedTab);
                  if(sameOwner(stillMine,owned,workWindow.id))await ledger.retain(ownedTab,closed?.reason||"close_unconfirmed");
                }
              }else await ledger.retain(ownedTab,networkStop?.status||disposition||"capture_finish_unconfirmed");
            }
          } catch {}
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

  globalThis.YangmaoBiliTransport = Object.freeze({create});
})();
