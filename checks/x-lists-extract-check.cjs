// x-lists captureBatchInPage testid-free 提取 harness（12-20 三期裁决）。
// 覆盖两路：
//   A. jsdom 固件直跑页内提取函数——canonical/time 两形态、正文启发式、
//      互动数中英 aria、context 顶行、三类降级形态（正文缺/aria 不可解/零图片）。
//   B. transport 失败路径自证——模拟 timeline_gap 结束，finish detail 必须
//      同时带 capture_boundary 摘要与 dom_forensics（站长硬门：缺键即红）。
// Chrome APIs 全 fake；YangmaoLists.run 在 B 段 stub。
const fs=require("fs");
const path=require("path");
const transportSrc=fs.readFileSync(
  path.join(__dirname,"..","browser-extension","x-list-transport.js"),"utf8");
const xlistsSrc=fs.readFileSync(
  path.join(__dirname,"..","browser-extension","x-lists.js"),"utf8");
const {JSDOM}=require(path.join(__dirname,"harness-env","node_modules","jsdom"));

let pass=0,fail=0;
const results=[];
function check(name,cond,extra){
  if(cond){pass++;results.push(`PASS ${name}`);}
  else{fail++;results.push(`FAIL ${name}${extra?" :: "+extra:""}`);}
}

// ============================ Part A: 页内提取 ============================
eval(xlistsSrc);
const captureSource=globalThis.YangmaoLists.captureSource;
check("A.captureSource-exported",typeof captureSource==="string"&&captureSource.includes("captureBatchInPage"));

function runCapture(html){
  const dom=new JSDOM(`<html><body>${html}</body></html>`,
    {url:"https://x.com/i/lists/123456",runScripts:"outside-only"});
  const doc=dom.window.document;
  // jsdom 固定返回 "prerender"——页内函数以此为准，测试须显式置可见。
  Object.defineProperty(doc,"visibilityState",{get:()=>"visible",configurable:true});
  const fn=dom.window.eval("("+captureSource+")");
  return fn();
}

// 真实 snowflake id（job44 原件）：posted_at_raw 一律取推导值,
// DOM time 仅作 anomaly 对照——固件 DOM datetime 与推导值一致以免误触。
const SID_A="2134564872880816145"; // -> 2026-12-20T08:21:38.649Z
const SID_A_ISO="2026-12-20T08:21:38.649Z";
const SID_B="2134564459683446831"; // -> 2026-12-20T08:20:00.135Z
const SID_B_ISO="2026-12-20T08:20:00.135Z";
const SID_C="2134563491839431049"; // -> 2026-12-20T08:16:09.383Z
const SID_C_ISO="2026-12-20T08:16:09.383Z";
const HEADER_LINK_TIME=`
  <div>
    <a href="/capcutapp">CapCut</a>
    <a href="/capcutapp">@capcutapp</a>
    <a href="/capcutapp/status/${SID_A}"><time datetime="2026-12-20T08:21:38.000Z">1分钟</time></a>
  </div>`;
const HEADER_SIBLING_TIME=`
  <div>
    <a href="/capcutapp">CapCut</a>
    <a href="/capcutapp">@capcutapp</a>
    <a href="/capcutapp/status/${SID_B}">详情</a>
    <time datetime="2026-12-20T08:20:00.000Z">1分钟</time>
  </div>`;
const HEADER_NO_TIME=`
  <div>
    <a href="/capcutapp">CapCut</a>
    <a href="/capcutapp">@capcutapp</a>
    <a href="/capcutapp/status/${SID_C}">详情</a>
  </div>`;
const HEADER_BAD_SID=`
  <div>
    <a href="/capcutapp">CapCut</a>
    <a href="/capcutapp/status/99999999999999999999999">详情</a>
  </div>`;
