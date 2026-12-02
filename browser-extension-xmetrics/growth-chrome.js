const chromeGrowthJobs = new Set();
const growthStops = new Set(["login","challenge","forbidden","rate_limit"]);
const growthTerminal = new Set(["captured","stopped","access_stop"]);
const growthSettling = new Set(["loading","account_unconfirmed","page_unconfirmed",
  "profile_unconfirmed","uid_unconfirmed","thread_unconfirmed","latest_sort_unconfirmed"]);
const growthPrefix = "ym_growth:";
const growthHomePrefix = "ym_growth_home:";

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

function growthNetworkEvent(job,reason) {
  for(const read of growthReaders(job)){
    const evidence=stops.get(read.tab);
    const entries=[evidence,...(evidence?.narrow||[]).slice().reverse()];
    const matching=entries.find(event=>growthStops.has(event?.reason)&&(!reason||event.reason===reason));
    if(matching)return {event:matching,surface:read===job.root?"thread":"profile"};
  }
  return null;
}

function growthNetworkStop(job) {
  return growthNetworkEvent(job)?.event.reason||null;
}

function rememberGrowthStop(job,reason){
  const observed=growthNetworkEvent(job,reason);
  if(observed?.event.network)
    job.stopEvidence={reason,surface:observed.surface,http_status:observed.event.http_status,network:observed.event.network};
  return job.stopEvidence?.reason===reason?job.stopEvidence:undefined;
}

function growthUrl(url) {
  try {
    const u=new URL(url);
    return u.origin+u.pathname.toLowerCase().replace(/\/$/,"");
  } catch { return null; }
}

async function growthTab(job,reader,expected,save,before) {
  // Persist the reservation before creating a tab. A lost create/navigation
  // response is not permission to create a replacement.
  await save();
  if(!await before())return;
  const tab=await chrome.tabs.create({windowId:job.windowId,url:"about:blank",active:false});
  reader.tab=tab.id;
  reader.owned=true;
  await save();
  stops.set(tab.id,null);
  if(!await before())return;
  reader.navRequested=true;
  await save();
  if(growthNetworkStop(job))return;
  await chrome.tabs.update(tab.id,{url:expected});
}

async function growthProbe(job,read,args,sortStep) {
  if(!read.tab)return {status:"original_tab_unconfirmed"};
  const tab=await chrome.tabs.get(read.tab).catch(()=>null);
  if(!tab||tab.incognito||tab.windowId!==job.windowId)return {status:"wrong_page"};
  if(tab.status!=="complete"||tab.pendingUrl)return {status:"loading"};
  if(!tab.url||tab.url==="about:blank")return {status:read.navRequested?"loading":"original_tab_unconfirmed"};
  if(!tab.url.startsWith("https://x.com/"))return {status:"wrong_page"};
  if(!stops.has(tab.id))stops.set(tab.id,null);
  try {
    const target=sortStep||args.threadAnchor?{tabId:tab.id,documentIds:[read.document]}:{tabId:tab.id,frameIds:[0]};
    const [entry]=await chrome.scripting.executeScript({target,func:chromeGrowthVisible,args:[{...args,sortStep}]});
    if(entry?.frameId!==0||typeof entry.result!=="string")return {status:"page_unconfirmed"};
    const result=JSON.parse(entry.result);
    return {...result,document:entry.documentId,seenUrl:tab.url};
  } catch { return {status:sortStep?"sort_action_unconfirmed":"browser_tab_error"}; }
}

function replyEvidence(job){
  const scan=job.replyScan;
  return {url:job.source,account:job.account,text:scan.text,sort:"latest_confirmed",
    replies:Object.values(scan.replies),context_unconfirmed:scan.context};
}

function growthReplyDiagnostic(job){
  const viewports=job.replyScan?.diagnostics;
  if(!viewports?.length)return undefined;
  return {viewports,end_reason:job.replyScan.reason||null};
}

function growthExplicitZero(diagnostic){
  const viewports=diagnostic?.viewports||[];
  const reported=viewports.map(v=>v.root_reply_count).filter(Number.isSafeInteger);
  return reported.includes(0)&&reported.every(n=>n===0)&&viewports.every(v=>{
    const r=v.rejected;
    return r&&!r.author_header&&!r.permalink&&!r.author_identity&&!r.reply_text;
  });
}

