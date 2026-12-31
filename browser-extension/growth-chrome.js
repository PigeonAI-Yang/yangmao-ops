const chromeGrowthJobs = new Set();
const growthStops = new Set(["login","challenge","forbidden","rate_limit"]);
// 12-22 wrong_page 调查：记录 thread_pending surface 循环的 probe 状态直方图，
// 经 reportTelemetry 的 diagnostics.growth_surface 落到 browser_extension_runtime（服务端 JSON 透传）。
let growthSurfaceDiag=null;
function chromeGrowthSurfaceDiagnostics(){return growthSurfaceDiag;}
let growthProfileDiag=null;
function chromeGrowthProfileDiagnostics(){return growthProfileDiag;}
const growthTerminal = new Set(["captured","stopped","access_stop"]);
const growthSettling = new Set(["loading","account_unconfirmed","page_unconfirmed",
  "profile_unconfirmed","uid_unconfirmed","thread_unconfirmed","latest_sort_unconfirmed"]);
const growthRest=(low,high)=>low+Math.floor(Math.random()*(high-low+1));
const growthPrefix = "ym_growth:";
const growthHomePrefix = "ym_growth_home:";
const growthOpenings = new Map();
const growthReaderLane = "x-growth-read";
const growthLedger = () => globalThis.YangmaoTabLedger;
const growthLedgerReferences = new Set();

chrome.tabs.onUpdated.addListener((id,change,tab)=>{
  if(change.url!==undefined||change.pinned!==undefined||change.status==="loading"&&tab.pendingUrl)
    void growthLedger()?.observeGrowth(id,tab).catch(()=>{});
});
chrome.tabs.onDetached.addListener(id=>{void growthLedger()?.observeGrowth(id,null,true).catch(()=>{});});

// Without the "tabs" permission, Chrome only exposes Tab.url for allowed hosts.
const growthNeutralPage=()=>WORKBENCH+"/reader-blank";
const growthMarker=()=>growthNeutralPage()+"#ym-growth-reader-"+crypto.randomUUID();

async function recoverGrowthReservations(ledger){
  const pending=(await ledger.growthEntries()).filter(r=>r.tabId===null);
  if(!pending.length)return true;
  const tabs=await chrome.tabs.query({});
  let ready=true;
  for(const {entry:e} of pending){
    const matches=tabs.filter(t=>!t.incognito&&(t.pendingUrl||t.url)===e.growth.marker&&
      (e.window_id==null||e.window_id===t.windowId));
    if(matches.length===1){
      if(!await ledger.attachGrowth(e.growth.marker,matches[0]))ready=false;
    } else if(!matches.length&&Date.now()-Date.parse(e.opened_at)>=45000){
      await ledger.forgetGrowthReservation(e.growth.marker);
    } else ready=false;
  }
  return ready;
}


async function growthReaderAnchors(ledger){
  const rows=(await ledger.growthEntries()).filter(r=>r.tabId!==null&&r.entry.growth.role==="anchor");
  const anchors=[];
  for(const row of rows){
    const found=await ledger.verifyMine(row.tabId);
    if(found.mine&&found.entry.lane===growthReaderLane&&found.entry.growth.role==="anchor")anchors.push(found.tab);
    else if(found.reason==="tab_gone")await ledger.unregister(row.tabId);
  }
  return anchors;
}

async function growthManagedWindow(job){
  const ledger=growthLedger();
  if(!ledger||!await recoverGrowthReservations(ledger))throw Error("growth_reader_reservation_unconfirmed");
  const anchors=await growthReaderAnchors(ledger);
  if(anchors.length>1)throw Error("growth_reader_window_conflict");
  let anchor=anchors[0];
  if(!anchor){
    if(job.windowId!=null)throw Error("growth_reader_window_changed");
    const marker=growthMarker();
    await ledger.reserveGrowth({key:"reader-window",marker,role:"anchor"});
    const opened=await chrome.windows.create({type:"normal",url:marker,focused:false,incognito:false});
    if(opened.incognito||!Number.isSafeInteger(opened.id))throw Error("growth_reader_window_unconfirmed");
    const [tab,...other]=await chrome.tabs.query({windowId:opened.id});
    if(other.length||!await ledger.attachGrowth(marker,tab)){
      // 随用随关（12-26 站长亲令）：锚窗是本函数刚开的专属窗，attach 核验不过
      // 时整窗当场收掉——不整窗收就会泄出一个无主窗口+无台账标签，正是
      // 站长实证积出来的那批。窗收掉后预约条目由 recoverGrowthReservations
      // 按无附着超龄（45s）清，不留台账尸体。
      try{await chrome.windows.remove(opened.id);}catch(_){}
      throw Error("growth_reader_anchor_unconfirmed");
    }
    anchor=tab;
  }
  if(job.windowId!=null&&(job.windowId!==anchor.windowId||job.anchorTab!==anchor.id))
    throw Error("growth_reader_window_changed");
  job.windowId=anchor.windowId;
  job.anchorTab=anchor.id;
  const proof=await ledger.verifyMine(anchor.id);
  if(!proof.mine)throw Error("growth_reader_anchor_unconfirmed");
  job.anchorUrl=proof.entry.growth.marker;
}

async function sweepGrowthReader(){
  const ledger=growthLedger();
  if(!ledger)return;
  await recoverGrowthReservations(ledger);
  for(const {tabId,entry} of await ledger.growthEntries()){
    if(tabId===null||entry.growth.role!=="page"||entry.growth.detached)continue;
    const result=await ledger.closeOwned(tabId,{expectedLane:growthReaderLane,expectedKey:entry.key});
    if(!result.closed){
      if(result.reason==="growth_not_owned"||result.reason==="window_changed"||result.reason==="incognito")
        await ledger.observeGrowth(tabId,null,true);
    }
  }
  await growthReaderAnchors(ledger);
}

async function growthCall(day,action,body = {}) {
  const token=await pairingToken();
  if(!token)throw Error("请先在原工作台配对当前 Chrome");
  const response=await fetch(ORIGIN+"/api/days/"+day+"/growth-observation/next",{method:"POST",cache:"no-store",
    signal:AbortSignal.timeout(5000),
    headers:{"Content-Type":"application/json","X-YM-Extension-Pairing":token},
    body:JSON.stringify({actor:"采集",chrome:{action,...body}})});
  const value=await response.json();
  if(!response.ok)throw Object.assign(Error(value?.error||"采样未受理"),{status:response.status});
  return value;
}

function growthDate() {
  return new Date(Date.now()+8*3600000).toISOString().slice(0,10);
}

function growthReaders(job) {
  return [job.root,...Object.values(job.readers)].filter(Boolean);
}

const growthSurface=(job,read)=>growthUrl(read.url)==="https://x.com/home"?"home":read===job.root?"thread":"profile";

// 首页批次水合重试配置（站长 2026-12-12 裁定，CEO msg_3e348c9ad588/msg_a4e56cb572bb）：
// 渲染不出来就刷新页面重试，判死只允许出现在刷新重试全部用尽之后。
// 数值是 fallback 常量，服务端 parameters（Follow 体系，随 home_check 收据下发）
// 同名字段优先；三格都以秒记，语义对齐服务端存储。
const growthHomeHydrationDefaults={hydration_grace_seconds:30,hydration_retries:3,hydration_load_cap_seconds:45};
// 增长注入/扫描超时（Issue #192）：服务端关注运行参数是唯一配置源；
// 这里的默认与钳位只是旧回执/缺字段时的安全兜底，与 task_parameters.rs 同域。
const growthTimingDefaults={injectionSeconds:20,threadScanSeconds:75};
function growthTimingConfig(parameters){
  const pick=(key,fallback,min,max)=>{
    const v=parameters&&Number.isFinite(Number(parameters[key]))?Number(parameters[key]):fallback;
    return Math.max(min,Math.min(max,v));
  };
  return {
    injectionMs:pick("growth_injection_timeout_seconds",growthTimingDefaults.injectionSeconds,5,120)*1000,
    threadScanMs:pick("growth_thread_scan_timeout_seconds",growthTimingDefaults.threadScanSeconds,30,240)*1000,
  };
}
function growthSyncTiming(job,parameters){
  if(!parameters||typeof parameters!=="object")return false;
  const timing=growthTimingConfig(parameters);
  if(job.growthTiming?.injectionMs===timing.injectionMs&&job.growthTiming?.threadScanMs===timing.threadScanMs)return false;
  job.growthTiming=timing;
  return true;
}
function growthInjectionMs(job){
  return Number.isFinite(job?.growthTiming?.injectionMs)?job.growthTiming.injectionMs:
    growthTimingDefaults.injectionSeconds*1000;
}
function growthThreadScanMs(job){
  return Number.isFinite(job?.growthTiming?.threadScanMs)?job.growthTiming.threadScanMs:
    growthTimingDefaults.threadScanSeconds*1000;
}
function growthHomeRetryConfig(receipt){
  const params=receipt&&typeof receipt==="object"?receipt.parameters:null;
  const pick=(key,fallback,min,max)=>{
    const v=params&&Number.isFinite(Number(params[key]))?Number(params[key]):fallback;
    return Math.max(min,Math.min(max,v));
  };
  return {
    graceMs:pick("hydration_grace_seconds",growthHomeHydrationDefaults.hydration_grace_seconds,5,300)*1000,
    retries:Math.round(pick("hydration_retries",growthHomeHydrationDefaults.hydration_retries,0,10)),
    loadCapMs:pick("hydration_load_cap_seconds",growthHomeHydrationDefaults.hydration_load_cap_seconds,15,600)*1000,
  };
}
// 判死证据收集（与 x 列表可见停点同规）：水合重试用尽时读页面可见文本与结构
// 计数，落进 stopNotice.visible_notice 走 visible_stop_notice 通道（服务端 160 字截断）。
// 12-20 testid 灭绝重建：取证升级为 testid-free census——article/main/nav 锚/
// tab 计数+testid 人口普查+identity-proof 现场（hits/contradictions/dialogs），
// 返回值由调用方并入 recordHomeOpening 的 hydration_retries_exhausted 事件 detail，
// 死亡取证不再依赖可能已瞎掉的 testid 探针。
async function growthHomeDeathEvidence(job,status){
  const fallback=text=>{
    job.stopNotice={reason:status,surface:"home",text};
    return null;
  };
  try{
    const [entry]=await runInjection(chrome.scripting.executeScript({target:{tabId:job.root.tab,frameIds:[0]},
      injectImmediately:true,func:()=>{
        const body=document.body?document.body.innerText.replace(/\s+/g," ").trim():"";
        const articles=document.querySelectorAll("article").length;
        const main=document.querySelector("main");
        return {text:(main&&main.innerText?main.innerText.replace(/\s+/g," ").trim():body).slice(0,140),
          articles,readyState:document.readyState,url:location.href,
          mains:document.querySelectorAll('main,[role="main"]').length,
          navAnchors:document.querySelectorAll('nav a[href]').length,
          anchors:document.querySelectorAll('a[href]').length,
          tabs:document.querySelectorAll('[role="tab"]').length,
          testids:document.querySelectorAll('[data-testid]').length,
          visibility:document.visibilityState};
      }}),"growth_read",growthInjectionMs(job));
    let census=null,identityTrace=null;
    const forensicFn=globalThis.YangmaoIdentityProof?.domForensics;
    if(forensicFn){
      const [f]=await runInjection(chrome.scripting.executeScript({target:{tabId:job.root.tab,frameIds:[0]},
        injectImmediately:true,func:forensicFn,
        args:[{basics:true,census:true,links:true,aria:false,skeleton:false,compose:false}]}),"growth_read",growthInjectionMs(job)).catch(()=>[]);
      if(f?.result)census={testid_total:f.result.testid_census?.total??null,
        articles:f.result.article_skeleton?.total_articles??entry?.result?.articles??null,
        nav_anchors:f.result.profile_links?.nav_anchors?.total??null,
        profile_links:f.result.profile_links?.ymtuanlive?.total??null,
        ready_state:f.result.readyState??null,visibility:f.result.visibilityState??null,
        body_text_head:(f.result.body_text||"").slice(0,80)};
    }
    const proofFn=globalThis.YangmaoIdentityProof?.inPage;
    if(proofFn){
      const [p]=await runInjection(chrome.scripting.executeScript({target:{tabId:job.root.tab,frameIds:[0]},
        injectImmediately:true,func:proofFn,
        args:["@ymtuanlive",job.root.seenUrl||null]}),"growth_read",growthInjectionMs(job)).catch(()=>[]);
      if(p?.result)identityTrace={verdict:p.result.verdict??null,hits:p.result.hits??null,
        contradictions:p.result.contradictions??null,dialogs:p.result.dialogs??null,
        identity_uncertain:Boolean(p.result.identity_uncertain)};
    }
    if(entry?.frameId===0&&entry.result&&typeof entry.result.text==="string"){
      const r=entry.result;
      job.stopNotice={reason:status,surface:"home",
        text:(r.text||"").slice(0,140)||`页面无可见文本(articles=${r.articles},readyState=${r.readyState})`};
      return {...(census||{}),identity:identityTrace,
        mains:r.mains??null,nav_anchors_dom:r.navAnchors??null,anchors:r.anchors??null,
        tabs:r.tabs??null,testids:r.testids??null,visibility:r.visibility??null};
    }
  }catch{}
  return fallback("页面证据读取失败（脚本注入不可达）");
}
const growthIsNarrow=event=>event?.http_status===429&&event.network?.request_type==="page_api";
const growthNarrow=read=>{
  const evidence=stops.get(read?.tab);
  return [evidence,...(evidence?.narrow||[])].filter(growthIsNarrow);
};
const growthReadOperations=new Map([
  ["HomeTimeline","home"],["HomeLatestTimeline","home"],
  ["TweetDetail","thread"],["UserTweetsAndReplies","profile"],["UserByScreenName","profile"]
]);
const growthOperation=event=>typeof event.endpoint==="string"?
  /^\/(?:i\/api\/)?graphql\/[A-Za-z0-9_-]+\/([A-Za-z][A-Za-z0-9_]{0,63})$/.exec(event.endpoint)?.[1]:undefined;
function growthRequestRelation(job,read,event){
  const operation=growthOperation(event);
  const owner=growthReadOperations.get(operation);
  if(!owner)return "unknown";
  if(owner!==growthSurface(job,read))return "other_surface";
  if(owner==="home"){
    if(!read.homeFeed)return "unknown";
    const feed=operation==="HomeTimeline"?"for_you":"following";
    if(feed!==read.homeFeed)return "other_feed";
  }
  return "current_surface";
}
const growthReadAffected=(job,read)=>growthNarrow(read).some(event=>
  growthRequestRelation(job,read,event)==="current_surface");