const BODY_ZH='<div lang="zh"><span>我们很高兴能参与 ChatGPT for Marketing 的发布！使用 CapCut 插件把营销创意变成视频。</span></div>';
const BODY_EN='<div lang="en"><span>Ship marketing videos faster with our plugin.</span></div>';
const TRANSLATE_ROW='<div>翻译自 英语 <button>显示原文</button></div>';
const GROUP_ZH='<div role="group" aria-label="26 条回复、155 转帖、264 次点赞、118 次收藏、30 次查看"><button><span>26</span></button><button><span>155</span></button><button><span>264</span></button></div>';
const GROUP_EN='<div role="group" aria-label="5 replies, 12 reposts, 88 likes, 3 bookmarks, 1.2K views"><button>5</button><button>12</button><button>88</button></div>';
const GROUP_BAD='<div role="group" aria-label="actions bar"><button>x</button></div>';
const IMG_TAG='<img src="https://pbs.twimg.com/media/GabcXYZ?format=jpg&name=small">';

// —— 形态 (i)：time 在 canonical 链接内（旧形态，兼容断言）——
{
  const r=runCapture(`<article>${HEADER_LINK_TIME}${TRANSLATE_ROW}${BODY_ZH}${GROUP_ZH}${IMG_TAG}</article>`);
  const rec=r.records?.[0]?.record;
  check("A.form-link-time.record",!!rec,JSON.stringify(r.records?.[0]).slice(0,200));
  check("A.form-link-time.status_id",rec?.status_id===SID_A,rec?.status_id);
  check("A.form-link-time.author",rec?.author==="capcutapp",rec?.author);
  check("A.form-link-time.posted_at",rec?.posted_at_raw===SID_A_ISO,rec?.posted_at_raw);
  check("A.form-link-time.time_source",r.records?.[0]?.probe?.time_source==="link",JSON.stringify(r.records?.[0]?.probe));
  check("A.form-link-time.posted_source",r.records?.[0]?.probe?.posted_at_source==="snowflake",JSON.stringify(r.records?.[0]?.probe));
  check("A.form-link-time.no-anomaly",!r.records?.[0]?.probe?.posted_at_anomaly,JSON.stringify(r.records?.[0]?.probe?.posted_at_anomaly));
  check("A.form-link-time.timeline_kind",rec?.timeline_kind==="original",rec?.timeline_kind);
}
// —— 形态 (ii)：time 在链接外（同级兄弟，新形态）——
{
  const r=runCapture(`<article>${HEADER_SIBLING_TIME}${BODY_EN}${GROUP_EN}</article>`);
  const rec=r.records?.[0]?.record;
  check("A.form-sibling-time.record",!!rec,JSON.stringify(r.records?.[0]).slice(0,200));
  check("A.form-sibling-time.status_id",rec?.status_id===SID_B,rec?.status_id);
  check("A.form-sibling-time.posted_at",rec?.posted_at_raw===SID_B_ISO,rec?.posted_at_raw);
  check("A.form-sibling-time.time_source",r.records?.[0]?.probe?.time_source==="article",JSON.stringify(r.records?.[0]?.probe));
  check("A.form-sibling-time.posted_source",r.records?.[0]?.probe?.posted_at_source==="snowflake",JSON.stringify(r.records?.[0]?.probe));
}
// —— snowflake：DOM time 与推导冲突记 anomaly 不静默 ——
{
  const r=runCapture(`<article><div>
    <a href="/capcutapp">Cap</a>
    <a href="/capcutapp/status/${SID_A}"><time datetime="2020-01-01T00:00:00.000Z">旧</time></a>
    </div>${BODY_EN}</article>`);
  const rec=r.records?.[0]?.record;
  const probe=r.records?.[0]?.probe;
  check("A.snowflake.anomaly-posted",rec?.posted_at_raw===SID_A_ISO,rec?.posted_at_raw);
  check("A.snowflake.anomaly",probe?.posted_at_anomaly?.posted_at_dom==="2020-01-01T00:00:00.000Z"&&probe.posted_at_anomaly.posted_at_derived===SID_A_ISO,JSON.stringify(probe?.posted_at_anomaly));
}
// —— snowflake：status_id 位数异常降级为空 + probe 记账 ——
{
  const r=runCapture(`<article>${HEADER_BAD_SID}${BODY_EN}</article>`);
  const rec=r.records?.[0]?.record;
  const probe=r.records?.[0]?.probe;
  check("A.snowflake.bad-id.record",!!rec&&rec.status_id==="99999999999999999999999");
  check("A.snowflake.bad-id.empty",rec?.posted_at_raw==="",rec?.posted_at_raw);
  check("A.snowflake.bad-id.probe",probe?.snowflake_invalid===true&&probe?.degraded===true,JSON.stringify(probe));
}
// —— 正文启发式：正文块必中；header/翻译行/互动条不得混入 ——
{
  const r=runCapture(`<article>${HEADER_LINK_TIME}${TRANSLATE_ROW}${BODY_ZH}${GROUP_ZH}</article>`);
  const rec=r.records?.[0]?.record;
  const probe=r.records?.[0]?.probe;
  check("A.text.body-won",typeof rec?.text==="string"&&rec.text.startsWith("我们很高兴"),rec?.text?.slice(0,60));
  check("A.text.no-header",!!rec&&!rec.text.includes("@capcutapp")&&!rec.text.includes("17小时"),rec?.text?.slice(0,80));
  check("A.text.no-translate-row",!!rec&&!rec.text.includes("翻译自")&&!rec.text.includes("显示原文"),rec?.text?.slice(0,80));
  check("A.text.no-metric-chatter",!!rec&&!rec.text.includes("条回复")&&!rec.text.includes("转帖"),rec?.text?.slice(0,80));
  check("A.text.probe-candidates",Array.isArray(probe?.text_candidates)&&probe.text_candidates.length>=1&&typeof probe.text_candidates[0].text_len==="number",JSON.stringify(probe?.text_candidates));
}
// —— 互动数：中文 aria 全量解析 ——
{
  const r=runCapture(`<article>${HEADER_LINK_TIME}${BODY_ZH}${GROUP_ZH}</article>`);
  const rec=r.records?.[0]?.record;
  check("A.metrics.zh.replies",rec?.replies==="26",rec?.replies);
  check("A.metrics.zh.reposts",rec?.reposts==="155",rec?.reposts);
  check("A.metrics.zh.likes",rec?.likes==="264",rec?.likes);
  check("A.metrics.raw-kept",rec?.metrics_raw?.aria?.includes("264 次点赞")&&String(rec.metrics_raw.parsed?.likes).includes("264"),JSON.stringify(rec?.metrics_raw));
}
// —— 互动数：英文 aria 全量解析（K 单位保留字符串）——
{
  const r=runCapture(`<article>${HEADER_LINK_TIME}${BODY_EN}${GROUP_EN}</article>`);
  const rec=r.records?.[0]?.record;
  check("A.metrics.en.replies",rec?.replies==="5",rec?.replies);
  check("A.metrics.en.reposts",rec?.reposts==="12",rec?.reposts);
  check("A.metrics.en.likes",rec?.likes==="88",rec?.likes);
  check("A.metrics.en.views-detail",rec?.metrics_raw?.parsed?.views?.includes("1.2K"),JSON.stringify(rec?.metrics_raw?.parsed));
}
// —— context 顶行启发式 ——
{
  const r=runCapture(`<article><div>张三 转帖了</div>${HEADER_LINK_TIME}${BODY_ZH}${GROUP_ZH}</article>`);
  const rec=r.records?.[0]?.record;
  check("A.context.heuristic",rec?.timeline_kind==="context",rec?.timeline_kind);
  check("A.context.probe-source",r.records?.[0]?.probe?.context_source==="heuristic",JSON.stringify(r.records?.[0]?.probe));
  check("A.context.not-in-text",!!rec&&!rec.text.includes("转帖了"),rec?.text?.slice(0,80));
}
// —— 降级 (a)：正文块缺失（article 只有 header+互动条）出 record、text 空、记账不 throw ——
{
  const r=runCapture(`<article>${HEADER_LINK_TIME}${GROUP_ZH}</article>`);
  const rec=r.records?.[0]?.record;
  const probe=r.records?.[0]?.probe;
  check("A.degrade-no-text.record",!!rec&&rec.status_id===SID_A,JSON.stringify(r.records?.[0]).slice(0,200));
  check("A.degrade-no-text.text-empty",rec?.text==="",rec?.text);
  check("A.degrade-no-text.probe",probe?.text_source==="none"||probe?.text_source==="testid",JSON.stringify(probe));
}
// —— 降级 (b)：group aria 不可解/缺失 → metrics 空串 + probe 记账 ——
{
  const r=runCapture(`<article>${HEADER_LINK_TIME}${BODY_EN}${GROUP_BAD}</article>`);
  const rec=r.records?.[0]?.record;
  check("A.degrade-bad-aria.record",!!rec&&rec.status_id===SID_A);
  check("A.degrade-bad-aria.metrics-empty",rec?.likes===""&&rec?.reposts===""&&rec?.replies==="",JSON.stringify({l:rec?.likes,r:rec?.reposts,p:rec?.replies}));
  check("A.degrade-bad-aria.probe",r.records?.[0]?.probe?.metrics_note==="group_aria_unparsed",JSON.stringify(r.records?.[0]?.probe));
}
{
  const r=runCapture(`<article>${HEADER_LINK_TIME}${BODY_EN}</article>`);
  const rec=r.records?.[0]?.record;
  check("A.degrade-no-group.record",!!rec);
  check("A.degrade-no-group.metrics-empty",rec?.likes===""&&rec?.reposts===""&&rec?.replies==="");
  check("A.degrade-no-group.probe",r.records?.[0]?.probe?.metrics_note==="group_absent",JSON.stringify(r.records?.[0]?.probe));
}
// —— 降级 (c)：零图片命中 → images 为空数组不 throw ——
{
  const r=runCapture(`<article>${HEADER_LINK_TIME}${BODY_EN}${GROUP_ZH}</article>`);
  const rec=r.records?.[0]?.record;
  check("A.degrade-no-img.record",!!rec);
  check("A.degrade-no-img.images-empty",Array.isArray(rec?.images)&&rec.images.length===0,JSON.stringify(rec?.images));
}
// —— 降级：article 无 time（L3）仍出 record，posted_at 走 snowflake 推导 ——
{
  const r=runCapture(`<article>${HEADER_NO_TIME}${BODY_EN}</article>`);
  const rec=r.records?.[0]?.record;
  const probe=r.records?.[0]?.probe;
  check("A.degrade-no-time.record",!!rec&&rec.status_id===SID_C);
  check("A.degrade-no-time.posted-derived",rec?.posted_at_raw===SID_C_ISO,rec?.posted_at_raw);
  check("A.degrade-no-time.probe",probe?.time_source==="none"&&probe?.posted_at_source==="snowflake"&&probe?.degraded===false,JSON.stringify(probe));
}
// —— 无 canonical 链接行：仅 probe 行，dom_at_enumeration 保留 ——
{
  const r=runCapture(`<article><div><div>无链接行</div></div></article>`);
  const row=r.records?.[0];
  check("A.no-canonical.probe-only",!row?.record&&!!row?.probe,JSON.stringify(row).slice(0,200));
  check("A.no-canonical.enumeration",row?.probe?.dom_at_enumeration?.status_link_count===0&&row?.probe?.article_times===0,JSON.stringify(row?.probe));
}
// —— 图片：pbs.twimg.com/media 命中 + has_video 旗标 ——
{
  const r=runCapture(`<article>${HEADER_LINK_TIME}${BODY_EN}${GROUP_ZH}${IMG_TAG}<video src="x"></video></article>`);
  const rec=r.records?.[0]?.record;
  check("A.img.media-hit",rec?.images?.length===1&&rec.images[0].includes("pbs.twimg.com/media"),JSON.stringify(rec?.images));
  check("A.img.has-video",rec?.has_video===true&&r.records?.[0]?.probe?.has_video===true);
}

