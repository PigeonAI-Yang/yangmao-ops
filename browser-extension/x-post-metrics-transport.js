// X 帖子后台指标只读回采——传输层(classic worker 全局
// YangmaoPostMetricsTransport)。架构逐字对齐 x-list-transport:
// 服务端是唯一业务时钟(授单/到点/串行/过窗结算都在服务端),
// 扩展只按单张工作指令只读一篇已锁定的原帖并把指标交回。
// 缺链接时只读本人作品列表，采集过程不写平台。
(() => {
  const endpoint = "http://127.0.0.1:8774/api/x-post-metrics";
  const stopReasons = { 401: "x_login_required", 403: "x_forbidden", 429: "x_safety_cooldown" };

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
      const delay=()=>new Promise(r=>setTimeout(r,500));
      function guard(method){
        const event=stops.get(tabId);
        const relevant=[event,...(event?.narrow||[])].find(e=>e?.reason && ([401,403,429].includes(e.http_status)||
          e.network?.request_type==="document" ||
          (method==="profileMatch"||!packet.permalink)||e.endpoint===new URL(packet.permalink).pathname+(method==="readAnalyticsDetail"?"/analytics":"") ||
          method==="readPermalink" && /\/graphql\/[^/]+\/TweetDetail$/.test(e.endpoint||"")));
        if(relevant)throw Object.assign(Error(relevant.reason),{stop:relevant});
        if(Date.now()>=deadline) throw Error("metrics_window_closed");
      }
      async function read(method,exact,rounds){
        let lastReason="navigation_pending",lastDetail=null,atTarget=0;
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
          guard(method);
          if(result?.stop)throw Object.assign(Error(result.stop),{stop:{reason:result.stop}});
          if(!result)throw Error("metrics_read_unavailable");
          if(!["analytics_loading","post_not_rendered","primary_column_unconfirmed"].includes(result.reason||result.detail_state))return result;
          lastReason=result.reason||result.detail_state;lastDetail=result.detail||null;
          await delay();
        }
        return {reason:"metrics_not_rendered",detail:{method,rounds,at_target_rounds:atTarget,last_reader_reason:lastReason,last_page_state:lastDetail}};
      }
      try{
        const lookup=packet.permalink==null&&packet.lookup?.profile==="https://x.com/ymtuanlive"&&(!!packet.lookup?.title||!!packet.lookup?.body)&&Number.isFinite(Date.parse(packet.lookup?.intent));
        if(packet.readonly!==true||packet.account!=="@ymtuanlive"||(!lookup&&(!/^\d{15,20}$/.test(packet.status_id)||
           packet.permalink!=="https://x.com/ymtuanlive/status/"+packet.status_id))||!Number.isFinite(deadline))throw Error("metrics_packet_unconfirmed");
        entryUrl="about:blank";
        const tab=await chrome.tabs.create({url:entryUrl,active:false});
        tabId=tab.id;
        await tabLedger.open(tabId,{lane,key,url:entryUrl,windowId:tab.windowId,terminalReader:true,
          readerAttempt:{id:job.id,post_job:job.post_job,claimed_at:job.claimed_at}});
        await tabLedger.use(tabId);held=true;
        // Register the stop observation before the first X navigation.
        stops.set(tabId,null);
        guard();
        if(lookup){
          await chrome.tabs.update(tabId,{url:packet.lookup.profile}); await tabLedger.annotate(tabId,{url:packet.lookup.profile});
          let found=await read("profileMatch",packet.lookup.profile,6);
          for(let screen=1;screen<6&&!found.match&&found.detail?.last_reader_reason==="post_not_rendered";screen++){
            const move=await read("nextProfileScreen",packet.lookup.profile,1);
            if(!move.moved)break;
            found=await read("profileMatch",packet.lookup.profile,6);
          }
          if(!found.match)throw Error(found.reason||"profile_match_unconfirmed");
          profileProof=found.match;packet.permalink=profileProof.url;packet.status_id=profileProof.url.split("/").pop();doc=null;
          guard("profileMatch");
        }
        await chrome.tabs.update(tabId,{url:packet.permalink});
        await tabLedger.annotate(tabId,{url:packet.permalink});
        reading=await read("readPermalink",packet.permalink,36);
        if(reading.permalink!==packet.permalink)throw Object.assign(Error(reading.reason||"metrics_post_unconfirmed"),{detail:reading.detail});
        if(profileProof){
          if(reading.published_at!==profileProof.published_at)throw Error("profile_target_changed");
          reading.evidence.profile_match=profileProof;
        }
        const href=reading.metrics.analytics_href;
        if(href===packet.permalink+"/analytics"){
          // The real link opens the author's analytics sheet in the same document.
          const start=await read("openAnalytics",packet.permalink,1);
          if(start.opened){
            await tabLedger.annotate(tabId,{url:href});
            const result=await read("readAnalyticsDetail",href,36);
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
            const owner={expectedLane:lane,expectedKey:key};
            const cleanup=settled?.ok===true&&!pageStopped&&doc?
              await tabLedger.terminalRead(tabId,{lane,key,documentId:doc,receiptId:job.id}).catch(()=>null):null;
            if(held)await tabLedger.release(tabId);
            if(cleanup)void tabLedger.closeTerminal(tabId,cleanup,"automatic").catch(()=>{});
            else if(pageStopped)await tabLedger.retain(tabId,"metrics_access_evidence","evidence",owner).catch(()=>{});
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