function growthRequestIssues(job){
  const current=growthReaders(job).flatMap(read=>growthNarrow(read).map(event=>({
    surface:growthSurface(job,read),http_status:event.http_status,network:event.network,
    operation:growthOperation(event),relationship_to_read:growthRequestRelation(job,read,event)
  })));
  return [...new Map([...(job.requestIssues||[]),...current].map(issue=>[
    [issue.surface,issue.operation,issue.network?.observed_at].join("|"),issue
  ])).values()].slice(-12);
}

function growthNetworkEvent(job,reason) {
  for(const read of growthReaders(job)){
    const evidence=stops.get(read.tab);
    if(!growthIsNarrow(evidence)&&growthStops.has(evidence?.reason)&&(!reason||evidence.reason===reason))
      return {event:evidence,surface:growthSurface(job,read)};
  }
  return null;
}

function growthNetworkStop(job) {
  return growthNetworkEvent(job)?.event.reason||null;
}

function rememberGrowthStop(job,reason){
  const observed=growthNetworkEvent(job,reason);
  const notice=job.stopNotice?.reason===reason?job.stopNotice:null;
  if(observed?.event.network)
    job.stopEvidence={reason,surface:observed.surface,http_status:observed.event.http_status,network:observed.event.network};
  if(notice){
    // page_technical 判死证据（慢水合重试用尽后的页面可见文本）不进 visible_notice——
    // 服务端把 visible_notice 当访问停点证据原样落 receipt.visible_stop_notice，
    // 而续批闸要求该字段为空才放行技术死亡续批，二者合并即死锁（batch31 实证）。
    // 证据仍留 stop_evidence.page_evidence 供审计；access 类真实停点维持原通道。
    const key=["loading","account_unconfirmed","page_unconfirmed"].includes(reason)?
      "page_evidence":"visible_notice";
    job.stopEvidence={...(job.stopEvidence?.reason===reason?job.stopEvidence:{}),
      reason,surface:notice.surface,[key]:notice.text};
  }
  if(reason==="wrong_account"&&job.identityProof&&typeof job.identityProof==="object"){
    const current=job.stopEvidence?.reason===reason?job.stopEvidence:{};
    job.stopEvidence={...current,reason,surface:current.surface||job.identityProofSurface,
      identity_proof:job.identityProof};
  }
  return job.stopEvidence?.reason===reason?job.stopEvidence:undefined;
}

function growthUrl(url) {
  try {
    const u=new URL(url);
    return u.origin+u.pathname.toLowerCase().replace(/\/$/,"");
  } catch { return null; }
}

// 12-22 实证（7186 wrong 诊断）：X 会把 handle 规范成站点大写形态（moonquakes_ai →
// Moonquakes_ai?sort_replies=recency），URL 只差大小写。导航见证/所有权证明按字面
// 比较会把它当冲突（openingConflict → 30 秒表面探针恒 wrong_page）。同址判定按
// 大小写不敏感。
function growthSameUrl(a,b){return typeof a==="string"&&typeof b==="string"&&(a===b||a.toLowerCase()===b.toLowerCase());}

function growthHomeRoute(url){
  if(!url)return "none";
  if(url===WORKBENCH||url.startsWith(WORKBENCH+"#growth-reader-"))return "workbench";
  if(url==="about:blank"||url.startsWith(growthNeutralPage()+"#ym-growth-reader-"))return "blank";
  if(url.startsWith("chrome-error:"))return "browser_error";
  try{
    const target=new URL(url);
    if(target.origin!=="https://x.com")return "other";
    if(target.pathname.replace(/\/$/,"")==="/home")return "x_home";
    if(/^\/(?:login|i\/flow\/login)(?:\/|$)/.test(target.pathname))return "x_login";
    if(/^\/account\/access(?:\/|$)/.test(target.pathname))return "x_challenge";
    return "x_other";
  }catch{return "other";}
}

function recordHomeOpening(job,stage,tab,document="none",documentId){
  const trace=job.openingTrace;
  if(!trace)return;
  const event={stage,elapsed_ms:Math.max(0,Date.now()-job.openingAt),route:growthHomeRoute(tab?.url),
    pending:growthHomeRoute(tab?.pendingUrl),document,status:tab?.status};
  if(typeof documentId==="string")event.document_id=documentId;
  else if(documentId&&typeof documentId==="object")Object.assign(event,documentId);
  const before=trace.at(-1);
  if(before&&!["hydration_refresh","hydration_retries_exhausted"].includes(event.stage)&&
     ["stage","route","pending","document","status","restarts"].every(key=>before[key]===event[key]))return;
  if(trace.length===48){
    // 滑动窗逐出规则（12-21 forensics 修复，CTO 批准）：上限 16→48；
    // hydration_refresh/hydration_retries_exhausted 两类稀疏关键事件永久
    // 豁免逐出——refresh 恰好落在滑动窗中段会被 splice 吃掉，死亡取证
    // 永远看不到重试轨迹（batch3-5 实证：complete 后 30s 宽限即死、
    // opening 里零 refresh，无法分辨是重试未发生还是被逐出）。
    let evict=-1;
    for(let i=8;i<trace.length;i++){
      if(!["hydration_refresh","hydration_retries_exhausted"].includes(trace[i].stage)){evict=i;break;}
    }
    trace.splice(evict>=0?evict:8,1);
  }
  trace.push(event);
}

function trackGrowthOpening(job,reader,tab,expected){
  const witness={lease:job.lease,expected,started:false,loading:false,committed:false,
    localComplete:tab.status==="complete",conflict:false,trace:job.openingTrace};
  const matches=live=>!live.incognito&&live.windowId===job.windowId;
  witness.capture=live=>{
    if(!witness.committed||witness.conflict||witness.probe||witness.bound||
       !matches(live)||!growthSameUrl(live.url,expected)||live.pendingUrl)return;
    witness.captureAt=Date.now();
    witness.probe=runInjection(chrome.scripting.executeScript({
      target:{tabId:tab.id,frameIds:[0]},injectImmediately:true,
      func:url=>location.href.toLowerCase()===String(url).toLowerCase()&&window===window.top,args:[expected]
    }),"growth_read",growthInjectionMs(job)).then(([view])=>{
      if(!witness.conflict&&growthOpenings.get(tab.id)===witness&&view?.frameId===0&&
         view.result===true&&typeof view.documentId==="string"){
        witness.bound=view.documentId;
        recordHomeOpening(job,"target_bound",live,"target",view.documentId);
      }
    }).catch(()=>{}).finally(()=>{witness.settled=true;});
  };
  witness.track=(id,change,live)=>{
    if(id!==tab.id||witness.conflict)return;
    if(change.status||change.url)
      recordHomeOpening(job,"tab_updated",live,witness.bound?"target":reader.localDocument?"local":"none");
    if(!matches(live)){witness.conflict=true;return;}
    if(!witness.started){
      if((witness.trace||reader.ledgerManaged)&&!witness.localComplete&&change.url==="about:blank"&&
         live.pendingUrl===reader.waitUrl)return;
      if((change.url&&change.url!==reader.waitUrl)||(live.pendingUrl&&live.pendingUrl!==reader.waitUrl)||
         (witness.localComplete&&change.status==="loading"))witness.conflict=true;
      if(change.status==="complete")witness.localComplete=true;
      return;
    }
    if(live.pendingUrl&&!growthSameUrl(live.pendingUrl,expected)){witness.conflict=true;return;}
    if(witness.committed&&growthSameUrl(live.url,expected)&&!live.pendingUrl&&
       (!change.url||growthSameUrl(change.url,expected))&&(change.status==="loading"||growthSameUrl(change.url,expected))){
      // Same-URL load restarts are how X and the browser recover a stalled load:
      // the SPA connectivity watchdog reloads the document and the network stack
      // retries slow resources. They are recovery events, not hostile navigation,
      // regardless of whether the document id changes. Only pure navigation
      // semantics stay hostile: a different URL, a pendingUrl drift, a window or
      // incognito mismatch. Restarts are capped so a genuine crash or reload loop
      // still dies; updates within 1.5s count as one restart because Chrome can
      // emit the url and the loading status of a single reload separately.
      witness.loadEpoch=(witness.loadEpoch||0)+1;
      const now=Date.now();
      witness.restarts=(witness.restarts||[]).filter(at=>now-at<90000);
      if(!witness.restarts.length||now-witness.restarts[witness.restarts.length-1]>1500){
        witness.restarts.push(now);
        recordHomeOpening(job,"load_restart",live,witness.bound?"target":"none",{restarts:witness.restarts.length});
      }
      if(witness.restarts.length>6){witness.conflict=true;return;}
      witness.capture(live);
      return;
    }
    if(change.status==="loading"&&(witness.committed||growthSameUrl(live.pendingUrl,expected)||growthSameUrl(live.url,expected))){
      if(witness.committed){witness.conflict=true;return;}
      // Repeated status signals while the one requested navigation is still pending
      // do not identify another navigation or a different document.
      witness.loading=true;
    }
    if(change.url){
      if((witness.trace&&reader.localDocument||reader.ledgerManaged)&&!witness.committed&&change.url===reader.waitUrl&&
         live.url===reader.waitUrl&&growthSameUrl(live.pendingUrl,expected)&&change.status!=="loading")return;
      if(witness.committed&&!live.pendingUrl&&growthUrl(change.url)===growthUrl(expected)&&
         change.status!=="loading")return;
      if(!growthSameUrl(change.url,expected)||witness.committed){witness.conflict=true;return;}
      witness.committed=true;
      recordHomeOpening(job,"target_committed",live);
    }
    witness.capture(live);
  };
  growthOpenings.set(tab.id,witness);
  chrome.tabs.onUpdated.addListener(witness.track);
  return witness;
}

function growthOpeningProof(job,read,live){
  const witness=growthOpenings.get(read.tab);
  if(witness?.lease!==job.lease)return null;
  if(witness.trace)job.openingTrace=witness.trace;
  if(witness.conflict||witness.bound&&read.document&&witness.bound!==read.document){
    read.openingConflict=true;
    recordHomeOpening(job,"opening_conflict",live,"changed");
  }
  if(live)witness.capture(live);
  if(witness.bound&&!read.openedDocument&&(!read.openingConflict||witness.trace)){
    read.openedDocument=witness.bound;
    read.openedUrl=witness.expected;
  }
  return witness;
}

async function probeGrowthDocument(tabId,url,bound,ms,budgetMs){
  const target=bound?{tabId,documentIds:[bound]}:{tabId,frameIds:[0]};
  const probe=runInjection(chrome.scripting.executeScript({target,injectImmediately:true,
    func:expected=>window===window.top&&location.href.toLowerCase()===String(expected).toLowerCase(),args:[url]}),"growth_read",budgetMs).catch(()=>[]);
  const [entry]=await Promise.race([probe,waiting(ms).then(()=>[])]);
  return entry?.frameId===0&&entry.result===true&&typeof entry.documentId==="string"?entry.documentId:null;
}

function growthOpeningReadOnly(job,read,args,sortStep){
  if(sortStep||!read.owned)return false;
  if(args.mode==="home")
    return !!args.homeMayRebind&&!job.homeReadDispatched&&job.scrollRequested==null&&
      Date.now()<job.deadline;
  if(args.mode==="thread"){
    const scan=job.replyScan;
    return !job.threadEvidence&&!job.sort?.open&&!job.sort?.latest&&
      (!scan||!scan.viewports&&!scan.advance&&!scan.preview)&&Date.now()<(scan?.deadline||job.threadDeadline);
  }
  return args.mode==="profile"&&!read.result&&!read.recorded&&!read.activity?.steps&&
    Date.now()<read.profileUntil;
}

async function checkGrowthOpeningDocument(job,read,tab,witness,args,sortStep){
  const epoch=witness?.loadEpoch;
  const bound=read.openedDocument||read.document;
  if(!epoch||epoch===witness.checkedEpoch)return "ready";
  if(!bound&&witness.trace)return "ready";
  if(!bound&&(!witness.committed||!witness.settled))return "loading";
  if(tab.url!==witness.expected||tab.pendingUrl)return "loading";
  const id=bound?await probeGrowthDocument(tab.id,witness.expected,bound,750,growthInjectionMs(job)):null;
  if(witness.conflict)return "wrong_page";
  if(epoch!==witness.loadEpoch)return "loading";
  if(bound&&id===bound){
    witness.checkedEpoch=epoch;
    recordHomeOpening(job,"probe",tab,"target");
    return "ready";
  }
  const current=await probeGrowthDocument(tab.id,witness.expected,null,750,growthInjectionMs(job));
  const live=await chrome.tabs.get(tab.id).catch(()=>null);
  if(witness.conflict||!live||live.incognito||live.windowId!==job.windowId||live.url!==witness.expected)
    return "wrong_page";
  if(live.pendingUrl||epoch!==witness.loadEpoch||!current)return "loading";
  if(current!==bound){
    const mayFollow=growthOpeningReadOnly(job,read,args,sortStep);
    // All three managed readers are intentionally opened in the background.
    // An active bit is not ownership of their original business tab.
    let owned=!read.ledgerManaged&&live.active;
    if(mayFollow&&read.ledgerManaged&&job.readerKey){
      const proof=await growthLedger()?.verifyMine(tab.id);
      if(witness.conflict)return "wrong_page";
      if(epoch!==witness.loadEpoch)return "loading";
      owned=proof?.mine===true&&proof.entry.lane===growthReaderLane&&proof.entry.key===job.readerKey&&
        proof.tab.id===tab.id&&proof.tab.windowId===job.windowId&&
        growthSameUrl(proof.tab.url,witness.expected)&&!proof.tab.pendingUrl;
    }
    if(!mayFollow||!owned){
      read.openingConflict=true;
      recordHomeOpening(job,"opening_conflict",live,"changed");
      return "wrong_page";
    }
    witness.bound=current;
    read.openedDocument=current;
    read.document=current;
    read.seenUrl=witness.expected;
    if(args.mode==="thread"&&job.replyScan){
      job.replyScan.rebase=true;
      delete job.replyScan.firstWait;
    }
    if(args.mode==="profile"&&read.activity)delete read.activity;
    recordHomeOpening(job,"target_bound",live,"target",current);
  }
  witness.checkedEpoch=epoch;
  return "ready";
}

