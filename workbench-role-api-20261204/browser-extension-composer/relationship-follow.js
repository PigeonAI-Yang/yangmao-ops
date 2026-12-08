const followJobs = new Set();
let followDispatchBusy=false;
const followTabLane="x-follow";

function followTabHandle(caseKey,binding){
  return {caseKey,key:"ym_follow:"+caseKey,binding,ledger:globalThis.YangmaoTabLedger,referenced:false};
}

function sameFollowTab(h,check){
  const {binding:b}=h;
  const e=check?.entry;
  return check?.mine===true&&e.lane===followTabLane&&e.key===h.caseKey&&
    e.window_id===b.window_id&&e.url===b.profile_url&&
    e.opened_at===b.ledger_opened_at&&e.document_id===(b.document_id||null);
}

async function saveFollowTab(h){
  await chrome.storage.session.set({[h.key]:h.binding});
}

async function followBlankRegistration(h){
  const {binding:b,ledger}=h;
  const tab=await chrome.tabs.get(b.tab_id);
  if(tab.incognito||tab.windowId!==b.window_id||tab.status!=="complete"||tab.pendingUrl||
    (tab.url&&tab.url!=="about:blank"))return null;
  const verified=await ledger.verifyMine(b.tab_id);
  // Some Chrome tab records omit the blank URL. In the fresh-open path only,
  // use the current ledger reservation to start one navigation. This is not
  // proof sufficient to close a tab or adopt a newly loaded document.
  const entry=verified.mine?verified.entry:!tab.url?
    (await chrome.storage.local.get("ym_tab_ledger")).ym_tab_ledger?.[String(b.tab_id)]:null;
  if(!entry||entry.lane!==followTabLane||entry.key!==h.caseKey||entry.window_id!==b.window_id||
    entry.url!=="about:blank"||entry.document_id||typeof entry.opened_at!=="string"||
    (b.ledger_opened_at&&entry.opened_at!==b.ledger_opened_at))return null;
  return entry;
}

async function recoverFollowBlank(h,isUntouched){
  const {ledger,binding:b}=h;
  const blank=tab=>tab?.id===b.tab_id&&tab.windowId===b.window_id&&!tab.incognito&&
    tab.url==="about:blank"&&tab.status==="complete"&&!tab.pendingUrl;
  const current=await chrome.tabs.get(b.tab_id).catch(()=>null);
  if(!isUntouched()||!blank(current))return "blank_ownership_unconfirmed";
  let check=await ledger.verifyMine(b.tab_id).catch(()=>null);
  if(check?.reason==="unregistered"&&isUntouched()){
    // The tab was just created here and no navigation was issued. Re-register
    // a confirmed blank if the failure happened before the first write.
    await ledger.open(b.tab_id,{lane:followTabLane,key:h.caseKey,url:"about:blank",
      windowId:b.window_id,retention:"evidence",reason:"registration_failed"}).catch(()=>{});
    check=await ledger.verifyMine(b.tab_id).catch(()=>null);
  }
  const entry=check?.entry;
  if(!isUntouched()||!check?.mine||!blank(check.tab)||entry.lane!==followTabLane||entry.key!==h.caseKey||
    entry.document_id||(b.ledger_opened_at&&entry.opened_at!==b.ledger_opened_at))
    return "blank_ownership_unconfirmed";
  b.ledger_opened_at=entry.opened_at;
  const closed=await ledger.closeOwned(b.tab_id).catch(()=>null);
  if(closed?.closed===true){
    await chrome.storage.session.remove(h.key).catch(()=>{});
    return "closed";
  }
  return closed?.reason||"close_unconfirmed";
}

