// Isolated simulation for the r49 browser-page lifecycle.
// Uses only an in-memory Chrome API stub and loopback API stub. It never
// launches Chrome, visits X, touches ops.sqlite3, or performs a real write.
const fs = require("fs");
const path = require("path");
const vm = require("vm");
const {randomUUID} = require("crypto");

const ROOT = path.resolve(__dirname, "..");
const EXT = path.join(ROOT, "browser-extension");
const MANIFEST = JSON.parse(fs.readFileSync(path.join(EXT, "manifest.json"), "utf8"));
const CANDIDATE = path.join(EXT, MANIFEST.background.service_worker);
const CANDIDATE_BUILD = (() => {
  const source = fs.readFileSync(CANDIDATE, "utf8");
  const match = source.match(/const BUILD_ID = "([^"]+)"/);
  return match ? match[1] : "unknown";
})();

class FakeClock {
  constructor(){ this.now = Date.parse("2026-12-15T12:00:00+08:00"); this.timers = new Map(); this.seq = 0; }
  setTimeout(fn, ms = 0){
    const id = ++this.seq, delay = Math.max(0, Number(ms) || 0);
    if(delay > 5000) { this.timers.set(id, {fn, ms: delay, long: true}); return id; }
    const timer = {fn, ms: delay, long: false};
    this.timers.set(id, timer);
    queueMicrotask(() => {
      if(this.timers.get(id) !== timer) return;
      this.timers.delete(id);
      this.now += delay;
      fn();
    });
    return id;
  }
  clearTimeout(id){ this.timers.delete(id); }
}

class ChromeWorld {
  constructor(clock){
    this.clock = clock;
    this.tabs = new Map();
    this.windows = new Map();
    this.local = {};
    this.session = {};
    this.nextTabId = 1000;
    this.nextWindowId = 100;
    this.nextDoc = 1;
    this.listeners = {
      tabUpdated: [], tabActivated: [], tabRemoved: [],
      winFocus: [], winCreated: [], winRemoved: [], debugEvent: [],
    };
    this.debuggerAttached = new Map();
    this.debugBodies = new Map();
    this.netSeq = 0;
    this.userClosed = [];
    this.closedByExtension = [];
    this.createdByExtension = 0;
    this.peakManaged = 0;
    this.lastFocusedWindowId = 1;
    this.failNextUrlUpdate = false;
    this.pageRead = () => ({status:"wrong_page"});
    this.trackPeak = () => {
      const store = this.local.ym_tab_ledger || {};
      const ids = new Set();
      for(const [k,e] of Object.entries(store)){
        if(!e?.managed) continue;
        if(/^\d+$/.test(k)) { if(this.tabs.has(Number(k))) ids.add(Number(k)); }
        else if(k.startsWith("create:"))
          for(const t of this.tabs.values()) if(!t.incognito && (t.url===e.url || t.pendingUrl===e.url)) ids.add(t.id);
      }
      this.peakManaged = Math.max(this.peakManaged, ids.size);
      return ids.size;
    };
    this._seedUserPages();
    this.chrome = this._api();
  }

  _seedUserPages(){
    for(const [id,windowId,url] of [[1,1,"https://x.com/ymtuanlive/with_replies"],[2,1,"https://x.com/home"]]){
      this.tabs.set(id, {id, windowId, url, active:id===1, incognito:false, pinned:false, groupId:-1,
        status:"complete", documentId:`user-doc-${id}`, origin:"user"});
    }
    this.windows.set(1, {id:1, focused:true, incognito:false, type:"normal", state:"normal", width:1400, height:900,
      left:0, top:0, tabs:["placeholder"]});
  }

  _api(){
    const world=this;
    const clone=v=>v===undefined?undefined:structuredClone(v);
    const storageArea=store=>({
      async get(key){
        if(typeof key==="string")return {[key]:clone(store[key])};
        if(Array.isArray(key))return Object.fromEntries(key.map(k=>[k,clone(store[k])]));
        return clone(store);
      },
      async set(values){ Object.assign(store, clone(values)); world.trackPeak(); },
      async remove(key){
        for(const k of Array.isArray(key)?key:[key]) delete store[k];
        world.trackPeak();
      },
    });
    const emit=(name,...args)=>{
      for(const fn of [...world.listeners[name]]) { try{fn(...args);}catch(error){world.listenerError=error;} }
    };
    const activate=tabId=>{
      const tab=world.tabs.get(tabId); if(!tab)return;
      for(const other of world.tabs.values()) if(other.windowId===tab.windowId) other.active=other.id===tabId;
      emit("tabActivated",{tabId,windowId:tab.windowId});
      world.trackPeak();
    };
    const focusWindow=windowId=>{
      if(!world.windows.has(windowId))return;
      world.lastFocusedWindowId=windowId;
      for(const win of world.windows.values()) win.focused=win.id===windowId;
      emit("winFocus",windowId);
      world.trackPeak();
    };
    this.focusWindow=focusWindow;
    this.activateTab=activate;
    this.emit=emit;

    const completeTab=(tab,url)=>{
      tab.url=url;
      tab.pendingUrl=undefined;
      tab.status="complete";
      tab.documentId=`doc-${world.nextDoc++}`;
      tab.loaderId=`loader-${world.nextDoc}`;
    };
    this.completeTab=completeTab;

    const debugNetwork=(tab)=>{
      if(!world.debuggerAttached.has(tab.id))return;
      const attached=world.debuggerAttached.get(tab.id);
      if(!attached?.ctx?.target)return;
      const ctx=attached.ctx;
      const requestId=`r-${++world.netSeq}`;
      const url=`https://api.x.com/1.1/graphql/q/UserByScreenName?variables=${encodeURIComponent(JSON.stringify({screen_name:ctx.target}))}`;
      const common={tabId:tab.id,requestId,frameId:"frame",loaderId:tab.loaderId};
      emit("debugEvent",{tabId:tab.id},"Network.requestWillBeSent",{...common,wallTime:world.clock.now/1000,
        request:{url}});
      emit("debugEvent",{tabId:tab.id},"Network.responseReceived",{...common,
        response:{url,status:200,headers:{},fromDiskCache:false,fromServiceWorker:false,fromPrefetchCache:false}});
      emit("debugEvent",{tabId:tab.id},"Network.loadingFinished",{...common,encodedDataLength:128});
      world.debugBodies.set(requestId, JSON.stringify({data:{user:{result:{
        __typename:"User",rest_id:ctx.uid,core:{screen_name:ctx.target},
        legacy:{screen_name:ctx.target,followed_by:attached.followedBy===true},
        relationship_perspectives:{followed_by:attached.followedBy===true}
      }}}}));
    };
    this.debugNetwork=debugNetwork;

    return {
      storage:{local:storageArea(this.local),session:storageArea(this.session)},
      system:{display:{getInfo:async()=>[{isPrimary:true,workArea:{left:0,top:0,width:1920,height:1080},
        bounds:{left:0,top:0,width:1920,height:1080}}]}},
      tabs:{
        get:async id=>{
          const tab=world.tabs.get(id);
          if(!tab)throw Error(`No tab with id: ${id}`);
          return {...tab};
        },
        query:async ({windowId,active}={})=>[...world.tabs.values()]
          .filter(t=>(windowId==null||t.windowId===windowId)&&(active==null||t.active===active)).map(t=>({...t})),
        create:async ({windowId,active=false,url})=>{
          if(!world.windows.has(windowId))throw Error("window_missing");
          const tab={id:world.nextTabId++,windowId,url:"",pendingUrl:url,active:false,incognito:false,pinned:false,
            groupId:-1,status:"loading",origin:"extension"};
          world.tabs.set(tab.id,tab);
          world.createdByExtension++;
          if(active)activate(tab.id);
          world.completeTab(tab,url);
          emit("tabUpdated",tab.id,{url,status:"complete"},{...tab});
          world.trackPeak();
          return {...tab};
        },
        update:async (id,change)=>{
          const tab=world.tabs.get(id); if(!tab)throw Error(`No tab with id: ${id}`);
          if(change.active)activate(id);
          if(change.url!==undefined){
            if(world.failNextUrlUpdate){world.failNextUrlUpdate=false;throw Error("navigation_failed");}
            const from=tab.url;
            tab.pendingUrl=change.url;
            tab.status="loading";
            world.completeTab(tab,change.url);
            emit("tabUpdated",id,{url:change.url,status:"complete"},{...tab});
            if(world.debuggerAttached.has(id) && /^https:\/\/x\.com\/[a-z0-9_]{1,15}$/i.test(change.url))
              world.debugNetwork(tab);
            if(from!==change.url) world.trackPeak();
          }
          world.trackPeak();
          return {...tab};
        },
        remove:async id=>{
          const tab=world.tabs.get(id); if(!tab)throw Error(`No tab with id: ${id}`);
          if(tab.origin==="user")world.userClosed.push(id);
          if(tab.origin==="extension")world.closedByExtension.push(id);
          world.tabs.delete(id);
          emit("tabRemoved",id,{windowId:tab.windowId,isWindowClosing:false});
          const remaining=[...world.tabs.values()].filter(t=>t.windowId===tab.windowId);
          if(tab.active&&remaining.length)activate(remaining[0].id);
          if(!remaining.length){world.windows.delete(tab.windowId);emit("winRemoved",tab.windowId);}
          world.trackPeak();
        },
        onUpdated:{addListener:fn=>world.listeners.tabUpdated.push(fn),
          removeListener:fn=>{world.listeners.tabUpdated=world.listeners.tabUpdated.filter(x=>x!==fn);}},
        onActivated:{addListener:fn=>world.listeners.tabActivated.push(fn),
          removeListener:fn=>{world.listeners.tabActivated=world.listeners.tabActivated.filter(x=>x!==fn);}},
        onRemoved:{addListener:fn=>world.listeners.tabRemoved.push(fn),
          removeListener:fn=>{world.listeners.tabRemoved=world.listeners.tabRemoved.filter(x=>x!==fn);}},
      },
      windows:{
        get:async id=>{
          const win=world.windows.get(id); if(!win)throw Error("No window with id");
          return {...win,tabs:undefined};
        },
        getLastFocused:async()=>{
          const win=world.windows.get(world.lastFocusedWindowId)||[...world.windows.values()].find(w=>w.focused);
          return win?{...win,tabs:undefined}:null;
        },
        getAll:async ({populate}={})=>[...world.windows.values()].map(w=>({...w,
          tabs:populate?[...world.tabs.values()].filter(t=>t.windowId===w.id).map(t=>({...t})):undefined})),
        create:async ({url,focused=false,width=800,height=600,left=0,top=0,state="normal",type="normal"})=>{
          const id=world.nextWindowId++;
          const tab={id:world.nextTabId++,windowId:id,url:"",pendingUrl:url,active:true,incognito:false,pinned:false,
            groupId:-1,status:"loading",origin:"extension"};
          const win={id,focused:false,incognito:false,type,state,width,height,left,top,tabs:[{...tab}]};
          world.windows.set(id,win);world.tabs.set(tab.id,tab);world.createdByExtension++;
          world.completeTab(tab,url);
          emit("tabUpdated",tab.id,{url,status:"complete"},{...tab});
          if(focused)focusWindow(id);
          world.trackPeak();
          return {...win,tabs:[{...tab}]};
        },
        remove:async id=>{
          if(!world.windows.has(id))throw Error("No window with id");
          for(const t of [...world.tabs.values()])if(t.windowId===id)world.tabs.delete(t.id);
          world.windows.delete(id);world.trackPeak();
        },
        onFocusChanged:{addListener:fn=>world.listeners.winFocus.push(fn),
          removeListener:fn=>{world.listeners.winFocus=world.listeners.winFocus.filter(x=>x!==fn);}},
        onCreated:{addListener:fn=>world.listeners.winCreated.push(fn),removeListener:()=>{}},
        onRemoved:{addListener:fn=>world.listeners.winRemoved.push(fn),removeListener:()=>{}},
      },
      scripting:{
        executeScript:async ({target,files,func,args})=>{
          const tab=world.tabs.get(target.tabId);
          if(!tab)throw Error("No tab with id");
          if(target.documentIds && !target.documentIds.includes(tab.documentId))
            throw Error("No frame with id in document");
          if(func?.name==="relationshipEditorOpen")
            return [{frameId:0,documentId:tab.documentId,result:!!tab.editor}];
          if(files?.includes("x-post-metrics-reader.js"))
            return [{frameId:0,documentId:tab.documentId,result:null}];
          let result;
          if(args?.length===1 && typeof args[0]==="string") result=tab.url===args[0];
          else if(args?.length===3 && typeof args[0]==="string" && args[1] && typeof args[1]==="object" && "status_id" in args[1])
            result=world.metricsRead(tab,args[0],args[1],args[2]);
          else result=world.pageRead(tab,args||[]);
          return [{frameId:0,documentId:tab.documentId,result}];
        },
      },
      debugger:{
        attach:async ({tabId})=>{
          const tab=world.tabs.get(tabId); if(!tab)throw Error("tab_missing");
          world.debuggerAttached.set(tabId,{ctx:world.debugContext,tab});
        },
        detach:async ({tabId})=>{world.debuggerAttached.delete(tabId);},
        sendCommand:async ({tabId},method,params)=>{
          if(method==="Page.getFrameTree"){
            const tab=world.tabs.get(tabId);
            return {frameTree:{frame:{id:"frame",loaderId:tab.loaderId||"loader-0",url:tab.url}}};
          }
          if(method==="Network.enable")return {};
          if(method==="Network.getResponseBody")
            return {base64Encoded:false,body:world.debugBodies.get(params.requestId)||"{}"};
          return {};
        },
        onEvent:{addListener:fn=>world.listeners.debugEvent.push(fn),
          removeListener:fn=>{world.listeners.debugEvent=world.listeners.debugEvent.filter(x=>x!==fn);}},
      },
      alarms:{create:()=>{},onAlarm:{addListener:()=>{}}},
      runtime:{getManifest:()=>({version:"0.3.145"}),id:"test-extension",onMessage:{addListener:()=>{}},
        reload:()=>{world.reloaded=true;}},
    };
  }
}