function releaseGrowthOpening(job,read){
  const witness=growthOpenings.get(read.tab);
  if(witness?.lease!==job.lease)return;
  chrome.tabs.onUpdated.removeListener(witness.track);
  growthOpenings.delete(read.tab);
}

async function settleGrowthHomeLocal(job,read,witness){
  while(Date.now()<job.deadline){
    const tab=await chrome.tabs.get(read.tab).catch(()=>null);
    if(witness.conflict||!tab||tab.incognito||tab.windowId!==job.windowId)
      return "wrong_page";
    if(tab.status==="complete"&&!tab.pendingUrl&&tab.url===read.waitUrl){
      const probe=runInjection(chrome.scripting.executeScript({target:{tabId:read.tab,frameIds:[0]},
        injectImmediately:true,func:url=>window===window.top&&location.href===url,args:[read.waitUrl]}),"growth_read",growthInjectionMs(job)).catch(()=>[]);
      const remaining=job.deadline-Date.now();
      if(remaining<=0)return "loading";
      const [view]=await Promise.race([probe,waiting(Math.min(remaining,1250)).then(()=>[])]);
      if(witness.conflict)return "wrong_page";
      if(view?.frameId!==0||view.result!==true||typeof view.documentId!=="string")return "loading";
      read.localDocument=view.documentId;
      recordHomeOpening(job,"local_bound",tab,"local");
      return "ready";
    }
    if((tab.pendingUrl||tab.url)!==read.waitUrl)return "wrong_page";
    await waiting(Math.min(400,Math.max(1,job.deadline-Date.now())));
  }
  return "loading";
}

async function growthTab(job,reader,expected,save,before) {
  // Persist the reservation before creating a tab. A lost create/navigation
  // response is not permission to create a replacement.
  const managed=!!job.readerKey;
  const waitingPage=managed?growthMarker():"about:blank";
  if(job.readerWindow)reader.waitUrl=waitingPage;
  await save();
  if(!await before())return;
  let tab;
  // 随用随关三件套之创建点兜底（12-26 站长实证标签积压亲令）：从 tabs.create
  // 成功到「reader.tab/owned 落账、清理责任转移给 growthCleanup」之间的任何
  // 异常/提前返回都必须当场关掉这个刚开的标签——否则它既不在读器登记里，
  // 也没有任何回收路径认得它，只能泄积。handedOff 只在责任完成转移后量
  // 为 true；在那之前退出本函数一律按孤儿当场关。关闭用台账 closeOwned
  // （managed）或核验后 chrome.tabs.remove（非 managed 占位页），重复关幂等。
  let handedOff=false;
  const closeOrphanedCreated=async(candidate,ledgerManaged)=>{
    if(!candidate||!Number.isSafeInteger(candidate.id))return;
    try{
      if(ledgerManaged){
        const ledger=growthLedger();
        if(ledger){
          const result=await ledger.closeOwned(candidate.id,{expectedLane:growthReaderLane,expectedKey:job.readerKey}).catch(()=>null);
          if(result?.closed||result?.reason==="tab_gone")return;
        }
      }
      // 非 managed/台账关不掉：只收纯占位页（URL 还是等待页或 about:blank，
      // 从未导航），动了的一律不碰——万一归属判断失误宁可留给孤儿扫描。
      const live=await chrome.tabs.get(candidate.id).catch(()=>null);
      if(live&&!live.incognito&&!live.pinned&&
         (live.url===waitingPage||live.url==="about:blank")&&!live.pendingUrl)
        await chrome.tabs.remove(candidate.id).catch(()=>{});
    }catch(_){/* 兜底关闭绝不反哺异常 */}
  };
  try{
  if(managed){
    await growthManagedWindow(job);
    await save();
    if(!await before()||growthNetworkStop(job))return;
    const ledger=growthLedger();
    await ledger.reserveGrowth({key:job.readerKey,marker:waitingPage,role:"page",target:expected,
      anchorTab:job.anchorTab,anchorUrl:job.anchorUrl,windowId:job.windowId});
    tab=await chrome.tabs.create({windowId:job.windowId,url:waitingPage,active:false});
    if(!await ledger.attachGrowth(waitingPage,tab))throw Error("growth_reader_page_unconfirmed");
    await ledger.use(tab.id);
    growthLedgerReferences.add(tab.id);
    reader.ledgerManaged=true;
  } else if(job.readerWindow&&reader===job.root){
    if(job.windowRequested)throw Error("growth_window_already_requested");
    job.windowRequested=true;
    await save();
    if(!await before()||growthNetworkStop(job))return;
    const win=await chrome.windows.create({type:"normal",url:waitingPage,focused:false,incognito:false});
    if(win.incognito||!Number.isSafeInteger(win.id))throw Error("growth_window_unconfirmed");
    job.windowId=win.id;
    await save();
    const [first,...others]=await chrome.tabs.query({windowId:win.id});
    if(others.length||!first||first.incognito||!Number.isSafeInteger(first.id)||
       (first.pendingUrl||first.url)!==waitingPage){
      // 窗口已开但归属核验失败：窗随标签都是本函数刚开的，核验不过就
      // 整窗收掉（这窗除第一标签外本就该为空，多余标签也是本批产物）。
      try{await chrome.windows.remove(win.id);}catch(_){}
      throw Error("growth_window_tab_unconfirmed");
    }
    tab=first;
  } else {
    if(job.readerWindow&&!await growthOwnsActiveTab(job))throw Error("growth_window_tab_changed");
    tab=await chrome.tabs.create({windowId:job.windowId,url:waitingPage,active:false});
  }
  reader.tab=tab.id;
  reader.owned=true;
  recordHomeOpening(job,"created",tab);
  const witness=job.readerWindow?trackGrowthOpening(job,reader,tab,expected):null;
  if(witness)reader.openingWatched=true;
  await save();
  // 落账完成=清理责任已转移给 growthCleanup（resume/terminal 链均以此为
  // 据），创建点兜底自此不再碰这个标签。
  handedOff=true;
  stops.set(tab.id,null);
  if(witness?.trace){
    const local=await settleGrowthHomeLocal(job,reader,witness);
    if(local!=="ready"){
      recordHomeOpening(job,"opening_failed",await chrome.tabs.get(tab.id).catch(()=>null));
      return local;
    }
  }
  if(!await before())return;
  if(job.readerWindow&&!await growthOwnsActiveTab(job,reader))throw Error("growth_window_tab_changed");
  const pacingConfig=job.requestPacing?{...job.requestPacing}:undefined;
  if(pacingConfig&&reader!==job.root) pacingConfig.minimum_interval_seconds=Math.max(
    Number(pacingConfig.minimum_interval_seconds)||0,Number(pacingConfig.profile_min_gap_seconds)||0);
  const pacing=await YangmaoXRequestPacer.consume(reader===job.root?"growth_navigation":"growth_profile_navigation",pacingConfig,{
    profile:reader===job.root?null:reader.url},reader.profileUntil??job.deadline);
  if(!pacing||reader.profileUntil&&Date.now()>=reader.profileUntil)return "loading";
  job.pacingTrace??=[];job.pacingTrace.push(pacing);await save();
  if(!await before()||growthNetworkStop(job))return;
  let navigationFrom=tab;
  if(witness?.trace){
    navigationFrom=await chrome.tabs.get(tab.id).catch(()=>null);
    if(!navigationFrom||navigationFrom.incognito||navigationFrom.windowId!==job.windowId||
       navigationFrom.url!==reader.waitUrl||navigationFrom.pendingUrl||witness.conflict)
      return "wrong_page";
    if(Date.now()>=job.deadline)return "loading";
  }
  if(reader.profileUntil&&Date.now()>=reader.profileUntil)return "loading";
  reader.navRequested=true;
  await save();
  if(growthNetworkStop(job))return;
  if(witness?.conflict)throw Error("growth_window_tab_changed");
  if(managed&&!await growthLedger().issueGrowth(tab.id,job.readerKey))throw Error("growth_reader_page_changed");
  if(growthNetworkStop(job))return;
  if(witness)witness.started=true;
  recordHomeOpening(job,"navigation_dispatched",navigationFrom,reader.localDocument?"local":"none");
  const select=managed&&growthHomeRoute(expected)!=="x_home"&&await growthMaySelectDedicatedReader(job,reader);
  if(growthNetworkStop(job))return;
  // 后台 tab 冷导航渲染冻结实证（batch1-6 连死，12-13 凌晨对照实验）：程序发起的
  // chrome.tabs.update 在窗口内非活动 tab 上导航时渲染不产帧，load 挂起 95 秒+；
  // 同一窗口内一旦 tab 被激活（手动点/键盘输入/程序 activate）即解冻，水合 7-12 秒出帖。
  // 健康时代所有扫描导航恰好都发生在活动 tab 上所以从未踩中。激活的是本 lane 自有 tab，
  // 只影响本窗口内前台页，不抢夺其他窗口焦点（与 profile 读者的既有 select 路径同规）。
  if(managed&&!select)await chrome.tabs.update(tab.id,{active:true}).catch(()=>{});
  await chrome.tabs.update(tab.id,{url:expected,...(select?{active:true}:{})});
  }finally{
    // 责任未转移前的任何退出（异常/before()中断/提前 return）当场收孤儿。
    // handedOff 后标签归 growthCleanup 管，这里绝不重复关——重复关也是幂
    // 等的，但权属分明才能审计。
    if(!handedOff)await closeOrphanedCreated(tab,managed&&!!reader.ledgerManaged);
  }
}

async function growthOwnsActiveTab(job,expected){
  const tabs=await chrome.tabs.query({windowId:job.windowId});
  for(const tab of tabs){
    if(tab.incognito||!Number.isSafeInteger(tab.id))continue;
    if(!expected&&job.readerKey&&tab.id===job.anchorTab&&(tab.pendingUrl||tab.url)===job.anchorUrl)return true;
    const read=growthReaders(job).find(r=>r.owned&&r.tab===tab.id);
    const url=tab.pendingUrl||tab.url;
    if(read&&(!expected||read===expected)&&(growthUrl(url)===read.url||url===read.waitUrl&&!read.document))return true;
  }
  return false;
}

async function growthMaySelectDedicatedReader(job,read){
  if(!job.readerKey||!read.ledgerManaged||!read.owned)return false;
  const ledger=growthLedger();
  if(!ledger)return false;
  const belongs=(row,id)=>row?.mine&&row.tab?.id===id&&row.tab.windowId===job.windowId&&
    row.entry?.lane===growthReaderLane;
  try{
    const wanted=await ledger.verifyMine(read.tab);
    if(!belongs(wanted,read.tab)||wanted.entry.key!==job.readerKey||wanted.entry.growth?.role!=="page")return false;
    const [active,...extra]=await chrome.tabs.query({windowId:job.windowId,active:true});
    if(!active||extra.length||active.incognito||active.windowId!==job.windowId)return false;
    if(active.id===read.tab)return true;
    const owner=await ledger.verifyMine(active.id);
    if(!belongs(owner,active.id))return false;
    if(active.id===job.anchorTab&&owner.entry.growth?.role==="anchor"&&owner.entry.growth.marker===job.anchorUrl&&
      active.url===job.anchorUrl&&!active.pendingUrl)return true;
    return owner.entry.growth?.role==="page"&&owner.entry.key===job.readerKey&&
      growthReaders(job).some(r=>r.owned&&r.ledgerManaged&&r.tab===active.id);
  }catch{return false;}
}

async function growthSelectReader(job,read){
  const tab=await chrome.tabs.get(read.tab).catch(()=>null);
  if(!tab||!read.owned||tab.incognito||tab.windowId!==job.windowId)return false;
  // Let the common reader report a real login/challenge instead of hiding it as a
  // profile selection error. This does not authorize reading or rebinding it.
  if(!tab.pendingUrl&&["x_login","x_challenge"].includes(growthHomeRoute(tab.url)))return true;
  const witness=growthOpeningProof(job,read,tab);
  if(read.openingConflict)return false;
  if((tab.pendingUrl||tab.url)===read.waitUrl&&!read.document)return true;
  if(growthUrl(tab.pendingUrl||tab.url)!==read.url)return false;
  if(!await growthOwnsActiveTab(job,read))return false;
  // growthProbe owns the same-document recheck before any profile data or action.
  // An obsolete document id must not terminate the author before that check.
  if(read.ledgerManaged&&witness?.loadEpoch&&witness.loadEpoch!==witness.checkedEpoch)return true;
  const document=read.openedDocument||read.document;
  if(document){
    const [view]=await runInjection(chrome.scripting.executeScript({target:{tabId:tab.id,documentIds:[document]},
      injectImmediately:true,func:url=>location.href===url,args:[tab.url]}),"growth_read",growthInjectionMs(job)).catch(()=>[]);
    if(view?.documentId!==document||view.result!==true)
      return scheduleGrowthDocumentCheck(job,read,tab,witness,{mode:"profile"},null);
  }
  // X may leave replies/timeline unmounted in an inactive tab. Selection is
  // local to our dedicated window; never focus or take over another window.
  if(!tab.active&&!tab.pendingUrl&&!growthNetworkStop(job)&&await growthMaySelectDedicatedReader(job,read)){
    if(!growthNetworkStop(job))await chrome.tabs.update(read.tab,{active:true}).catch(()=>{});
  }
  return true;
}

function scheduleGrowthDocumentCheck(job,read,tab,witness,args,sortStep){
  // The recheck re-arms whenever the load epoch moves on: a same-URL restart
  // rebuilds the document, so a recheck consumed inside the previous document
  // must not leave the new one unverifiable.
  if(!read.ledgerManaged||!witness?.committed||witness.conflict||
     (witness.probeRecheckEpoch!=null&&(witness.loadEpoch||0)<=witness.probeRecheckEpoch)||
     tab.url!==witness.expected||tab.pendingUrl||!growthOpeningReadOnly(job,read,args,sortStep))return false;
  witness.loadEpoch=(witness.loadEpoch||0)+1;
  witness.probeRecheckEpoch=witness.loadEpoch;
  return true;
}