async function openFollowTab(caseKey,windowId,profileUrl){
  const ledger=globalThis.YangmaoTabLedger;
  if(!ledger)throw Error("关注标签台账不可用");
  const tab=await chrome.tabs.create({windowId,active:false,url:"about:blank"});
  const h=followTabHandle(caseKey,{tab_id:tab.id,window_id:windowId,profile_url:profileUrl,document_id:null});
  let blankReady=tab.status==="complete"&&tab.url==="about:blank",untouched=true;
  const trackBlank=(id,change,live)=>{
    if(id!==tab.id)return;
    if(live.incognito||live.windowId!==windowId||(change.url&&change.url!=="about:blank")||
      (live.pendingUrl&&live.pendingUrl!=="about:blank")||(blankReady&&change.status==="loading"))untouched=false;
    if(change.status==="complete")blankReady=true;
  };
  chrome.tabs.onUpdated.addListener(trackBlank);
  try{
    await ledger.open(tab.id,{lane:followTabLane,key:caseKey,url:"about:blank",windowId,retention:"in_progress"});
    await ledger.use(tab.id);
    h.referenced=true;
    let reservation;
    for(let i=0;i<8&&untouched;i++){
      reservation=await followBlankRegistration(h);
      if(reservation)break;
      await waiting(150);
    }
    if(!untouched||!reservation)throw Error("未能确认本单新标签归属");
    blankReady=true;
    h.binding.ledger_opened_at=reservation.opened_at;
    h.blankReady=true;
    await saveFollowTab(h);
    return h;
  }catch(error){
    if(h.referenced)await ledger.release(tab.id).catch(()=>{});
    const cleanup=await recoverFollowBlank(h,()=>untouched);
    if(cleanup!=="closed"){
      h.binding.cleanup={status:cleanup,reason:"registration_failed",at:new Date().toISOString()};
      await saveFollowTab(h).catch(()=>{});
    }
    throw error;
  }finally{
    chrome.tabs.onUpdated.removeListener(trackBlank);
  }
}

async function navigateFollowTab(h,waitMs){
  const {binding:b,ledger}=h;
  if(!h.blankReady||b.document_id)return;
  h.blankReady=false;
  const tabId=b.tab_id,url=b.profile_url;
  let dispatched=false,seenLoading=false,landed=false,lost=false;
  const track=(id,change,tab)=>{
    if(id!==tabId)return;
    if(tab.incognito||tab.windowId!==b.window_id||(!dispatched&&(change.url||change.status==="loading"))||
       (tab.pendingUrl&&tab.pendingUrl!==url)){lost=true;return;}
    if(dispatched&&change.status==="loading"){
      if(seenLoading||landed)lost=true;
      seenLoading=true;
    }
    if(change.url){
      if(change.url!==url||landed)lost=true;
      else landed=true;
    }
  };
  chrome.tabs.onUpdated.addListener(track);
  try{
    const before=await followBlankRegistration(h);
    if(lost||!before)return;
    await ledger.annotate(tabId,{url});
    if(lost)return;
    dispatched=true;
    await chrome.tabs.update(tabId,{url});
    const until=Date.now()+waitMs;
    while(!lost&&Date.now()<until){
      if(stops.get(tabId)?.reason)return;
      const tab=await chrome.tabs.get(tabId);
      if(landed&&tab.status==="complete"&&tab.url===url&&!tab.pendingUrl){
        const [entry]=await chrome.scripting.executeScript({target:{tabId,frameIds:[0]},
          injectImmediately:true,func:expected=>location.href===expected&&document.readyState==="complete",args:[url]});
        if(lost||entry?.frameId!==0||entry.result!==true||typeof entry.documentId!=="string")return;
        const check=await ledger.verifyMine(tabId);
        if(lost||!sameFollowTab(h,check)||check.tab.pendingUrl||check.tab.status!=="complete")return;
        b.document_id=entry.documentId;
        await ledger.annotate(tabId,{document_id:b.document_id});
        await saveFollowTab(h);
        return;
      }
      await waiting(400);
    }
  }finally{
    chrome.tabs.onUpdated.removeListener(track);
  }
}

