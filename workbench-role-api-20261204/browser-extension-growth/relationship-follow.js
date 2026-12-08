const followJobs = new Set();
let followDispatchBusy=false;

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
    const result={status:"observed",account:handles[0],profile_url:"https://x.com"+path.toLowerCase(),uid:match[1],
      viewer_relationship:match[2]==="follow"?"not_following":"following",observed_at:new Date().toISOString()};
    if(expected.review===true)result.badge=all(box,'[data-testid="userFollowIndicator"]').some(node=>
      /^(?:follows you|关注了你|已关注你|追蹤你|已追蹤你)$/i.test(text(node)));
    return result;
  }
  return {status:"uid_unconfirmed"};
}

async function relationFollowCommand(message, sender) {
  if (engine()!=="chrome") throw Error("关注单使用已登录的日常 Chrome");
  if (!["observe","focus","execute"].includes(message.command)||!/^\d{4}-\d{2}-\d{2}$/.test(message.day)||
      !Number.isSafeInteger(message.id)||message.id<1||typeof message.actor!=="string"||
      !message.actor.trim()||message.actor.length>64) throw Error("关注指令缺少原业务日、单号或办理人");
  const context=await relationFollowCall(message,"follow_context");
  if (!["awaiting_browser_observation","reconciliation_only"].includes(context.status)) return context;
  if(message.command==="execute"&&!context.authorized_to_submit)
    return {status:context.status==="reconciliation_only"?"reconciliation_only":"follow_not_authorized"};
  if (!/^@[a-z0-9_]{1,15}$/.test(context.account)||!/^\w{1,15}$/.test(context.target)||
      !/^[1-9]\d{0,23}$/.test(context.uid)||context.profile_url!=="https://x.com/"+context.target)
    throw Error("工作台未返回唯一原对象");
  const key="ym_follow:"+message.day+":"+message.id;
  let binding=(await chrome.storage.session.get(key))[key];
  let tab=binding?await chrome.tabs.get(binding.tab_id).catch(()=>null):null;
  if (tab&&(tab.incognito||tab.windowId!==sender.tab.windowId)) throw Error("原关注单标签不在本工作台的日常 Chrome 窗口");
  if(message.command==="execute"&&!tab)return {status:"profile_unconfirmed"};
  if (message.command==="focus"&&(!tab||context.status!=="reconciliation_only"||
      context.action?.execution_config_at_intent?.mode==="chrome_follow_once"||
      context.execution_lane?.enabled!==true||binding.focus_consumed||message.issued_at!==context.action?.prepared_at||
      context.action?.before?.browser?.tab_id!==tab.id)) return {status:"reconciliation_only"};
  if (!tab) {
    tab=await chrome.tabs.create({windowId:sender.tab.windowId,active:false,url:"about:blank"});
    binding={tab_id:tab.id};
    await chrome.storage.session.set({[key]:binding});
    stops.set(tab.id,null);
    await chrome.tabs.update(tab.id,{url:context.profile_url});
    // Wait for this one navigation to settle; the operator can retry a DOM
    // read if the page is still rendering, without sending another request.
    for (let i=0;i<12;i++) {
      await waiting(400);
      tab=await chrome.tabs.get(tab.id);
      if(stops.get(tab.id)?.reason||tab.status==="complete"&&tab.url&&tab.url!=="about:blank")break;
    }
  }
  if (!stops.has(tab.id)) stops.set(tab.id,null);
  const network=stops.get(tab.id);
  if (network?.reason) return relationFollowCall(message,"follow_stop",{reason:network.reason});
  if (tab.status!=="complete"||!tab.url||tab.url==="about:blank") return {status:"loading"};
  if (new URL(tab.url).origin!=="https://x.com") return {status:"wrong_page"};
  const [entry]=await chrome.scripting.executeScript({target:{tabId:tab.id,frameIds:[0]},
    func:relationFollowRead,args:[context]});
  const result=entry?.result;
  if (!result) return {status:"profile_unconfirmed"};
  const last=stops.get(tab.id);
  if (last?.reason||result.stop)
    return relationFollowCall(message,"follow_stop",{reason:last?.reason||result.stop});
  if (result.status!=="observed"||typeof entry.documentId!=="string") return {status:result.status};
  const {status,...read}=result;
  const browser_evidence={...read,tab_id:tab.id,document_id:entry.documentId};
  if(message.command==="execute")
    return submitObservedFollow(message,tab,entry,context,browser_evidence,
      evidence=>relationFollowCall(message,"begin_chrome_follow",{browser_evidence:evidence}));
  if (message.command==="focus") {
    const before=context.action.before;
    if (before.browser.document_id!==entry.documentId||read.viewer_relationship!=="not_following"||
        Date.now()-Date.parse(before.observed_at)>5*60*1000)
      return {status:"reconciliation_only"};
    await chrome.storage.session.set({[key]:{...binding,focus_consumed:true}});
    await chrome.tabs.update(tab.id,{active:true});
    return {status:"manual_action_tab_focused",task:context.task};
  }
  return relationFollowCall(message,context.status==="reconciliation_only"?"reconcile_follow":"observe_follow",{browser_evidence});
}