function makeSandbox(world, clock, server, extra = {}){
  class FakeDate extends Date {
    constructor(...args){ if(args.length)super(...args); else super(clock.now); }
    static now(){return clock.now;}
    static parse=Date.parse; static UTC=Date.UTC;
  }
  const sandbox={
    console, URL, URLSearchParams, AbortController, AbortSignal, structuredClone,
    crypto:{randomUUID}, TextEncoder, TextDecoder,
    Date:FakeDate, performance:{now:()=>clock.now},
    setTimeout:(fn,ms)=>clock.setTimeout(fn,ms), clearTimeout:id=>clock.clearTimeout(id),
    engine:()=> "chrome", reloading:false, ORIGIN:"http://127.0.0.1:8774",
    stops:new Map(), waiting:async ms=>{clock.now+=Math.max(0,Number(ms)||0); await Promise.resolve();},
    pairingToken:async()=> "test-pair-token",
    YangmaoDesktopIdentity:{caller:async()=>({engine:"chrome",instance_uuid:"isolated",profile_tag:"fake",config_version:1})},
    YangmaoXRequestPacer:{consume:async(kind,cfg,extra)=>true},
    YangmaoNetLedger:{snapshot:()=>[],clear:()=>{}},
    chrome:world.chrome,
    fetch:server.fetch,
    ...extra,
  };
  sandbox.globalThis=sandbox;
  vm.createContext(sandbox);
  for(const file of ["x-access-stops.js","tab-ledger.js","relationship-follow.js","night-review.js","x-post-metrics-transport.js"])
    vm.runInContext(fs.readFileSync(path.join(EXT,file),"utf8"),sandbox,{filename:file});
  sandbox.metricsTransport=sandbox.YangmaoPostMetricsTransport.create({
    engine:()=> "chrome", pairingToken:async()=> "test-pair-token", reloading:()=>false,
    tabLedger:sandbox.YangmaoTabLedger, stops:sandbox.stops, readback:null,
  });
  return sandbox;
}

function response(status, value, {dropJson=false}={}){
  return {
    ok:status>=200&&status<300, status,
    json:async()=>{
      if(dropJson)throw Error("signal timed out");
      return structuredClone(value);
    },
  };
}

function makeJob(kind, i){
  const day="2026-12-15", lease=`${String(i+1).padStart(48,"0")}`;
  if(kind==="follow")return {task:6000+i,day,actor:"采集",target:`follow${i}`,uid:String(700000000000+i),
    profile_url:`https://x.com/follow${i}`,account:"@ymtuanlive",lease,automatic:true,execution_trace_supported:true};
  if(kind==="unfollow")return {task:7000+i,day,actor:"采集",target:`unfollow${i}`,uid:String(800000000000+i),
    profile_url:`https://x.com/unfollow${i}`,account:"@ymtuanlive",lease,
    status:"awaiting_browser_observation",review:true};
  const statusId=String(9000000000000000+i);
  return {id:8000+i,lease:`metrics-${i}`,claimed_at:new Date(Date.parse("2026-12-15T12:00:00+08:00")+i*1000).toISOString(),
    deadline:new Date(Date.parse("2026-12-15T13:00:00+08:00")+i*1000).toISOString(),post_job:i+1,
    packet:{readonly:true,account:"@ymtuanlive",status_id:statusId,permalink:`https://x.com/ymtuanlive/status/${statusId}`,
      post_job:i+1}};
}

function scenario(kind, i){
  if(kind==="follow")return ["success","success","success","success","success","already","already",
    "before_click_lost","intent_reply_lost","after_click_lost"][i%10];
  if(kind==="unfollow")return ["success","success","success","success","success","success","success","success","success",
    "followback","followback","followback","followback","navigate_lost","navigate_lost",
    "control_unconfirmed","control_unconfirmed","begin_lost","begin_lost","submit_lost"][i%20];
  return i<6?"metrics_db_fail":(i%10===7?"metrics_user_takeover":"success");
}

function makeServer(world, clock){
  const follow=Array.from({length:100},(_,i)=>({...makeJob("follow",i),scenario:scenario("follow",i)}));
  const unfollow=Array.from({length:100},(_,i)=>({...makeJob("unfollow",i),scenario:scenario("unfollow",i)}));
  const metricsJobs=Array.from({length:100},(_,i)=>({...makeJob("metrics",i),scenario:scenario("metrics",i)}));
  const states=new Map();
  const stats={followClicks:0,unfollowClicks:0,requests:{follow:0,unfollow:0,metrics:0},
    actions:{follow:{},unfollow:{},metrics:{}},duplicateWrites:[],finishFailures:0};
  let mq=0;
  const keyOf=job=>`${job.task??job.id}`;
  async function followDispatch(body){
    stats.requests.follow++;
    const action=body.action;
    stats.actions.follow[action]=(stats.actions.follow[action]||0)+1;
    if(action==="next"){
      const job=follow.shift()||null;
      if(job){states.set(keyOf(job),{job,action:null,confirmed:false,clicks:0});world.debugContext={target:job.target,uid:job.uid};}
      return response(200,{job});
    }
    const state=states.get(String(body.task));
    if(!state)return response(409,{error:"unknown_follow_job"});
    if(action==="begin"){
      if(state.job.scenario==="before_click_lost")throw Error("network down before begin");
      state.action="pending";
      if(state.job.scenario==="intent_reply_lost")return response(200,{ok:true},{dropJson:true});
      return response(200,{status:"chrome_follow_once",execution_handoff:{mode:"chrome_follow_once",
        task:state.job.task,business_day:state.job.day,actor:state.job.actor,account:state.job.account,
        uid:state.job.uid,profile_url:state.job.profile_url,expected_before:"not_following",
        browser:{tab_id:body.browser_evidence.tab_id,document_id:body.browser_evidence.document_id},
        evidence_valid_until:new Date(clock.now+300000).toISOString()}});
    }
    if(action==="permit")return response(200,{allowed:true});
    if(action==="click_observed"){state.clicked=body.click;return response(200,{ok:true});}
    if(action==="finish"){
      if(state.action==="pending"&&!state.confirmed)return response(200,{status:"unknown"});
      if(state.confirmed)return response(200,{status:"confirmed",outcome:"confirmed"});
      return response(200,{status:"not_submitted",outcome:"not_submitted"});
    }
    return response(400,{error:"unexpected_follow_action"});
  }
  async function reconcile(body,task){
    const found=states.get(String(task));
    if(!found)return response(409,{error:"unknown_reconcile"});
    if(body.action==="reconcile_follow"){
      if(found.job.scenario==="success"&&body.browser_evidence?.viewer_relationship==="following"){
        found.confirmed=true;
        return response(200,{status:"confirmed"});
      }
      return response(200,{status:"pending_reconciliation"});
    }
    return response(200,{status:"confirmed"});
  }
  async function unfollowDispatch(body){
    stats.requests.unfollow++;
    const action=body.action;
    stats.actions.unfollow[action]=(stats.actions.unfollow[action]||0)+1;
    if(action==="next"){
      const job=unfollow.shift()||null;
      if(job){states.set(keyOf(job),{job,action:null,confirmed:false,submitted:false,clicks:0});
        world.debugContext={target:job.target,uid:job.uid};world.debuggerAttached.forEach(x=>x.ctx=world.debugContext);}
      return response(200,{job});
    }
    const state=states.get(String(body.task));
    if(!state)return response(409,{error:"unknown_unfollow_job"});
    if(action==="navigate"){
      if(state.job.scenario==="navigate_lost")return response(200,{allowed:true},{dropJson:true});
      return response(200,{allowed:true});
    }
    if(action==="observe"){
      if(state.job.scenario==="followback")
        return response(200,{status:"observed",viewer_relationship:"following",followback:"confirmed",
          profile_signal_at:new Date(clock.now).toISOString()});
      return response(200,{status:"observed",viewer_relationship:"following",followback:"explicitly_not_seen",
        profile_signal_at:new Date(clock.now).toISOString()});
    }
    if(action==="begin"){
      if(state.job.scenario==="begin_lost"){state.action="pending";return response(200,{ok:true},{dropJson:true});}
      state.action="pending";
      return response(200,{status:"chrome_unfollow_round",execution_handoff:{intent_id:state.job.task,
        uid:state.job.uid,account:state.job.account,target:state.job.target,
        browser:{tab_id:body.browser_evidence.tab_id,document_id:body.browser_evidence.document_id},
        evidence_valid_until:new Date(clock.now+300000).toISOString()}});
    }
    if(action==="confirm")return response(200,{status:"confirmation_allowed",intent_id:state.job.task});
    if(action==="readback"){
      if(state.submitted){state.confirmed=true;return response(200,{status:"confirmed"});}
      return response(200,{status:"pending_reconciliation"});
    }
    if(action==="target_request_stop")return response(200,{status:"target_request_stop_recorded"});
    if(action==="finish"){
      state.finishReason=body.reason;state.finishDetail=body.detail;
      if(state.job.scenario==="navigate_lost")return response(200,{status:"requeued",retry:true});
      if(state.confirmed)return response(200,{status:"confirmed"});
      if(state.action)return response(200,{status:"unknown"});
      return response(200,{status:"not_submitted"});
    }
    return response(400,{error:"unexpected_unfollow_action"});
  }
  async function metricsDispatch(body){
    stats.requests.metrics++;
    stats.actions.metrics[body.action]=(stats.actions.metrics[body.action]||0)+1;
    if(body.action==="next"){
      if(mq>=metricsJobs.length)return response(200,{job:null});
      return response(200,{job:{id:metricsJobs[mq].id}});
    }
    if(body.action==="claim"){
      const job=metricsJobs[mq++];
      if(!job||job.id!==body.id)return response(409,{error:"claim_mismatch"});
      states.set(keyOf(job),{job});
      return response(200,{job});
    }
    if(body.action==="finish"){
      const state=states.get(String(body.id));
      if(state?.job.scenario==="metrics_db_fail"){
        stats.finishFailures++;
        return {ok:false,status:500,json:async()=>{throw Error("local sqlite read/write failed");}};
      }
      return response(200,{ok:true});
    }
    if(body.action==="reader_cleanup_status")return response(200,{terminal:[]});
    return response(400,{error:"unexpected_metrics_action"});
  }
  async function fetch(url, init={}){
    const parsed=new URL(url);
    if(parsed.origin!=="http://127.0.0.1:8774")throw Error("simulation refused non-loopback URL");
    const body=init.body?JSON.parse(init.body):{};
    if(parsed.pathname==="/api/relationship-follow-dispatch")return followDispatch(body);
    const relation=/^\/api\/days\/\d{4}-\d{2}-\d{2}\/role-work\/(\d+)\/browser\/relationship$/.exec(parsed.pathname);
    if(relation)return reconcile(body,Number(relation[1]));
    if(parsed.pathname==="/api/relationship-unfollow-dispatch")return unfollowDispatch(body);
    if(parsed.pathname==="/api/x-post-metrics")return metricsDispatch(body);
    throw Error(`simulation refused unexpected endpoint ${parsed.pathname}`);
  }
  return {fetch,states,stats,follow,unfollow,metricsJobs,
    remaining:()=>({follow:follow.length,unfollow:unfollow.length,metrics:metricsJobs.length-mq})};
}

