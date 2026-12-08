const chromeGrowthJobs = new Set();
const growthStops = new Set(["login","challenge","forbidden","rate_limit"]);

async function growthCall(day,action,body = {}) {
  const token=await pairingToken();
  if(!token)throw Error("请先在原工作台配对当前 Chrome");
  const response=await fetch(ORIGIN+"/api/days/"+day+"/growth-observation/next",{method:"POST",cache:"no-store",
    headers:{"Content-Type":"application/json","X-YM-Extension-Pairing":token},
    body:JSON.stringify({actor:"采集",chrome:{action,...body}})});
  const value=await response.json();
  if(!response.ok)throw Error(value?.error||"采样未受理");
  return value;
}

async function growthTab(windowId,url,onBound,foreground) {
  const tab=await chrome.tabs.create({windowId,url:"about:blank",active:foreground});
  await onBound(tab.id);
  stops.set(tab.id,null);
  await chrome.tabs.update(tab.id,{url});
  return tab.id;
}

async function growthRead(tabId,windowId,args) {
  for(let tick=0;tick<10;tick++) {
    const stop=stops.get(tabId);
    if(stop?.reason)return {status:stop.reason};
    const tab=await chrome.tabs.get(tabId).catch(()=>null);
    if(!tab||tab.incognito||tab.windowId!==windowId)return {status:"wrong_page"};
    if(tab.status==="complete"&&tab.url&&tab.url!=="about:blank") {
      if(new URL(tab.url).origin!=="https://x.com")return {status:"wrong_page"};
      const [entry]=await chrome.scripting.executeScript({target:{tabId,frameIds:[0]},func:chromeGrowthVisible,args:[args]});
      if(typeof entry?.result!=="string")return {status:"page_unconfirmed"};
      const result=JSON.parse(entry.result);
      if(stops.get(tabId)?.reason)return {status:stops.get(tabId).reason};
      if(result.status!=="loading")return result;
    }
    await waiting(400);
  }
  return {status:"loading"};
}

async function chromeGrowthCommand(message,sender) {
  const {day,id,command}=message;
  if(engine()!=="chrome")throw Error("增长采样只使用已配对的日常 Chrome");
  if(!/^\d{4}-\d{2}-\d{2}$/.test(day)||!Number.isSafeInteger(id)||id<1||
    !["open","read","stop"].includes(command))throw Error("缺原业务日、采样号或办理步骤");
  const windowId=sender.tab.windowId;
  const key="ym_growth:"+day+":"+id;
  let job=(await chrome.storage.session.get(key))[key];
  const save=()=>chrome.storage.session.set({[key]:job});
  if(command==="open") {
    if(job)return {status:"already_opened"};
    const claim=await growthCall(day,"claim",{id});
    if(claim.status!=="thread_pending")return claim;
    const match=/^https:\/\/x\.com\/([a-z0-9_]{1,15})\/status\/([1-9]\d{14,19})$/.exec(claim.source_url);
    if(!match||claim.account!=="@ymtuanlive")throw Error("工作台未签发确切原帖");
    job={lease:claim.lease,source:claim.source_url,account:claim.account,windowId,threadTab:null,authors:null,readers:{}};
    await save();
    await growthCall(day,"check",{id,lease:job.lease});
    await growthTab(windowId,job.source,async tabId=>{job.threadTab=tabId;await save();},true);
    return {status:"thread_opened",id};
  }
  if(!job||job.windowId!==windowId)return {status:"observation_already_claimed"};
  const core={id,lease:job.lease};
  const stop=async reason=>{
    const result=await growthCall(day,"stop",{...core,reason});
    for(const tab of [job.threadTab,...Object.values(job.readers).map(r=>r.tab)])if(tab)stops.delete(tab);
    await chrome.storage.session.remove(key);
    return result;
  };
  if(command==="stop")return stop("operator_cancelled");
  const current=await growthCall(day,"check",core);
  const expected={origin:"https://x.com",account:job.account};
  if(current.status==="thread_pending"){
    if(!job.threadTab)return {status:"observation_already_claimed"};
    const result=await growthRead(job.threadTab,windowId,{...expected,mode:"thread",path:new URL(job.source).pathname});
    if(growthStops.has(result.status))return stop(result.status);
    if(result.status==="account_mismatch")return stop("wrong_account");
    if(result.status!=="thread")return {status:result.status};
    const replies=[];
    const seen=new Set();
    for(const row of result.replies||[]){
      if(seen.has(row.id))continue;
      seen.add(row.id);
      replies.push({url:"https://x.com"+row.path,text:row.text,verified:row.verified});
    }
    const plan=await growthCall(day,"thread",{...core,thread:{url:job.source,account:job.account,text:result.root.text,
      sort:"latest_confirmed",replies,context_unconfirmed:result.context_unconfirmed}});
    job.authors=plan.authors;await save();
  }
  if(!job.authors&&current.status==="profiles_pending"&&Array.isArray(current.authors)){
    job.authors=current.authors;await save();
  }
  if(!Array.isArray(job.authors)||job.authors.length>3)return {status:"observation_already_claimed"};
  const profiles={};
  for(const author of job.authors){
    if(!/^[a-z0-9_]{1,15}$/.test(author)||"@"+author===job.account)throw Error("回执的作者不属于本次资料范围");
    await growthCall(day,"check",core);
    let read=job.readers[author];
    if(!read){
      read={tab:null};job.readers[author]=read;await save();
      await growthTab(windowId,"https://x.com/"+author+"/with_replies",async tabId=>{read.tab=tabId;await save();},false);
    }
    if(read.result){profiles[author]=read.result;continue;}
    if(read.tab){
      const result=await growthRead(read.tab,windowId,{...expected,mode:"profile",path:"/"+author+"/with_replies",handle:author});
      if(growthStops.has(result.status))return stop(result.status);
      if(result.status==="account_mismatch")return stop("wrong_account");
      read.result=result.status==="profile"?
        {state:"verified_follow_control",already_followed:false,uid:result.uid,rows:result.rows}:
        {state:result.status||"profile_unconfirmed"};
      await save();
      profiles[author]=read.result;
    }
  }
  const receipt=await growthCall(day,"complete",{...core,profiles});
  for(const tab of [job.threadTab,...Object.values(job.readers).map(r=>r.tab)])if(tab)stops.delete(tab);
  await chrome.storage.session.remove(key);
  return receipt;
}