async function growthProbe(job,read,args,sortStep) {
  if(!read.tab)return {status:"original_tab_unconfirmed"};
  const tab=await chrome.tabs.get(read.tab).catch(()=>null);
  if(!tab||tab.incognito||tab.windowId!==job.windowId)return {status:"wrong_page"};
  if(args.mode==="home")
    recordHomeOpening(job,"probe",tab,read.openedDocument?"target":read.localDocument&&tab.url===read.waitUrl?"local":"none");
  if(!tab.pendingUrl){
    const route=growthHomeRoute(tab.url);
    if(route==="x_login"||route==="x_challenge")return {status:route==="x_login"?"login":"challenge"};
  }
  const witness=growthOpeningProof(job,read,tab);
  if(read.openingConflict)return {status:"wrong_page"};
  const threadRead=args.mode==="thread";
  const homeRead=args.mode==="home";
  const rechecking=!!witness?.loadEpoch;
  // Readiness is the DOM verdict inside the visible probes, not the load event:
  // slow trailing resources keep tab.status at loading while the timeline is
  // already mounted and readable. A page that never hydrates still dies on the
  // batch deadline; waiting on the load event only added blindness.
  if(tab.pendingUrl)return {status:"loading"};
  if(!tab.url||tab.url==="about:blank"||tab.url===read.waitUrl)
    return {status:read.navRequested?"loading":"original_tab_unconfirmed"};
  if(!tab.url.startsWith("https://x.com/"))return {status:"wrong_page"};
  if(!stops.has(tab.id))stops.set(tab.id,null);
  if(homeRead||rechecking){
    const checked=await checkGrowthOpeningDocument(job,read,tab,witness,args,sortStep);
    const stop=growthNetworkStop(job);
    if(stop)return {status:stop};
    if(checked!=="ready")return {status:checked};
    if(sortStep?.endsWith("_scroll")&&growthReadAffected(job,read))return {status:"subrequest_limited"};
    if(homeRead&&Date.now()>=job.deadline)return {status:"loading"};
  }
  const bound=read.openedDocument||read.document;
  try {
    const target=sortStep||args.threadAnchor||job.readerWindow&&bound?
      {tabId:tab.id,documentIds:[bound]}:{tabId:tab.id,frameIds:[0]};
    const accepted=args.mode==="thread"&&job.replyScan?.rebase?{...args,threadAnchor:undefined}:args;
    // 12-21 CSP 修复：页内 eval 构建 identityFn 在 x.com 恒被拒（unsafe-eval
    // 禁），身份闸退化为 legacy testid 组——testid 灭绝后恒 unconfirmed，
    // 主扫描落 account_unconfirmed→settling 重试→hydration_retries_exhausted
    // （batch1-11 全死同型）。改与 deathEvidence/relfix-r87 同手法：SW 侧
    // func 直引 YangmaoIdentityProof.inPage 取 proof 对象（documentIds 钉
    // bound 与主调用同 document，frameIds[0] 兜底），作第3参传入页内——
    // chromeGrowthVisible 内 proof 优先、null 回落 eval。取不到传 null，
    // 行为同现状绝不凭空放行。
    let identityProof=null;
    const proofFn=globalThis.YangmaoIdentityProof?.inPage;
    if(typeof proofFn==="function"&&typeof accepted.account==="string"&&accepted.account){
      const [p]=await runInjection(chrome.scripting.executeScript({target,
        func:proofFn,args:[accepted.account,tab.url||null]}),"growth_read",growthInjectionMs(job)).catch(()=>[]);
      if(p?.result&&typeof p.result==="object"&&typeof p.result.verdict==="string")
        identityProof=p.result;
    }
    const [entry]=await runInjection(chrome.scripting.executeScript({target,injectImmediately:threadRead||homeRead||rechecking,
      func:chromeGrowthVisible,args:[{...accepted,sortStep},globalThis.YangmaoIdentityProof?.source,identityProof]}),"growth_read",growthInjectionMs(job));
    if(entry?.frameId!==0||typeof entry.result!=="string")return {status:"page_unconfirmed"};
    const result=JSON.parse(entry.result);
    if(result.status==="account_mismatch"&&result.identity_proof&&typeof result.identity_proof==="object"){
      job.identityProof=result.identity_proof;
      job.identityProofSurface=growthSurface(job,read);
    }
    if(threadRead&&result.sortDiagnostic){
      job.sortDiagnostic??={attempts:[]};
      job.sortDiagnostic.first??=result.sortDiagnostic;
      job.sortDiagnostic.last=result.sortDiagnostic;
    }
    if(growthStops.has(result.status)&&typeof result.stop_notice==="string")
      job.stopNotice={reason:result.status,surface:growthSurface(job,read),text:result.stop_notice};
    return {...result,document:entry.documentId,seenUrl:tab.url};
  } catch {
    if(bound&&scheduleGrowthDocumentCheck(job,read,tab,witness,args,sortStep))
      return {status:"loading"};
    return {status:sortStep?"sort_action_unconfirmed":
      (threadRead&&!read.document||homeRead)&&tab.status!=="complete"?"loading":"browser_tab_error"};
  }
}

function replyEvidence(job){
  const scan=job.replyScan;
  return {url:job.source,account:job.account,text:scan.text,sort:"latest_confirmed",
    replies:Object.values(scan.replies),context_unconfirmed:scan.context};
}

function growthReplyDiagnostic(job){
  const scan=job.replyScan;
  const sort=job.sortDiagnostic;
  const api=scan?.api?{
    rounds:scan.api.rounds||0,last:scan.api.last||null,ssr:scan.api.ssr||null,
    errors:(scan.api.errors||[]).slice(-4),failure:scan.api.failure||null,
  }:null;
  const hasApi=api&&(api.rounds||api.last||api.errors.length||api.failure);
  if(!scan?.diagnostics?.length&&!scan?.firstWait&&!sort&&!hasApi)return undefined;
  return {viewports:scan?.diagnostics||[],end_reason:scan?.reason||null,last_scroll:scan?.lastScroll||null,
    first_screen_wait:scan?.firstWait,sort,...(hasApi?{api_scan:api}:{})};
}

function growthFirstReplyState(page){
  const observation=page.reply_diagnostic;
  if(page.replies?.length||!observation)return "ready";
  if(observation.reply_region_error)return "error";
  if(observation.reply_region_busy)return "loading";
  if(observation.root_reply_count>0&&!observation.scoped_mounted)return "not_mounted";
  return "ready";
}

function growthExplicitZero(diagnostic){
  const viewports=diagnostic?.viewports||[];
  const reported=viewports.map(v=>v.root_reply_count).filter(Number.isSafeInteger);
  return reported.includes(0)&&reported.every(n=>n===0)&&viewports.every(v=>{
    const r=v.rejected;
    return !v.reply_region_busy&&!v.reply_region_error&&
      r&&!r.author_header&&!r.permalink&&!r.author_identity&&!r.reply_text;
  });
}

// HomeTimeline B shadow drain 注入：从 MAIN world 捕获钩取走水合缓冲。
// 返回结构化 drain 对象；钩未装/无 shadow/解析失败一律返回 null（本轮
// shadow 增量跳过，不影响 home_scan 上报本身）。缓冲侧滚动有界，
// 下轮 drain 会连同本轮的一起取走，数据不丢只迟到。
async function drainGrowthHomeShadow(job,tabId){
  let entry;
  try{
    [entry]=await runInjection(chrome.scripting.executeScript({target:{tabId,frameIds:[0]},
      world:"MAIN",func:chromeGrowthHomeShadowDrain,args:[]}),"growth_read",growthInjectionMs(job));
  }catch{
    return null;
  }
  if(!entry||typeof entry.result!=="string")return null;
  try{
    const drain=JSON.parse(entry.result);
    if(drain&&drain.status==="drained"&&Array.isArray(drain.batches)&&drain.batches.length)
      return {batches:drain.batches,template:drain.template||null};
  }catch{/* 解析失败按 null 处理 */}
  return null;
}

// 12-23 首页 SSR 兜底（item 518）：12-20 X 改版后 HomeTimeline XHR 停发，
// shadow 水合捕获恒空。照 Thread SSR 同族机制，从 x.com/home SSR HTML 的
// Relay 内嵌载荷取回整条首页时间线。每批只 fetch 一次（本函数由 home 流程
// 单点调用），MAIN world executeScript 与 drain 同通道。跨批去重靠 service
// worker 侧累计已交付 post ID 传入——MAIN world 每次注入是新闭包，不持状态。
// 返回与 drain 同形状的 {batches:[...]}，批次内 transport 如实记 ssr_embedded。
// ssr_absent/parse_failed/异常一律返回 null（本轮 SSR 增量跳过，不阻断上报）。
async function fetchGrowthHomeSsrBatch(job,tabId,seenPostIds){
  let entry;
  try{
    [entry]=await runInjection(chrome.scripting.executeScript({target:{tabId,frameIds:[0]},
      world:"MAIN",func:chromeGrowthHomeSsrBatch,args:[seenPostIds||[]]}),"growth_read",growthInjectionMs(job));
  }catch{
    return null;
  }
  if(!entry||typeof entry.result!=="string")return null;
  try{
    const result=JSON.parse(entry.result);
    if(result&&result.status==="batch"&&result.batch&&typeof result.batch==="object")
      return {batches:[result.batch],template:null};
  }catch{/* 解析失败按 null 处理 */}
  return null;
}

// XHR 二期回复扫描：整帖扫描在 MAIN world 一次完成（growth-api.js 的
// chromeGrowthApiScan），service worker 只做注入、结果核验与节奏。平台侧真相：
// hidden 标签的首屏 hydration 照发（模板来源可靠）、回复区懒加载挂载才是被
// 冻结的部分——DOM 扫描的旧死法（reply_first_screen_timeout 45s）与排序菜单
// 确认链整段绕开。失败映射全部走既有的服务端结束原因，不新增语义：
//   hook 缺失/模板超时/api 形状异常 → thread_unconfirmed
//   凭证被拒（401/403 齐发）       → forbidden（服务端原本就按访问停点冻结）
//   429 齐发                       → rate_limit
// 排序证据是请求本身 rankingMode=Recency，api_scan 回执字段交给服务端校验。
function growthErrorFacts(error){
  const out={name:error?.name||null,message:String(error?.message||error).slice(0,240)};
  for(const key of ["code","phase","budget_ms"]){
    const value=error?.[key];
    if(typeof value==="string"||typeof value==="number"||typeof value==="boolean")out[key]=value;
  }
  return out;
}

function growthEvidenceUrl(value,full=false){
  if(typeof value!=="string"||!value)return null;
  try{
    const url=new URL(value);
    if(full)return url.href.slice(0,500);
    return (url.origin+url.pathname).slice(0,300);
  }catch{return value.slice(0,300);}
}

async function growthApiScanFailureEvidence(job,error,stage){
  const root=job.root||{};
  const out={at:new Date().toISOString(),stage,
    scan_elapsed_ms:Math.max(0,Date.now()-(job.replyScan?.startedAt||Date.now())),
    expected_url:growthEvidenceUrl(job.source,true),tab_id:root.tab||null,window_id:job.windowId||null,
    document:root.document||null,opened_document:root.openedDocument||null,local_document:root.localDocument||null,
    error:growthErrorFacts(error)};
  const tab=root.tab?await chrome.tabs.get(root.tab).catch(tabError=>{
    out.tab_error=String(tabError?.message||tabError).slice(0,160);return null;
  }):null;
  if(tab){
    out.tab={url:growthEvidenceUrl(tab.url,true),pending_url:growthEvidenceUrl(tab.pendingUrl,true),
      status:tab.status||null,active:tab.active===true,window_id:tab.windowId,discarded:tab.discarded===true,
      pinned:tab.pinned===true};
    const peers=await chrome.tabs.query({windowId:tab.windowId}).catch(()=>[]);
    const active=peers.find(peer=>peer.active);
    if(active){
      out.active_tab={id:active.id,url:growthEvidenceUrl(active.url),pending_url:growthEvidenceUrl(active.pendingUrl),
        status:active.status||null,is_scan_tab:active.id===root.tab};
    }
    const ledger=globalThis.YangmaoTabLedger;
    const audit=ledger?.audit?await ledger.audit().catch(()=>null):null;
    if(audit?.rows){
      const owner=id=>audit.rows.find(row=>row.tab_id===id);
      const brief=row=>row?{lane:row.lane||null,key:String(row.key??"").slice(0,80),retention:row.retention||null,
        managed:row.managed||null,operator_seen:row.operator_seen===true}:null;
      out.scan_tab_ledger=brief(owner(root.tab));
      if(active)out.active_tab.ledger=brief(owner(active.id));
    }
  }
  if(growthSurfaceDiag){
    out.surface={at:growthSurfaceDiag.at||null,ok:growthSurfaceDiag.ok===true,
      wait_ms:growthSurfaceDiag.wait_ms||0,tries:growthSurfaceDiag.tries||0,
      statuses:growthSurfaceDiag.statuses||{},wrong:growthSurfaceDiag.wrong||null};
  }
  return out;
}

