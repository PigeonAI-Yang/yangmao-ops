const nightReviewJobs = new Set();
let unfollowDispatchBusy=false;
let unfollowDispatchDiag={at:null,stage:"not_started",reason:null,task:null,final_reason:null,last_skip:null};
function noteUnfollowDispatch(stage,reason=null,extra={}){
  unfollowDispatchDiag={at:new Date().toISOString(),stage,reason,
    task:extra.task??null,final_reason:extra.final_reason??null,
    last_skip:unfollowDispatchDiag.last_skip||null};
}
function skipUnfollowDispatch(reason){
  unfollowDispatchDiag.last_skip={at:new Date().toISOString(),reason};
}
function nightUnfollowDiagnostics(){
  return {...unfollowDispatchDiag,busy:unfollowDispatchBusy,open_jobs:nightReviewJobs.size};
}
const nightLane = "x-unfollow";
const NIGHT_REVIEW_REPLY_MS = 23000;

function nightProfileRequest(raw, expected){
  try{
    const url=new URL(raw);
    if(!["https://x.com","https://api.x.com"].includes(url.origin) ||
       !/^\/(?:i\/api\/)?graphql\/[A-Za-z0-9_-]+\/UserByScreenName$/.test(url.pathname))return false;
    const args=JSON.parse(url.searchParams.get("variables"));
    return typeof args?.screen_name==="string"&&args.screen_name.toLowerCase()===expected.target;
  }catch{return false;}
}

function nightProfileSignal(raw,expected,observed_at){
  if(typeof raw!=="string"||raw.length>262144)return null;
  try{
    const user=JSON.parse(raw)?.data?.user?.result;
    const names=[user?.core?.screen_name,user?.legacy?.screen_name].filter(n=>typeof n==="string");
    if(!names.length||names.some(n=>n.toLowerCase()!==expected.target)||user.rest_id!==expected.uid)return null;
    const values=[user.relationship_perspectives?.followed_by,user.legacy?.followed_by]
      .filter(v=>typeof v==="boolean");
    if(!values.length||values.some(v=>v!==values[0]))return null;
    return {uid:expected.uid,followed_by:values[0],observed_at};
  }catch{return null;}
}

function nightRequestTiming(headers,now){
  const at=Date.parse(now);
  const field=(key,relative)=>{
    if(!headers||typeof headers!=="object")return {state:"not_collected"};
    const value=Object.entries(headers).find(([name])=>name.toLowerCase()===key)?.[1];
    if(typeof value!=="string"||!value.trim())return {state:"not_seen"};
    const raw=value.trim();
    const when=/^\d{1,12}$/.test(raw)?Number(raw)*1000+(relative?at:0):Date.parse(raw);
    return Number.isFinite(when)&&when>=at&&when<=at+30*86400000?
      {state:"observed",time:new Date(when).toISOString()}:{state:"unconfirmed"};
  };
  return {request_type:"page_api",observed_at:now,retry_after:field("retry-after",true),reset:field("x-rate-limit-reset",false)};
}

