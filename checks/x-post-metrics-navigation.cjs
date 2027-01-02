// The real transport and tab ledger, with only Chrome and the workbench stubbed.
const assert=require("node:assert/strict");
const {FakeClock,ChromeWorld,makeSandbox,makeJob,response}=require("./tab-pileup-recovery-20261215.cjs");

async function check(mode){
  const clock=new FakeClock(),world=new ChromeWorld(clock),job=makeJob("metrics",1);
  job.packet.direct_status_id=job.packet.status_id;
  const finishes=[],reads=[];
  const sandbox=makeSandbox(world,clock,{
    fetch:async (_url,{body})=>{
      const message=JSON.parse(body);
      if(message.action==="next"||message.action==="claim")return response(200,{job});
      assert.equal(message.action,"finish");
      finishes.push(message);
      return response(200,{ok:true});
    },
  });
  let clicks=0;
  if(mode==="badge"||mode==="narrow_core"){
    const badgeEndpoint="/i/api/graphql/I7FbT7Bfw_If9nT5q6PUQQ/ViewerBadgeCounts";
    const coreEndpoint="/i/api/graphql/I7FbT7Bfw_If9nT5q6PUQQ/TweetDetail";
    const narrow={
      reason:"rate_limit",http_status:429,
      endpoint:mode==="badge"?badgeEndpoint:coreEndpoint,
      network:{request_type:"page_api",observed_at:"2026-12-15T12:00:00.000Z"},
    };
    const updateTab=world.chrome.tabs.update;
    world.chrome.tabs.update=async (id,change)=>{
      const tab=await updateTab(id,change);
      if(change.url===job.packet.permalink)sandbox.stops.set(id,{narrow:[narrow]});
      return tab;
    };
  }
  if(mode==="replace"||mode==="replace_pending"){
    const originalExecute=world.chrome.scripting.executeScript;
    let replaced=false;
    world.chrome.scripting.executeScript=async req=>{
      const out=await originalExecute(req);
      const targetTab=world.tabs.get(req.target.tabId);
      if(!replaced&&req.files?.includes("x-post-metrics-reader.js")&&targetTab?.url===job.packet.permalink+"/analytics"){
        replaced=true;
        if(mode==="replace_pending"){
          targetTab.pendingUrl=job.packet.permalink+"/analytics";
          targetTab.status="loading";
          targetTab.documentId="doc-replacement-pending";
        }else{
          world.completeTab(targetTab,job.packet.permalink+"/analytics");
        }
      }
      return out;
    };
    if(mode==="replace_pending"){
      const originalGet=world.chrome.tabs.get;
      let pendingGets=0;
      world.chrome.tabs.get=async id=>{
        const tab=world.tabs.get(id);
        if(replaced&&tab?.pendingUrl){
          pendingGets++;
          if(pendingGets>=3){
            tab.pendingUrl=undefined;
            tab.status="complete";
          }
        }
        return originalGet(id);
      };
    }
  }
  world.metricsRead=(tab,method,packet,exact)=>{
    const href=packet.permalink+"/analytics";
    if(method==="readPermalink")return {
      permalink:packet.permalink,status_id:packet.status_id,author:packet.account,
      metrics:{views:{count:53},analytics_href:href},evidence:{},
    };
    if(method==="openAnalytics"){
      clicks++;
      if(mode==="absent")return {reason:"analytics_entry_absent"};
      if(mode==="spa")tab.url=href;
      else world.completeTab(tab,mode==="wrong"?href.replace("/status/","/other/"):
        mode==="login"?"https://x.com/i/flow/login":href);
      world.emit("tabUpdated",tab.id,{url:tab.url,status:"complete"},{...tab});
      if(mode==="taken")world.focusWindow(tab.windowId);
      if(mode==="rate")sandbox.stops.set(tab.id,{reason:"x_safety_cooldown",http_status:429});
      if(mode==="detached")throw Error("No document with id abc in tab with id 1");
      return {opened:true};
    }
    assert.equal(method,"readAnalyticsDetail");
    assert.equal(exact,href);
    reads.push(tab.documentId);
    return {numbers:{impressions:{count:79,source:"analytics_detail_page"}},
      backend_url:href,detail_state:"observed"};
  };
  await sandbox.metricsTransport.poll();
  assert.equal(finishes.length,1);
  const result=finishes[0];
  if(mode==="narrow_core"){
    assert.equal(result.outcome,"stop",JSON.stringify(result));
    assert.equal(result.reason,"rate_limit");
    assert.equal(result.detail.endpoint,"/i/api/graphql/I7FbT7Bfw_If9nT5q6PUQQ/TweetDetail");
    assert.equal(clicks,0);
    assert.equal(world.userClosed.length,0);
    assert.equal([...world.tabs.values()].filter(t=>t.origin!=="user").length,0,"narrow_core leaked a tab");
    console.log("PASS",mode,result.reason);
    return;
  }
  assert.equal(result.outcome,"capture",JSON.stringify(result));
  assert.equal(result.capture.metrics.views.count,53);
  assert.equal(clicks,1);
  assert.equal(world.userClosed.length,0);
  const metrics=result.capture.metrics;
  if(mode==="badge"){
    assert.deepEqual(result.capture.evidence.observed_request_errors?.[0]?.endpoint,
      "/i/api/graphql/I7FbT7Bfw_If9nT5q6PUQQ/ViewerBadgeCounts");
  }
  if(["spa","new","detached","replace","replace_pending","badge"].includes(mode)){
    assert.equal(metrics.impressions,79,mode+": "+metrics.impressions_unavailable);
    assert.equal(reads.length,1);
    assert.equal(metrics.impressions_source,"analytics_detail_page");
    assert.equal(result.capture.evidence.backend_url,job.packet.permalink+"/analytics");
  }else{
    assert.equal(reads.length,0,mode);
    assert.ok(metrics.impressions==null);
    const reasons={rate:"x_safety_cooldown",login:"x_login_required",absent:"analytics_entry_absent"};
    if(reasons[mode])assert.equal(metrics.impressions_unavailable,reasons[mode]);
    else assert.ok(metrics.impressions_unavailable);
  }
  if(mode!=="taken")assert.equal([...world.tabs.values()].filter(t=>t.origin!=="user").length,0,mode+" leaked a tab");
  console.log("PASS",mode,metrics.impressions??metrics.impressions_unavailable);
}
(async()=>{
  for(const mode of ["new","spa","detached","replace","replace_pending","badge","narrow_core","wrong","login","rate","taken","absent"])await check(mode);
})().catch(error=>{console.error(error);process.exitCode=1;});
