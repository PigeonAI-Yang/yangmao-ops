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
      const response = await fetch(endpoint, { method: "POST", signal: AbortSignal.timeout(["claim","finish"].includes(body.action)?30000:8000),
        headers: { "Content-Type": "application/json", "X-YM-Extension-Pairing": token }, body: JSON.stringify(body) });
      if (!response.ok) throw Error(`x_post_metrics_http_${response.status}`);
      return response.json();
    }

    async function run(token, job) {
      const packet=job.packet, key=String(job.id), lane="x-post-metrics";
      const deadline=Date.parse(job.deadline);
      let tabId, doc, finish, reading, entryUrl, profileProof, held=false;
      let created, attached=false, ownedUrl, changed=false, reservation=null;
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
          if(!await tabLedger.beginTemporaryNavigation(tabId,url,owner))throw Error("metrics_owner_changed");
          await chrome.tabs.update(tabId,{url});
          ownedUrl=url;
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
      async function cleanup(){
        if(!created)return {closed:true,reason:"not_created"};
        if(held)await tabLedger.release(tabId).catch(()=>{});
        held=false;
        if(!attached)return tabLedger.abandonTemporary(reservation?.token,{createdTabId:created.tabs?.[0]?.id??tabId});
        const win=await chrome.windows.get(created.id).catch(()=>null);
        const tabs=await chrome.tabs.query({windowId:created.id}).catch(()=>[]);
        if(created.focused||focused.has(created.id)||win?.focused){
          await tabLedger.unregister(tabId).catch(()=>{});
          return {closed:false,released:true,reason:"metrics_window_taken_over"};
        }
        let live=tabs.find(t=>t.id===tabId)||await chrome.tabs.get(tabId).catch(()=>null);
        for(let i=0;i<4&&tabs.length===1&&live?.pendingUrl;i++){
          await delay();
          live=await chrome.tabs.get(tabId).catch(()=>null);
        }
        if(live&&tabs.length===1&&tabs[0].id===tabId){
          const check=await tabLedger.verifyMine(tabId).catch(()=>null);
          if(!check?.mine&&["url_drifted","document_changed","document_unreachable","navigation_in_flight"].includes(check?.reason))
            await tabLedger.adoptExclusiveNavigation(tabId,{url:live.url},owner).catch(()=>false);
        }
        const result=await tabLedger.finishAuto(tabId,{...owner,windowId:created.id,
          urls:[ownedUrl].filter(Boolean),reason:finish?.reason||finish?.outcome||"metrics_finished"});
        if(result?.closed && tabLedger.waitForManagedWindowIdle)
          await tabLedger.waitForManagedWindowIdle(created.id,{...owner,tabId,mayClose:()=>!created.focused&&!focused.has(created.id)}).catch(()=>null);
        return result;
      }
      async function noteFinishFailure(error){
        try{
          const stored=await chrome.storage.local.get("ym_metrics_retained");
          const prior=Array.isArray(stored.ym_metrics_retained)?stored.ym_metrics_retained:[];
          const row={job:job.id,post_job:job.post_job??null,tab_id:tabId??null,window_id:created?.id??null,
            outcome:finish?.outcome||null,reason:"metrics_finish_unconfirmed",
            detail:String(error?.message||error||"finish_unconfirmed").slice(0,160),
            page_retained:false,at:new Date().toISOString()};
          await chrome.storage.local.set({ym_metrics_retained:[row,...prior].slice(0,40)});
        }catch{}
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
        const relevant=[event,...(event?.narrow||[])].find(e=>e?.reason && !globalThis.YangmaoAccessStops.isViewerBadgeCountsBypass429(e) &&
          ([401,403,429].includes(e.http_status)||
          e.network?.request_type==="document" ||
          (method==="profileMatch"||!packet.permalink)||e.endpoint===new URL(packet.permalink).pathname+(method==="readAnalyticsDetail"?"/analytics":"") ||
          method==="readPermalink" && /\/graphql\/[^/]+\/TweetDetail$/.test(e.endpoint||"")));
        if(relevant)throw Object.assign(Error(relevant.reason),{stop:relevant});
        if(Date.now()>=deadline) throw Error("metrics_window_closed");
      }
      async function read(method,exact,rounds,shots){
        let lastReason="navigation_pending",lastDetail=null,atTarget=0,partial=null,replacementAdopted=false;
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
          if(tab.pendingUrl){await delay();continue}
          if(method==="readAnalyticsDetail"){
            if(changed||focused.has(created.id)||!tab.active||tab.pinned||tab.groupId>=0||
               tab.windowId!==created.id||tab.incognito)throw Error("metrics_reader_in_use");
            if(tab.status!=="complete"){await delay();continue}
          }
          atTarget++;
          let obs;
          try{
            if(!doc){
              if(lastReason==="metrics_document_replaced"&&!replacementAdopted)
                replacementAdopted=await tabLedger.adoptExclusiveNavigation(tabId,{url:exact},owner).catch(()=>false);
              const [installed]=await chrome.scripting.executeScript({target:{tabId},files:["x-post-metrics-reader.js"]});
              if(!installed?.documentId)throw Error("metrics_reader_unavailable");
              doc=installed.documentId;
              if(!await tabLedger.settleTemporary(tabId,{url:exact,documentId:doc},owner))
                throw Error("metrics_owner_changed");
              if(method==="readAnalyticsDetail"){
                ownedUrl=exact;
                await ensureReader();
                guard(method);
              }
            }
            [obs]=await chrome.scripting.executeScript({target:{tabId,documentIds:[doc]},
              func:(op,p,url)=>location.href===url?globalThis.YangmaoPostMetrics[op](p):{reason:"metrics_target_changed"},
              args:[method,packet,exact]});
          }catch(error){
            const documentLost=/No document with id|No frame with id|document (?:was )?unloaded|frame was removed/i.test(String(error?.message||error));
            let ownershipReplaced=false,ownershipNavigation=false;
            if(method!=="openAnalytics"&&!documentLost&&String(error?.message||error)==="metrics_reader_in_use"){
              const ownership=await tabLedger.verifyMine(tabId).catch(()=>null);
              ownershipReplaced=["document_changed","document_unreachable"].includes(ownership?.reason);
            }
            if(method!=="openAnalytics"&&!documentLost&&String(error?.message||error)==="metrics_owner_changed"){
              const live=await chrome.tabs.get(tabId).catch(()=>null);
              const win=live?await chrome.windows.get(live.windowId).catch(()=>null):null;
              const siblings=live?await chrome.tabs.query({windowId:live.windowId}).catch(()=>[]):[];
              ownershipNavigation=Boolean(live&&win&&!live.incognito&&!win.focused&&!win.incognito&&
                live.active&&!live.pinned&&siblings.length===1&&siblings[0]?.id===tabId&&
                (live.url===exact||live.pendingUrl===exact));
            }
            if(method!=="openAnalytics"&&(documentLost||ownershipReplaced||ownershipNavigation)){
              doc=null;lastReason="metrics_document_replaced";lastDetail=null;
              replacementAdopted=await tabLedger.adoptExclusiveNavigation(tabId,{url:exact},owner).catch(()=>false);
              await delay();continue;
            }
            throw error;
          }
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
        // 服务端会把已核实唯一状态 ID 同时冻结到 direct_status_id/permalink/status_id。
        // 后续直读必须仍锁同一 ID，不能按当前主页或引用帖换目标。
        const directId=/^\d{15,20}$/.test(packet.direct_status_id||"")?packet.direct_status_id:null;
        if(directId&&directId!==packet.status_id)throw Error("metrics_packet_unconfirmed");
        const {area,left,top}=await corner();
        reservation=await tabLedger.reserveTemporary({lane,key,windowId:null});
        entryUrl=ownedUrl=reservation.url;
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
        const bound=await tabLedger.attachTemporary(reservation.token,tab,{windowId:created.id});
        if(!bound?.ok)throw Error("metrics_anchor_registration_failed");
        attached=true;
        tabLedger.noteSelfActivation?.(tabId,created.id,5000);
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
        if(directId&&reading.status_id!==directId)throw Object.assign(Error("metrics_direct_id_mismatch"),{detail:reading.detail});
        // 旧 in-flight 读取端没有 readback 字段时不补零；保留未知由服务端按 unverified 处理。
        if(profileProof){
          if(reading.published_at!==profileProof.published_at)throw Error("profile_target_changed");
          reading.evidence.profile_match=profileProof;
        }
        const href=reading.metrics.analytics_href;
        if(href===packet.permalink+"/analytics"){
          // The link can reload the document. Keep the original binding for the
          // single click, then bind the reader to the exact analytics page.
          await ensureReader();
          guard("openAnalytics");
          navigation=href;
          if(!await tabLedger.beginTemporaryNavigation(tabId,href,owner))throw Error("metrics_owner_changed");
          let start;
          try{
            start=await read("openAnalytics",packet.permalink,1);
          }catch(error){
            // Chrome can drop the click's reply during navigation. Never click twice.
            if(error.stop||!/No document with id|No frame with id|document (?:was )?unloaded/i.test(error.message))throw error;
            start={navigationPending:true};
          }
          if(start.opened||start.navigationPending){
            doc=null;
            const result=await read("readAnalyticsDetail",href,36,roundShots);
            guard("readAnalyticsDetail");
            if(result.numbers&&result.backend_url!==href)throw Error("metrics_target_changed");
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
          navigation=null;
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
        finish={outcome:e.stop?"stop":"failed",reason:String(e.message).slice(0,180),detail:e.stop||e.detail||null};
        if(reading?.metrics && reading.permalink===packet.permalink && reading.author===packet.account && (!profileProof||reading.evidence?.profile_match)){
          reading.metrics.impressions_unavailable=finish.reason;
          reading.evidence.detail_state="not_read";
          reading.evidence.backend_failure={reason:finish.reason,stop:e.stop||null};
          // The verified public samples survive; no further platform request follows a stop.
          finish={outcome:"capture",capture:reading};
        }
      }finally{
        try{
          const settled=await call(token,{action:"finish",id:job.id,lease:job.lease,...finish});
          if(settled?.ok===false)await noteFinishFailure(settled?.error||"finish_rejected");
        }catch(error){await noteFinishFailure(error);}
        if(tabId!==undefined){
          stops.delete(tabId);
          globalThis.YangmaoNetLedger?.clear(tabId);
        }
        try{await cleanup();}
        catch{if(attached)await tabLedger.markCleanupPending(tabId,"metrics_cleanup_unconfirmed",owner).catch(()=>{});}
        finally{
          chrome.windows.onFocusChanged.removeListener(focus);
          chrome.tabs.onUpdated.removeListener(changedTab);
        }
      }
    }

    async function poll() {
      if (busy || reloading() || engine() !== "chrome") return;
      busy = true;
      try {
        const token = await pairingToken();
        if (!token) return;
        if (tabLedger?.recoverTemporary) {
          const recovery = await tabLedger.recoverTemporary("x-post-metrics").catch(()=>null);
          if (!recovery || recovery.blocked) return;
        }
        const capability={profile_lookup:true,daily_reconcile:typeof readback==="function",
          inline_mention_readback:inlineMentionReadback===true};
        const next = await call(token, { action: "next", ...capability });
        if (!Number.isSafeInteger(next.job?.id) || reloading()) return;
        const id = next.job.id;
        const claimed = await call(token, { action: "claim", id,browser:await globalThis.YangmaoDesktopIdentity.caller(engine()), ...capability });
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
