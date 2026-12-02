const nightReviewJobs=new Set();

// Same fields as pyaireader/scripts/x_profile_fields.py; only explicit booleans count.
function nightProfileSignal(raw,expected,observed_at){
  if(typeof raw!=="string"||raw.length>262144)return null;
  try{
    const result=JSON.parse(raw)?.data?.user?.result;
    const name=result?.core?.screen_name||result?.legacy?.screen_name;
    if(typeof name!=="string"||name.toLowerCase()!==expected.target||result.rest_id!==expected.uid)return null;
    const values=[result.relationship_perspectives?.followed_by,result.legacy?.followed_by]
      .filter(value=>typeof value==="boolean");
    if(!values.length||values.some(value=>value!==values[0]))return null;
    return {uid:expected.uid,followed_by:values[0],observed_at};
  }catch{return null;}
}

async function observeNightReview(message,sender){
  if(engine()!=="chrome"||!/^\d{4}-\d{2}-\d{2}$/.test(message.day)||
    !Number.isSafeInteger(message.id)||message.id<1||typeof message.actor!=="string"||!message.actor.trim()||message.actor.length>64)
    throw Error("请选择日常 Chrome 中已领取的原夜审单");
  const ctx=await relationFollowCall(message,"night_review_context");
  if(!["awaiting_browser_observation","reconciliation_only"].includes(ctx.status))return ctx;
  if(ctx.review!==true||ctx.account!=="@ymtuanlive"||!/^[a-z0-9_]{1,15}$/.test(ctx.target)||
    !/^[1-9]\d{0,23}$/.test(ctx.uid)||ctx.profile_url!=="https://x.com/"+ctx.target)return {status:"profile_unconfirmed"};
  const tab=await chrome.tabs.create({windowId:sender.tab.windowId,active:false,url:"about:blank"});
  const debug={tabId:tab.id};
  const requests=new Map(), cached=new Set(), responses=[];
  let hooked=false, attached=false, started=null, requestStop=null, firstSignal=null;
  let frameId=null;
  const ownStop=()=>requestStop||stops.get(tab.id)?.reason||stops.get(tab.id)?.narrow?.at(-1)?.reason;
  const exact=url=>{
    try{
      const u=new URL(url);
      return ["https://x.com","https://api.x.com"].includes(u.origin)&&u.pathname.split("/").at(-1)==="UserByScreenName";
    }catch{return false;}
  };
  const getBody=id=>chrome.debugger.sendCommand(debug,"Network.getResponseBody",{requestId:id});
  const onEvent=(source,event,p)=>{
    if(source.tabId!==tab.id||!started)return;
    if(event==="Network.requestWillBeSent"&&p.frameId===frameId&&exact(p.request?.url)&&p.wallTime>=started/1000-0.05)
      requests.set(p.requestId,{valid:false});
    if(!requests.has(p.requestId))return;
    if(event==="Network.requestServedFromCache")cached.add(p.requestId);
    if(event==="Network.responseReceived"){
      const r=p.response;
      if(p.frameId!==frameId||!exact(r?.url))return;
      if([401,403,429].includes(r.status)){requestStop=r.status===401?"login":r.status===403?"forbidden":"rate_limit";return;}
      if(r.status===200&&!r.fromDiskCache&&!r.fromServiceWorker&&!r.fromPrefetchCache&&!cached.has(p.requestId))
        requests.get(p.requestId).valid=true;
    }
    if(event==="Network.loadingFinished"&&requests.get(p.requestId).valid&&!cached.has(p.requestId)){
      requests.delete(p.requestId);
      if(p.encodedDataLength>262144)return;
      responses.push(getBody(p.requestId).then(row=>{
        if(row.base64Encoded)return null;
        const signal=nightProfileSignal(row.body,ctx,new Date().toISOString());
        if(signal&&!firstSignal)firstSignal=Date.now();
        return signal;
      }).catch(()=>null));
    }
  };
  stops.set(tab.id,null);
  try{
    try{
      await chrome.debugger.attach(debug,"1.3");
      attached=true;
      frameId=(await chrome.debugger.sendCommand(debug,"Page.getFrameTree"))?.frameTree?.frame?.id;
      if(frameId){
        await chrome.debugger.sendCommand(debug,"Network.enable",{maxTotalBufferSize:524288,maxResourceBufferSize:262144});
        chrome.debugger.onEvent.addListener(onEvent);
        hooked=true;
      }
    }catch{/* If the browser cannot observe the response, only positive DOM evidence is eligible. */}
    started=Date.now();
    await chrome.tabs.update(tab.id,{url:ctx.profile_url});
    let observed;
    for(let n=0;n<24;n++){
      await waiting(500);
      if(ownStop())return await relationFollowCall(message,"night_review_stop",{reason:ownStop()});
      const current=await chrome.tabs.get(tab.id);
      if(current.status!=="complete"||current.url==="about:blank")continue;
      if(new URL(current.url).origin!=="https://x.com")return {status:"wrong_page"};
      const [entry]=await chrome.scripting.executeScript({target:{tabId:tab.id,frameIds:[0]},func:relationFollowRead,args:[ctx]});
      if(ownStop()||entry?.result?.stop)return await relationFollowCall(message,"night_review_stop",{reason:ownStop()||entry.result.stop});
      if(entry?.result?.status==="wrong_uid"||entry?.result?.status==="wrong_account")return {status:entry.result.status};
      if(entry?.frameId!==0||entry.result?.status!=="observed"||typeof entry.documentId!=="string")continue;
      observed=entry;
      if(entry.result.badge||firstSignal&&Date.now()-firstSignal>=1000||!hooked||ctx.status==="reconciliation_only")break;
    }
    if(!observed)return {status:"profile_unconfirmed"};
    // Last DOM read pins the tab/document and comes after the independent evidence.
    const found=await Promise.race([Promise.all(responses),waiting(1200).then(()=>[])]);
    const signals=found.filter(Boolean);
    const agreed=signals.length&&signals.every(s=>s.followed_by===signals[0].followed_by)?signals[0]:null;
    if(ownStop())return await relationFollowCall(message,"night_review_stop",{reason:ownStop()});
    const [final]=await chrome.scripting.executeScript({target:{tabId:tab.id,documentIds:[observed.documentId]},
      func:relationFollowRead,args:[ctx]});
    const stop=ownStop()||final?.result?.stop;
    if(stop)return await relationFollowCall(message,"night_review_stop",{reason:stop});
    if(final?.frameId!==0||final.documentId!==observed.documentId||final.result?.status!=="observed"||
      final.result.viewer_relationship!==observed.result.viewer_relationship)return {status:"profile_unconfirmed"};
    const {status,badge,...before}=final.result;
    return await relationFollowCall(message,"observe_night_review",{night_read:{
      browser:{...before,tab_id:tab.id,document_id:final.documentId},badge,
      profile_signal:ctx.status==="reconciliation_only"?null:agreed}});
  }finally{
    if(hooked)chrome.debugger.onEvent.removeListener(onEvent);
    if(attached)await chrome.debugger.detach(debug).catch(()=>{});
    stops.delete(tab.id);
    await chrome.tabs.remove(tab.id).catch(()=>{});
  }
}