// 12-22 X 主页停发 UserByScreenName XHR 兜底（followback_unknown 根因）：
// 主页 SSR HTML 仍内嵌当前账号视角的关系对象（escaped/plain 两种序列化兼容）。
// nightWatch（debugger 抓 XHR）取不到信号时，页内先重取同一 URL 的 SSR 文本按 uid 精确
// 取值；SSR 不再内嵌关系对象时，用同页登录凭证读取同一 UserByScreenName 操作的结构化
// JSON。多条记录值冲突、账号/UID 不符、字段缺失或非 200 一律不给信号（宁缺勿猜）。
async function nightSsrSignal(tabId,ctx,seen,diagOut){
  const publish=(payload,override)=>{
    const diag=payload&&typeof payload==="object"&&payload.diag&&typeof payload.diag==="object"?payload.diag:{reason:"malformed_result"};
    if(override)diag.reason=override;
    if(diagOut&&typeof diagOut==="object"){
      for(const key of Object.keys(diagOut))delete diagOut[key];
      Object.assign(diagOut,diag);
    }
    if(override)return null;
    const v=payload?.signal;
    if(!v||v.uid!==ctx.uid||typeof v.followed_by!=="boolean"||typeof v.observed_at!=="string")return null;
    return {uid:v.uid,followed_by:v.followed_by,observed_at:v.observed_at};
  };
  try{
    const [entry]=await chrome.scripting.executeScript({target:{tabId,frameIds:[0]},injectImmediately:true,
      func:async (uid,target)=>{
        const count=(text,needle)=>{
          if(!needle)return 0;
          let n=0,at=0;
          while((at=text.indexOf(needle,at))>=0){n++;at+=needle.length;}
          return n;
        };
        const positions=(text,needle,cap)=>{
          const out=[];let at=0;
          while(out.length<cap&&(at=text.indexOf(needle,at))>=0){out.push(at);at+=needle.length;}
          return out;
        };
        const diag={http_status:null,html_len:0,has_perspectives:false,has_uid:false,
          reason:null,rp_count:0,rp_plain_count:0,fb_count:0,fb_plain_count:0,uid_count:0,
          rest_uid_count:0,legacy_hits:0,legacy_fb_hits:0,rest_positions:[],nearest_rp:[],
          api_status:null,api_len:0,api_reason:null,signal_source:null};
        const finish=(signal,reason)=>{
          diag.reason=reason;
          return {signal,diag};
        };
        const apiSignal=async()=>{
          try{
            const screenName=typeof target==="string"?target.replace(/^@/,"").toLowerCase():"";
            if(!screenName)return "target_unconfirmed";
            const ct0=((typeof document==="object"&&document?document.cookie||"":"").match(/(?:^|;\s*)ct0=([^;]+)/)||[])[1];
            if(!ct0)return "credentials_unconfirmed";
            const variables={screen_name:screenName,withGrokTranslatedBio:true};
            const features={hidden_profile_subscriptions_enabled:true,
              profile_label_improvements_pcf_label_in_post_enabled:true,
              responsive_web_profile_redirect_enabled:true,
              rweb_tipjar_consumption_enabled:false,
              verified_phone_label_enabled:false,
              subscriptions_verification_info_is_identity_verified_enabled:true,
              subscriptions_verification_info_verified_since_enabled:true,
              highlights_tweets_tab_ui_enabled:true,
              responsive_web_twitter_article_notes_tab_enabled:true,
              subscriptions_feature_can_gift_premium:false,
              creator_subscriptions_tweet_preview_api_enabled:true,
              responsive_web_graphql_timeline_navigation_enabled:true};
            const fieldToggles={withPayments:false,withAuxiliaryUserLabels:true};
            const query="variables="+encodeURIComponent(JSON.stringify(variables))+
              "&features="+encodeURIComponent(JSON.stringify(features))+
              "&fieldToggles="+encodeURIComponent(JSON.stringify(fieldToggles));
            const bearer="AAAAAAAAAAAAAAAAAAAAANRILgAAAAAAnNwIzUejRCOuH5E6I8xnZz4puTs%3D1Zv7ttfk8LF81IUq16cHjhLTvJu4FA33AGWWjCpTnA";
            const response=await fetch("https://x.com/i/api/graphql/AMIBMjtxEEATh4z8V9GtRg/UserByScreenName?"+query,{
              credentials:"include",
              headers:{
                "authorization":"Bearer "+decodeURIComponent(bearer),
                "x-csrf-token":ct0,
                "x-twitter-active-user":"yes",
                "x-twitter-auth-type":"OAuth2Session"
              }
            });
            diag.api_status=response.status;
            if(response.status!==200)return "api_non_200";
            const raw=await response.text();
            diag.api_len=typeof raw==="string"?raw.length:0;
            if(typeof raw!=="string"||raw.length>262144)return "api_length_out_of_range";
            let data;
            try{data=JSON.parse(raw);}catch{return "api_malformed_json";}
            const user=data?.data?.user?.result;
            if(!user||typeof user!=="object")return "api_missing_user";
            const names=[user?.core?.screen_name,user?.legacy?.screen_name].filter(n=>typeof n==="string");
            if(!names.length||names.some(n=>n.toLowerCase()!==screenName))return "api_wrong_user";
            if(user.rest_id!==uid)return "api_wrong_uid";
            const values=[user.relationship_perspectives?.followed_by,user.legacy?.followed_by]
              .filter(v=>typeof v==="boolean");
            if(!values.length)return "api_missing_followed_by";
            if(values.some(v=>v!==values[0]))return "api_conflict";
            return {signal:{uid,followed_by:values[0],observed_at:new Date().toISOString()}};
          }catch{return "api_fetch_error";}
        };
        try{
          const response=await fetch(location.href,{credentials:"include"});
          diag.http_status=response.status;
          if(response.status!==200)return finish(null,"non_200");
          const html=await response.text();
          diag.html_len=typeof html==="string"?html.length:0;
          if(typeof html!=="string"||html.length<1024||html.length>4194304)return finish(null,"length_out_of_range");
          const rpNeedle='\\"relationship_perspectives\\"';
          const rpPlain='"relationship_perspectives"';
          const fbNeedle='\\"followed_by\\"';
          const fbPlain='"followed_by"';
          diag.rp_count=count(html,rpNeedle);
          diag.rp_plain_count=count(html,rpPlain);
          diag.fb_count=count(html,fbNeedle);
          diag.fb_plain_count=count(html,fbPlain);
          diag.uid_count=count(html,uid);
          diag.has_perspectives=diag.rp_count+diag.rp_plain_count>0;
          diag.has_uid=diag.uid_count>0;
          const restPositions=[
            ...positions(html,'\\"rest_id\\":\\"'+uid+'\\"',4),
            ...positions(html,'"rest_id":"'+uid+'"',4),
          ].sort((a,b)=>a-b).slice(0,6);
          diag.rest_uid_count=restPositions.length;
          diag.rest_positions=restPositions;
          const rpPositions=[...positions(html,rpNeedle,10),...positions(html,rpPlain,10)].sort((a,b)=>a-b);
          diag.nearest_rp=restPositions.slice(0,4).map(at=>{
            let best=null;
            for(const rp of rpPositions){
              const d=rp-at;
              if(best===null||Math.abs(d)<Math.abs(best))best=d;
            }
            return best;
          });
          const rowForms=[
            {row:/\\"relationship_perspectives\\":\{([^{}]*)\},\\"rest_id\\":\\"(\d+)\\"/g,
              fb:/\\"followed_by\\":(true|false)/},
            {row:/"relationship_perspectives":\{([^{}]*)\},"rest_id":"(\d+)"/g,
              fb:/"followed_by":(true|false)/},
          ];
          let value=null,hit,rows=0,fbRows=0,conflict=false;
          for(const form of rowForms){
            while((hit=form.row.exec(html))!==null){
              if(hit[2]!==uid)continue;
              rows++;
              const found=form.fb.exec(hit[1]);
              if(!found)continue;
              fbRows++;
              const v=found[1]==="true";
              if(value===null)value=v;
              else if(value!==v)conflict=true;
            }
          }
          diag.legacy_hits=rows;
          diag.legacy_fb_hits=fbRows;
          if(conflict)return finish(null,"conflict");
          if(value===null){
            const api=await apiSignal();
            if(api?.signal){
              diag.signal_source="graphql_user_by_screen_name";
              return finish(api.signal,null);
            }
            diag.api_reason=typeof api==="string"?api:"api_malformed_result";
            return finish(null,"no_match");
          }
          diag.signal_source="ssr_html";
          return finish({uid,followed_by:value,observed_at:new Date().toISOString()},null);
        }catch{return finish(null,"fetch_error");}
      },args:[ctx.uid,ctx.target]});
    if(!entry||entry.frameId!==0)return publish(entry?.result,"frame_mismatch");
    if(seen?.entry?.documentId&&entry.documentId!==seen.entry.documentId)return publish(entry.result,"doc_mismatch");
    return publish(entry.result,null);
  }catch{
    if(diagOut&&typeof diagOut==="object"){
      for(const key of Object.keys(diagOut))delete diagOut[key];
      Object.assign(diagOut,{reason:"injection_error"});
    }
    return null;
  }
}