async function scanGrowthReplies(job,args,first,save,before,preview){
  const scan=job.replyScan, root=job.root;
  const anchor=()=>({...args,threadAnchor:{href:scan.href,previous:scan.previous}});
  const stopFor=result=>growthNetworkStop(job)||(growthStops.has(result.status)?result.status:null)||
    (result.status==="account_mismatch"?"wrong_account":null);
  while(!scan.reason&&Date.now()<scan.deadline){
    if(!await before())return null;
    if(scan.advance){
      const wait=scan.advance.readyAt-Date.now();
      if(wait>0){await waiting(wait);continue;}
    }
    if(!scan.needsScroll){
      const page=first||await growthProbe(job,root,anchor());
      first=null;
      const stop=stopFor(page);
      if(stop)return {stop};
      if(page.status!=="thread"){
        if(!growthSettling.has(page.status))return {stop:page.status==="wrong_page"?"wrong_page":"thread_unconfirmed"};
        scan.lastState=page.status;
        await waiting(400);continue;
      }
      if(page.document!==scan.document||page.href!==scan.href)return {stop:"wrong_page"};
      if(scan.advance&&!scan.advance.confirmed&&page.scroll_y===scan.advance.from)
        return {stop:"thread_unconfirmed"};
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
      scan.viewports++;
      scan.diagnostics??=[];
      if(page.reply_diagnostic)scan.diagnostics.push(page.reply_diagnostic);
      scan.empty=added?0:scan.empty+1;
      const replies=replyEvidence(job).replies;
      const authors=new Set(replies.map(row=>new URL(row.url).pathname.split("/")[1].toLowerCase()));
      scan.preview=added>0&&authors.size>=3;
      scan.needsScroll=true;
      if(replies.length===60)scan.reason="reply_limit";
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
    scan.advance={from:scan.offset,readyAt:Date.now()+1200,confirmed:false};
    scan.needsScroll=false;
    await save();
    const lateStop=growthNetworkStop(job);
    if(lateStop)return {stop:lateStop};
    const advanced=await growthProbe(job,root,anchor(),"thread_scroll");
    const stop=stopFor(advanced);
    if(stop)return {stop};
    if(advanced.status!=="thread_scroll_requested"||advanced.document!==scan.document)
      return {stop:advanced.status==="wrong_page"?"wrong_page":"thread_unconfirmed"};
    scan.advance.confirmed=true;
    scan.advance.readyAt=Date.now()+1200;
    await save();
  }
  if(!scan.reason)return {stop:scan.lastState==="latest_sort_unconfirmed"?"latest_sort_unconfirmed":"thread_unconfirmed"};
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
    steps:0,stalled:0,pending:null,initialUntil:Date.now()+8000});
  for(const row of result.rows||[]){
    if(!/^[1-9]\d{14,19}$/.test(row.id)||!Number.isFinite(Date.parse(row.timestamp)))continue;
    if(activity.rows[row.id]){
      if(row.reply)activity.rows[row.id]=row;
    } else if(Object.keys(activity.rows).length<limit)activity.rows[row.id]=row;
  }
  const count=Object.keys(activity.rows).length;
  if(count>=limit){read.result=activityResult(read,true,"sample_limit");return null;}
  if(activity.pending){
    if(count===activity.pending.count&&Date.now()<activity.pending.until)return null;
    activity.stalled=count>activity.pending.count?0:activity.stalled+1;
    activity.pending=null;
  } else if(!count&&!activity.steps&&Date.now()<activity.initialUntil) return null;
  if(activity.steps>=4&&activity.stalled>=2){read.result=activityResult(read,true,"no_new_posts");return null;}
  if(activity.steps>=5){read.result=activityResult(read,true,"scroll_limit");return null;}
  if(!await before())return null;
  activity.steps++;
  activity.pending={count,until:Date.now()+6000};
  await save();
  const preStop=growthNetworkStop(job);
  if(preStop)return preStop;
  const scrolled=await growthProbe(job,read,{...args,uid:activity.uid},"activity_scroll");
  const stop=growthNetworkStop(job)||(growthStops.has(scrolled.status)?scrolled.status:null);
  if(stop)return stop;
  if(scrolled.status==="account_mismatch")return "wrong_account";
  if(scrolled.status!=="activity_scroll_requested"||
     (scrolled.from===scrolled.to&&activity.steps===1&&!count)) {
    // No additional action after an unconfirmed scroll. Do not turn initial
    // empty markup into a measured timeline.
    read.result=activityResult(read,false,"scroll_unconfirmed");
  }
  return null;
}

