// 关系车道激活纪律常量（12-20 hydration 修复）：
// 控件探测相位失焦重激活上限——与 background-sw-r78.js 的 FOCUS_REACTIVATE_MAX 同值，
// 依据=实测水合渲染在激活后 1-3 次内完成，超过 3 次仍零渲染判定为真死。
const RELATIONSHIP_FOCUS_REACTIVATE_MAX = 3;
// 让本机 20 秒写请求先返回确定结果。页面凭证和单次操作许可仍各自到期。
const RELATIONSHIP_REPLY_MS = 23000;

const followJobs = new Set();
let followDispatchBusy=false;
let followReadbackBusy=false;
const followTabLane="x-follow";
const managedTemporary=e=>e?.managed==="tabfix-r48"||e?.managed==="tabfix-r49";

function followOperation(e){
  const path=e?.endpoint;
  if(typeof path!=="string")return null;
  if(/^\/(?:i\/api\/)?1\.1\/friendships\/create\.json$/.test(path))return "FriendshipsCreate";
  if(/^\/(?:i\/api\/)?1\.1\/friendships\/destroy\.json$/.test(path))return "FriendshipsDestroy";
  return /^\/(?:i\/api\/)?graphql\/[A-Za-z0-9_-]+\/([A-Za-z][A-Za-z0-9_]{0,63})$/.exec(path)?.[1]||null;
}

function followRequestEvidence(e){
  return {http_status:e.http_status,operation:followOperation(e),network:e.network};
}

function followLimited(tabId,kind){
  const ops=kind==="write"?["CreateFriendship","FriendshipsCreate"]:["UserByScreenName","UserByRestId"];
  return !!stops.get(tabId)?.narrow?.some(e=>ops.includes(followOperation(e)));
}

function followStopSeen(tabId,seen){
  const primary=stops.get(tabId);
  const reason=primary?.reason||seen?.stop;
  if(!reason)return null;
  return {reason,stop_evidence:{...(primary?.reason?followRequestEvidence(primary):{}),
    ...(seen?.stop===reason&&seen.stop_notice?{visible_notice:seen.stop_notice}:{})}};
}

function followTabHandle(caseKey,binding,lane=followTabLane){
  return {caseKey,key:(lane===followTabLane?"ym_follow:":"ym_unfollow:")+caseKey,lane,binding,ledger:globalThis.YangmaoTabLedger,referenced:false};
}

function followProfileRoute(value){
  try{
    const url=new URL(value);
    return url.origin==="https://x.com"&&!url.username&&!url.password&&!url.search&&!url.hash&&
      /^\/[A-Za-z0-9_]{1,15}\/?$/.test(url.pathname)?
      url.origin+url.pathname.replace(/\/$/,"").toLowerCase():null;
  }catch{return null;}
}

function sameFollowTab(h,check){
  const {binding:b}=h;
  const e=check?.entry;
  return check?.mine===true&&e.lane===h.lane&&e.key===h.caseKey&&
    e.window_id===b.window_id&&followProfileRoute(e.url)===b.profile_url&&
    e.opened_at===b.ledger_opened_at&&e.document_id===(b.document_id||null);
}

async function followOpeningReservation(h,tab,context){
  const b=h.binding;
  if(!b?.ledger_opened_at||!tab||tab.id!==b.tab_id||tab.incognito||tab.windowId!==b.window_id||
     b.profile_url!==context.profile_url||context.status==="reconciliation_only"||context.action?.before)return false;
  const check=await h.ledger?.verifyMine(tab.id).catch(()=>null);
  const entry=check?.entry;
  if(!check?.mine||entry.lane!==h.lane||entry.key!==h.caseKey||entry.window_id!==b.window_id||
     entry.opened_at!==b.ledger_opened_at)return false;
  if(managedTemporary(entry)){
    if(entry.phase==="starting")
      return !b.navigationIssued&&!b.document_id&&!entry.document_id;
    if(entry.phase==="navigating")
      return !b.document_id&&!entry.document_id&&entry.pending_url===context.profile_url&&
        !tab.pendingUrl&&followProfileRoute(tab.url)===context.profile_url;
    return false;
  }
  if(!b.navigationIssued||b.navigationConflict||b.document_id||entry.document_id||tab.pendingUrl||
     followProfileRoute(entry.url)!==b.profile_url)return false;
  return true;
}

async function saveFollowTab(h){
  await chrome.storage.session.set({[h.key]:h.binding});
}

// ===== 12-21 车道分窗（站长裁决：每车道一窗口/context，恢复 12-13 铁律）=====
// relationshipLaneWindowGeometry 是 x-list-transport.js laneWindowGeometry 的 fork——
// 几何算法复制进本文件自用（统一重构归后续批次），今晚不动 x-list-transport 一个字节。
// 槽位注册表：槽位号索引进角点候选池（副屏四角在前、主屏四角在后，与 x-list
// 同序）。实读：x-list 只占 slot 0（laneWindowGeometry 仅被 slot=0 调一次），
// growth 车道不走槽位几何（windows.create 默认落位不传 left/top/width/height）。
// x-follow/x-unfollow 各占独立确定性槽位，互不重叠也不撞 x-list slot0——
// 同窗即同病，故两 lane 必须分窗。
const RELATIONSHIP_LANE_WINDOW_SLOTS={"x-follow":1,"x-unfollow":2,"x-following-scan":3};
const RELATIONSHIP_LANE_MARK="#ym-lane-";

async function relationshipLaneWindowGeometry(slot) {
  // fork 自 x-list-transport.js laneWindowGeometry（逐字复制，统一重构归后续批次）。
  // 2026-12-12 修正：槽位落点必须真实落在某块显示器内，不能用包围盒
  // 并集的极值角——本机显示器是 L 形布局（主屏 0,0-3440,1440 + 副屏
  // 653,1440-2573,2520），并集右下角 (3416,2456) 在物理上不存在于
  // 任何显示器，chrome.windows.create 按「50% within visible screen
  // space」校验拒收（shadow job4/5/6 三连失败实证）。新规则：逐显示器
  // 枚举四角候选，窗口中心必须落在该显示器矩形内才可用；首槽优先用
  // 副屏（用户主屏焦点暴露面最小），全部失败退主屏右下。
  const width = 800, height = 600;
  function cornerCandidates(d, vw, vh) {
    const { left, top } = d.bounds, w = d.bounds.width, h = d.bounds.height;
    return [
      { left: left + w - vw - 24, top: top + h - vh - 64, screen: d },
      { left: left + w - vw - 24, top: top + 24, screen: d },
      { left: left + 24, top: top + h - vh - 64, screen: d },
      { left: left + 24, top: top + 24, screen: d },
    ].filter(c => {
      const cx = c.left + vw / 2, cy = c.top + vh / 2;
      return cx >= left + 20 && cx <= left + w - 20 && cy >= top + 20 && cy <= top + h - 20;
    });
  }
  let displays = [];
  try {
    displays = await chrome.system.display.getInfo();
  } catch {} // 显示器枚举失败仅退化为默认几何池,窗口落点由创建后回读断言兜底,静默正确
  const pool = [];
  if (displays.length) {
    // 副屏优先（暴露面小），主屏兜底；显示器按是否主屏排序，副屏在前。
    const ordered = [...displays].sort((a, b) => (a.isPrimary ? 1 : 0) - (b.isPrimary ? 1 : 0));
    for (const d of ordered) for (const c of cornerCandidates(d, width, height)) pool.push(c);
  }
  if (!pool.length) {
    // 显示读数不可用时退 1920x1080 单屏四角——单屏必然矩形，极值角合法。
    const vw = 1920, vh = 1080;
    for (const c of [
      { left: vw - width - 24, top: vh - height - 64 },
      { left: vw - width - 24, top: 24 },
      { left: 24, top: vh - height - 64 },
      { left: 24, top: 24 },
    ]) pool.push(c);
  }
  const at = pool[slot % pool.length];
  return { left: Math.round(at.left), top: Math.round(at.top), width, height };
}

// find-or-create：先按锚台账标签找本 lane 已有窗（台账标签=窗口属主），找不到
// 才几何落位新建。永远不采纳 sender/他人窗口——谁发消息落谁窗正是本病灶。
async function relationshipLaneWindow(lane){
  const slot=RELATIONSHIP_LANE_WINDOW_SLOTS[lane];
  if(!Number.isSafeInteger(slot))return null;
  const sessionKey="ym_lane_window:"+lane;
  const stored=(await chrome.storage.session.get(sessionKey))[sessionKey];
  if(Number.isSafeInteger(stored?.anchor_tab_id)){
    const anchor=await chrome.tabs.get(stored.anchor_tab_id).catch(()=>null);
    if(anchor&&!anchor.incognito&&Number.isSafeInteger(anchor.windowId)){
      const win=await chrome.windows.get(anchor.windowId).catch(()=>null);
      if(win&&!win.incognito&&win.type==="normal")return win.id;
    }
  }
  // 会话绑定失效时按锚标记扫窗兜底（SW 空闲回收/会话边界自愈）。
  const wins=await chrome.windows.getAll({windowTypes:["normal"]}).catch(()=>[]);
  for(const w of wins||[]){
    if(w.incognito||!Number.isSafeInteger(w.id)||w.id<0)continue;
    const tabs=await chrome.tabs.query({windowId:w.id}).catch(()=>[]);
    if((tabs||[]).some(t=>typeof t?.url==="string"&&t.url.includes(RELATIONSHIP_LANE_MARK+lane)))return w.id;
  }
  const geo=await relationshipLaneWindowGeometry(slot);
  const base=(typeof WORKBENCH==="string"&&WORKBENCH)||"http://127.0.0.1:8774/browser-extension";
  const url=base+"/reader-blank"+RELATIONSHIP_LANE_MARK+lane+"-"+crypto.randomUUID();
  const win=await chrome.windows.create({type:"normal",url,focused:false,incognito:false,
    left:geo.left,top:geo.top,width:geo.width,height:geo.height}).catch(()=>null);
  if(!win||win.incognito||!Number.isSafeInteger(win.id)||win.id<0)return null;
  // 创建后回读：锚标签须确实落在新窗（短轮询等 tab 注册），否则视为失败不复用。
  let anchor=null;
  for(let i=0;i<15&&!anchor;i++){
    const tabs=await chrome.tabs.query({windowId:win.id}).catch(()=>[]);
    anchor=(tabs||[]).find(t=>typeof t?.url==="string"&&t.url.includes(RELATIONSHIP_LANE_MARK+lane))||null;
    if(!anchor)await new Promise(r=>setTimeout(r,100));
  }
  if(!anchor||!Number.isSafeInteger(anchor.id))return null;
  await chrome.storage.session.set({[sessionKey]:{anchor_tab_id:anchor.id,window_id:win.id}}).catch(()=>{});
  // 锚标签登记进台账：本 lane 窗口属主=本 lane 台账标签（审计可见；
  // recoverTemporary orphan 清扫前缀 ym-<lane>- 不匹配 ym-lane- 不误伤）。
  // retention 必须用 continuation：evidence 会被 sweepEvidenceOrphans 按
  // x-follow/x-unfollow 车道收割（锚是窗的永久居民，收了窗就没了）；
  // in_progress 会被 sweepZombieInProgress 在启用后按无引用超龄收割；
  // continuation 是两收割器都显式排除的人工处置面，确定性不自动收。
  try{await globalThis.YangmaoTabLedger?.open(anchor.id,{lane,key:"window-anchor",url:anchor.url,
    windowId:win.id,retention:"continuation",reason:"lane_window_anchor"});}catch(_){}
  return win.id;
}