async function nightWatch(tabId,ctx){
  const debug={tabId}, requests=new Map();
  const cmd=(method,p)=>chrome.debugger.sendCommand(debug,method,p);
  let attached=false,closed=false,started=Infinity,frame=null;
  const reads=[];
  const denied=[];
  const event=(src,name,p)=>{
    if(closed||src.tabId!==tabId)return;
    if(name==="Network.requestWillBeSent"){
      // Redirects reuse request IDs. Re-evaluate the exact normal profile request.
      requests.delete(p.requestId);
      if(p.frameId===frame&&p.wallTime>=started/1000&&nightProfileRequest(p.request?.url,ctx)&&requests.size<12)
        requests.set(p.requestId,{loader:p.loaderId,cached:false,ready:false});
      return;
    }
    const e=requests.get(p.requestId);
    if(!e)return;
    if(name==="Network.requestServedFromCache")e.cached=true;
    if(name==="Network.responseReceived"){
      const r=p.response;
      if(p.frameId!==frame||p.loaderId!==e.loader||!nightProfileRequest(r?.url,ctx))return;
      if([401,403,429].includes(r.status)){
        const observed_at=new Date().toISOString();
        denied.push({loader:e.loader,http_status:r.status,observed_at,network:nightRequestTiming(r.headers,observed_at)});
        requests.delete(p.requestId);
      }else if(r.status===200&&!r.fromDiskCache&&!r.fromServiceWorker&&!r.fromPrefetchCache&&!e.cached)
        e.ready=true;
    }
    if(name==="Network.loadingFailed")requests.delete(p.requestId);
    if(name==="Network.loadingFinished"){
      requests.delete(p.requestId);
      if(!e.ready||e.cached||p.encodedDataLength>262144||reads.length>=12)return;
      const at=new Date().toISOString();
      reads.push({loader:e.loader,value:cmd("Network.getResponseBody",{requestId:p.requestId})
        .then(r=>r.base64Encoded?null:nightProfileSignal(r.body,ctx,at)).catch(()=>null)});
    }
  };
  const close=async()=>{
    closed=true;
    chrome.debugger.onEvent.removeListener(event);
    if(attached)await chrome.debugger.detach(debug).catch(()=>{});
  };
  try{
    await chrome.debugger.attach(debug,"1.3"); attached=true;
    frame=(await cmd("Page.getFrameTree"))?.frameTree?.frame?.id;
    if(!frame){await close();return null;}
    chrome.debugger.onEvent.addListener(event);
    await cmd("Network.enable",{maxTotalBufferSize:524288,maxResourceBufferSize:262144});
  }catch{await close();return null;}
  return {
    start:()=>{started=Date.now();}, close,
    current:async()=>{
      const top=(await cmd("Page.getFrameTree").catch(()=>null))?.frameTree?.frame;
      if(!top||top.id!==frame||followProfileRoute(top.url)!==ctx.profile_url)return {};
      const values=await Promise.race([
        Promise.all(reads.filter(e=>e.loader===top.loaderId).map(e=>e.value)),
        waiting(750).then(()=>[])
      ]);
      const signals=values.filter(Boolean);
      return {
        signal:signals.length&&signals.every(s=>s.followed_by===signals[0].followed_by)?signals[0]:null,
        stop:denied.find(e=>e.loader===top.loaderId)||null
      };
    }
  };
}