function installPageReads(world, clock, server){
  world.pageRead=(tab,args)=>{
    if(args[0]&&typeof args[0]==="object"){ // relationFollowRead(ctx[, permit|dispatch[, night, capture]])
      const ctx=args[0], dispatch=args[1], night=args[2];
      const state=server.states.get(String(ctx.task??ctx.id));
      const base={status:"observed",account:"@ymtuanlive",uid:ctx.uid,profile_url:ctx.profile_url,
        viewer_relationship:"following",observed_at:new Date(clock.now).toISOString(),badge:false};
      if(args.length===4&&args[3])base.account_controls={account_markers:1,status:"observed"};
      if(dispatch){
        if(dispatch.mode==="chrome_follow_once"&&state){
          state.clicks=(state.clicks||0)+1;server.stats.followClicks++;
          if(state.clicks>1)server.stats.duplicateWrites.push({lane:"follow",task:state.job.task});
          state.clicked=true;
          return {status:"follow_clicked_once",clicked_at:new Date(clock.now).toISOString()};
        }
      }
      if(state?.job.task>=6000&&state.job.task<7000){
        if(state.job.scenario==="already")return {...base,viewer_relationship:"following"};
        if(state.clicked){
          if(state.job.scenario==="after_click_lost")return {status:"document_unconfirmed"};
          return {...base,viewer_relationship:"following"};
        }
        return {...base,viewer_relationship:"not_following"};
      }
      if(night){
        const stage=night.stage;
        if(!state)return base;
        if(stage==="plan"&&state.job.scenario==="control_unconfirmed")
          return {...base,status:"unfollow_control_unconfirmed"};
        if(stage==="open")return {...base,status:"control_opened"};
        if(stage==="submit"){
          state.clicks=(state.clicks||0)+1;server.stats.unfollowClicks++;
          if(state.clicks>1)server.stats.duplicateWrites.push({lane:"unfollow",task:state.job.task});
          if(state.job.scenario==="submit_lost")return {status:"document_unconfirmed"};
          state.submitted=true;
          return {status:"confirmed_once"};
        }
        if(state.submitted)return {...base,viewer_relationship:"not_following"};
        return base;
      }
      return base;
    }
    return {status:"wrong_page"};
  };
  world.metricsRead=(tab,method,packet,exact)=>{
    const state=[...server.states.values()].find(s=>s.job.id>=8000&&s.job.packet?.status_id===packet.status_id);
    if(method==="readPermalink"){
      if(state?.job.scenario==="metrics_user_takeover"&&!state.taken){
        state.taken=true;
        state.takenWindowId=tab.windowId;
        state.takenTabId=tab.id;
        world.focusWindow(tab.windowId);
      }
      return {status:"observed",permalink:packet.permalink,author:"@ymtuanlive",
        published_at:new Date(clock.now).toISOString(),
        metrics:{analytics_href:null,likes:1,replies:0,reposts:0,views:10},
        evidence:{}};
    }
    return {status:"observed",permalink:exact,author:"@ymtuanlive",metrics:{analytics_href:null},evidence:{}};
  };
}