async function openFollowTab(caseKey,windowId,profileUrl,lane=followTabLane){
  const ledger=globalThis.YangmaoTabLedger;
  if(!ledger)throw Error("关注标签台账不可用");
  const sessionKey=(lane===followTabLane?"ym_follow:":"ym_unfollow:")+caseKey;
  const reservation=await ledger.reserveTemporary({lane,key:caseKey,windowId,sessionKey});
  let tab=null,attached=null;
  try{
    tab=await chrome.tabs.create({windowId,active:false,url:reservation.url});
    if(!tab||tab.incognito||tab.windowId!==windowId||!Number.isSafeInteger(tab.id))
      throw Error("未能确认本单新标签归属");
    for(let i=0;i<8&&!attached?.ok;i++){
      attached=await ledger.attachTemporary(reservation.token,tab,{windowId});
      if(attached?.ok)break;
      await waiting(100);
      tab=await chrome.tabs.get(tab.id).catch(()=>null);
      if(!tab)break;
    }
    if(!attached?.ok)throw Error("未能确认本单新标签归属");
    let ready=false;
    for(let i=0;i<20;i++){
      const live=await chrome.tabs.get(tab.id).catch(()=>null);
      if(live&&live.url===reservation.url&&!live.pendingUrl&&live.status==="complete"){tab=live;ready=true;break;}
      await waiting(100);
    }
    if(!ready)throw Error("新标签起始页未就绪");
    const h=followTabHandle(caseKey,{tab_id:tab.id,window_id:windowId,profile_url:profileUrl,document_id:null,
      ledger_opened_at:attached.entry.opened_at,managed:true},lane);
    await ledger.use(tab.id);
    h.referenced=true;
    h.blankReady=true;
    await saveFollowTab(h);
    return h;
  }catch(error){
    if(tab?.id&&attached?.ok){
      await ledger.release(tab.id).catch(()=>{});
      await ledger.cleanupTemporary(tab.id,{expectedLane:lane,expectedKey:caseKey,confirmedGone:true}).catch(()=>{});
    }else await ledger.abandonTemporary(reservation.token,{createdTabId:tab?.id}).catch(()=>{});
    await chrome.storage.session.remove(sessionKey).catch(()=>{});
    throw error;
  }
}

async function followStartReady(h){
  const b=h.binding;
  if(!b?.ledger_opened_at||b.document_id)return null;
  const check=await h.ledger.verifyMine(b.tab_id).catch(()=>null);
  const entry=check?.entry;
  if(!check?.mine||entry.lane!==h.lane||entry.key!==h.caseKey||entry.window_id!==b.window_id||
     entry.opened_at!==b.ledger_opened_at||entry.operator_seen)return null;
  if(managedTemporary(entry)){
    if(entry.phase!=="starting"||entry.document_id||check.tab.pendingUrl||
       check.tab.url!==entry.url||check.tab.status!=="complete")return null;
    return check;
  }
  if(entry.document_id||!["about:blank",""].includes(check.tab.url||""))return null;
  return check;
}

function relationshipEditorOpen(){
  return [...document.querySelectorAll('[contenteditable="true"],textarea')].some(e=>
    e.getClientRects().length && !e.closest('[hidden],[inert],[aria-hidden="true"]') &&
    (e.matches(':focus')||e.closest('[role="dialog"],[data-testid^="tweetTextarea_"],[data-testid="tweetForm"]') &&
     (e.closest('[role="dialog"]')||e.innerText?.trim()||e.value?.trim()||e.querySelector('img'))));
}