async function nightPage(h,ctx,stage,expires){
  const b=h.binding;
  let tab=await chrome.tabs.get(b.tab_id).catch(()=>null);
  if(!tab||tab.incognito||tab.windowId!==b.window_id||tab.pinned)return {result:{status:"loading"}};
  // 与 observeFollowTab 同一激活纪律：未激活页的渲染管线可能冻结，失焦时有界重激活后再读。
  if(!tab.active&&Number.isSafeInteger(b.window_id)){
    const reactivations=b.focus_reactivations||0;
    if(reactivations<RELATIONSHIP_FOCUS_REACTIVATE_MAX){
      b.focus_reactivations=reactivations+1;
      const cancel=h.ledger?.noteSelfActivation?.(tab.id,b.window_id,1500);
      try{await chrome.tabs.update(tab.id,{active:true});}
      catch{cancel?.();}
      await waiting(800);
      await saveFollowTab(h);
      tab=await chrome.tabs.get(b.tab_id).catch(()=>tab);
    }
  }
  const activation={focus_reactivations:b.focus_reactivations||0};
  const out=(result,entry)=>({result,entry,activation});
  if(!tab||tab.pendingUrl||!tab.url||!tab.url.startsWith("https://x.com/")||b.navigationConflict)
    return out({status:"loading"});
  const matching=followProfileRoute(tab.url)===ctx.profile_url;
  if(b.document_id&&(!matching||!sameFollowTab(h,await h.ledger.verifyMine(tab.id))))
    return out({status:"document_unconfirmed"});
  if(b.document_id){
    const [top]=await chrome.scripting.executeScript({target:{tabId:tab.id,frameIds:[0]},injectImmediately:true,
      func:href=>window===window.top&&location.href===href,args:[tab.url]}).catch(()=>[]);
    if(top?.documentId!==b.document_id||top.result!==true)return out({status:"document_unconfirmed"});
  }
  const target=b.document_id?{tabId:tab.id,documentIds:[b.document_id]}:{tabId:tab.id,frameIds:[0]};
  if(stage&&!b.document_id)return out({status:"document_unconfirmed"});
  // captureAccountControls 常开（站主 12-13 亲批三修单）：失败时 DOM 现场
  // （控件存在性/可见性/可见域）随 finish 落库，不再写死 false。
  // relationFollowReadAuto：eval 通道死时自动补 func 直引 proof（12-21 修复）。
  const {entry}=await relationFollowReadAuto(tab.id,target,
    [ctx,null,{stage:stage||null,expires:expires||null},true],tab.url);
  if(entry?.frameId!==0||typeof entry.documentId!=="string"||
     b.document_id&&entry.documentId!==b.document_id)return out({status:"document_unconfirmed"});
  if(!b.document_id&&matching){
    const owned=await h.ledger.verifyMine(tab.id).catch(()=>null);
    const [origin]=await chrome.scripting.executeScript({target:{tabId:tab.id,documentIds:[entry.documentId]},
      func:href=>window===window.top&&location.href===href,args:[tab.url]}).catch(()=>[]);
    const live=await chrome.tabs.get(tab.id).catch(()=>null);
    if(origin?.documentId!==entry.documentId||origin.result!==true||live?.url!==tab.url||
       !await followOpeningReservation(h,live,ctx))return out({status:"document_unconfirmed"});
    if(["tabfix-r48","tabfix-r49"].includes(owned?.entry?.managed)){
      if(!await h.ledger.settleTemporary(tab.id,{url:tab.url,documentId:entry.documentId},
        {expectedLane:h.lane,expectedKey:h.caseKey}))
        return out({status:"document_unconfirmed"});
    }else await h.ledger.annotate(tab.id,{url:tab.url,document_id:entry.documentId});
    b.document_id=entry.documentId;
    await saveFollowTab(h);
  }
  return out(entry.result,entry);
}

function nightStop(tabId,result){
  const seen=stops.get(tabId);
  if(seen?.reason&&seen.network?.request_type==="document")
    return {reason:seen.reason,stop_evidence:{...followRequestEvidence(seen),
      ...(result?.stop===seen.reason&&result?.stop_notice?{visible_notice:result.stop_notice}:{})}};
  if(result?.stop)
    return {reason:result.stop,stop_evidence:result.stop_notice?{visible_notice:result.stop_notice}:{}};
  return null;
}

async function nightTrackLimited(caseKey,stop){
  const receipt={status:"profile_request_stopped",operation:"UserByScreenName",http_status:stop.http_status,
    observed_at:stop.observed_at,network:stop.network};
  await chrome.storage.local.set({["ym_unfollow_limited:"+caseKey]:receipt}).catch(()=>{});
  return receipt;
}

function nightEvidence(h,seen,signal=null){
  // account_controls 是上报 evidence 的页面诊断快照，不属于浏览器读回契约
  // （服务端 FollowBrowserRead deny_unknown_fields，r36 把它带进去导致 extractor
  // 层纯文本拒答、8 单全灭 handler_interrupted——v0.1.10 回归实证）。此处剥除，
  // 快照内容不丢：它随 execution_trace 落库。
  const {status,badge,account_controls,...browser}=seen.result;
  return {browser:{...browser,tab_id:h.binding.tab_id,document_id:seen.entry.documentId},
    badge,profile_signal:signal};
}