async function scanGrowthRepliesApi(job,args,save,before,preview){
  const scan=job.replyScan;
  const root=job.root;
  const focalId=(job.source.match(/\/status\/(\d+)/)||[])[1];
  if(!focalId)return {stop:"thread_unconfirmed"};
  scan.startedAt??=Date.now();
  scan.api={fetches:0,errors:[]};
  while(Date.now()<scan.deadline){
    if(!await before())return null;
    const scanBudget=scan.deadline-Date.now();
    if(scanBudget<=0)break;
    let entry;
    try{
      [entry]=await runInjection(chrome.scripting.executeScript({target:{tabId:root.tab,frameIds:[0]},
        world:"MAIN",func:chromeGrowthApiScan,args:[{focalTweetId:focalId,budget_ms:scanBudget}]}),"growth_api_scan",scanBudget);
    }catch(error){
      const failure=await growthApiScanFailureEvidence(job,error,"injection");
      scan.api.errors.push(failure);
      scan.api.errors=scan.api.errors.slice(-4);
      scan.api.failure=failure;
      scan.api.last="browser_tab_error";
      await save();
      return {stop:"browser_tab_error"};
    }
    if(!entry||typeof entry.result!=="string"){
      const failure=await growthApiScanFailureEvidence(job,{message:"script_result_missing"},"result");
      scan.api.errors.push(failure);
      scan.api.errors=scan.api.errors.slice(-4);
      scan.api.failure=failure;
      scan.api.last="browser_tab_error";
      await save();
      return {stop:"browser_tab_error"};
    }
    let result;
    try{result=JSON.parse(entry.result);}catch{return {stop:"thread_unconfirmed"};}
    scan.api.rounds=(scan.api.rounds||0)+1;
    scan.api.last=result.status;
    if(result.ssr)scan.api.ssr=result.ssr;
    await save();
    // document_start 钩抢在水合前安装是常态形状，但 X 可能经 SSR/预载内嵌数据而
    // 不发 TweetDetail XHR——此时模板缺席不是终态证据，等下一轮（页面活动可能
    // 补发）。模板形状损坏才是终态。
    if(result.status==="hook_uninstalled"||result.status==="template_timeout"){
      await waiting(growthRest(2500,4000));
      continue;
    }
    if(result.status==="template_malformed")return {stop:"thread_unconfirmed"};
    if(result.status==="credentials_unconfirmed"||result.status==="api_credentials_rejected")
      return {stop:"forbidden"};
    if(result.status==="rate_limit")return {stop:"rate_limit"};
    if(result.status==="api_scan_unconfirmed")return {stop:"thread_unconfirmed"};
    if(result.status!=="scanned")return {stop:"thread_unconfirmed"};
    // 12-22: 模板缺席改读 SSR 内嵌 GraphQL 响应；如实记 transport（不冒充合成请求）
    scan.transport=result.transport==="ssr_embedded"?"ssr_embedded":"api_synthetic";
    if(!result.root||typeof result.root.text!=="string"||!result.root.text)
      return {stop:"thread_unconfirmed"};
    scan.text=result.root.text;
    scan.context=0;
    scan.diags=result.diagnostics||{};
    // order_violations 只作诊断信息：嵌套会话树的回复时间戳天然交错，
    // 排序证明由合成请求的 rankingMode=Recency 构造本身承担，不靠时间戳比对。
    const replies=(result.replies||[]).slice(0,60);
    scan.collected=replies.length;
    // 结束理由由分页终止证据（pagination_end）推导，不再以 first_screen_recency
    // 当默认收工借口：多页拉取后自然耗尽是 replies_exhausted；游标缺失/死路
    // 也如实记为耗尽类——深度的唯一裁决者是页诊断，不是借口名。
    const pend=scan.diags.pagination_end;
    scan.reason=replies.length===0?"explicit_zero":replies.length>=60?"reply_limit":"replies_exhausted";
    scan.paginationEnd=pend||null;
    await save();
    // 候选初筛预览与 DOM 时代同口径：够 3 个不同作者就提前问服务端。
    const authors=new Set(replies.map(row=>new URL(row.url).pathname.split("/")[1].toLowerCase()));
    if(authors.size>=3){
      const previewPayload={
        url:job.source,account:job.account,text:scan.text,sort:"latest_confirmed",
        replies,context_unconfirmed:scan.context,
      };
      let plan;
      try{plan=await preview(previewPayload);}
      catch(error){
        if(error.status===409&&error.message==="原帖正文未通过本班 AI 话题规则")return {stop:"topic_unconfirmed"};
        throw error;
      }
      if(plan.status!=="thread_pending")throw Error("未收到本班回复初筛回执");
      if(plan.authors_ready===true)scan.reason="authors_ready";
      await save();
    }
    const evidence={url:job.source,account:job.account,text:scan.text,sort:"latest_confirmed",
      replies,context_unconfirmed:scan.context,
      api_scan:{
        transport:scan.transport==="ssr_embedded"?"ssr_embedded":"api_synthetic",
        ranking_mode:"Recency",
        fetches:Math.max(1,scan.diags.fetches||1),
        entries_seen:scan.diags.entries_seen||0,
        promoted_skipped:scan.diags.promoted||0,
        unrelated_skipped:scan.diags.unrelated||0,
        malformed_skipped:scan.diags.malformed||0,
        reason:scan.reason,
      }};
    if(Number.isSafeInteger(scan.diags.retry_attempts))
      evidence.api_scan.retry_attempts=scan.diags.retry_attempts;
    if(Array.isArray(scan.diags.pages)&&scan.diags.pages.length){
      evidence.api_scan.pages=scan.diags.pages.slice(0,4).map(p=>({
        entries:p.entries,new_replies:p.new_replies}));
      if(scan.paginationEnd)evidence.api_scan.pagination_end=scan.paginationEnd;
    }
    return {evidence};
  }
  return {stop:"thread_unconfirmed"};
}

async function scanGrowthReplies(job,args,first,save,before,preview){
  const scan=job.replyScan, root=job.root;
  const anchor=()=>({...args,threadAnchor:{href:scan.href,previous:scan.previous}});
  const stopFor=result=>growthNetworkStop(job)||(growthStops.has(result.status)?result.status:null)||
    (result.status==="account_mismatch"?"wrong_account":null);
  while(!scan.reason&&Date.now()<scan.deadline){
    if(!await before())return null;
    
    if(Date.now()>=scan.deadline)break;
    if(scan.advance){
      const wait=scan.advance.readyAt-Date.now();
      if(wait>0){await waiting(wait);continue;}
    }
    if(!scan.needsScroll){
      const page=first||await growthProbe(job,root,anchor());
      first=null;
      const stop=stopFor(page);
      if(stop)return {stop};
      if(Date.now()>=scan.deadline)break;
      if(page.status!=="thread"){
        if(!growthSettling.has(page.status))return {stop:page.status==="wrong_page"?"wrong_page":"thread_unconfirmed"};
        scan.lastState=page.status;
        await waiting(400);continue;
      }
      if(scan.rebase){
        if(page.document!==root.openedDocument||page.href!==scan.href||!page.root?.text)return {stop:"wrong_page"};
        scan.document=page.document;
        scan.text=page.root.text;
        scan.context=page.context_unconfirmed;
        scan.rebase=false;
      }
      if(page.document!==scan.document||page.href!==scan.href)return {stop:"wrong_page"};
      if(!Number.isFinite(page.scroll_y))return {stop:"thread_unconfirmed"};
      if(!scan.viewports){
        const state=growthFirstReplyState(page);
        // X's virtualized reply list does not hydrate while the scan tab stays
        // inactive in its dedicated window (document.visibilityState hidden).
        // Selecting it once inside our own window never moves focus away from
        // the user's screen: activation is window-local and the window itself
        // stays unfocused. The anchor tab is excluded by role, so this is safe
        // only while the scan runs before any profile reader tab exists.
        if(!scan.selectTried&&state!=="ready"&&job.windowId&&root.tab&&!growthNetworkStop(job)){
          scan.selectTried=true;
          await save();
          const live=await chrome.tabs.get(root.tab).catch(()=>null);
          const peers=live?await chrome.tabs.query({windowId:job.windowId}):[];
          const readers=peers.filter(peer=>peer.id!==root.tab&&!peer.incognito&&
            growthReaders(job).some(r=>r.owned&&r.tab===peer.id));
          if(live&&!live.active&&live.windowId===job.windowId&&!live.pendingUrl&&
            !readers.length&&growthUrl(live.url||"")===growthUrl(scan.href)){
            await chrome.tabs.update(root.tab,{active:true}).catch(()=>{});
            scan.selectTriedAt=Date.now();
            await save();
          }
        }
        if(scan.firstWait||state!=="ready"){
          const observation={state,...page.reply_diagnostic};
          const now=Date.now();
          scan.firstWait??={startedAt:now,first:observation};
          scan.firstWait.last=observation;
          scan.firstWait.elapsed_ms=now-scan.firstWait.startedAt;
          if(state==="error")scan.reason="reply_region_error";
          await save();
        }
        if(state==="error")return {stop:"replies_unconfirmed"};
        if(state!=="ready"){
          if(growthReadAffected(job,root))return {stop:"subrequest_limited"};
          // Same lease and document; the page loads on its own. No scroll or navigation.
          const left=scan.deadline-Date.now();
          if(left>0)await waiting(Math.min(1500,left));
          continue;
        }
      }
      const sameScreen=scan.advance&&Math.abs(page.scroll_y-scan.advance.from)<1;
      if(scan.advance)scan.lastScroll={from:scan.advance.from,to:page.scroll_y,moved:!sameScreen};
      root.seenUrl=page.href;
      scan.offset=page.scroll_y;
      scan.advance=null;
      const previous=[], rootId=args.path.split("/").at(-1);
      let added=0;
      for(const row of page.replies||[]){
        const path=/^\/[a-z0-9_]{1,15}\/status\/([1-9]\d{14,19})$/i.exec(row.path);
        if(!path||path[1]!==row.id||row.id===rootId||typeof row.text!=="string"||!row.text.trim()||
          typeof row.verified!=="boolean")continue;
        previous.push(row.id);
        if(Object.hasOwn(scan.replies,row.id))continue;
        scan.replies[row.id]={url:"https://x.com"+row.path,text:row.text,verified:row.verified};
        added++;
        if(Object.keys(scan.replies).length>=60)break;
      }
      scan.previous=previous;
      scan.diagnostics??=[];
      if(sameScreen){
        if(page.reply_diagnostic&&scan.diagnostics.length)
          scan.diagnostics[scan.diagnostics.length-1]=page.reply_diagnostic;
        if(added)scan.empty=0;
      }else{
        scan.viewports++;
        if(page.reply_diagnostic)scan.diagnostics.push(page.reply_diagnostic);
        scan.empty=added?0:scan.empty+1;
      }
      const replies=replyEvidence(job).replies;
      const authors=new Set(replies.map(row=>new URL(row.url).pathname.split("/")[1].toLowerCase()));
      scan.preview=added>0&&authors.size>=3;
      scan.needsScroll=true;
      if(replies.length===60)scan.reason="reply_limit";
      else if(sameScreen)scan.reason="scroll_no_movement";
      else if(scan.empty===4)scan.reason="consecutive_no_new";
      else if(scan.viewports===11)scan.reason="viewport_limit";
      await save();
    }
    if(scan.reason)break;
    if(scan.preview){
      let plan;
      try{plan=await preview(replyEvidence(job));}
      catch(error){
        if(error.status===409&&error.message==="原帖正文未通过本班 AI 话题规则")return {stop:"topic_unconfirmed"};
        throw error;
      }
      if(plan.status!=="thread_pending")throw Error("未收到本班回复初筛回执");
      scan.preview=false;
      if(plan.authors_ready===true)scan.reason="authors_ready";
      await save();
      if(scan.reason)break;
    }
    if(!await before())return null;
    if(Date.now()>=scan.deadline)break;
    const rest=growthRest(850,1600);
    scan.advance={from:scan.offset,readyAt:Date.now()+rest};
    scan.needsScroll=false;
    await save();
    const lateStop=growthNetworkStop(job);
    if(lateStop)return {stop:lateStop};
    if(growthReadAffected(job,root))return {stop:"subrequest_limited"};
    const advanced=await growthProbe(job,root,anchor(),"thread_scroll");
    const stop=stopFor(advanced);
    if(stop)return {stop};
    if(advanced.status==="subrequest_limited")return {stop:advanced.status};
    if(advanced.status!=="thread_scroll_requested"||advanced.document!==scan.document)
      return {stop:advanced.status==="wrong_page"?"wrong_page":"thread_unconfirmed"};
    if(Number.isFinite(advanced.from)&&Number.isFinite(advanced.to)){
      scan.advance.from=advanced.from;
      scan.lastScroll={from:advanced.from,to:advanced.to,moved:Math.abs(advanced.to-advanced.from)>=1};
    }
    scan.advance.readyAt=Date.now()+rest;
    await save();
  }
  if(!scan.reason){
    if(!scan.viewports&&scan.firstWait){
      scan.reason="reply_first_screen_timeout";
      scan.firstWait.elapsed_ms=Date.now()-scan.firstWait.startedAt;
      await save();
      return {stop:"replies_unconfirmed"};
    }
    return {stop:scan.lastState==="latest_sort_unconfirmed"?"latest_sort_unconfirmed":"thread_unconfirmed"};
  }
  const seen=replyEvidence(job),reply_diagnostic=growthReplyDiagnostic(job);
  if(!seen.replies.length&&!growthExplicitZero(reply_diagnostic))return {stop:"replies_unconfirmed"};
  return {evidence:{...seen,reply_diagnostic,reply_scan:{viewports:scan.viewports,empty_viewports:scan.empty,reason:scan.reason}}};
}

function growthProfiles(job) {
  return Object.fromEntries(Object.entries(job.readers)
    .flatMap(([author,read])=>{
      const result=read.result||(read.activity?activityResult(read,false,"interrupted"):null);
      return result?[[author,result]]:[];
    }));
}

function activityResult(read,complete,reason) {
  return {state:complete?"verified_follow_control":"activity_incomplete",already_followed:false,
    uid:read.activity.uid,rows:Object.values(read.activity.rows),activity_end:reason};
}

async function growthActivity(job,read,args,result,limit,save,before) {
  if(!result.document||read.activity&&(read.activity.uid!==result.uid||read.activity.document!==result.document)){
    read.result=read.activity?activityResult(read,false,"document_changed"):{state:"uid_unconfirmed"};
    return null;
  }
  const activity=read.activity??(read.activity={uid:result.uid,document:result.document,rows:{},
    steps:0,moved:0,pending:null,initialUntil:Date.now()+8000});
  for(const row of result.rows||[]){
    if(!/^[1-9]\d{14,19}$/.test(row.id)||!Number.isFinite(Date.parse(row.timestamp)))continue;
    if(activity.rows[row.id]){
      if(row.reply&&!activity.rows[row.id].reply)activity.rows[row.id]=row;
    } else if(Object.keys(activity.rows).length<limit)activity.rows[row.id]=row;
  }
  const count=Object.keys(activity.rows).length;
  if(count>=limit){read.result=activityResult(read,true,"sample_limit");return null;}
  if(growthReadAffected(job,read)){read.result=activityResult(read,false,"subrequest_limited");return null;}
  if(!count&&result.activity_viewport?.empty&&result.activity_viewport.busy===false){
    read.result=activityResult(read,true,"no_new_posts");return null;
  }
  if(activity.pending){
    const pending=activity.pending, view=result.activity_viewport;
    if(count===pending.count&&Date.now()<pending.until)return null;
    if(Number.isFinite(view?.offset)&&Number.isFinite(pending.from)&&Math.abs(view.offset-pending.from)>=1)
      activity.moved=(activity.moved||0)+1;
    if(count>0&&count===pending.count&&pending.atBottom&&view?.at_bottom&&view.busy===false&&
       Number.isFinite(pending.bottom)&&Math.abs(view.bottom-pending.bottom)<=2){
      read.result=activityResult(read,true,"no_new_posts");
      return null;
    }
    activity.pending=null;
  } else if(!count&&!activity.steps&&Date.now()<activity.initialUntil) return null;
  if(activity.steps>=5){
    const covered=(activity.moved||0)>0;
    read.result=activityResult(read,covered,covered?"scroll_limit":"scroll_unconfirmed");return null;
  }
  if(!await before())return null;
  activity.steps++;
  const rest=growthRest(1300,2100);
  activity.pending={count,until:Date.now()+6000};
  read.nextProbeAt=Date.now()+rest;
  await save();
  const preStop=growthNetworkStop(job);
  if(preStop)return preStop;
  if(growthReadAffected(job,read)){read.result=activityResult(read,false,"subrequest_limited");return null;}
  const scrolled=await growthProbe(job,read,{...args,uid:activity.uid},"activity_scroll");
  const stop=growthNetworkStop(job)||(growthStops.has(scrolled.status)?scrolled.status:null);
  if(stop)return stop;
  if(scrolled.status==="account_mismatch")return "wrong_account";
  if(scrolled.status==="subrequest_limited"){
    read.result=activityResult(read,false,"subrequest_limited");
    return null;
  }
  if(scrolled.status!=="activity_scroll_requested"||scrolled.document!==activity.document) {
    read.result=activityResult(read,false,"scroll_unconfirmed");
    return null;
  }
  activity.pending.from=scrolled.from;
  activity.pending.atBottom=scrolled.activity_viewport?.at_bottom===true&&
    scrolled.activity_viewport?.busy===false;
  activity.pending.bottom=scrolled.activity_viewport?.bottom;
  activity.pending.until=Date.now()+6000;
  read.nextProbeAt=Date.now()+rest;

  return null;
}