async function growthCleanup(job,save,key) {
  for(const read of growthReaders(job)){
    if(!read.owned||!read.tab||read.cleanup)continue;
    const tab=await chrome.tabs.get(read.tab).catch(()=>null);
    if(!tab){read.cleanup="missing";await save();continue;}
    // Keep unproven/reassigned tabs and their binding; never close an adopted
    // tab or a different document now occupying the same tab.
    const url=tab.url;
    if(tab.pendingUrl&&growthUrl(tab.pendingUrl)===read.url)continue;
    let proven=!tab.incognito&&tab.windowId===job.windowId&&!tab.pendingUrl;
    if(proven&&url==="about:blank"&&!read.navRequested) {
      proven=true;
    } else if(proven&&url===read.seenUrl&&read.document&&growthUrl(url)===read.url) {
      const [entry]=await chrome.scripting.executeScript({target:{tabId:read.tab,documentIds:[read.document]},
        func:expected=>location.href===expected,args:[url]}).catch(()=>[]);
      proven=entry?.documentId===read.document&&entry?.result===true;
    } else if(proven&&!read.document&&growthUrl(url)===read.url) {
      // A stop can be observed before a document can be injected. The original
      // browser-owned tab, unchanged window and exact requested URL are the proof.
      proven=read.navRequested===true;
    } else proven=false;
    if(!proven){read.cleanup="ownership_unconfirmed";await save();continue;}
    const removed=await chrome.tabs.remove(read.tab).then(()=>true,()=>false);
    if(removed){read.cleanup="closed";await save();}
  }
  if(growthReaders(job).every(read=>!read.owned||!read.tab||read.cleanup)){
    for(const read of growthReaders(job))if(read.tab)stops.delete(read.tab);
    if(growthReaders(job).some(read=>read.cleanup==="ownership_unconfirmed")){
      job.cleanupDone=true;await save();
    } else await chrome.storage.session.remove(key);
  }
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
    root,authors:context.authors||null,readers:Object.create(null),sort:{}});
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
      job=newJob(claim,window.id,{tab:null,url});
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
    job.finish={action,reason};await save();
    const result=await growthCall(day,action,{...core,...(reason?{reason}:{}),profiles:growthProfiles(job),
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
      let thread;
      const args={...expected,mode:"thread",path:new URL(job.source).pathname};
      if(!job.replyScan){
        job.threadDeadline??=Date.now()+11000;
        await save();
        while(Date.now()<job.threadDeadline){
          if(!await before())return interrupted;
          const result=await growthProbe(job,job.root,args);
          const stop=growthNetworkStop(job)||(growthStops.has(result.status)?result.status:null);
          if(result.document){job.root.document=result.document;job.root.seenUrl=result.seenUrl;}
          if(stop)return finish("stop",stop);
          if(result.status==="account_mismatch")return finish("stop","wrong_account");
          if(result.status==="thread"){thread=result;break;}
          if(!growthSettling.has(result.status))return finish("stop",
            result.status==="browser_tab_error"?"browser_tab_error":"wrong_page");
          const step=result.status==="latest_sort_unconfirmed"?result.sortReady:null;
          if((step==="open"||step==="latest")&&!job.sort[step]&&job.root.document){
            if(!await before())return interrupted;
            job.sort[step]=true;await save();
            const lateStop=growthNetworkStop(job);
            if(lateStop)return finish("stop",lateStop);
            // Bind the action to the document that advertised this precise sort control.
            const action=await growthProbe(job,job.root,args,step);
            if(growthStops.has(action.status))return finish("stop",action.status);
            if(action.status==="account_mismatch")return finish("stop","wrong_account");
          }
          job.lastThreadState=result.status;await save();
          await waiting(400);
        }
        if(!thread)return finish("stop",job.lastThreadState||"thread_not_ready");
        if(typeof thread.document!=="string"||growthUrl(thread.href)!==job.source||!thread.root?.text)
          return finish("stop","thread_unconfirmed");
        job.replyScan={document:thread.document,href:thread.href,text:thread.root.text,
          context:thread.context_unconfirmed,replies:{},previous:[],viewports:0,empty:0,deadline:Date.now()+45000};
        await save();
      }
      const scanned=await scanGrowthReplies(job,args,thread,save,before,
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
  job.profileDeadline??=Date.now()+44500;
  await save();
  const valid=author=>authorPattern.test(author)&&"@"+author!==job.account;
  if(!job.authors.every(valid))throw Error("回执的作者不属于本次资料范围");
  if(!Number.isInteger(job.sampleLimit)||job.sampleLimit<1||job.sampleLimit>40)throw Error("缺本班策略的活动样本上限");
  const record=async()=>{
    const pending=job.authors.filter(author=>job.readers[author]?.result&&!job.readers[author]?.recorded);
    if(!pending.length)return;
    const result=await growthCall(day,"profile_progress",{...core,
      profiles:Object.fromEntries(pending.map(author=>[author,job.readers[author].result]))});
    if(result.status!=="profiles_pending")throw Error("工作台未接收作者资料回执");
    for(const author of pending)job.readers[author].recorded=true;
    await save();
  };
  while(Date.now()<job.profileDeadline){
    if(!await before())return interrupted;
    await record();
    for(const author of job.authors){
      let read=job.readers[author];
      if(!read){
        const url=profileUrl(author);
        read=job.readers[author]={tab:null,url};
        if(job.adoptedProfiles){read.result={state:"original_tab_unconfirmed"};await save();continue;}
        try { await growthTab(job,read,url,save,before); }
        catch(error){
          if(interrupted)return interrupted;
          if(!read.tab||!read.navRequested)read.result={state:"browser_tab_error"};
          await save();
        }
        if(interrupted)return interrupted;
      }
      if(read.result)continue;
      const prior=growthNetworkStop(job);
      if(prior)return finish("stop",prior);
      const args={...expected,mode:"profile",path:"/"+author+"/with_replies",handle:author};
      const result=await growthProbe(job,read,args);
      if(result.document){read.document=result.document;read.seenUrl=result.seenUrl;}
      const stop=growthNetworkStop(job)||(growthStops.has(result.status)?result.status:null);
      if(stop)return finish("stop",stop);
      if(result.status==="account_mismatch")return finish("stop","wrong_account");
      if(result.status==="profile"){
        const blocked=await growthActivity(job,read,args,result,job.sampleLimit,save,before);
        if(interrupted)return interrupted;
        if(blocked)return finish("stop",blocked);
      } else if(growthSettling.has(result.status))read.lastState=result.status;
      else read.result=read.activity?activityResult(read,false,"document_changed"):{state:result.status};
      await save();
      if(read.result)await record();
    }
    if(job.authors.every(author=>job.readers[author]?.result))break;
    await waiting(500);
  }
  for(const author of job.authors){
    const read=job.readers[author]??(job.readers[author]={tab:null,url:profileUrl(author)});
    read.result??=read.activity?activityResult(read,false,"deadline"):{state:read.lastState||"response_incomplete"};
  }
  await save();
  if(!await before())return interrupted;
  return finish("complete");
}

async function pollGrowthObservation(){
  if(reloading||chromeGrowthJobs.size||engine()!=="chrome")return;
  const lock="growth_dispatch";
  chromeGrowthJobs.add(lock);
  let permit;
  try{
    if(!await pairingToken())return;
    const day=growthDate();
    const stored=(await chrome.storage.session.getKeys())
      .filter(key=>key.startsWith(growthPrefix)||key.startsWith(growthHomePrefix));
    for(const key of stored){
      const saved=(await chrome.storage.session.get(key))[key];
      if(!saved||saved.cleanupDone)continue;
      const [,businessDay,id,batch]=key.split(":");
      if(saved.terminal){
        await growthCleanup(saved,()=>chrome.storage.session.set({[key]:saved}),key);
        continue;
      }
      if(key.startsWith(growthHomePrefix)){
        await growthHome(businessDay,Number(id),Number(batch||1),saved);
        return;
      }
      const candidate=businessDay+":"+id;
      if(chromeGrowthJobs.has(candidate))return;
      permit=candidate;chromeGrowthJobs.add(permit);
      await chromeGrowthCommand({day:businessDay,id:Number(id),command:"dispatch"},null);
      return;
    }
    const answer=await growthCall(day,"next",{home_refill:true});
    if(answer.business_day!==day||reloading)return;
    if(Number.isSafeInteger(answer.home?.run)&&Number.isSafeInteger(answer.home.batch)&&answer.home.batch>0){
      await growthHome(day,answer.home.run,answer.home.batch,null);
      return;
    }
    if(!Number.isSafeInteger(answer.job?.id))return;
    const candidate=day+":"+answer.job.id;
    if(chromeGrowthJobs.has(candidate))return;
    permit=candidate;chromeGrowthJobs.add(permit);
    await chromeGrowthCommand({day,id:answer.job.id,phase:answer.job.phase,command:"dispatch"},null);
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
    job={root:{url,tab:null},readers:{},windowId:window.id,lease:packet.lease,deadline:Date.now()+28000};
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
    job.finish=reason;await save();
    const result=await growthCall(day,"home_finish",{...core,batch,reason,stop_evidence:observed});
    if(result.status!=="observing")await terminal(result.status);
  };
  const before=async()=>{
    const current=await growthCall(day,"home_check",{...core,batch});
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
    try { await growthTab(job,job.root,url,save,before); }
    catch(error) {
      if(job.terminal)return;
      if(!job.root.tab||!job.root.navRequested){await finish("browser_tab_error");return;}
    }
  }
  if(job.terminal)return;
  if(!job.root.tab){await finish("original_tab_unconfirmed");return;}
  const args={origin:"https://x.com",account:"@ymtuanlive",mode:"home",path:"/home"};
  const initial=await before();
  if(!initial)return;
  let seen=initial.receipt?.viewports||0;
  while(Date.now()<job.deadline){
    const current=await before();
    if(!current)return;
    seen=current.receipt?.viewports||0;
    if(seen>=9){await finish("viewport_limit");return;}
    const result=await growthProbe(job,job.root,args);
    if(result.document){
      if(job.root.document&&job.root.document!==result.document){await finish("wrong_page");return;}
      job.root.document=result.document;job.root.seenUrl=result.seenUrl;
    }
    const stop=growthNetworkStop(job)||(growthStops.has(result.status)?result.status:null);
    if(stop){await finish(stop);return;}
    if(result.status==="account_mismatch"){await finish("wrong_account");return;}
    if(result.status!=="home"||!job.root.document){
      if(!growthSettling.has(result.status)){await finish(result.status==="browser_tab_error"?"browser_tab_error":"wrong_page");return;}
      job.lastState=result.status;await save();await waiting(400);continue;
    }
    // A viewport received by SQLite must not be counted twice when a local
    // reply is lost. Its next scroll is recorded separately before touching the page.
    if(seen<1||job.scrolledThrough===seen){
      const viewport=seen+1;
      const roots=result.cards.slice(0,60).map(card=>({url:"https://x.com"+card.path,text:card.text}));
      const report=await growthCall(day,"home_scan",{...core,viewport,roots});
      seen=report.viewports;
      if(report.matching_sources>=9){await finish("root_limit");return;}
      if(seen>=9){await finish("viewport_limit");return;}
    }
    if(job.scrollRequested===seen&&job.scrolledThrough!==seen){
      await finish("observation_window_elapsed");return;
    }
    if(!await before())return;
    job.scrollRequested=seen;await save();
    const lateStop=growthNetworkStop(job);
    if(lateStop){await finish(lateStop);return;}
    const advance=await growthProbe(job,job.root,args,"home_scroll");
    const advanceStop=growthNetworkStop(job)||(growthStops.has(advance.status)?advance.status:null);
    if(advanceStop){await finish(advanceStop);return;}
    if(advance.status!=="home_scroll_requested"){await finish("page_unconfirmed");return;}
    if(advance.from===advance.to){await finish("feed_end");return;}
    job.scrolledThrough=seen;await save();
    await waiting(1200);
  }
  await finish(seen>0?"observation_window_elapsed":job.lastState==="account_unconfirmed"?"account_unconfirmed":"page_unconfirmed");
}