async function nightReviewCommand(message,sender,run){
  if(engine()!=="chrome"||!/^\d{4}-\d{2}-\d{2}$/.test(message.day)||
     !Number.isSafeInteger(message.id)||message.id<1||typeof message.actor!=="string"||
     !message.actor.trim()||message.actor.length>64||!sender.tab||!Number.isSafeInteger(sender.tab.windowId)||
     !["night_review","night_execute"].includes(message.command))throw Error("请选择日常 Chrome 中已领取的原取关单");
  const automatic=Boolean(run);
  const execute=automatic||message.command==="night_execute";
  const call=(action,extra={})=>relationFollowCall(message,action,extra);
  const ctx=run?.job||await call(execute?"night_execution_context":"night_review_context");
  if(!["awaiting_browser_observation","reconciliation_only","ready_to_open_confirmation"].includes(ctx.status))return ctx;
  if(ctx.review!==true||ctx.account!=="@ymtuanlive"||!/^[a-z0-9_]{1,15}$/.test(ctx.target)||
    !/^[1-9]\d{0,23}$/.test(ctx.uid)||ctx.profile_url!=="https://x.com/"+ctx.target)return {status:"profile_unconfirmed"};
  if(execute&&!automatic&&ctx.status!=="ready_to_open_confirmation")return ctx;

  const key=message.day+":"+message.id, holdKey="ym_unfollow_limited:"+key;
  const reconciling=ctx.status==="reconciliation_only";
  const limited=(await chrome.storage.local.get(holdKey))[holdKey];
  let close=false, why="awaiting_operation", intentAttempted=false, watch=null;
  // 12-21 分窗：窗口归 lane 自有窗，永不采纳 sender.tab.windowId
  // （自动路径的合成 sender 也只是借道，窗口选择统一走 relationshipLaneWindow）。
  const laneWindowId=await relationshipLaneWindow(nightLane).catch(()=>null);
  if(!Number.isSafeInteger(laneWindowId)||laneWindowId<0)return {status:"profile_unconfirmed"};
  let h=await loadFollowTab(key,laneWindowId,ctx,nightLane,automatic);
  if(run)run.handle=h;
  if(h?.blocked)return {status:h.blocked};
  if(!h&&(reconciling||execute&&!automatic))return {status:"original_document_unconfirmed"};
  if(!h&&limited)return limited;
  if(!h)h=await openFollowTab(key,laneWindowId,ctx.profile_url,nightLane);
  if(run)run.handle=h;
  const b=h.binding, tabId=b.tab_id;
  try{
    // 取关 lane execution_trace（与关注 lane 同构，站主 12-13 亲批三修单）：
    // 阶段、耗时、末次探针与 DOM 控件现场随 finish 落库，失败单不许 NULL 证据。
    const trace=run?run.trace:null;
    const mark=(stage,code)=>{if(trace){trace.stage=stage;trace.code=code;}};
    mark("open_profile","not_observed");
    if(!h.referenced||!b.ledger_opened_at)return {status:"tab_ownership_unconfirmed"};
    const expectedDoc=execute&&!automatic?ctx.browser:reconciling?ctx.original_browser:null;
    if(expectedDoc&&(expectedDoc.tab_id!==tabId||expectedDoc.document_id!==b.document_id))
      return {status:"original_document_unconfirmed"};
    let signal=null, seen=null;
    const report=async evidence=>{
      why="access_stop";
      if(run){run.stop=evidence;return {status:"access_stop"};}
      return await call("night_review_stop",evidence);
    };
    const writeStop=()=>[stops.get(tabId),...(stops.get(tabId)?.narrow||[])].find(e=>
      e?.network?.request_type==="page_api"&&["DestroyFriendship","DeleteFriendship","Unfollow","FriendshipsDestroy"]
        .includes(followOperation(e)))||null;
    const read=async(stage,expires)=>{
      if(nightStop(tabId,null))return {result:{status:"blocked_before_next_step"}};
      const page=await nightPage(h,ctx,stage,expires);
      if(trace){
        trace.checks=(trace.checks||0)+1;
        trace.last_probe=page?.result?.status||"no_result";
        if(page?.result?.account_controls)trace.account_controls=page.result.account_controls;
        if(page?.activation)trace.activation=page.activation;
        if(stage)trace.stage=stage;
      }
      return page;
    };
    if((!execute||automatic)&&!reconciling&&h.blankReady){
      stops.set(tabId,null);
      watch=await nightWatch(tabId,ctx);
      if(run){
        const grant=await run.send("navigate");
        if(grant?.allowed!==true)return {status:"navigation_not_permitted"};
      }
      watch?.start();
      await navigateFollowTab(h,6000);
    }
    // 激活修复后水合需 7-12 秒（r34 扫描线实证区间），观察窗从 9 秒加长到
    // 22 秒；首轮超时仍为 loading/document_unconfirmed 时按三修单退避重导
    // 航一轮再上报，导航失败不再一锤定终态。
    const until=Date.now()+22000;
    let renavigated=false;
    let ssrTried=null;
    do{
      seen=await read();
      const pause=nightStop(tabId,seen.result);
      if(pause)return report(pause);
      const data=await watch?.current();
      signal=data?.signal||null;
      if(data?.stop){
        // Only this exact page's native profile request. Never reissue it in this case.
        const result=await nightTrackLimited(key,data.stop);
        if(run){
          const {http_status,operation,network}=result;
          const evidence={http_status,operation,network};
          run.issues.push(evidence);
          run.targetRequestStop=evidence;
          const saved=await run.send("target_request_stop",{evidence}).catch(()=>null);
          if(saved?.status==="target_request_stop_recorded")run.targetRequestStop=null;
        }
        if(seen.result?.status!=="observed"||!seen.result.badge)return result;
        signal=null;  // The positive on-page badge can still be retained.
      }
      // 12-22 SSR 兜底：X 停发 UserByScreenName XHR 后 nightWatch 恒无信号。
      if(!signal&&!reconciling&&seen.result?.status==="observed"&&!seen.result.badge&&
         seen.entry?.documentId&&ssrTried!==seen.entry.documentId){
        ssrTried=seen.entry.documentId;
        const ssrDiag={};
        signal=await nightSsrSignal(tabId,ctx,seen,ssrDiag);
        if(trace){
          trace.ssr_signal=signal?{followed_by:signal.followed_by}:null;
          if(Object.keys(ssrDiag).length)trace.ssr_diag=ssrDiag;
        }
      }
      if(seen.result?.status==="observed"&&(!watch||signal||data?.stop||seen.result.badge))break;
      if(["wrong_account","wrong_uid","wrong_page"].includes(seen.result?.status)||execute&&!automatic||reconciling)break;
      await waiting(400);
      if(run&&!renavigated&&["loading","document_unconfirmed"].includes(seen.result?.status)&&Date.now()>until-8000){
        renavigated=true;
        if(trace){trace.stage="retry_navigation";trace.retried_navigation=true;}
        // navigateFollowTab 对已在途/已绑定文档的一次性守卫会让二次调用空转，
        // 这里退避重导航的对象只能是尚无文档绑定的新开页（requeue 结案即关标签，
        // 自动链路不再认领尸体页），重置 blankReady 让同 URL 重导航真实发出。
        if(!h.binding.document_id)h.blankReady=true;
        await navigateFollowTab(h,6000).catch(()=>{});
      }
    }while(Date.now()<until);
    if(seen?.result?.status!=="observed"){
      close=!execute&&!reconciling;
      why=seen?.result?.status||"profile_unconfirmed";return {status:why};
    }
    // Bind the read after the asynchronous response and prevent mixing documents.
    seen=await read();
    const pause=nightStop(tabId,seen.result);
    if(pause)return report(pause);
    if(seen.result?.status!=="observed"||seen.entry?.documentId!==b.document_id)
      return {status:"profile_unconfirmed"};
    if(!execute){
      const r=await call("observe_night_review",{night_read:nightEvidence(h,seen,reconciling?null:signal)});
      close=r.status==="confirmed"||!reconciling&&
        !(r.viewer_relationship==="following"&&r.followback==="explicitly_not_seen");
      why=close?r.status:"awaiting_operation";
      return r;
    }
    let proofEnd=ctx.evidence_valid_until;
    if(run){
      const observation=await run.send("observe",{night_read:nightEvidence(h,seen,signal)});
      if(observation.viewer_relationship==="not_following")return {status:"already_not_following"};
      if(observation.followback==="confirmed")return {status:"followback_confirmed"};
      if(observation.followback!=="explicitly_not_seen")return {status:"followback_unknown"};
      proofEnd=new Date(Date.parse(observation.profile_signal_at)+120000).toISOString();
    }
    if(limited||seen.result.badge||seen.result.viewer_relationship!=="following"||
       (!automatic&&Date.now()>=Date.parse(ctx.evidence_valid_until)))return {status:"relation_changed_before_action"};
    seen=await read("plan",proofEnd);
    const planStop=nightStop(tabId,seen.result);
    if(planStop)return report(planStop);
    if(seen.result?.status!=="observed")return {status:seen.result?.status||"unfollow_control_unconfirmed"};
    // The platform opener might act directly on a future UI; journal before
    // touching either native control. A lost response never permits a replay.
    const pacing=await YangmaoXRequestPacer.consume("unfollow_click",ctx.request_pacing||undefined,
      {profile:ctx.profile_url},Date.parse(proofEnd));
    if(!pacing||writeStop())return {status:"not_submitted",reason:"pacing_or_access_wait"};
    const pacedStop=nightStop(tabId);
    if(pacedStop)return report(pacedStop);
    // pacing 至少 8-15 秒，而 begin 的同读核验只接受 12 秒内的新鲜读：
    // pacing 前那次 plan 读上行必死（实测 4195：观察完成到 begin 间隔 23.8 秒，
    // same_read 新鲜度条件系统性不成立，是整批没有一单能过 begin 的结构性原因）。
    // 在 pacing 之后、begin 之前重读一次页面——纯 DOM 读不产生 X 写请求、不占
    // pacing 预算；读不到观察态说明页面在 pacing 期间变了，直接按可重试失败上报
    // 而不是拿陈旧证据撞 contract。begin 前移（pacing 前登记）被否：pacing 流产
    // 会留下未配对的意图行，反而制造死锁。
    seen=await read("plan",proofEnd);
    const reStop=nightStop(tabId,seen.result);
    if(reStop)return report(reStop);
    if(seen.result?.status!=="observed")return {status:seen.result?.status||"unfollow_control_unconfirmed"};
    why="pending_reconciliation";
    intentAttempted=true;
    let permit;
    mark("begin","intent_response_unknown");
    try {
      const browser_evidence=nightEvidence(h,seen).browser;
      permit=run?await run.send("begin",{browser_evidence}):
        await call("begin_chrome_unfollow",{approved_observed_at:ctx.observed_at,browser_evidence});
    }catch(error) {
      // Only an explicit rejection on the original loopback endpoint is a
      // known refusal. A timeout/network failure may have committed an intent.
      if([400,401,403,409].includes(error?.workbenchStatus)){
        mark("begin","intent_rejected");
        return {status:"not_submitted",reason:"intent_rejected",detail:error.message};
      }
      return {status:"pending_reconciliation",reason:"intent_response_unknown"};
    }
    if(permit.status!==(automatic?"chrome_unfollow_round":"chrome_unfollow_once"))return permit;
    const handoff=permit.execution_handoff;
    if(handoff?.intent_id!==message.id||handoff.uid!==ctx.uid||handoff.account!==ctx.account||
      handoff.target!==ctx.target||handoff.browser?.tab_id!==tabId||handoff.browser?.document_id!==b.document_id||
      !Number.isFinite(Date.parse(handoff.evidence_valid_until)))return {status:"pending_reconciliation"};
    const expires=handoff.evidence_valid_until;
    if(Date.now()>=Date.parse(expires)||writeStop())return {status:"pending_reconciliation",reason:"open_not_permitted"};
    mark("open","open_unconfirmed");
    const opened=await read("open",expires);
    const openingStop=nightStop(tabId,opened.result);
    if(openingStop)return report(openingStop);
    let dispatch="not_dispatched", sheetSeen=false, menuAttempted=false;
    // 丢失打开回执也可能已直接改变关系，只读回查，不能再推进确认。
    while(opened.result?.status==="control_opened"&&Date.now()<Date.parse(expires)&&!writeStop()){
      mark("confirmation","sheet_unconfirmed");
      const checked=await read("confirmation",expires);
      const stop=nightStop(tabId,checked.result);
      if(stop)return report(stop);
      if(writeStop())break;
      if(checked.result?.status==="menu_available"&&!menuAttempted){
        menuAttempted=true;
        if(trace)trace.menu_attempted=true;
        const menu=await read("menu",expires);
        const menuStop=nightStop(tabId,menu.result);
        if(menuStop)return report(menuStop);
        if(menu.result?.status!=="menu_opened")break;
      }
      if(checked.result?.status==="observed"){
        sheetSeen=true;
        if(trace)trace.confirmation_observed=true;
        const browser_evidence=nightEvidence(h,checked).browser;
        mark("confirm","permit_unconfirmed");
        const grant=run?await run.send("confirm",{browser_evidence}):
          await call("confirm_chrome_unfollow",{browser_evidence});
        if(grant?.status!=="confirmation_allowed"||grant.intent_id!==message.id||writeStop()||
           Date.now()>=Date.parse(expires))break;
        // Do not loop over submit. This call can have acted even if its reply is lost.
        mark("submit","click_unconfirmed");
        const confirmation=await read("submit",expires);
        const submitStop=nightStop(tabId,confirmation.result);
        if(submitStop)return report(submitStop);
        dispatch=confirmation.result?.status==="confirmed_once"?"acknowledged":
          confirmation.result?.status==="document_unconfirmed"?"unknown":"not_dispatched";
        if(trace){
          trace.confirm_dispatch=dispatch;
          trace.submit_status=confirmation.result?.status||"no_result";
        }
        break;
      }
      if(!["menu_available","confirmation_unconfirmed"].includes(checked.result?.status))break;
      seen=await read();
      const interimStop=nightStop(tabId,seen.result);
      if(interimStop)return report(interimStop);
      if(seen.result?.viewer_relationship==="not_following")break;
      await waiting(300);
    }
    mark("observe_after","readback_unconfirmed");
    const verifyUntil=Date.now()+3300;
    do{
      seen=await read();
      const stop=nightStop(tabId,seen.result);
      if(stop)return report(stop);
      if(seen.result?.status==="observed"&&seen.result.viewer_relationship==="not_following"){
        const night_read=nightEvidence(h,seen);
        mark("save_readback","readback_response_unknown");
        const r=run?await run.send("readback",{night_read}):await call("observe_night_review",{night_read});
        if(r.status==="confirmed")mark("confirmed","confirmed");
        close=r.status==="confirmed"; why=r.status; return r;
      }
      await waiting(350);
    }while(Date.now()<verifyUntil);
    return {status:"pending_reconciliation",confirmation_observed:sheetSeen,confirm_dispatch:dispatch};
  }catch(error){
    if(intentAttempted)return {status:"pending_reconciliation",reason:"intent_or_readback_unknown"};
    throw error;
  }finally{
    if(watch)await watch.close();
    if(run&&intentAttempted){
      const observed=stops.get(tabId);
      const writeIssue=[observed,...(observed?.narrow||[])].find(e=>e?.network?.request_type==="page_api"&&
        ["DestroyFriendship","DeleteFriendship","Unfollow","FriendshipsDestroy"].includes(followOperation(e)));
      if(writeIssue)run.issues.push(followRequestEvidence(writeIssue));
    }
    if(!run)await finishFollowTab(h,close,why).catch(()=>null);
  }
}