function legacyHomeCleanupEligible(job,key,read){
  if(!key.startsWith(growthHomePrefix)||job.terminal!=="stopped"||job.finish!=="wrong_page"||
     job.homeDocumentProtocol||job.homeReadDispatched||job.scrollRequested!=null||read?.sameHomeCleanupReviewed||
     !read?.owned||read.cleanup!=="ownership_unconfirmed"||!read.openingConflict||
     !read.openedDocument||read.openedUrl!=="https://x.com/home")return false;
  const trace=job.openingTrace||[];
  const bound=trace.findIndex(e=>e.stage==="target_bound"&&e.document==="target"&&e.route==="x_home");
  if(bound<0)return false;
  const after=trace.slice(bound+1);
  return after.some(e=>e.stage==="tab_updated"&&e.status==="loading")&&
    after.some(e=>e.stage==="opening_conflict")&&after.every(e=>e.route==="x_home"&&e.pending==="none");
}

// 单读器关闭（12-26 随用随关亲令）：把 growthCleanup 循环体拆成独立函数，
// 作业终态大扫与作者循环「用完即关」共用同一套归属核验——managed 走台账
// closeOwned，非 managed 走文档/URL/窗口逐项证明，证明不了就标
// ownership_unconfirmed 留给下轮，绝不动手。返回 true=已结清（关闭/失踪/
// 交还），false=仍待重试。
async function growthCleanupReader(job,save,key,read){
  const legacy=legacyHomeCleanupEligible(job,key,read);
  if(!read.owned||!read.tab||read.cleanup&&!legacy)return true;
  if(read.ledgerManaged){
    const ledger=growthLedger();
    if(ledger&&growthLedgerReferences.delete(read.tab))await ledger.release(read.tab);
    const result=await ledger?.closeOwned(read.tab,{expectedLane:growthReaderLane,expectedKey:job.readerKey});
    if(!result)return false;
    if(result.closed||result.reason==="tab_gone")read.cleanup=result.closed?"closed":"missing";
    else if(["growth_not_owned","window_changed","incognito","unregistered","owner_changed"].includes(result.reason)){
      // 随用随关死标准修复（12-26 站长实证「6 个全没关」亲令）：closeOwned 严
      // 核验要求 URL 与登记 target 逐字符一致，但 X SPA 水合后会归一化 URL
      // （剥查询参数/改大小写）——正常读完的标签因此核验失败、旧逻辑直接
      // ownership_unconfirmed+detached 交还，标签永留，正是站长看到的那批。
      // 降级关闭的车道财产论证：growth 车道窗是扩展自建的不聚焦后台专用窗，
      // 窗内标签只要在台账里登记为本作业 page、未 pin、未被真人激活/聚焦过
      // （operator_seen 未置位）、当前仍是 x.com 页面——用户在车道窗内没有
      // 合法业务，此标签即自动化财产。漂移保护的本意是保护用户窗里的用户
      // 标签，车道窗不适用。operator_seen 一旦置位（真人碰过）仍坚决交还。
      if(result.reason==="growth_not_owned"&&ledger){
        const live=await chrome.tabs.get(read.tab).catch(()=>null);
        const rows=await ledger.growthEntries().catch(()=>[]);
        const row=(rows||[]).find(r=>r.tabId===read.tab);
        const entry=row?.entry;
        // URL 双态皆可收：x.com 页面=读完/读一半的漂移页；仍停在 reader-blank
        // 标记页=导航没来得及发出的纯占位，两者都是自动化财产。
        const laneUrl=/^https:\/\/(x|twitter)\.com\//.test(live?.url||"")||
          typeof live?.url==="string"&&live.url.includes("/reader-blank#ym-growth-reader-");
        const laneProperty=live&&!live.incognito&&!live.pinned&&
          entry&&entry.lane===growthReaderLane&&entry.key===job.readerKey&&
          entry.growth?.role==="page"&&!entry.operator_seen&&
          live.windowId===entry.window_id&&live.windowId===job.windowId&&
          laneUrl&&!live.discarded&&!live.pendingUrl;
        if(laneProperty){
          const removed=await chrome.tabs.remove(read.tab).then(()=>true,()=>false);
          if(removed){
            await ledger.unregister(read.tab).catch(()=>{});
            releaseGrowthOpening(job,read);read.cleanup="closed";await save();
            return true;
          }
          // 关动作失败（瞬态）不判终态——返回 false 让作业保 cleanupPending，
          // 下轮清扫重试，不把可关标签写成永久滞留。
          return false;
        }
        // laneProperty 不成立时分两种：在途导航/稍纵即逝的瞬态（pendingUrl、
        // discarded）不判终态留待重试；确定性的交还情形（operator_seen 真人
        // 接管、漂移出窗、非 lane URL）才 detached+ownership_unconfirmed。
        if(live&&(live.pendingUrl||live.discarded))return false;
        await ledger.observeGrowth(read.tab,null,true);
        read.cleanup="ownership_unconfirmed";
      }else read.cleanup="ownership_unconfirmed";
    }
    if(read.cleanup){releaseGrowthOpening(job,read);await save();}
    return !!read.cleanup;
  }
  const tab=await chrome.tabs.get(read.tab).catch(()=>null);
  if(legacy){read.sameHomeCleanupReviewed=true;await save();}
  if(!tab){releaseGrowthOpening(job,read);read.cleanup="missing";await save();return true;}
  // Keep unproven/reassigned tabs and their binding; never close an adopted
  // tab or a different document now occupying the same tab.
  const url=tab.url;
  const previouslyOpened=read.openedDocument;
  const witness=growthOpeningProof(job,read,tab);
  if(previouslyOpened!==read.openedDocument)await save();
  if(witness?.probe&&!witness.settled&&!read.openingConflict&&Date.now()-witness.captureAt<5000)return false;
  if(tab.pendingUrl&&growthUrl(tab.pendingUrl)===read.url)return false;
  let proven=(!read.openingConflict||legacy)&&!tab.incognito&&tab.windowId===job.windowId&&!tab.pendingUrl;
  const document=read.openingWatched?read.openedDocument:read.document;
  const seenUrl=read.openingWatched?read.openedUrl:read.seenUrl;
  if(proven&&(url==="about:blank"||url===read.waitUrl)&&!read.navRequested) {
    proven=true;
  } else if(proven&&document&&growthUrl(url)===read.url&&
            (read.openingWatched?growthUrl(seenUrl)===read.url:url===seenUrl)) {
    const verification=runInjection(chrome.scripting.executeScript({target:{tabId:read.tab,documentIds:[document]},
      injectImmediately:true,func:expected=>location.href===expected,args:[url]}),"growth_read",growthInjectionMs(job)).catch(()=>[]);
    const entries=await Promise.race([verification,waiting(1250).then(()=>null)]);
    if(!legacy&&(entries===null||!entries?.length&&tab.status==="loading")&&
       !read.closeProofDeferred&&!witness?.conflict){
      read.closeProofDeferred=true;
      await save();
      return false;
    }
    const [entry]=entries||[];
    const activeDocument=legacy&&entry?.documentId===document?
      await probeGrowthDocument(read.tab,url,null,750,growthInjectionMs(job)):document;
    const latest=await chrome.tabs.get(read.tab).catch(()=>null);
    proven=entry?.frameId===0&&entry.documentId===document&&entry.result===true&&activeDocument===document&&
      latest?.url===url&&!latest.pendingUrl&&!latest.incognito&&latest.windowId===job.windowId&&!witness?.conflict;
  } else if(proven&&!job.readerWindow&&!read.document&&growthUrl(url)===read.url) {
    // A stop can be observed before a document can be injected. The original
    // browser-owned tab, unchanged window and exact requested URL are the proof.
    proven=read.navRequested===true;
  } else proven=false;
  if(!proven){releaseGrowthOpening(job,read);read.cleanup="ownership_unconfirmed";await save();return true;}
  const removed=await chrome.tabs.remove(read.tab).then(()=>true,()=>false);
  if(removed){releaseGrowthOpening(job,read);read.cleanup="closed";await save();}
  return !!read.cleanup;
}

async function growthCleanup(job,save,key) {
  for(const read of growthReaders(job)){
    await growthCleanupReader(job,save,key,read);
  }
  const pending=growthReaders(job).some(read=>read.owned&&read.tab&&!read.cleanup);
  if(pending){
    // A still-owned task page is not an empty window. Keep the session job so
    // the next sweep or command can retry closeOwned with fresh ownership proof.
    job.cleanupPending=true;
    await save();
    return;
  }
  delete job.cleanupPending;
  for(const read of growthReaders(job))if(read.tab)stops.delete(read.tab);
  if((job.readerWindow&&job.windowRequested&&!job.root?.tab)||
     growthReaders(job).some(read=>read.cleanup==="ownership_unconfirmed")){
    job.cleanupDone=true;await save();
  } else await chrome.storage.session.remove(key);
}