// ============================ Part B: transport 失败取证自证 ============================
const AUTH="http://127.0.0.1:8774/api/x-list-intake";
const SHADOW="http://127.0.0.1:8774/api/x-list-intake-shadow";
globalThis.__ymHarnessJobs={};

function makeJob(id){
  const intId=Math.abs([...String(id)].reduce((h,c)=>h*31+c.charCodeAt(0)|0,7))%100000+100;
  const deadline=new Date(Date.now()+3600e3).toISOString();
  const job={id:intId,lease:"lease-"+id,deadline,packet:{readonly:true,account:"@ymtuanlive",
    list_id:"123456",list_url:"https://x.com/i/lists/123456",
    window:{date:"2026-12-12",start:"2026-12-11T23:30:00Z",end:deadline,shift:"morning",
      previous_receipt:null,history_gaps_before_read:[]},shift:"morning"}};
  globalThis.__ymHarnessJobs[intId]=JSON.parse(JSON.stringify(job));
  return job;
}
function makeLedger(){
  const events=[];
  const wrap=name=>async(...a)=>{events.push(name);return true;};
  return{events,reserveList:wrap("reserveList"),registerListWindow:wrap("registerListWindow"),
    attachList:wrap("attachList"),use:wrap("use"),annotate:wrap("annotate"),
    issueList:wrap("issueList"),release:wrap("release"),settleList:wrap("settleList"),
    closeReceivedList:async()=>{events.push("closeReceivedList");return {closed:true};},
    closeOwned:async()=>{events.push("closeOwned");return {closed:true};},
    listOpeningFailed:wrap("listOpeningFailed"),
    settleListBeforeClaim:async()=>({held:[]}),retain:wrap("retain")};
}
function makeFailWorld(nextAuth){
  const calls=[];
  const createdWindows=[];
  const tab={id:901,incognito:false,pinned:false,windowId:null,url:"",pendingUrl:undefined,status:"complete"};
  const win={id:77,incognito:false,tabs:[]};
  let navigated=false;
  const server=(url,action,body)=>{
    if(action==="next")return{ok:true,job:nextAuth.shift()||null};
    if(action==="claim")return{ok:true,job:globalThis.__ymHarnessJobs[body.id]||null};
    if(action==="finish")return{ok:true,receipt:{file:`${body.id}-capture.json`,source_sha256:"a".repeat(64),stop_scope:null,stop:null}};
    return{ok:true};
  };
  globalThis.YangmaoIdentityProof={domForensics:function harnessDomForensics(){return {marker:"harness_forensics",article_skeleton:{items:2}};}};
  const world={calls,createdWindows,
    inspect:function harnessInspect(){throw new Error("never runs in page");}};
  globalThis.chrome={
    system:{display:{getInfo:async()=>([
      {bounds:{left:0,top:0,width:1920,height:1080}},
      {bounds:{left:1920,top:0,width:1720,height:1440}}])}},
    windows:{
      create:async(args)=>{createdWindows.push(args);win.tabs.length=0;
        win.left=args.left;win.top=args.top;win.width=args.width;win.height=args.height;
        win.state=args.state||"normal";tab.windowId=win.id;tab.url=args.url;
        tab.pendingUrl=undefined;win.tabs.push({...tab});return win;},
      get:async(id)=>(id===win.id?{...win}:null),
      update:async()=>({...win}),
    },
    tabs:{
      query:async()=>win.tabs.map(t=>({...t})),
      get:async(id)=>{
        if(id!==tab.id)throw new Error("unknown tab");
        return{...tab,windowId:win.id,
          url:navigated?"https://x.com/i/lists/123456":tab.url,
          pendingUrl:undefined,status:"complete"};},
      update:async(id,{url})=>{navigated=true;tab.url=url;return{...tab};},
    },
    scripting:{
      executeScript:async({target,func,args})=>{
        const documentId=target.documentIds?target.documentIds[0]:"doc-1";
        if(func===globalThis.YangmaoIdentityProof?.domForensics)
          return[{frameId:0,documentId,result:{marker:"harness_forensics",article_skeleton:{items:2}},error:null}];
        const body=String(func);
        if(body.includes("document.visibilityState"))
          return[{frameId:0,documentId,result:"visible",error:null}];
        if(body.includes("location.href===url")||body.includes("location.href !== expectedUrl"))
          return[{frameId:0,documentId,result:true,error:null}];
        if(func===world.inspect)
          return[{frameId:0,documentId,result:{proofReady:true},error:null}];
        return[{frameId:0,documentId,result:{pass:true},error:null}];
      },
    },
  };
  globalThis.fetch=async(url,init)=>{
    const body=JSON.parse(init.body);
    calls.push({url,action:body.action,body});
    return{ok:true,status:200,json:async()=>server(url,body.action,body)};
  };
  return world;
}
function makeLane(t,ledger,world){
  return t.create({engine:()=>"chrome",pairingToken:async()=>"tok",stops:new Map(),
    inspect:world.inspect,waiting:async()=>{},reloading:()=>{},tabLedger:ledger});
}