async function pollScheduledUnfollow(){
  if(unfollowDispatchBusy||reloading||engine()!=="chrome"){
    skipUnfollowDispatch(unfollowDispatchBusy?"busy":reloading?"reloading":"engine_unavailable");
    return;
  }
  unfollowDispatchBusy=true;
  noteUnfollowDispatch("entered");
  if(globalThis.YangmaoTabLedger?.recoverTemporary){
    const recovery=await globalThis.YangmaoTabLedger.recoverTemporary(nightLane).catch(()=>null);
    if(!recovery||recovery.blocked){
      noteUnfollowDispatch("recovery_blocked",recovery?.reason||"recovery_unconfirmed");
      unfollowDispatchBusy=false;
      return;
    }
  }
  let run=null,key=null;
  let reason="handler_interrupted",detail=null;
  const started=Date.now();
  try{
    const token=await pairingToken();
    if(!token){noteUnfollowDispatch("pairing_missing");return;}
    const windowId=await relationshipLaneWindow(nightLane).catch(()=>null);
    if(!Number.isSafeInteger(windowId)||windowId<0){noteUnfollowDispatch("lane_window_unavailable");return;}
    if(await relationshipEditorBusy(windowId)){noteUnfollowDispatch("editor_busy");return;}
    const call=async (action,fields={})=>{
      // 传输失败不能据以推断是否登记。由原单结算核对意图和平台回执。
      let response,result;
      try{
        response=await fetch(ORIGIN+"/api/relationship-unfollow-dispatch",{method:"POST",cache:"no-store",signal:AbortSignal.timeout(NIGHT_REVIEW_REPLY_MS),
          headers:{"Content-Type":"application/json","X-YM-Extension-Pairing":token},
          body:JSON.stringify({action,...fields})});
        result=await response.json();
      }catch(cause){
        const error=Error("服务端应答不可读或非 JSON："+(cause?.message||cause));
        error.serverReplyUnknown=true;
        throw error;
      }
      if(!response.ok){
        if(typeof result?.error==="string"){
          const error=Error(result.error||"原取关班未受理");
          error.workbenchStatus=response.status;
          throw error;
        }
        const error=Error("服务端拒答无结构化错误（HTTP "+response.status+"）");
        error.serverReplyUnknown=true;
        throw error;
      }
      return result;
    };
    const job=(await call("next")).job;
    if(!job||!Number.isSafeInteger(job.task)||job.task<1||typeof job.day!=="string"||
      !/^[0-9a-f]{48}$/.test(job.lease)){noteUnfollowDispatch("next_empty");return;}
    noteUnfollowDispatch("job_claimed",null,{task:job.task});
    run={job,issues:[],stop:null,handle:null,
      trace:{stage:"claim",code:"not_started",checks:0},
      send:(action,fields)=>call(action,{task:job.task,lease:job.lease,...fields})};
    const local=job.day+":"+job.task;
    if(nightReviewJobs.has(local)){reason="case_already_open";noteUnfollowDispatch("case_already_open",null,{task:job.task});return;}
    key=local;
    nightReviewJobs.add(key);
    const v=await nightReviewCommand({day:job.day,id:job.task,actor:"采集",command:"night_execute"},
      {tab:{windowId:windowId}},run);
    const mapped={confirmed:"relationship_readback_confirmed",pending_reconciliation:"result_pending",
      profile_request_stopped:"profile_request_limited",not_submitted:"decision_not_eligible"};
    reason=mapped[v?.status]||(/^[a-z_]{1,70}$/.test(v?.status||"")?v.status:"result_unconfirmed");
    detail=v?.detail||v?.reason||null;
    noteUnfollowDispatch("command_finished",reason,{task:job.task});
  }catch(error){
    detail=String(error?.message||error).slice(0,200);
    if(error?.workbenchStatus)reason="workbench_rejected";
    if(error?.serverReplyUnknown)reason="server_reply_unknown";
    noteUnfollowDispatch("error",reason,{task:run?.job?.task});
  }finally{
    try{
      if(run){
        if(run.trace){
          if(["not_started","not_observed"].includes(run.trace.code)||run.stop)run.trace.code=reason;
          run.trace.final_reason=reason;
          if(detail)run.trace.detail=String(detail).slice(0,200);
          run.trace.elapsed_ms=Math.max(0,Date.now()-started);
        }
        const final=await run.send("finish",{reason,detail,request_issues:run.issues,
          execution_trace:run.trace,
          ...(run.stop?{stop:run.stop}:{}),
          ...(run.targetRequestStop?{target_request_stop:run.targetRequestStop}:{})}).catch(()=>null);
        // requeue（服务端重入队）结案同样关闭工作标签：证据已随 finish 落库,
        // 退避窗口不需要页面活性,重试到点走全新导航。留尸体页反而回到冻结病理。
        noteUnfollowDispatch("finish_reported",final?.status||"finish_unconfirmed",
          {task:run.job?.task,final_reason:reason});
        const close=["confirmed","not_submitted","access_stop","requeued"].includes(final?.status);
        const managed=run.handle?.binding?.managed===true;
        await finishFollowTab(run.handle,managed||close,final?reason:"finish_unconfirmed").catch(()=>null);
      }
    }finally{
      if(key)nightReviewJobs.delete(key);
      unfollowDispatchBusy=false;
    }
  }
}