async function submitObservedFollow(message,tab,entry,context,browser_evidence,begin) {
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
  let tab, job, key, bindingKey, message;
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
    const response=await call({action:"next"});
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
    tab=await chrome.tabs.create({windowId:window.id,active:false,url:"about:blank"});
    bindingKey="ym_follow:"+key;
    await chrome.storage.session.set({[bindingKey]:{tab_id:tab.id}});
    stops.set(tab.id,null);
    await chrome.tabs.update(tab.id,{url:job.profile_url});
    reason="profile_unconfirmed";
    for(let attempt=0;attempt<20;attempt++){
      await waiting(500);
      const earlyStop=registry(tab.id);
      if(earlyStop){reason="access_stop";await relationFollowCall(message,"follow_stop",{reason:earlyStop});return;}
      const current=await chrome.tabs.get(tab.id);
      if(current.status!=="complete"||current.url==="about:blank")continue;
      if(new URL(current.url).origin!=="https://x.com"){reason="wrong_page";return;}
      const [entry]=await chrome.scripting.executeScript({target:{tabId:tab.id,frameIds:[0]},
        func:relationFollowRead,args:[job]});
      const seen=entry?.result, stopped=registry(tab.id)||seen?.stop;
      if(stopped){reason="access_stop";await relationFollowCall(message,"follow_stop",{reason:stopped});return;}
      if(seen?.status==="wrong_uid"||seen?.status==="wrong_account"||seen?.status==="wrong_page"){
        reason=seen.status;return;
      }
      if(entry?.frameId!==0||typeof entry.documentId!=="string"||seen?.status!=="observed")continue;
      if(seen.viewer_relationship!=="not_following"){reason="already_following";return;}
      const {status,...read}=seen;
      const result=await submitObservedFollow(message,tab,entry,job,
        {...read,tab_id:tab.id,document_id:entry.documentId},
        browser_evidence=>call({action:"begin",...scope,browser_evidence}));
      const stop=registry(tab.id);
      if(stop||result.status==="platform_stop_recorded"||result.status==="access_stop"){
        reason="access_stop";
        if(stop)await relationFollowCall(message,"follow_stop",{reason:stop});
      }
      else reason=result.status==="confirmed"?"relationship_readback_confirmed":"result_pending";
      return;
    }
  }finally{
    try{
      if(job&&call){
        const final=await call({action:"finish",task:job.task,lease:job.lease,reason}).catch(()=>null);
        if(tab&&final&&["confirmed","not_submitted","access_stop"].includes(final.status)){
          await chrome.tabs.remove(tab.id).catch(()=>{});
          if(bindingKey)await chrome.storage.session.remove(bindingKey).catch(()=>{});
        }
      }
    }finally{
      if(tab)stops.delete(tab.id);
      if(key)followJobs.delete(key);
      followDispatchBusy=false;
    }
  }
}