async function relationshipEditorBusy(windowId){
  const [tab]=await chrome.tabs.query({windowId,active:true}).catch(()=>[]);
  if(!tab)return true;
  if([tab.url,tab.pendingUrl].some(x=>/^https:\/\/x\.com\/(compose|i\/articles)([/?#]|$)/i.test(x||"")))return true;
  if(!/^https:\/\/x\.com\//i.test(tab.url||""))return false;
  const [probe]=await chrome.scripting.executeScript({target:{tabId:tab.id},func:relationshipEditorOpen}).catch(()=>[]);
  return probe?.result!==false;
}

async function navigateFollowTab(h,waitMs){
  const {binding:b,ledger}=h;
  if(!h.blankReady||b.document_id)return;
  h.blankReady=false;
  const tabId=b.tab_id,url=b.profile_url;
  let dispatched=false,lost=false;
  const track=(id,change,tab)=>{
    if(id!==tabId||lost)return;
    if(tab.incognito||tab.windowId!==b.window_id||(!dispatched&&(change.url||change.status==="loading"))||
       (tab.pendingUrl&&followProfileRoute(tab.pendingUrl)!==url)||
       (change.url&&followProfileRoute(change.url)!==url)){
      lost=true;
      b.navigationConflict=true;
    }
  };
  chrome.tabs.onUpdated.addListener(track);
  try{
    const before=await followStartReady(h);
    if(lost||!before)return;
    const pacing=await YangmaoXRequestPacer.consume("follow_profile_navigation",h.requestPacing,{profile:url});
    if(!pacing||lost||stops.get(tabId)?.reason||!await followStartReady(h))return;
    if(managedTemporary(before.entry)){
      if(!await ledger.beginTemporaryNavigation(tabId,url,{expectedLane:h.lane,expectedKey:h.caseKey}))return;
    }else await ledger.annotate(tabId,{url});
    if(lost)return;
    b.navigationIssued=true;
    await saveFollowTab(h);
    if(lost||stops.get(tabId)?.reason)return;
    // 后台冷导航渲染冻结根治（12-13 CEO 对照实验：25 单后台导航全灭于
    // account_unconfirmed，3 单人工激活全越过死点；扫描线 r34 同法实证）：
    // 导航前激活工作标签保证水合，结案时归还用户原前台标签。
    if(b.foreground_tab_id==null){
      const [foreground]=await chrome.tabs.query({windowId:b.window_id,active:true}).catch(()=>[]);
      if(foreground&&foreground.id!==tabId&&!foreground.incognito)b.foreground_tab_id=foreground.id;
    }
    if(!await relationshipEditorBusy(b.window_id)){
      const cancel=ledger.noteSelfActivation?.(tabId,b.window_id,1500);
      try{await chrome.tabs.update(tabId,{active:true});}
      catch{cancel?.();}
    }
    if(lost||stops.get(tabId)?.reason)return;
    dispatched=true;
    await chrome.tabs.update(tabId,{url});
    const until=Date.now()+waitMs;
    while(!lost&&Date.now()<until){
      if(stops.get(tabId)?.reason)return;
      const tab=await chrome.tabs.get(tabId);
      if(!tab.pendingUrl&&followProfileRoute(tab.url)===url)return;
      await waiting(400);
    }
  }finally{
    chrome.tabs.onUpdated.removeListener(track);
    if(b.navigationConflict)await saveFollowTab(h);
  }
}

async function loadFollowTab(caseKey,windowId,context,lane=followTabLane,automatic=false){
  const h=followTabHandle(caseKey,null,lane);
  h.binding=(await chrome.storage.session.get(h.key))[h.key];
  if(automatic&&h.binding&&h.binding.managed!==true){
    await chrome.storage.session.remove(h.key).catch(()=>{});
    h.binding=null;
  }
  if(!h.binding){
    const existing=automatic?null:await h.ledger?.reusable(h.lane,caseKey);
    if(existing&&followProfileRoute(existing.entry.url)===context.profile_url&&typeof existing.entry.document_id==="string")
      h.binding={tab_id:existing.tabId,window_id:existing.entry.window_id,profile_url:context.profile_url,
        document_id:existing.entry.document_id,ledger_opened_at:existing.entry.opened_at,
        ...(managedTemporary(existing.entry)?{managed:true}:{})};
    else if(context.status==="reconciliation_only"&&Number.isSafeInteger(context.action?.before?.browser?.tab_id)&&
        typeof context.action.before.browser.document_id==="string")
      h.binding={tab_id:context.action.before.browser.tab_id,document_id:context.action.before.browser.document_id};
    if(h.binding)await saveFollowTab(h);
  }
  if(!h.binding)return null;
  const tab=await chrome.tabs.get(h.binding.tab_id).catch(()=>null);
  // 12-21 分窗：标签身份以台账为准、窗口是偶发属性——按 tab_id 全局找不限窗，
  // 既存绑定不迁移不打扰用户；窗口归属由 lane 自有窗在创建新标签时保证。
  if(!tab||tab.incognito){h.blocked="tab_gone";return h;}
  h.tab=tab;
  const check=await h.ledger?.verifyMine(tab.id);
  if(h.binding.ledger_opened_at){
    if(!sameFollowTab(h,check)&&!await followOpeningReservation(h,tab,context)){
      h.blocked=check?.mine?"owner_changed":check?.reason||"ownership_unconfirmed";return h;
    }
    if(h.binding.profile_url!==context.profile_url||tab.pendingUrl){
      h.blocked="navigation_in_flight";return h;
    }
    await h.ledger.use(tab.id);
    h.referenced=true;
  }else{
    // Legacy session records can still serve the exact readback, but do not
    // prove this module created the tab or allow it to be closed.
    if(check?.mine){h.blocked="ownership_unconfirmed";return h;}
    const prior=context.action?.before?.browser;
    if(context.status==="reconciliation_only"&&prior){
      if(prior.tab_id!==tab.id||typeof prior.document_id!=="string"){
        h.blocked="original_document_unconfirmed";return h;
      }
      h.binding.document_id=prior.document_id;
    }
  }
  return h;
}

async function observeFollowTab(h,context,captureAccountControls=false){
  const b=h.binding;
  const tab=await chrome.tabs.get(b.tab_id).catch(()=>null);
  if(!tab||tab.incognito||b.window_id!=null&&tab.windowId!==b.window_id)
    return {result:{status:"tab_ownership_unconfirmed"}};
  if(tab.pendingUrl||tab.url==="about:blank"||!tab.url)return {result:{status:"loading"}};
  if(!tab.url.startsWith("https://x.com/"))return {result:{status:"wrong_page"}};
  const owned=await h.ledger.verifyMine(tab.id).catch(()=>null);
  const managed=managedTemporary(owned?.entry);
  if(b.ledger_opened_at&&b.document_id&&!sameFollowTab(h,await h.ledger.verifyMine(tab.id)))
    return {result:{status:followProfileRoute(tab.url)===context.profile_url?"document_unconfirmed":"wrong_page"}};
  // 交互期控件探测激活纪律（12-20 hydration 修复，CEO msg_cce40aefa26b）：
  // 控件持续不可见且 tab 失焦时有界重激活——未激活标签页的渲染管线被冻结，
  // executeScript 注入的 relationFollowRead 读到的是未水合 DOM（control_unconfirmed 假死）。
  // 判死必须是「激活后重探仍零渲染」的结论，与 identity 相位同一套终审语义。
  if(!tab.active&&Number.isSafeInteger(b.window_id)){
    const reactivations=b.focus_reactivations||0;
    if(reactivations<RELATIONSHIP_FOCUS_REACTIVATE_MAX){
      b.focus_reactivations=reactivations+1;
      const cancel=h.ledger?.noteSelfActivation?.(tab.id,b.window_id,1500);
      try{await chrome.tabs.update(tab.id,{active:true});}
      catch{cancel?.();}
      // 激活后给渲染管线一个水合窗口，再进探测循环
      await waiting(800);
      await saveFollowTab(h);
    }
  }
  const target=b.document_id?{tabId:tab.id,documentIds:[b.document_id]}:{tabId:tab.id,frameIds:[0]};
  // relationFollowReadAuto：eval 通道死时自动补 func 直引 proof（12-21 修复）。
  const {entry}=await relationFollowReadAuto(tab.id,target,[context,null,null,captureAccountControls],tab.url);
  if(entry?.frameId!==0||typeof entry.documentId!=="string")return {result:{status:"document_unconfirmed"}};
  const result=entry.result;
  // hydration 激活遥测(12-20 CEO msg_0e8c99da2f2a):
  // 纯遥测补丁,不改激活/判死行为语义。重激活计数进 receipt。
  const activationTelemetry={focus_reactivations:b.focus_reactivations||0};
  if(result?.stop||result?.status!=="observed")return {result,activation:activationTelemetry};
  if(b.ledger_opened_at&&!b.document_id){
    if(!await followOpeningReservation(h,tab,context))return {result:{status:"document_unconfirmed"}};
    const [current]=await chrome.scripting.executeScript({target:{tabId:tab.id,frameIds:[0]},injectImmediately:true,
      func:url=>window===window.top&&location.href===url,args:[tab.url]}).catch(()=>[]);
    const live=await chrome.tabs.get(tab.id).catch(()=>null);
    if(current?.frameId!==0||current.documentId!==entry.documentId||current.result!==true||
       live?.url!==tab.url||!await followOpeningReservation(h,live,context))
      return {result:{status:"document_unconfirmed"}};
    if(managed){
      if(!await h.ledger.settleTemporary(tab.id,{url:tab.url,documentId:entry.documentId},
        {expectedLane:h.lane,expectedKey:h.caseKey}))
        return {result:{status:"document_unconfirmed"}};
    }else await h.ledger.annotate(tab.id,{url:tab.url,document_id:entry.documentId});
    b.document_id=entry.documentId;
    await saveFollowTab(h);
  }
  if(b.document_id&&b.document_id!==entry.documentId)return {result:{status:"document_unconfirmed"},activation:activationTelemetry};
  return {tab,entry,result,activation:activationTelemetry};
}

async function finishFollowTab(h,close,reason){
  if(!h)return null;
  const b=h.binding;
  const tabId=b.tab_id;
  if(reason!=="awaiting_operation"&&!h.blocked)close=true;
  // 结案归还用户前台（站主 12-06 资源铁律配套：不得打断用户正在前台操作的标签）。
  // 仅在结案（close）路径执行；工作标签若已不是活动页（用户自己切走了）不抢回。
  // 顺序:先激活原标签再关工作标签,避免 Chrome 默认激活邻位造成二次跳闪。
  const restoreForeground=async()=>{
    if(!close||!Number.isSafeInteger(b.foreground_tab_id))return;
    try{
      const live=await chrome.tabs.get(tabId).catch(()=>null);
      if(!live||live.active!==true)return;
      const fg=await chrome.tabs.get(b.foreground_tab_id).catch(()=>null);
      if(!fg||fg.incognito||fg.windowId!==b.window_id||fg.active)return;
      // Another task may still own the page we are returning to.
      const cancel=h.ledger?.noteSelfActivation?.(fg.id,b.window_id,1500);
      try{await chrome.tabs.update(fg.id,{active:true});}
      catch{cancel?.();}
    }finally{ b.foreground_tab_id=null; }
  };
  await restoreForeground();
  if(h.referenced){
    await h.ledger.release(tabId);
    h.referenced=false;
  }
  const record=async status=>{
    b.cleanup={status,reason,at:new Date().toISOString()};
    await saveFollowTab(h);
    return b.cleanup;
  };
  if(b.managed){
    if(close){
      let result=await h.ledger.finishAuto(tabId,{expectedLane:h.lane,expectedKey:h.caseKey,
        windowId:b.window_id,urls:[b.profile_url],reason}).catch(()=>({closed:false,reason:"close_unconfirmed"}));
      // 随用随关死标准修复（12-26 站长亲令）：finishAuto 严核验要求 URL 与登记值
      // 逐字符一致，X SPA 水合归一化 URL（剥查询/改写法）后正常结案的工作标签
      // 核验失败、旧逻辑直接记 close_unconfirmed 永留。降级关闭的车道财产论证：
      // 关注/取关车道窗是扩展自建专用窗（relationshipLaneWindow），窗内标签在
      // 台账登记为本单 managed、未 pin、未入组、operator_seen 未置位（真人没碰
      // 过）、还在原窗、当前仍是 x.com 页或本车道占位页——即自动化财产。真人
      // 碰过（operator_seen）或跑出车道窗/非 x 页的一律坚决交还不碰。
      if(!result.closed&&["url_changed","navigation_changed","close_failed","tab_still_present"].includes(result.reason)){
        try{
          const live=await chrome.tabs.get(tabId).catch(()=>null);
          // 台账快照取 operator_seen/登记证据——audit 是全量读但只在失败路
          // 径偶发调用，代价可接受；entry 必须仍登记为本车道本单。
          const auditResult=await h.ledger.audit?.().catch(()=>null);
          const rows=Array.isArray(auditResult)?auditResult:auditResult?.rows;
          const row=(rows||[]).find(r=>r.tab_id===tabId);
          const registered=row&&row.lane===h.lane&&row.key===h.caseKey&&row.operator_seen!==true;
          const laneUrl=typeof live?.url==="string"&&
            (/^https:\/\/(x|twitter)\.com\//.test(live.url)||live.url.includes("/reader-blank#ym-"));
          const laneProperty=live&&!live.incognito&&!live.pinned&&!(live.groupId>=0)&&
            live.windowId===b.window_id&&laneUrl&&!live.discarded&&!live.pendingUrl;
          if(laneProperty&&registered&&b.managed===true){
            const removed=await chrome.tabs.remove(tabId).then(()=>true,()=>false);
            if(removed){
              await h.ledger.unregister(tabId).catch(()=>{});
              result={closed:true,reason:"lane_property_closed"};
            }
          }
        }catch(_){/* 降级关闭失败不反哺异常，原 result 不动 */}
      }
      await chrome.storage.session.remove(h.key).catch(()=>{});
      if(result.closed)stops.delete(tabId);
      b.cleanup={status:result.closed?"closed":result.released||result.reason==="ownership_changed"?"released":result.reason||"close_unconfirmed",
        reason,at:new Date().toISOString()};
      return b.cleanup;
    }
    if(h.blocked)return record(h.blocked);
    const state=await record("retained");
    await h.ledger.retain(tabId,reason,"continuation",{expectedLane:h.lane,expectedKey:h.caseKey}).catch(()=>{});
    return state;
  }
  if(h.blocked)return record(h.blocked);
  if(!b.ledger_opened_at)return close?record("legacy_ownership_unconfirmed"):null;
  const check=await h.ledger.verifyMine(tabId);
  if(!sameFollowTab(h,check))return record(check?.mine?"owner_changed":check?.reason||"ownership_unconfirmed");
  if(!close){
    const state=await record("retained");
    await h.ledger.retain(tabId,reason,"continuation");
    return state;
  }
  const closed=await h.ledger.closeOwned(tabId,{expectedLane:h.lane,expectedKey:h.caseKey}).catch(()=>null);
  if(closed?.closed!==true){
    const state=await record(closed?.reason||"close_unconfirmed");
    return state;
  }
  await chrome.storage.session.remove(h.key);
  stops.delete(tabId);
  return {status:"closed"};
}

async function relationFollowCall(message, action, extras = {}) {
  const token = await pairingToken();
  if (!token) throw Error("请先在原工作台配对当前 Chrome");
  const path = "/api/days/" + message.day + "/role-work/" + message.id + "/browser/relationship";
  const response = await fetch(ORIGIN + path, {method:"POST", cache:"no-store",signal:AbortSignal.timeout(RELATIONSHIP_REPLY_MS),
    headers:{"Content-Type":"application/json","X-YM-Extension-Pairing":token},
    body:JSON.stringify({actor:message.actor,action,...extras})});
  const result = await response.json();
  if (!response.ok) {
    const error=Error(result?.error || "关系单未受理");
    if(typeof result?.error==="string")error.workbenchStatus=response.status;
    throw error;
  }
  return result;
}

// 服务端 browser_evidence（FollowBrowserRead）契约是 deny_unknown_fields：
// 读回结果里的 account_controls 诊断快照绝不能随证据上行，否则请求在 extractor
// 层就被纯文本拒答（r36 回归实证：8 单 handler_interrupted）。诊断不丢——
// execution_trace 走另一条通道落库。所有上报体都必须经过这个收口点。
function browserEvidence(read,tabId,documentId){
  const {status,account_controls,...evidence}=read||{};
  return {...evidence,tab_id:tabId,document_id:documentId};
}

function relationFollowRead(expected,dispatch,night,captureAccountControls=false,identitySrc,identityProof) {
  const actual = e => e.isConnected && e.getClientRects().length &&
    !e.closest('[hidden],[inert],[aria-hidden="true"]') && getComputedStyle(e).visibility==="visible";
  const behind = ["confirmation","menu","submit"].includes(night?.stage);
  const visible = e => actual(e) || (behind && e.isConnected && e.getClientRects().length &&
    !e.closest('[hidden]') && getComputedStyle(e).visibility==="visible");
  const all = (root,selector) => [...root.querySelectorAll(selector)].filter(visible);
  const one = (root,selector) => { const found=all(root,selector); return found.length===1?found[0]:null; };
  const text = e => (e?.innerText||"").trim();
  const path=location.pathname.replace(/\/$/,"");
  if (location.origin!=="https://x.com") return {status:"wrong_page"};
  const alerts=[...document.querySelectorAll('[role="alert"],[role="dialog"] h1,[role="dialog"] h2,main h1,main h2')].filter(actual).map(text);
  if (/^\/(?:login|i\/flow\/login)(?:\/|$)/.test(path)||all(document,'input[autocomplete="current-password"]').length||
      alerts.some(s=>/^(?:sign in to x|log in to x|登录 x)[.!。]?$/i.test(s))) return {stop:"login"};
  if (/^\/account\/access(?:\/|$)/.test(path)||
      all(document,'iframe[src*="arkoselabs"],iframe[src*="hcaptcha.com"],iframe[src*="recaptcha"]').length||
      alerts.some(s=>/^(?:verify your identity|prove you are human|完成安全验证|验证你的身份)[.!。]?$/i.test(s)))
    return {stop:"challenge"};
  const rateNotice=alerts.find(s=>/^(?:rate limit exceeded|too many requests|请求过于频繁)[.!。]?$/i.test(s));
  if (rateNotice) return {stop:"rate_limit",stop_notice:rateNotice};
  const denied=alerts.find(s=>/^(?:access denied|forbidden|访问被拒绝)[.!。]?$/i.test(s));
  if (denied) return {stop:"forbidden",stop_notice:denied};
  if (path.toLowerCase()!=="/"+expected.target||location.search||location.hash) return {status:"wrong_page"};
  if (document.readyState==="loading") return {status:"loading"};
  // ===== 12-20 testid 灭绝重建（job44 census：全档案 data-testid=0）=====
  // 身份锚：identity-proof.js 单一事实源（SW importScripts 装载）。
  // 两条注入通道，优先级 identityProof（SW 侧 func 直引取回的 proof 对象）
  // > identitySrc（源码串页内 eval）。12-21 生产实证：页内 eval 被 CSP 拒
  // （x-list inspect_reads 全灭靠 func 兜底），eval 通道保留作降级路径与
  // harness 兼容，但报错必须显式记账不吞掉。proof==null 按
  // account_unconfirmed 处理，绝不放行点击。
  let identityFn=null,identityEvalError=null;
  try{
    if(typeof identitySrc==="string"&&identitySrc.length>100&&identitySrc.length<40000)
      identityFn=(0,eval)("("+identitySrc+")");
    else identityEvalError=identitySrc==null?"identity_src_absent":"identity_src_invalid";
  }catch(e){identityFn=null;identityEvalError=String(e&&e.message||e).slice(0,120);}
  const proof=identityProof||(()=>{try{return identityFn?identityFn(expected.account,location.href,behind?{behindDialog:true}:undefined):null;}catch{return null;}})();
  const probe={}; // 控件解析轨迹累积器——随 account_controls 走 execution_trace
  const handleToken="@"+expected.target;
  const handleRe=new RegExp("(?<![A-Za-z0-9_])"+handleToken+"(?![A-Za-z0-9_])","i");
  const feedSel='article,[role="article"],[data-testid="tweet"],[data-testid="UserCell"]';
  const dialogSel='[role="dialog"],[role="alertdialog"],dialog';
  const menuSel='[role="menu"],[role="listbox"]';
  const actionSel='button,[role="button"],a[role="link"]';
  const pageScope=all(document,'main,[role="main"]')[0]||document.body;
  const countsBase=("/"+expected.target).toLowerCase();
  const countsNeed=[countsBase+"/following",countsBase+"/followers",countsBase+"/verified_followers"];
  const ownText=el=>[text(el),el?.getAttribute?.("aria-label")||"",el?.value||""];
  const domCount=(root,q)=>{try{return root.querySelectorAll(q).length}catch{return -1}};
  // account_controls 快照沿用三修单语义：每条返回路径携带新鲜 DOM 现场，
  // 锚点再被拆时 execution_trace 直接看到 census 与控件解析轨迹。
  function accountControlsSnapshot(status) {
    const limited=n=>Math.min(32,n);
    return {
      status,document_visibility:document.visibilityState,
      identity_src:Boolean(identityFn),identity_eval_error:identityEvalError,
      identity_channel:identityProof?"scripting_func":(identityFn?"eval":null),
      identity_verdict:proof?.verdict||null,
      identity_hits:proof?.hits??null,identity_contradictions:proof?.contradictions??null,
      identity_dialogs:proof?.dialogs??null,identity_uncertain:Boolean(proof?.identity_uncertain),
      wrong_handle:proof?.wrong_handle||null,
      identity_signals:(proof?.evidence||[]).slice(0,8).map(e=>e.signal+":"+e.state),
      census:{testid:limited(domCount(document,'[data-testid]')),
        mains:limited(domCount(document,'main,[role="main"]')),
        articles:limited(domCount(document,'article,[role="article"]')),
        dialogs:limited(domCount(document,dialogSel)),
        menus:limited(domCount(document,menuSel)),
        anchors:limited(domCount(document,'a[href]')),
        buttons:limited(domCount(document,'button,[role="button"]'))},
      handle_cells:probe.handle_cells??-1,header_boxes:probe.header_boxes??-1,
      action_candidates:(probe.action_candidates||[]).slice(0,6),
      action_probe:(probe.action_probe||[]).slice(0,12),
      follow_button_scan:(probe.follow_button_scan||[]).slice(0,6),
      counts_links:(probe.counts_links||[]).slice(0,8),
      sheet_text_head:probe.sheet_text_head||null,
      menu_items:probe.menu_items??null,menu_clicked:Boolean(probe.menu_clicked),
      confirm_candidates:(probe.confirm_candidates||[]).slice(0,4),
      badge_label_hits:probe.badge_label_hits??null,protected_hits:probe.protected_hits??null,
      aria_busy_hits:probe.aria_busy_hits??null,uid_extracted:probe.uid_extracted??null,
      // legacy 键位保留（恒 0/false——testid 灭绝实证，供漂移对照）
      switcher_dom:0,switcher_visible:0,switcher_inert:0,
      profile_link_dom:0,profile_link_visible:0,profile_link_inert:0,
      switcher_text_present:false,switcher_accessible_label_present:false,
      named_avatars:0,avatar_labels:0,account_markers:0
    };
  }
  function accountFailure(status) {
    if(!captureAccountControls)return {status};
    return {status,account_controls:accountControlsSnapshot(status)};
  }
  const withControls=(result)=>{
    if(captureAccountControls)result.account_controls=accountControlsSnapshot(result.status);
    return result;
  };
  // 身份判定：proof.verdict wrong=任一矛盾→wrong_account。behind 相位
  // （confirmation/submit）确认弹层本身是预期 dialog——proof 的 dialog
  // 否决必然触发，身份判定降级为「≥2 独立命中且零矛盾」，弹层内容由下方
  // sheet 校验独立把关，绝不凭身份放行点击。
  const iHits=proof?proof.hits:0,iContra=proof?proof.contradictions:0,iDialogs=proof?proof.dialogs:0;
  const identityOk=iHits>=2&&iContra===0&&(behind||iDialogs===0);
  if(proof?.verdict==="wrong")return accountFailure("wrong_account");
  if(!identityOk){
    if(!behind&&iHits>=2&&iContra===0&&iDialogs>0)
      return withControls({status:"profile_unconfirmed"});
    return accountFailure("account_unconfirmed");
  }
  let confirmation=null,menuItem=null;
  const unfollowLabel=/unfollow|取消关注|取消關注|取消跟隨|不再关注/i;
  const UNFOLLOW_RE=/^(?:unfollow|取消关注|取消關注|取消跟隨|不再关注)(?:\s*@[A-Za-z0-9_]{1,15})?[.!?？。]*$/i;
  const CONFIRM_RE=/^(?:confirm|确认|确定|確認|確定|yes)[.!?？。]*$/i;
  const consistent=t=>[...t.matchAll(/@([A-Za-z0-9_]+)/g)].every(m=>m[1].toLowerCase()===expected.target);
  const enabled=e=>actual(e)&&!e.disabled&&!e.closest("[disabled],[aria-disabled='true']");
  const labels=e=>ownText(e).map(t=>t.trim()).filter(Boolean);
  if(behind){
    const dialogsAll=all(document,dialogSel);
    const sheets=dialogsAll.filter(d=>
      actual(d)&&consistent(text(d))&&
      (handleRe.test(text(d))||all(d,actionSel).some(e=>handleRe.test(e.getAttribute("aria-label")||"")))&&
      unfollowLabel.test(text(d)));
    probe.sheet_text_head=sheets[0]?text(sheets[0]).slice(0,120):null;
    probe.dialog_count=dialogsAll.length;
    if(sheets.length===1){
      const sheet=sheets[0];
      const btns=all(sheet,actionSel+',input[type="button"],input[type="submit"]').filter(enabled);
      const confirms=btns.filter(e=>{
        const names=labels(e);
        return names.length&&names.every(t=>consistent(t)&&(UNFOLLOW_RE.test(t)||CONFIRM_RE.test(t)));
      });
      probe.confirm_candidates=confirms.map(e=>(text(e)||e.getAttribute("aria-label")||e.value||"").trim().slice(0,60));
      const otherDialogs=dialogsAll.filter(e=>e!==sheet&&!sheet.contains(e)&&!e.contains(sheet));
      if(confirms.length===1&&!otherDialogs.length)confirmation=confirms[0];
    }
    // 观察轮询不点击。必须先完成下方资料页身份、保护和凭证复核。
    if(!dialogsAll.length&&night.stage!=="submit"){
      const menus=all(document,menuSel);
      const items=menus.flatMap(m=>all(m,'[role="menuitem"],[role="menuitemradio"],[role="option"],button,[role="button"],a[href]')
        .filter(enabled)).filter(e=>{
          const names=labels(e);
          return names.some(t=>handleRe.test(t))&&names.every(t=>consistent(t)&&UNFOLLOW_RE.test(t));
        });
      probe.menu_items=items.length;
      if(items.length===1)menuItem=items[0];
    }
    if(!confirmation&&!menuItem)return withControls({status:"confirmation_unconfirmed"});
  }else if(all(document,dialogSel).length)return withControls({status:"profile_unconfirmed"});
  // 资料页头区块：@target 文本最小元素向上找首个同时含
  // /target/following 与 /target/followers|verified_followers 链接的祖先。
  // 选择器链不认单一 markup：cellSel 覆盖 a/button/role/span/div，文本锚
  // （@handle 边界正则）与 href 锚（counts 双链并联）双通道缺一不可。
  const cellSel='a,button,[role="button"],[role="link"],span,div';
  const needle=handleToken.toLowerCase();
  const pre=[...pageScope.querySelectorAll(cellSel)].filter(el=>
    !el.closest(feedSel)&&!el.closest('nav,[role="navigation"]')&&
    (((el.textContent||"").toLowerCase().includes(needle))||
     handleRe.test(el.getAttribute("aria-label")||"")));
  const rawSet=new Set(pre.filter(visible));
  const nonMinimal=new Set();
  for(const el of rawSet)
    for(let p=el.parentElement;p;p=p.parentElement)
      if(rawSet.has(p))nonMinimal.add(p);
  const handleCells=[...rawSet].filter(el=>!nonMinimal.has(el)&&
    (handleRe.test(text(el))||handleRe.test(el.getAttribute("aria-label")||"")));
  probe.handle_cells=handleCells.length;
  probe.handle_cell_texts=handleCells.slice(0,4).map(el=>(text(el).split("\n")[0]||"").slice(0,50));
  const headerBoxes=[];
  for(const cell of handleCells){
    for(let box=cell.parentElement,i=0;box&&box.nodeType===1&&i<14;i++,box=box.parentElement){
      if(box===pageScope)break;
      if(box.querySelector(feedSel))break;
      const paths=new Set();
      for(const a of all(box,'a[href]')){
        try{const u=new URL(a.href);
          if(u.origin===location.origin){const p=u.pathname.replace(/\/+$/,"").toLowerCase();if(p)paths.add(p);}}catch{}
      }
      if(paths.has(countsNeed[0])&&countsNeed.slice(1).some(p=>paths.has(p))){
        if(!headerBoxes.includes(box))headerBoxes.push(box);
        break;
      }
    }
  }
  probe.header_boxes=headerBoxes.length;
  probe.counts_links=headerBoxes[0]?[...new Set(all(headerBoxes[0],'a[href]').flatMap(a=>{
    try{const u=new URL(a.href);return u.origin===location.origin?[u.pathname.toLowerCase()]:[]}catch{return[]}
  }).filter(p=>p.startsWith(countsBase)))].slice(0,8):[];
  if(!headerBoxes.length){
    return withControls({status:handleCells.length?"uid_unconfirmed":"profile_unconfirmed"});
  }
  const probeBox=headerBoxes[0];
  let headerBox=probeBox;
  // rest_id 守卫（handle 复用防线）：嵌入 JSON 里 screen_name 与 rest_id
  // 邻近共现时交叉验证。只在「全部命中窗口收敛到同一 rest_id」时采信；
  // 提取不到/多义一律回落 expected.uid（handle 绑定已是身份锚，服务端
  // 本就按下发 uid 比对），绝不因提取失败误判 wrong_uid。
  const extractUid=()=>{
    const hits=new Set();
    const nameRe=new RegExp('"screen_name"\\s*:\\s*["\\\']'+expected.target+'["\\\']',"gi");
    for(const s of document.querySelectorAll('script[type="application/json"],script#__NEXT_DATA__,script:not([src])')){
      const t=s.textContent||"";if(!t||t.length>8000000)continue;
      let n=0;
      for(const m of t.matchAll(nameRe)){
        if(++n>8)break;
        const win=t.slice(Math.max(0,m.index-3000),m.index+3000);
        for(const x of win.matchAll(/"rest_id"\s*:\s*"(\d{1,24})"/g))hits.add(x[1]);
      }
    }
    return hits.size===1?[...hits][0]:null;
  };
  const domUid=extractUid();
  probe.uid_extracted=Boolean(domUid);
  if(domUid&&domUid!==expected.uid)return withControls({status:"wrong_uid"});
  const uid=expected.uid;
  // 关注/取关按钮：aria-label/role=button/可见文本中英双形态 +
  // @handle 联合校验；counts 自链（/target/following 等）内的
  // 「Following」字样绝不参与——selfLink 排除是错号防误点第二道闸。
  const FOLLOW_LABEL=/^(?:Follow|关注|關注)(?:\s+@?([A-Za-z0-9_]{1,15}))?$/i;
  const FOLLOWING_LABEL=/^(?:Following|正在关注|正在關注|正在跟隨|Unfollow|取消关注|取消關注|取消跟隨)(?:\s+@?([A-Za-z0-9_]{1,15}))?$/i;
  const selfLinkRe=new RegExp("^"+countsBase+"(?:/|$)","i");
  const classify=e=>{
    if(e.disabled||e.getAttribute("aria-disabled")==="true")return null;
    const link=e.closest('a[href]');
    if(link){try{const u=new URL(link.href);
      if(u.origin===location.origin&&selfLinkRe.test(u.pathname.toLowerCase().replace(/\/+$/,"")||"/"))return null;}catch{}}
    let bareHit=null;
    for(const n of ownText(e)){
      const t=n.trim().replace(/\s+/g," ");if(!t)continue;
      let m=FOLLOWING_LABEL.exec(t);
      if(m){const named=!m[1]||m[1].toLowerCase()===expected.target;
        if(m[1])return{el:e,state:"following",named,label:t.slice(0,60)};
        if(!bareHit)bareHit={el:e,state:"following",named,label:t.slice(0,60),bare:true};}
      m=FOLLOW_LABEL.exec(t);
      if(m){const named=!m[1]||m[1].toLowerCase()===expected.target;
        if(m[1])return{el:e,state:"not_following",named,label:t.slice(0,60)};
        if(!bareHit)bareHit={el:e,state:"not_following",named,label:t.slice(0,60),bare:true};}
    }
    if(bareHit)return bareHit;
    return null;
  };
  function dedupeActionTwins(nodes){
    const kept=[];
    const slots=new Map();
    const normalizedLabel=node=>String(node?.label||"").trim().replace(/\s+/g," ").toLowerCase();
    const strongVisible=node=>Boolean(node?.el&&visible(node.el)&&node.el.getClientRects().length>0);
    const visiblePass=node=>Boolean(node?.el&&visible(node.el));
    for(const node of nodes){
      const key=node.state+":"+normalizedLabel(node);
      const at=slots.get(key);
      if(at===undefined){slots.set(key,kept.length);kept.push(node);continue;}
      const prior=kept[at];
      if((!strongVisible(prior)&&strongVisible(node))||(!visiblePass(prior)&&visiblePass(node)))kept[at]=node;
    }
    return kept;
  }
  const actionNodes=dedupeActionTwins(all(pageScope,actionSel).map(classify)
    .filter(c=>c&&c.named&&!c.el.closest(dialogSel)));
  probe.action_candidates=actionNodes.map(c=>c.state+":"+c.label+(c.bare?":bare":""));
  if(actionNodes.length!==1){
    probe.action_probe=[...probeBox.querySelectorAll(actionSel)].slice(0,12).map(el=>({
      tag:(el.tagName||"").toLowerCase(),
      role:el.getAttribute("role")||"",
      text_inner:String(el.innerText||"").slice(0,60),
      aria:String(el.getAttribute("aria-label")||"").slice(0,60),
      textContent_head:String(el.textContent||"").slice(0,60),
      rect_count:el.getClientRects().length,
      visible_pass:Boolean(visible(el)),
      disabled:el.disabled===true,
      aria_disabled:el.getAttribute("aria-disabled")==="true"
    }));
    const followProbeRe=/follow|关注|關注|跟隨/i;
    const followScanSel='button,[role="button"],a[role="link"]';
    const pathDepthToHeader=el=>{
      if(!headerBox.contains(el))return -1;
      let depth=0;
      for(let node=el;node&&node!==headerBox;node=node.parentElement)depth++;
      return depth;
    };
    probe.follow_button_scan=[...pageScope.querySelectorAll(followScanSel)]
      .filter(el=>followProbeRe.test(el.getAttribute("aria-label")||"")||followProbeRe.test(text(el)))
      .slice(0,6).map(el=>({
        aria:String(el.getAttribute("aria-label")||"").slice(0,80),
        text:String(text(el)).slice(0,60),
        rect_count:el.getClientRects().length,
        visible_pass:Boolean(visible(el)),
        in_headerbox:headerBox.contains(el),
        closest_dialog:Boolean(el.closest(dialogSel)),
        path_depth:pathDepthToHeader(el)
      }));
    return withControls({status:"uid_unconfirmed"});
  }
  const action=actionNodes[0];
  // 新版资料页可能保留多个响应式头部副本；按「包含唯一关系动作的最紧头区块」
  // 收敛，避免 headerBoxes>1 在扫描按钮前误退 uid_unconfirmed。
  const actionBoxes=headerBoxes.filter(box=>box.contains(action.el));
  const selectedHeaderBox=actionBoxes.length?
    actionBoxes.slice().sort((a,b)=>a.querySelectorAll('*').length-b.querySelectorAll('*').length)[0]:
    (headerBoxes.length===1?headerBoxes[0]:null);
  if(!selectedHeaderBox || action.el.closest(feedSel) || (action.bare&&!actionBoxes.length)){
    probe.action_probe=[...probeBox.querySelectorAll(actionSel)].slice(0,12).map(el=>({
      tag:(el.tagName||"").toLowerCase(),
      role:el.getAttribute("role")||"",
      text_inner:String(el.innerText||"").slice(0,60),
      aria:String(el.getAttribute("aria-label")||"").slice(0,60),
      textContent_head:String(el.textContent||"").slice(0,60),
      rect_count:el.getClientRects().length,
      visible_pass:Boolean(visible(el)),
      disabled:el.disabled===true,
      aria_disabled:el.getAttribute("aria-disabled")==="true"
    }));
    return withControls({status:"uid_unconfirmed"});
  }
  headerBox=selectedHeaderBox;
  if(night){
    const badgeRe=/^(?:Follows you|关注了你|關注了你|跟隨你)$/i;
    const badgeEls=all(headerBox,'span,div,a').filter(e=>
      badgeRe.test(text(e))&&!e.closest(actionSel+','+feedSel));
    probe.badge_label_hits=badgeEls.length;
    const badge=badgeEls.length>0;
    const protectedRe=/protected|受保护|已保护|保護/i;
    const protectedEls=all(headerBox,'svg[aria-label],[aria-label],[title]')
      .filter(e=>protectedRe.test(e.getAttribute("aria-label")||e.getAttribute("title")||""));
    probe.protected_hits=protectedEls.length;
    const busyHits=all(pageScope,'[aria-busy="true"]').length;
    probe.aria_busy_hits=busyHits;
    if(protectedEls.length||busyHits)return withControls({status:"profile_unconfirmed"});
    const measured=withControls({status:"observed",account:expected.account,profile_url:"https://x.com"+path.toLowerCase(),uid,
      viewer_relationship:action.state==="not_following"?"not_following":"following",observed_at:new Date().toISOString(),badge});
    if(!night.stage)return measured;
    if(badge||action.state!=="following"||!Number.isFinite(Date.parse(night.expires))||Date.now()>=Date.parse(night.expires))
      return withControls({status:"relation_changed_before_action"});
    if(menuItem){
      if(night.stage!=="menu")return withControls({status:"menu_available"});
      menuItem.click();
      probe.menu_clicked=true;
      return withControls({status:"menu_opened"});
    }
    if(night.stage==="open"||night.stage==="plan"){
      if(night.stage==="plan")return measured;
      action.el.click();
      return {status:"control_opened"};
    }
    if(night.stage==="submit"&&confirmation){
      confirmation.click();
      return {status:"confirmed_once"};
    }
    return measured;
  }
  if(dispatch){
    if(action.state!=="not_following"||Date.now()>=Date.parse(dispatch.evidence_valid_until))
      return {status:"reconciliation_only"};
    if(!Number.isFinite(Date.parse(dispatch.issued_at))||Date.now()<Date.parse(dispatch.issued_at)-2000||!Number.isFinite(Date.parse(dispatch.evidence_valid_until)))
      return {status:"reconciliation_only"};
    action.el.click();
    return {status:"follow_clicked_once",clicked_at:new Date().toISOString()};
  }
  return withControls({status:"observed",account:expected.account,profile_url:"https://x.com"+path.toLowerCase(),uid,
    viewer_relationship:action.state==="not_following"?"not_following":"following",observed_at:new Date().toISOString()});
}

// ===== 12-21 身份通道修复：func 直引兜底（eval 被 CSP 拒的生产实证）=====
// relationProofCache：documentId -> {proof,at}。只缓存 verdict==="confirmed"
// 的 proof——confirmed 要求 ≥2 独立证据命中，水合完成后 nav/账号行锚稳定，
// 同 documentId 内复用安全；uncertain/unconfirmed/wrong 一律不缓存（水合
// 期 DOM 半成品可能证据不足或误判，宁可每读重取）。TTL 60s 兜底，
// 上限 200 条 FIFO。
const relationProofCache=new Map();
const RELATION_PROOF_CACHE_TTL=60000;
function relationProofCached(documentId){
  const e=documentId?relationProofCache.get(documentId):null;
  if(!e)return null;
  if(Date.now()-e.at>RELATION_PROOF_CACHE_TTL){relationProofCache.delete(documentId);return null;}
  return e.proof?.verdict==="confirmed"?e.proof:null;
}
async function relationIdentityProof(tabId,documentId,account,url,behindDialog=false){
  const fn=globalThis.YangmaoIdentityProof?.inPage;
  if(typeof fn!=="function"||typeof account!=="string"||!account)return null;
  try{
    const target=documentId?{tabId,documentIds:[documentId]}:{tabId,frameIds:[0]};
    const args=behindDialog?[account,url||null,{behindDialog:true}]:[account,url||null];
    const [entry]=await chrome.scripting.executeScript({target,func:fn,args}).catch(()=>[]);
    const proof=entry?.result;
    if(proof&&typeof proof==="object"&&typeof proof.verdict==="string"){
      if(documentId&&proof.verdict==="confirmed"){
        if(relationProofCache.size>=200)relationProofCache.delete(relationProofCache.keys().next().value);
        relationProofCache.set(documentId,{proof,at:Date.now()});
      }
      return proof;
    }
    return null;
  }catch{return null;}
}
// relationFollowReadAuto：relationFollowRead 的 SW 侧统一入口。
// readArgs=[expected,dispatch,night,captureAccountControls]（与页内函数前四参
// 一一对应）。流程：先带缓存 confirmed proof（若有）读一次；结果为身份存疑
// （account_unconfirmed/profile_unconfirmed）时惰性补一次 func 直引取 proof，
// 再重读一次给最终结果。正常路径与身份无关的失败（wrong_page/loading/stop）
// 不多花往返；缓存命中后身份读也只一跳。返回 {entry,result}，entry 形状与
// 原 executeScript 单条结果一致，调用点只换注入方式不换消费方式。
async function relationFollowReadAuto(tabId,target,readArgs,url){
  const account=readArgs?.[0]?.account;
  const docId=target?.documentIds?.[0]||null;
  // 同一文档可能已切换账号。点击前重新取证，不能复用上一次只读结果。
  const stage=readArgs?.[2]?.stage||null;
  const behind=["confirmation","menu","submit"].includes(stage);
  const acting=Boolean(readArgs[1])||["open","menu","submit"].includes(stage);
  const cached=docId&&!acting?relationProofCached(docId):null;
  const run=(proof,tgt)=>chrome.scripting.executeScript({target:tgt,injectImmediately:true,
    func:relationFollowRead,
    args:[readArgs[0],readArgs[1],readArgs[2],readArgs[3],
      globalThis.YangmaoIdentityProof?.source,proof]}).catch(()=>[]);
  const [first]=await run(cached||null,target);
  if(first?.frameId!==0||typeof first.documentId!=="string")return {entry:first,result:first?.result};
  let entry=first,result=first.result;
  // 只对 account_unconfirmed 惰性补证：profile_unconfirmed 要求 proof 已在
  // （hits≥2+零矛盾+dialogs>0），此时 eval 活或缓存已供证，func 重取同 DOM
  // 必然同判，重跑是纯浪费；eval 死时首读恒 account_unconfirmed 不会误入。
  const identityPending=result?.status==="account_unconfirmed";
  // 首读已带 confirmed 缓存 proof 仍存疑 → 同 proof 重跑无意义，直接收手；
  // 未带 proof 时先查 entry.documentId 的缓存（frameIds 首读拿不到 docId
  // 钉住时仍可能命中），再惰性补取 func 直引（钉同一 documentId 防陈旧）。
  if(identityPending&&account&&!cached){
    const proof=(!acting&&relationProofCached(entry.documentId))||
      await relationIdentityProof(tabId,entry.documentId,account,url,behind);
    if(proof){
      const docTarget={tabId,documentIds:[entry.documentId]};
      const [again]=await run(proof,docTarget);
      if(again?.frameId===0&&again.documentId===entry.documentId){entry=again;result=again.result;}
    }
  }
  return {entry,result};
}

async function relationFollowCommand(message, sender) {
  if (engine()!=="chrome") throw Error("关注单使用已登录的日常 Chrome");
  if (!["observe","focus","execute"].includes(message.command)||!/^\d{4}-\d{2}-\d{2}$/.test(message.day)||
      !Number.isSafeInteger(message.id)||message.id<1||typeof message.actor!=="string"||
      !message.actor.trim()||message.actor.length>64) throw Error("关注指令缺少原业务日、单号或办理人");
  const context=await relationFollowCall(message,"follow_context");
  if (!["awaiting_browser_observation","reconciliation_only","confirmed"].includes(context.status)) return context;
  if(message.command==="execute"&&!context.authorized_to_submit)
    return context.status==="confirmed"?context:
      {status:context.status==="reconciliation_only"?"reconciliation_only":"follow_not_authorized"};
  if (!/^@[a-z0-9_]{1,15}$/.test(context.account)||!/^\w{1,15}$/.test(context.target)||
      !/^[1-9]\d{0,23}$/.test(context.uid)||context.profile_url!=="https://x.com/"+context.target)
    throw Error("工作台未返回唯一原对象");
  const caseKey=message.day+":"+message.id;
  // 12-21 分窗：窗口归 lane 自有窗，永不采纳 sender.tab.windowId
  // （谁发消息落谁窗正是本病灶——follow 车道窗是继承的不是分配的）。
  const windowId=await relationshipLaneWindow(followTabLane).catch(()=>null);
  if(!Number.isSafeInteger(windowId)||windowId<0)return {status:"profile_unconfirmed",binding_reason:"lane_window_unavailable"};
  let handle,close=false,reason="result_pending";
  try{
    handle=await loadFollowTab(caseKey,windowId,context);
    if(context.status==="confirmed"){
      close=true;reason="relationship_readback_confirmed";return context;
    }
    if(handle?.blocked)return {status:"profile_unconfirmed",binding_reason:handle.blocked};
    if(message.command==="execute"&&!handle)return {status:"profile_unconfirmed"};
    if(message.command==="focus"&&(!handle||context.status!=="reconciliation_only"||
      context.action?.execution_config_at_intent?.mode==="chrome_follow_once"||
      context.execution_lane?.enabled!==true||handle.binding.focus_consumed||message.issued_at!==context.action?.prepared_at||
      context.action?.before?.browser?.tab_id!==handle.binding.tab_id))
      return {status:"reconciliation_only"};
    if(!handle){
      if(context.status==="reconciliation_only")return {status:"reconciliation_only",binding_reason:"original_tab_unconfirmed"};
      handle=await openFollowTab(caseKey,windowId,context.profile_url);
      const id=handle.binding.tab_id;
      stops.set(id,null);
      await navigateFollowTab(handle,4800);
    }
    const id=handle.binding.tab_id;
    if(!stops.has(id))stops.set(id,null);
    const network=followStopSeen(id);
    if(network){reason="access_stop";return await relationFollowCall(message,"follow_stop",network);}
    const {tab,entry,result}=await observeFollowTab(handle,context);
    if(!result)return {status:"profile_unconfirmed"};
    const last=followStopSeen(id,result);
    if(last){
      reason="access_stop";
      return await relationFollowCall(message,"follow_stop",last);
    }
    if(result.status!=="observed")return {status:result.status};
    const read=result;
    const browser_evidence=browserEvidence(read,tab.id,entry.documentId);
    if(message.command==="focus"){
      const before=context.action.before;
      if(before.browser.document_id!==entry.documentId||read.viewer_relationship!=="not_following"||
        Date.now()-Date.parse(before.observed_at)>5*60*1000)return {status:"reconciliation_only"};
      handle.binding.focus_consumed=true;
      await saveFollowTab(handle);
      await chrome.tabs.update(tab.id,{active:true});
      reason="awaiting_operation";
      return {status:"manual_action_tab_focused",task:context.task};
    }
    const outcome=message.command==="execute"?
      await submitObservedFollow(message,tab,entry,context,browser_evidence,
        evidence=>relationFollowCall(message,"begin_chrome_follow",{browser_evidence:evidence})):
      await relationFollowCall(message,context.status==="reconciliation_only"?"reconcile_follow":"observe_follow",{browser_evidence});
    // 人工两步关注（observe -> execute/focus）在 observe 返回 observed 时必须
    // 保留原标签供下一步执行或聚焦，不能在第一步刚观察完就把标签关掉。
    // 其余已出终态结果的托管标签仍按随用随关立即关闭。
    const awaitingManual=message.command==="observe"&&outcome.status==="observed";
    close=!awaitingManual&&(Boolean(handle.binding.managed)||outcome.status==="confirmed");
    reason=awaitingManual?"awaiting_operation":
      close?"relationship_readback_confirmed":
      ["access_stop","platform_stop_recorded"].includes(outcome.status)?"access_stop":"result_pending";
    return outcome;
  }finally{
    // Early exits (network stop, profile mismatch, or an interrupted
    // observation) return before the normal outcome branch.  A managed
    // execution tab is still disposable in those cases; only explicit
    // focus or observe awaiting step 2 keeps it for operator work.
    if(!close&&message.command!=="focus"&&reason!=="awaiting_operation"&&handle?.binding?.managed){
      close=true;
      if(reason==="result_pending")reason="managed_task_finished";
    }
    await finishFollowTab(handle,close,reason).catch(()=>{});
  }
}

async function submitObservedFollow(message,tab,entry,context,browser_evidence,begin,allowClick,trace,onClick) {
  const read=browser_evidence;
  const mark=(stage,code)=>{if(trace){trace.stage=stage;trace.code=code;}};
  const stopSeen=async stop=>{
    if(trace)trace.stop_reason=stop.reason;
    mark(trace?.stage||"observe_after","access_stop");
    return await relationFollowCall(message,"follow_stop",stop);
  };
  const probe=(observed,match)=>{
    if(!trace)return;
    trace.last_probe=observed?.status||"no_result";
    trace.last_relation=match&&observed?.status==="observed"?observed.viewer_relationship:null;
  };
  const fail=(stage,error)=>{
    if(!trace)return;
    const http=error?.workbenchStatus;
    if(trace.stop_reason){
      trace.workbench_http_status=Number.isInteger(http)?http:null;
      trace.error_kind=trace.workbench_http_status?"workbench_http_error":"workbench_transport_error";
      mark(stage,"access_stop");
      return;
    }
    const local=stage==="record_intent"||stage==="permit"||stage==="save_readback";
    if(local){
      trace.workbench_http_status=Number.isInteger(http)?http:null;
      trace.error_kind=trace.workbench_http_status?"workbench_http_error":"workbench_transport_error";
      const rejected=Number.isInteger(http)&&http>=400&&http<500;
      mark(stage,stage==="record_intent"?(rejected?"intent_rejected":"intent_unconfirmed"):
        stage==="permit"?(rejected?"permit_rejected":"permit_unconfirmed"):
        rejected?"workbench_readback_rejected":"workbench_readback_unconfirmed");
      return;
    }
    trace.error_kind=stage==="dispatch_click"||stage==="observe_after"?"browser_call_error":"javascript_error";
    // Classify the Chrome binding error without storing its text or any URL.
    const documentMissing=/no document with id|document (?:is )?not (?:found|available)|frame was removed|no frame with id/i
      .test(String(error?.message||""));
    mark(stage,documentMissing?"original_document_unreachable":
      stage==="dispatch_click"?"click_call_failed":stage==="observe_after"?"readback_probe_failed":"handler_interrupted");
  };
  if(read.viewer_relationship!=="not_following"){mark("read_before","already_following");return {status:"already_following"};}
  const writeLimited=()=>followLimited(tab.id,"write");
  if(writeLimited()){mark("record_intent","write_request_limited");return {status:"request_limited_before_intent"};}
  const pacing=await YangmaoXRequestPacer.consume("follow_click",context.request_pacing||undefined,{profile:read.profile_url});
  if(!pacing){mark("record_intent","pacing_wait");return {status:"pacing_wait_before_intent"};}
  if(writeLimited())return {status:"request_limited_before_intent"};
  const paceStop=followStopSeen(tab.id);
  if(paceStop)return await stopSeen(paceStop);
  if(trace){trace.pacing??=[];trace.pacing.push(pacing);}
  let response;
  mark("record_intent","intent_unconfirmed");
  try {response=await begin(browser_evidence);}
  catch(error){fail("record_intent",error);return {status:"follow_intent_unconfirmed",error:error.message};}
  if(response.status!=="chrome_follow_once")return response;
  const permit=response.execution_handoff;
  mark("handoff","handoff_mismatch");
  if(permit?.mode!=="chrome_follow_once"||permit.task!==message.id||
    permit.business_day!==message.day||permit.actor!==message.actor||permit.account!==read.account||
    permit.uid!==read.uid||permit.profile_url!==read.profile_url||permit.expected_before!=="not_following"||
    permit.browser?.tab_id!==tab.id||permit.browser?.document_id!==entry.documentId)
    return {status:"reconciliation_only"};
  const bound={tabId:tab.id,documentIds:[entry.documentId]};
  let stage="permit";
  try{
    mark(stage,"permit_unconfirmed");
    if(allowClick){
      const check=await allowClick();
      if(check?.allowed!==true){mark(stage,"permit_denied");return {status:"follow_switch_or_permission_closed"};}
    }
    const beforeClick=followStopSeen(tab.id);
    if(beforeClick)return await stopSeen(beforeClick);
    if(writeLimited()){mark(stage,"write_request_limited");return {status:"reconciliation_only"};}
    if(!Number.isFinite(Date.parse(permit.evidence_valid_until))||Date.now()>=Date.parse(permit.evidence_valid_until)){
      mark(stage,"permit_expired");return {status:"reconciliation_only"};
    }
    stage="dispatch_click";
    mark(stage,"click_receipt_missing");
    const {entry:sent}=await relationFollowReadAuto(tab.id,bound,[context,permit,null,false],tab.url);
    const sameClickDocument=sent?.frameId===0&&sent.documentId===entry.documentId;
    if(sameClickDocument&&sent.result?.status==="follow_clicked_once"&&trace&&sent.result.clicked_at){
      trace.click={tab_id:tab.id,document_id:entry.documentId,observed_at:sent.result.clicked_at};
      if(onClick)void onClick(trace.click).catch(()=>{});
    }
    const sentStop=followStopSeen(tab.id,sent?.result);
    if(sentStop)return await stopSeen(sentStop);
    if(!sameClickDocument||sent.result?.status!=="follow_clicked_once"){
      probe(sent?.result,sameClickDocument);
      mark(stage,!sent?"click_receipt_missing":!sameClickDocument?"original_document_changed":
        sent.result?"click_not_dispatched":"click_receipt_missing");
      return {status:"reconciliation_only"};
    }
    stage="observe_after";
    mark(stage,"readback_window_elapsed");
    const readbackDeadline=performance.now()+10_000;
    let checks=0;
    while(true){
      const remaining=readbackDeadline-performance.now();
      if(remaining<=0)break;
      await waiting(Math.min(500,Math.ceil(remaining)));
      const network=followStopSeen(tab.id);
      if(network)return await stopSeen(network);
      if(writeLimited()){mark(stage,"write_request_limited");return {status:"pending_reconciliation"};}
      if(trace)trace.checks=++checks;
      const {entry:after}=await relationFollowReadAuto(tab.id,bound,[context,null,null,false],tab.url);
      const observed=after?.result;
      const same=after?.frameId===0&&after.documentId===entry.documentId;
      probe(observed,same);
      const afterStop=followStopSeen(tab.id,observed);
      if(afterStop)return await stopSeen(afterStop);
      if(writeLimited()){mark(stage,"write_request_limited");return {status:"pending_reconciliation"};}
      if(after&&!same){mark(stage,"original_document_changed");continue;}
      mark(stage,"readback_window_elapsed");
      if(same&&observed?.status==="observed"&&observed.viewer_relationship==="following"){
        stage="save_readback";
        mark(stage,"workbench_readback_unconfirmed");
        const outcome=await relationFollowCall(message,"reconcile_follow",
          {browser_evidence:browserEvidence(observed,tab.id,entry.documentId)});
        if(outcome.status==="confirmed")mark("confirmed","confirmed");
        else mark(stage,"workbench_not_confirmed");
        return outcome;
      }
    }
  }catch(error){fail(stage,error);}
  return {status:"pending_reconciliation"};
}

async function pollScheduledFollow(){
  if(followDispatchBusy||reloading||engine()!=="chrome")return;
  followDispatchBusy=true;
  if(globalThis.YangmaoTabLedger?.recoverTemporary){
    const recovery=await globalThis.YangmaoTabLedger.recoverTemporary(followTabLane).catch(()=>null);
    if(!recovery||recovery.blocked){followDispatchBusy=false;return;}
  }
  let handle,job,key,message,trace;
  const started=Date.now();
  const watchdog=new AbortController();
  const timer=setTimeout(()=>{
    console.warn("关注派发超过五分钟：停止等待本机轮询请求，已有意图只对账");
    watchdog.abort();
  },5*60*1000);
  let reason="handler_interrupted";
  let call;
  try{
    const token=await pairingToken();
    if(!token)return;
    const windowId=await relationshipLaneWindow(followTabLane).catch(()=>null);
    if(!Number.isSafeInteger(windowId)||windowId<0)return;
    if(await relationshipEditorBusy(windowId))return;
    call=async data=>{
      const r=await fetch(ORIGIN+"/api/relationship-follow-dispatch",{method:"POST",cache:"no-store",
        signal:AbortSignal.any([AbortSignal.timeout(RELATIONSHIP_REPLY_MS),watchdog.signal]),
        headers:{"Content-Type":"application/json","X-YM-Extension-Pairing":token},body:JSON.stringify(data)});
      const result=await r.json();
      if(!r.ok){const error=Error(result.error||"关注排期未受理");error.workbenchStatus=r.status;throw error;}
      return result;
    };
    const response=await call({action:"next",policy_auto:true});
    const item=response.job;
    if(!item)return;
    if(!Number.isSafeInteger(item.task)||item.task<1||!/^[a-f0-9]{48}$/.test(item.lease)||
       !/^\d{4}-\d\d-\d\d$/.test(item.day)||typeof item.actor!=="string"||
       !/^[a-z0-9_]{1,15}$/.test(item.target)||item.profile_url!=="https://x.com/"+item.target||
       !/^[1-9]\d{0,23}$/.test(item.uid)||item.account!=="@ymtuanlive")return;
    job=item;
    if(job.automatic===true&&job.execution_trace_supported===true)
      trace={stage:"claim",code:"not_started",checks:0};
    message={id:job.task,day:job.day,actor:job.actor};
    const local=message.day+":"+message.id;
    if(followJobs.has(local)){reason="case_already_open";return;}
    followJobs.add(local);
    key=local;
    const scope={task:job.task,lease:job.lease};
    if(trace){trace.stage="open_profile";trace.code="original_binding_unavailable";}
    handle=await loadFollowTab(key,windowId,job,followTabLane,true);
    if(handle)handle.requestPacing=job.request_pacing;
    if(handle?.blocked){reason="tab_ownership_unconfirmed";return;}
    if(!handle){
      handle=await openFollowTab(key,windowId,job.profile_url);
      handle.requestPacing=job.request_pacing;
      stops.set(handle.binding.tab_id,null);
      await navigateFollowTab(handle,4800);
    }
    const tabId=handle.binding.tab_id;
    if(!stops.has(tabId))stops.set(tabId,null);
    reason="profile_unconfirmed";
    if(trace){trace.stage="read_before";trace.code="before_not_observed";}
    for(let attempt=0;attempt<20;attempt++){
      await waiting(500);
      const earlyStop=followStopSeen(tabId);
      if(earlyStop){reason="access_stop";await relationFollowCall(message,"follow_stop",earlyStop);return;}
      const {tab,entry,result:seen,activation}=await observeFollowTab(handle,job,Boolean(trace));
      if(trace){
        if(seen?.account_controls)trace.account_controls=seen.account_controls;
        trace.last_probe=seen?.status||"no_result";
        trace.last_relation=seen?.status==="observed"?seen.viewer_relationship:null;
        // hydration 激活遥测:重激活计数进 receipt。
        if(activation)trace.activation=activation;
      }
      const stopped=followStopSeen(tabId,seen);
      if(stopped){reason="access_stop";await relationFollowCall(message,"follow_stop",stopped);return;}
      if(seen?.status==="wrong_uid"||seen?.status==="wrong_account"||seen?.status==="wrong_page"){
        reason=seen.status;return;
      }
      if(entry?.frameId!==0||typeof entry.documentId!=="string"||seen?.status!=="observed"){
        if(followLimited(tabId,"read")){reason="profile_request_limited";return;}
        if(["loading","document_unconfirmed","tab_ownership_unconfirmed","account_unconfirmed",
            "profile_unconfirmed","uid_unconfirmed"].includes(seen?.status))reason=seen.status;
        continue;
      }
      if(seen.viewer_relationship!=="not_following"){
        if(trace)trace.code="already_following";
        reason="already_following";return;
      }
      const result=await submitObservedFollow(message,tab,entry,job,
        browserEvidence(seen,tab.id,entry.documentId),
        browser_evidence=>call({action:"begin",...scope,browser_evidence}),
        job.automatic===true?()=>call({action:"permit",...scope}):undefined,trace,
        click=>call({action:"click_observed",...scope,click}));
      const stop=followStopSeen(tabId);
      if(stop||result.status==="platform_stop_recorded"||result.status==="access_stop"){
        reason="access_stop";
        if(stop&&result.status!=="platform_stop_recorded")await relationFollowCall(message,"follow_stop",stop);
      }
      else reason=result.status==="confirmed"?"relationship_readback_confirmed":
        result.status==="follow_switch_or_permission_closed"?"follow_switch_or_permission_closed":
          result.status==="request_limited_before_intent"?"write_request_limited":
          result.status==="pacing_wait_before_intent"?"pacing_wait_before_intent":"result_pending";
      return;
    }
  }finally{
    try{
      if(job&&call){
        const registry=stops.get(handle?.binding?.tab_id);
        const request_issues=[...(registry?.narrow||[]),...(registry?.reason?[registry]:[])].map(followRequestEvidence).slice(-12);
        if(trace&&reason==="access_stop"&&!trace.stop_reason){
          trace.code="access_stop";
          trace.stop_reason=registry?.reason||null;
        }
        const {click,...diagnostic}=trace||{};
        const final=await call({action:"finish",task:job.task,lease:job.lease,reason,
          ...(request_issues.length?{request_issues}:{}),
          ...(trace?{execution_trace:{...diagnostic,elapsed_ms:Math.max(0,Date.now()-started)},...(click?{click}:{})}:{})}).catch(()=>null);
        const close=["confirmed","not_submitted","access_stop"].includes(final?.status);
        const keep=final?.status==="access_stop"?"access_stop":final?.status==="unknown"?"result_pending":
          final?reason:"finish_unconfirmed";
        const managed=Boolean(handle?.binding?.managed);
        await finishFollowTab(handle,managed||close,keep).catch(()=>{});
      }
    }finally{
      if(key)followJobs.delete(key);
      clearTimeout(timer);
      followDispatchBusy=false;
    }
  }
}


async function pollPendingFollowReadback(){
  if(followDispatchBusy||followReadbackBusy||reloading||engine()!=="chrome")return;
  followReadbackBusy=true;
  if(globalThis.YangmaoTabLedger?.recoverTemporary){
    const recovery=await globalThis.YangmaoTabLedger.recoverTemporary(followTabLane).catch(()=>null);
    if(!recovery||recovery.blocked){followReadbackBusy=false;return;}
  }
  const watchdog=new AbortController();
  const timer=setTimeout(()=>{
    console.warn("关注对账超过五分钟：停止等待本机轮询请求");
    watchdog.abort();
  },5*60*1000);
  let key=null,handle=null,ticket=null,call=null,cleanupOnly=false;
  let reason="handler_interrupted",browser_evidence=null,originalOwned=false;
  const safe=value=>typeof value==="string"&&/^[a-z0-9_]{1,70}$/.test(value);
  try{
    const token=await pairingToken();
    if(!token)return;
    call=async body=>{
      const r=await fetch(ORIGIN+"/api/relationship-follow-dispatch",{method:"POST",cache:"no-store",
        signal:AbortSignal.any([AbortSignal.timeout(RELATIONSHIP_REPLY_MS),watchdog.signal]),
        headers:{"Content-Type":"application/json","X-YM-Extension-Pairing":token},body:JSON.stringify(body)});
      const reply=await r.json();
      if(!r.ok)throw Error(reply?.error||"关注只读对账未受理");
      return reply;
    };
    const recorded=(await call({action:"next_recorded_readback_cleanup"}).catch(()=>null))?.job;
    cleanupOnly=Boolean(recorded);
    const job=recorded||(await call({action:"next_readback"}))?.job;
    if(!job||!Number.isSafeInteger(job.task)||job.task<1||!/^[a-f0-9]{48}$/.test(job.lease))return;
    ticket={task:job.task,lease:job.lease};
    if(!/^\d{4}-\d{2}-\d{2}$/.test(job.day)||(!cleanupOnly&&typeof job.actor!=="string")||
       !/^[a-z0-9_]{1,15}$/.test(job.target)||job.profile_url!=="https://x.com/"+job.target||
       !/^[1-9]\d{0,23}$/.test(job.uid)||job.account!=="@ymtuanlive"){
      reason="original_case_unconfirmed";return;
    }
    const original=job.browser;
    const documentId=original?.document_id;
    if(!Number.isSafeInteger(original?.tab_id)||
       !/^(?:[0-9a-f]{32}|[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/i.test(documentId||"")){
      reason="original_binding_missing";return;
    }
    const local=job.day+":"+job.task;
    if(followJobs.has(local)){reason="original_case_already_open";return;}
    followJobs.add(local);
    key=local;
    const tab=await chrome.tabs.get(original.tab_id).catch(()=>null);
    if(!tab){reason="original_tab_gone";return;}
    if(tab.incognito||tab.pinned||!Number.isSafeInteger(tab.windowId)||tab.pendingUrl||
       followProfileRoute(tab.url)!==job.profile_url){
      reason="original_tab_changed";return;
    }
    const context={target:job.target,uid:job.uid,account:job.account,profile_url:job.profile_url,
      status:"reconciliation_only",action:{before:{browser:original}}};
    handle=await loadFollowTab(key,tab.windowId,context);
    if(!handle||handle.blocked||!handle.referenced||!handle.binding.ledger_opened_at||
       handle.binding.tab_id!==original.tab_id||handle.binding.document_id!==documentId){
      reason=safe(handle?.blocked)?handle.blocked:"original_tab_ownership_unconfirmed";return;
    }
    originalOwned=true;
    if(cleanupOnly){reason="recorded_observation_cleanup";return;}
    const network=stops.get(tab.id);
    if(network?.reason&&network.network?.request_type==="document"){reason="access_stop";return;}
    const {entry,result}=await observeFollowTab(handle,context);
    if(result?.stop){reason="access_stop";return;}
    if(result?.status!=="observed"||entry?.documentId!==documentId){
      reason=safe(result?.status)?result.status:"original_document_unconfirmed";return;
    }
    reason="relationship_observed";
    browser_evidence=browserEvidence(result,original.tab_id,documentId);
  }finally{
    try{
      if(ticket&&call){
        const receipt={action:"finish_readback",...ticket,reason,browser_evidence};
        // A lost local reply reuses exactly the same evidence; no second page read.
        const outcome=cleanupOnly?null:await call(receipt).catch(()=>call(receipt).catch(()=>null));
        const allowed=cleanupOnly||outcome?.close_allowed===true||
          (outcome?.close_allowed===undefined&&outcome?.status==="confirmed");
        const close=originalOwned&&(allowed||handle?.binding?.managed===true);
        const cleanup=await finishFollowTab(handle,close,close?
          (outcome?.status==="confirmed"?"relationship_readback_confirmed":"recorded_not_following"):"result_pending")
          .catch(()=>null);
        if(allowed)await call({action:"readback_cleanup",...ticket,
          status:!originalOwned?(safe(reason)?reason:"no_owned_tab"):
          safe(cleanup?.status)?cleanup.status:"close_unconfirmed"}).catch(()=>null);
      }
    }finally{
      if(key)followJobs.delete(key);
      clearTimeout(timer);
      followReadbackBusy=false;
    }
  }
}