async function chromeGrowthCommand(message,sender) {
  const {day,id,command}=message;
  if(engine()!=="chrome")throw Error("增长采样只使用已配对的日常 Chrome");
  if(!/^\d{4}-\d{2}-\d{2}$/.test(day)||!Number.isSafeInteger(id)||id<1||
    !["open","read","stop","dispatch"].includes(command))throw Error("缺原业务日、采样号或办理步骤");
  const key=growthPrefix+day+":"+id;
  let job=(await chrome.storage.session.get(key))[key];
  const save=()=>chrome.storage.session.set({[key]:job});
  const sourcePattern=/^https:\/\/x\.com\/[a-z0-9_]{1,15}\/status\/[1-9]\d{14,19}$/;
  const authorPattern=/^[a-z0-9_]{1,15}$/;
  const rootUrl=context=>sourcePattern.test(context.source_url)&&context.account==="@ymtuanlive"?context.source_url:null;
  const profileUrl=author=>"https://x.com/"+author+"/with_replies";
  const newJob=(context,windowId,root)=>({lease:context.lease,source:context.source_url,account:context.account,windowId,
    root,authors:context.authors||null,readers:Object.create(null),sort:{},
    requestPacing:context.request_pacing||null,pacingTrace:[]});
  let opening=false;
  if(!job){
    const authorizing=command==="open"||command==="dispatch"&&message.phase==="authorized";
    if(authorizing){
      const window=sender?.tab?await chrome.windows.get(sender.tab.windowId):
        await chrome.windows.getLastFocused({windowTypes:["normal"]});
      if(window?.type!=="normal"||window.incognito||!Number.isSafeInteger(window.id)||reloading)return {status:"normal_window_missing"};
      const claim=await growthCall(day,"claim",{id});
      if(claim.status!=="thread_pending")return claim;
      const url=rootUrl(claim);
      if(!url||!(/^[a-f0-9]{48}$/.test(claim.lease)))throw Error("工作台未签发确切原帖");
      job=newJob(claim,null,{tab:null,url});
      job.readerWindow=true;
      job.readerKey=key;
      await save();
      opening=true;
    } else if(command==="read"||command==="dispatch") {
      const context=await growthCall(day,"resume_thread",{id});
      const url=rootUrl(context);
      if(!url||!["thread_pending","profiles_pending"].includes(context.status))return {status:"observation_already_claimed"};
      const tabs=(await chrome.tabs.query({url:"https://x.com/*",windowType:"normal"}))
        .filter(tab=>!tab.incognito&&Number.isSafeInteger(tab.id)&&!tab.pendingUrl);
      const threads=tabs.filter(tab=>growthUrl(tab.url)===url);
      if(threads.length!==1)return growthCall(day,"original_binding_missing",{id});
      const anchor=threads[0];
      const resumed=await growthCall(day,"resume_thread",{id,existing_source_url:url});
      if(resumed.status!==context.status||rootUrl(resumed)!==url||!/^[a-f0-9]{48}$/.test(resumed.lease))
        return {status:"observation_already_claimed"};
      job=newJob(resumed,anchor.windowId,{tab:anchor.id,url,owned:false,navRequested:true});
      // With no original ownership record, existing pages can be read, but
      // missing author pages in an already-started batch cannot be re-opened.
      job.adoptedProfiles=resumed.status==="profiles_pending";
      await save();
      if(!stops.has(anchor.id))stops.set(anchor.id,null);
      for(const author of job.authors||[]){
        if(!authorPattern.test(author))continue;
        const url=profileUrl(author);
        const matches=tabs.filter(tab=>tab.windowId===anchor.windowId&&growthUrl(tab.url)===url);
        job.readers[author]=matches.length===1?{tab:matches[0].id,url,owned:false,navRequested:true}:
          {tab:null,url,result:{state:"original_tab_unconfirmed"}};
        if(matches.length===1&&!stops.has(matches[0].id))stops.set(matches[0].id,null);
      }
      await save();
    } else return {status:"observation_already_claimed"};
  }
  job.readers=Object.assign(Object.create(null),job.readers);
  job.sort??={};
  if(!job.root&&job.threadTab){
    job.root={tab:job.threadTab,url:job.source,owned:false,navRequested:true};
    for(const [author,reader] of Object.entries(job.readers)){
      reader.url=profileUrl(author);
      reader.navRequested=!!reader.tab;
    }
    await save();
  }
  if(job.cleanupDone)return {status:job.terminal};
  if(job.terminal){await growthCleanup(job,save,key);return {status:job.terminal};}
  const core={id,lease:job.lease};
  const finish=async (action,reason)=>{
    const observed=action==="stop"?rememberGrowthStop(job,reason):undefined;
    job.requestIssues=growthRequestIssues(job);
    job.finish={action,reason};await save();
    const result=await growthCall(day,action,{...core,...(reason?{reason}:{}),profiles:growthProfiles(job),
      request_issues:job.requestIssues,
      pacing:{config:job.requestPacing||YangmaoXRequestPacer.defaults,events:job.pacingTrace||[]},
      ...(action==="stop"?{stop_evidence:observed,reply_diagnostic:growthReplyDiagnostic(job)}:{})});
    if(growthTerminal.has(result.status)){
      job.terminal=result.status;await save();
      await growthCleanup(job,save,key);
    }
    return result;
  };
  let interrupted=null;
  const before=async()=>{
    const stop=growthNetworkStop(job);
    const current=await growthCall(day,"check",core);
    if(growthSyncTiming(job,current.parameters))await save();
    const currentStop=growthNetworkStop(job);
    if(current.dispatch==="terminal"){
      job.terminal=current.status;await save();
      await growthCleanup(job,save,key);
      interrupted=current;return null;
    }
    if(stop||currentStop){interrupted=await finish("stop",stop||currentStop);return null;}
    if(current.dispatch==="round_closed"||current.dispatch==="account_stop"){
      interrupted=await finish("stop",current.dispatch==="account_stop"?"existing_access_stop":"round_closed");
      return null;
    }
    if(current.dispatch){interrupted={status:current.dispatch};return null;}
    return current;
  };
  if(job.finish){
    const current=await before();
    if(!current)return interrupted;
    return finish(job.finish.action,job.finish.reason);
  }
  if(command==="stop")return finish("stop",growthNetworkStop(job)||"operator_cancelled");
  const current=await before();
  if(!current)return interrupted;
  const expected={origin:"https://x.com",account:job.account};
  if(current.status==="thread_pending"){
    if(opening){
      // Request the native reply sort on the first navigation. The page still
      // has to prove the original post, account and selected sort.
      try { await growthTab(job,job.root,job.source+"?sort_replies=recency",save,before); }
      catch(error){
        if(interrupted)return interrupted;
        if(!job.root.tab||!job.root.navRequested)return finish("stop","browser_tab_error");
      }
      if(interrupted)return interrupted;
    }
    if(!job.threadEvidence){
      if(!job.root?.tab)return finish("stop","original_tab_unconfirmed");
      const surfaceArgs={...expected,mode:"surface",path:new URL(job.source).pathname};
      // 12-22 复测：水合 7-12s + 每次 before()/growthProbe 往返，15s 门限余量过薄（12-22 样本 29/52 在 15s 内没拿到 surface → wrong_page）。放宽到 30s，判据不变。
      const surfaceDeadline=Date.now()+30000;
      let surface=null;
      const surfaceSeen={};let surfaceTries=0;let surfaceLast=null;let surfaceWrong=null;
      const surfaceStarted=Date.now();
      while(Date.now()<surfaceDeadline){
        if(!await before())return interrupted;
        const result=await growthProbe(job,job.root,surfaceArgs);
        const sstatus=String(result?.status||"none");
        surfaceSeen[sstatus]=(surfaceSeen[sstatus]||0)+1;surfaceTries++;
        surfaceLast={status:sstatus,data:JSON.stringify(result||null).slice(0,300)};
        if(sstatus==="wrong_page"&&!surfaceWrong){
          try{
            const live=await chrome.tabs.get(job.root.tab);
            surfaceWrong={url:live.url||null,pendingUrl:live.pendingUrl||null,status:live.status,active:live.active,
              windowId:live.windowId,jobWindowId:job.windowId,openingConflict:!!job.root.openingConflict,
              document:job.root.document||null,openedDocument:job.root.openedDocument||null,expectedPath:surfaceArgs.path};
          }catch(e){surfaceWrong={error:String(e&&e.message||e).slice(0,160),jobWindowId:job.windowId,expectedPath:surfaceArgs.path};}
        }
        const stop=growthNetworkStop(job)||(growthStops.has(result.status)?result.status:null);
        if(stop)return finish("stop",stop);
        if(result.status==="account_mismatch")return finish("stop","wrong_account");
        if(result.status==="surface"){surface=result;break;}
        if(result.status==="browser_tab_error")return finish("stop","browser_tab_error");
        await waiting(450);
      }
      growthSurfaceDiag={at:new Date().toISOString(),source:job.source,ok:!!surface,
        wait_ms:Date.now()-surfaceStarted,tries:surfaceTries,statuses:surfaceSeen,last:surfaceLast,wrong:surfaceWrong};
      if(!surface)return finish("stop","wrong_page");
      if(!job.replyScan){
        job.replyScan={document:null,href:job.source,text:"",context:0,replies:{},
          deadline:Date.now()+growthThreadScanMs(job)};
        await save();
      }
      const scanned=await scanGrowthRepliesApi(job,surfaceArgs,save,before,
        payload=>growthCall(day,"thread_preview",{...core,thread:payload}));
      if(!scanned)return interrupted;
      if(scanned.stop)return finish("stop",scanned.stop);
      job.threadEvidence=scanned.evidence;
      await save();
    }
    if(!await before())return interrupted;
    try {
      const plan=await growthCall(day,"thread",{...core,thread:job.threadEvidence});
      if(growthTerminal.has(plan.status)){
        job.terminal=plan.status;await save();
        await growthCleanup(job,save,key);
        return plan;
      }
      job.authors=plan.authors;
      job.sampleLimit=plan.sample_limit;
      await save();
    } catch(error) {
      const recheck=await before();
      if(!recheck)return interrupted;
      if(recheck.status!=="profiles_pending"){
        if(error.status===409)return finish("stop","topic_unconfirmed");
        throw error;
      }
      job.authors=recheck.authors;job.sampleLimit=recheck.sample_limit;await save();
    }
  } else if(current.status==="profiles_pending"){
    job.authors=current.authors;job.sampleLimit=current.sample_limit;
    for(const [author,result] of Object.entries(current.recorded_profiles||{})){
      const read=job.readers[author]??(job.readers[author]={tab:null,url:profileUrl(author)});
      read.result=result;
      read.recorded=true;
    }
    await save();
  }
  if(!Array.isArray(job.authors)||job.authors.length>3)return {status:"observation_already_claimed"};
  const valid=author=>authorPattern.test(author)&&"@"+author!==job.account;
  if(!job.authors.every(valid))throw Error("回执的作者不属于本次资料范围");
  if(!Number.isInteger(job.sampleLimit)||job.sampleLimit<1||job.sampleLimit>40)throw Error("缺本班策略的活动样本上限");
  // 随用随关（12-26 站长亲令）：帖子证据已交服务端、作者名册已确定，
  // 根帖标签在资料阶段不再被读——owned 的立即关，不等全作业终态。
  // readerWindow 首页批次的 root 是 home 供给标签，生命周期覆盖整个批次，
  // 不在此提前关（home 批次的终态即收口，无此问题）。
  if(!job.readerWindow&&job.root?.owned&&job.root.tab&&!job.root.cleanup)
    await growthCleanupReader(job,save,key,job.root).catch(()=>{});
  const record=async()=>{
    const pending=job.authors.filter(author=>job.readers[author]?.result&&!job.readers[author]?.recorded);
    if(!pending.length)return;
    const result=await growthCall(day,"profile_progress",{...core,
      profiles:Object.fromEntries(pending.map(author=>[author,job.readers[author].result]))});
    if(result.status!=="profiles_pending")throw Error("工作台未接收作者资料回执");
    for(const author of pending)job.readers[author].recorded=true;
    await save();
  };
  const pacing=job.requestPacing||await YangmaoXRequestPacer.config();
  const navigationMs=Math.max(20000,(Math.max(pacing.minimum_interval_seconds,pacing.profile_min_gap_seconds)+
    pacing.jitter_max_seconds+5)*1000);
  // A single author keeps its turn through the initial mount and all five scroll
  // waits. Save its cutoff before opening so a resumed read cannot restart it.
  const profileReadMs=55000; // 8s initial wait + up to 5 * 6s for new posts, plus probes.
  for(const author of job.authors){
    if(!await before())return interrupted;
    await record();
    let read=job.readers[author];
    if(read?.result)continue;
    if(!read){
      const url=profileUrl(author);
      read=job.readers[author]={tab:null,url};
      if(job.adoptedProfiles){read.result={state:"original_tab_unconfirmed"};await save();continue;}
      read.profileUntil=Date.now()+navigationMs+profileReadMs;
      await save();
      try {
        const opened=await growthTab(job,read,url,save,before);
        if(opened==="loading"&&!read.navRequested)read.result={state:"loading"};
      } catch(error){
        if(!read.tab||!read.navRequested)read.result={state:"browser_tab_error"};
      }
      if(interrupted)return interrupted;
      await save();
    }
    read.profileUntil??=Date.now()+profileReadMs;
    await save();
    while(!read.result&&Date.now()<read.profileUntil){
      if(!await before())return interrupted;
      if(Date.now()>=read.profileUntil)break;
      if(Date.now()>=(read.nextProbeAt||0)){
        const prior=growthNetworkStop(job);
        if(prior)return finish("stop",prior);
        if(job.readerWindow&&read.tab&&!await growthSelectReader(job,read)){
          read.result=read.activity?activityResult(read,false,"document_changed"):{state:"browser_tab_error"};
          break;
        }
        const args={...expected,mode:"profile",path:"/"+author+"/with_replies",handle:author};
        read.nextProbeAt=Date.now()+growthRest(750,1050);
        const result=await growthProbe(job,read,args);
        if(result.detail&&result.status!=="profile")growthProfileDiag={at:new Date().toISOString(),author,status:result.status,detail:result.detail};
        if(result.document){read.document=result.document;read.seenUrl=result.seenUrl;}
        const stop=growthNetworkStop(job)||(growthStops.has(result.status)?result.status:null);
        if(stop)return finish("stop",stop);
        if(result.status==="account_mismatch")return finish("stop","wrong_account");
        if(result.status==="profile"){
          const blocked=await growthActivity(job,read,args,result,job.sampleLimit,save,
            async()=>Date.now()<read.profileUntil&&await before()&&Date.now()<read.profileUntil);
          if(interrupted)return interrupted;
          if(blocked)return finish("stop",blocked);
        } else if(growthSettling.has(result.status))read.lastState=result.status;
        else read.result=read.activity?activityResult(read,false,"document_changed"):{state:result.status};
        await save();
      }
      if(!read.result&&Date.now()<read.profileUntil)await waiting(Math.min(750,read.profileUntil-Date.now()));
    }
    read.result??=read.activity?activityResult(read,false,"deadline"):{state:read.lastState||"response_incomplete"};
    await save();
    await record();
    // 随用随关（12-26 站长亲令「为什么不是随用随关」）：本作者资料已落库，
    // 标签使命完结立即关——不等全作业终态。归属核验不过（用户接管/漂移）
    // 就按 ownership_unconfirmed 交还，收尾大扫仍兜底。
    if(read.owned&&read.tab&&!read.cleanup)
      await growthCleanupReader(job,save,key,read).catch(()=>{});
  }
  if(!await before())return interrupted;
  return finish("complete");
}

