// X 帖子后台指标只读回采——传输层(classic worker 全局
// YangmaoPostMetricsTransport)。架构逐字对齐 x-list-transport:
// 服务端是唯一业务时钟(授单/到点/串行/过窗结算都在服务端),
// 扩展只按单张工作指令只读一篇已锁定的原帖并把指标交回。
// 缺链接时只读本人作品列表，采集过程不写平台。
(() => {
  const endpoint = "http://127.0.0.1:8774/api/x-post-metrics";
  const stopReasons = { 401: "x_login_required", 403: "x_forbidden", 429: "x_safety_cooldown" };
  async function corner(){
    const displays=await chrome.system.display.getInfo();
    for(const display of displays.sort((a,b)=>Number(a.isPrimary)-Number(b.isPrimary))){
      const area=display.workArea||display.bounds;
      if(!area||area.width<800||area.height<600)continue;
      return {area,left:area.left+Math.max(0,area.width-824),top:area.top+Math.max(0,area.height-664)};
    }
    throw Error("metrics_screen_unconfirmed");
  }

  function create({ engine, pairingToken, reloading, tabLedger, stops, readback, inlineMentionReadback=false }) {
    let busy = false;

    async function call(token, body) {
      const response = await fetch(endpoint, { method: "POST", signal: AbortSignal.timeout(8000),
        headers: { "Content-Type": "application/json", "X-YM-Extension-Pairing": token }, body: JSON.stringify(body) });
      if (!response.ok) throw Error(`x_post_metrics_http_${response.status}`);
      return response.json();
    }

    async function run(token, job) {
      const packet=job.packet, key=String(job.id), lane="x-post-metrics";
      const deadline=Date.parse(job.deadline);
      let tabId, doc, finish, reading, entryUrl, profileProof, held=false, pageStopped=false;
      let created, registered=false, ownedUrl, changed=false;
      let navigation=null;
      const focused=new Set();
      const focus=id=>{if(id>=0)focused.add(id);};
      const changedTab=(id,info)=>{
        if(id===tabId&&info.url&&info.url!==ownedUrl&&info.url!==navigation)changed=true;
      };
      const owner={expectedLane:lane,expectedKey:key};
      async function navigate(url){
        await ensureReader();
        guard();
        navigation=url;
        try{
          await chrome.tabs.update(tabId,{url});
          ownedUrl=url;
          if(!await tabLedger.annotate(tabId,{url},owner))throw Error("metrics_owner_changed");
        }finally{navigation=null;}
      }
      async function untouched(tab){
        if(!tab||tab.id!==tabId||tab.windowId!==created.id||tab.incognito||!tab.active||
           tab.pinned||tab.groupId>=0||tab.pendingUrl||tab.url!==ownedUrl||tab.status!=="complete")return false;
        const tabs=await chrome.tabs.query({windowId:created.id});
        const win=await chrome.windows.get(created.id);
        return !changed&&!created.focused&&!focused.has(created.id)&&!win.focused&&!win.incognito&&
          tabs.length===1&&tabs[0].id===tabId;
      }
      async function retain(reason){
        if(registered)await tabLedger.retain(tabId,reason,"evidence",owner).catch(()=>{});
        const previous=await chrome.storage.local.get("ym_metrics_retained").catch(()=>({}));
        const rows=Array.isArray(previous.ym_metrics_retained)?previous.ym_metrics_retained:[];
        await chrome.storage.local.set({ym_metrics_retained:[{job:job.id,window_id:created?.id??null,
          tab_id:tabId??null,reason,at:new Date().toISOString()},...rows].slice(0,40)}).catch(()=>{});
      }
      async function cleanup(settled){
        if(!created)return;
        if(held)await tabLedger.release(tabId);
        if(!registered)return retain("metrics_anchor_unconfirmed");
        if(pageStopped)return retain("metrics_access_evidence");
        if(!settled?.ok)return retain("metrics_finish_unconfirmed");
        if(created.focused||focused.has(created.id))return retain("metrics_window_taken_over");
        if(changed)return retain("metrics_navigation_changed");
        if(doc){
          const token=await tabLedger.terminalRead(tabId,{lane,key,documentId:doc,receiptId:job.id});
          if(!token)return retain("metrics_document_or_owner_changed");
          const result=await tabLedger.closeTerminal(tabId,token,"automatic");
          if(!result.closed)return retain(result.reason||"metrics_close_unconfirmed");
          return;
        }
        // No reader document yet: the unique anchor or our one exact navigation
        // must still be the sole untouched tab. Never close a whole window.
        const check=await tabLedger.verifyMine(tabId);
        if(!check.mine||check.entry.operator_seen||check.entry.lane!==lane||check.entry.key!==key||
           !await untouched(check.tab))return retain(check.reason||"metrics_early_owner_unconfirmed");
        const result=await tabLedger.closeOwned(tabId,{...owner,strictTab:true,confirmedGone:true,
          mayClose:async tab=>await untouched(tab)&&!check.entry.operator_seen});
        if(!result.closed)return retain(result.reason||"metrics_early_close_unconfirmed");
      }
      const delay=()=>new Promise(r=>setTimeout(r,500));
      async function ensureReader(){
        const tab=await chrome.tabs.get(tabId);
        const win=await chrome.windows.get(tab.windowId);
        const check=await tabLedger.verifyMine(tabId);
        if(changed||focused.has(created.id)||win.focused||!tab.active||tab.pinned||tab.groupId>=0||tab.pendingUrl||
           !check.mine||check.entry.operator_seen||check.entry.lane!==lane||check.entry.key!==key)
          throw Error("metrics_reader_in_use");
      }
      function guard(method){
        const event=stops.get(tabId);
        const relevant=[event,...(event?.narrow||[])].find(e=>e?.reason && ([401,403,429].includes(e.http_status)||
          e.network?.request_type==="document" ||
          (method==="profileMatch"||!packet.permalink)||e.endpoint===new URL(packet.permalink).pathname+(method==="readAnalyticsDetail"?"/analytics":"") ||
          method==="readPermalink" && /\/graphql\/[^/]+\/TweetDetail$/.test(e.endpoint||"")));
        if(relevant)throw Object.assign(Error(relevant.reason),{stop:relevant});
        if(Date.now()>=deadline) throw Error("metrics_window_closed");
      }
      async function read(method,exact,rounds,shots){
        let lastReason="navigation_pending",lastDetail=null,atTarget=0,partial=null;
        for(let i=0;i<rounds;i++){
          guard(method);
          const tab=await chrome.tabs.get(tabId);
          if(tab.url!==exact){
            const path=(()=>{try{const u=new URL(tab.url);return u.origin==="https://x.com"?u.pathname:""}catch{return ""}})();
            const redirected=/^\/(?:login|i\/flow\/login)(?:\/|$)/.test(path)?"x_login_required":
              /^\/account\/access(?:\/|$)/.test(path)?"x_captcha_required":null;
            if(redirected)throw Object.assign(Error(redirected),{stop:{reason:redirected,observed_path:path}});
            if(tab.pendingUrl===exact||!tab.url||tab.url==="about:blank"||tab.url===entryUrl||profileProof&&tab.url===profileProof.profile||method==="readAnalyticsDetail"&&tab.url===packet.permalink){await delay();continue}
            throw Error("metrics_target_changed");
          }
          if(tab.pendingUrl&&tab.pendingUrl!==exact)throw Error("metrics_target_changed");
          atTarget++;
          if(!doc){
            const [installed]=await chrome.scripting.executeScript({target:{tabId},files:["x-post-metrics-reader.js"]});
            if(!installed?.documentId)throw Error("metrics_reader_unavailable");
            doc=installed.documentId;
            await tabLedger.annotate(tabId,{document_id:doc});
          }
          const [obs]=await chrome.scripting.executeScript({target:{tabId,documentIds:[doc]},
            func:(op,p,url)=>location.href===url?globalThis.YangmaoPostMetrics[op](p):{reason:"metrics_target_changed"},
            args:[method,packet,exact]});
          const result=obs?.result;
          if(shots){
            // 逐轮取证(CTO msg_b41ead993ba5):每轮一行紧凑快照——读者结论、
            // 面板容器与文本量、页面可见性、标签前后台与窗口焦点。不存正文。
            const d=result?.detail||null;
            const win=await chrome.windows.get(tab.windowId).catch(()=>null);
            shots.push({m:method,r:i,at:Date.now(),
              reason:result?.reason||result?.detail_state||null,
              dc:d?.dialog_count??null,dl:Array.isArray(d?.dialogs)?d.dialogs.map(x=>x.text_len):null,
              hs:d?.has_sheet_words??null,ph:d?.has_placeholder??null,
              ifr:d?.iframe_count??null,vis:d?.visibility??null,
              active:tab.active,focused:win?.focused??null});
          }
          guard(method);
          if(result?.stop)throw Object.assign(Error(result.stop),{stop:{reason:result.stop}});
          if(!result)throw Error("metrics_read_unavailable");
          if(method==="readAnalyticsDetail"&&result.numbers){
            partial={...result,numbers:{...partial?.numbers,...result.numbers}};
            if(partial.numbers.impressions)return partial;
            lastReason="impressions_not_observed";lastDetail=result.detail||null;
            await delay();continue;
          }
          if(!["analytics_loading","post_not_rendered","primary_column_unconfirmed"].includes(result.reason||result.detail_state))return result;
          lastReason=result.reason||result.detail_state;lastDetail=result.detail||null;
          await delay();
        }
        return {...partial,reason:partial?"impressions_not_observed":"metrics_not_rendered",
          ...(partial?{detail_state:"incomplete"}:{}),detail:{method,rounds,at_target_rounds:atTarget,last_reader_reason:lastReason,last_page_state:lastDetail}};
      }
      try{
        const lookup=packet.permalink==null&&packet.lookup?.profile==="https://x.com/ymtuanlive"&&(!!packet.lookup?.title||!!packet.lookup?.body)&&Number.isFinite(Date.parse(packet.lookup?.intent));
        if(packet.readonly!==true||packet.account!=="@ymtuanlive"||(!lookup&&(!/^\d{15,20}$/.test(packet.status_id)||
           packet.permalink!=="https://x.com/ymtuanlive/status/"+packet.status_id))||!Number.isFinite(deadline))throw Error("metrics_packet_unconfirmed");
        const {area,left,top}=await corner();
        entryUrl=ownedUrl="http://127.0.0.1:8774/browser-extension/reader-blank#metrics-"+crypto.randomUUID();
        chrome.windows.onFocusChanged.addListener(focus);
        chrome.tabs.onUpdated.addListener(changedTab);
        created=await chrome.windows.create({type:"normal",state:"normal",width:800,height:600,left,top,
          url:entryUrl,focused:false,incognito:false});
        if(!Number.isSafeInteger(created?.id)||created.id<0||created.incognito)throw Error("metrics_window_unconfirmed");
        const initial=created.tabs?.[0];
        let tab;
        for(let i=0;i<10;i++){
          const tabs=await chrome.tabs.query({windowId:created.id});
          if(tabs.length>1)break;
          const current=tabs[0];
          if(current&&current.url===entryUrl&&!current.pendingUrl&&current.status==="complete"){
            tab=current;break;
          }
          if(current?.pendingUrl&&current.pendingUrl!==entryUrl||
             current?.url&&current.url!==entryUrl&&current.url!=="about:blank")break;
          await delay();
        }
        if(!Number.isSafeInteger(tab?.id)||tab.id<0||tab.incognito||tab.windowId!==created.id||
           initial?.id!=null&&tab.id!==initial.id)throw Error("metrics_anchor_unconfirmed");
        tabId=tab.id;
        registered=await tabLedger.open(tabId,{lane,key,url:entryUrl,windowId:created.id,terminalReader:true,preserveOwner:true,
          readerAttempt:{id:job.id,post_job:job.post_job,claimed_at:job.claimed_at}});
        if(!registered)throw Error("metrics_anchor_registration_failed");
        await tabLedger.use(tabId);held=true;
        // Register the stop observation before the first X navigation.
        stops.set(tabId,null);
        guard();
        const win=await chrome.windows.get(created.id);
        if(!await untouched(tab)||win.state!=="normal"||win.type!=="normal"||
           win.width!==800||win.height!==600||!Number.isFinite(win.left)||!Number.isFinite(win.top)||
           win.left<area.left||win.top<area.top||win.left+800>area.left+area.width||
           win.top+600>area.top+area.height||Math.abs(win.left-left)>96||Math.abs(win.top-top)>96)
          throw Error("metrics_window_unconfirmed");
        if(lookup){
          await navigate(packet.lookup.profile);
          let found=await read("profileMatch",packet.lookup.profile,6);
          for(let screen=1;screen<6&&!found.match&&found.detail?.last_reader_reason==="post_not_rendered";screen++){
            await ensureReader();
            const move=await read("nextProfileScreen",packet.lookup.profile,1);
            if(!move.moved)break;
            found=await read("profileMatch",packet.lookup.profile,6);
          }
          if(!found.match)throw Error(found.reason||"profile_match_unconfirmed");
          profileProof=found.match;packet.permalink=profileProof.url;packet.status_id=profileProof.url.split("/").pop();doc=null;
          guard("profileMatch");
        }
        await navigate(packet.permalink);
        const roundShots=[];
        reading=await read("readPermalink",packet.permalink,36,roundShots);
        if(reading.permalink!==packet.permalink)throw Object.assign(Error(reading.reason||"metrics_post_unconfirmed"),{detail:reading.detail});
        if(profileProof){
          if(reading.published_at!==profileProof.published_at)throw Error("profile_target_changed");
          reading.evidence.profile_match=profileProof;
        }
        const href=reading.metrics.analytics_href;
        if(href===packet.permalink+"/analytics"){
          // The real link opens the author's analytics sheet in the same document.
          await ensureReader();
          navigation=href;
          const start=await read("openAnalytics",packet.permalink,1);
          if(start.opened){
            ownedUrl=href;navigation=null;
            await tabLedger.annotate(tabId,{url:href},owner);
            const result=await read("readAnalyticsDetail",href,36,roundShots);
            guard("readAnalyticsDetail");
            const values=result.numbers||{};
            reading.metrics.author_analytics=values;
            reading.evidence.backend_url=result.backend_url||null;
            reading.evidence.detail_state=result.detail_state||result.reason;
            if(result.detail)reading.evidence.detail_diagnostic=result.detail;
            if(values.impressions){
              reading.metrics.impressions=values.impressions.count;
              reading.metrics.impressions_source="analytics_detail_page";
              reading.metrics.impressions_unavailable=null;
            }else reading.metrics.impressions_unavailable=result.reason||"not_shown_in_post_analytics";
          }else reading.metrics.impressions_unavailable=start.reason||"analytics_entry_not_opened";
        }
        reading.evidence.round_snapshots=roundShots.slice(-80);
        const netLedger=globalThis.YangmaoNetLedger?.snapshot(tabId)||[];
        if(netLedger.length)reading.evidence.netledger=netLedger.slice(-40);
        const net=stops.get(tabId);
        const requests=[...(net?.reason?[net]:[]),...(net?.narrow||[])];
        if(requests.length)reading.evidence.observed_request_errors=requests.map(({endpoint,http_status,network})=>({endpoint,http_status,network}));
        reading.metrics.quotes=reading.metrics.author_analytics?.quotes||{count:null,reason:"not_observed"};
        finish={outcome:"capture",capture:reading};
      }catch(e){
        pageStopped=Boolean(e.stop);
        finish={outcome:e.stop?"stop":"failed",reason:String(e.message).slice(0,180),detail:e.stop||e.detail||null};
        if(reading?.metrics && reading.permalink===packet.permalink && reading.author===packet.account && (!profileProof||reading.evidence?.profile_match)){
          reading.metrics.impressions_unavailable=finish.reason;
          reading.evidence.detail_state="not_read";
          reading.evidence.backend_failure={reason:finish.reason,stop:e.stop||null};
          // The verified public samples survive; no further platform request follows a stop.
          finish={outcome:"capture",capture:reading};
        }
      }finally{
        let settled;
        try{settled=await call(token,{action:"finish",id:job.id,lease:job.lease,...finish})}
        finally{
          if(tabId!==undefined){
            stops.delete(tabId);
            globalThis.YangmaoNetLedger?.clear(tabId);
          }
          try{await cleanup(settled);}
          catch{await retain("metrics_cleanup_unconfirmed");}
          finally{
            chrome.windows.onFocusChanged.removeListener(focus);
            chrome.tabs.onUpdated.removeListener(changedTab);
          }
        }
      }
    }

    async function poll() {
      if (busy || reloading() || engine() !== "chrome") return;
      busy = true;
      try {
        const token = await pairingToken();
        if (!token) return;
        const capability={profile_lookup:true,daily_reconcile:typeof readback==="function",
          inline_mention_readback:inlineMentionReadback===true};
        const next = await call(token, { action: "next", ...capability });
        if (!Number.isSafeInteger(next.job?.id) || reloading()) return;
        const id = next.job.id;
        const claimed = await call(token, { action: "claim", id, ...capability });
        if (claimed.job?.id === id && typeof claimed.job.lease === "string" && claimed.job.lease) {
          const job=claimed.job;
          if(job.packet?.daily_reconcile){
            let reason="daily_readback_unconfirmed";
            try{
              if(!Number.isSafeInteger(job.packet.post_job)||job.packet.post_job<1)throw Error("daily_origin_unconfirmed");
              const result=await readback(job.packet.post_job,{id,lease:job.lease,claimed_at:job.claimed_at});
              if(result?.recorded===true)return;
              if(result?.error)reason=String(result.error).slice(0,180);
            }catch(error){reason=String(error?.message||reason).slice(0,180);}
            await call(token,{action:"finish",id,lease:job.lease,outcome:"failed",reason});
          }else await run(token, job);
        }
      } finally {
        busy = false;
      }
    }

    async function cleanupStatus(candidates){
      const token=await pairingToken();
      return token?call(token,{action:"reader_cleanup_status",candidates}):{terminal:[]};
    }

    return { poll, cleanupStatus, busy: () => busy };
  }

  globalThis.YangmaoPostMetricsTransport = { create };
})();
