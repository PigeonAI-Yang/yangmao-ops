const followJobs = new Set();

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

function relationFollowRead(expected) {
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
    return {status:"observed",account:handles[0],profile_url:"https://x.com"+path.toLowerCase(),uid:match[1],
      viewer_relationship:match[2]==="follow"?"not_following":"following",observed_at:new Date().toISOString()};
  }
  return {status:"uid_unconfirmed"};
}

async function relationFollowCommand(message, sender) {
  if (engine()!=="chrome") throw Error("关注单使用已登录的日常 Chrome");
  if (!["observe","focus"].includes(message.command)||!/^\d{4}-\d{2}-\d{2}$/.test(message.day)||
      !Number.isSafeInteger(message.id)||message.id<1||typeof message.actor!=="string"||
      !message.actor.trim()||message.actor.length>64) throw Error("关注指令缺少原业务日、单号或办理人");
  const context=await relationFollowCall(message,"follow_context");
  if (!["awaiting_browser_observation","reconciliation_only"].includes(context.status)) return context;
  if (!/^@[a-z0-9_]{1,15}$/.test(context.account)||!/^\w{1,15}$/.test(context.target)||
      !/^[1-9]\d{0,23}$/.test(context.uid)||context.profile_url!=="https://x.com/"+context.target)
    throw Error("工作台未返回唯一原对象");
  const key="ym_follow:"+message.day+":"+message.id;
  let binding=(await chrome.storage.session.get(key))[key];
  let tab=binding?await chrome.tabs.get(binding.tab_id).catch(()=>null):null;
  if (tab&&(tab.incognito||tab.windowId!==sender.tab.windowId)) throw Error("原关注单标签不在本工作台的日常 Chrome 窗口");
  if (message.command==="focus"&&(!tab||context.status!=="reconciliation_only"||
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