// 12-23 提速：样本完成即续跑，不等 30 秒 alarm 周期；每次 alarm 重置计数，上限 20 次防空转。
let growthAutoPoll=0;
let growthPollDiag=null;
function growthPollNote(stage,detail={}){
  growthPollDiag={at:new Date().toISOString(),stage,...detail};
}
function growthPollDiagnostics(){return growthPollDiag;}
function growthPollFromAlarm(){growthAutoPoll=0;return pollGrowthObservation();}
function growthScheduleNextPoll(){
  if(reloading||growthAutoPoll>=20)return;
  growthAutoPoll++;
  setTimeout(()=>{void pollGrowthObservation().catch(()=>{});},300);
}
async function pollGrowthObservation(){
  if(reloading||chromeGrowthJobs.size||engine()!=="chrome"){
    growthPollNote("skipped",{reason:reloading?"reloading":chromeGrowthJobs.size?"busy":"not_chrome"});
    return;
  }
  const lock="growth_dispatch";
  chromeGrowthJobs.add(lock);
  let permit;
  try{
    growthPollNote("started");
    if(!await pairingToken()){growthPollNote("unpaired");return;}
    const day=growthDate();
    const stored=(await chrome.storage.session.getKeys())
      .filter(key=>key.startsWith(growthPrefix)||key.startsWith(growthHomePrefix));
    for(const key of stored){
      const saved=(await chrome.storage.session.get(key))[key];
      if(!saved||saved.cleanupDone&&!legacyHomeCleanupEligible(saved,key,saved.root))continue;
      const [,businessDay,id,batch]=key.split(":");
      if(saved.terminal||saved.cleanupPending){
        await growthCleanup(saved,()=>chrome.storage.session.set({[key]:saved}),key);
        continue;
      }
      if(key.startsWith(growthHomePrefix)){
        growthPollNote("resume_stored",{key});
        try{
          await growthHome(businessDay,Number(id),Number(batch||1),saved);
        }catch(error){
          // 随用随关死标准（12-26 站长亲令）：续跑彻底失败时标签不能跟着尸体
          // 留存。服务端明确拒租（4xx=租约死了，不是网络抖动）即判定作业无
          // 前路——就地终态化并立刻大扫，owned 标签全部走归属核验关闭。
          // 网络错误（无 status）不动——短暂断网不应杀在途作业，下轮再续。
          if(Number.isFinite(error?.status)&&error.status>=400&&error.status<500){
            growthPollNote("resume_dead_force_cleanup",{key,status:error.status});
            saved.terminal=saved.terminal||"resume_rejected";
            await growthCleanup(saved,()=>chrome.storage.session.set({[key]:saved}),key).catch(()=>{});
          }
        }
        growthScheduleNextPoll();
        return;
      }
      const candidate=businessDay+":"+id;
      if(chromeGrowthJobs.has(candidate))return;
      permit=candidate;chromeGrowthJobs.add(permit);
      growthPollNote("resume_stored",{key,id:Number(id)});
      try{
        await chromeGrowthCommand({day:businessDay,id:Number(id),command:"dispatch"},null);
      }catch(error){
        // 同上：服务端明确拒租才强制收口；网络错误留给下轮续跑。
        if(Number.isFinite(error?.status)&&error.status>=400&&error.status<500){
          const latest=(await chrome.storage.session.get(key))[key];
          if(latest&&!latest.terminal){
            growthPollNote("resume_dead_force_cleanup",{key,status:error.status});
            latest.terminal="resume_rejected";
            await growthCleanup(latest,()=>chrome.storage.session.set({[key]:latest}),key).catch(()=>{});
          }
        }
      }
      growthScheduleNextPoll();
      return;
    }
    await sweepGrowthReader();
    // r148：Chrome/SW 重启会清空 session 里的进行中任务。服务端 Next 对
    // authorized 固定优先，若还有 thread_pending/profiles_pending，Next 会
    // 一直给 authorized，claim 又因已有在办被拒，恢复链永远到不了旧任务。
    // 先只读 status 找在办样本并续读/正式收口；没有在办才向 Next 领新任务。
    const snapshot=await growthCall(day,"status");
    const active=(Array.isArray(snapshot.samples)?snapshot.samples:[]).find(sample=>
      sample&&Number.isSafeInteger(sample.id)&&
      (sample.phase==="thread_pending"||sample.phase==="profiles_pending"));
    if(active){
      const candidate=day+":"+active.id;
      if(chromeGrowthJobs.has(candidate))return;
      permit=candidate;chromeGrowthJobs.add(permit);
      growthPollNote("resume_active",{id:active.id,phase:active.phase});
      const resumed=await chromeGrowthCommand({day,id:active.id,phase:active.phase,command:"dispatch"},null);
      growthPollNote("resume_active_result",{id:active.id,status:resumed?.status||null});
      growthScheduleNextPoll();
      return;
    }
    growthPollNote("next_request");
    const answer=await growthCall(day,"next",{home_refill:true});
    if(answer.request_pacing){await YangmaoXRequestPacer.config(answer.request_pacing);}
    if(answer.business_day!==day||reloading)return;
    if(answer.stop){growthPollNote("next_stop",{status:answer.stop.status||null});return;}
    if(Number.isSafeInteger(answer.home?.run)&&Number.isSafeInteger(answer.home.batch)&&answer.home.batch>0){
      await growthHome(day,answer.home.run,answer.home.batch,null);
      growthScheduleNextPoll();
      return;
    }
    if(!Number.isSafeInteger(answer.job?.id)){
      if(answer.thread_withheld){
        const detail=answer.thread_withheld.detail||{};
        growthPollNote("next_thread_withheld",{
          reason:answer.thread_withheld.reason||null,
          lane:detail.lane||null,
          job_id:Number.isSafeInteger(detail.job_id)?detail.job_id:null,
          state:detail.state||null,
          hold_until:detail.hold_until||null
        });
      }else growthPollNote("next_empty");
      return;
    }
    const candidate=day+":"+answer.job.id;
    if(chromeGrowthJobs.has(candidate))return;
    permit=candidate;chromeGrowthJobs.add(permit);
    growthPollNote("dispatch",{id:answer.job.id,phase:answer.job.phase});
    const dispatched=await chromeGrowthCommand({day,id:answer.job.id,phase:answer.job.phase,command:"dispatch"},null);
    growthPollNote("dispatch_result",{id:answer.job.id,phase:answer.job.phase,status:dispatched?.status||null});
    growthScheduleNextPoll();
  }catch(error){
    growthPollNote("error",{message:String(error?.message||error).slice(0,180),
      status:Number.isFinite(error?.status)?error.status:null});
    throw error;
  }finally{
    if(permit)chromeGrowthJobs.delete(permit);
    chromeGrowthJobs.delete(lock);
  }
}

async function growthHome(day,run,batch,job){
  const key=growthHomePrefix+day+":"+run+(batch===1?"":":"+batch);
  const url="https://x.com/home";
  const save=()=>chrome.storage.session.set({[key]:job});
  let open=false;
  if(!job){
    const window=await chrome.windows.getLastFocused({windowTypes:["normal"]});
    if(window?.type!=="normal"||window.incognito||!Number.isSafeInteger(window.id)||reloading)return;
    const packet=await growthCall(day,"home_claim",{run,batch});
    if(packet.status!=="home_claimed"||packet.run!==run||packet.batch!==batch||packet.source_url!==url||
      packet.account!=="@ymtuanlive"||!(/^[a-f0-9]{48}$/.test(packet.lease)))return;
    job={root:{url,tab:null},readers:{},windowId:null,readerWindow:true,
      lease:packet.lease,deadline:Date.now()+600000,openingAt:Date.now(),openingTrace:[],homeDocumentProtocol:1,readerKey:key,
      requestPacing:await YangmaoXRequestPacer.config(),pacingTrace:[]};
    open=true;
    await save();
  }
  const core={run,lease:job.lease};
  const terminal=async status=>{
    job.terminal=status;await save();
    await growthCleanup(job,save,key);
  };
  const finish=async reason=>{
    const observed=rememberGrowthStop(job,reason);
    job.requestIssues=growthRequestIssues(job);
    job.finish=reason;await save();
    const result=await growthCall(day,"home_finish",{...core,batch,reason,stop_evidence:observed,
      request_issues:job.requestIssues,pacing:{config:job.requestPacing||YangmaoXRequestPacer.defaults,events:job.pacingTrace||[]},...(job.openingTrace?.length?{opening:job.openingTrace}:{})});
    if(result.status!=="observing")await terminal(result.status);
  };
  const before=async()=>{
    const current=await growthCall(day,"home_check",{...core,batch});
    if(growthSyncTiming(job,current.receipt?.parameters))await save();
    if(current.dispatch==="terminal"){await terminal(current.status);return null;}
    const stop=growthNetworkStop(job);
    if(stop||current.dispatch){await finish(stop||current.dispatch);return null;}
    return current;
  };
  if(job.finish){
    const current=await before();
    if(current)await finish(job.finish);
    return;
  }
  if(open){
    let opening;
    try {
      opening=await growthTab(job,job.root,url,save,before);
    }
    catch(error) {
      if(job.terminal)return;
      recordHomeOpening(job,"opening_failed",job.root.tab?await chrome.tabs.get(job.root.tab).catch(()=>null):null);
      if(!job.root.tab||!job.root.navRequested){await finish("browser_tab_error");return;}
    }
    if(opening){await finish(opening);return;}
  }
  if(job.terminal)return;
  if(!job.root.tab){await finish("original_tab_unconfirmed");return;}
  const args={origin:"https://x.com",account:"@ymtuanlive",mode:"home",path:"/home"};
  const initial=await before();
  if(!initial)return;
  let seen=initial.receipt?.viewports||0;
  // item 244 DOM 滚动路径退役（CTO msg_8816041706e0 捆绑批次）：scroll advance 循环、
  // DOM roots 扫描注入与 roots 上报字段整体退役。hidden 标签下滚动分页已被测产数据
  // 双重证明物理不可能（hidden 探针 30 轮 scrollHeight 钉死+54/54 批 entries_total
  // 恒 37），供给全量由 shadow 水合捕获接管。批次新形状：探针确认 home 态一次、
  // drain shadow 一次、viewport=1/roots=[] 单次上报即收口——水合内容是标签本次加载
  // 的静态面，重复 drain 只产重复样本。水合失败处置按站长 2026-12-12 升级裁定
  // （CEO msg_a4e56cb572bb）：渲染不出来就刷新页面重试，一次加载失败判死的形状
  // 永久不许——每次加载 complete 后给可配置水合宽限（默认 30 秒，页面水合判定以
  // DOM 出帖为准而非时序猜测），complete 迟迟不到也有加载帽（默认 45 秒）兜底；
  // 超时自动 reload 重来，重试次数可配置（默认 3 次），全部用尽才按技术死亡落账
  // 并附页面可见文本证据。服务端 roots 处理路径不动，空 roots 在其既有校验域内。
  while(Date.now()<job.deadline){
    const current=await before();
    if(!current)return;
    seen=current.receipt?.viewports||0;
    if(seen>=1){await finish("observation_window_elapsed");return;}
    if(!job.homeRetryCfg){job.homeRetryCfg=growthHomeRetryConfig(current.receipt);await save();}
    const result=await growthProbe(job,job.root,{...args,homeMayRebind:seen===0});
    if(result.document){
      if(job.root.document&&job.root.document!==result.document){await finish("wrong_page");return;}
      job.root.document=result.document;job.root.seenUrl=result.seenUrl;
      if(result.status==="home"){job.root.homeFeed=result.selected_feed||null;if(Array.isArray(result.roots))job.homeRoots=result.roots;}
    }
    const stop=growthNetworkStop(job)||(growthStops.has(result.status)?result.status:null);
    if(stop){await finish(stop);return;}
    if(result.status==="account_mismatch"){await finish("wrong_account");return;}
    if(result.status!=="home"||!job.root.document){
      if(!growthSettling.has(result.status)){await finish(result.status==="browser_tab_error"?"browser_tab_error":"wrong_page");return;}
      // 水合宽限计时：complete 后的时间用 hydration_grace 宽限计，complete 迟迟
      // 不到（慢加载/挂起）用 load_cap 计。complete 时刻只记一次——SPA 自己重取
      // 资源导致的 status 反复不重置宽限起点，否则宽限永远用不完。
      if(!job.homeAttemptStartedAt){job.homeAttemptStartedAt=Date.now();await save();}
      const settleTab=await chrome.tabs.get(job.root.tab).catch(()=>null);
      if(settleTab&&settleTab.status==="complete"&&!settleTab.pendingUrl&&!job.homeLoadCompletedAt){
        job.homeLoadCompletedAt=Date.now();await save();
      }
      const settleBudget=job.homeLoadCompletedAt?job.homeRetryCfg.graceMs:job.homeRetryCfg.loadCapMs;
      const settleSince=job.homeLoadCompletedAt||job.homeAttemptStartedAt;
      if(!seen&&!reloading&&Date.now()-settleSince>=settleBudget){
        // 重试用尽终态统一 loading（水合超时）：account_unconfirmed 是慢水合期对
        // 正常页的误报形状（batch31 实证：页面已完整水合仍误报），不许作为判死理由
        // 落账——宁可批批超时重试也不许把正常页面判死（CEO msg_0de5ac2c3361 授权口径）。
        const deathStatus="loading";
        if((job.homeHydrationRefreshes||0)>=job.homeRetryCfg.retries){
          // 重试全部用尽才判死，且必须带页面可见文本证据（站长两令合并口径）。
          // 12-20 重建：census（testid-free 结构普查+identity 现场）并入事件
          // detail——死亡取证不再依赖可能已瞎掉的 testid 探针。
          const deathCensus=await growthHomeDeathEvidence(job,deathStatus);
          recordHomeOpening(job,"hydration_retries_exhausted",settleTab,"none",
            {refreshes:job.homeHydrationRefreshes,grace_ms:job.homeRetryCfg.graceMs,census:deathCensus});
          await finish(deathStatus);
          return;
        }
        job.homeHydrationRefreshes=(job.homeHydrationRefreshes||0)+1;
        recordHomeOpening(job,"hydration_refresh",settleTab,"none",
          {refresh:job.homeHydrationRefreshes,of:job.homeRetryCfg.retries+1,
            timed_out:job.homeLoadCompletedAt?"hydration_grace":"load_cap"});
        job.homeAttemptStartedAt=Date.now();
        job.homeLoadCompletedAt=0;
        job.lastState=null;
        await save();
        // 冻结 tab 上 reload 同样不产帧——先激活再刷新（同一冻结机制，见导航处注释）。
        await chrome.tabs.update(job.root.tab,{active:true}).catch(()=>{});
        await chrome.tabs.reload(job.root.tab).catch(()=>{});
        continue;
      }
      job.lastState=result.status;await save();await waiting(400);continue;
    }
    // 单次 drain+单次上报：roots 恒为空数组（DOM 扫描注入已退役，服务端 roots
    // 处理路径不动、空数组在其既有校验域内），viewport 恒为 1。上报成功后批次
    // 立即收口，不再滚动、不再等待观察窗——批次节奏由服务端既有下游消费
    // 条件（busy/间隔）控制，与退役前生产实测节奏同形。
    if(!job.homeReadDispatched){job.homeReadDispatched=true;await save();}
    // 12-23 SSR 兜底（item 518）：drain 拿不到水合批次时（12-20 起 XHR 停发，
    // 恒空），从 SSR HTML 内嵌载荷取整条首页时间线。drain 有货时 SSR 不跑——
    // XHR 捕获恢复即回到原通路，两条供给线不重复入库（服务端 source_used 幂等
    // 也兜住）。跨批已见 post ID 累计在 job.homeSsrSeen，随 job 持久化。
    let shadow=await drainGrowthHomeShadow(job,job.root.tab);
    if(!shadow){
      const seenIds=Array.isArray(job.homeSsrSeen)?job.homeSsrSeen:[];
      const ssr=await fetchGrowthHomeSsrBatch(job,job.root.tab,seenIds);
      if(ssr){
        shadow=ssr;
        // 累计本批新交付的 post ID 供跨批去重；容量有界（3000），超出淘汰最旧一半。
        const batch=ssr.batches[0];
        if(batch&&Array.isArray(batch.candidates)){
          const fresh=batch.candidates.map(c=>{
            const m=String(c&&c.url||"").match(/\/status\/(\d{1,25})/);
            return m?m[1]:null;
          }).filter(Boolean);
          const merged=[...seenIds];
          for(const id of fresh){if(!merged.includes(id))merged.push(id);}
          if(merged.length>3000)merged.splice(0,merged.length-1500);
          job.homeSsrSeen=merged;
          await save();
        }
      }
    }
    const roots=Array.isArray(job.homeRoots)?job.homeRoots.slice(0,60):[];
    const report=await growthCall(day,"home_scan",{...core,viewport:1,roots,shadow});
    seen=report.viewports;
    await finish("observation_window_elapsed");return;
  }
  await finish(growthReadAffected(job,job.root)?"subrequest_limited":
    seen>0?"observation_window_elapsed":"loading");
}