// 硬门：timeline_gap 失败单 detail 必须同时含 capture_boundary 与 dom_forensics。
async function scenarioFailure(stopReason,label){
  const world=makeFailWorld([makeJob("auth-"+label)]);
  globalThis.YangmaoLists={run:async(args,helpers)=>{
    await helpers.navigate(args.tabId,args.packet.list_url);
    return{count:0,boundary:{
      stop_reason:stopReason,gap_reason:"harness_gap",
      network_stop_evidence:null,
      unextracted_rows:{count:5,samples:[{i:0,probe:{a:1}},{i:1,probe:{a:2}},{i:2,probe:{a:3}},{i:3,probe:{a:4}},{i:4,probe:{a:5}}]},
      batches:[[{status_id:"1"}],[{status_id:"2"},{status_id:"3"}]],
      scroll_trace:[{y:0},{y:500},{y:900},{y:1200}]},
      window:args.packet.window};
  }};
  delete globalThis.YangmaoListTransport;
  eval(transportSrc);
  const t=globalThis.YangmaoListTransport;
  const lane=makeLane(t,makeLedger(),world);
  try{await lane.poll();}catch(e){results.push("POLLERR-"+label+" "+String(e&&e.stack||e).slice(0,300));}
  return world.calls.filter(c=>c.action==="finish");
}
(async()=>{
  // B1: timeline_gap → failed + capture_boundary + dom_forensics
  {
    const fin=await scenarioFailure("timeline_gap","gap");
    check("B.gap.finish-emitted",fin.length===1,fin.length);
    const d=fin[0]?.body?.detail||{};
    check("B.gap.outcome-failed",fin[0]?.body?.outcome==="failed",fin[0]?.body?.outcome);
    check("B.gap.capture_boundary",!!d.capture_boundary,Object.keys(d).join(","));
    check("B.gap.dom_forensics",d.dom_forensics?.marker==="harness_forensics",JSON.stringify(d.dom_forensics).slice(0,160));
    const cb=d.capture_boundary||{};
    check("B.gap.cb.stop_reason",cb.stop_reason==="timeline_gap",cb.stop_reason);
    check("B.gap.cb.gap_reason",cb.gap_reason==="harness_gap",cb.gap_reason);
    check("B.gap.cb.count",cb.count===0,cb.count);
    check("B.gap.cb.unextracted",cb.unextracted_rows?.count===5&&cb.unextracted_rows?.samples?.length===4,JSON.stringify(cb.unextracted_rows).slice(0,160));
    check("B.gap.cb.batches_shape",cb.batches_shape?.batch_count===2&&JSON.stringify(cb.batches_shape?.rows_per_batch)==="[1,2]",JSON.stringify(cb.batches_shape));
    check("B.gap.cb.batches-no-ids",!JSON.stringify(cb.batches_shape||{}).includes("status_id"));
    check("B.gap.cb.scroll_tail",Array.isArray(cb.scroll_trace_tail)&&cb.scroll_trace_tail.length===3&&cb.scroll_trace_tail[0]?.y===500,JSON.stringify(cb.scroll_trace_tail));
  }
  // B2: empty_timeline 同族
  {
    const fin=await scenarioFailure("empty_timeline","empty");
    const d=fin[0]?.body?.detail||{};
    check("B.empty.outcome-failed",fin[0]?.body?.outcome==="failed");
    check("B.empty.dom_forensics",d.dom_forensics?.marker==="harness_forensics",JSON.stringify(d.dom_forensics).slice(0,160));
  }
  // B3: 访问族 stop（x_captcha_required）→ outcome=stop，不出 capture_boundary
  {
    const fin=await scenarioFailure("x_captcha_required","captcha");
    check("B.stop.outcome-stop",fin[0]?.body?.outcome==="stop",fin[0]?.body?.outcome);
    check("B.stop.no-capture_boundary",!fin[0]?.body?.detail?.capture_boundary,Object.keys(fin[0]?.body?.detail||{}).join(","));
  }

  console.log(results.join("\n"));
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail?1:0);
})();