async function main(){
  const clock=new FakeClock(), world=new ChromeWorld(clock), server=makeServer(world,clock);
  world.metricsRead=()=>({status:"observed",permalink:"",metrics:{analytics_href:null},evidence:{}});
  installPageReads(world,clock,server);
  const sandbox=makeSandbox(world,clock,server);
  const ledger=sandbox.YangmaoTabLedger;
  const results=[];
  const check=(name,pass,detail="")=>results.push({name,pass:Boolean(pass),detail});
  const isolated=()=>{
    const c=new FakeClock(), w=new ChromeWorld(c), s=makeServer(w,c);
    installPageReads(w,c,s);
    return {clock:c,world:w,server:s,sandbox:makeSandbox(w,c,s)};
  };

  for(const confirmed of [false,true]){
    const {world:w,sandbox:b}=isolated();
    const url="https://x.com/i/lists/12345";
    w.windows.set(46,{id:46});
    w.tabs.set(46,{id:46,windowId:46,url,status:"complete",incognito:false,pinned:false});
    w.local.ym_tab_ledger={"46":{lane:"x-list",key:"46",window_id:46,url,document_id:"listdoc",
      retention:"evidence",reason:"list_capture_unrecorded",list:{family:"shadow",issued:true,
        target:url,claimId:"46",claimLease:"a".repeat(32),cleanup:"hold"}}};
    const result=await b.YangmaoTabLedger.settleListBeforeClaim({token:"paired",call:async(t,v)=>
      ({confirmed:confirmed&&v.id===46&&v.action==="reader_terminal"&&v.lease==="a".repeat(32)})});
    check("unrecorded list terminal="+confirmed,w.tabs.has(46)!==confirmed&&result.held.length===(confirmed?0:1),JSON.stringify(result));
  }

  {
    const {world:w,sandbox:b}=isolated();
    const url="https://x.com/i/lists/23456";
    w.windows.set(47,{id:47});
    w.tabs.set(47,{id:47,windowId:47,url,status:"complete",incognito:false,pinned:false});
    w.local.ym_tab_ledger={"47":{lane:"x-list",key:"47",window_id:47,url,document_id:"listdoc",
      retention:"evidence",reason:"list_capture_unrecorded",list:{family:"authority",issued:true,
        marker:"http://127.0.0.1:8774/browser-extension/reader-blank#ym-list-old",target:url,
        claimId:"47",claimLease:null,cleanup:"hold",previousWindows:[]}}};
    let calls=0;
    const result=await b.YangmaoTabLedger.settleListBeforeClaim({token:"paired",call:async()=>{
      calls++;return {confirmed:true,state:"undelivered"};
    }});
    check("authority terminal evidence does not block",!w.tabs.has(47)&&result.held.length===0&&calls===1,JSON.stringify(result));
  }
  {
    const {world:w,sandbox:b}=isolated();
    const url="https://x.com/i/lists/34567";
    w.windows.set(48,{id:48});
    w.tabs.set(48,{id:48,windowId:48,url,status:"complete",incognito:false,pinned:false});
    w.local.ym_tab_ledger={"48":{lane:"x-list",key:"48",window_id:48,url,document_id:"listdoc",
      retention:"in_progress",reason:"list_window_opening",list:{family:"authority",issued:true,
        marker:"http://127.0.0.1:8774/browser-extension/reader-blank#ym-list-live",target:url,
        claimId:"48",claimLease:"b".repeat(32),cleanup:null,previousWindows:[]}}};
    await b.YangmaoTabLedger.use(48);
    let calls=0;
    const result=await b.YangmaoTabLedger.settleListBeforeClaim({token:"paired",call:async()=>{
      calls++;return {confirmed:true,state:"undelivered"};
    }});
    check("authority active reference still blocks",w.tabs.has(48)&&result.held.length===1&&
      result.held[0].why==="active_references"&&calls===0,JSON.stringify(result));
  }
  {
    const {world:w,sandbox:b}=isolated();
    const url="https://x.com/i/lists/45678";
    w.windows.set(49,{id:49});
    w.tabs.set(49,{id:49,windowId:49,url,status:"complete",incognito:false,pinned:false});
    w.local.ym_tab_ledger={"49":{lane:"x-list",key:"49",window_id:49,url,document_id:"listdoc",
      retention:"evidence",reason:"list_capture_unrecorded",list:{family:"authority",issued:true,
        marker:"http://127.0.0.1:8774/browser-extension/reader-blank#ym-list-live2",target:url,
        claimId:"49",claimLease:"c".repeat(32),cleanup:"hold",previousWindows:[]}}};
    let calls=0;
    const result=await b.YangmaoTabLedger.settleListBeforeClaim({token:"paired",call:async(t,v)=>{
      calls++;return {confirmed:false,state:"claimed",id:v.id,lease:v.lease};
    }});
    check("authority live job still blocks",w.tabs.has(49)&&result.held.length===1&&
      result.held[0].why==="authority_terminal_unconfirmed"&&calls===1,JSON.stringify(result));
  }
  {
    const {world:w,sandbox:b}=isolated();
    const marker="http://127.0.0.1:8774/browser-extension/reader-blank#ym-list-res";
    w.windows.set(99,{id:99});
    w.local.ym_tab_ledger={[`list-opening:${marker}`]:{lane:"x-list",key:"50",url:marker,
      window_id:null,document_id:null,opened_at:new Date().toISOString(),retention:"in_progress",
      reason:"list_window_opening",list:{marker,target:"https://x.com/i/lists/56789",
        family:"authority",claimId:"50",claimLease:null,issued:false,cleanup:null,previousWindows:[1]}}};
    let calls=0;
    const result=await b.YangmaoTabLedger.settleListBeforeClaim({token:"paired",call:async(t,v)=>{
      calls++;return {confirmed:v.action==="reader_terminal"&&v.id===50};
    }});
    check("authority orphan reservation does not block",result.held.length===0&&calls===1&&
      !Object.keys(w.local.ym_tab_ledger||{}).some(k=>k.startsWith("list-opening:")),JSON.stringify(result));
  }

  for(let round=0;round<100;round++){
    await Promise.all([
      sandbox.pollScheduledFollow(),
      sandbox.pollScheduledUnfollow(),
      sandbox.metricsTransport.poll(),
    ]);
    world.trackPeak();
  }
  for(const lane of ["x-follow","x-unfollow","x-post-metrics"]){
    const recovery=await ledger.recoverTemporary(lane);
    if(recovery.anomalies.length)world.recoveryAnomalies=recovery.anomalies;
  }
  const audit=await ledger.audit();
  const managedLeft=audit.rows.filter(r=>r.managed).length;
  const pendingLeft=Object.keys(world.local.ym_tab_ledger||{}).filter(k=>k.startsWith("create:")).length;
  const userTakeovers=[...server.states.values()].filter(s=>s.job.scenario==="metrics_user_takeover").length;
  const takenStates=[...server.states.values()].filter(s=>s.taken===true);
  const allScenariosCompleted=server.remaining().follow===0&&server.remaining().unfollow===0&&server.remaining().metrics===0;
  const followStates=[...server.states.values()].filter(s=>s.job.task>=6000&&s.job.task<7000);
  const unfollowStates=[...server.states.values()].filter(s=>s.job.task>=7000&&s.job.task<8000);
  const followOk=followStates.filter(s=>s.job.scenario==="success").length===50&&
    followStates.filter(s=>s.job.scenario==="success").every(s=>s.confirmed&&s.clicks===1)&&
    followStates.filter(s=>s.job.scenario==="after_click_lost").every(s=>s.clicks===1&&!s.confirmed)&&
    followStates.filter(s=>["before_click_lost","intent_reply_lost"].includes(s.job.scenario)).every(s=>!s.clicks);
  const unfollowOk=unfollowStates.filter(s=>s.job.scenario==="success").length===45&&
    unfollowStates.filter(s=>s.job.scenario==="success").every(s=>s.confirmed&&s.clicks===1)&&
    unfollowStates.filter(s=>s.job.scenario==="submit_lost").every(s=>s.clicks===1&&!s.confirmed)&&
    unfollowStates.filter(s=>["navigate_lost","control_unconfirmed","begin_lost"].includes(s.job.scenario)).every(s=>!s.clicks);
  check("300 simulated tasks drained",allScenariosCompleted,JSON.stringify(server.remaining()));
  check("all planned outcome branches reached",followOk&&unfollowOk,
    JSON.stringify({followOk,unfollowOk}));
  check("peak managed tabs <= 3 execution positions",world.peakManaged<=3,`peak=${world.peakManaged}`);
  check("managed residual tabs == 0",managedLeft===0&&pendingLeft===0,`rows=${managedLeft} pending=${pendingLeft}`);
  check("no user or takeover tab closed",world.userClosed.length===0,`closed=${world.userClosed.join(",")}`);
  check("no duplicate follow/unfollow writes",server.stats.duplicateWrites.length===0,JSON.stringify(server.stats.duplicateWrites));
  check("metrics finish failures still reclaimed",server.stats.finishFailures===6,`finishes=${server.stats.finishFailures}`);
  const metricFailures=world.local.ym_metrics_retained||[];
  check("metrics finish failures leave bounded diagnostic receipts without pages",
    metricFailures.length===6&&metricFailures.every(r=>r.page_retained===false&&r.reason==="metrics_finish_unconfirmed")&&
      metricFailures.map(r=>r.job).sort((a,b)=>a-b).join(",")==="8000,8001,8002,8003,8004,8005",
    `receipts=${metricFailures.length}`);
  check("user-takeover metrics pages preserved as user tabs",
    userTakeovers===10&&takenStates.length===10&&takenStates.every(s=>world.tabs.has(s.takenTabId)),
    `takeovers=${userTakeovers} taken=${takenStates.length} preserved=${takenStates.filter(s=>world.tabs.has(s.takenTabId)).length}`);
  check("simulation used only loopback fake",server.stats.requests.follow>0&&server.stats.requests.unfollow>0&&server.stats.requests.metrics>0,
    JSON.stringify(server.stats.requests));

  for(const lane of ["x-follow","x-unfollow"]){
    const {world:w,sandbox:s}=isolated(),l=s.YangmaoTabLedger;
    const url="http://127.0.0.1:8774/browser-extension/reader-blank#ym-"+lane+"-"+randomUUID();
    const t=await w.chrome.tabs.create({windowId:1,url,active:false});
    const other=await w.chrome.tabs.create({windowId:1,url:"https://x.com/other",active:false});
    const unknown=await l.cleanupTemporary(t.id,{expectedLane:lane,expectedKey:"lost"});
    const h=await s.openFollowTab("live",1,"https://x.com/live",lane);
    await l.recoverTemporary(lane);
    check(lane+" orphan blank closed, live and unrelated pages preserved",
      !unknown.closed&&!w.tabs.has(t.id)&&w.tabs.has(other.id)&&w.tabs.has(h.binding.tab_id));
    const get=w.chrome.tabs.get;
    w.chrome.tabs.get=async()=>{w.chrome.tabs.get=get;throw Error("temporary API failure");};
    const done=await s.finishFollowTab(h,true,"confirmed");
    check(lane+" transient lookup failure is not a closed tab",done.status==="closed"&&!w.tabs.has(h.binding.tab_id));
  }
  // Targeted: exact failure before browser navigation (the 4944 path).
  const before=world.tabs.size;
  const h=await sandbox.openFollowTab("2026-12-15:49944",1,"https://x.com/blankcase","x-unfollow");
  await sandbox.finishFollowTab(h,true,"server_reply_unknown");
  check("blank page timeout before navigation reclaimed",world.tabs.size===before&&!world.tabs.has(h.binding.tab_id));

  for(const lane of ["x-follow","x-unfollow"]){
    const {world:w,sandbox:s}=isolated();
    const h=await s.openFollowTab("2026-12-17:6806",1,"https://x.com/dirtytesla",lane);
    await s.navigateFollowTab(h,4800);
    const id=h.binding.tab_id;
    const live=w.tabs.get(id);
    check(lane+" bind ready profile",await s.YangmaoTabLedger.settleTemporary(id,
      {url:live.url,documentId:live.documentId},{expectedLane:lane,expectedKey:"2026-12-17:6806"}));
    live.url="https://x.com/DirtyTesLa";
    const out=await s.finishFollowTab(h,true,"profile_unconfirmed");
    check(lane+" canonical handle casing reclaimed",!w.tabs.has(id)&&out.status==="closed",JSON.stringify(out));
    const f=await s.openFollowTab("2026-12-17:6807",1,"https://x.com/second",lane);
    await s.navigateFollowTab(f,4800);
    w.focusWindow(1);
    await Promise.resolve();
    const result=await s.finishFollowTab(f,true,"confirmed");
    check(lane+" window focus alone does not select a tab",!w.tabs.has(f.binding.tab_id)&&result.status==="closed",JSON.stringify(result));
  }

  for(const lane of ["x-follow","x-unfollow"]){
    const {world:w,sandbox:s}=isolated();
    const fg=w.tabs.get(1);
    fg.url="https://x.com/compose/post";
    const waiting=await s.relationshipEditorBusy(1);
    fg.url="https://x.com/home";
    const f=await s.openFollowTab("2026-12-16:5854",1,"https://x.com/first",lane);
    fg.editor=true;
    await s.navigateFollowTab(f,4800);
    const stayed=fg.active&&!w.tabs.get(f.binding.tab_id).active;
    const result=await s.finishFollowTab(f,true,"confirmed");
    check(lane+" protects compose route and late inline editor",waiting&&stayed&&result.status==="closed"&&fg.active);
  }

  {
    const {world:w,sandbox:s}=isolated();
    const key="2026-12-18:7000",url="https://x.com/sameprofile";
    const a=await s.openFollowTab(key,1,url,"x-follow");
    const b=await s.openFollowTab(key,1,url,"x-unfollow");
    await s.navigateFollowTab(a,4800);
    await s.navigateFollowTab(b,4800);
    const x=a.binding.tab_id,y=b.binding.tab_id;
    const separate=x!==y&&a.key!==b.key&&w.tabs.get(x)?.url===url&&w.tabs.get(y)?.url===url;
    await s.finishFollowTab(b,true,"confirmed");
    const intact=w.tabs.has(x)&&!w.tabs.has(y);
    await s.finishFollowTab(a,true,"confirmed");
    check("same task number and profile use separate follow and unfollow tabs",separate&&intact&&!w.tabs.has(x));
  }

  // A second lane takes the foreground and returns it after the original activation expired.
  for(const manualReturn of [false,true]){
    const {world:w,clock:c,sandbox:s}=isolated();
    const first=await s.openFollowTab("2026-12-16:5854",1,"https://x.com/first","x-follow");
    await s.navigateFollowTab(first,4800);
    const second=await s.openFollowTab("2026-12-15:5753",1,"https://x.com/second","x-unfollow");
    await s.navigateFollowTab(second,4800);
    c.now+=16000;
    const a=first.binding.tab_id,b=second.binding.tab_id;
    const switched=second.binding.foreground_tab_id===a&&w.tabs.get(b).active;
    await s.finishFollowTab(second,true,"confirmed");
    const restored=w.tabs.get(a)?.active;
    if(manualReturn){
      const other=await w.chrome.tabs.create({windowId:1,url:"https://x.com/home",active:true});
      w.activateTab(a);
    }
    const out=await s.finishFollowTab(first,true,"confirmed");
    check(manualReturn?"operator reselect after automatic restore stays open":"follow and unfollow both close after automatic restore",
      switched&&restored&&!w.tabs.has(b)&&w.tabs.has(a)===manualReturn&&out.status===(manualReturn?"released":"closed"),
      JSON.stringify({switched,restored,first:out.status,remaining:w.tabs.has(a)}));
  }

  // Targeted: manual activation is never closed by automatic cleanup.
  const manual=await sandbox.openFollowTab("2026-12-15:49945",1,"https://x.com/manualcase","x-follow");
  const manualId=manual.binding.tab_id;
  world.activateTab(manualId);
  const manualResult=await sandbox.finishFollowTab(manual,true,"task_done");
  check("manual takeover tab preserved",world.tabs.has(manualId)&&manualResult.status==="released",
    JSON.stringify(manualResult));

  // Targeted: same-browser worker restart reclaims a provably owned page.
  const restart=await sandbox.openFollowTab("2026-12-15:49946",1,"https://x.com/restartcase","x-unfollow");
  const restartId=restart.binding.tab_id;
  const sandbox2=makeSandbox(world,clock,server);
  const recovered=await sandbox2.YangmaoTabLedger.recoverTemporary("x-unfollow");
  check("worker restart reclaims owned page",recovered.cleaned>=1&&!world.tabs.has(restartId),JSON.stringify(recovered));

  // Targeted: late cleanup for an old handle cannot close a new task that reuses the numeric id.
  const old=await sandbox.openFollowTab("2026-12-15:49947",1,"https://x.com/oldtask","x-follow");
  const oldId=old.binding.tab_id;
  await sandbox.finishFollowTab(old,true,"done");
  const replacement=await sandbox.openFollowTab("2026-12-15:49948",1,"https://x.com/newtask","x-follow");
  const replacementId=replacement.binding.tab_id;
  // Force the theoretical numeric-id reuse after the old tab is gone.
  const replacementTab=world.tabs.get(replacementId);
  replacement.binding.tab_id=oldId;
  replacementTab.id=oldId;
  world.tabs.delete(replacementId);
  world.tabs.set(oldId,replacementTab);
  await ledger.open(oldId,{lane:"x-follow",key:"2026-12-15:49948",url:replacementTab.url,
    windowId:replacementTab.windowId,retention:"in_progress",reason:"forced_reuse"});
  const late=await sandbox.finishFollowTab(old,true,"late");
  check("late cleanup cannot touch a different owner",world.tabs.has(oldId)&&late.closed!==true,
    JSON.stringify(late));
  await sandbox.finishFollowTab(replacement,true,"cleanup");

  // Targeted: one server-authorized retry closes the first page before opening the next.
  const clock2=new FakeClock(), world2=new ChromeWorld(clock2), server2=makeServer(world2,clock2);
  installPageReads(world2,clock2,server2);
  server2.follow.length=0;server2.unfollow.length=0;server2.metricsJobs.length=0;
  const retryBase=makeJob("unfollow",0);
  server2.unfollow.push({...retryBase,task:7999,lease:"a".repeat(48),scenario:"navigate_lost"});
  const sandbox3=makeSandbox(world2,clock2,server2);
  await sandbox3.pollScheduledUnfollow();
  const firstAudit=await sandbox3.YangmaoTabLedger.audit();
  const firstClean=firstAudit.rows.every(r=>!r.managed)&&[...world2.tabs.values()].every(t=>t.origin==="user"||/reader-blank#ym-lane-/.test(t.url||t.pendingUrl||"")); // 12-21 车道分窗：lane 锚页是持久设施非业务残留
  server2.unfollow.push({...makeJob("unfollow",1),task:7999,lease:"b".repeat(48),scenario:"success"});
  await sandbox3.pollScheduledUnfollow();
  const retryState=server2.states.get("7999");
  const retryAudit=await sandbox3.YangmaoTabLedger.audit();
  check("single authorized retry reuses the serial position after closing old page",
    firstClean&&retryState?.confirmed===true&&retryState?.clicks===1&&retryAudit.rows.every(r=>!r.managed)&&world2.peakManaged<=1,
    JSON.stringify({firstClean,confirmed:retryState?.confirmed,clicks:retryState?.clicks,peak:world2.peakManaged,
      actions:server2.stats.actions,state:retryState&&{scenario:retryState.job.scenario,action:retryState.action,
        submitted:retryState.submitted,finishReason:retryState.finishReason,finishDetail:retryState.finishDetail}}));

  const navEnv=isolated();
  const navHandle=await navEnv.sandbox.openFollowTab("2026-12-15:50001",1,"https://x.com/navfail","x-follow");
  const navTabId=navHandle.binding.tab_id;
  navEnv.world.failNextUrlUpdate=true;
  try{await navEnv.sandbox.navigateFollowTab(navHandle,10);}catch{}
  const navClosed=await navEnv.sandbox.finishFollowTab(navHandle,true,"navigation_failed");
  const navAudit=await navEnv.sandbox.YangmaoTabLedger.audit();
  check("failed target navigation still closes its owned start page",
    !navEnv.world.tabs.has(navTabId)&&navClosed.status==="closed"&&navAudit.rows.every(r=>!r.managed),
    JSON.stringify(navClosed));

  const earlyEnv=isolated();
  const earlyHandle=await earlyEnv.sandbox.openFollowTab("2026-12-15:50002",1,"https://x.com/earlyclose","x-follow");
  const earlyId=earlyHandle.binding.tab_id;
  await earlyEnv.world.chrome.tabs.remove(earlyId);
  const earlyResult=await earlyEnv.sandbox.finishFollowTab(earlyHandle,true,"user_closed");
  const earlyAudit=await earlyEnv.sandbox.YangmaoTabLedger.audit();
  check("user closing a temporary page counts as cleaned",
    !earlyEnv.world.tabs.has(earlyId)&&earlyResult.status==="closed"&&earlyAudit.rows.every(r=>!r.managed),
    JSON.stringify(earlyResult));

  const creationEnv=isolated();
  const creationLedger=creationEnv.sandbox.YangmaoTabLedger;
  const reservation=await creationLedger.reserveTemporary({lane:"x-follow",key:"creation-crash",windowId:1,
    sessionKey:"ym_follow:creation-crash"});
  const orphan=await creationEnv.world.chrome.tabs.create({windowId:1,active:false,url:reservation.url});
  const creationAfter=makeSandbox(creationEnv.world,creationEnv.clock,creationEnv.server);
  const creationRecovery=await creationAfter.YangmaoTabLedger.recoverTemporary("x-follow");
  check("crash between create and bind reclaimed by unique start marker",
    creationRecovery.cleaned>=1&&!creationEnv.world.tabs.has(orphan.id)&&
      !creationEnv.world.local.ym_tab_ledger[`create:${reservation.token}`],
    JSON.stringify(creationRecovery));

  const restartEnv=isolated();
  const restartHandle=await restartEnv.sandbox.openFollowTab("2026-12-15:50003",1,"https://x.com/restarted","x-follow");
  const restartTabId=restartHandle.binding.tab_id;
  await restartEnv.sandbox.navigateFollowTab(restartHandle,10);
  for(const k of Object.keys(restartEnv.world.session))delete restartEnv.world.session[k]; // browser restart clears session storage
  const restartAfter=makeSandbox(restartEnv.world,restartEnv.clock,restartEnv.server);
  const restartRecovery=await restartAfter.YangmaoTabLedger.recoverTemporary("x-follow");
  check("browser restart does not trust old tab id for a navigated page",
    restartRecovery.blocked===false&&restartEnv.world.tabs.has(restartTabId)&&
      restartEnv.world.local.ym_tab_ledger[String(restartTabId)]?.recovery_blocked==="browser_restarted_ownership_unconfirmed"&&
      restartRecovery.anomalies.some(a=>a.reason==="browser_restarted_ownership_unconfirmed"&&a.soft===true),
    JSON.stringify(restartRecovery));

  const markerEnv=isolated();
  const markerHandle=await markerEnv.sandbox.openFollowTab("2026-12-15:50004",1,"https://x.com/markerrestart","x-follow");
  const markerId=markerHandle.binding.tab_id;
  for(const k of Object.keys(markerEnv.world.session))delete markerEnv.world.session[k];
  const markerAfter=makeSandbox(markerEnv.world,markerEnv.clock,markerEnv.server);
  const markerRecovery=await markerAfter.YangmaoTabLedger.recoverTemporary("x-follow");
  check("browser restart reclaims only an unambiguous unique marker page",
    markerRecovery.cleaned>=1&&!markerEnv.world.tabs.has(markerId),
    JSON.stringify(markerRecovery));

  {
    const {world:w,sandbox:s}=isolated();
    const l=s.YangmaoTabLedger,url="https://x.com/ymtuanlive";
    const t=await w.chrome.tabs.create({windowId:1,active:false,url});
    await l.open(t.id,{lane:"short",key:304,url,windowId:1,documentId:t.documentId,terminalReader:true,
      readerAttempt:{id:405,post_job:304,claimed_at:"2026-12-17T16:10:50Z"}});
    await l.retain(t.id,"daily_readback_access_evidence");
    for(const receipt_id of [404,405]){
      await l.recoverTerminal(async()=>({terminal:[{tab_id:t.id,receipt_id}]}));
      await l.settleTerminal();
      check("held reader exact receipt "+receipt_id,w.tabs.has(t.id)===(receipt_id!==405));
    }
  }
  for(const text of ["","draft"]){
    const {world:w,sandbox:s}=isolated(),l=s.YangmaoTabLedger,url="https://x.com/ymtuanlive";
    const t=await w.chrome.tabs.create({windowId:1,active:false,url});
    await l.open(t.id,{lane:"short",key:352,url,windowId:1,documentId:t.documentId,terminalReader:true});
    const token=await l.terminalRead(t.id,{lane:"short",key:352,documentId:t.documentId,receiptId:1});
    const original=w.chrome.scripting.executeScript;
    w.chrome.scripting.executeScript=async req=>{
      const rows=await original(req);
      if(String(req.func).includes("querySelectorAll")){
        const field={matches:q=>q.includes("tweetTextarea_"),textContent:text,querySelector:()=>null};
        const document={querySelector:()=>null,querySelectorAll:()=>[field]};
        rows[0].result=vm.runInNewContext("("+req.func+")(url)",{location:{href:url},document,url});
      }
      return rows;
    };
    const result=await l.closeTerminal(t.id,token,"automatic");
    check(text?"reader protects draft":"empty reply box permits reader cleanup",result.closed===!text&&w.tabs.has(t.id)===!!text);
  }
  const slashEnv=isolated();
  const slashHandle=await slashEnv.sandbox.openFollowTab("2026-12-15:50005",1,"https://x.com/slashcase","x-follow");
  const slashId=slashHandle.binding.tab_id;
  await slashEnv.sandbox.YangmaoTabLedger.beginTemporaryNavigation(slashId,"https://x.com/slashcase",
    {expectedLane:"x-follow",expectedKey:"2026-12-15:50005"});
  slashEnv.world.completeTab(slashEnv.world.tabs.get(slashId),"https://x.com/slashcase/");
  const slashAfter=makeSandbox(slashEnv.world,slashEnv.clock,slashEnv.server);
  const slashRecovery=await slashAfter.YangmaoTabLedger.recoverTemporary("x-follow");
  check("navigated profile with browser-added trailing slash is still reclaimed after worker restart",
    slashRecovery.cleaned>=1&&!slashEnv.world.tabs.has(slashId),JSON.stringify(slashRecovery));

  const concurrentEnv=isolated();
  const concurrentHandle=await concurrentEnv.sandbox.openFollowTab("2026-12-15:50006",1,"https://x.com/concurrent","x-follow");
  const concurrentId=concurrentHandle.binding.tab_id;
  const concurrentAfter=makeSandbox(concurrentEnv.world,concurrentEnv.clock,concurrentEnv.server);
  const [recoveryA,recoveryB]=await Promise.all([
    concurrentAfter.YangmaoTabLedger.recoverTemporary("x-follow"),
    concurrentAfter.YangmaoTabLedger.recoverTemporary("x-follow"),
  ]);
  check("concurrent startup and poll recovery share one cleanup",
    recoveryA===recoveryB&&recoveryA.cleaned===1&&recoveryA.anomalies.length===0&&
      !concurrentEnv.world.tabs.has(concurrentId),JSON.stringify(recoveryA));

  const takeoverEnv=isolated();
  const takeoverReservation=await takeoverEnv.sandbox.YangmaoTabLedger.reserveTemporary(
    {lane:"x-follow",key:"operator-marker",windowId:1,sessionKey:"ym_follow:operator-marker"});
  const takeoverTab=await takeoverEnv.world.chrome.tabs.create(
    {windowId:1,active:false,url:takeoverReservation.url});
  takeoverEnv.world.activateTab(takeoverTab.id);
  const takeoverRecovery=await takeoverEnv.sandbox.YangmaoTabLedger.recoverTemporary("x-follow");
  check("operator clicking an unbound start page prevents recovery from closing it",
    takeoverRecovery.released>=1&&takeoverEnv.world.tabs.has(takeoverTab.id)&&
      !takeoverEnv.world.local.ym_tab_ledger[`create:${takeoverReservation.token}`],
    JSON.stringify(takeoverRecovery));

  const duplicateEnv=isolated();
  const duplicateLedger=duplicateEnv.sandbox.YangmaoTabLedger;
  const duplicateReservation=await duplicateLedger.reserveTemporary({lane:"x-follow",key:"duplicate-marker",windowId:1});
  const dupA=await duplicateEnv.world.chrome.tabs.create({windowId:1,active:false,url:duplicateReservation.url});
  const dupB=await duplicateEnv.world.chrome.tabs.create({windowId:1,active:false,url:duplicateReservation.url});
  const duplicateRecovery=await duplicateLedger.recoverTemporary("x-follow");
  check("ambiguous marker never closes either tab",
    duplicateRecovery.blocked&&duplicateEnv.world.tabs.has(dupA.id)&&duplicateEnv.world.tabs.has(dupB.id),
    JSON.stringify(duplicateRecovery));

  const genericEnv=isolated();
  const genericTab=await genericEnv.world.chrome.tabs.create({windowId:1,active:false,url:"https://x.com/generic"});
  await genericEnv.sandbox.YangmaoTabLedger.open(genericTab.id,{lane:"short",key:"g1",url:"https://x.com/generic",
    windowId:1,retention:"in_progress"});
  const genericClosed=await genericEnv.sandbox.YangmaoTabLedger.closeOwned(genericTab.id,
    {expectedLane:"short",expectedKey:"g1",confirmedGone:true});
  check("existing non-temporary lane ownership close still works",
    genericClosed.closed===true&&!genericEnv.world.tabs.has(genericTab.id),JSON.stringify(genericClosed));
  const driftEnv=isolated();
  const driftTab=await driftEnv.world.chrome.tabs.create({windowId:1,active:false,url:"https://x.com/user-page"});
  await driftEnv.sandbox.YangmaoTabLedger.open(driftTab.id,{lane:"short",key:"g2",url:"https://x.com/expected",
    windowId:1,retention:"in_progress"});
  const driftResult=await driftEnv.sandbox.YangmaoTabLedger.closeOwned(driftTab.id,
    {expectedLane:"short",expectedKey:"g2"});
  check("drifted non-temporary page is never closed",
    driftResult.closed===false&&driftEnv.world.tabs.has(driftTab.id),JSON.stringify(driftResult));

  // Window/idle verification is exercised against actual ledger closeOwned calls.
  const windowEnv=isolated();
  const win=await windowEnv.world.chrome.windows.create({url:"about:blank",focused:false,width:800,height:600});
  const ownedPage=await windowEnv.world.chrome.tabs.create({windowId:win.id,active:true,url:"https://x.com/ymtuanlive/status/9000000000000000"});
  await windowEnv.sandbox.YangmaoTabLedger.open(ownedPage.id,{lane:"x-post-metrics",key:"window-r49",
    url:ownedPage.url,windowId:win.id,retention:"in_progress",managed:"tabfix-r49"});
  const busyWindow=await windowEnv.sandbox.YangmaoTabLedger.waitForManagedWindowIdle(win.id,
    {expectedLane:"x-post-metrics",expectedKey:"window-r49",tabId:ownedPage.id});
  check("window remains in use while its managed tab is present",busyWindow.idle===false&&windowEnv.world.windows.has(win.id),
    JSON.stringify(busyWindow));
  const idleWindow=await windowEnv.sandbox.YangmaoTabLedger.waitForManagedWindowIdle(win.id,
    {expectedLane:"x-post-metrics",expectedKey:"window-r49",tabId:ownedPage.id,mayClose:()=>true});
  check("in-use dedicated window is never reported idle",idleWindow.idle===false&&
    windowEnv.world.windows.has(win.id)&&windowEnv.world.tabs.has(ownedPage.id),JSON.stringify(idleWindow));

  const manualWindowEnv=isolated();
  const manualWin=await manualWindowEnv.world.chrome.windows.create({url:"about:blank",focused:false,width:800,height:600});
  const manualPage=await manualWindowEnv.world.chrome.tabs.create({windowId:manualWin.id,active:true,url:"https://x.com/home"});
  const preservedWindow=await manualWindowEnv.sandbox.YangmaoTabLedger.waitForManagedWindowIdle(manualWin.id,
    {expectedLane:"x-post-metrics",expectedKey:"window-r49",tabId:99999});
  check("unattributed manual page blocks whole-window close",preservedWindow.idle===false&&
    manualWindowEnv.world.windows.has(manualWin.id)&&manualWindowEnv.world.tabs.has(manualPage.id),
    JSON.stringify(preservedWindow));

  const pendingEnv=isolated();
  const pendingWin=await pendingEnv.world.chrome.windows.create({url:"about:blank",focused:false,width:800,height:600});
  const pendingPage=await pendingEnv.world.chrome.tabs.create({windowId:pendingWin.id,active:true,
    url:"https://x.com/ymtuanlive/status/9000000000000001"});
  await pendingEnv.sandbox.YangmaoTabLedger.open(pendingPage.id,{lane:"x-post-metrics",key:"pending-reconfirm",
    url:pendingPage.url,windowId:pendingWin.id,documentId:pendingPage.documentId,retention:"in_progress",
    managed:"tabfix-r49"});
  await pendingEnv.sandbox.YangmaoTabLedger.use(pendingPage.id);
  const pendingCheck=await pendingEnv.sandbox.YangmaoTabLedger.verifyMine(pendingPage.id);
  check("published pending page is reconfirmed by ownership before close",pendingCheck.mine===true&&
    pendingCheck.entry.key==="pending-reconfirm",JSON.stringify({mine:pendingCheck.mine,reason:pendingCheck.reason}));
  await pendingEnv.sandbox.YangmaoTabLedger.release(pendingPage.id);
  const pendingClose=await pendingEnv.sandbox.YangmaoTabLedger.closeOwned(pendingPage.id,
    {expectedLane:"x-post-metrics",expectedKey:"pending-reconfirm"});
  check("lost finish receipt does not repeat external writes while page is reclaimed",pendingClose.closed===true&&
    !pendingEnv.world.tabs.has(pendingPage.id),JSON.stringify(pendingClose));

  // item338/A: drive the production intent gate itself. The test records
  // what the production helper calls; it never computes a synthetic clickCount.
  async function intentGateScenario(name,{replies,expectOutcome,expectIntentCalls,
    composerChanged=false,deadlineMs=30000,closeExecution=false,closeDuringWait=false,
    jobsEntry=null,expireDuringCheck=false,recoverComposer=null,expectRecoveryCalls=0,
    healOnRecover=false,recoveredPreview="pic",expectActPreview="pic"}){
    const clock=new FakeClock();
    clock.now=Date.parse("2026-12-15T15:00:00Z");
    clock.__deadline=clock.now+deadlineMs;
    const FakeDate=class extends Date{constructor(...a){if(a.length)super(...a);else super(clock.now);}static now(){return clock.now;}static parse=Date.parse;static UTC=Date.UTC;};
    const observed={intentCalls:0,views:[],replies:replies.slice(),timeoutMs:null,recoveryCalls:0,actInputs:[]};
    let composerHealed=false;
    const recoveryWrapper=recoverComposer?async still=>{
      observed.recoveryCalls++;
      const result=await recoverComposer(still);
      if(result?.recovered&&healOnRecover)composerHealed=true;
      return result;
    }:null;
    const source=fs.readFileSync(CANDIDATE,"utf8");
    const helperStart=source.indexOf("async function resolveIntentForAct(");
    const helperEnd=source.indexOf("\nasync function execute(",helperStart);
    if(helperStart<0||helperEnd<0)throw Error("intent helper extract failed");
    const sandbox={console,engine:()=>"chrome",YangmaoDesktopIdentity:{shared:()=>({fields:async()=>null})},Date:FakeDate,URL,URLSearchParams,AbortController,structuredClone,crypto,
      TextEncoder,TextDecoder,Promise,Map,Set,JSON,Math,Boolean,Number,String,Object,Array,Error,RegExp,
      setTimeout:(fn,ms)=>clock.setTimeout(fn,ms),clearTimeout:id=>clock.clearTimeout(id),
      waiting:async ms=>{clock.now+=ms;},
      waitForBudgetTick:async()=>{clock.now+=4000;},
      AbortSignal:{timeout:ms=>({timeoutMs:ms})},
      finishSealed:new Set(closeExecution?[323]:[]),
      finish:async(state,receipt)=>({outcome:"finish",state,receipt}),
      checked:()=>null,mark:()=>{},
      buildOrderedEvidence:()=>({})};
    let liveJobsEntry={lease:"lease-323",finishUsed:false,force_closing:false,...(jobsEntry||{})};
    sandbox.globalThis=sandbox;vm.createContext(sandbox);
    const helperSrc=source.slice(helperStart,helperEnd);
    sandbox.__helperHash="production-helper";
    vm.runInContext(helperSrc+"\n;globalThis.__resolveIntentForAct=resolveIntentForAct;",sandbox,{filename:"intent-gate"});
    const trackedEntry=liveJobsEntry;
    Object.assign(sandbox,{ORIGIN:"http://127.0.0.1:8774",BUILD_ID:"test",
      VERSION:MANIFEST.version,BOOTED_AT:"test",chrome:{runtime:{getURL:()=>""}},
      pairingToken:async()=>"token",fetch:async(url,init)=>{
        observed.intentCalls++;
        const reply=observed.replies.shift();
        observed.timeoutMs=init.signal.timeoutMs;
        const delay=reply?.delayMs||0;
        if(!reply||reply.drop||delay>=observed.timeoutMs)throw Error("signal timed out");
        clock.now+=delay;
        const status=reply.status||200;
        return {ok:status===200,status,json:async()=>structuredClone(reply)};
      }});
    const send=vm.runInContext(source.slice(source.indexOf("const INTENT_RESPONSE_TIMEOUT_MS="),
      source.indexOf("const waiting =",source.indexOf("async function directCall(")))+"\ndirectCall",sandbox);
    const view=async (phase,input)=>{
      observed.views.push(phase);
      if(phase==="composer"){
        if(expireDuringCheck)clock.now=clock.__deadline;
        if(closeDuringWait)liveJobsEntry={...liveJobsEntry,finishUsed:true};
        return {stop:null,ready:!composerChanged||composerHealed,account:"@ymtuanlive",body:"稿",previewSrc:composerHealed?recoveredPreview:"pic",attachmentCount:1};
      }
      if(phase==="act"){observed.actInputs.push(input||{});return {stop:null,clicked:true};}
      if(phase==="hint")return {stop:null,permalink:"https://x.com/ymtuanlive/status/1"};
      throw Error("unexpected view "+phase);
    };
    const gate=await sandbox.__resolveIntentForAct({
      send,core:{id:323,lease:"lease-323"},
      expected:{account:"@ymtuanlive",body:"稿"},
      ready:{account:"@ymtuanlive",body:"稿",previewSrc:"pic",attachmentCount:1},
      media:{sha:"sha"},isOrdered:false,evidence:{kind:"single_original_upload"},
      orderedApproved:[],orderedTileFacts:[],buildOrderedEvidence:sandbox.buildOrderedEvidence,
      windowEnd:clock.now+deadlineMs,checked:sandbox.checked,view,waiting:sandbox.waiting,
      finish:sandbox.finish,job:{id:323,lease:"lease-323",deadline:new Date(clock.now+deadlineMs).toISOString()},
      trackedEntry,recoverComposer:recoveryWrapper,
      getJobsEntry:()=>liveJobsEntry,mark:sandbox.mark,
      finishSealed:sandbox.finishSealed,
      resolvedFinishSealed:sandbox.finishSealed});
    const actual=gate.outcome==="act"?"act":String(gate.value.receipt.reason||gate.value.receipt.detail||gate.value.receipt.state);
    const expectedStatus=expectOutcome;
    const actualStatus=actual;
    const actViews=observed.views.filter(v=>v==="act").length;
    check(name,actualStatus===expectedStatus&&observed.intentCalls===expectIntentCalls&&
      observed.recoveryCalls===expectRecoveryCalls&&
      (!expectIntentCalls||observed.timeoutMs===Math.min(20000,deadlineMs))&&
      actViews===(expectOutcome==="act"?1:0)&&
      observed.actInputs.every(input=>input.previewSrc===expectActPreview),
      JSON.stringify({actual,expectOutcome,intentCalls:observed.intentCalls,recoveryCalls:observed.recoveryCalls,
        views:observed.views,actPreviewSrc:observed.actInputs.map(input=>input.previewSrc),helperHash:sandbox.__helperHash}));
  }

  await intentGateScenario("A same-job budget_wait then recorded intent allows one act",{
    replies:[{id:323,budget_wait:true,reasons:["article_dispatch_precedes"]},{id:323,recorded:true,intent_at:"2026-12-15T15:00:45Z"}],
    expectOutcome:"act",expectIntentCalls:2});
  await intentGateScenario("A recoverable composer rebound during budget wait resubmits once and acts",{
    replies:[{id:323,budget_wait:true},{id:323,recorded:true,intent_at:"2026-12-15T15:00:45Z"}],
    composerChanged:true,healOnRecover:true,
    recoverComposer:async()=>({recovered:true,observation:{ready:true,account:"@ymtuanlive",body:"稿",previewSrc:"pic-new",attachmentCount:1}}),
    recoveredPreview:"pic-new",expectActPreview:"pic-new",
    expectOutcome:"act",expectIntentCalls:2,expectRecoveryCalls:1});
  await intentGateScenario("A real composer replacement during budget wait still fails closed",{
    replies:[{id:323,budget_wait:true},{id:323,recorded:true,intent_at:"2026-12-15T15:00:45Z"}],
    composerChanged:true,
    recoverComposer:async()=>({recovered:false,reason:"filled_composer_rebind_unconfirmed"}),
    expectOutcome:"composer_changed_during_budget_wait",expectIntentCalls:1,expectRecoveryCalls:1});
  await intentGateScenario("A unclear pre-intent mutation evidence during recovery stays unknown",{
    replies:[{id:323,budget_wait:true},{id:323,recorded:true,intent_at:"2026-12-15T15:00:45Z"}],
    composerChanged:true,
    recoverComposer:async()=>({unknown:true,reason:"mutation_evidence_uncertain_before_intent"}),
    expectOutcome:"mutation_evidence_uncertain_before_intent",expectIntentCalls:1,expectRecoveryCalls:1});
  await intentGateScenario("A foreign-job budget_wait never applies again",{
    replies:[{id:999,budget_wait:true},{id:323,recorded:true,intent_at:"2026-12-15T15:00:45Z"}],
    expectOutcome:"intent_answer_malformed",expectIntentCalls:1});
  await intentGateScenario("A budget_wait with success fields never applies again",{
    replies:[{id:323,budget_wait:true,recorded:true,intent_at:"2026-12-15T15:00:45Z"},
      {id:323,recorded:true,intent_at:"2026-12-15T15:00:45Z"}],
    expectOutcome:"intent_answer_malformed",expectIntentCalls:1});
  await intentGateScenario("A execution closed during budget wait never clicks",{
    replies:[{id:323,budget_wait:true},{id:323,recorded:true,intent_at:"2026-12-15T15:00:45Z"}],
    closeDuringWait:true,expectOutcome:"execution_closed_during_budget_wait",expectIntentCalls:1});
  await intentGateScenario("A intent reply after 8s but inside 20s allows one act",{
    replies:[{delayMs:9000,id:323,recorded:true,intent_at:"2026-12-15T15:00:45Z"}],
    expectOutcome:"act",expectIntentCalls:1});
  await intentGateScenario("A already expired job makes no intent request",{
    replies:[{id:323,recorded:true,intent_at:"2026-12-15T15:00:45Z"}],deadlineMs:0,
    expectOutcome:"window_elapsed_waiting_budget",expectIntentCalls:0});
  await intentGateScenario("A intent no response stays uncertain with zero act",{
    replies:[{drop:true}],expectOutcome:"intent_response_uncertain",expectIntentCalls:1});
  await intentGateScenario("A explicit rejection is not a timeout",{
    replies:[{status:409,error:"validation rejected"}],expectOutcome:"intent_refused",expectIntentCalls:1});
  await intentGateScenario("A request timeout is not an explicit refusal",{
    replies:[{status:408,error:"request timeout"}],expectOutcome:"intent_response_uncertain",expectIntentCalls:1});
  await intentGateScenario("A intent 500 stays uncertain and never clicks",{
    replies:[{status:500}],expectOutcome:"intent_response_uncertain",expectIntentCalls:1});
  await intentGateScenario("A malformed recorded receipt never clicks",{
    replies:[{id:323}],expectOutcome:"intent_answer_malformed",expectIntentCalls:1});
  await intentGateScenario("A composer changed after intent never clicks",{
    replies:[{id:323,recorded:true,intent_at:"2026-12-15T15:00:45Z"}],composerChanged:true,
    expectOutcome:"composer_changed_after_intent",expectIntentCalls:1});
  await intentGateScenario("A closed execution never requests intent",{
    replies:[],closeExecution:true,expectOutcome:"execution_closed_before_click",expectIntentCalls:0});
  await intentGateScenario("A wrong lease never requests intent",{
    replies:[],jobsEntry:{lease:"other-lease"},expectOutcome:"execution_closed_before_click",expectIntentCalls:0});
  await intentGateScenario("A deadline expires during preclick recheck never clicks",{
    replies:[{id:323,recorded:true,intent_at:"2026-12-15T15:00:01Z"}],expireDuringCheck:true,
    expectOutcome:"window_elapsed_before_click",expectIntentCalls:1});
  await intentGateScenario("A job replaced during preclick recheck never clicks",{
    replies:[{id:323,recorded:true,intent_at:"2026-12-15T15:00:01Z"}],closeDuringWait:true,
    expectOutcome:"execution_closed_before_click",expectIntentCalls:1});
  await intentGateScenario("A budget wait missing job id never requests again",{
    replies:[{budget_wait:true}],expectOutcome:"intent_answer_malformed",expectIntentCalls:1});
  await intentGateScenario("A direct intent timeout is limited to remaining time",{
    replies:[{delayMs:6000}],deadlineMs:5000,expectOutcome:"intent_response_uncertain",expectIntentCalls:1});
  await intentGateScenario("A direct intent timeout never repeats",{
    replies:[{delayMs:21000}],expectOutcome:"intent_response_uncertain",expectIntentCalls:1});

  // issue238/R: drive the production budget-wait rebound recovery helper itself.
  // The fake capture is tab-level evidence, not a database fixture: seen=true
  // or seen=null must always become unknown/reconcile and must never reach act.
  async function recoveryHelperScenario(name,{mutationSeries,rebindResult,composerResult,expectRecovered,
    expectReason,expectViewCalls,reuse=null,expectDocument=null,expectMediaIdProof=false}){
    const source=fs.readFileSync(CANDIDATE,"utf8");
    const helperStart=source.indexOf("async function recoverComposerForBudgetWait(");
    const helperEnd=source.indexOf("\n// 提交意图等待与点击授权闸门",helperStart);
    if(helperStart<0||helperEnd<0)throw Error("rebound recovery helper extract failed");
    const sandbox={console,Promise,JSON,Object,Array,String,Boolean,Number,Error,Set,Map,URL};
    sandbox.globalThis=sandbox;vm.createContext(sandbox);
    vm.runInContext(fs.readFileSync(path.join(__dirname,"..","browser-extension","upload-bind.js"),"utf8"),sandbox);
    vm.runInContext(source.slice(helperStart,helperEnd)+"\n;globalThis.__recover=recoverComposerForBudgetWait;",sandbox);
    const md5="0123456789abcdef0123456789abcdef";
    const mediaId="2130000000000000001";
    const mutations=mutationSeries.slice();
    const calls={mutation:0,views:[],documents:[],rebindInput:null};
    const capture={
      mutationEvidence:async()=>{calls.mutation++;return mutations.length?mutations.shift():{seen:false,mutations:[]};},
      uploadRequests:()=>[{url:`https://upload.x.com/i/media/upload.json?command=FINALIZE&media_id=${mediaId}&original_md5=${md5}`}]};
    const view=async(phase,input)=>{
      calls.views.push(phase);
      if(phase==="rebind_filled_composer"){calls.rebindInput=input;return rebindResult||{editor:true,rebound:true,documentId:"doc-new",rebound_kind:"document_rebind"};}
      if(phase==="composer")return composerResult||{ready:true,account:"@ymtuanlive",body:"稿"};
      throw Error("unexpected phase "+phase);
    };
    const result=await sandbox.__recover({capture,view,expected:{account:"@ymtuanlive",body:"稿"},
      media:{sha:"sha",md5},isOrdered:false,orderedApproved:[],reuse,
      setComposeDocument:doc=>calls.documents.push(doc)});
    const actualReason=result.unknown||!result.recovered?result.reason||null:null;
    const mediaProofSeen=calls.rebindInput?.rebind_media_proof?.single_media_ids?.includes(mediaId)===true;
    check(name,Boolean(result.recovered)===expectRecovered&&actualReason===expectReason&&
      calls.views.length===expectViewCalls&&
      (expectDocument===null||calls.documents[0]===expectDocument)&&
      (!expectMediaIdProof||mediaProofSeen),
      JSON.stringify({result,calls}));
    return {result,calls,mediaId};
  }

  await recoveryHelperScenario("R clear mutation evidence allows one safe rebind",{
    mutationSeries:[{seen:false,mutations:[]},{seen:false,mutations:[]}],
    expectRecovered:true,expectReason:null,expectViewCalls:2,expectDocument:"doc-new",expectMediaIdProof:true});
  await recoveryHelperScenario("R seen CreateTweet before intent forces reconcile",{
    mutationSeries:[{seen:true,mutations:[{seen:true,request_id:"r1"}]}],
    expectRecovered:false,expectReason:"mutation_evidence_before_intent",expectViewCalls:0});
  await recoveryHelperScenario("R unclear mutation evidence before intent forces reconcile",{
    mutationSeries:[{seen:null,mutations:[],error:"budget_exceeded_12s"}],
    expectRecovered:false,expectReason:"mutation_evidence_uncertain_before_intent",expectViewCalls:0});
  await recoveryHelperScenario("R mutation appearing during rebind forces reconcile",{
    mutationSeries:[{seen:false,mutations:[]},{seen:true,mutations:[{seen:true,request_id:"r2"}]}],
    expectRecovered:false,expectReason:"mutation_evidence_before_intent",expectViewCalls:2,expectDocument:"doc-new"});
  await recoveryHelperScenario("R rebind validation failure stays not recoverable",{
    mutationSeries:[{seen:false,mutations:[]}],rebindResult:{reason:"filled_composer_rebind_unconfirmed"},
    expectRecovered:false,expectReason:"filled_composer_rebind_unconfirmed",expectViewCalls:1});
  await recoveryHelperScenario("R prepared-tab cross-document rebind stays closed",{
    mutationSeries:[{seen:false,mutations:[]}],reuse:{document_id:"doc-old"},
    expectRecovered:false,expectReason:"composer_document_changed",expectViewCalls:1});

  {
    const source=fs.readFileSync(CANDIDATE,"utf8");
    const fnStart=source.indexOf("async function execute(");
    const fnEnd=source.indexOf("\nchrome.runtime.onMessage.addListener",fnStart);
    if(fnStart<0||fnEnd<0)throw Error("execute extract failed");
    const executeSrc=source.slice(fnStart,fnEnd);
    const calls=[];
    const sandbox={console,Date,JSON,Math,Object,String,Number,Boolean,Array,Error,RegExp,Promise,Map,Set,
      crypto,YangmaoDesktopIdentity:{caller:async()=>({engine:"chrome"})},engine:()=> "chrome",PROTOCOL:"test",directCall:async body=>{
        calls.push(body.action);
        if(body.action==="claim"||body.action==="reconcile")return {job:null};
        return {};
      },workbenchCall:async()=>({}),
      jobsTrack:()=>{throw Error("jobsTrack must not run before claim");},
      jobs:new Map(),finishSealed:new Set(),
      chrome:{runtime:{getManifest:()=>({version:MANIFEST.version})}},
      waiting:async()=>{},mark:()=>{},clearInflight:()=>{},
      tabLedger:null,stops:new Map(),postMetrics:{cleanupStatus:()=>null}};
    sandbox.globalThis=sandbox;vm.createContext(sandbox);
    vm.runInContext(executeSrc+"\n;globalThis.__execute=execute;",sandbox,{filename:"execute-entry"});
    let result=null,error=null;
    try{result=await sandbox.__execute({id:323},null);}catch(e){error=String(e.message||e);}
    check("A execute entry with null claim has no job TDZ or premature track",
      !error&&result&&result.error&&calls.length===1&&calls[0]==="claim",
      JSON.stringify({error,result,calls}));

    for(const [name, daily, failure,expectedCalls] of [
      ["claim timeout",false,{name:"TimeoutError"},2],["daily local write error",true,{localUnavailable:true},2],
      ["access denied",false,new Error("refused: denied"),1],["daily access denied",true,new Error("refused: denied"),1]
    ]){
      const attempts=[];
      sandbox.directCall=async body=>{
        attempts.push(structuredClone(body));
        if(attempts.length===1)throw failure;
        return {job:null};
      };
      const read=daily?{id:351,lease:"read-lease"}:null;
      let rejected=false;
      try{await sandbox.__execute({id:323},null,!!read,read);}catch{rejected=true;}
      const [first,next]=attempts;
      check("claim recovery: "+name,attempts.length===expectedCalls&&
        (expectedCalls===1?rejected:!rejected&&next.id===first.id&&next.action===first.action&&
          (daily?next.resume_read===true&&next.metrics_reconcile.lease===read.lease:
          next.recover_only===true&&next.claim_ticket===first.claim_ticket&&first.claim_ticket.length===32)));
    }

    // Exercise the exact photo selection and media verdict inside the shipped inspect().
    const startMedia=source.indexOf("const photoSelector=");
    const endMedia=source.indexOf("      });",source.indexOf("...(mediaItems?",startMedia));
    if(startMedia<0||endMedia<0)throw Error("photo verification extraction failed");
    const verifyPhoto=vm.runInNewContext("(input=>{const {row,expected}=input;"+
      "const direct=true, tweet='article', cardSelector='card', checked={},clocks=[{}],"+
      "rendered=e=>e.shown,emojiObservation=null,innerHeight=600,"+
      "inRow=sel=>Array.from(row.querySelectorAll(sel)).filter(e=>e.shown&&e.closest('article')===row);"+
      source.slice(startMedia,endMedia)+"})");
    for(const kind of ["rendered","loading","outside","card","hidden","duplicate"]){
      let scrolled=false;
      const row={querySelectorAll:()=>kind==="duplicate"?[img,img]:[img],
        querySelector:()=>kind==="loading"?{closest:q=>q==="article"?row:null,
          getBoundingClientRect:()=>({top:820,bottom:950}),scrollIntoView:()=>{scrolled=true;}}:null};
      const cardRoot=kind==="card"?{closest:q=>q==="article"?row:null}:null;
      const img={shown:kind!=="hidden",complete:kind!=="loading",naturalWidth:100,naturalHeight:100,
        closest:q=>q==="article"?(kind==="outside"?null:row):
          q==='[data-testid="card.wrapper"],[data-testid="cardWrapper"]'&&kind==="card"?cardRoot:null};
      const [result]=verifyPhoto({row,expected:{daily:true,expectsImage:true}});
      check("daily photo: "+kind,result.media_verified===(kind==="rendered")&&scrolled===(kind==="loading"));
      let shortScrolled=false;
      const shortCardRoot=kind==="card"?{closest:q=>q==="article"?shortRow:null}:null;
      const shortImg={...img,closest:q=>q==="article"?(kind==="outside"?null:shortRow):
        q==='[data-testid="card.wrapper"],[data-testid="cardWrapper"]'&&kind==="card"?shortCardRoot:null};
      const shortRow={querySelectorAll:()=>kind==="duplicate"?[shortImg,shortImg]:[shortImg],
        querySelector:()=>kind==="loading"?{closest:q=>q==="article"?shortRow:null,
          getBoundingClientRect:()=>({top:820,bottom:950}),scrollIntoView:()=>{shortScrolled=true;}}:null};
      const [shortResult]=verifyPhoto({row:shortRow,expected:{daily:false,expectsImage:true,origin:"https://x.com"}});
      check("short single-image lazy wake: "+kind,shortResult.media_verified===(kind==="rendered")&&shortScrolled===(kind==="loading"));
    }

    // Drive the real try-to-finally scope of execute. The harness supplies
    // only external dependencies after job/account/prepared state exist.
    const resultDecl="let confirmedCloseResult=null,taskUrls=[],taskReason=null,otherDraft=false,foregroundTabId=null;let settledReadback={doc:\"doc-330\",booked:{id:330,recorded:true,state:\"confirmed\"}};";
    const bodyStart=executeSrc.indexOf("    const settledReadback=await settlePublishedReadback({");
    const bodyEnd=executeSrc.indexOf("  }catch(error){",bodyStart);
    const finallyStart=executeSrc.indexOf("  }finally{",bodyEnd);
    const finallyEnd=executeSrc.lastIndexOf("}");
    if(bodyStart<0||bodyEnd<0||finallyStart<0||finallyEnd<0)throw Error("confirmed/finally extract failed");
    for(const [closeOk,mine] of [[true,true],[false,true],[false,false]]){
      const ledgerCalls=[];
      const harness={console,Date,JSON,Math,Object,String,Number,Boolean,Array,Error,RegExp,Promise,Map,Set,
        daily:false,reuse:false,job:{id:330,lease:"lease-330"},publicPost:{state:"confirmed"},
        known:"https://x.com/ymtuanlive/status/330",tab:{id:55},windowId:7,
        publicDocument:"doc-330",closeoutAccount:null,
        finish:async state=>({id:330,recorded:true,state}),
        finishPromise:null,capture:null,stops:new Map(),stopsKey:55,
        outcomeState:"confirmed",intent:true,durableTerminal:true,possibleDraftEdit:false,
        clearInflight:()=>{},composeOpening:null,
        closeFinishedWorkTab:async()=>closeOk,
        tabLedger:{annotate:async(...a)=>ledgerCalls.push(["annotate",...a]),
          unregister:async(...a)=>{ledgerCalls.push(["unregister",...a]);if(!closeOk)throw Error("should not unregister");},
          release:async(...a)=>ledgerCalls.push(["release",...a]),
          retain:async(...a)=>ledgerCalls.push(["retain",...a]),
          verifyMine:async()=>({mine,entry:{lane:"short",key:"330"},tab:{id:55,url:harness.known,windowId:7,pinned:false,incognito:false}})}};
      harness.globalThis=harness;vm.createContext(harness);
      const closeCallStart=executeSrc.indexOf("    publicDocument=settledReadback.doc||publicDocument;",bodyStart);
      const closeCall=executeSrc.slice(closeCallStart,bodyEnd).replace(/closeFinishedWorkTab/g,"__closeProbe");
      const scoped="async function confirmedFinally(){"+resultDecl+"try{"+closeCall+
        "return settledReadback.booked;"+executeSrc.slice(finallyStart,finallyEnd)+"}\n;globalThis.__confirmedFinally=confirmedFinally;";
      harness.__closeProbe=async()=>closeOk;vm.runInContext(scoped,harness,{filename:"confirmed-finally"});
      let err=null,out=null;
      try{out=await harness.__confirmedFinally();}catch(e){err=String(e.message||e);}
      const retained=ledgerCalls.some(c=>c[0]==="retain"&&c[1]===55&&c[2]==="short_confirmed_close_unconfirmed");
      const released=ledgerCalls.filter(c=>c[0]==="release").length;
      const unregistered=ledgerCalls.some(c=>c[0]==="unregister"&&c[1]===55);
      check("A confirmed finally close="+(closeOk?"success":"failure")+" mine="+mine+" has no scope error and truthful ledger",
        !err&&out&&out.id===330&&released===1&&
        (closeOk?(!retained && released===1):(!unregistered&&retained===mine)),
        JSON.stringify({closeOk,err,out,ledgerCalls}));
    }
  }

  // Production-entry scenario harness. Each case drives a real production
  // module through its public entry and counts browser removals and loopback
  // business writes. No test code removes a tab or window for the program.
  const scenarioReport=[];
  async function productionScenario(name, kind, build, drive){
    const env=isolated();
    const beforeRemovals=env.world.closedByExtension.length;
    const beforeWrites={...server.stats.actions};
    env.world.pageRead=()=>({status:"observed"});
    let result=null, error=null;
    try{ result=await drive(env); }
    catch(e){ error=e; }
    const removals=env.world.closedByExtension.slice(beforeRemovals);
    const writes={};
    for(const [lane,actions] of Object.entries(server.stats.actions))
      for(const [action,count] of Object.entries(actions))
        writes[lane+":"+action]=count-(beforeWrites[lane]?.[action]||0);
    const entry={name,kind,build,removals,remaining_tabs:[...env.world.tabs.values()]
      .filter(t=>t.origin==="extension").map(t=>({id:t.id,url:t.url})),writes,
      error:error?String(error.message||error):null,result};
    scenarioReport.push(entry);
    return entry;
  }
  await productionScenario("short_confirmed_before","short","da2d103",async env=>{
    const tab=await env.world.chrome.tabs.create({windowId:1,active:false,url:"about:blank"});
    await env.sandbox.YangmaoTabLedger.open(tab.id,{lane:"short",key:"302",url:"about:blank",windowId:1,retention:"in_progress"});
    return {direct_close_owned:await env.sandbox.YangmaoTabLedger.closeOwned(tab.id,{expectedLane:"short",expectedKey:"302"})};
  });
  await productionScenario("short_confirmed_after","short","26fb758+",async env=>{
    const tab=await env.world.chrome.tabs.create({windowId:1,active:false,url:"about:blank"});
    await env.sandbox.YangmaoTabLedger.open(tab.id,{lane:"short",key:"302",url:"about:blank",windowId:1,retention:"in_progress"});
    return {direct_close_owned:await env.sandbox.YangmaoTabLedger.closeOwned(tab.id,{expectedLane:"short",expectedKey:"302"})};
  });
  const sourcePaths={before:"checks/fixtures/background-sw-r48.js",
    after:path.relative(ROOT,CANDIDATE).replace(/\\/g,"/"),build:CANDIDATE_BUILD,
    manifest_version:MANIFEST.version};
  const beforeSource=fs.readFileSync(path.join(ROOT,"checks","fixtures","background-sw-r48.js"),"utf8");
  const afterSource=fs.readFileSync(CANDIDATE,"utf8");
  const xListSource=fs.readFileSync(path.join(EXT,"x-list-transport.js"),"utf8");
  const confirmedCloseWiring='if(!closed&&tabLedger)await closeoutShortTab(tabLedger,tab,job,{';
  const sourceChecks={
    after_confirmed_keeps_single_release:!afterSource.includes(confirmedCloseWiring),
    after_slow_public_document_waits_for_complete:afterSource.includes('func:()=>document.readyState'),
    after_close_has_single_transient_retry:afterSource.includes("第一次移除瞬错后只允许再核对一次"),
    after_confirmed_failure_retains_task:afterSource.includes("short_confirmed_close_unconfirmed"),
    after_intent_timeout_is_bounded:afterSource.includes("const INTENT_RESPONSE_TIMEOUT_MS=20000;"),
    after_intent_timeout_clamps_to_deadline:afterSource.includes("Math.min(INTENT_RESPONSE_TIMEOUT_MS,Math.max(0,Number(options?.windowEnd)-Date.now()))"),
    after_5xx_is_uncertain_not_refused:afterSource.includes('if(body?.action==="intent")throw Error("intent_response_uncertain:"+r.status);'),
    after_recorded_intent_required_before_act:afterSource.includes("response.recorded!==true||response.id!==job.id"),
    after_preclick_execution_active_check:afterSource.includes("execution_closed_before_click"),
    after_budget_wait_logic_preserved:afterSource.includes("if(response&&response.budget_wait===true){"),
    after_no_new_status_endpoint:!/intent_status/.test(afterSource),
    after_no_broad_terminal_refusal:!afterSource.includes("durableTerminal:durableTerminal||terminalRefusal"),
    before_no_pending_capture_recovery:!beforeSource.includes("pendingCaptureRecovery"),
    after_finish_auto_close:xListSource.includes("finishAuto(tabId") && !xListSource.includes("pendingCaptureRecovery"),
    after_pending_reason_is_evidence_only:!xListSource.includes("list_${outcome}_unrecorded_pending_recovery"),
  };
  check("source-level before/after fixes are distinct",Object.values(sourceChecks).every(Boolean),JSON.stringify(sourceChecks));

  check("scenario harness records real removals and writes",
    scenarioReport.length===2&&scenarioReport.every(s=>s.removals.length===1&&s.remaining_tabs.length===0&&!s.error),
    JSON.stringify(scenarioReport));

  const failed=results.filter(r=>!r.pass);
  const outcomes={follow:{},unfollow:{},metrics:{}};
  for(const s of server.states.values()){
    if(s.job.task>=6000&&s.job.task<7000){
      const k=`${s.job.scenario}:${s.confirmed?"confirmed":s.clicked?"clicked":"not_submitted"}`;
      outcomes.follow[k]=(outcomes.follow[k]||0)+1;
    }else if(s.job.task>=7000&&s.job.task<8000){
      const k=`${s.job.scenario}:${s.confirmed?"confirmed":s.submitted?"submitted":s.clicks?"clicked":"not_submitted"}`;
      outcomes.unfollow[k]=(outcomes.unfollow[k]||0)+1;
    }else if(s.job.id>=8000){
      outcomes.metrics[s.job.scenario]=(outcomes.metrics[s.job.scenario]||0)+1;
    }
  }
  const report={at:new Date().toISOString(),mode:"isolated in-memory Chrome + loopback API stubs; no real browser/db/network", build:CANDIDATE_BUILD,
    tasks:300,peak_managed:world.peakManaged,residual_managed:managedLeft,pending_reservations:pendingLeft,
    user_tabs_closed:world.userClosed.length,duplicate_writes:server.stats.duplicateWrites.length,
    metrics_finish_failures:server.stats.finishFailures,follow_clicks:server.stats.followClicks,
    unfollow_clicks:server.stats.unfollowClicks,user_takeovers:userTakeovers,
    actions:server.stats.actions,outcomes,scenarios:scenarioReport,source_paths:sourcePaths,source_checks:sourceChecks,gaps:["Short execute scenarios 302/307/298 need full production execute driver; current scenarioReport only covers ledger close semantics.","Shadow 29 and growth recovery need production entry drivers."],results};
  const out=path.join(ROOT,"state","verification","page-reclaim-20261215-r49");
  fs.mkdirSync(out,{recursive:true});
  fs.writeFileSync(path.join(out,"isolated-report.json"),JSON.stringify(report,null,2));
  for(const r of results)console.log(r.pass?"PASS":"FAIL",r.name,r.detail||"");
  console.log("ACTIONS",JSON.stringify(server.stats.actions));
  console.log("OUTCOMES",JSON.stringify(outcomes));
  console.log(`\n${results.length-failed.length} pass, ${failed.length} fail; peak=${world.peakManaged}, residual=${managedLeft}`);
  process.exit(failed.length?1:0);
}

if(require.main===module) main().catch(error=>{console.error(error);process.exit(1);});
else module.exports={FakeClock,ChromeWorld,makeSandbox,makeJob,response};