async function loadFollowTab(caseKey,windowId,context){
  const h=followTabHandle(caseKey,null);
  h.binding=(await chrome.storage.session.get(h.key))[h.key];
  if(!h.binding){
    const existing=await h.ledger?.reusable(followTabLane,caseKey,context.profile_url);
    if(existing&&typeof existing.entry.document_id==="string")
      h.binding={tab_id:existing.tabId,window_id:existing.entry.window_id,profile_url:existing.entry.url,
        document_id:existing.entry.document_id,ledger_opened_at:existing.entry.opened_at};
    else if(context.status==="reconciliation_only"&&Number.isSafeInteger(context.action?.before?.browser?.tab_id)&&
        typeof context.action.before.browser.document_id==="string")
      h.binding={tab_id:context.action.before.browser.tab_id,document_id:context.action.before.browser.document_id};
    if(h.binding)await saveFollowTab(h);
  }
  if(!h.binding)return null;
  const tab=await chrome.tabs.get(h.binding.tab_id).catch(()=>null);
  if(!tab||tab.incognito||tab.windowId!==windowId){h.blocked=tab?"window_changed":"tab_gone";return h;}
  h.tab=tab;
  const check=await h.ledger?.verifyMine(tab.id);
  if(h.binding.ledger_opened_at){
    if(!sameFollowTab(h,check)){h.blocked=check?.mine?"owner_changed":check?.reason||"ownership_unconfirmed";return h;}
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

async function observeFollowTab(h,context){
  const b=h.binding;
  const tab=await chrome.tabs.get(b.tab_id);
  if(tab.incognito||(b.window_id!=null&&tab.windowId!==b.window_id)||tab.pendingUrl||
    tab.status!=="complete"||tab.url==="about:blank")return {result:{status:"loading"}};
  if(!tab.url?.startsWith("https://x.com/"))return {result:{status:"wrong_page"}};
  if(b.ledger_opened_at&&b.document_id&&!sameFollowTab(h,await h.ledger.verifyMine(tab.id)))
    return {result:{status:"wrong_page"}};
  const target=b.document_id?{tabId:tab.id,documentIds:[b.document_id]}:{tabId:tab.id,frameIds:[0]};
  const [entry]=await chrome.scripting.executeScript({target,func:relationFollowRead,args:[context]});
  if(entry?.frameId!==0||typeof entry.documentId!=="string")return {result:{status:"profile_unconfirmed"}};
  if(b.ledger_opened_at&&!b.document_id){
    // A stop may still be reported, but missing opening proof is never
    // repaired by a later view of the same URL or used for a relationship action.
    return {result:entry.result?.stop?{stop:entry.result.stop}:{status:"wrong_page"}};
  }
  if(b.document_id&&b.document_id!==entry.documentId)return {result:{status:"wrong_page"}};
  return {tab,entry,result:entry.result};
}

async function finishFollowTab(h,close,reason){
  if(!h)return null;
  const b=h.binding;
  const tabId=b.tab_id;
  if(h.referenced){
    await h.ledger.release(tabId);
    h.referenced=false;
  }
  const record=async status=>{
    b.cleanup={status,reason,at:new Date().toISOString()};
    await saveFollowTab(h);
    return b.cleanup;
  };
  if(h.blocked)return record(h.blocked);
  if(!b.ledger_opened_at)return close?record("legacy_ownership_unconfirmed"):null;
  const check=await h.ledger.verifyMine(tabId);
  if(!sameFollowTab(h,check))return record(check?.mine?"owner_changed":check?.reason||"ownership_unconfirmed");
  if(!close||!b.document_id||check.tab.pendingUrl){
    const state=await record(close?"document_or_navigation_unconfirmed":"retained");
    await h.ledger.retain(tabId,reason,reason==="awaiting_operation"?"continuation":"evidence");
    return state;
  }
  const closed=await h.ledger.closeOwned(tabId).catch(()=>null);
  if(closed?.closed!==true){
    // closeOwned already records remove failures; never clear or reassign the
    // original binding on failure, including references held by other work.
    const state=await record(closed?.reason||"close_unconfirmed");
    const stillMine=await h.ledger.verifyMine(tabId);
    if(sameFollowTab(h,stillMine))await h.ledger.retain(tabId,closed?.reason||"close_unconfirmed");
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
  const response = await fetch(ORIGIN + path, {method:"POST", cache:"no-store",
    headers:{"Content-Type":"application/json","X-YM-Extension-Pairing":token},
    body:JSON.stringify({actor:message.actor,action,...extras})});
  const result = await response.json();
  if (!response.ok) throw Error(result?.error || "关注单未受理");
  return result;
}

function relationFollowRead(expected,dispatch) {
  const visible = e => e.isConnected && e.getClientRects().length &&
    !e.closest('[hidden],[inert],[aria-hidden="true"]') && getComputedStyle(e).visibility==="visible";
  const all = (root,selector) => [...root.querySelectorAll(selector)].filter(visible);
  const one = (root,selector) => { const found=all(root,selector); return found.length===1?found[0]:null; };
  const text = e => (e?.innerText||"").trim();
  const path=location.pathname.replace(/\/$/,"");
  if (location.origin!=="https://x.com") return {status:"wrong_page"};
  const alerts=all(document,'[role="alert"],[role="dialog"] h1,[role="dialog"] h2,main h1,main h2').map(text);
  if (/^\/(?:login|i\/flow\/login)(?:\/|$)/.test(path)||all(document,'input[autocomplete="current-password"]').length||
      alerts.some(s=>/^(?:sign in to x|log in to x|登录 x)[.!。]?$/i.test(s))) return {stop:"login"};
  if (/^\/account\/access(?:\/|$)/.test(path)||
      all(document,'iframe[src*="arkoselabs"],iframe[src*="hcaptcha.com"],iframe[src*="recaptcha"]').length||
      alerts.some(s=>/^(?:verify your identity|prove you are human|完成安全验证|验证你的身份)[.!。]?$/i.test(s)))
    return {stop:"challenge"};
  if (alerts.some(s=>/^(?:rate limit exceeded|too many requests|请求过于频繁)[.!。]?$/i.test(s))) return {stop:"rate_limit"};
  if (alerts.some(s=>/^(?:access denied|forbidden|访问被拒绝)[.!。]?$/i.test(s))) return {stop:"forbidden"};
  if (path.toLowerCase()!=="/"+expected.target||location.search||location.hash) return {status:"wrong_page"};
  if (document.readyState==="loading") return {status:"loading"};
  const sw=one(document,'[data-testid="SideNav_AccountSwitcher_Button"]');
  const profile=one(document,'a[data-testid="AppTabBar_Profile_Link"][href]');
  const handles=[...new Set((text(sw).match(/@[A-Za-z0-9_]{1,15}\b/g)||[]).map(s=>s.toLowerCase()))];
  if (handles.some(s=>s!==expected.account)||profile&&profile.href.toLowerCase()!=="https://x.com/"+expected.account.slice(1))
    return {status:"wrong_account"};
  if (!sw||!profile||handles.length!==1) return {status:"account_unconfirmed"};
  if (all(document,'[role="dialog"],[role="alertdialog"]').length) return {status:"profile_unconfirmed"};
  const column=one(document,'[data-testid="primaryColumn"]');
  if (!column) return {status:"profile_unconfirmed"};
  const names=all(column,'[data-testid="UserName"]').filter(e=>!e.closest('article,[data-testid="UserCell"]'));
  if (names.length!==1||!all(names[0],'[dir="ltr"]').some(e=>text(e).toLowerCase()==="@"+expected.target))
    return {status:"profile_unconfirmed"};
  for (let box=names[0].parentElement;box&&box!==column;box=box.parentElement) {
    if (box.querySelector('article,[data-testid="UserCell"]')) break;
    const urls=all(box,'a[href]').map(a=>a.href.toLowerCase());
    if (!urls.includes(expected.profile_url+"/following")||
        !["/followers","/verified_followers"].some(p=>urls.includes(expected.profile_url+p))) continue;
    const nodes=all(box,'button[data-testid$="-follow"],button[data-testid$="-unfollow"]')
      .filter(e=>!e.disabled&&e.getAttribute("aria-disabled")!=="true");
    const match=nodes.length===1?nodes[0].dataset.testid.match(/^([1-9]\d{0,23})-(follow|unfollow)$/):null;
    if (!match) break;
    if (match[1]!==expected.uid) return {status:"wrong_uid"};
    if(dispatch){
      if(match[2]!=="follow"||Date.now()>=Date.parse(dispatch.evidence_valid_until))
        return {status:"reconciliation_only"};
      if(Date.now()<Date.parse(dispatch.issued_at)-2000||!Number.isFinite(Date.parse(dispatch.evidence_valid_until)))
        return {status:"reconciliation_only"};
      nodes[0].click();
      return {status:"follow_clicked_once"};
    }
    return {status:"observed",account:handles[0],profile_url:"https://x.com"+path.toLowerCase(),uid:match[1],
      viewer_relationship:match[2]==="follow"?"not_following":"following",observed_at:new Date().toISOString()};
  }
  return {status:"uid_unconfirmed"};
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
  const windowId=sender.tab.windowId;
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
    const network=stops.get(id);
    if(network?.reason){reason="access_stop";return await relationFollowCall(message,"follow_stop",{reason:network.reason});}
    const {tab,entry,result}=await observeFollowTab(handle,context);
    if(!result)return {status:"profile_unconfirmed"};
    const last=stops.get(id);
    if(last?.reason||result.stop){
      reason="access_stop";
      return await relationFollowCall(message,"follow_stop",{reason:last?.reason||result.stop});
    }
    if(result.status!=="observed")return {status:result.status};
    const {status,...read}=result;
    const browser_evidence={...read,tab_id:tab.id,document_id:entry.documentId};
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
    close=outcome.status==="confirmed";
    reason=close?"relationship_readback_confirmed":
      outcome.status==="observed"?"awaiting_operation":
      ["access_stop","platform_stop_recorded"].includes(outcome.status)?"access_stop":"result_pending";
    return outcome;
  }finally{
    await finishFollowTab(handle,close,reason).catch(()=>{});
  }
}

async function submitObservedFollow(message,tab,entry,context,browser_evidence,begin,allowClick) {
  const read=browser_evidence;
  if(read.viewer_relationship!=="not_following")return {status:"already_following"};
  const narrow=()=>stops.get(tab.id)?.narrow?.length>0;
  if(narrow())return {status:"access_stop"};
  let response;
  try {response=await begin(browser_evidence);}
  catch(error){return {status:"follow_intent_unconfirmed",error:error.message};}
  if(response.status!=="chrome_follow_once")return response;
  const permit=response.execution_handoff;
  if(permit?.mode!=="chrome_follow_once"||permit.task!==message.id||
    permit.business_day!==message.day||permit.actor!==message.actor||permit.account!==read.account||
    permit.uid!==read.uid||permit.profile_url!==read.profile_url||permit.expected_before!=="not_following"||
    permit.browser?.tab_id!==tab.id||permit.browser?.document_id!==entry.documentId)
    return {status:"reconciliation_only"};
  const bound={tabId:tab.id,documentIds:[entry.documentId]};
  try{
    if(allowClick){
      const check=await allowClick();
      if(check?.allowed!==true)return {status:"follow_switch_or_permission_closed"};
    }
    const beforeClick=stops.get(tab.id);
    if(beforeClick?.reason)return await relationFollowCall(message,"follow_stop",{reason:beforeClick.reason});
    if(narrow()||!Number.isFinite(Date.parse(permit.evidence_valid_until))||
      Date.now()>=Date.parse(permit.evidence_valid_until))return {status:"reconciliation_only"};
    const [sent]=await chrome.scripting.executeScript({target:bound,func:relationFollowRead,args:[context,permit]});
    if(sent?.result?.stop)return await relationFollowCall(message,"follow_stop",{reason:sent.result.stop});
    if(sent?.frameId!==0||sent.documentId!==entry.documentId||sent.result?.status!=="follow_clicked_once")
      return {status:"reconciliation_only"};
    for(let i=0;i<12;i++){
      await waiting(500);
      const network=stops.get(tab.id);
      if(network?.reason)return await relationFollowCall(message,"follow_stop",{reason:network.reason});
      if(narrow())return {status:"pending_reconciliation"};
      const [after]=await chrome.scripting.executeScript({target:bound,func:relationFollowRead,args:[context]});
      const observed=after?.result;
      if(observed?.stop)return await relationFollowCall(message,"follow_stop",{reason:observed.stop});
      if(stops.get(tab.id)?.reason||narrow())continue;
      if(after?.frameId===0&&after.documentId===entry.documentId&&observed?.status==="observed"&&
        observed.viewer_relationship==="following"){
        const {status,...evidence}=observed;
        return await relationFollowCall(message,"reconcile_follow",
          {browser_evidence:{...evidence,tab_id:tab.id,document_id:entry.documentId}});
      }
    }
  }catch{}
  return {status:"pending_reconciliation"};
}

async function pollScheduledFollow(){
  if(followDispatchBusy||reloading||engine()!=="chrome")return;
  followDispatchBusy=true;
  let handle,job,key,message;
  let reason="handler_interrupted";
  const registry=tabId=>{
    const evidence=stops.get(tabId);
    return evidence?.reason||evidence?.narrow?.at(-1)?.reason;
  };
  let call;
  try{
    const token=await pairingToken();
    if(!token)return;
    const window=await chrome.windows.getLastFocused({windowTypes:["normal"]});
    if(window?.incognito||!Number.isSafeInteger(window?.id)||window.id<0)return;
    call=async data=>{
      const r=await fetch(ORIGIN+"/api/relationship-follow-dispatch",{method:"POST",cache:"no-store",
        headers:{"Content-Type":"application/json","X-YM-Extension-Pairing":token},body:JSON.stringify(data)});
      const result=await r.json();
      if(!r.ok)throw Error(result.error||"关注排期未受理");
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
    message={id:job.task,day:job.day,actor:job.actor};
    const local=message.day+":"+message.id;
    if(followJobs.has(local)){reason="case_already_open";return;}
    followJobs.add(local);
    key=local;
    const scope={task:job.task,lease:job.lease};
    handle=await loadFollowTab(key,window.id,job);
    if(handle?.blocked){reason="tab_ownership_unconfirmed";return;}
    if(!handle){
      handle=await openFollowTab(key,window.id,job.profile_url);
      stops.set(handle.binding.tab_id,null);
      await navigateFollowTab(handle,4800);
    }
    const tabId=handle.binding.tab_id;
    if(!stops.has(tabId))stops.set(tabId,null);
    reason="profile_unconfirmed";
    for(let attempt=0;attempt<20;attempt++){
      await waiting(500);
      const earlyStop=registry(tabId);
      if(earlyStop){reason="access_stop";await relationFollowCall(message,"follow_stop",{reason:earlyStop});return;}
      const {tab,entry,result:seen}=await observeFollowTab(handle,job);
      const stopped=registry(tabId)||seen?.stop;
      if(stopped){reason="access_stop";await relationFollowCall(message,"follow_stop",{reason:stopped});return;}
      if(seen?.status==="wrong_uid"||seen?.status==="wrong_account"||seen?.status==="wrong_page"){
        reason=seen.status;return;
      }
      if(entry?.frameId!==0||typeof entry.documentId!=="string"||seen?.status!=="observed")continue;
      if(seen.viewer_relationship!=="not_following"){reason="already_following";return;}
      const {status,...read}=seen;
      const result=await submitObservedFollow(message,tab,entry,job,
        {...read,tab_id:tab.id,document_id:entry.documentId},
        browser_evidence=>call({action:"begin",...scope,browser_evidence}),
        job.automatic===true?()=>call({action:"permit",...scope}):undefined);
      const stop=registry(tabId);
      if(stop||result.status==="platform_stop_recorded"||result.status==="access_stop"){
        reason="access_stop";
        if(stop)await relationFollowCall(message,"follow_stop",{reason:stop});
      }
      else reason=result.status==="confirmed"?"relationship_readback_confirmed":
        result.status==="follow_switch_or_permission_closed"?"follow_switch_or_permission_closed":"result_pending";
      return;
    }
  }finally{
    try{
      if(job&&call){
        const final=await call({action:"finish",task:job.task,lease:job.lease,reason}).catch(()=>null);
        const close=final?.status==="confirmed"||final?.status==="not_submitted";
        const keep=final?.status==="access_stop"?"access_stop":final?.status==="unknown"?"result_pending":
          final?reason:"finish_unconfirmed";
        await finishFollowTab(handle,close,keep).catch(()=>{});
      }
    }finally{
      if(key)followJobs.delete(key);
      followDispatchBusy=false;
    }
  }
}
