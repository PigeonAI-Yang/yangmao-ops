importScripts("x-access-stops.js");
importScripts("identity-proof.js");
importScripts("x-lists.js", "x-list-transport.js", "relationship-follow.js", "relationship-following-scan.js", "night-review.js", "growth-visible.js", "growth-api.js", "growth-chrome.js", "tab-ledger.js");
// ordered-proof.js 发前连续性门禁已按 2026-12-05 CTO 裁定退役:装版只做
// 就绪等待,真伪裁决全部在发后公开回读;该模块不再装载,文件保留作历史对照。
importScripts("upload-bind.js");
importScripts("postverify-core.js");
importScripts("x-post-metrics-transport.js");
importScripts("x-read-scan.js");
importScripts("article-core.js","article-quote.js","article-shell.js");
importScripts("articles.js", "article-transport.js");
importScripts("bilibili-chrome-view.js", "bilibili-chrome.js", "bilibili-transport.js");
importScripts("daily-video-publish.js");
importScripts("wechat-mp.js");
importScripts("x-read-transport.js");
importScripts("forum-reddit.js");
importScripts("forum-reddit-transport.js");
importScripts("w1-render.js");
importScripts("w1-render-transport.js");
importScripts("desktop-identity.js", "desktop-transport.js", "screenshot-transport.js");
importScripts("x-post-forms.js");
importScripts("x-thread-transport.js");
const tabLedger = globalThis.YangmaoTabLedger;
// 启动清扫:只清掉标签本身已消失的登记,仍在的标签保持原保留理由,
// worker 重启不是关闭它们的理由。
if(tabLedger)tabLedger.sweep().catch(()=>{});
// r49: only pages created by this version carry managed ownership. Recover
// each serial execution position independently before any new claim; old
// r48/history pages are intentionally outside this boundary.
if(tabLedger&&tabLedger.recoverTemporary){
  (async()=>{
    for(const lane of ["x-follow","x-unfollow","x-following-scan","x-post-metrics"])
      await tabLedger.recoverTemporary(lane).catch(()=>{});
  })();
}
// 存量 evidence 孤儿一次清扫（12-13 三修单）：台账审计确认无人引用的历史
// evidence 滞留标签关闭并记录回执。证据进数据库,浏览器不留尸体。
if(tabLedger&&tabLedger.sweepEvidenceOrphans)tabLedger.sweepEvidenceOrphans().catch(()=>{});
// 冻结三件套之三:SW 崩溃/重启/换装后重放 chrome.storage.local 里的在途单
// 标记,无意图按 not_submitted 快速退回、有意图按 unknown/execute_interrupted
// 落账(实现见下),防止孤儿单永远悬在服务端无人收尾。幂等:local 键落账成功
// 即删,重启重复启动不会重复落账。启动重放在函数与其重入守卫初始化后立即
// 接线;不能在顶层抢先调用,否则 let/const 尚在 TDZ,启动恢复会静默失效。

// item 235 硬化：jobs 由纯内存 Set 升格为带元数据的 Map。原罪是 execute()
// 内部任何永不 resolve 的 await 会让 jobs.size 永久非零,pollDue 首行闸把
// 整条发布车道静默掐死——无告警、无自愈、无观测面(12-10 CTO 设计评审
// 裁定三件套:进步心跳看门狗+finish 单发令牌+车道观测面)。
// 生死判据是进步而非耗时:lastProgress 停滞超 5 分钟判悬挂,慢重扫每拍
// 有 mark 永不误杀。条目在 watchdog 强制结案后保留到 execute 自己收尾,
// 僵尸 continuation 再调 finish 直接丢弃(见 execute 内 finish 单发令牌)。
// finishSealed 是墓碑集:看门狗结案成功的单即刻封口——即便条目随后
// 释放(车道闸门重开),僵尸 continuation 迟到的 finish 也永远被丢弃,
// 不会把已落账的 unknown 重新竞争。lastZombie 把最近一次僵尸丢弃
// 暴露在遥测里,落注记不靠运气。
const finishSealed = new Set();
let lastZombie = null;
const jobs = new Map(); // id -> {entered_at,last_progress_at,last_mark,lease,finish,force_closing,finishUsed,terminalBooked}
const JOBS_STALL_MS = 5*60*1000;
function jobsTrack(id){
  if(!jobs.has(id))jobs.set(id,{entered_at:Date.now(),last_progress_at:Date.now(),last_mark:null,
    lease:null,finish:null,force_closing:false,finishUsed:false,terminalBooked:false});
}
function jobsProgress(id,step){
  const entry=jobs.get(id);
  if(entry){entry.last_progress_at=Date.now();entry.last_mark=step||entry.last_mark;}
}
function jobsTelemetry(){
  return [...jobs.entries()].map(([id,entry])=>({id,
    entered_at:new Date(entry.entered_at).toISOString(),
    last_progress_at:new Date(entry.last_progress_at).toISOString(),
    last_mark:entry.last_mark,age_ms:Date.now()-entry.entered_at,
    stall_ms:Date.now()-entry.last_progress_at,
    ...(entry.zombie_finish_at?{zombie_finish_at:new Date(entry.zombie_finish_at).toISOString()}:{}),
    ...(entry.force_closing?{force_closing:true}:{})}));
}
// 看门狗一拍:超龄悬挂单强制按 unknown(execute_watchdog_stall) 结案。
// force_closing 防止逐拍重复;结案失败不删除条目,下一拍重试——阻塞重试
// 优于永久掐死车道。结案后条目仍由 execute 自己的 finally 删除。
async function jobsWatchdog(){
  const now=Date.now();
  for(const [id,entry] of [...jobs.entries()]){
    if(entry.force_closing||!entry.finish||!entry.lease||finishSealed.has(id))continue;
    // finish 已成功落账、只是 execute 的收尾挂住：终态证据已 durable，可以
    // 封口并释放内存条目；失败重试中的 finishUsed 尚未 terminalBooked，
    // 绝不能把下一次 discarded 当成成功。
    if(entry.finishUsed){
      if(entry.terminalBooked&&now-entry.last_progress_at>=JOBS_STALL_MS){
        finishSealed.add(id);jobs.delete(id);
      }
      continue;
    }
    if(now-entry.last_progress_at<JOBS_STALL_MS)continue;
    entry.force_closing=true;
    try{
      const booked=await entry.finish("unknown",{reason:"execute_watchdog_stall",
        last_mark:entry.last_mark,
        stall_ms:now-entry.last_progress_at,
        note:"进步心跳停滞超时,看门狗强制结案;僵尸 continuation 若苏醒再 finish 会被单发令牌丢弃"});
      if(!(booked?.recorded===true||booked?.terminal_refusal===true))
        throw new Error("watchdog finish not durable");
      // 结案写盘成功:封口+释放条目——车道闸门(pollDue 的 jobs.size
      // 检查)随之重开,一条悬挂单不再永久掐死发布车道。僵尸帧仍在
      // 内存里(JS 无法杀死 promise),但它的 finish 已被墓碑拦截。
      finishSealed.add(id);
      if(finishSealed.size>200){const oldest=finishSealed.values().next().value;finishSealed.delete(oldest);}
      jobs.delete(id);
    }catch(error){
      entry.force_closing=false;
    }
  }
}
function jobsRelease(id){
  const entry=jobs.get(id);
  if(entry?.force_closing)return false;
  jobs.delete(id);return true;
}
const stops = new Map();
const ORIGIN = "http://127.0.0.1:8774";
const WORKBENCH = "http://127.0.0.1:8774/browser-extension";
const PROTOCOL = "account-home-v6";
const VERSION = chrome.runtime.getManifest().version;
// 运行时指纹:worker 每次直发调用自带 BUILD_ID,服务端记录最新所见。
// 换装纪律(2026-12-28 实证立规):Chrome 只在注册偏好里的扩展版本与当前
// manifest 版本不一致时重注册扩展 service worker;同版本仅换 service_worker
// 文件名不会改变既有注册。部署脚本因此同时轮换 runtime manifest 版本与
// background-sw-rNN.js 文件名——版本错位迫使下一次浏览器装载重注册,
// 文件名戳避开脚本缓存。BOOTED_AT 是本次 worker 启动时刻,供区分
// 「同一 id 但换了实例」。
const BUILD_ID = "runtimeactivate-20261228T150824Z-r162";
const BOOTED_AT = new Date().toISOString();
const RECEIPT_GEN="postverify-r2";
let reloading = false;
const engine = () => /\bEdg\//.test(navigator.userAgent)?"edge":/\bChrome\//.test(navigator.userAgent)?"chrome":null;
// 本机配对令牌:工作台页面(同源,受 same_host 保护)经桥发放一次,
// 服务工作者持久持有。之后自动接单的直发调用凭令牌通过服务端校验;
// 任意网页跨域写入没有令牌,照旧被拒。
async function pairingToken(){
  const {ym_pairing}=await chrome.storage.local.get("ym_pairing");
  return typeof ym_pairing==="string"&&ym_pairing?ym_pairing:null;
}
// 发布核验时序调参(2026-12-07 核验时序缺陷修复,站长工程铁律可配置):
// 默认值为修复后基线;chrome.storage.local 键 ym_verify_tuning 可按需覆盖,
// 未设置或非法值一律按字段回落默认(CTO 12-07 复核裁决:字段级合法整数+
// 合理上限,reload_retries 允许 0;不设上限的 1e12 与非整数的 0.5 均视为
// 非法并回落默认,不参与运算)。参数语义与合法范围:
//   settle_ms      单次 chrome.tabs.reload 后等待标签载完的上限(默认 20000,旧值 10000)
//                  合法整数范围 2000-120000
//   scan_rounds    profile 扫描总轮数,每轮间隔约 500ms(默认 96,旧值 48)
//                  合法整数范围 8-480
//   reload_every   每多少轮强制整页重载一次(默认 8,旧值 6)
//                  合法整数范围 1-96(0 会使取模永不命中,按非法处理)
//   reload_retries reload 载不完时允许的追加尝试次数(默认 2,旧行为=一次失败即判死)
//                  合法整数范围 0-5(0=不追加,回到旧行为但不判死之外的异常仍区分记录)
// item 274: fixed periodic reload is retired. The legacy key stays for
// historical comparison only; scan budget, stall limit and reload cap rule.
const VERIFY_TUNING_DEFAULTS={settle_ms:20000,scan_rounds:96,reload_every:8,reload_retries:2,
  scan_budget_ms:360000,reload_cap:2,stall_rounds:10};
const VERIFY_TUNING_BOUNDS={
  settle_ms:[2000,120000],
  scan_rounds:[8,480],
  reload_every:[1,96],
  reload_retries:[0,5],
  scan_budget_ms:[30000,3600000],
  reload_cap:[0,6],
  stall_rounds:[4,60],
};
function verifyTuningValue(key,value){
  const bounds=VERIFY_TUNING_BOUNDS[key];
  if(!bounds||!Number.isInteger(value))return VERIFY_TUNING_DEFAULTS[key];
  if(value<bounds[0]||value>bounds[1])return VERIFY_TUNING_DEFAULTS[key];
  return value;
}
async function verifyTuning(){
  try{
    const {ym_verify_tuning}=await chrome.storage.local.get("ym_verify_tuning");
    const out={...VERIFY_TUNING_DEFAULTS};
    if(ym_verify_tuning&&typeof ym_verify_tuning==="object"){
      for(const k of Object.keys(VERIFY_TUNING_DEFAULTS)){
        if(k in ym_verify_tuning)out[k]=verifyTuningValue(k,ym_verify_tuning[k]);
      }
    }
    return out;
  }catch{return {...VERIFY_TUNING_DEFAULTS};}
}

// 标签用完即关三件套之三:独立孤儿扫描调参(2026-12-26 站长亲令,
// 工程铁律可配置)。chrome.storage.local 键 ym_tab_closeout 可按需覆盖,
// 未设置或非法值一律按字段回落默认(与 verify_tuning 同一裁决口径)。
// 参数语义与合法范围:
//   enabled           周期扫描总开关(默认 true;false 时只剩启动一次性清扫)
//   interval_minutes  chrome.alarms 周期(默认 15 分钟,合法 5-120)
//   marker_min_age_ms 无台账占位残渣的最小龄(默认 30 分钟,合法 5-360 分钟)
//                     ——新开的占位可能正在 attach 途中,龄不够绝不碰
//   zombie_min_age_ms 台账僵尸 in_progress 的最小龄(默认 2 小时,合法 30 分钟-12 小时)
//   lanes             纳入收割的车道白名单(数组;默认纯读车道四+占位残渣三,
//                     写单车道 short 永远排除——SW 重启丢引用后按时间收割必误关
//                     在途写单,12-13 CTO 裁定此危险已实证)
const TAB_CLOSEOUT_DEFAULTS={
  enabled:true,
  interval_minutes:15,
  marker_min_age_ms:30*60*1000,
  zombie_min_age_ms:2*60*60*1000,
  desktop_open_hold_ms:2*60*60*1000,
  lanes:["x-follow","x-unfollow","x-following-scan","x-list","x-growth-read","x-post-metrics","bilibili-metrics","x-read","forum-reddit","w1-render","x-screenshot","desktop-open"],
};
const TAB_CLOSEOUT_BOUNDS={
  interval_minutes:[5,120],
  marker_min_age_ms:[5*60*1000,6*60*60*1000],
  zombie_min_age_ms:[30*60*1000,12*60*60*1000],
  desktop_open_hold_ms:[30*60*1000,24*60*60*1000],
};
async function tabCloseoutTuning(){
  try{
    const {ym_tab_closeout}=await chrome.storage.local.get("ym_tab_closeout");
    const out={...TAB_CLOSEOUT_DEFAULTS};
    if(ym_tab_closeout&&typeof ym_tab_closeout==="object"){
      if(typeof ym_tab_closeout.enabled==="boolean")out.enabled=ym_tab_closeout.enabled;
      for(const k of Object.keys(TAB_CLOSEOUT_BOUNDS)){
        const v=ym_tab_closeout[k];
        const [min,max]=TAB_CLOSEOUT_BOUNDS[k];
        if(Number.isInteger(v)&&v>=min&&v<=max)out[k]=v;
      }
      if(Array.isArray(ym_tab_closeout.lanes)&&ym_tab_closeout.lanes.length&&
         ym_tab_closeout.lanes.every(l=>typeof l==="string"&&/^[a-z0-9-]{1,40}$/.test(l)&&l!=="short"))
        out.lanes=[...new Set(ym_tab_closeout.lanes)];
    }
    return out;
  }catch{return {...TAB_CLOSEOUT_DEFAULTS};}
}
// 孤儿扫描入口:启动一次+周期 alarm,共用一个执行体。sinceMs 用 BOOTED_AT
// 的真实换装边界——本版 worker 启动前产生的僵尸登记不自动碰(在途老单
// 可能是别的版本引用的,证据面归人工审计),本版之后产生的才按超龄收割。
const CLOSEOUT_ALARM="ym-tab-closeout-sweep";
const bootMs=Date.parse(BOOTED_AT);
async function runOrphanSweep(trigger){
  if(!tabLedger||typeof tabLedger.sweepOrphanedTabs!=="function")return null;
  const cfg=await tabCloseoutTuning();
  const result=await tabLedger.sweepOrphanedTabs({
    markerMinAgeMs:cfg.marker_min_age_ms,
    zombieMinAgeMs:cfg.zombie_min_age_ms,
    zombieIntervalMs:Math.max(5*60*1000,cfg.interval_minutes*60*1000),
    desktopOpenHoldMs:cfg.desktop_open_hold_ms,
    lanes:cfg.lanes,
    sinceMs:Number.isFinite(bootMs)?bootMs:0,
  }).catch(()=>null);
  // evidence 孤儿重扫随周期走(12-13 三修单同款,原只跑启动一次——新产生
  // 的 evidence 滞留也要收,证据早进数据库,浏览器不留尸体)。
  if(typeof tabLedger.sweepEvidenceOrphans==="function")
    await tabLedger.sweepEvidenceOrphans().catch(()=>{});
  if(result&&(result.results?.length||result.zombies?.swept))
    console.log("孤儿扫描["+trigger+"]: 收",result.results?.length||0,"僵尸",result.zombies?.swept||0);
  return result;
}
async function armOrphanSweep(){
  const cfg=await tabCloseoutTuning();
  if(cfg.enabled)chrome.alarms.create(CLOSEOUT_ALARM,{periodInMinutes:cfg.interval_minutes,persistAcrossSessions:true});
}
void armOrphanSweep().catch(()=>{});
void runOrphanSweep("boot").catch(()=>{});

// 冻结三件套之一(2026-12-09 站长亲令修复,实证根因=beforeunload 对话框
// 冻结全实例 JS 面):executeScript 注入绝不能无限等——页面被 beforeunload
// 模态/卡死帧冻结时注入 promise 永不 settle,catch 无效,车道单线程饿死。
// 所有注入统一走这里:超时即按失败返回,由调用方按读取/写入语义判死或落
// unknown;永不再允许「注入永悬」存在。
function injectionBudget(phase){
  // 写路径(可能已发生副作用的相)预算放宽,打字与上传是正常慢相;读路径
  // 20 秒足够——读不出即页面已死,等再久也无意义。
  if(phase==="upload")return 90*1000;
  if(phase==="prepare_text"||phase==="open_native")return 60*1000;
  return 20*1000;
}
async function runInjection(init,phase,budgetMs){
  const budget=Number.isFinite(budgetMs)&&budgetMs>0?budgetMs:injectionBudget(phase);
  let timer=null;
  try{
    return await Promise.race([
      init,
      new Promise((_,reject)=>{
        timer=setTimeout(()=>reject(Object.assign(new Error("script_injection_timeout"),
          {code:"script_injection_timeout",phase:typeof phase==="string"?phase:null,
           budget_ms:budget})),budget);
      }),
    ]);
  }finally{
    if(timer!==null)clearTimeout(timer);
  }
}
function isInjectionTimeout(error){
  return error?.code==="script_injection_timeout"||error?.message==="script_injection_timeout";
}

// 冻结三件套之三:SW 崩溃/重启/换装后的在途单孤儿回收。执行中的 job 入内存
// jobs 集,SW 一旦死亡,内存集连同 execute() 调用帧一起死,服务端收据永远
// 到达不了;session 存储又会随扩展换装清空,正是 #207 的死等缺口。in-flight
// 标记因此入 chrome.storage.local:它跨过 SW 重启、扩展重载与浏览器重启,
// 由下一个启动的 worker 重放。重放先按无意图 not_submitted 结算——提交意图
// 尚未落库时点击副作用不可能存在;服务端若拒绝(说明 intent 已落库),再按
// unknown/execute_interrupted 归档进入既有对账链。
async function markInflight(jobId,lease){
  try{
    if(!Number.isSafeInteger(jobId)||typeof lease!=="string"||!lease)return;
    await chrome.storage.local.set({["ym_inflight_"+jobId]:
      {id:jobId,lease,at:new Date().toISOString()}});
  }catch{}
}
async function clearInflight(jobId){
  try{
    if(!Number.isSafeInteger(jobId))return;
    await chrome.storage.local.remove("ym_inflight_"+jobId);
  }catch{}
}
let recoverInterruptedJobsRunning=false;
async function recoverInterruptedJobs(){
  if(recoverInterruptedJobsRunning)return;
  recoverInterruptedJobsRunning=true;
  try{
  try{
    const all=await chrome.storage.local.get(null);
    for(const [key,value] of Object.entries(all||{})){
      if(!key.startsWith("ym_inflight_")||!value||typeof value!=="object")continue;
      const jobId=value.id;
      const remove=()=>chrome.storage.local.remove(key).catch(()=>{});
      if(!Number.isSafeInteger(jobId)||typeof value.lease!=="string"||!value.lease){
        await remove();
        continue;
      }
      // 业务心跳也补跑回收后,必须先排除本 worker 内存里仍在执行的活单:
      // in-flight 键要等 finish 落账后才清除,长单执行期间必然仍带键;
      // 把它当孤儿重放会在点击前误落 not_submitted。SW 真重启时内存 jobs
      // 已同灭,存活执行帧与孤儿判定不可能同时存在。
      if(jobs.has(jobId))continue;
      // 死标记卫生:超过 24 小时的孤儿不再回放(服务端早已续批/核销,
      // 再落账只会污染),直接清键。
      const ageMs=Date.now()-Date.parse(value.at||0);
      if(!Number.isFinite(ageMs)||ageMs>24*3600*1000){
        await remove();
        continue;
      }
      const replay=state=>directCall({action:"finish",id:jobId,lease:value.lease,state,
        receipt:{action:"finish",state,
          reason:state==="not_submitted"?"not_submitted_after_preparing_stall":"execute_interrupted",
          detail:state==="not_submitted"?
            "service worker restarted before submit intent; pre-intent execution cannot have submitted, settling as not submitted":
            "service worker restarted after submit intent; job outcome unverifiable, needs manual reconciliation",
          inflight_since:value.at||null}});
      try{
        await replay("not_submitted");
        await remove();
      }catch(error){
        const message=String(error?.message||error);
        // 终态与租约不存在都是永久性结局:旧执行帧已没有任何能改变账本的
        // 凭证,残键只会每次启动重放噪声。网络/5xx 不是这支,残键留下次再试。
        if(/已有终态|该扩展未领取此任务/.test(message)){
          await remove();
          continue;
        }
        // 无意图是中断前最常见形态,所以先试 not_submitted;服务端已有 intent
        // 时按业务校验拒绝。直发层把所有业务拒绝压成 refused: 前缀,这里只对
        // 该类拒绝补试 unknown,网络错误不留未知误报。
        if(!message.startsWith("refused:")){
          console.warn("[ym] in-flight replay failed",jobId,message.slice(0,120));
          continue;
        }
        try{
          await replay("unknown");
          await remove();
        }catch(fallbackError){
          const fallbackMessage=String(fallbackError?.message||fallbackError);
          if(/已有终态|该扩展未领取此任务/.test(fallbackMessage))await remove();
          else console.warn("[ym] in-flight replay failed",jobId,fallbackMessage.slice(0,120));
        }
      }
    }
  }catch{}
  }finally{recoverInterruptedJobsRunning=false;}
}
// 启动即补一次；后续每个业务心跳还会补跑，覆盖维护停服造成的首次网络失败。
void recoverInterruptedJobs().catch(()=>{});

async function workbenchCall(tabId,body){
  const result=await chrome.tabs.sendMessage(tabId,{type:"bridge",body},{frameId:0});
  if(result?.error)throw Error(result.error);
  if(!result?.ok)throw Error("正式工作台没有回执");
  return result.ok;
}
const INTENT_RESPONSE_TIMEOUT_MS=20000;
async function directCall(body,options={}){
  if(body?.action==="media"){
    const p=body.path;
    // mediafix-r53:稿卡名可能带尾部空格(如 P-20261216-03 ),服务端组装包
    // href 原样输出未编码。校验前先解码(%20 或裸空格殊途同归),校验形状放行
    // 空格,取图时按解码后事实卡名重新编码,两种来料形态走同一校验同一取图。
    let decoded=p;
    try{decoded=decodeURIComponent(typeof p==="string"?p:"");}catch{}
    const mm=typeof decoded==="string"&&decoded.match(/^\/api\/days\/(\d{4}-\d{2}-\d{2})\/media\/([A-Za-z0-9 -]+)\/([a-f0-9]{64})$/);
    if(!mm)throw Error("不是已登记稿图");
    const q=`/api/days/${mm[1]}/media/${encodeURIComponent(mm[2])}/${mm[3]}`;
    const response=await fetch(ORIGIN+q,{cache:"no-store",signal:AbortSignal.timeout(8000)});
    if(!response.ok)throw Error("审定原图读取失败");
    const blob=await response.blob();
    if(!["image/png","image/jpeg","image/webp"].includes(blob.type)||blob.size>4*1024*1024)
      throw Error("审定图格式或大小不符");
    const bytes=new Uint8Array(await blob.arrayBuffer());
    let raw="";
    for(let i=0;i<bytes.length;i+=8192)raw+=String.fromCharCode(...bytes.subarray(i,i+8192));
    return {base64:btoa(raw),mime:blob.type};
  }
  const desktopIds=await globalThis.YangmaoDesktopIdentity.shared().fields().catch(()=>null);
  body={...body,runtime:{build_id:BUILD_ID,manifest_version:VERSION,booted_at:BOOTED_AT,extension_url:chrome.runtime.getURL(""),
    instance_uuid:desktopIds?desktopIds.instance_uuid:null,engine:engine()||null,
    profile_tag:desktopIds?desktopIds.profile_tag:null}};
  const headers={"Content-Type":"application/json"};
  const token=await pairingToken();
  if(token)headers["X-YM-Extension-Pairing"]=token;
  const timeoutMs=body.action==="intent"?Math.min(INTENT_RESPONSE_TIMEOUT_MS,Math.max(0,Number(options?.windowEnd)-Date.now())):
    body.action==="claim"||body.metrics_reconcile||body.action==="bind_tab"||body.action==="finish"?30000:8000;
  const r=await fetch(ORIGIN+"/api/browser-extension/jobs",{method:"POST",signal:AbortSignal.timeout(timeoutMs),
    headers,body:JSON.stringify(body)});
  let result;
  try{result=await r.json();}catch(error){
    if(body?.action==="intent")throw Error("intent_response_uncertain");
    throw error;
  }
  if(!r.ok){
    const reason=typeof result?.error==="string"&&result.error?result.error:"工作台请求未完成";
    if(body?.action==="intent"&&[403,409].includes(r.status)&&typeof result?.error==="string"&&result.error.trim())throw Error("refused: "+reason.slice(0,180));
    if(body?.action==="intent")throw Error("intent_response_uncertain:"+r.status);
    if(r.status>=500&&(body.action==="claim"||body.action==="finish"||body.action==="reconcile"&&body.metrics_reconcile))
      throw Object.assign(Error("workbench_http_"+r.status),{localUnavailable:true});
    throw Error("refused: "+reason);
  }
  return result;
}
const waiting = ms => new Promise(resolve=>setTimeout(resolve,ms));
// Shared X pacing state for sampling and relationship actions. This gates the
// navigation/action that causes page API traffic; it does not intercept or
// rewrite X's own internal XHRs. State is persisted so a worker restart cannot
// reset the hourly budget or create a burst.
const YangmaoXRequestPacer = globalThis.YangmaoXRequestPacer || (()=>{
  const key="ym_x_request_pacing";
  const defaults={minimum_interval_seconds:8,jitter_max_seconds:7,profile_min_gap_seconds:6,hourly_x_request_budget:300};
  let tail=Promise.resolve();
  const normalise=(raw={})=>({
    minimum_interval_seconds:Number.isFinite(Number(raw.minimum_interval_seconds))?Math.max(1,Math.min(60,Number(raw.minimum_interval_seconds))):defaults.minimum_interval_seconds,
    jitter_max_seconds:Number.isFinite(Number(raw.jitter_max_seconds))?Math.max(0,Math.min(60,Number(raw.jitter_max_seconds))):defaults.jitter_max_seconds,
    profile_min_gap_seconds:Number.isFinite(Number(raw.profile_min_gap_seconds))?Math.max(1,Math.min(120,Number(raw.profile_min_gap_seconds))):defaults.profile_min_gap_seconds,
    hourly_x_request_budget:Number.isFinite(Number(raw.hourly_x_request_budget))?Math.max(1,Math.min(300,Number(raw.hourly_x_request_budget))):defaults.hourly_x_request_budget
  });
  async function config(raw){
    if(raw&&typeof raw==="object"){const value=normalise(raw);await chrome.storage.local.set({[key+":config"]:value});return value;}
    return normalise((await chrome.storage.local.get(key+":config"))[key+":config"]);
  }
  async function consume(kind,raw,extra={},deadline=Date.now()+20000){
    const boundedProfile=kind==="growth_profile_navigation";
    const run=async()=>{
      if(boundedProfile&&Date.now()>=deadline)return null;
      const cfg=await config(raw);
      const stored=(await chrome.storage.local.get(key))[key]||{};
      const now=Date.now();
      let events=Array.isArray(stored.events)?stored.events.filter(t=>Number.isFinite(t)&&t>now-3600000):[];
      let waitMs=0;
      if(events.length>=cfg.hourly_x_request_budget){
        waitMs=Math.max(0,events[events.length-cfg.hourly_x_request_budget]+3600000-now);


      }
      const current=Date.now();
      const last=Number.isFinite(stored.last_request_at)?stored.last_request_at:0;
      const base=Math.max(waitMs,last+cfg.minimum_interval_seconds*1000-current,0);
      const jitter=Math.floor(Math.random()*(cfg.jitter_max_seconds*1000+1));
      if(boundedProfile&&current+base+jitter>=deadline)return null;
      waitMs+=base+jitter;
      if(base+jitter)await waiting(base+jitter);
      const at=Date.now();
      if(boundedProfile&&at>=deadline)return null;
      events.push(at);
      await chrome.storage.local.set({[key]:{last_request_at:at,events:events.slice(-cfg.hourly_x_request_budget),last_kind:kind}});
      return {kind,scheduled_at:new Date(at).toISOString(),wait_ms:waitMs,config:cfg,...extra};
    };
    const next=tail.then(run,run);
    tail=next.catch(()=>{});
    if(!boundedProfile)return next;
    let timer;
    try {
      return await Promise.race([next,new Promise(resolve=>{timer=setTimeout(()=>resolve(null),Math.max(0,deadline-Date.now()));})]);
    } finally { clearTimeout(timer); }
  }
  return {defaults,config,consume};
})();
globalThis.YangmaoXRequestPacer=YangmaoXRequestPacer;

// 焦点冲突有界重试（2026-12-06 CTO 车道隔离裁定第 2 条）。扫描线与
// 发布线共享浏览器车道期间,业务标签被激活打断是常态噪声,不是内容
// 损坏——只对「标签仍在、窗口未变、只是 active=false 或激活失败」的
// 形态重试,其余硬失败照原样立即判死。重试耗尽落
// focus_conflict_retry_exhausted,由调用方按既有失败路径释放租约,
// 绝不伪装成文档损坏、绝不重复提交。参数集中可配置(站长工程铁律),
// 维护页/配置存储可覆盖默认值。
const YangmaoFocusRecovery = globalThis.YangmaoFocusRecovery || (()=>{
  const key="ym_focus_recovery";
  const defaults={attempts:3,delays_ms:[300,1000,2000],budget_ms:4000};
  const normalise=(raw={})=>{
    const delays=Array.isArray(raw.delays_ms)&&raw.delays_ms.length?
      raw.delays_ms.map(v=>Math.max(50,Math.min(4000,Number(v)||0))):defaults.delays_ms;
    return {
      attempts:Number.isFinite(Number(raw.attempts))?Math.max(1,Math.min(5,Number(raw.attempts))):defaults.attempts,
      delays_ms:delays,
      budget_ms:Number.isFinite(Number(raw.budget_ms))?Math.max(500,Math.min(15000,Number(raw.budget_ms))):defaults.budget_ms
    };
  };
  async function config(){
    return normalise((await chrome.storage.local.get(key+":config"))[key+":config"]);
  }
  // 一次有界重激活:tabId 还在原窗口、仅 active=false 时按节拍重试
  // 激活。返回 {recovered:true,attempts} 或 null(预算内没救回来)。
  // 窗口变化、标签消失、incognito 等硬失败形态不进这里——调用方先判。
  async function reactivate(tabId,windowId,startedAt){
    const cfg=await config();
    const started=Number.isFinite(startedAt)?startedAt:Date.now();
    for(let attempt=1;attempt<=cfg.attempts;attempt++){
      if(Date.now()-started>=cfg.budget_ms)break;
      await waiting(cfg.delays_ms[Math.min(attempt-1,cfg.delays_ms.length-1)]);
      let own;
      try{own=await chrome.tabs.get(tabId);}catch{return null;}
      if(!own||own.windowId!==windowId)return null;
      if(own.active)return {recovered:true,attempts:attempt};
      try{await chrome.tabs.update(tabId,{active:true});}catch{return null;}
      own=await chrome.tabs.get(tabId).catch(()=>null);
      if(own&&own.active&&own.windowId===windowId)return {recovered:true,attempts:attempt};
    }
    return null;
  }
  return {defaults,config,reactivate};
})();
globalThis.YangmaoFocusRecovery=YangmaoFocusRecovery;
// 被动网络记账簿(item:X 指标链诊断,CTO msg_b41ead993ba5 批准方向):
// 按 tabId 记录 x.com/api.x.com 请求的操作名、起止、HTTP 状态与网络异常,不存
// 令牌、不存正文、不拦截任何请求。记账对象只覆盖已在 stops 台账登记
// 的业务标签(stops.set 是各传输层开工前的既有注册点),与停点分级
// 侦听器并存互不干扰。用途:诊断「分析面板容器空渲染」等平台交互
// 病灶——面板没出内容时,从这里回答「分析接口到底发没发请求、拿到
// 什么状态、是不是永远 pending」。
const YangmaoNetLedger = (() => {
  const CAP = 120;
  const tabs = new Map(); // tabId -> events[]
  const pending = new Map(); // requestId -> {tabId,entry}
  const opOf = url => {
    try {
      const u = new URL(url);
      const m = /^\/i\/(?:api\/)?graphql\/[^/]+\/([A-Za-z0-9_-]{2,80})/.exec(u.pathname) ||
                /^\/graphql\/[^/]+\/([A-Za-z0-9_-]{2,80})/.exec(u.pathname);
      return m ? m[1] : null;
    } catch { return null; }
  };
  const pathOf = url => {
    try { return new URL(url).pathname.slice(0, 120); } catch { return null; }
  };
  const record = (tabId, entry) => {
    if (!stops.has(tabId)) return;
    const list = tabs.get(tabId) || [];
    list.push(entry);
    if (list.length > CAP) list.splice(0, list.length - CAP);
    tabs.set(tabId, list);
  };
  chrome.webRequest.onBeforeRequest.addListener(info => {
    if (info.tabId < 0 || !stops.has(info.tabId)) return;
    pending.set(info.requestId, {
      tabId: info.tabId,
      entry: {
        path: pathOf(info.url), op: opOf(info.url), type: info.type,
        started_at: new Date(info.timeStamp).toISOString(),
        status: null, ended_at: null, error: null,
      },
    });
    if (pending.size > 500) {
      // 泄漏兜底:清掉最老的一半(长会话网页请求量大,正常路径每条都会闭幕)。
      const keys = [...pending.keys()].slice(0, 250);
      for (const k of keys) pending.delete(k);
    }
  }, { urls: ["https://x.com/*", "https://api.x.com/*"] });
  chrome.webRequest.onHeadersReceived.addListener(info => {
    const p = pending.get(info.requestId);
    if (p && p.tabId === info.tabId) {
      p.entry.status = info.statusCode;
      p.entry.ended_at = new Date(info.timeStamp).toISOString();
      record(info.tabId, p.entry);
      pending.delete(info.requestId);
    }
  }, { urls: ["https://x.com/*", "https://api.x.com/*"] });
  chrome.webRequest.onErrorOccurred.addListener(info => {
    const p = pending.get(info.requestId);
    if (p && p.tabId === info.tabId) {
      p.entry.error = String(info.error || "unknown").slice(0, 80);
      p.entry.ended_at = new Date(info.timeStamp).toISOString();
      record(info.tabId, p.entry);
      pending.delete(info.requestId);
    }
  }, { urls: ["https://x.com/*", "https://api.x.com/*"] });
  return {
    snapshot(tabId) { return (tabs.get(tabId) || []).slice(); },
    pending(tabId) {
      return [...pending.values()].filter(p => p.tabId === tabId).map(p => ({ ...p.entry, pending: true }));
    },
    clear(tabId) { tabs.delete(tabId); },
  };
})();
globalThis.YangmaoNetLedger = YangmaoNetLedger;

const originalLink = (value,account) => {
  if(typeof value!=="string")return false;
  const match=/^https:\/\/x\.com\/([A-Za-z0-9_]{1,15})\/status\/[1-9]\d{14,19}$/.exec(value);
  return Boolean(match&&(!account||"@"+match[1].toLowerCase()===account));
};

chrome.webRequest.onHeadersReceived.addListener(info=>{
  const prior=stops.get(info.tabId);
  // 只在本单业务标签注册后记录;已有主文档级停点时不再追加(全停点已经
  // 冻结本单),但「只有窄停点」的条目不能挡住后续的主文档停点登记。
  if(!stops.has(info.tabId)||prior?.reason)return;
  const status=info.statusCode;
  if(![401,403,429].includes(status))return;
  const headers=info.responseHeaders||[];
  const read=name=>headers.find(h=>h.name.toLowerCase()===name)?.value;
  const epoch=Date.parse(info.timeStamp?new Date(info.timeStamp).toISOString():new Date().toISOString());
  const timing=(raw,relative)=>{
    if(!raw)return {state:"not_seen"};
    const number=/^\d{1,12}$/.test(raw)?Number(raw):null;
    const ms=number===null?Date.parse(raw):relative?epoch+number*1000:number*1000;
    return Number.isFinite(ms)&&ms>=epoch&&ms<=epoch+30*86400000?
      {state:"observed",time:new Date(ms).toISOString()}:{state:"unconfirmed"};
  };
  const stop={reason:status===429?"rate_limit":status===401?"login":"forbidden",http_status:status,
    endpoint:(()=>{try{return new URL(info.url).pathname.slice(0,120)}catch{return null}})(),
    network:{observed_at:new Date(epoch).toISOString(),request_type:info.type==="main_frame"?"document":"page_api",
      retry_after:timing(read("retry-after"),true),reset:timing(read("x-rate-limit-reset"),false)}};
  // 停点分级:主文档的登录/挑战/拒绝/限流、以及登录态类的 401/403,
  // 是全停点,立即冻结本单。单次子请求 429 只是受影响的那一步的证据,
  // 记进 narrow 侧账、随回执上交,不冻结无关输入、编辑或本地操作,
  // 也不自动重试——平台给的 retry-after/reset 是最早可人工核验的时刻。
  const document_stop=info.type==="main_frame"||status!==429;
  if(document_stop){
    stops.set(info.tabId,{...stop,narrow:prior?.narrow||[]});
  }else{
    const narrow=[...(prior?.narrow||[]),stop].slice(-12);
    stops.set(info.tabId,prior?{...prior,narrow}:{narrow});
  }
},{urls:["https://x.com/*","https://linux.do/*","https://www.v2ex.com/*","https://www.reddit.com/*"],types:["main_frame","xmlhttprequest"]},["responseHeaders"]);

async function inspect(phase, expected) {
  try{
  if(location.origin!==expected.origin)return {reason:"unexpected_origin"};
  const rendered=el=>el.getClientRects().length&&!el.closest('[hidden]')&&getComputedStyle(el).visibility==="visible";
  const visible=el=>rendered(el)&&!el.closest('[aria-hidden="true"]');
  const all=(root,s)=>[...root.querySelectorAll(s)].filter(visible);
  const one=(root,s)=>{const list=all(root,s);return list.length===1?list[0]:null;};
  const text=el=>(el?.innerText||"").trim();
  const normalized=s=>s.replace(/[\u00a0\u202f]/g," ").replace(/\u200b/g,"").replace(/\n+$/,"");
  const path=location.pathname.replace(/\/$/,"");
  const notices=all(document,'[role="alert"],[role="dialog"] h1,[role="dialog"] h2,[role="alertdialog"] h1,[role="alertdialog"] h2,[role="heading"],main h1,main h2').map(text);
  const pageStop=(reason)=>({stop:{reason}});
  if(/^\/(?:login|i\/flow\/login)(?:\/|$)/.test(path)||all(document,'input[autocomplete="current-password"]').length||
     notices.some(s=>/^(sign in to x|log in to x|登录 x)[.!。]?$/i.test(s)))return pageStop("login");
  if(/^\/account\/access(?:\/|$)/.test(path)||all(document,'iframe[src*="arkoselabs"],iframe[src*="hcaptcha.com"],iframe[src*="recaptcha"]').length||
     notices.some(s=>/^(verify your identity|prove you are human|complete the security check|完成安全验证|验证你的身份)[.!。]?$/i.test(s)))return pageStop("challenge");
  if(notices.some(s=>/^(too many requests|rate limit exceeded|请求过于频繁)[.!。]?$/i.test(s)))return pageStop("rate_limit");
  if(notices.some(s=>/^(access denied|forbidden|访问被拒绝)[.!。]?$/i.test(s)))return pageStop("forbidden");
  const profilePath="/"+expected.account.slice(1);
  const profileURL=expected.origin+profilePath;
  const handles=el=>[...new Set((text(el).match(/@[A-Za-z0-9_]{1,15}\b/g)||[]).map(x=>x.toLowerCase()))];
  const resolutions='[data-testid="SideNav_AccountSwitcher_Button"]';
  const dialogSelector='[role="dialog"],[role="alertdialog"]';
  const dialogs=()=>all(document,dialogSelector);
  // 稳定媒体 ID 提取:pbs.twimg.com/media/<id>/ 的 path 段。cdn 变体、
  // 尺寸名与格式参数不影响;提取不到即无 ID,绝不从其他字段猜。
  const mediaIdOf=img=>{
    try{
      const url=new URL(img.currentSrc||img.src);
      if(url.origin!=="https://pbs.twimg.com")return null;
      const m=url.pathname.match(/^\/media\/([A-Za-z0-9_-]{4,64})(?:[/.?]|$)/);
      return m?m[1]:null;
    }catch{return null;}
  };
  const portrait=img=>{
    try{
      const url=new URL(img.currentSrc||img.src);
      if(url.origin!=="https://pbs.twimg.com"||!/^\/profile_images\/\d+\//.test(url.pathname))return null;
      return url.pathname.replace(/_(?:normal|bigger|mini|400x400)(?=\.[a-z]+$)/i,"");
    }catch{return null;}
  };
  const portraitOf=node=>{
    // 12-23 r141：头像可能是 img，也可能是 role=img/div 的 background-image（无 alt）。
    if(!node)return null;
    if(node.tagName==="IMG")return portrait(node);
    try{
      const bg=getComputedStyle(node).backgroundImage||"";
      const m=bg.match(/url\(["']?(https:\/\/pbs\.twimg\.com\/profile_images\/[^"')]+)["']?\)/);
      if(!m)return null;
      const u=new URL(m[1]);
      return u.origin==="https://pbs.twimg.com"?u.pathname.replace(/_(?:normal|bigger|mini|400x400)(?=\.[a-z]+$)/i,""):null;
    }catch{return null;}
  };
  // status_id snowflake 毫秒位推导 posted_at（12-20 testid 灭绝重建，
  // 与 x-lists.js 同法实证）：X 改版把 time 元素从 canonical 链接及
  // article 内拆光（article_times=0），snowflake 是唯一稳定时间证据。
  // ms=(id>>22)+1288834974657；非法/越界返回 null，调用方降级不终态。
  const snowflakeMs=sid=>{
    if(!/^\d{15,20}$/.test(String(sid||"")))return null;
    try{
      const ms=Number((BigInt(sid)>>22n)+1288834974657n);
      return Number.isFinite(ms)&&ms>=1288834974657&&ms<=Date.now()+172800000?ms:null;
    }catch{return null;}
  };
  if(phase==="identity"||phase==="open_native"){
    if(location.href!==expected.startURL||dialogs().length)return {reason:"unexpected_home_or_modal"};
    // 身份证明已迁 identity-proof.js（12-20 testid 灭绝重建）：源码经
    // expected.identity_src 传入页内 eval 取回（单源无副本）。四独立
    // 证据项并联：nav 资料锚/账号行 href/账号行 @handle 文本/legacy
    // testid 组；≥2 命中 confirmed，单命中 uncertain，矛盾判 wrong。
    const proof=(()=>{try{
      // 12-23 r138 回归修复：SW 已用 executeScript(world:MAIN) 取回 identity_proof（不受页 CSP 限制），
      // 短路复用；只有缺席才回退页内 eval（新 X 页面 CSP 会拦 eval）。
      if(expected.identity_proof&&typeof expected.identity_proof==="object"&&typeof expected.identity_proof.verdict==="string")return expected.identity_proof;
      const fn=(0,eval)("("+(expected.identity_src||"")+")");
      return fn(expected.account,expected.startURL)||{verdict:"unconfirmed"};
    }catch(e){return {verdict:"unconfirmed",error:String(e&&e.message||e).slice(0,80)};}})();
    if(proof.verdict==="wrong")return {reason:"wrong_account",identity_proof:proof};
    // 显示名是可选锚点,不是身份要件:窄侧栏布局下账号行只渲染头像与
    // @handle,显示名永不出现——若把它当必需,这种布局会永远停在
    // home_account_unconfirmed,延长等待也修不好。撰写层作者证明是
    // 四选一 OR(href/testid/显示名/头像指纹),显示名缺席只少一条退路,
    // 身份不丢。故显示名有则采集、无则 null 随 __ymOwnComposer 传递。
    const displayName=proof.display_name||null;
    // 身份观测:#11 回执只有 home_account_unconfirmed 一个词,三项里
    // 哪项缺席无从分辨。只记布尔实读——不含正文内容、不含凭据;
    // handle 或 href 错位走前面的 wrong_account,不会以这个诊断返回。
    // 现在补逐项证据记账(identity_proof)随回执上交。
    if(proof.verdict!=="confirmed")return {reason:"home_account_unconfirmed",
      ...(proof.verdict==="uncertain"?{identity_uncertain:true}:{}),
      identity_observation:{switcher:Boolean(one(document,resolutions)),
        profile_link:Boolean(one(document,'a[data-testid="AppTabBar_Profile_Link"][href]')),
        display_name:Boolean(displayName)},
      identity_proof:proof};
    if(phase==="identity")return {proofReady:true,identity_proof:proof};
    // testid-free 重建（12-20 灭绝）：compose 入口=a[href] 全量按
    // composePath 精确匹配（job46 实证 /compose/articles|/compose/post
    // 纯 a[href]）；按钮形态只认导航地标内 aria-label 中英双形态，
    // exactly-1 门不变，时间线内联 Post 按钮够不到。
    const candidates=all(document,'[data-testid="SideNav_NewTweet_Button"],a[href],nav button,nav [role="button"],[role="navigation"] button,[role="navigation"] [role="button"]')
      .filter(node=>{
        if(node instanceof HTMLAnchorElement)
          return node.href===expected.origin+expected.composePath&&
            node.getAttribute("aria-disabled")!=="true"&&!node.closest('[role="dialog"]');
        if(node.disabled||node.getAttribute("aria-disabled")==="true"||node.closest('[role="dialog"]'))return false;
        const label=(node.getAttribute("aria-label")||"").trim();
        return node.dataset.testid==="SideNav_NewTweet_Button"||
          /^(?:post|发帖|發帖|compose|写帖子|寫帖子)$/i.test(label);
      });
    if(candidates.length!==1)return {reason:"native_compose_unconfirmed"};
    globalThis.__ymOwnComposer={nonce:expected.nonce,account:expected.account,displayName,
      portrait:proof.portrait||null};
    candidates[0].click();
    return {opened:true};
  }
  if(phase==="hint"){
    // toast testid 灭绝重建（12-20）：legacy toast 并联 + 通用实况区
    // （role=alert/status、aria-live 容器）内的链接。permalink 过滤与
    // exactly-1 闸不变——实况区里混入的其他链接不改变判定。
    const controls=all(document,'[data-testid="toast"] a[href],[role="alert"] a[href],[role="status"] a[href],[aria-live] a[href]');
    const urls=[...new Set([location.href,...controls.map(a=>a.href)]
      .filter(u=>u.startsWith(profileURL+"/status/")&&/^[1-9]\d{14,19}$/.test(u.slice(profileURL.length+8))))];
    // 提交后实况诊断（issue #346，只读不加行为）：permalink 判定语义
    // 不变，顺带把同批实况节点的文本、错误态与撰写器存亡如实带回——
    // 「点击落空（撰写器不闭、全程零 toast）」与「平台拒发（error
    // toast）」在 trace 里首次可分辨，不需要真机复核猜点击。文本截
    // 断保留前段，X 回执文案的诊断主体（未发送/重复/限制）都在开头。
    const liveText=node=>String(node.innerText||node.textContent||"").replace(/\s+/g," ").trim();
    const toastNodes=all(document,'[data-testid="toast"],[role="alert"],[role="status"]');
    const toastTexts=[...new Set(toastNodes.map(liveText).filter(Boolean))].slice(0,6).map(t=>t.slice(0,160));
    const alertNodes=all(document,'[role="alert"]');
    const errorTexts=[...new Set(alertNodes.map(liveText).filter(Boolean))].slice(0,4).map(t=>t.slice(0,160));
    const composerOpen=Boolean(document.querySelector('[data-testid="tweetTextarea_0"],div[contenteditable="true"][role="textbox"],textarea[data-testid]'));
    return {permalink:urls.length===1?urls[0]:null,toast_texts:toastTexts,error_toasts:errorTexts,composer_open:composerOpen};
  }
  // 发后删除流程(两段式核验的失败去向):同一永久链接页面上分四步走,
  // 每步只做一件事、结果可独立复核——打开 caret 菜单、选中删除项、确认
  // 弹窗、核验帖子已消失。任何一步找不到唯一控件就如实失败,不猜不盲点。
  // 菜单项与确认按钮按 data-testid（并联辅助）+ 角色 + 中英文案定位,
  // 文案只作交叉印证(账号是中文界面,但绝不依赖单一语言文案)。
  // 12-20 testid 灭绝重建：article 即推文卡（引用是 div[role=link] 不是
  // 嵌套 article）；主栏=main/[role=main] exactly-1；caret/菜单/确认钮
  // 全部 exactly-1 闸,多候选零候选一律判存疑停下,绝不盲点。
  if(/^delete_(open|pick|confirm|verify)$/.test(phase)){
    if(location.href!==expected.permalink)return {reason:"public_target_changed"};
    const tweetRoot='article[data-testid="tweet"],article';
    const legacyColumns=[...document.querySelectorAll('[data-testid="primaryColumn"]')].filter(node=>visible(node));
    const columns=legacyColumns.length?legacyColumns:
      [...document.querySelectorAll('main,[role="main"]')].filter(node=>visible(node));
    if(columns.length!==1)return {reason:"delete_layout_unconfirmed"};
    const rows=[...columns[0].querySelectorAll(tweetRoot)];
    // 目标帖本体:永久链接的数值状态 ID 对应的那一行。删除核验时它
    // 必须已经不在(或被墓碑占位替代),否则删除没有完成。
    const targetRow=rows.find(row=>{
      const clock=row.querySelector('time[datetime]');
      const link=clock?.closest('a[href]')?.href;
      if(link===expected.permalink)return true;
      // time 锚缺席时退到行内 canonical 锚直配（permalink 全链比对）。
      return [...row.querySelectorAll('a[href]')].some(a=>a.href===expected.permalink);
    });
    if(phase==="delete_verify"){
      if(!targetRow)return {deleted:true};
      // X 删除后有时留下占位(墓碑)行:没有时间链接的行不是目标帖,
      // 上面已按永久链接过滤,能到这里说明目标帖仍可寻址,删除未完成。
      return {deleted:false,reason:"tweet_still_present"};
    }
    if(!targetRow)return {reason:"delete_target_missing"};
    if(phase==="delete_open"){
      // caret=testid 并联 + 行内「更多」类按钮（aria-label/文本中英）。
      // 「Show more/显示更多」是正文展开钮不是菜单钮,显式排除——误点它
      // 只展开文本,但会让菜单步如实落空,故宁可排除也不冒名。
      const caretLabel=/more|更多|操作|管理|选项|caret|ellipsis|options?/i;
      const caretBlock=/show more|显示更多|查看更多|more replies|更多回复|展开|view more/i;
      const carets=[...targetRow.querySelectorAll('[data-testid="caret"],button,[role="button"]')]
        .filter(node=>visible(node)&&(node.getAttribute("data-testid")==="caret"||(()=>{
          const label=((node.getAttribute("aria-label")||"").trim()||(node.innerText||node.textContent||"").trim());
          return caretLabel.test(label)&&!caretBlock.test(label);
        })()));
      if(carets.length!==1)return {reason:"delete_caret_unconfirmed",caret_count:carets.length};
      carets[0].click();
      return {delete_open_clicked:true};
    }
    if(phase==="delete_pick"){
      const items=[...document.querySelectorAll('[role="menu"] [role^="menuitem"],[role="menu"] [role="button"],[role="menu"] button,[data-testid="Dropdown"] [role^="menuitem"],[data-testid="Dropdown"] [role="button"],[data-testid="Dropdown"] button')]
        .filter(node=>visible(node));
      const delLabel=/^(?:删除|刪除|delete(?:\s+post)?|remove(?:\s+post)?|删除推文|刪除貼文)$/i;
      const hits=items.filter(node=>delLabel.test((node.innerText||"").trim())||delLabel.test(node.getAttribute("aria-label")||""));
      if(hits.length!==1)return {reason:"delete_menu_item_unconfirmed",menu_count:items.length,hit_count:hits.length};
      hits[0].click();
      return {delete_pick_clicked:true};
    }
    if(phase==="delete_confirm"){
      // confirmationSheetConfirm testid 并联 + alertdialog/dialog 内删除系
      // 按钮（aria-label/文本中英）。Cancel/取消 不匹配删除正则,exactly-1
      // 闸不变——找不到唯一删除钮就判存疑,绝不盲点。
      const delRe=/删除|刪除|delete|remove/i;
      const confirms=[...document.querySelectorAll('[data-testid="confirmationSheetConfirm"],[role="alertdialog"] button,[role="alertdialog"] [role="button"],[role="dialog"] button,[role="dialog"] [role="button"]')]
        .filter(node=>visible(node)&&(node.getAttribute("data-testid")==="confirmationSheetConfirm"||
          delRe.test((node.getAttribute("aria-label")||"").trim())||delRe.test((node.innerText||node.textContent||"").trim())));
      if(confirms.length!==1)return {reason:"delete_confirm_unconfirmed",confirm_count:confirms.length};
      confirms[0].click();
      return {delete_confirm_clicked:true};
    }
  }
  if(phase==="public"||phase==="published_profile"||phase==="published_profile_scroll"){
    const direct=phase==="public";
    if(location.href!==(direct?expected.permalink:profileURL))return {reason:"public_target_changed"};
    const intentSecond=Math.floor(Date.parse(expected.intentAt)/1000)*1000;
    if(!Number.isFinite(intentSecond))return {reason:"public_intent_time_unconfirmed"};
    // testid-free 重建（12-20 灭绝，x-lists 同法实证）：article/primaryColumn/
    // User-Name/tweetText/tweetPhoto/quoteTweet/show-more 全族 testid 消失，
    // time 元素拆光（article_times=0）→ status snowflake 毫秒位是唯一
    // 稳定时间证据。读取面全只读，多形态并联+exactly-1/显著领先门，
    // 存疑一律 not_verified 走重试，绝不误判已发。
    const tweet='article';
    const cardSelector='[data-testid="card.wrapper"],[data-testid="cardWrapper"],[role="link"]';
    const moreSelector='[data-testid="tweet-text-show-more-link"]';
    const moreLabelRe=/^(?:show more|显示更多|顯示更多)$/i;
    // show-more 控件：testid 兜底 + label 精确匹配的最内层元素
    // （a/button/role=button/span/div 皆可），数量语义由调用方判定。
    const moreControls=root=>{const list=[...root.querySelectorAll('a,button,[role="button"],[role="link"],span,div')]
      .filter(el=>visible(el)&&moreLabelRe.test(text(el)));
      return list.filter(el=>!list.some(o=>o!==el&&el.contains(o)));};
    const isMoreNode=node=>node.nodeType===1&&moreLabelRe.test(text(node));
    let readbackReason="original_post_not_verified";
    let oldestPost=null;
    let emojiObservation=null, bodyDifference=null;
    const approvedLinks=[...new Set(expected.body.match(/https?:\/\/[^\s<>"'“”‘’，。；！？、）]+|(?<![\w@./-])(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,63}(?::\d+)?(?:\/[^\s<>"'“”‘’，。；！？、）]*)?(?![\w-])/gi)||[])];
    const webUrl=raw=>{
      try{
        if(typeof raw!=="string"||!/^https?:\/\//i.test(raw))return null;
        const url=new URL(raw);
        return !url.username&&!url.password?url:null;
      }catch{return null;}
    };
    function matchingLink(target){
      const found=approvedLinks.filter(literal=>{
        const explicit=/^https?:\/\//i.test(literal);
        const want=webUrl(explicit?literal:target.protocol+"//"+literal);
        return want?.href===target.href;
      });
      return found.length===1?found[0]:null;
    }
    function linkTarget(anchor,allowVisible=false){
      const url=webUrl(anchor.href);
      if(!url||url.hostname!=="t.co")return url;
      const expanded=[...new Set(["data-expanded-url","data-full-url","title"]
        .map(key=>webUrl(anchor.getAttribute(key))?.href).filter(href=>href&&webUrl(href).hostname!=="t.co"))];
      if(expanded.length)return expanded.length===1?webUrl(expanded[0]):null;
      // X can render the full destination as the text of its t.co anchor,
      // with an extra visual line break. Read that single node, never the
      // redirect, and accept it only as an exact approved destination.
      if(!allowVisible||url.protocol!=="https:"||!/^\/[A-Za-z0-9]+$/.test(url.pathname)||url.search||url.hash)
        return null;
      // 同一已验证读取:textContent 含隐藏 span 的完整 URL;末尾
      // aria-hidden 的装饰性省略号不算链接文字。裸域名没有 scheme,
      // 补 https 再进原精确核验——标签必须逐字等于某个放行原文链接,
      // 否则不予承认,绝不靠截断或相似度放行。
      let label=anchor.textContent||"";
      const tail=anchor.lastChild;
      if(tail?.nodeType===Node.ELEMENT_NODE&&tail.getAttribute("aria-hidden")==="true"&&tail.textContent==="\u2026")label=label.slice(0,-1);
      if(label!==label.trim()||/\s/.test(label))return null;
      const target=webUrl(/^https?:\/\//i.test(label)?label:"https://"+label);
      return target&&target.hostname!=="t.co"&&matchingLink(target)?target:null;
    }
    function textFromNodes(copy,anchors,skipMore=false){
      const parts=[];
      const used=new Set();
      function mentionLabel(wrapper){
        if(wrapper.tagName!=="DIV"||wrapper.childNodes.length!==1||
           getComputedStyle(wrapper).display!=="inline-flex")return null;
        const span=wrapper.firstElementChild;
        if(span?.tagName!=="SPAN"||span.childNodes.length!==1||getComputedStyle(span).display!=="block")return null;
        const anchor=span.firstElementChild;
        if(anchor?.tagName!=="A"||anchor.childNodes.length!==1||anchor.firstChild.nodeType!==Node.TEXT_NODE||
           getComputedStyle(anchor).display!=="inline"||
           [wrapper,span,anchor].some(node=>!visible(node)||node.closest('[hidden],[inert],[aria-hidden="true"]')))return null;
        const label=anchor.textContent;
        if(!/^@[A-Za-z0-9_]{1,15}$/.test(label)||anchor.innerText!==label||
           span.innerText!==label||wrapper.innerText!==label||wrapper.textContent!==label)return null;
        let url;
        try{url=new URL(anchor.href);}catch{return null;}
        if(url.origin!==expected.origin||url.pathname!=="/"+label.slice(1)||url.search||url.hash||url.username||url.password)
          return null;
        return label;
      }
      function walk(node){
        if(node.nodeType===Node.TEXT_NODE){parts.push(node.data);return true;}
        if(node.nodeType===Node.COMMENT_NODE)return true;
        if(node.nodeType!==Node.ELEMENT_NODE)return false;
        if(anchors.has(node)){
          used.add(node);
          parts.push(anchors.get(node));
          return true;
        }
        if(node!==copy){
          if(skipMore&&isMoreNode(node))return true;
          if(node.matches('[hidden],[inert]')||getComputedStyle(node).display==="none")return false;
          // BR is an explicit break; WBR is only an optional wrapping point.
          if(node.tagName==="IMG"){
            const alt=node.getAttribute("alt")||"";
            let src=null;
            try{src=new URL(node.currentSrc||node.src);}catch{}
            const code=Array.from(alt,ch=>ch.codePointAt(0).toString(16)).join("-");
            if(!/^\p{Extended_Pictographic}$/u.test(alt)||!visible(node)||!node.complete||!node.naturalWidth||
               !["https://abs-0.twimg.com","https://abs.twimg.com"].includes(src?.origin)||
               src.pathname!=="/emoji/v2/svg/"+code+".svg"||src.search||src.hash||src.username||src.password)return false;
            parts.push(alt);return true;
          }
          if(node.tagName==="BR"){parts.push("\n");return true;}
          if(node.tagName==="WBR")return true;
          if(!/^(?:SPAN|A|B|STRONG|EM|I|U|S|CODE)$/.test(node.tagName)){
            const mention=mentionLabel(node);
            if(mention!==null){parts.push(mention);return true;}
            // Only a wrapper that surrounds one proven link and no other
            // text is transparent; other block boundaries need evidence.
            const children=[...node.childNodes];
            if(node.tagName!=="DIV"||children.filter(child=>child.nodeType===Node.ELEMENT_NODE).length!==1||
              !children.some(child=>anchors.has(child))||
              children.some(child=>child.nodeType===Node.TEXT_NODE&&child.data!==""))return false;
          }
        }
        return [...node.childNodes].every(walk);
      }
      return walk(copy)&&used.size===anchors.size?parts.join(""):null;
    }
    // 语义正文重建与比对:逐字移植已验证旧系统
    // pyaireader/scripts/x_executor_firefox.py 的 permalink_snapshot +
    // rendered_text_matches 和 x_executor_publish.py 的 normalize。
    // X 把截断链接的完整 URL 放进隐藏 span(textContent 取全文),末尾追加
    // aria-hidden 的装饰性省略号(不算正文);schemed 链接展示时被剥掉
    // https?:// 前缀,scheme 是唯一允许缺失的部分;裸域名没有 scheme 可剥,
    // 去省略号后的标签全文必须逐字出现在原文里,否则保守判不符。
    const collapsedText=value=>String(value).split(/\s+/).join("");
    function semanticBodyParts(copy){
      const sections=[];
      const range=document.createRange();
      range.setStart(copy,0);
      let previousLabel="",failed=false;
      for(const link of copy.querySelectorAll("a[href]")){
        let destination=null;
        try{destination=new URL(link.href);}catch{continue;}
        const shortLink=destination.origin==="https://t.co";
        const statusLink=destination.origin==="https://x.com"&&/^\/[a-z0-9_]{1,15}\/status\/[1-9]\d*\/?$/i.test(destination.pathname);
        if(!shortLink&&!statusLink)continue;
        let label=link.textContent;
        const tail=link.lastChild;
        if(tail?.nodeType===Node.ELEMENT_NODE&&tail.getAttribute("aria-hidden")==="true"&&tail.textContent==="\u2026")label=label.slice(0,-1);
        const scheme=/^https?:\/\/(?=\S)/i.exec(label)?.[0];
        if(statusLink&&label!==destination.href){failed=true;break;}
        try{
          range.setEndBefore(link);
          // scheme 边界哨兵:标签自带 scheme(含隐藏全文里的)用精确 scheme
          // 做可选组;裸标签(X 展示剥 scheme 或本就裸域名)用 "bare" 哨兵,
          // 比对时展开为通用可选 scheme 组——typed schemed 链接被 X 剥 scheme
          // 展示与 typed 裸域名,两种渲染都收敛到同一语义,互不冒充。
          sections.push([previousLabel+range.toString(),scheme||(label?"bare":null)]);
          previousLabel=scheme?label.slice(scheme.length):label;
          range.setStartAfter(link);
        }catch{failed=true;break;}
      }
      if(failed)return null;
      range.setEnd(copy,copy.childNodes.length);
      sections.push([previousLabel+range.toString(),null]);
      return sections;
    }
    function semanticBodyMatches(parts,expectedBody){
      if(!parts||!parts.length)return false;
      const escapeRegExp=value=>value.replace(/[.*+?^${}()|[\]\\]/g,"\\$&");
      const pattern=parts.map(([part,scheme])=>escapeRegExp(collapsedText(part))+(scheme==="bare"?"(?:https?://)?":scheme?"(?:"+escapeRegExp(scheme)+")?":"")).join("");
      return new RegExp("^"+pattern+"$","s").test(collapsedText(expectedBody));
    }
    function bodyWithLinks(copy,inRow,pick){
      const anchors=new Map();
      const evidence=[];
      const note=(literal,target,source)=>{
        if(!evidence.some(link=>link.approved_text===literal&&link.target===target.href))
          evidence.push({approved_text:literal,target:target.href,source});
      };
      const moreSet=moreControls(copy);
      for(const a of pick(copy,'a[href]')){
        if(moreSet.some(m=>m===a||m.contains(a)))continue;
        const resolved=linkTarget(a,true);
        const approved=resolved&&matchingLink(resolved);
        if(!approved){
          const raw=webUrl(a.href);
          if(raw&&raw.origin!==expected.origin)return null;
          continue;
        }
        if(!a.textContent)return null;
        anchors.set(a,approved);
        note(approved,resolved,"inline_link");
      }
      let body=copy.innerText||"";
      let bodyReadback="rendered_exact";
      if((anchors.size&&body!==expected.body)||copy.querySelector("img[alt]")){
        const structured=textFromNodes(copy,anchors);
        if(structured===null)return {unconfirmed:"original_body_layout_unconfirmed"};
        body=structured;
        bodyReadback="semantic_text_nodes";
      }
      // cardSelector 并联了 [role="link"]：引用卡也是 role=link，须用
      // 「容器内确有解析到外链的锚」过滤——引用卡只链 x.com status
      // 不算链接卡，外链锚缺席的 role=link 容器一律不计。
      const cards=inRow(cardSelector).filter(c=>{
        if(c.matches('[data-testid="card.wrapper"],[data-testid="cardWrapper"]'))return true;
        const anchors=c.matches('a[href]')?[c]:pick(c,'a[href]');
        return anchors.some(a=>{const t=linkTarget(a);return t&&t.origin!==expected.origin;});
      });
      if(cards.length>1)return null;
      let cardTargetVerified=null;
      if(cards.length===1){
        const targets=pick(cards[0],'a[href]').map(anchor=>linkTarget(anchor));
        if(cards[0].matches('a[href]'))targets.push(linkTarget(cards[0]));
        const matched=targets.filter(Boolean).map(target=>({target,approved:matchingLink(target)}));
        if(matched.some(({target,approved})=>!approved&&target.origin!==expected.origin))return null;
        cardTargetVerified=matched.some(item=>item.approved);
        if(!cardTargetVerified&&!evidence.some(link=>link.source==="inline_link"))return null;
        for(const {target,approved} of matched)if(approved)note(approved,target,"link_card");
      }
      // A dot in ordinary copy can be a term rather than a clickable URL.
      // Explicit links and links the page actually renders still need evidence.
      if(approvedLinks.some(literal=>/^https?:\/\//i.test(literal)&&
        !evidence.some(link=>link.approved_text===literal)))return null;
      return {body,evidence,cardCount:cards.length,cardTargetVerified,bodyReadback};
    }
    // 12-23 r145：public_readback 失败诊断（只读）。r144 job513 已发但 receipt 只有 original_post_not_verified，
    // 没有行级原因/图片计数；这里只为 direct=true 收集容量有界的行列失败点与媒体样本，成功路径不改变。
    let directColumns=null;
    const directMarks=[];
    function matchesPost(pick,scanMarks){
      // primaryColumn testid 灭绝：testid→main→role=main 两段式
      // exactly-1，找不到/多个含糊都按无列处理（not_verified 重试）。
      let columns=pick(document,'[data-testid="primaryColumn"]');
      if(columns.length!==1)columns=pick(document,'main,[role="main"]');
      if(direct)directColumns=columns.length;
      if(columns.length!==1)return [];
      return pick(columns[0],tweet).flatMap((row,rowIndex)=>{
        if(row.parentElement?.closest('article'))return [];  // 嵌套引文卡不是时间线行
        const inRow=(selector)=>pick(row,selector).filter(node=>node.closest(tweet)===row);
        const mark=(cat)=>{if(scanMarks&&scanMarks.length<12)scanMarks.push({via:cat});
          if(direct&&directMarks.length<32&&!directMarks.some(m=>m.row===rowIndex+1&&m.via===cat))directMarks.push({row:rowIndex+1,via:cat});};
        const authors=inRow('[data-testid="User-Name"]');
        let author=authors.length===1?authors[0]:null;
        if(!author){
          // testid-free 身份块（job46 实证 header 与正文已拆兄弟叶块）：
          // 同时含本号主页规范链接与 @handle 文本的最深块级元素，
          // exactly-1 叶级候选；找不到/多个含糊都按 author 缺席处理。
          const blocks=pick(row,'div,span,header').filter(el=>
            visible(el)&&el.closest('article')===row&&
            pick(el,'a[href]').some(a=>a.href.toLowerCase()===profileURL)&&
            handles(el).includes(expected.account));
          const leaf=blocks.filter(el=>!blocks.some(o=>o!==el&&el.contains(o)));
          author=leaf.length===1?leaf[0]:null;
        }
        if(!author||!pick(author,'a[href]').some(a=>a.href.toLowerCase()===profileURL)||
           !handles(author).includes(expected.account)){mark("author");return [];}
        let copies=inRow('[data-testid="tweetText"]');
        if(copies.length!==1){
          // testid-free 正文块（x-lists extractNode 同法实证）：候选=
          // 非交互祖先内的 div[lang]/div/span，剥「显示名 @handle 日期
          // 翻译行」header 前缀后按净文本排名，叶子优先+lang 块优先。
          // picked 元素本身即正文容器；本段全只读，选错顶多
          // not_verified 绝不误判已发。
          const HEAD_TAIL_RE="(?:\\d{1,2}月|\\d{4}年|\\d+[:：]|\\d+\\s*(?:秒|分钟|小时|天|周)|翻译|译自|显示原文|查看原文|translat|show original|Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)";
          const NAME_HANDLE_RE=new RegExp("^\\s*[^@\\n]{1,60}?[ \\t\\n]+@[A-Za-z0-9_]{1,15}(?=[\\s\\n]+"+HEAD_TAIL_RE+")","i");
          const LONE_HANDLE_RE=new RegExp("^\\s*@[A-Za-z0-9_]{1,15}(?=[\\s\\n]+"+HEAD_TAIL_RE+")","i");
          const DATE_LINE_RE=/^\s*(?:\d{1,2}月\d{1,2}日|\d{4}年\d{1,2}月\d{1,2}日|(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\.?\s+\d{1,2}(?:st|nd|rd|th)?(?:,\s*\d{4})?|\d{1,2}:\d{2}(?:\s*[APap]\.?[Mm]\.?)?|\d+\s*(?:秒|分钟|小时|天|周|个?月|年)前?|\d+\s*(?:secs?|mins?|hrs?|h|s|m|d|w|mo|y|days?)\s*(?:ago)?)(?=[\s\n]|$)/i;
          const TRANSLATE_RE=/翻译|译自|显示原文|查看原文|translat|show original|view original/i;
          const stripHeaderPrefix=s=>{
            const src=String(s||"");
            if(!NAME_HANDLE_RE.test(src)&&!LONE_HANDLE_RE.test(src))return src.replace(/\s+/g," ").trim();
            let out=src;
            for(let i=0;i<6;i++){
              const before=out;
              out=out.replace(NAME_HANDLE_RE,"");
              out=out.replace(LONE_HANDLE_RE,"");
              out=out.replace(DATE_LINE_RE,"");
              out=out.replace(/^\s*(?:翻译自[^\n]{0,30}?显示原文|译自[^\n]{0,30}?显示原文|翻译自[^\n]{0,30}|译自[^\n]{0,30}|显示原文|查看原文|translated from[^\n]{0,40}?show original|show original|view original|show translation)(?=[\s\n]|$)/i,"");
              if(out===before)break;
            }
            return out.replace(/\s+/g," ").trim();
          };
          const excluded=el=>el.closest('a,button,[role="button"],[role="link"],[role="group"],[role="progressbar"]')!==null||
            el.closest('article')!==row;
          const raw=pick(row,'div[lang],div,span')
            .map(el=>({el,text:excluded(el)?"":stripHeaderPrefix(el.innerText||"")}))
            .filter(c=>c.text&&!(c.text.length<=80&&TRANSLATE_RE.test(c.text)));
          const leaf=raw.filter(c=>!raw.some(o=>o.el!==c.el&&c.el.contains(o.el)));
          const pool=(leaf.length?leaf:raw).slice().sort((a,b)=>b.text.length-a.text.length);
          const lang=raw.filter(c=>c.el.tagName==='DIV'&&c.el.hasAttribute('lang'))
            .sort((a,b)=>b.text.length-a.text.length)[0]||pool.find(c=>c.el.tagName==='DIV'&&c.el.hasAttribute('lang'));
          const topLen=pool.length?pool[0].text.length:0;
          const picked=(lang&&lang.text.length>=topLen*0.5)?lang:(pool[0]||null);
          copies=picked?[picked.el]:[];
        }
        if(copies.length!==1){mark("text_missing");return [];}
        let eligibleClock=false;
        // 时钟双源：legacy time[datetime] 优先；testid-free 形态
        // （time 元素已拆光）走 canonical status 锚+snowflake 毫秒位。
        // 两源并存时 snowflake 与 datetime 冲突>60s 丢弃该候选（宁缺毋滥）。
        const clockMap=new Map();
        const consider=(href,publishedMs,publishedAt)=>{
          const permalink=(href||'').split(/[?#]/)[0];
          if(!permalink.startsWith(profileURL+'/status/'))return;
          const idPart=permalink.slice(profileURL.length+8);
          if(!/^[1-9]\d{14,19}$/.test(idPart))return;
          if(direct&&permalink!==expected.permalink)return;
          const snow=snowflakeMs(idPart);
          const ms=Number.isFinite(publishedMs)?publishedMs:snow;
          if(ms===null)return;
          if(Number.isFinite(publishedMs)&&snow!==null&&Math.abs(publishedMs-snow)>60000)return;
          eligibleClock=true;
          if(!direct)oldestPost=Math.min(oldestPost??ms,ms);
          if(ms<intentSecond-(direct?5000:0)||ms>Date.now()+5000)return;
          if(expected.latestAt&&ms>Date.parse(expected.latestAt)+5000)return;
          clockMap.set(permalink,{permalink,published_at:publishedAt||new Date(ms).toISOString()});
        };
        for(const clock of inRow('time[datetime]'))
          consider(clock.closest('a[href]')?.href,Date.parse(clock.dateTime),clock.dateTime);
        if(!clockMap.size){
          const seen=new Set();
          for(const a of inRow('a[href]')){
            const href=(a.href||'').split(/[?#]/)[0];
            if(seen.has(href))continue;
            seen.add(href);
            consider(href,snowflakeMs(href.startsWith(profileURL+'/status/')?href.slice(profileURL.length+8):''),null);
          }
        }
        const clocks=[...clockMap.values()];
        if(clocks.length!==1){mark(expected.daily&&(!eligibleClock||clocks.length>1)?"time_missing":"time");return [];}
        const more=moreControls(row).filter(n=>n.closest(tweet)===row&&!n.closest('[role="link"],[data-testid="quoteTweet"]'));
        if(!direct){
          const visibleBody=normalized(copies[0].innerText||"");
          // 正文核对同一已验证语义:innerText 精确命中照旧立即采用;
          // 否则按隐藏 span 全文重建(装饰省略号不算正文),全空白剥离比对——
          // 时间线 innerText 里的截断省略号从来不是缺陷,旧系统逐字同法。
          const parts=semanticBodyParts(copies[0]);
          const semanticMatch=semanticBodyMatches(parts,expected.body);
          if(!more.length&&(visibleBody===expected.body||semanticMatch)){
            mark(visibleBody===expected.body?"match_exact":"match_semantic");
            return [{candidate_url:clocks[0].permalink}];
          }
          // A labelled truncation control and a substantial exact prefix
          // identify only a candidate; no media or body receipt is made here.
          const label=more.length===1?text(more[0]):"";
          if(!/^(?:show more|显示更多|顯示更多)$/i.test(label))return [];
          const clipped=copies[0].contains(more[0])&&visibleBody.endsWith(label)?
            visibleBody.slice(0,-label.length):visibleBody;
          const structured=expected.daily&&copies[0].querySelector("img[alt]")?
            textFromNodes(copies[0],new Map(),true):null;
          const prefix=(structured??clipped).trimEnd().replace(/(?:…|\.\.\.)$/,"").trimEnd();
          const hit=[...prefix].length>=40&&prefix.length<expected.body.length&&expected.body.startsWith(prefix);
          mark(hit?"match_clipped":"body");
          return hit?[{candidate_url:clocks[0].permalink}]:[];
        }
        if(more.length){mark("body_truncated");readbackReason="original_body_truncated";return [];}
        if(expected.daily)emojiObservation=[...copies[0].querySelectorAll("img[alt]")].slice(0,20).map(node=>{
          let url=null;
          try{
            const src=new URL(node.currentSrc||node.src);
            url=["https://abs-0.twimg.com","https://abs.twimg.com"].includes(src.origin)?
              src.origin+src.pathname.slice(0,120):src.origin;
          }catch{}
          return {alt:(node.alt||"").slice(0,24),url,loaded:!!(node.complete&&node.naturalWidth),visible:!!visible(node)};
        });
        const checked=bodyWithLinks(copies[0],inRow,pick);
        if(!checked){mark("link_unconfirmed");readbackReason="original_link_unconfirmed";return [];}
        if(checked.unconfirmed){mark(checked.unconfirmed);readbackReason=checked.unconfirmed;return [];}
        if(checked.body!==expected.body){
          mark("body_mismatch");readbackReason="original_body_mismatch";
          if(expected.daily){
            let i=0;
            while(i<Math.min(checked.body.length,expected.body.length)&&checked.body[i]===expected.body[i])i++;
            bodyDifference={first_diff_utf16:i,observed_units:checked.body.length,expected_units:expected.body.length};
          }
          return [];
        }
        // X can hide photo markup from the accessibility tree while still
        // displaying it. Count rendered photo elements only on the matched post.
        // tweetPhoto testid 灭绝：pbs.twimg.com/media 是 X 稳定 CDN
        // 形态（x-lists mediaImgs 同法）；quote/链接卡内的图经
        // quoteTweet+role=link 与 cardSelector 双重排除，不计入配图。
        const photoSelector='[data-testid="tweetPhoto"] img,img[src*="pbs.twimg.com/media/"]';
        const quoteishSelector='[data-testid="quoteTweet"],[role="link"]';
        const quoteRootOf=node=>{
          const root=node.closest(quoteishSelector);
          if(!root||root.closest(tweet)!==row)return null;
          if(root.matches('[data-testid="quoteTweet"]'))return root;
          const quoteStatusLink=Array.from(root.querySelectorAll('a[href*="/status/"]')).some(anchor=>{
            const href=anchor.getAttribute("href")||anchor.href||"";
            return /^(?:https?:\/\/(?:www\.)?(?:x\.com|twitter\.com))?\/[A-Za-z0-9_]{1,15}\/status\/\d{1,25}(?:\/?(?:[?#]|$))/i.test(href);
          });
          return quoteStatusLink||root.querySelector('time[datetime]')||
            root.querySelector('[data-testid="tweetText"],[data-testid="quoteTweet"]')?root:null;
        };
        const notQuoted=img=>!quoteRootOf(img);
        const expectsImageEarly=expected.expectsImage===true;
        const orderedEarly=Number.isSafeInteger(expected.orderedCount)?expected.orderedCount:null;
        // 12-23 r145：纯文字短帖若正文含裸域名（job513: mistral.ai），X 可能生成外链预览卡；改版后卡片外层
        // <a href> 不再带显式 role=link/testid，原过滤器会把卡片缩略图(img[src*=pbs.twimg.com/media/])误算成作者附图，
        // 导致纯文 expected expectsImage=false 时 imgs.length!==0 → media_verified=false → original_post_not_verified。
        // 仅对「非 daily、纯文字、非有序多图」应用：排除位于外链/t.co/非本号 /photo/ 链接内的图片；本号 /photo/ 包装仍算真实附图（防漏掉意外真图）。
        const pureTextDirect=direct&&!expected.daily&&!expectsImageEarly&&orderedEarly==null;
        const previewCardImage=img=>{
          if(!pureTextDirect)return false;
          if(img.closest('[data-testid="card.wrapper"],[data-testid="cardWrapper"]'))return true;
          const a=img.closest('a[href]');
          if(!a)return false;
          try{
            const u=new URL(a.href);
            if(u.origin===expected.origin)
              return !/^\/[A-Za-z0-9_]{1,15}\/status\/\d{1,25}\/(?:photo|video)\/\d+\/?$/.test(u.pathname);
            return true;
          }catch{return false;}
        };
        const externalPreviewRoot=node=>{
          const testidCard=node.closest('[data-testid="card.wrapper"],[data-testid="cardWrapper"]');
          if(testidCard&&testidCard.closest(tweet)===row)return testidCard;
          const linked=node.closest('[role="link"]');
          if(!linked||linked.closest(tweet)!==row)return null;
          const anchors=linked.matches('a[href]')?[linked]:Array.from(linked.querySelectorAll('a[href]'));
          return anchors.some(anchor=>{const target=linkTarget(anchor);return target&&target.origin!==expected.origin;})?linked:null;
        };
        // 媒体行内枚举不能再走 visible()/inRow：X 会把仍真实渲染的媒体
        // 子树标成 aria-hidden（无障碍树去重），rendered() 已排除 hidden/
        // display:none/零矩形；这里只按行归属与真实渲染过滤。
        const rowMediaNodes=()=>Array.from(row.querySelectorAll(photoSelector))
          .filter(img=>img.closest(tweet)===row);
        const rawImgs=rowMediaNodes()
          .filter(img=>rendered(img)&&notQuoted(img)&&!externalPreviewRoot(img));
        const previewImgs=rawImgs.filter(previewCardImage);
        const imgs=rawImgs.filter(img=>!previewCardImage(img));
        if(direct&&(expected.expectsImage||expected.orderedCount)&&
           (!imgs.length||imgs.some(img=>!img.complete||!img.naturalWidth))){
          const photo=row.querySelector('[data-testid="tweetPhoto"]')||row.querySelector('img[src*="pbs.twimg.com/media/"]');
          if(photo&&photo.closest(tweet)===row&&notQuoted(photo)&&!externalPreviewRoot(photo)){
            const rect=photo.getBoundingClientRect();
            if(rect.top>=innerHeight||rect.bottom<=0)photo.scrollIntoView({block:"center",behavior:"instant"});
          }
        }
        const image=imgs.length===1&&imgs[0].complete&&imgs[0].naturalWidth&&imgs[0].naturalHeight?imgs[0]:null;
        // 有序多图:按 DOM 顺序逐位采集实读事实(位置/加载/宽高比/媒体 ID)。
        // 这里只采集不裁决;顺序证明由 worker 用提交前已证明的 ID 链对照。
        const orderedCount=Number.isSafeInteger(expected.orderedCount)?expected.orderedCount:null;
        const mediaItems=orderedCount?imgs.map((node,i)=>({position:i+1,
          loaded:Boolean(node.complete&&node.naturalWidth>0&&node.naturalHeight>0),
          width:node.naturalWidth||null,height:node.naturalHeight||null,
          aspect:node.naturalWidth>0&&node.naturalHeight>0?node.naturalWidth/node.naturalHeight:null,
          media_id:mediaIdOf(node)})):null;
      // 配图核验按原稿已审媒体数(由办理时包里的 media 决定,reconcile 也照旧),
      // 有图稿必须一图且完整加载,纯文字稿必须零图。
      const expectsImage=expected.expectsImage===true;
        const mediaSampleOf=node=>{
          const ancestors=[];
          for(let current=node.parentElement;current&&current!==row&&ancestors.length<4;current=current.parentElement){
            const role=current.getAttribute("role")||null;
            const ariaHidden=current.getAttribute("aria-hidden");
            if(role||ariaHidden!==null)ancestors.push({role,aria_hidden:ariaHidden});
          }
          return {
            src:String(node.currentSrc||node.src||"").slice(0,160),alt:String(node.alt||"").slice(0,48),
            anchor:node.closest("a[href]")?.href?.slice(0,160)||null,loaded:Boolean(node.complete&&node.naturalWidth),
            visible:Boolean(rendered(node)),closest_role:node.closest("[role]")?.getAttribute("role")||null,
            closest_aria_hidden:Boolean(node.closest('[aria-hidden="true"]')),ancestors};
        };
        // 有图期望被过滤到零时，保留过滤前的 pbs media 原始节点。样本只作
        // 诊断，不参与裁决；祖先 role/aria-hidden 用来分辨引用卡误杀、
        // 无障碍树遮蔽与真缺图。
        const mediaSampleNodes=expectsImage&&imgs.length===0?rowMediaNodes():imgs;
        return [{account:expected.account,body:checked.body,...clocks[0],link_evidence:checked.evidence,
        body_readback:checked.bodyReadback,...(expected.daily?{emoji_observation:emojiObservation}:{}),
        link_card_count:checked.cardCount,link_card_target_verified:checked.cardTargetVerified,
        image_count:imgs.length,image_loaded:Boolean(image),
        image_width:image?.naturalWidth||null,image_height:image?.naturalHeight||null,
        // 配图核验按原稿已审媒体数:有图稿必须一图且完整加载,纯文字稿必须零图;
        // 不把平台公开图的 SHA/像素设为条件。
        media_verified:orderedCount!=null?
          (imgs.length===orderedCount&&mediaItems.every(item=>item.loaded)):
          expectsImage?(imgs.length===1&&Boolean(image)):imgs.length===0,
        ...(previewImgs.length?{preview_images_excluded:previewImgs.length}:{}),
        ...((orderedCount!=null?(imgs.length!==orderedCount||!mediaItems.every(item=>item.loaded)):
             expectsImage?(imgs.length!==1||!image):imgs.length!==0)?{media_samples:mediaSampleNodes.slice(0,6).map(mediaSampleOf)}:{}),
        ...(mediaItems?{media_items:mediaItems}:{})}];
      });
    }
    if(!direct){
      if(dialogs().length)return {reason:"profile_read_unconfirmed"};
      if(phase==="published_profile_scroll"){
        if(all(document,'article').length===0)return {moved:false};
        const y=scrollY;scrollBy(0,Math.floor(innerHeight*.8));return {moved:scrollY!==y};
      }
      // 行级诊断:逐行标记作者/时间/折叠/正文核对的失败点随回执上交,
      // 「主页候选何处失败」可分辨,不再只有一个 not_verified。
      const scan=[];
      // 渲染面规模(12-13 失明事故诊断):本轮 DOM 里的帖子总数。reload
      // 风暴若把页面越刷越瞎,这个数跨轮退化就是铁证;它不进扫描裁决,
      // 只随回执诊断落库。
      const articlesSeen=document.querySelectorAll(tweet).length;
      const urls=[...new Set(matchesPost(all,scan).map(post=>post.candidate_url))];
      if(urls.length>1)return {reason:"profile_post_ambiguous",scan,articles_seen:articlesSeen};
      return urls.length===1?{candidate_url:urls[0],scan,articles_seen:articlesSeen}:{reason:"profile_post_not_verified",scan,articles_seen:articlesSeen,oldest:oldestPost};
    }
    let normal=matchesPost(all);
    // Public posts can replace the tweetPhoto node on the next layout
    // turn after scrollIntoView (lazy media virtualization).  The first
    // snapshot is therefore only a trigger to wake the image; give X two
    // animation frames, then re-read the row before reporting an
    // original_media_unconfirmed result.  The second pass keeps the same
    // strict loaded-image/count checks in matchesPost; scrolling alone never
    // marks media as verified.
    if(direct&&(expected.expectsImage||expected.orderedCount)&&normal.length===1&&!normal[0].media_verified&&
       typeof requestAnimationFrame==="function"){
      await new Promise(resolve=>{
        const timer=setTimeout(resolve,500);
        requestAnimationFrame(()=>requestAnimationFrame(()=>{clearTimeout(timer);resolve();}));
      });
      normal=matchesPost(all);
    }
    if(normal.length===1&&normal[0].media_verified)return normal[0];
    if(expected.daily&&normal.length===1)return {reason:"original_media_unconfirmed",
      image_count:normal[0].image_count,image_loaded:normal[0].image_loaded,emoji_observation:emojiObservation,body_difference:bodyDifference};
    if(direct&&normal.length===1)return {reason:"original_media_unconfirmed",media_verified:false,
      image_count:normal[0].image_count,image_loaded:normal[0].image_loaded,image_width:normal[0].image_width,image_height:normal[0].image_height,
      link_card_count:normal[0].link_card_count,link_card_target_verified:normal[0].link_card_target_verified,
      body_readback:normal[0].body_readback,preview_images_excluded:normal[0].preview_images_excluded||0,
      media_samples:normal[0].media_samples||[],public_diagnostics:{columns:directColumns,row_marks:directMarks,normal_count:normal.length}};
    const shown=dialogs();
    const leaves=shown.filter(root=>!shown.some(other=>other!==root&&root.contains(other)));
    const prompt=leaves.length===1?leaves[0]:null;
    if(!prompt||!shown.every(root=>root===prompt||root.contains(prompt)))return {reason:readbackReason,
      ...(expected.daily?{emoji_observation:emojiObservation,body_difference:bodyDifference}:{}),
      ...(direct?{public_diagnostics:{columns:directColumns,row_marks:directMarks,normal_count:normal.length}}:{})};
    const hasLine=(value,pattern)=>value.split(/\n+/).some(line=>pattern.test(line.trim()));
    const heading=/^(?:尝试推广这个帖子|Try promoting this post)[!！.]?$/i;
    const later=/^(?:以后再说|Not now|Maybe later)$/i;
    const promote=/^(?:立即推广知名度|Promote(?: this post| now)?|Boost (?:visibility|awareness)(?: now)?)$/i;
    const labels=all(prompt,'button,[role="button"],a[href]').map(node=>node.getAttribute('aria-label')?.trim()||text(node));
    if(!hasLine(text(prompt),heading)||labels.filter(label=>later.test(label)).length!==1||
       labels.filter(label=>promote.test(label)).length!==1)return {reason:"public_dialog_unconfirmed"};
    // This notice hides the laid-out permalink article from accessibility, not from the document.
    const behindNotice=(root,selector)=>[...root.querySelectorAll(selector)].filter(el=>rendered(el)&&!shown.some(dialog=>dialog.contains(el)));
    const behind=matchesPost(behindNotice);
    return behind.length===1&&behind[0].media_verified?{...behind[0],readback_context:"promotion_notice"}:{reason:readbackReason};
  }
  if(path!==expected.composePath)return {reason:"wrong_composer"};
  const proof=globalThis.__ymOwnComposer;
  // 12-23 r141：top_level 全页导航到 /compose/post 时新文档没有 globalThis.__ymOwnComposer；
  // bind_composer_document 只能用 identity 阶段 SW 取回的 expected.identity_proof 当作者锚（display_name/portrait）。
  const idProof=expected.identity_proof&&typeof expected.identity_proof==="object"&&expected.identity_proof.verdict==="confirmed"?expected.identity_proof:null;
  const authorDisplayName=(proof&&proof.displayName)||(idProof&&idProof.display_name)||null;
  const authorPortrait=(proof&&proof.portrait)||(idProof&&idProof.portrait)||null;
  const readPrepared=(phase==="observe_prepared"||phase==="rebind_prepared")&&expected.reuse===true;
  const adopting=phase==="bind_composer_document";
  const rebindFilled=phase==="rebind_filled_composer";
  if(adopting&&(location.href!==expected.origin+expected.composePath||proof))return {reason:"composer_handoff_unconfirmed"};
  if(rebindFilled&&location.href!==expected.origin+expected.composePath)return {reason:"composer_handoff_unconfirmed"};
  if(rebindFilled&&proof&&(proof.nonce!==expected.nonce||proof.account!==expected.account))return {reason:"composer_document_changed",
    diagnostics:{phase,location_href:location.href,expected_compose_path:expected.composePath,
      proof_present:Boolean(proof),nonce_matches:proof?.nonce===expected.nonce,
      account_matches:proof?.account===expected.account,editor_bound:Boolean(proof?.editor),
      dialog_count:dialogs().length,body_ready:document.readyState}};
  if(phase!=="diagnose"&&!readPrepared&&!adopting&&!rebindFilled&&(proof?.nonce!==expected.nonce||proof.account!==expected.account))return {reason:"composer_document_changed",
    diagnostics:{phase,location_href:location.href,expected_compose_path:expected.composePath,
      proof_present:Boolean(proof),nonce_matches:proof?.nonce===expected.nonce,
      account_matches:proof?.account===expected.account,editor_bound:Boolean(proof?.editor),
      dialog_count:dialogs().length,body_ready:document.readyState}};
  // 撰写期错号检测走同一证据模型（12-20 testid 灭绝重建）：矛盾证据
  // （nav/账号行指向他人、legacy 组异号）判 wrong；证据缺席不算矛盾,
  // 撰写器归属本就有 __ymOwnComposer nonce 闸。
  { const ip=(()=>{try{if(expected.identity_proof&&typeof expected.identity_proof==="object"&&expected.identity_proof.verdict)return expected.identity_proof;const fn=(0,eval)("("+(expected.identity_src||"")+")");
    return fn(expected.account,null)||{};}catch{return {};}})();
    if(ip.verdict==="wrong")return {reason:"wrong_account"}; }
  // 编辑器锚 testid-free 重建（12-20 灭绝）：legacy tweetTextarea_0 并联
  // + 全量 contenteditable 锚（role=textbox 语义锚与裸 contenteditable
  // 都收）+ dialog 内 textarea 兜底。writable() 的 role 门与 pageRoot
  // 绑定、exactly-1 闸不变——compose 页出现第二个可写框仍判存疑,
  // 绝不盲点。
  // textarea 候选扩展（12-23）：dialog 内 textarea 之外，dedicated compose
  // 路由的 full_page 形态把编辑器直接挂在 main 里、无 dialog 祖先。锚点是
  // 撰写语义本身——aria-label/placeholder 命中「有什么新鲜事？」族撰写提示,
  // exactly-1 与 writable 闸不变,裸无关 textarea（搜索/私信）因缺一票
  // 提示文案不进候选,多候选照旧 composer_ambiguous 不动作。
  const editorSelector='[data-testid="tweetTextarea_0"],[role="textbox"][contenteditable="true"],[role="textbox"][contenteditable="plaintext-only"],[contenteditable="true"],[contenteditable="plaintext-only"],[role="dialog"] textarea,main textarea[aria-label],main textarea[placeholder]';
  const rawCandidates=[...document.querySelectorAll(editorSelector)];
  // contenteditable 嵌套去重：新编辑器若把 textbox 套在另一层
  // contenteditable 里,只保留最外层候选——内层继承外层可写性,
  // 两者并存会把唯一编辑器误判成 composer_ambiguous。
  const rawSet=new Set(rawCandidates);
  const candidates=rawCandidates.filter(n=>{
    for(let p=n.parentElement;p;p=p.parentElement)if(rawSet.has(p))return false;
    return true;
  });
  const dialogList=dialogs();
  const interactive='[hidden],[aria-hidden="true"],[inert],[aria-disabled="true"]';
  // On the exact dedicated route, bind the unique writable field and the
  // author/submit controls in its own main region. Back and drafts are optional
  // navigation controls, not ownership of this composer.
  const pageRegion='main,[role="main"]';
  const legacySubmitSel='button[data-testid="tweetButton"],button[data-testid="tweetButtonInline"]';
  // 发表钮 testid-free 重建：legacy testid 并联 + button/[role=button] 按
  // 中英文案 exact-match。写入动作 exactly-1 闸不变,多候选/零候选判存疑。
  // x_thread 2-5 段（issue #256）：回复撰写器的提交钮文案是 reply/回复/回覆
  // 族而非 post 族。expected.reply_to 存在时才放宽——首帖/短帖路径一行不变。
  const replyMode=typeof expected.reply_to==="string"&&expected.reply_to.length>0;
  const submitLabelRe=replyMode?
    /^(?:post|publish|reply|发帖|發帖|发推文|發推文|发布|發佈|帖子|回复|回覆|回復)$/i:
    /^(?:post|publish|发帖|發帖|发推文|發推文|发布|發佈|帖子)$/i;
  const submitBlockRe=/schedule|定时|draft|草稿|later|close|关闭|取消|cancel/i;
  const submitLabelOf=node=>[node.getAttribute("aria-label"),(node.innerText||node.textContent||"")]
    .map(s=>String(s||"").replace(/\s+/g," ").trim()).filter(Boolean);
  const isSubmitNode=node=>node.matches(legacySubmitSel)||
    ((node instanceof HTMLButtonElement||node.tagName==="BUTTON"||node.getAttribute("role")==="button")&&
     submitLabelOf(node).some(l=>submitLabelRe.test(l)&&!submitBlockRe.test(l)));
  const isComposerSubmitNode=node=>isSubmitNode(node)&&
    !node.closest('article,[data-testid="quoteTweet"],[data-testid="quote_tweet"],[role="menu"]');
  const writable=node=>{
    // textarea 兼容（12-23 compose 灭绝重建）：新编辑器是普通
    // <textarea>，无 contenteditable 与 role=textbox。可见、未 disabled、
    // 未 readonly 即可写；readonly 同时覆盖元素属性与 aria 祖先闸。
    if(node instanceof HTMLTextAreaElement||node.tagName==="TEXTAREA")
      return visible(node)&&!node.disabled&&!node.readOnly&&
        !node.closest(interactive+', [aria-readonly="true"]');
    return visible(node)&&node.isContentEditable&&
      (node.getAttribute("role")==="textbox"||!node.getAttribute("role"))&&
      !node.closest(interactive+', [aria-readonly="true"]');
  };
  const reachable=node=>{
    if(!node)return false;
    const r=node.getBoundingClientRect(), l=Math.max(0,r.left), t=Math.max(0,r.top),
      rr=Math.min(innerWidth,r.right), bb=Math.min(innerHeight,r.bottom);
    if(rr<=l||bb<=t)return false;
    const hit=document.elementFromPoint((l+rr)/2,(t+bb)/2);
    return Boolean(hit&&(hit===node||node.contains(hit)));
  };
  let pageRoot=null,pageEvidence=null;
  const dedicatedComposePath=String(expected.composePath||"").replace(/\/$/,"")==="/compose/post";
  if(!dialogList.length&&dedicatedComposePath&&location.href===expected.origin+expected.composePath&&
     (adopting||rebindFilled||proof?.account===expected.account&&(proof.nonce===expected.nonce||readPrepared))){
    const fields=candidates.filter(node=>writable(node)&&!node.closest(dialogSelector));
    const field=fields.length===1?fields[0]:null;
    const main=field?.closest(pageRegion);
    const activeScope=selector=>main?all(main,selector).filter(el=>
      el.closest(pageRegion)===main&&!el.closest(dialogSelector)&&!el.closest(interactive)):[];
    const authors=activeScope('[data-testid^="UserAvatar-Container-"]');
    // 作者证明 testid-free 兜底（12-20 灭绝重建）：testid 组缺席时,撰写区
    // 内唯一指向本号 profile 的锚、或与身份期采集的头像指纹一致的 img
    // 任一命中即算作者锚存在。
    const author=authors.length===1&&authors[0].getAttribute("data-testid")==="UserAvatar-Container-"+expected.account.slice(1)||
      !authors.length&&(activeScope("a[href]").filter(a=>{try{
        return new URL(a.href).origin===expected.origin&&
          new URL(a.href).pathname.replace(/\/+$/,"").toLowerCase()===profilePath;
      }catch{return false;}}).length===1||
      activeScope("img").filter(img=>proof?.portrait&&portrait(img)===proof.portrait).length===1);
    const submitNodes=activeScope('button,[role="button"]').filter(isComposerSubmitNode);
    const bound=proof?.pageRoot===main&&field&&proof.editor===field;
    const accessible=Boolean(bound||reachable(field));
    pageEvidence={writable_fields:fields.length,own_region:Boolean(main&&visible(main)),
      author_count:authors.length,author_matched:author,submit_count:submitNodes.length,
      back_count:activeScope('button[data-testid="app-bar-back"]').length,
      drafts_count:activeScope('button[data-testid="unsentButton"]').length,editor_reachable:accessible};
    if(pageEvidence.own_region&&author&&submitNodes.length===1&&accessible&&(!readPrepared||bound))
      pageRoot=main;
  }
  const inlineComposerRoot=node=>{
    if(!replyMode||node.closest(dialogSelector)||dialogList.length)return null;
    const main=node.closest(pageRegion);
    if(!main)return null;
    for(let scope=node.parentElement,depth=0;scope&&scope!==main&&depth<16;scope=scope.parentElement,depth++){
      if(scope.matches(dialogSelector))return null;
      const submits=all(scope,'button,[role="button"]').filter(isComposerSubmitNode);
      if(submits.length===1)return scope;
    }
    return null;
  };
  const checks=candidates.map(node=>{
    const dialog=node.closest(dialogSelector);
    const root=dialog||(node.closest(pageRegion)===pageRoot?pageRoot:null)||inlineComposerRoot(node);
    const blocked=node.closest(interactive+', [aria-readonly="true"]');
    const isTa=node instanceof HTMLTextAreaElement||node.tagName==="TEXTAREA";
    const ceWritable=node.isContentEditable;
    const taWritable=isTa&&!node.disabled&&!node.readOnly;
    const reason=blocked?"hidden_inert_disabled_or_readonly":!(ceWritable||taWritable)?"not_writable":
      !visible(node)?"not_visible":!root?"no_owning_composer":!visible(root)?"owning_composer_not_visible":null;
    return {node,root,reason,role:isTa?"textarea":node.getAttribute("role")==="textbox"?"textbox":null,
      surface:dialog?"dialog":root===pageRoot?"full_page":root?"inline_reply":null};
  });
  // 回复模式候选甄别（issue #256）：X 生产回复 modal 不保证把
  // 「Replying to @...」文本放在编辑器所属容器里；12-29 实机即因此
  // composer_unconfirmed。绑定证据按并联优先级收：显式回复上下文、
  // compose URL 的 in_reply_to 参数、同一 reply dialog 内父帖 canonical
  // 卡片链接；详情页内联回复框则由 exact parent status 路由+不在任何
  // article 内担保。 foreign canonical 链接一律 fail-closed。
  if(replyMode){
    const parentHandle=expected.reply_to.replace(/^@/,"").toLowerCase().replace(/[^a-z0-9_]/g,"");
    const ctxRe=new RegExp("(?:replying to|正在回复|正在回覆|回复给|回覆給|回覆给|回复|回覆)\\s*@"+parentHandle+"\\b","i");
    const statusIdOf=value=>{
      const href=typeof value==="string"?value:(value?.getAttribute("href")||value?.href||"");
      const m=href.match(/(?:^|\/status\/)(\d{15,20})(?=[/?#]|$)/i)||href.match(/\/status\/(\d{15,20})(?=[/?#]|$)/i);
      return m?m[1]:null;
    };
    const parentId=statusIdOf(expected.parent_url||"");
    const routeStatusId=statusIdOf(location.pathname);
    const queryParentIds=(()=>{
      try{return new URL(location.href).searchParams.getAll("in_reply_to");}catch{return [];}
    })();
    const targetIdsIn=root=>{
      const cards=[...root.querySelectorAll('article,[data-testid="quoteTweet"],[data-testid="quote_tweet"],[data-testid="card.wrapper"],div[role="link"]')];
      return new Set(cards.flatMap(card=>[...card.querySelectorAll('a[href*="/status/"]')])
        .filter(a=>!a.closest('[data-testid="tweetText"],[contenteditable="true"],textarea'))
        .map(statusIdOf).filter(Boolean));
    };
    const explicitReplyContext=root=>{
      if(!root)return false;
      return all(root,'[data-testid="replyingTo"],[data-testid="replyContext"],[dir="auto"],[aria-label],div,span,button,[role="button"]')
        .filter(node=>!node.closest('[data-testid="tweetText"],[contenteditable="true"],textarea')&&
          !node.querySelector('[data-testid="tweetText"],[contenteditable="true"],textarea'))
        .some(node=>{
          const label=String(node.innerText||node.getAttribute("aria-label")||"").replace(/\s+/g," ").trim();
          return label.length<=120&&ctxRe.test(label);
        });
    };
    for(const item of checks){
      if(item.reason)continue;
      const scope=item.root||item.node.parentElement;
      const explicit=explicitReplyContext(scope);
      let binding=null, foreign=false;
      if(parentId){
        binding=explicit?"explicit_context":null;
        if(item.surface==="dialog"){
          const ids=targetIdsIn(scope);
          foreign=[...ids].some(id=>id!==parentId);
          if(!binding&&ids.has(parentId)&&!foreign)binding="parent_context_link";
        }
        if(!binding&&queryParentIds.length===1&&queryParentIds[0]===parentId)binding="route_query_parent";
        if(!binding&&item.surface==="inline_reply"&&routeStatusId===parentId&&
           !item.node.closest('article[data-testid="tweet"],article'))
          binding="inline_parent_route";
      }
      item.reply_binding=binding;
      item.reply_foreign=foreign;
      if(!binding||foreign)item.reason=foreign?"foreign_reply_context":"not_reply_composer";
    }
  }
  const editors=checks.filter(item=>!item.reason);
  const topology=dialogList.slice(0,8).map(d=>{
    const areas=[...d.querySelectorAll(editorSelector)];
    return {role:d.getAttribute("role"),nested_child:Boolean(d.querySelector('[role="dialog"],[role="alertdialog"]')),
      inside_ancestor_dialog:Boolean(d.parentElement?.closest('[role="dialog"],[role="alertdialog"]')),
      contains_textarea:areas.length,aria_hidden_ancestor:Boolean(d.closest('[aria-hidden="true"]')),
      child_count:d.children.length,descendant_count:d.querySelectorAll("*").length};
  });
  // 挂载签名:只含结构性事实(个数/包含/隐藏/后代规模),不含像素和动画
  // 态——相邻两次读取签名不变而编辑器仍缺位,就是「挂载已稳定但没有
  // 编辑器」的可定论证据,不必傻等满窗。
  const mountSignature=JSON.stringify([candidates.length,dialogList.length,
    topology.map(t=>[t.role,t.nested_child,t.contains_textarea,t.aria_hidden_ancestor,t.descendant_count])]);
  // 资源加载旁证:最近完成的脚本条目(名称尾段+耗时)。挂载所需懒块从未
  // 完成时这里看不到它——不能区分「还在加载」与「加载失败」,但结合拓扑
  // 停滞本身就是证据。
  let recentScripts=null;
  try{
    recentScripts=performance.getEntriesByType("resource")
      .filter(e=>typeof e.name==="string"&&e.name.includes(".js"))
      .slice(-6).map(e=>({name:e.name.split("/").pop().slice(0,64),ms:Math.round(e.duration)}));
  }catch{}
  const diagnostics={candidate_count:candidates.length,writable_count:editors.length,
    candidates:checks.slice(0,12).map(({node,reason,role,surface,reply_binding,reply_foreign})=>({reason,role,surface,
      reply_binding:reply_binding||null,reply_foreign:Boolean(reply_foreign),
      aria_hidden_ancestor:Boolean(node.closest('[aria-hidden="true"]')),
      in_dialog:Boolean(node.closest(dialogSelector))})),
    dialog_count:dialogList.length,dialog_topology:topology,mount_signature:mountSignature,
    location_href:location.href,composer_surface:pageRoot?"full_page":editors.length?(editors[0].surface||"dialog"):null,
    recent_scripts:recentScripts,
    ...(pageEvidence?{full_page_evidence:pageEvidence}:{}),
    same_document_binding:proof?.account===expected.account};
  if(phase==="diagnose"&&!editors.length)return {reason:"composer_unconfirmed",diagnostics};
  if(editors.length>1)return {reason:"composer_ambiguous",diagnostics};
  const owned=editors[0];
  if(!owned)return {reason:"composer_unconfirmed",diagnostics};
  const {node:editor,root}=owned;
  const fullPage=root===pageRoot;
  if(!rebindFilled&&(proof?.pageRoot&&proof.pageRoot!==root||
     proof?.handoffEditor&&(proof.handoffEditor!==editor||proof.handoffRoot!==root)))
    return {reason:"editor_changed_after_text_input",diagnostics};
  // Use controls in the editor's own surface, ignoring nested dialog controls.
  // Inline reply roots are ordinary containers rather than dialog ancestors;
  // their controls only need to stay inside that container and outside any
  // unrelated dialog.
  const rootIsDialog=Boolean(root?.matches?.(dialogSelector));
  const owns=node=>fullPage?
    node.closest(pageRegion)===root&&!node.closest(dialogSelector):
    rootIsDialog?node.closest(dialogSelector)===root:
    Boolean(root?.contains?.(node))&&!node.closest(dialogSelector);
  const controls=selector=>all(root,selector).filter(owns);
  const singleControl=selector=>{const matches=controls(selector);return matches.length===1?matches[0]:null;};
  // 发表钮收集器：legacy testid 与中英文案锚并联去重,exactly-1 由
  // singleControl 语义保留——多候选返回 null 判存疑,绝不盲点。
  const submitButtons=()=>{const seen=new Set(),out=[];
    for(const node of controls('button,[role="button"]')){
      if(seen.has(node))continue;
      if(isComposerSubmitNode(node)){seen.add(node);out.push(node);}
    }return out;};
  const submitButton=()=>{const matches=submitButtons();return matches.length===1?matches[0]:null;};
  const draftContaminated=()=>controls('[data-testid="attachments"],[data-testid="tweetPhoto"],img[src^="blob:"],img[src*="pbs.twimg.com/media/"]').length>0||
    [...root.querySelectorAll('input[type="file"]')].some(node=>owns(node)&&node.files?.length);
  const avatars=controls('[data-testid="Tweet-User-Avatar"],[data-testid="tweetAvatar"],[data-testid^="UserAvatar-Container-"],[role="img"][aria-label],a[href],img[alt],img,[role="img"]');
  const avatarLabelMatch=node=>Boolean(authorDisplayName)&&[node.getAttribute("alt"),node.getAttribute("aria-label"),node.getAttribute("title")]
    .some(value=>typeof value==="string"&&value.trim()===authorDisplayName);
  const avatarPortraitMatch=node=>Boolean(authorPortrait)&&portraitOf(node)===authorPortrait;
  const avatarAnchorOwn=node=>node instanceof HTMLAnchorElement&&(node.href.toLowerCase()===profileURL||
    (()=>{try{return new URL(node.href).origin===expected.origin&&
      new URL(node.href).pathname.replace(/\/+$/,"").toLowerCase()===profilePath;}catch{return false;}})());
  const authorProven=avatars.some(node=>
    avatarAnchorOwn(node)||
    node.getAttribute("data-testid")==="UserAvatar-Container-"+expected.account.slice(1)||
    avatarLabelMatch(node)||avatarPortraitMatch(node));
  const authorCheckDiag=()=>({id_proof:Boolean(idProof),has_display_name:Boolean(authorDisplayName),has_portrait:Boolean(authorPortrait),
    avatar_nodes:avatars.length,anchor_hits:avatars.filter(avatarAnchorOwn).length,label_hits:avatars.filter(avatarLabelMatch).length,
    portrait_hits:avatars.filter(avatarPortraitMatch).length,
    samples:avatars.slice(0,14).map(node=>({tag:node.tagName.toLowerCase(),role:node.getAttribute("role")||null,
      label:(node.getAttribute("aria-label")||node.getAttribute("alt")||"").trim().slice(0,32),
      anchor:node.tagName==="A"?(node.getAttribute("href")||"").slice(0,48):null,
      portrait:portraitOf(node)?true:false}))});
  const draft=one(editor,'[data-contents="true"]');
  const readDraftText=()=>{
    // textarea 兼容（12-23）：textarea 无 innerText 渲染层与 data-contents,
    // .value 是唯一权威文本。归一化口径与 contenteditable 兜底一致。
    if(editor instanceof HTMLTextAreaElement||editor.tagName==="TEXTAREA")
      // 12-23 r139：textarea 不裁剪尾部换行——逐字输入验证要看到每个 \n 的净增长（r138 实测：
      // 输入到段落间第一个 \n 时 value 是 96 字（含 \n），旧口径去掉尾部 \n→读回 95→text_not_landing）。
      return String(editor.value||"").replace(/\r\n/g,"\n").replace(/[\u00a0\u202f]/g," ").replace(/\u200b/g,"");
    if(!draft){
      // Draft.js data-* 缺席兜底（12-20 灭绝重建）：编辑器仍是
      // contenteditable,按渲染文本读取。空判定与逐字比对语义不变——
      // 渲染层换行差异只会让 textMatches 如实失败,绝不误判一致。
      const raw=typeof editor.innerText==="string"?editor.innerText:(editor.textContent||"");
      return raw.replace(/\r\n/g,"\n").replace(/[\u00a0\u202f]/g," ").replace(/\u200b/g,"").replace(/\n+$/,"");
    }
    const blocks=all(draft,'[data-block="true"]');
    if(!blocks.length||blocks.some(block=>block.parentElement.closest('[data-block="true"]')))return null;
    const blockSet=new Set(blocks);
    const walker=document.createTreeWalker(editor,NodeFilter.SHOW_TEXT);
    for(let node=walker.nextNode();node;node=walker.nextNode()){
      const parent=node.parentElement;
      if(parent&&visible(parent)&&normalized(node.data).trim()&&!blockSet.has(parent.closest('[data-block="true"]')))return null;
    }
    // Enter in Draft.js creates a block; its placeholder BR or zero-width
    // leaf is not text. Joining all blocks keeps trailing and consecutive
    // empty paragraphs instead of losing them to rendered innerText.
    const parts=blocks.map(block=>(block.textContent||"").replace(/[\u00a0\u202f]/g," ").replace(/\u200b/g,""));
    if(blocks.some((block,i)=>block.querySelector('br')&&(parts[i]!==""||block.querySelectorAll('br').length!==1)))return null;
    return parts.join("\n");
  };
  const value=readDraftText();
  if(phase==="diagnose")return {reason:authorProven?"composer_observed":"composer_author_unconfirmed",diagnostics:{
    ...diagnostics,author_matched:Boolean(authorProven),empty:value===null?null:value==="",
    composer_editor_form:(editor instanceof HTMLTextAreaElement||editor.tagName==="TEXTAREA")?"textarea":"contenteditable",
    owning_dialog_visible:!fullPage&&Boolean(visible(root)),draft_markup:Boolean(draft)
  }};
  if(adopting){
    const nativeAvatars=controls('[data-testid^="UserAvatar-Container-"]');
    const matchingAvatar='UserAvatar-Container-'+expected.account.slice(1);
    // 作者锚 testid-free 兜底（12-20 灭绝重建）：撰写区内指向本号 profile
    // 的锚（路径规范化比较）或与身份期采集头像指纹一致的 img 也算。
    const linkedAuthor=avatars.some(node=>node instanceof HTMLAnchorElement&&node.href.toLowerCase()===profileURL&&
      (node.closest('[data-testid="Tweet-User-Avatar"],[data-testid="tweetAvatar"]')||
       node.querySelector('[data-testid="Tweet-User-Avatar"],[data-testid="tweetAvatar"]')))||
      avatars.some(node=>node instanceof HTMLAnchorElement&&(()=>{try{
        return new URL(node.href).origin===expected.origin&&
          new URL(node.href).pathname.replace(/\/+$/,"").toLowerCase()===profilePath;
      }catch{return false;}})())||
      avatars.some(node=>node instanceof HTMLImageElement&&proof?.portrait&&portrait(node)===proof.portrait);
    if(nativeAvatars.some(node=>node.dataset.testid!==matchingAvatar))return {reason:"wrong_account",diagnostics};
    if(nativeAvatars.length>1||(!nativeAvatars.length&&!linkedAuthor&&!authorProven))
      return {reason:"composer_author_unconfirmed",diagnostics:{...diagnostics,adopting:true,
        native_avatars:nativeAvatars.length,linked_author:Boolean(linkedAuthor),author_check:authorCheckDiag()}};
    if(dialogList.some(dialog=>dialog!==root&&!dialog.contains(root))||
       !submitButton())return {reason:"composer_unconfirmed",diagnostics};
    if(value===null)return {reason:"draft_blocks_unconfirmed",diagnostics};
    if(value!==""||draftContaminated())
      return {reason:"draft_already_populated",diagnostics};
    globalThis.__ymOwnComposer={nonce:expected.nonce,account:expected.account,handoffEditor:editor,handoffRoot:root};
    return {editor:true,rebound:true,diagnostics};
  }
  if(!authorProven&&!rebindFilled)return {reason:"composer_author_unconfirmed",diagnostics:{...diagnostics,adopting:false,author_check:authorCheckDiag()}};
  if(value===null)return {reason:"draft_blocks_unconfirmed",diagnostics};
  if(phase==="read_text"||phase==="restore_empty_focus"||phase==="restore_focus"||phase==="paste_mention_break"){
    if(proof.editor!==editor)return {reason:"editor_changed_after_text_input"};
    if(phase==="restore_focus"){
      // 站长 12-06 死命令的落点:输入中段丢焦(被抢焦、X 自家弹层
      // 吸焦)绝不判死,把脱字符重安置到当前草稿末尾接着打。光标
      // 位置语义=「追加输入的位置」,末尾正是逐字输入的继续点;
      // 恢复后由 expectComposerText 逐字比对把关,位置万一不对,
      // 文本对不上照样如实失败,不存在打错地方的风险敞口。
      // textarea 兼容（12-23）：textarea 的折叠光标不走 DOM Selection，
      // 用 activeElement+selectionStart/End 判定；恢复=focus+光标置末尾。
      const isTaEditor=editor instanceof HTMLTextAreaElement||editor.tagName==="TEXTAREA";
      const checkFocus=()=>{
        if(isTaEditor)return document.activeElement===editor&&editor.selectionStart===editor.selectionEnd;
        const selection=document.getSelection();
        return document.activeElement===editor&&Boolean(selection?.isCollapsed&&editor.contains(selection.anchorNode));
      };
      if(checkFocus())return {editor:true,focused:true,text:value};
      if(isTaEditor){
        editor.focus({preventScroll:true});
        const end=editor.value.length;
        editor.setSelectionRange(end,end);
        return {editor:true,focused:checkFocus(),text:value,restored:true};
      }
      const leafNodes=draft?all(draft,'[data-text="true"]').filter(node=>node.closest('[contenteditable="true"]')===editor):[];
      // 无 Draft.js 块结构兜底：光标落到编辑器内容末尾（追加输入位）。
      const leaf=leafNodes[leafNodes.length-1]||(!draft?editor:null);
      const selection=document.getSelection();
      if(!leaf||!selection)return {editor:true,focused:false,text:value};
      editor.focus({preventScroll:true});
      const range=document.createRange();
      range.selectNodeContents(leaf);range.collapse(false);
      selection.removeAllRanges();selection.addRange(range);
      return {editor:true,focused:checkFocus(),text:value,restored:true};
    }
    const focused=()=>{
      if(editor instanceof HTMLTextAreaElement||editor.tagName==="TEXTAREA")
        return document.activeElement===editor&&editor.selectionStart===editor.selectionEnd;
      const selection=document.getSelection();
      return document.activeElement===editor&&Boolean(selection?.isCollapsed&&editor.contains(selection.anchorNode));
    };
    if(phase==="paste_mention_break"){
      if(!focused()||value!==expected.prior||typeof expected.piece!=="string"||
         !/^\n{1,2}[^\r\n]$/u.test(expected.piece))return {reason:"mention_break_unconfirmed"};
      if(editor instanceof HTMLTextAreaElement||editor.tagName==="TEXTAREA"){
        // textarea 兼容（12-23）：@提及换行块的贴入退化为在光标处
        // setRangeText 插入并派发 input——X 的受控组件经 input 事件收下
        // 文本,发帖钮随之转 enabled。光标不在末尾时如实 unconfirmed。
        if(editor.selectionStart!==editor.selectionEnd||editor.selectionStart!==editor.value.length)
          return {reason:"mention_break_caret_unconfirmed"};
        editor.setRangeText(expected.piece,editor.selectionStart,editor.selectionEnd,"end");
        editor.dispatchEvent(new Event("input",{bubbles:true}));
        return {dispatched:true};
      }
      if(!draft){
        // 无 Draft.js 块结构兜底（12-20 灭绝重建）：逐字输入语义下光标
        // 即在输入末尾,块级定位退化为「光标在编辑器内且折叠」,由逐字
        // 复验把关——定位不了块边界时如实 unconfirmed,绝不盲贴。
        const sel0=document.getSelection();
        if(!sel0?.isCollapsed||!editor.contains(sel0.anchorNode))return {reason:"mention_break_caret_unconfirmed"};
        const transfer0=new DataTransfer();
        transfer0.setData("text/plain",expected.piece);
        editor.dispatchEvent(new ClipboardEvent("paste",{clipboardData:transfer0,bubbles:true,cancelable:true,composed:true}));
        return {dispatched:true};
      }
      const sel=document.getSelection(), block=Array.from(draft.querySelectorAll('[data-block="true"]')).pop();
      if(!block||!block.contains(sel.anchorNode))return {reason:"mention_break_caret_unconfirmed"};
      const rest=document.createRange();
      rest.selectNodeContents(block);
      rest.setStart(sel.anchorNode,sel.anchorOffset);
      if(rest.toString()!=="")return {reason:"mention_break_caret_unconfirmed"};
      const transfer=new DataTransfer();
      transfer.setData("text/plain",expected.piece);
      editor.dispatchEvent(new ClipboardEvent("paste",{clipboardData:transfer,bubbles:true,cancelable:true,composed:true}));
      return {dispatched:true};
    }
    if(phase==="restore_empty_focus"&&!focused()){
      if(value!==""||proof.restoredInitialFocus||controls('[data-testid="attachments"],img[src^="blob:"],img[src*="pbs.twimg.com/media/"]').length)
        return {editor:true,focused:false,text:value};
      if(editor instanceof HTMLTextAreaElement||editor.tagName==="TEXTAREA"){
        proof.restoredInitialFocus=true;
        editor.focus({preventScroll:true});
        editor.setSelectionRange(0,0);
        return {editor:true,focused:focused(),text:value};
      }
      const leaf=draft?(draft.querySelector('[data-text="true"]')||draft.querySelector('[data-block="true"]')):editor;
      const selected=document.getSelection();
      if(!leaf||!selected)return {editor:true,focused:false,text:value};
      proof.restoredInitialFocus=true;
      editor.focus({preventScroll:true});
      const range=document.createRange();range.selectNodeContents(leaf);range.collapse(true);
      selected.removeAllRanges();selected.addRange(range);
    }
    return {editor:true,focused:focused(),text:value};
  }
  const account=expected.account;
  // 附件容器 testid-free 重建：legacy attachments 优先；缺席时以
  // 「包含全部预览图的最近公共祖先」合成容器,保持 attachments.length
  // ===1 → images 提取的既有语义。预览图=blob:/pbs media 且不在
  // 链接/role=link 内(排除链接卡缩略图与引用媒体)。
  const previewImgs=controls('img[src^="blob:"],img[src*="pbs.twimg.com/media/"]')
    .filter(img=>{try{if(new URL(img.currentSrc||img.src).pathname.startsWith("/profile_images/"))return false;}catch{}
      return !img.closest('a[href],[role="link"]');});
  const legacyAttachments=controls('[data-testid="attachments"]');
  let attachments=legacyAttachments;
  if(!attachments.length&&previewImgs.length){
    // 公共祖先从首图父级起算——attachments[0] 自身是 img 时
    // all(attachments[0],'img...') 查不到后代,images 恒空。
    let container=previewImgs[0].parentElement;
    for(const img of previewImgs.slice(1)){
      while(container&&!container.contains(img))container=container.parentElement;
      if(!container)break;
    }
    // 公共祖先越出撰写器根时回落到首图父级——removers 的
    // attachments[0].contains(node) 判定依赖容器不外溢。
    if(!container||!root.contains(container))container=previewImgs[0].parentElement;
    attachments=[container||previewImgs[0]];
  }
  const leaves=draft?all(draft,'[data-text="true"]').filter(node=>node.closest('[contenteditable="true"]')===editor):[editor];
  let strayText=false;
  if(value!==""&&draft){
    const walker=document.createTreeWalker(editor,NodeFilter.SHOW_TEXT);
    for(let node=walker.nextNode();node;node=walker.nextNode()){
      const parent=node.parentElement;
      if(parent&&visible(parent)&&normalized(node.data).trim()&&!parent.closest('[data-text="true"]')){
        strayText=true;
        break;
      }
    }
  }
  const textMatches=value===expected.body&&Boolean(leaves?.length)&&!strayText;
  const uploadError=all(document,'[role="alert"],[data-testid="toast"],[data-testid="error-detail"]').some(node=>
    /(?:failed to upload|upload failed|could not upload|media failed|上传.{0,10}失败|无法上传)/i.test(text(node)));
  const images=attachments.length===1?all(attachments[0],'[data-testid="tweetPhoto"] img,img[src^="blob:"],img[src*="pbs.twimg.com/media/"]').filter(img=>owns(img)&&(legacyAttachments.length>0||previewImgs.includes(img))): [];
  const image=images.length===1&&images[0].complete&&images[0].naturalWidth>0&&images[0].naturalHeight>0?images[0]:null;
  // 有序多图预览事实采集:只有本单是 v2 形状(expected.orderedSha)才发生。
  // 节点身份用 DOM expando 键——同一节点跨注入保留,React 换节点即换键,
  // 链断由决策模块裁决,这里不猜测修复。blob 内容按 SHA-256 读字节,
  // 是源字节证据;散列缓存键控在节点+当前 blob 源上——同一节点换源必然
  // 重新取证,旧源的字节证据绝不贴到新内容(同节点互换 blob 的反例)。
  const collectOrderedTiles=async()=>{
    if(!expected.orderedSha)return null;
    // 逐位置采集是异步的:blob 字节读取期间平台可能换源甚至换节点。
    // 参照必须在循环开始前逐位冻结——键、来源、加载态与节点对象本身。
    // 边遍历边读会让「采集起点」随漂移滑动:等读到第二个位置时看到的
    // 已经是替换后的新源,复核对比的基线就不复存在(异步换图反例一)。
    const refs=images.map(node=>{
      if(typeof node.__ymKey!=="string")node.__ymKey=crypto.randomUUID();
      return {node,key:node.__ymKey,src:node.currentSrc||node.src||""};
    });
    const out=[];
    for(const ref of refs){
      const node=ref.node;
      const key=ref.key;
      const src=ref.src;
      const tile={key,src,loaded:Boolean(node.complete&&node.naturalWidth>0&&node.naturalHeight>0),
        aspect:node.naturalWidth>0&&node.naturalHeight>0?node.naturalWidth/node.naturalHeight:null,
        // 分解证词(诊断):loaded 复合条件拆成 complete 与宽高,
        // 「src 出现但 img 未解码」与「根本没给 src」是不同工序的失败。
        img_complete:node.complete===true,img_nw:node.naturalWidth||0,img_nh:node.naturalHeight||0,
        src_kind:null,media_id:null,sha:null};
      if(src.startsWith("blob:")){
        tile.src_kind="blob";
        try{
          // 取证键控在当前 blob 源上,不是节点上:同一节点换源(平台重排
          // 预览、异步管线替换)必须重新读取,旧源的字节证据绝不能贴到
          // 新内容上。blob 凭据内容不可变,同源缓存才是安全的;读取失败
          // 如实空证,不沿用任何旧散列。
          if(node.__ymShaSrc!==src){
            node.__ymSha=null;node.__ymShaSrc=src;
            const bytes=new Uint8Array(await(await fetch(src)).arrayBuffer());
            node.__ymSha=[...new Uint8Array(await crypto.subtle.digest("SHA-256",bytes))]
              .map(b=>b.toString(16).padStart(2,"0")).join("");
          }
          tile.sha=node.__ymSha;
        }catch(e){
          // 读取失败如实空证;但 fetch 错误类型(TypeError 网络拦截/
          // DOMException 被撤回的 URL/其他)本身就是分离 CSP 拦截与
          // blob 提前失效的证据,名字不带敏感信息,可以安全落回执。
          tile.sha=null;
          tile.sha_fetch_error=(e&&e.name)?e.name:"unknown";
        }
      }else{
        const mid=mediaIdOf(node);
        if(mid){tile.src_kind="pbs";tile.media_id=mid;}
      }
      out.push(tile);
    }
    // 批次一致性复核:返回前重新读每个节点的键与当前来源,并确认节点
    // 仍是页面上渲染中的那一批。任何一处漂移都说明这批观察跨越了平台
    // 的异步替换,不是同一瞬间的快照——整批作废返回 null,半个字节也不
    // 交给证据链:把混着新旧来源的局部事实喂给决策模块,会让不存在的
    // 「升级前最后一刻」凭空成立(异步换图反例一)。重试轮会拿到稳定后的
    // 真实状态,正常上传的连续批次不受影响。
    const currentSet=images.length===refs.length&&images.every((n,i)=>n===refs[i].node);
    const coherent=currentSet&&out.every((tile,i)=>{
      const ref=refs[i];
      const node=ref.node;
      return node.__ymKey===tile.key&&(node.currentSrc||node.src||"")===tile.src;
    });
    if(!coherent)return null;
    return out;
  };
  const imageShape=Boolean(image&&expected.media?.width>0&&expected.media?.height>0&&
    Math.abs((image.naturalWidth/image.naturalHeight)/(expected.media.width/expected.media.height)-1)<=0.02);
  const previewSrc=image?.currentSrc||image?.src||null;
  const button=submitButton();
  const submitTarget=()=>{
    button.scrollIntoView({block:"center"});
    const rect=button.getBoundingClientRect();
    const x=rect.x+rect.width/2,y=rect.y+rect.height/2;
    let hit=false;
    if(typeof document.elementFromPoint==="function"){
      const probe=document.elementFromPoint(x,y);
      hit=Boolean(probe&&(probe===button||button.contains(probe)));
    }
    return {click_target:true,x,y,width:rect.width,height:rect.height,hit,
      visible:rect.width>0&&rect.height>0&&visible(button),
      visibility_state:document.visibilityState||null,
      label:String(button.innerText||button.getAttribute("aria-label")||"").replace(/\s+/g," ").trim().slice(0,40)||null};
  };
  const deliverSubmit=()=>{
    if(expected.trusted_click===true)return submitTarget();
    // 点击命中诊断（issue #346）：DOM click 不走坐标，但提交按钮是否
    // 被遮挡/可见/几何实态是「点击落空 vs 提交未生效」判别的一半证据，
    // 点击前原地取证随返回值带出，不改变点击行为本身。
    const target=submitTarget();
    button.click();
    return {clicked:true,x:target.x,y:target.y,width:target.width,height:target.height,
      hit:target.hit,visible:target.visible,visibility_state:target.visibility_state,label:target.label};
  };
  if(readPrepared){
    const removers=controls('button[data-testid="removeMedia"],[role="button"][data-testid="removeMedia"],button[aria-label],[role="button"][aria-label]')
      .filter(node=>node.getAttribute("data-testid")==="removeMedia"||
        (attachments[0]?.contains(node)&&/^(remove( (media|image|photo))?|移除(图片|媒体|照片)?|删除(图片|媒体|照片)|移除(圖片|媒體)|刪除(圖片|媒體))$/i.test(node.getAttribute("aria-label")||"")));
    const remove=removers.length===1&&!removers[0].disabled&&removers[0].getAttribute("aria-disabled")!=="true"?removers[0]:null;
    const diag={...diagnostics,author_matched:Boolean(authorProven),text_matches:textMatches,
      attachment_count:attachments.length,image_count:images.length,displayed_width:image?.naturalWidth||null,
      displayed_height:image?.naturalHeight||null,image_loaded:Boolean(image),image_shape:imageShape,upload_error:uploadError,
      remove_control_count:removers.length,remove_control_available:Boolean(remove)};
    if(!textMatches||!imageShape||uploadError||!previewSrc)return {reason:"prepared_tab_changed",diagnostics:diag};
    if(!remove)return {reason:"attachment_remove_control_unconfirmed",diagnostics:diag};
    if(phase==="observe_prepared")return {reason:"prepared_image_observed",diagnostics:diag,previewSrc};
    if(previewSrc!==expected.previewSrc||proof?.rebindStarted)return {reason:"prepared_tab_changed",diagnostics:diag};
    globalThis.__ymOwnComposer={...proof,account,nonce:expected.nonce,editor,imageSent:false,reused:true,rebindStarted:true,
      ...(fullPage?{pageRoot:root}:{})};
    remove.click();
    return {removedRequested:true};
  }
  if(phase==="prepare_text"){
    if(value!==""||(fullPage?draftContaminated():attachments.length))return {reason:"draft_already_populated"};
    // 无 Draft.js 块结构兜底（12-20 灭绝重建）：光标落到编辑器内容
    // 起点,逐字键入语义不变——空文档起止等价,净增长复验把关。
    if(editor instanceof HTMLTextAreaElement||editor.tagName==="TEXTAREA"){
      if(proof.editor)return {reason:"draft_input_handler_unconfirmed"};
      editor.focus({preventScroll:true});
      editor.setSelectionRange(0,0);
      if(document.activeElement!==editor||editor.selectionStart!==0||editor.selectionEnd!==0)
        return {reason:"text_focus_unconfirmed"};
      proof.editor=editor;
      if(fullPage)proof.pageRoot=root;
      return {focused:true,composerSurface:fullPage?"full_page":"dialog"};
    }
    const leaf=draft?.querySelector('[data-text="true"]')||draft?.querySelector('[data-block="true"]')||(!draft?editor:null);
    if(!leaf||proof.editor)return {reason:"draft_input_handler_unconfirmed"};
    editor.focus({preventScroll:true});
    const range=document.createRange();range.selectNodeContents(leaf);range.collapse(true);
    const selected=document.getSelection();selected.removeAllRanges();selected.addRange(range);
    if(document.activeElement!==editor||!selected.isCollapsed||!editor.contains(selected.anchorNode))
      return {reason:"text_focus_unconfirmed"};
    proof.editor=editor;
    if(fullPage)proof.pageRoot=root;
    // 输入本身由服务工作者逐字进行:每一字是真实键盘事件
    // (Input.dispatchKeyEvent / Input.insertText,与旧系统 Playwright
    // keyboard.type 同一管线),每字之间由页外校验净增长。
    return {focused:true,composerSurface:fullPage?"full_page":"dialog"};
  }
  if(!rebindFilled&&proof.editor&&proof.editor!==editor)return {reason:"editor_changed_after_text_input"};
  if(phase==="upload"){
    if(proof.editor!==editor||!textMatches)return {reason:"text_changed_before_upload"};
    // 有序多图:一次有序绑定动作。全部审定原图按位置顺序装进同一个
    // DataTransfer,一次赋给 file input——这与旧系统 file input 一次多选
    // 是同一个平台动作;逐位复读 input.files 核对 SHA/尺寸/位置,任何
    // 一位不符即未绑定,绝不派发 change。
    if(Array.isArray(expected.orderedMedia)){
      if(proof.orderedSent||attachments.length||uploadError)return {reason:"image_target_already_used"};
      const fields2=[...root.querySelectorAll('input[type="file"][accept*="image"],input[type="file"][data-testid="fileInput"]')].filter(owns);
      if(fields2.length!==1||fields2[0].disabled||fields2[0].files.length)return {reason:"image_field_unconfirmed"};
      const field=fields2[0];
      const transfer=new DataTransfer();
      const extOf=mime=>({"image/png":"png","image/jpeg":"jpg","image/webp":"webp"})[mime];
      for(const item of expected.orderedMedia){
        if(typeof item.base64!=="string"||!extOf(item.mime))return {reason:"ordered_media_payload_unconfirmed"};
        transfer.items.add(new File([Uint8Array.from(atob(item.base64),c=>c.charCodeAt(0))],
          item.sha+"."+extOf(item.mime),{type:item.mime}));
      }
      field.files=transfer.files;
      const assigned=field.files;
      if(assigned.length!==expected.orderedMedia.length)return {reason:"original_files_not_bound"};
      const boundFiles=[];
      for(let i=0;i<expected.orderedMedia.length;i++){
        const file=assigned[i],want=expected.orderedMedia[i];
        if(!file||file.size!==want.bytes_len||file.type!==want.mime)return {reason:"original_files_not_bound"};
        const hex=[...new Uint8Array(await crypto.subtle.digest("SHA-256",await file.arrayBuffer()))]
          .map(b=>b.toString(16).padStart(2,"0")).join("");
        if(hex!==want.sha)return {reason:"original_files_not_bound"};
        boundFiles.push({position:i+1,sha256:hex});
      }
      if(!field.isConnected||field.files!==assigned||!editor.isConnected||
        readDraftText()!==expected.body||attachments.length)
        return {reason:"original_file_or_editor_changed"};
      proof.orderedSent=true;
      proof.orderedBoundSha=boundFiles.map(f=>f.sha256);
      field.dispatchEvent(new Event("change",{bubbles:true}));
      // 注入后即时采样(诊断):input.files 是否保持、每项 name/size/type、
      // 采样时间。派发后 input 被平台清空(React 换节点/重置)是「派发
      // 未生效」与「派发后管道丢弃」的分界线之一。
      const retained=field.files?[...field.files].map(f=>({name:(f.name||"").slice(-20),size:f.size,type:f.type})):null;
      return {imageSent:true,bound_files:boundFiles,
        injected_files:{count:assigned.length,retained_count:field.files?field.files.length:0,retained}};
    }
    if(!expected.media||proof.imageSent||attachments.length||uploadError)return {reason:"image_target_already_used"};
    const fields=[...root.querySelectorAll('input[type="file"][accept*="image"],input[type="file"][data-testid="fileInput"]')].filter(owns);
    if(fields.length!==1||fields[0].disabled||fields[0].files.length)return {reason:"image_field_unconfirmed"};
    const bytes=Uint8Array.from(atob(expected.media.base64),c=>c.charCodeAt(0));
    const ext={ "image/png":"png","image/jpeg":"jpg","image/webp":"webp" }[expected.media.mime];
    const transfer=new DataTransfer();
    const field=fields[0];
    transfer.items.add(new File([bytes],expected.media.sha+"."+ext,{type:expected.media.mime}));
    field.files=transfer.files;
    const assigned=field.files;
    const file=assigned.length===1?assigned[0]:null;
    if(!file||file.size!==bytes.length||file.type!==expected.media.mime)return {reason:"original_file_not_bound"};
    const fingerprint=[...new Uint8Array(await crypto.subtle.digest("SHA-256",await file.arrayBuffer()))]
      .map(b=>b.toString(16).padStart(2,"0")).join("");
    if(fingerprint!==expected.media.sha||!field.isConnected||field.files!==assigned||!editor.isConnected||
      readDraftText()!==expected.body||attachments.length)
      return {reason:"original_file_or_editor_changed"};
    proof.imageSent=true;
    proof.uploadedSha=fingerprint;
    field.dispatchEvent(new Event("change",{bubbles:true}));
    return {imageSent:true};
  }
  const orderedTiles=expected.orderedSha?await collectOrderedTiles():null;
  const orderedOk=expected.orderedSha?Boolean(proof?.orderedSent&&
     orderedTiles&&orderedTiles.length===expected.orderedSha.length&&
     orderedTiles.every(tile=>tile.loaded&&(tile.src_kind==="blob"||tile.src_kind==="pbs"))):null;
  const submitUsable=button&&!button.disabled&&button.getAttribute("aria-disabled")!=="true"&&(!fullPage||reachable(button));
  const ready=proof?.editor===editor&&textMatches&&!uploadError&&
     Boolean(expected.orderedSha?orderedOk:
       expected.media?proof.imageSent&&proof.uploadedSha===expected.media.sha&&imageShape:attachments.length===0&&(!fullPage||!draftContaminated()))&&submitUsable;
  if(rebindFilled){
    const sameProof=Boolean(proof&&proof.nonce===expected.nonce&&proof.account===expected.account);
    const mediaProof=expected.rebind_media_proof&&typeof expected.rebind_media_proof==="object"?expected.rebind_media_proof:{};
    let mediaOk=false,mediaProofKind=null;
    const mediaFacts={};
    if(expected.orderedSha){
      const idsByPosition=Array.isArray(mediaProof.ordered_media_ids)?mediaProof.ordered_media_ids:[];
      const tileProofs=(orderedTiles||[]).map((tile,i)=>{
        const exactBlob=tile.src_kind==="blob"&&tile.sha===expected.orderedSha[i];
        const sessionPbs=tile.src_kind==="pbs"&&Array.isArray(idsByPosition[i])&&idsByPosition[i].includes(tile.media_id);
        const sameDocumentUpload=sameProof&&proof.orderedSent===true;
        return exactBlob?"blob_sha":sessionPbs?"upload_session_media_id":sameDocumentUpload?"same_document_upload":null;
      });
      mediaOk=Boolean(orderedTiles&&orderedTiles.length===expected.orderedSha.length&&
        orderedTiles.every(tile=>tile.loaded&&(tile.src_kind==="blob"||tile.src_kind==="pbs"))&&
        tileProofs.every(kind=>kind!==null));
      mediaProofKind=mediaOk?[...new Set(tileProofs)].join("+"):null;
      mediaFacts.ordered_tile_proofs=tileProofs;
    }else if(expected.media){
      const preview=image?.currentSrc||image?.src||"";
      let blobSha=null,blobShaError=null;
      if(preview.startsWith("blob:")){
        try{
          const bytes=new Uint8Array(await(await fetch(preview)).arrayBuffer());
          blobSha=[...new Uint8Array(await crypto.subtle.digest("SHA-256",bytes))]
            .map(b=>b.toString(16).padStart(2,"0")).join("");
        }catch(error){blobShaError=String(error?.name||"error");}
      }
      const mediaId=image?mediaIdOf(image):null;
      const singleIds=Array.isArray(mediaProof.single_media_ids)?mediaProof.single_media_ids:[];
      const exactBlob=Boolean(blobSha&&blobSha===expected.media.sha);
      const sessionPbs=Boolean(mediaId&&singleIds.includes(mediaId));
      const sameDocumentUpload=sameProof&&proof.imageSent===true&&proof.uploadedSha===expected.media.sha;
      mediaOk=Boolean(imageShape&&(exactBlob||sessionPbs||sameDocumentUpload));
      mediaProofKind=exactBlob?"blob_sha":sessionPbs?"upload_session_media_id":sameDocumentUpload?"same_document_upload":null;
      mediaFacts.single_media={src_kind:preview.startsWith("blob:")?"blob":mediaId?"pbs":null,
        sha_match:exactBlob,media_id:mediaId,upload_session_match:sessionPbs,
        same_document_upload:Boolean(sameDocumentUpload),blob_sha_error:blobShaError};
    }else{
      mediaOk=attachments.length===0&&(!fullPage||!draftContaminated());
      mediaProofKind=mediaOk?"text_only":null;
    }
    const surfaceContinuity=!sameProof||Boolean(proof.pageRoot)===fullPage;
    const rebindChecks={author:Boolean(authorProven),body_exact:textMatches,submit_control:Boolean(submitUsable),
      media:mediaOk,upload_error:!uploadError,same_document_proof:sameProof,surface_continuity:surfaceContinuity};
    if(!(rebindChecks.author&&rebindChecks.body_exact&&rebindChecks.submit_control&&rebindChecks.media&&
         rebindChecks.upload_error&&rebindChecks.surface_continuity))
      return {reason:"filled_composer_rebind_unconfirmed",diagnostics:{...diagnostics,rebind_checks:rebindChecks,media_facts:mediaFacts}};
    const nextProof={...(sameProof?proof:{}),nonce:expected.nonce,account:expected.account,
      editor,handoffEditor:editor,handoffRoot:root,reboundValidated:true,reboundMediaProof:mediaProofKind,
      ...(authorDisplayName?{displayName:authorDisplayName}:{}),...(authorPortrait?{portrait:authorPortrait}:{}),
      ...(expected.orderedSha?{orderedSent:true}:expected.media?{imageSent:true,uploadedSha:expected.media.sha}:{})};
    if(fullPage)nextProof.pageRoot=root;
    else delete nextProof.pageRoot;
    globalThis.__ymOwnComposer=nextProof;
    return {editor:true,rebound:true,rebound_kind:sameProof?"same_document_rerender":"document_rebind",
      diagnostics:{...diagnostics,rebind_checks:rebindChecks,media_facts:mediaFacts}};
  }
  if(phase==="act"){
    if(!Number.isFinite(expected.windowEnd)||Date.now()>=expected.windowEnd)
      return {reason:"window_elapsed_before_click"};
    // 有图稿核对预览未在提交意图后改变;纯文字稿没有预览可核,以 ready 的
    // 零附件与正文一致为准。有序多图按位置对比提交意图那一刻的快照——
    // 节点键与渲染源逐位一致(blob 内容不可变,键不变即字节不变;pbs 源
    // 携带稳定媒体 ID),任何位置换节点、重排或换源都视为已变,不点击。
    if(Array.isArray(expected.orderedSnapshot)){
      const nowTiles=orderedTiles||[];
      const same=nowTiles.length===expected.orderedSnapshot.length&&
        expected.orderedSnapshot.every((snap,i)=>nowTiles[i]&&nowTiles[i].key===snap.key&&nowTiles[i].src===snap.src);
      if(!ready||!same)return {reason:"composer_changed_after_intent"};
      return deliverSubmit();
    }
    if(!ready||(expected.media&&(!expected.previewSrc||expected.previewSrc!==(image?.currentSrc||image?.src))))
      return {reason:"composer_changed_after_intent"};
    return deliverSubmit();
  }
  return {account,accountBinding:proof?.reused?"retained_owned_prepared_tab":"same_document_home_to_composer",
    body:value,ready:Boolean(ready),editor:true,
    textMatches:proof.editor===editor&&textMatches,unexpectedTextNodes:strayText,
    imageReady:imageShape,attachmentCount:attachments.length,uploadError,
    image_count:images.length,
    image_loaded:expected.orderedSha?images.length>0&&images.every(img=>img.complete&&img.naturalWidth>0&&img.naturalHeight>0):Boolean(image),
    uploadedSha:proof?.uploadedSha||null,imageWidth:image?.naturalWidth||null,imageHeight:image?.naturalHeight||null,
    previewSrc:image?.currentSrc||image?.src||null,
    // 有序多图失败取证(只观察不加行为):容器与图片节点计数、注入输入的
    // 文件保持数、页内告警原文。瓷砖不渲染时,这几项是区分「上传派发
    // 根本没发生」「派发后输入被平台清空」「图片节点存在但加载失败」
    // 三类的唯一过程证据;瓷砖正常时为空壳字段,不影响既有取证形状。
    ...(expected.orderedSha?{orderedDiag:{
      containers:attachments.length,
      tileImages:images.length,
      inputFiles:[...root.querySelectorAll('input[type="file"][accept*="image"],input[type="file"][data-testid="fileInput"]')].filter(owns).map(f=>f.files?f.files.length:0),
      inputCount:[...root.querySelectorAll('input[type="file"][accept*="image"],input[type="file"][data-testid="fileInput"]')].filter(owns).length,
      alertText:(all(document,'[role="alert"]').map(n=>text(n)).filter(Boolean).join("|")||"").slice(0,160),
    }}:{}),
    ...(orderedTiles?{orderedTiles,orderedReady:orderedOk}:{})};
  }catch(error){
    return {reason:"page_script_exception",exception:{
      phase,name:String(error?.name||"Error").slice(0,80),message:String(error?.message||error).slice(0,220)
    }};
  }
}

const bytesOf=value=>Uint8Array.from(atob(value),c=>c.charCodeAt(0));
const sha256=async bytes=>[...new Uint8Array(await crypto.subtle.digest("SHA-256",bytes))]
  .map(b=>b.toString(16).padStart(2,"0")).join("");
// 有序多图取件:按冻结包 images[] 的顺序逐张取原件、核 SHA 与类型、
// 读固有尺寸。任何一张不符即整单拒绝,绝不只取第一张或跳过。
async function sourceMediaList(send,pack){
  if(!Array.isArray(pack.images)||pack.images.length<2)return null;
  const list=[];
  for(const img of pack.images){
    if(!Number.isSafeInteger(img.position)||img.position!==list.length+1||typeof img.href!=="string")
      throw Error("有序审定图位置或取件路径不符");
    const original=await send({action:"media",path:img.href});
    const bytes=bytesOf(original.base64);
    const sha=await sha256(bytes);
    if(sha!==img.id||original.mime!==img.mime)throw Error("有序审定原图指纹或类型不符");
    const bmp=await createImageBitmap(new Blob([bytes],{type:original.mime}),{imageOrientation:"from-image"});
    // MD5 是上传会话绑定的内容键:FINALIZE 的 original_md5 按【源文件字节】
    // 计算,与 SHA-256 指纹一起在这里一次算定,绑定环节不再接触字节。
    try{list.push({position:img.position,sha,mime:original.mime,base64:original.base64,
      md5:YangmaoUploadBind.md5hex(bytes),
      bytes_len:bytes.length,width:bmp.width,height:bmp.height});}
    finally{bmp.close();}
  }
  return list;
}
async function sourceMedia(send,pack){
  if(!pack.media?.id)return null;
  const original=await send({action:"media",path:pack.media.href});
  const bytes=bytesOf(original.base64);
  const sha=await sha256(bytes);
  if(sha!==pack.media.id||original.mime!==pack.media.mime)throw Error("审定原图指纹或类型不符");
  const image=await createImageBitmap(new Blob([bytes],{type:original.mime}),{imageOrientation:"from-image"});
  try{return {sha,base64:original.base64,mime:original.mime,width:image.width,height:image.height,
    md5:YangmaoUploadBind.md5hex(bytes),bytes_len:bytes.length};}
  finally{image.close();}
}

// pickWindow locates the execution context. The workbench window is preferred
// so the operator sees business tabs beside it; an autonomous (page-closed) run
// falls back to the last focused normal window. Only create a window when a fresh tab is actually needed.
async function pickWindow(workbench){
  if(workbench){
    try{
      const own=await chrome.tabs.get(workbench.id);
      if(!own.incognito)return own.windowId;
    }catch{}
  }
  try{
    const last=await chrome.windows.getLastFocused({windowTypes:["normal"]});
    if(last&&!last.incognito){
      // 单实例多窗口制(站长 12-06 定案):扫描线有自己的专属窗口,
      // 锚点标签 URL 带 #ym-growth-reader- 标记。发布撰写器绝不
      // 开进扫描窗——否则扫描激活自家样本标签就会打断正在打字的
      // 撰写器(12-06 job 93 车祸实证)。扫描窗可见但不抢焦点,
      // 两车道物理分窗后 tab.active 按窗口各算各的,互不相干。
      const laneTabs=await chrome.tabs.query({windowId:last.id}).catch(()=>[]);
      // 12-21 车道分窗补齐：#ym-lane-* 是 follow/unfollow 关系车道专属窗，
      // 与 #ym-growth-reader- 同级——发布撰写器同样绝不进关系车道窗，
      // 否则撰写 tab 激活会把关系车道 tab 压后台重演同窗互饿。
      const isLaneWindow=(list)=>(list||[]).some(t=>
        typeof t?.url==="string"&&(t.url.includes("/reader-blank#ym-growth-reader-")||t.url.includes("/reader-blank#ym-lane-")));
      const isScanLane=isLaneWindow(laneTabs);
      if(!isScanLane)return last.id;
      // 落在扫描窗时改选任一非扫描的普通窗口(优先有前台活动的);
      // No normal window means no launch.
      const allWins=await chrome.windows.getAll({windowTypes:["normal"]}).catch(()=>[]);
      for(const w of allWins||[]){
        if(w.incognito||w.id===last.id)continue;
        const ts=await chrome.tabs.query({windowId:w.id}).catch(()=>[]);
        if(!isLaneWindow(ts))
          return w.id;
      }
      // A single managed Chrome instance can legitimately have only the
      // collection window.  Publish work still needs an isolated window in
      // that same instance; refusing the job here made the posting lane
      // silently stop while the extension heartbeat stayed healthy.
      const created=await chrome.windows.create({url:"about:blank",focused:false,state:"minimized"}).catch(()=>null);
      if(created&&!created.incognito&&Number.isSafeInteger(created.id))return created.id;
      return null;
    }
  }catch{}
  return null;
}

// ─── 真实键盘输入(移植自 pyaireader x_interaction.py::_human_type 的行为,
// 管线改用 Playwright 在 Chrome 上的同一条:CDP Input.dispatchKeyEvent
// 送 ASCII 键,Input.insertText 送非 ASCII 字符)────────────────────────
// 旧系统从未用过 DOM execCommand;0.2.0 的 insertText 捷径在 Draft.js 里
// 造成前缀反复重插(实测 18 字正文叠写成数千字),已废弃。
const ASCII_KEYS=(()=>{
  const keys={};
  const put=(ch,key,code,keyCode,shift)=>keys[ch]={key,code,windowsVirtualKeyCode:keyCode,nativeVirtualKeyCode:keyCode,shift:shift?8:0};
  for(const ch of "abcdefghijklmnopqrstuvwxyz")put(ch,ch,"Key"+ch.toUpperCase(),ch.toUpperCase().charCodeAt(0),false);
  for(const ch of "ABCDEFGHIJKLMNOPQRSTUVWXYZ")put(ch,ch,"Key"+ch,ch.charCodeAt(0),true);
  const digits="0123456789";
  const shifted=")!@#$%^&*(";
  for(let i=0;i<10;i++){
    put(digits[i],digits[i],"Digit"+digits[i],48+i,false);
    put(shifted[i],shifted[i],"Digit"+digits[i],48+i,true);
  }
  put(" "," ","Space",32,false);
  const basePunct={"-":["Minus",189],"=":["Equal",187],",":["Comma",188],".":["Period",190],"/":["Slash",191],
    ";":["Semicolon",186],"'":["Quote",222],"\\":["Backslash",220],"[":["BracketLeft",219],"]":["BracketRight",221],"`":["Backquote",192]};
  const shiftPunct={"_":"-", "+":"=", "<":",", ">":".", "?":"/", ":":";", '"':"'", "|":"\\", "{":"[", "}":"]", "~":"`"};
  for(const [ch,[code,vk]] of Object.entries(basePunct))put(ch,ch,code,vk,false);
  for(const [ch,base] of Object.entries(shiftPunct)){const [code,vk]=basePunct[base];put(ch,ch,code,vk,true);}
  return keys;
})();
const SPECIAL_KEYS={
  "Backspace":{key:"Backspace",code:"Backspace",windowsVirtualKeyCode:8,nativeVirtualKeyCode:8},
  "Enter":{key:"Enter",code:"Enter",windowsVirtualKeyCode:13,nativeVirtualKeyCode:13,text:"\r"},
};

async function debuggerCommand(tabId,method,params){
  return await chrome.debugger.sendCommand({tabId},method,params);
}

// ===== chrome.debugger 单会话仲裁器(2026-12-10 CTO 方案四裁定) =====
// 机理:chrome.debugger 的会话归属是每扩展每标签一个,不是每调用方
// 一个。同一扩展内 sendCommand 不要求调用代码自己是 attach 者——
// capture 挂上会话之后,输入通道的 Input.dispatchKeyEvent/insertText
// 本来就能直接在这条会话上跑。输入与取证从来不是天然互斥,互斥是
// 「两处各自裸 attach/裸 detach」的实现形状造出来的(2026-12-10
// job140/132/133 input_debugger_unavailable 三连死实证)。修法:所有权
// 记账——attach/detach 各只发生一次,计数归零才真 detach,任何一方
// 收场不误杀另一方。全文件除本模块内部不得再出现裸 attach/detach。
const debuggerSessions=(()=>{
  const sessions=new Map();
  // 并发纪律:每标签一条串行队列——acquire 的 await attach
  // 与 release 的 await detach 都是让度点,同 tick 双方进场会在
  // 查表与记账之间互相踩过(第二方看不到尚未落账的
  // 会话而重复 attach 报 already attached、或 detach 后计数被复活的
  // acquire 续在死会话上)。串行化把「查表→动作→记账」
  // 锁成原子段,这是所有权记账精确性的承重前提。
  const tails=new Map();
  const run=(tabId,work)=>{
    const prev=tails.get(tabId)||Promise.resolve();
    const cur=prev.then(work,work);
    tails.set(tabId,cur.catch(()=>{}));
    return cur;
  };
  return {
    acquire(tabId,owner){
      return run(tabId,async()=>{
        let s=sessions.get(tabId);
        if(!s){
          s={owners:new Map()};
          // attach 抛错即无会话:不记账不残留,调用方按原错误硬停。
          await chrome.debugger.attach({tabId},"1.3");
          sessions.set(tabId,s);
        }
        s.owners.set(owner,(s.owners.get(owner)||0)+1);
        return true;
      });
    },
    release(tabId,owner){
      return run(tabId,async()=>{
        const s=sessions.get(tabId);
        if(!s)return false;
        const n=s.owners.get(owner)||0;
        if(n<=0)return false;
        if(n===1)s.owners.delete(owner);
        else s.owners.set(owner,n-1);
        if(s.owners.size===0){
          sessions.delete(tabId);
          try{await chrome.debugger.detach({tabId});}catch{}
        }
        return true;
      });
    },
    attached(tabId){return sessions.has(tabId);},
    // 审计形状:回执可逐字核对谁在持会话,owners 逐字登记调用方名。
    snapshot(){
      const out={};
      for(const[tabId,s]of sessions)
        out[tabId]=[...s.owners.entries()].map(([o,n])=>n>1?o+"x"+n:o);
      return out;
    }
  };
})();

// ===== 有序多图上传网络取证(2026-12-05 新链核心) =====
// 替代已死的节点连续性链:实测 X 预览瓷砖永远不升级 pbs 媒体 ID,
// 唯一可证明字节↔媒体 ID 绑定的通道是上传协议本身——FINALIZE 请求
// URL 的 original_md5 就是源文件字节的 MD5。取证用 chrome.debugger
// 的 Network 域,作用域限本单业务标签:
//   - 上传会话:INIT/APPEND/FINALIZE 的 URL 逐条记录,APPEND 的
//     postData 不取(几 MB 二进制,无证据价值——绑定靠 md5 不靠内容重读)。
//   - 帖子 JSON:CreateTweet 响应与 TweetDetail 响应的 body 记录
//     requestId,落账前惰性提取;CreateTweet 的请求体只作诊断留底。
// 取证失败只意味着没有证据,绝不降级放行:绑定不齐的单按既有的
// 失败关闭语义如实停在未提交。
function createUploadCapture(){
  // 参数上限集中在此,改节奏只动这一处——观察窗口取轮询节拍,
  // 响应体上限只覆盖 GraphQL JSON(媒体二进制绝不进 body 提取)。
  const CFG={
    response_body_bytes:2*1024*1024,   // TweetDetail/CreateTweet JSON 实测远小于此
    upload_url_re:/^https:\/\/upload\.x\.com\/i\/media\/upload\.json\?/,
    graphql_re:/^https:\/\/(?:x\.com|api\.x\.com|twitter\.com)\/i\/api\/graphql\//,
  };
  const state={tabId:null,attached:false,enabled:false,requests:[],
    bodies:new Map(),bodyRequests:new Set(),createTweetPosts:[],firstInitAt:null,responses:[],
    // mutation 取证(r26):graphqlEvents 按 requestId 记全状态与失败码,
    // collectedBodies 缓存提取结果——同一 requestId 只提取一次的既有
    // 语义不变,缓存使 mutationEvidence() 可以复用 postverify 已读的体。
    // 全谱 tails(debugw75v3 仪器增强,CTO msg_374493164a15 裁定):凡
    // graphql_re 命中的 URL 不论 op 名是否白名单一律记录尾段——只录
    // 白名单时「零流量」与「流量全是陌生 op」不可区分,这是取证层
    // 「看不见」与「没发生」结构性混淆的根源。上限 40 条超出计数。
    graphqlEvents:new Map(),collectedBodies:new Map(),
    graphqlTails:[],graphqlTailsTruncated:0,graphqlTailById:new Map()};
  const onEvent=(source,method,params)=>{
    if(!state.enabled||source.tabId!==state.tabId)return;
    if(method==="Network.requestWillBeSent"){
      const url=params?.request?.url||"";
      if(CFG.upload_url_re.test(url)){
        // 阶段时间戳(诊断):command 与时间从 URL 直接解析,不采请求体。
        // first_init_at 是「上传管道是否醒来过」的判决性字段。
        let command=null;
        try{command=new URL(url).searchParams.get("command");}catch{}
        // 表单参数双通道取证(Issue #256 第二迭代):X 客户端的 FINALIZE
        // 参数可能落在 POST 表单而非 URL——12-30 段2实机取证 FINALIZE
        // 全 2xx 但 URL 零 original_md5。INIT/FINALIZE/STATUS 表单极小,
        // 8KB 截断录制;APPEND 是媒体二进制分块,永不进取证。
        let postData=null;
        if(command!=="APPEND"&&typeof params.request?.postData==="string"&&params.request.postData.length<=8192)
          postData=params.request.postData;
        state.requests.push({kind:"upload",url,requestId:params.requestId,
          command,postData,type:params.type||"",wallTime:params.wallTime||0,at:Date.now()});
        if(command==="INIT"&&state.firstInitAt===null)state.firstInitAt=Date.now();
        // 慢的取证(站长要求区分「慢」与「没发」):FINALIZE 按 media_id
        // 记录到达时间,与首个 INIT 的差值就是上传管道的真实耗时跨度。
        // FINALIZE 的 URL 与响应(2xx)都带 media_id;请求 URL 必然带,
        // 这里只记 URL 侧,不触碰响应体。
        if(command==="FINALIZE"){
          if(!state.finalizeEvents)state.finalizeEvents=[];
          if(state.finalizeEvents.length<16){
            let mediaId=null;
            try{mediaId=new URL(url).searchParams.get("media_id");}catch{}
            state.finalizeEvents.push({media_id:mediaId,at:Date.now()});
          }
        }
      }else if(CFG.graphql_re.test(url)&&/(CreateNoteTweet|CreateTweet|TweetDetail|TweetResultByRestId)/.test(url)){
        state.requests.push({kind:"graphql",url,requestId:params.requestId,
          type:params.type||"",wallTime:params.wallTime||0});
        // mutation 取证:op 名与请求时刻此刻落位——loadingFailed 形态没有
        // responseReceived,op/url 只能从请求侧取,补记是判决链的完整前提。
        const op=(url.match(/\/(CreateNoteTweet|CreateTweet|TweetDetail|TweetResultByRestId)(?:[?/]|$)/)||[])[1]||null;
        state.graphqlEvents.set(params.requestId,{op,url:url.slice(0,200),at:Date.now(),
          status:null,error_code:null});
        if(/Create(?:Note)?Tweet/.test(url)&&typeof params.request?.postData==="string")
          state.createTweetPosts.push({requestId:params.requestId,post:params.request.postData.slice(0,8192)});
      }
      // 全谱 tails(v3):graphql 域内任何 op 都记录尾段,白名单内外同权。
      // 只剥路径两段(queryId/opName),查询参数一律丢弃不取证。
      if(CFG.graphql_re.test(url)){
        try{
          const segments=new URL(url).pathname.replace(/^\/+|\/+$/g,"").split("/");
          const gi=segments.indexOf("graphql");
          const tail={query_id:segments[gi+1]||null,op_name:segments[gi+2]||null,
            request_id:params.requestId,type:params.type||"",at:Date.now(),
            status:null,error_code:null};
          state.graphqlTailById.set(params.requestId,tail);
          // 反淘汰硬化(v4,CTO msg_55b257587d11 裁定):写类 op(Create/Update/Delete
          // 前缀)是判决链的承重证据,永不因 40 格上限被挤掉;挤满时优先淘汰
          // 队首的非写类读侧条目,读侧全写类时(极端)才计入截断。
          const isWriteOp=/^(Create|Update|Delete)/.test(tail.op_name||"");
          if(state.graphqlTails.length<40)state.graphqlTails.push(tail);
          else if(isWriteOp){
            const idx=state.graphqlTails.findIndex(t=>!/^(Create|Update|Delete)/.test(t.op_name||""));
            if(idx>=0){state.graphqlTails.splice(idx,1);state.graphqlTails.push(tail);state.graphqlTailsTruncated++;}
            else state.graphqlTailsTruncated++;
          }else state.graphqlTailsTruncated++;
        }catch{}
      }
    }else if(method==="Network.responseReceived"){
      const url=params?.response?.url||"";
      const tailHit=state.graphqlTailById.get(params.requestId);
      if(tailHit)tailHit.status=params?.response?.status??null;
      if(CFG.graphql_re.test(url)&&/(CreateNoteTweet|CreateTweet|TweetDetail|TweetResultByRestId)/.test(url)){
        // mutation 取证(r26):非 200 响应同样进 body 提取名单——服务端
        // 拒绝(429/403/5xx)的响应体正是「服务端拒绝且有回执」的证据,
        // 只录 200 会把三态判决的第三态变成不可证。
        state.bodyRequests.add(params.requestId);
        const ge=state.graphqlEvents.get(params.requestId);
        if(ge)ge.status=params.response.status;
      }
      // 上传响应状态逐条留底(诊断):上传管道是否活着、X 是否回了
      // 非 2xx,只凭请求列表看不出来。条数与请求同量级,无体积问题。
      if(CFG.upload_url_re.test(url)){
        if(!state.responses)state.responses=[];
        state.responses.push({kind:"upload",url:url.slice(0,240),status:params.response.status,requestId:params.requestId});
        // 上传响应体进提取名单(第二迭代):upload.json 全命令的响应都是
        // 小 JSON——INIT 响应的 media_id_string 是缝链证据,FINALIZE 响应的
        // processing_info 是异步处理裁决前提,2MB 体积闸远覆盖实际体量。
        state.bodyRequests.add(params.requestId);
      }
    }else if(method==="Network.loadingFinished"){
      if(state.bodyRequests.has(params.requestId)){
        state.bodies.set(params.requestId,{pending:true});
        // eager 提取(v5,CTO msg_170ffe73b82d 裁定):CDP 资源句柄只在内存驻留
        // 窗口内有效,finish 结案时惰性读取在生产节奏必撞 eviction(job137
        // 实证 No resource with given identifier found)。loadingFinished 即刻
        // 提取并缓存,mutationEvidence() 导出只读缓存不重取;失败/超时按
        // 原语义落 error 字段。fire-and-forget 不阻塞事件回调,5s 预算闸与
        // collectBodies 逐请求闸同形同构。
        if(!state.collectedBodies.has(params.requestId)){
          const rid=params.requestId;
          // 在飞 promise 落账:collectBodies/mutationEvidence 导出时必须等它
          // 收尾而不是并发重取——重取既浪费也违反「每 requestId 只试一次」
          // 缓存语义,eager 的全部意义就是这个缓存命中率。
          if(!state.eagerPending)state.eagerPending=new Map();
          const task=(async()=>{
            let entry;
            try{
              const body=await Promise.race([
                chrome.debugger.sendCommand({tabId:state.tabId},"Network.getResponseBody",{requestId:rid}),
                new Promise((_,rej)=>setTimeout(()=>rej(new Error("getResponseBody_timeout_5s")),5000))]);
              if(typeof body?.body==="string"&&body.body.length<=CFG.response_body_bytes)
                entry={requestId:rid,body:body.body,base64:body.base64Encoded===true};
              else entry={requestId:rid,error:typeof body?.body==="string"?"body_too_large":"body_missing"};
            }catch(error){
              entry={requestId:rid,error:String(error?.message||error).slice(0,120)};
            }
            // eager 只填空缺,若 collectBodies 已在别处先行落地则尊重先至缓存。
            if(!state.collectedBodies.has(rid))state.collectedBodies.set(rid,entry);
            return entry;
          })();
          state.eagerPending.set(rid,task);
          task.catch(()=>{}).finally(()=>{if(state.eagerPending.get(rid)===task)state.eagerPending.delete(rid);});
        }
      }
    }else if(method==="Network.loadingFailed"){
      // 失败没有可用 body,不提取(与既有注释语义一致,此前两处合并
      // 分支挂了提取标记但永远读不到,现拆开后行为对齐注释);错误码
      // 逐字落账——net::ERR_* 是「客户端未完成请求」的判决字段。
      const ge=state.graphqlEvents.get(params.requestId);
      if(ge)ge.error_code=(params.errorText||"unknown").slice(0,160);
      const tailFail=state.graphqlTailById.get(params.requestId);
      if(tailFail)tailFail.error_code=(params.errorText||"unknown").slice(0,120);
    }
  };
  return {
    get attached(){return state.attached;},
    async attach(tabId){
      state.tabId=tabId;
      // 会话经仲裁器共享:输入通道可能已在持,attach 最多发生一次。
      // Network.enable 失败即取证残废,连会话一并归还按失败上报,
      // 绝不留下「会话在而监听废」的半截形态。
      let owned=false;
      try{
        await debuggerSessions.acquire(tabId,"capture");
        owned=true;
        chrome.debugger.onEvent.addListener(onEvent);
        state.listenerOn=true;
        await chrome.debugger.sendCommand({tabId},"Network.enable",{});
        state.attached=true;
        state.enabled=true;
      }catch(error){
        if(state.listenerOn){chrome.debugger.onEvent.removeListener(onEvent);state.listenerOn=false;}
        if(owned)await debuggerSessions.release(tabId,"capture");
        state.attached=false;state.enabled=false;
        throw error;
      }
    },
    async detach(){
      state.enabled=false;
      if(state.listenerOn){chrome.debugger.onEvent.removeListener(onEvent);state.listenerOn=false;}
      if(state.attached){
        // 只归还自己那份所有权:输入或其他持有人在场时会话存活,
        // 计数归零才由仲裁器真 detach 一次。
        try{await debuggerSessions.release(state.tabId,"capture");}catch{}
        state.attached=false;
      }
    },
    // 上传会话证据:全部观察到的 upload.x.com 请求 URL(去重在
    // upload-bind 的 collectUploadSessions 里按内容做,这里原样上交)。
    uploadRequests(){
      return state.requests.filter(r=>r.kind==="upload").map(r=>({url:r.url,type:r.type}));
    },
    // 上传链路证据(第二迭代):逐请求缝合 URL/postData/响应状态/响应体,
    // 供 upload-bind.collectUploadChains 归并。eager 在飞的提取先等收尾
    // (同 collectBodies 缓存语义),体超 4KB 截断——upload.json 响应实测
    // 都在数百字节,截断只防异常。APPEND 二进制分块永不进此表。
    async uploadEvidence(){
      const uploads=state.requests.filter(r=>r.kind==="upload");
      const ids=uploads.map(r=>r.requestId);
      if(state.eagerPending){
        for(const rid of ids){
          if(state.eagerPending.has(rid)&&!state.collectedBodies.has(rid)){
            try{await state.eagerPending.get(rid);}catch{}
          }
        }
      }
      const statusById=new Map();
      for(const s of state.responses||[]){
        if(s.kind==="upload")statusById.set(s.requestId,s.status);
      }
      return uploads.map(r=>{
        const collected=state.collectedBodies.get(r.requestId);
        let responseBody=null;
        if(collected&&typeof collected.body==="string")
          responseBody=collected.body.length<=4096?collected.body:collected.body.slice(0,4096);
        return {url:r.url,command:r.command||null,postData:r.postData||null,
          at:r.at||0,responseStatus:statusById.get(r.requestId)??null,
          responseBody,
          bodyError:collected&&collected.error?String(collected.error).slice(0,80):null};
      });
    },
    // 过程诊断:按 command 统计观察到的上传请求与响应状态。INIT 都没见
    // 与 FINALIZE 缺位在诊断上是两类病(派发没发生 vs 管道中断),回执
    // 需要这层计数,不能只靠 collectUploadSessions 的干净会话清单。
    uploadCounts(){
      const counts={init:0,append:0,finalize:0,other:0,responses:{}};
      for(const r of state.requests){
        if(r.kind!=="upload")continue;
        try{
          const cmd=new URL(r.url).searchParams.get("command");
          if(cmd==="INIT")counts.init++;
          else if(cmd==="APPEND")counts.append++;
          else if(cmd==="FINALIZE")counts.finalize++;
          else counts.other++;
        }catch{counts.other++;}
      }
      for(const s of state.responses||[]){
        if(s.kind!=="upload")continue;
        counts.responses[s.status]=(counts.responses[s.status]||0)+1;
      }
      // 按 original_md5 关联的媒体会话数(诊断):FINALIZE 是否携带了可绑定
      // 的会话证据,与干净会话清单分开计数——双通道重复观察不影响这个数。
      const md5s=new Set();
      for(const r of state.requests){
        if(r.kind!=="upload")continue;
        try{
          const u=new URL(r.url);
          if(u.searchParams.get("command")==="FINALIZE"){
            const md5=(u.searchParams.get("original_md5")||"").toLowerCase();
            if(/^[0-9a-f]{32}$/.test(md5))md5s.add(md5);
          }
        }catch{}
      }
      counts.md5_sessions=md5s.size;
      counts.first_init_at=state.firstInitAt;
      // 上传耗时跨度:首 INIT 到末次 FINALIZE 的毫秒数,逐次 FINALIZE 的
      // media_id 与到达时间截断保留(16 条封顶)。慢与没发在此分离:
      // 管道慢=有 INIT 且 finalize_ms_span 大或 FINALIZE 未齐;
      // 没发=INIT 为零,这两个形态的回执处方完全不同。
      const fin=(state.finalizeEvents||[]).slice();
      counts.finalize_events=fin;
      counts.finalize_count=fin.length;
      if(fin.length&&state.firstInitAt!==null){
        const last=Math.max(...fin.map(f=>f.at));
        counts.finalize_ms_span=last-state.firstInitAt;
      }else counts.finalize_ms_span=null;
      return counts;
    },
    // 提取已完成 GraphQL 响应体;每个 requestId 只试一次,失败如实记录。
    async collectBodies(){
      const out=[];
      for(const requestId of state.bodies.keys()){
        // 缓存语义不变于「每个 requestId 只试一次」:首轮提取的结果
        // (含错误)原样复用,后续 collectBodies/mutationEvidence 不再重试。
        if(state.collectedBodies.has(requestId)){
          out.push(state.collectedBodies.get(requestId));
          continue;
        }
        // eager 在飞则等它收尾(v5):eager 的时机紧贴 loadingFinished 是
        // 抗 eviction 的唯一窗口,导出时并发重取多半已晚,等它就绪命中率高。
        if(state.eagerPending&&state.eagerPending.has(requestId)){
          try{await state.eagerPending.get(requestId);}catch{}
          if(state.collectedBodies.has(requestId)){
            out.push(state.collectedBodies.get(requestId));
            continue;
          }
        }
        if(!state.attached)break;
        let entry;
        try{
          // 预算闸(CTO 验收盘点拦路缺陷一):getResponseBody 永悬是生产实证过的
          // 形态(冻结三件套的存在即证明),5s 未回按超时落错——提取方向安全
          // 可弃,绝不允许单请求吊死整个结案链。
          const body=await Promise.race([
            chrome.debugger.sendCommand({tabId:state.tabId},"Network.getResponseBody",{requestId}),
            new Promise((_,rej)=>setTimeout(()=>rej(new Error("getResponseBody_timeout_5s")),5000))]);
          if(typeof body?.body==="string"&&body.body.length<=CFG.response_body_bytes)
            entry={requestId,body:body.body,base64:body.base64Encoded===true};
          else entry={requestId,error:typeof body?.body==="string"?"body_too_large":"body_missing"};
        }catch(error){
          entry={requestId,error:String(error?.message||error).slice(0,120)};
        }
        state.collectedBodies.set(requestId,entry);
        out.push(entry);
      }
      return out;
    },
    createTweetPosts(){return state.createTweetPosts.slice();},
    // mutation 取证导出(r26 裁定 C):CreateTweet 逐条判决三态证据。
    // seen:false=观察窗内根本没有 mutation(客户端未提交);
    // seen:true+200+合法 JSON=服务端明确收下(吞帖坐实的服务端责任);
    // seen:true+非 200 或错误码=服务端拒绝或传输中断且有回执。
    // 提取必须异常安全:任何一步拿不到如实记 error 字段,绝不抛出
    // 阻塞结案。上限每单 4 条 mutation,超出截断并计数留痕。
    async mutationEvidence(){
      try{
        // 总预算闸(CTO 验收盘点拦路缺陷一):整链 12s 硬顶——超时落
        // budget_exceeded 字段照常结案,宁丢证据不丢结案。逐请求已有 5s
        // 预算,此处护的是多请求串行累积与 collectBodies 之外的意外悬停。
        const bodies=await Promise.race([
          this.collectBodies(),
          new Promise(res=>setTimeout(()=>res("__budget__"),12000))]);
        if(bodies==="__budget__"){
          return {seen:null,mutations:[],error:"budget_exceeded_12s"};
        }
        const bodyById=new Map(bodies.map(b=>[b.requestId,b]));
        const postById=new Map(state.createTweetPosts.map(p=>[p.requestId,p]));
        const ids=[];
        for(const id of state.graphqlEvents.keys()){
          const ev=state.graphqlEvents.get(id);
          if((ev.op==="CreateTweet"||ev.op==="CreateNoteTweet")&&!ids.includes(id))ids.push(id);
        }
        for(const p of state.createTweetPosts){
          if(!ids.includes(p.requestId))ids.push(p.requestId);
        }
        const capped=ids.slice(0,4);
        const mutations=capped.map(requestId=>{
          const ev=state.graphqlEvents.get(requestId)||null;
          const post=postById.get(requestId)||null;
          const entry={seen:true,request_id:requestId,
            // 尺寸收敛(CTO 验收盘点拦路缺陷二):诊断主体在请求前段,
            // 1000 字节足以容纳 variables 头部与正文哈希指纹区。
            request_post_head:post?post.post.slice(0,1000):null,
            response_status:ev?ev.status:null,
            error_code:ev?ev.error_code:null};
          const cached=bodyById.get(requestId);
          if(cached){
            if(typeof cached.body==="string"){
              try{
                const text=cached.base64?atob(cached.body):cached.body;
                // 尺寸收敛:X 错误页/拒绝回执的诊断主体(errors 数组
                // 与 code/message)在前 2500 字节内,后段是模板填充。
                entry.response_body=text.slice(0,2500);
                // derived 深扫(v6,CTO msg_5b6a228aa9cc 裁定):对内存里的完整
                // body(非 2500 截断副本)提取判决字段——tweet 自身 rest_id、
                // 写侧 rate_limit 余量、errors 数组 code 列表。JSON 解析优先,
                // 正则兜底必须锚定 tweet_results.result 路径,user 对象里同名
                // rest_id 是已知噪声源(job139 实证两条噪声 ID),抓第一个匹配
                // 即误取。提取失败落 null 不阻塞结案。
                const derived={tweet_rest_id:null,rate_limit_remaining:null,error_codes:null};
                // v7 优先级链(CTO msg_40cea695e17f 补强裁定):job139 真实字节实证——
                // 帖自身 ID 不以直属 rest_id 形态出现在窗口前段,而以
                // edit_control.edit_tweet_ids[0](偏移 2057)与 legacy.conversation_id_str
                // (偏移 2374)存在;user/媒体噪声 ID 反而以标准 rest_id 早早出现。
                // 提取改优先级链且全部锚定 tweet_results.result 对象内部不许出界:
                // edit_tweet_ids[0] > conversation_id_str > 直属 rest_id 深扫 > legacy.id_str,
                // 全失败仍落 null 不阻塞结案。
                try{
                  const parsed=JSON.parse(text);
                  const tr=parsed?.data?.notetweet_create?.tweet_results?.result
                    ||parsed?.data?.create_tweet?.tweet_results?.result||null;
                  // 节点链:tweet_results.result 本体优先,NoteTweet 包装形态下
                  // 真实帖对象可能在 .tweet 子层,同优先级链逐节点尝试。
                  const nodes=[tr,tr?.tweet].filter(n=>n&&typeof n==="object");
                  for(const n of nodes){
                    if(derived.tweet_rest_id)break;
                    if(Array.isArray(n.edit_control?.edit_tweet_ids)&&typeof n.edit_control.edit_tweet_ids[0]==="string")
                      derived.tweet_rest_id=n.edit_control.edit_tweet_ids[0];
                    else if(typeof n.legacy?.conversation_id_str==="string")
                      derived.tweet_rest_id=n.legacy.conversation_id_str;
                    else if(typeof n.rest_id==="string")derived.tweet_rest_id=n.rest_id;
                    else if(typeof n.legacy?.id_str==="string")derived.tweet_rest_id=n.legacy.id_str;
                  }
                  const rl=parsed?.rate_limit?.remaining;
                  if(typeof rl==="number")derived.rate_limit_remaining=rl;
                  if(Array.isArray(parsed?.errors)){
                    const codes=parsed.errors.map(e=>e?.code).filter(c=>c!==undefined&&c!==null);
                    if(codes.length)derived.error_codes=codes.slice(0,8);
                  }
                }catch{}
                if(derived.tweet_rest_id===null){
                  // 截断 body 兜底(JSON.parse 必失败):锚定 tweet_results 后的窗口段
                  // 按同一优先级链在窗口内搜——窗口外(user_results 等)的 rest_id 一律不取。
                  const anchor=text.indexOf("tweet_results");
                  if(anchor>=0){
                    const win=text.slice(anchor,anchor+4000);
                    // 首选 edit_control.edit_tweet_ids[0]:语义即本帖原始 ID(edit 链首元素),
                    // 无噪声混淆可能,job139 实证在窗口早期。
                    const editHit=win.match(/"edit_tweet_ids"\s*:\s*\[\s*"(\d+)"/);
                    if(editHit){
                      derived.tweet_rest_id=editHit[1];
                    }else{
                      // 次选 legacy.conversation_id_str:同在窗口早期实证。
                      const convHit=win.match(/"conversation_id_str"\s*:\s*"(\d+)"/);
                      if(convHit){
                        derived.tweet_rest_id=convHit[1];
                      }else{
                        // 三选直属层 rest_id 深度扫描(原 v6 兜底保留):括号配平扫描——
                        // tweet_results 后第一个 result 键的直属对象段内搜 rest_id,
                        // 嵌套子块(user_results 噪声)被深度计数天然隔离。
                        const keyHit=win.match(/"result"\s*:\s*/);
                        if(keyHit){
                          const open=win.indexOf(String.fromCharCode(123),keyHit.index+keyHit[0].length);
                          if(open>=0){
                            let depth=0,end=-1;
                            for(let k=open;k<win.length;k++){
                              const ch=win[k];
                              if(ch===String.fromCharCode(123))depth++;
                              else if(ch===String.fromCharCode(125)){depth--;if(!depth){end=k;break;}}
                            }
                            if(end<0)end=win.length-1; // 截断 body 无收尾括号:扫到窗口尾,尽力而为
                            if(end>open){
                              // 只取直属层(depth==1)的 rest_id:嵌套子块里的同名
                              // 键是 user 侧噪声,直属层键序不保证但深度保证。
                              let d2=0;
                              for(let k=open+1;k<end;k++){
                                const ch=win[k];
                                if(ch===String.fromCharCode(123))d2++;
                                else if(ch===String.fromCharCode(125))d2--;
                                else if(d2===0&&win.startsWith(String.fromCharCode(34)+"rest_id"+String.fromCharCode(34),k)){
                                  const tail=win.slice(k);
                                  const rid=tail.match(/"rest_id"\s*:\s*"(\d+)"/);
                                  if(rid){derived.tweet_rest_id=rid[1];break;}
                                }
                              }
                            }
                          }
                        }
                        // 四选 legacy.id_str 兜底:legacy 键锚后 2000 字节段内首个 id_str。
                        if(derived.tweet_rest_id===null){
                          const legacyIdx=win.indexOf(String.fromCharCode(34)+"legacy"+String.fromCharCode(34));
                          if(legacyIdx>=0){
                            const seg=win.slice(legacyIdx,legacyIdx+2000);
                            const idHit=seg.match(/"id_str"\s*:\s*"(\d+)"/);
                            if(idHit)derived.tweet_rest_id=idHit[1];
                          }
                        }
                      }
                    }
                  }
                }
                if(derived.tweet_rest_id!==null||derived.rate_limit_remaining!==null||derived.error_codes!==null)
                  entry.derived=derived;
              }catch(decodeError){
                entry.response_body=null;
                entry.body_error=("decode_failed:"+String(decodeError?.message||decodeError)).slice(0,120);
              }
            }else{
              entry.response_body=null;
              entry.body_error=(cached.error||"body_unavailable").slice(0,120);
            }
          }else{
            entry.response_body=null;
            entry.body_error="not_collected";
          }
          return entry;
        });
        return {seen:ids.length>0,mutations,
          truncated:ids.length>4?ids.length-4:0,
          // 全谱 tail 样本(v3):graphql 域全部 op 的尾段观察,服务
          // 「端点改名 vs 整体不可见」的判别读法——tails 出现陌生 op
          // 而白名单缺席=改名实锤;tails 连 TweetDetail 都零记录而
          // 上传事件照常=GraphQL 流量整体不可见。不影响三态判决字段。
          graphql_tail_sample:{tails:state.graphqlTails.map(t=>({
            query_id:t.query_id,op_name:t.op_name,request_id:t.request_id,
            type:t.type,at:t.at,status:t.status,error_code:t.error_code})),
            truncated:state.graphqlTailsTruncated}};
      }catch(error){
        return {seen:null,mutations:[],error:String(error?.message||error).slice(0,160)};
      }
    },
  };
}
// One character or key as a real input event, mirroring Playwright's
// keyboard.type semantics: ASCII goes down as keydown+keyup with text,
// everything else uses Input.insertText (Playwright's own CJK path).
async function dispatchCharacter(tabId,char){
  if(char==="\n"||char==="\r"){
    const k=SPECIAL_KEYS.Enter;
    await debuggerCommand(tabId,"Input.dispatchKeyEvent",{type:"keyDown",key:k.key,code:k.code,
      windowsVirtualKeyCode:k.windowsVirtualKeyCode,nativeVirtualKeyCode:k.nativeVirtualKeyCode,text:k.text,modifiers:0});
    await debuggerCommand(tabId,"Input.dispatchKeyEvent",{type:"keyUp",key:k.key,code:k.code,
      windowsVirtualKeyCode:k.windowsVirtualKeyCode,nativeVirtualKeyCode:k.nativeVirtualKeyCode,modifiers:0});
    return;
  }
  const spec=ASCII_KEYS[char];
  if(spec){
    await debuggerCommand(tabId,"Input.dispatchKeyEvent",{type:"keyDown",key:spec.key,code:spec.code,
      windowsVirtualKeyCode:spec.windowsVirtualKeyCode,nativeVirtualKeyCode:spec.nativeVirtualKeyCode,
      text:char,modifiers:spec.shift});
    await debuggerCommand(tabId,"Input.dispatchKeyEvent",{type:"keyUp",key:spec.key,code:spec.code,
      windowsVirtualKeyCode:spec.windowsVirtualKeyCode,nativeVirtualKeyCode:spec.nativeVirtualKeyCode,
      modifiers:spec.shift});
    return;
  }
  await debuggerCommand(tabId,"Input.insertText",{text:char});
}
async function dispatchBackspace(tabId){
  const k=SPECIAL_KEYS.Backspace;
  await debuggerCommand(tabId,"Input.dispatchKeyEvent",{type:"rawKeyDown",key:k.key,code:k.code,
    windowsVirtualKeyCode:k.windowsVirtualKeyCode,nativeVirtualKeyCode:k.nativeVirtualKeyCode,modifiers:0});
  await debuggerCommand(tabId,"Input.dispatchKeyEvent",{type:"keyUp",key:k.key,code:k.code,
    windowsVirtualKeyCode:k.windowsVirtualKeyCode,nativeVirtualKeyCode:k.nativeVirtualKeyCode,modifiers:0});
}

// Read the composer editor state in-page. This is the sole source of truth
// for the per-character net-growth verification.
async function composerRead(tabId,documentId,identity,phase="read_text"){
  const target=documentId?{tabId,documentIds:[documentId]}:{tabId};
  const [entry]=await runInjection(
    chrome.scripting.executeScript({target,func:inspect,args:[phase,identity]}),phase);
  return entry?.result||{editor:false};
}

const typePause=ms=>new Promise(resolve=>setTimeout(resolve,ms));
// Poll only the already bound editor. Never repeat a key to settle a read.
async function expectComposerText(tabId,want,documentId,identity){
  const difference=actual=>{
    let at=0;
    while(at<actual.length&&at<want.length&&actual[at]===want[at])at++;
    return {first_diff_utf16:at,expected_units:want.length,observed_units:actual.length,
      expected_near:want.slice(Math.max(0,at-8),at+9),observed_near:actual.slice(Math.max(0,at-8),at+9)};
  };
  let first=null, observation=null, last=null;
  for(let i=0;i<=12;i++){
    const s=await composerRead(tabId,documentId,identity);
    if(s.stop)return {stop:s.stop};
    if(!s.editor||typeof s.text!=="string")return {ok:false,reason:s.reason||"editor_lost",got:s.text??null,observation};
    if(!s.focused)return {ok:false,reason:"editor_focus_lost",got:s.text,observation};
    last=s.text;
    if(last===want)return {ok:true};
    if(first===null&&!(last.startsWith(want)||want.startsWith(last))){
      first=last;
      observation={first:difference(first),input_was_newline:want.endsWith("\n")};
    }else if(observation&&!observation.second){
      observation.second=last===first?"same_difference":"changed_without_input";
      observation.second_diff=difference(last);
    }
    if(i<12)await typePause(first===last&&observation&&!observation.second?100:75);
  }
  if(observation){
    observation.last=difference(last);
    return {ok:false,reason:"composer_text_corrupted",got:last.slice(0,400),length:last.length,observation};
  }
  return {ok:false,reason:"text_not_landing",got:last,want};
}

// Plain accurate typing: each character is a real key event (ASCII keys via
// CDP keydown/keyup with proper key codes, non-ASCII via CDP insertText —
// the same transport split Selenium and Playwright use). No cadence
// imitation: the loop advances strictly on the editor's actual state —
// every write is verified by reading the editor back, and the next character
// is sent only after the editor has confirmed the exact net growth of the
// previous one. Any mismatch stops the loop before the draft can grow
// wrong — there is no path that continues typing into a corrupted draft.
// No simulated mistakes, delays or other disguised behavior: the input is
// the approved text, typed accurately, nothing else.
// stopCheck() returns a recorded access stop, if any; input halts on it.
async function typeComposerBody(tabId,body,{stopCheck=()=>null,documentId,identity}){
  // 会话经仲裁器共享:取证 capture 通常已在持,计数加一即可;
  // sendCommand 不要求调用方自己是 attach 者,这是会话共享的合法性基础。
  await debuggerSessions.acquire(tabId,"input");
  try{
    const chars=[...body];
    let typed="";
    const verify=async want=>{
      const result=await expectComposerText(tabId,want,documentId,identity);
      if(!result.ok)return result;
      return null;
    };
    let initial=await verify("");
    if(initial?.reason==="editor_focus_lost"){
      const stopped=stopCheck();
      if(stopped)return {stop:stopped,typed};
      const restored=await composerRead(tabId,documentId,identity,"restore_empty_focus");
      if(restored.stop)return {stop:restored.stop,typed};
      if(restored.editor&&restored.focused&&restored.text==="")initial=await verify("");
    }
    if(initial)return {...initial,typed,stage:"before_character_insert"};
    for(let i=0;i<chars.length;i++){
      const char=chars[i];
      const stopped=stopCheck();
      if(stopped)return {stop:stopped,typed};
      const breaks=chars[i+1]==="\n"?2:1;
      const next=chars[i+breaks];
      if(char==="\n"&&next&&!/[\r\n]/u.test(next)&&/@[a-z0-9_]{1,15}）$/i.test(typed)){
        const piece="\n".repeat(breaks)+next;
        const applied=await composerRead(tabId,documentId,{...identity,prior:typed,piece},"paste_mention_break");
        if(applied.stop)return {stop:applied.stop,typed};
        if(!applied.dispatched)return {reason:applied.reason||"mention_break_unconfirmed",typed,stage:"character_insert"};
        typed+=piece;i+=breaks;
      }else{
        await dispatchCharacter(tabId,char);
        typed+=char;
      }
      let bad=await verify(typed);
      if(bad?.reason==="editor_focus_lost"){
        // 丢焦不死:先重激活标签(免疫焦点的输入本来就不需要它,
        // 重激活只是给 X 前端最自然的环境),再页内重放脱字符,
        // 然后复验——文本对得上就当无事发生,对不上才如实失败。
        await chrome.tabs.update(tabId,{active:true}).catch(()=>{});
        const restored=await composerRead(tabId,documentId,identity,"restore_focus");
        if(!restored.stop&&restored.editor){
          if(restored.focused){
            const again=await verify(typed);
            if(!again)bad=null;
            else bad=again;
          }
        }else if(restored.stop){bad={...bad,stop:restored.stop};}
      }
      if(bad)return {...bad,typed,stage:"character_insert"};
    }
    const stopped=stopCheck();
    if(stopped)return {stop:stopped,typed};
    return {textSent:true,chars:chars.length};
  }finally{
    // 只归还自己那份,异常路径也不泄漏计数;capture 在场会话存活。
    try{await debuggerSessions.release(tabId,"input");}catch{}
  }
}

// 已结业务标签的关闭(0.3.24.4 已验证原件,逐字沿用):ID、窗口、
// 隐身状态、URL、在途导航、文档级位置六重一致才关闭;任何一项不符
// 返回 false,由调用方按保留路径处理,绝不碰漂移或他人引用中的标签。
async function closeFinishedWorkTab(tabId,windowId,documentId,url,scope={}){
  if(!Number.isSafeInteger(tabId)||!Number.isSafeInteger(windowId)||typeof documentId!=="string"||!documentId||
     typeof url!=="string"||!url.startsWith("https://x.com/"))return false;
  const matches=tab=>tab?.id===tabId&&tab.windowId===windowId&&!tab.incognito&&!tab.pinned&&
    tab.url===url&&!tab.pendingUrl;
  const editorState=expected=>{
    if(location.href!==expected||document.readyState!=="complete")return "uncertain";
    const editors=Array.from(document.querySelectorAll(
      '[data-testid="tweetTextarea_0"],[role="dialog"] [contenteditable="true"],[role="dialog"] textarea'
    )).filter(e=>!e.closest('article,[data-testid="tweet"]'));
    if(editors.some(e=>String(e.value??e.textContent??"").replace(/[\s\u200b\uFEFF]/g,"")))return "has_draft";
    const editorRoot=editors[0]?.closest('[role="dialog"],[data-testid="tweetEditor"],[data-testid="compose"]')||
      editors[0]?.parentElement||editors[0];
    const inEditor=e=>!e.closest('article,[data-testid="tweet"]')&&
      Boolean(editorRoot)&&(editorRoot===e||typeof editorRoot?.contains==="function"&&editorRoot.contains(e));
    const attachments=Array.from(document.querySelectorAll(
      '[data-testid="attachments"],[data-testid="mediaPreview"],[data-testid="uploadProgress"],[data-testid="gifPreview"]'
    )).filter(inEditor);
    if(attachments.some(e=>e.matches('[data-testid="uploadProgress"],[data-testid="gifPreview"]')||
       e.querySelector('img,video,canvas,[role="progressbar"]')))return "has_draft";
    if(Array.from(document.querySelectorAll('input[type="file"]')).filter(inEditor)
       .some(e=>Number(e.files?.length)>0))return "has_draft";
    const active=editors.filter(e=>e.getClientRects?.().length>0&&!e.closest('[hidden],[aria-hidden="true"]'));
    if(editors.length>1||active.length>1)return "uncertain";
    return "clean";
  };
  const stillMine=async(tab)=>{
    if(!matches(tab))return false;
    if(tab.groupId>=0||scope.tab&&(scope.tab.pinned||scope.tab.groupId>=0))return false;
    const [entry]=await runInjection(
      chrome.scripting.executeScript({target:{tabId,documentIds:[documentId]},
        func:editorState,args:[url]}),"read_text");
    if(entry?.documentId===documentId&&entry.result==="has_draft")scope.otherDraft=true;
    return entry?.documentId===documentId&&entry.result==="clean";
  };
  const retryMine=async()=>{
    const tab=await chrome.tabs.get(tabId).catch(()=>null);
    return Boolean(tab&&!tab.pinned&&tab.groupId<0&&tab.url===url&&!tab.pendingUrl&&!tab.incognito&&await stillMine(tab));
  };
  const sameDocument=async()=>{
    const tab=await chrome.tabs.get(tabId).catch(()=>null);
    if(!matches(tab))return false;
    const [entry]=await runInjection(
      chrome.scripting.executeScript({target:{tabId,documentIds:[documentId]},
        func:expected=>({hrefMatches:location.href===expected,ready:document.readyState}),args:[url]}),"read_text");
    return entry?.documentId===documentId&&entry.result?.hrefMatches===true&&
      matches(await chrome.tabs.get(tabId).catch(()=>null));
  };
  const gone=async()=>{
    try{await chrome.tabs.get(tabId);return false;}
    catch(error){return /^No tab with id\b/i.test(String(error?.message||error));}
  };
  try{
    const settleUntil=Date.now()+6000;
    let ready=false;
    for(;;){
      // 只等同一文档从 loading 变成 complete；URL/窗口/文档漂移立即停。
      if(!await sameDocument())return false;
      const [entry]=await runInjection(
        chrome.scripting.executeScript({target:{tabId,documentIds:[documentId]},
          func:()=>document.readyState,args:[]}),"read_text");
      if(entry?.documentId===documentId&&entry.result==="complete"){ready=true;break;}
      if(Date.now()>=settleUntil)return false;
      await waiting(500);
    }
    if(!ready||Date.now()>=settleUntil)return false;
    if(await gone())return true;
    if(!await stillMine(await chrome.tabs.get(tabId).catch(()=>null))||Date.now()>=settleUntil)return false;
    try{await chrome.tabs.remove(tabId);return true;}
    catch(error){
      // 第一次移除瞬错后只允许再核对一次；动手前重新查同文档、归属与窗口。
      if(await gone())return true;
      if(Date.now()>=settleUntil||!await sameDocument()||!await retryMine()||Date.now()>=settleUntil)return false;
      try{await chrome.tabs.remove(tabId);return true;}
      catch{return false;}
    }
  }catch{return false;}
}

function watchShortCompose(tabId,windowId,home,compose){
  let invalid=false, reached=false;
  const update=(id,change,tab)=>{
    if(id!==tabId)return;
    if(tab.incognito||tab.windowId!==windowId||
       [change.url,tab.url,tab.pendingUrl].some(url=>url&&url!==home&&url!==compose)||
       reached&&(change.url===home||tab.pendingUrl===home))invalid=true;
    if(change.url===compose||tab.url===compose)reached=true;
  };
  const detach=id=>{if(id===tabId)invalid=true;};
  chrome.tabs.onUpdated.addListener(update);
  chrome.tabs.onDetached.addListener(detach);
  return {
    async accepts(){
      const tab=await chrome.tabs.get(tabId).catch(()=>null);
      // 站长 12-06 死命令:焦点丢失、导航在途、SPA 重排这类瞬态一律
      // 恢复重试,不判死。只有监听期内确证的外部导航/分离(invalid)、
      // 标签消失、窗口变更这些真异常才判 mismatch——而它们同样只
      // 通向可重排终态,永不在内容完好的情况下弃单。
      const settle=async()=>{
        const t=await chrome.tabs.get(tabId).catch(()=>null);
        if(invalid)return "invalid";
        if(!t||t.id!==tabId||t.incognito||t.windowId!==windowId)return "mismatch";
        if(t.url!==compose||t.pendingUrl)return "transient";
        if(!t.active)return "inactive";
        return "ready";
      };
      let state=await settle();
      if(state==="ready")return true;
      if(state==="invalid"||state==="mismatch")return false;
      // transient/inactive:有界恢复窗口内反复重读,能激活就顺手激活,
      // 激活不了也不判死——实验已证明输入/上传在后台免疫焦点,
      // 恢复激活只是给 X 前端留出「最自然」的行为空间,不是硬前提。
      const cfg=await YangmaoFocusRecovery.config();
      const started=Date.now();
      for(let round=0;round<8;round++){
        if(Date.now()-started>=cfg.budget_ms)break;
        if(state==="inactive"){
          await chrome.tabs.update(tabId,{active:true}).catch(()=>{});
        }
        await waiting(Math.min(500,cfg.delays_ms[Math.min(round,cfg.delays_ms.length-1)]));
        state=await settle();
        if(state==="ready")return true;
        if(state==="invalid"||state==="mismatch")return false;
      }
      return false;
    },
    dispose(){chrome.tabs.onUpdated.removeListener(update);chrome.tabs.onDetached.removeListener(detach);}
  };
}

// A closed business receipt does not say the editor can be discarded.
// Probe the owned document without focusing it, reading draft text into the
// worker, or triggering beforeunload. Any unproven dirty state stays open.
function shortFailurePageState(url,possiblyDirty,expectedAccount){
  if(location.href!==url||document.readyState!=="complete")return "uncertain";
  // profile 页纳入关闭评估(12-13 留尸废除):回执落库后个人主页本身
  // 没有未保存内容——它只有平台已发布的公开帖。脏检查只适用于
  // home/compose 这两个能开出撰写器的页面。
  // 二次评审裁(CTO 12-13):「任意个人主页」正则把 x.com/home 也认成
  // 个人页——home 是撰写主场,脏页与模态保护被这条提前返回亲手跳过。
  // 只认精确的预期账号主页(裸用户名或带结尾斜杠),其他用户主页不享受
  // 宽松待遇。
  const handle=typeof expectedAccount==="string"?expectedAccount.replace(/^@/,"").replace(/[.*+?^${}()|[\]\\]/g,"\\$&"):"";
  const profilePage=Boolean(handle)&&new RegExp("^https://x\\.com/"+handle+"/?$","i").test(url);
  if(!/^https:\/\/x\.com\/(?:home|compose\/post)$/.test(url)&&!profilePage)return "uncertain";
  const visible=e=>e.getClientRects().length>0&&!e.closest('[hidden],[aria-hidden="true"]');
  const editor=Array.from(document.querySelectorAll(
    '[data-testid="tweetTextarea_0"],[role="dialog"] [contenteditable="true"],[role="dialog"] textarea'
  )).filter(e=>!e.closest('article,[data-testid="tweet"]'));
  if(editor.some(e=>String(e.value??e.textContent??"").replace(/[\s\u200b\uFEFF]/g,"")))
    return "has_draft";
  const activeEditor=editor.filter(visible);
  const attachments=Array.from(document.querySelectorAll(
    '[data-testid="attachments"],[data-testid="mediaPreview"],[data-testid="uploadProgress"],[data-testid="gifPreview"]'
  )).filter(e=>!e.closest('article,[data-testid="tweet"]'));
  if(attachments.some(e=>e.matches('[data-testid="uploadProgress"],[data-testid="gifPreview"]')||
       e.querySelector('img,video,canvas,[role="progressbar"]')))return "has_draft";
  if(Array.from(document.querySelectorAll('input[type="file"]')).some(e=>e.files?.length&&
      !e.closest('article,[data-testid="tweet"]')))return "has_draft";
  // 模态与人工接管保护优先于任何宽松返回(二次评审裁):页面上挂着
  // 不含撰写器的弹窗/模态时永远不确定——那是用户或平台的交互现场,
  // 关标签等于抢走。对 home/compose 与 profile 页一视同仁。
  if(Array.from(document.querySelectorAll('[role="alertdialog"],[aria-modal="true"]'))
      .some(e=>visible(e)&&!activeEditor.some(field=>e.contains(field))))return "uncertain";
  if(possiblyDirty&&!profilePage)return "uncertain";
  if(profilePage)return "empty";
  if(url.endsWith("/compose/post")&&activeEditor.length!==1)return "uncertain";
  return "empty";
}
function shortCleanupDeadline(){
  let expired=false,timer;
  const timeout=new Promise(resolve=>{timer=setTimeout(()=>{expired=true;resolve({reason:"close_timeout"});},2500);});
  return {timeout,expired:()=>expired,stop:()=>clearTimeout(timer)};
}
async function closeEmptyShortFailure(ledger,original,key,possiblyDirty,expectedAccount){
  const deadline=shortCleanupDeadline();
  const scope={expectedLane:"short",expectedKey:String(key)};
  const read=async(tab,doc)=>{
    if(deadline.expired()||tab.pinned||tab.incognito||tab.windowId!==original.windowId||
      tab.pendingUrl&&tab.pendingUrl!==tab.url)
      return {reason:"ownership_changed"};
    if(tab.url==="about:blank"&&!doc&&!possiblyDirty)return {state:"empty"};
    const [probe]=await runInjection(
      chrome.scripting.executeScript({target:doc?
        {tabId:tab.id,documentIds:[doc]}:{tabId:tab.id,frameIds:[0]},
        func:shortFailurePageState,args:[tab.url,possiblyDirty,expectedAccount]}),
      "read_text").catch(()=>[]);
    if(probe?.frameId!==0||!probe.documentId||doc&&probe.documentId!==doc)return {reason:"draft_state_unconfirmed"};
    return {documentId:probe.documentId,state:probe.result};
  };
  const work=(async()=>{
    const owner=await ledger.verifyMine(original.id);
    if(!owner.mine){
      if(owner.reason==="tab_gone"){
        try{await chrome.tabs.get(original.id);}
        catch(error){
          if(/No tab with id/i.test(String(error?.message||error)))return {reason:"already_gone"};
        }
      }
      return {reason:"ownership_changed"};
    }
    if(owner.entry.lane!==scope.expectedLane||owner.entry.key!==scope.expectedKey)
      return {reason:"ownership_changed"};
    const probe=await read(owner.tab,owner.entry.document_id);
    if(probe.state!=="empty")return {reason:probe.reason||(probe.state==="has_draft"?"draft_retained":"draft_state_unconfirmed")};
    if(deadline.expired())return {reason:"close_timeout"};
    return ledger.closeOwned(original.id,{...scope,expectedDocumentId:owner.entry.document_id||undefined,
      confirmedGone:true,mayClose:async tab=> {
        if(deadline.expired()||tab.url!==owner.tab.url)return false;
        const check=await read(tab,probe.documentId);
        return !deadline.expired()&&check.state==="empty";
      }});
  })().catch(()=>({reason:"cleanup_readback_failed"}));
  try{return await Promise.race([work,deadline.timeout]);}
  finally{deadline.stop();}
}

// 短帖收尾的关闭/保留裁决与执行(12-13 三次评审配套提取):
// 从 execute 的 finally 块原样提出为模块级函数——参数全显式传入,
// 不接受闭包穿透。原实现的闭包依赖在 finally 里读 try 内 const
// 声明的 expected,直接 ReferenceError,关页函数根本没执行,
// 已落库 unknown 与未提交两条收尾路全死——这是确定性收尾异常。
// state 字段:intent(是否落了提交意图)、durableTerminal(终态回执已
// 持久化)、outcomeState、possibleDraftEdit、account(核验过的账号,
// 缺失时保守处理——profile 页宽松面失效,只剩 home/compose 常规核验)。
async function closeoutShortTab(ledger,tab,job,state){
  const keepAsEvidence=state.intent===true;
  const keepAsContinuation=state.outcomeState==="prepared";
  if(state.outcomeState!=="confirmed"&&!keepAsEvidence&&!keepAsContinuation){
    await ledger.release(tab.id).catch(()=>{});
    const scope={expectedLane:"short",expectedKey:String(job.id)};
    if(job.reuse_tab){
      await ledger.retain(tab.id,"short_editor_returned_to_operator","continuation",scope).catch(()=>{});
      return {disposition:"retain_continuation"};
    }
    const closed=await closeEmptyShortFailure(ledger,tab,job.id,state.possibleDraftEdit,state.account||null);
    if(closed.reason==="already_gone")await ledger.unregister(tab.id).catch(()=>{});
    else if(!closed.closed)await ledger.retain(tab.id,
      "short_"+(closed.reason||"close_unconfirmed"),"evidence",scope).catch(()=>{});
    return {disposition:"closeout_plain",closed};
  }
  if(state.outcomeState!=="confirmed"&&(keepAsEvidence||keepAsContinuation)){
    await ledger.release(tab.id).catch(()=>{});
    // 留尸废除(P1,CTO 12-13 评审裁):落库成功的 unknown 不再是
    // 「留标签当证据」——证据(trace/mutation/扫描诊断)全部进了
    // 数据库,标签留在浏览器只是纯内存成本。12-13 事故里 16 个
    // 冤案单被兜底改判 confirmed 后无任何路径回头关标签,堆积
    // 到 explorer 内存溢出。新结案:回执持久化成功即回收,仅限
    // 归属与文档精确匹配、无草稿、无人接管的标签;核验不过照旧
    // 保留(那时页面可能已经有人为内容,绝不能误关)。
    // access_stop 保留——停点现场是平台停点的物证,台账审计处置。
    // continuation(预填续用)保留——那是操作者可见的预填草稿页。
    // 未落库的(inflight 重放前 SW 死亡/写账失败)照旧保留:那个
    // 标签仍是唯一证据副本。
    const recyclable=state.outcomeState==="unknown"&&state.intent===true&&state.durableTerminal;
    if(recyclable&&!job.reuse_tab){
      const closed=await closeEmptyShortFailure(ledger,tab,job.id,state.possibleDraftEdit,state.account||null);
      if(closed.closed||closed.reason==="already_gone"){
        await ledger.unregister(tab.id).catch(()=>{});
      }else{
        await ledger.retain(tab.id,"short_unknown_close_unconfirmed","evidence",
          {expectedLane:"short",expectedKey:String(job.id)}).catch(()=>{});
      }
      return {disposition:"closeout_recyclable",closed};
    }
    const reason=recyclable&&job.reuse_tab?"short_unknown_editor_returned_to_operator":
      state.outcomeState?`short_${state.outcomeState}`:"interrupted_before_finish";
    const cls=keepAsContinuation?"continuation":"evidence";
    await ledger.retain(tab.id,reason,cls).catch(()=>{});
    return {disposition:"retain",reason};
  }
  await ledger.release(tab.id).catch(()=>{});
  return {disposition:"release_confirmed"};
}

// r146：MV3 预算等待唤醒器。waiting(4000) 的定时器尾帧在 r144/r145 两次实证悬住
// (job500/501/512、job514 prepared 后永远不重发 intent)；改由既有 POLL alarm 驱动。
const budgetTickWaiters=new Set();
function waitForBudgetTick(id){return new Promise(resolve=>budgetTickWaiters.add({id,resolve}));}
function wakeBudgetTickWaiters(){
  for(const waiter of [...budgetTickWaiters]){budgetTickWaiters.delete(waiter);waiter.resolve();}
}
// budget_wait 后的可恢复 rebound 只在证据链完整时成立：先用 tab 级
// mutation 取证证明观察窗内没有 CreateTweet/CreateNoteTweet，再让页内
// 相位重校账号、逐字正文、媒体事实和发表控件。跨文档恢复只接受更强的
// 媒体证据（blob 原字节 SHA 或上传会话 media_id）；同文档框架重渲染可
// 沿用本文档既有上传证明。任何 mutation 缺失/不明都交 unknown 对账，
// 绝不把「可能已发」当成未提交再点一次。
async function recoverComposerForBudgetWait({capture,view,expected,media,isOrdered,orderedApproved,reuse,setComposeDocument}){
  const mutationGate=async()=>{
    if(!capture||typeof capture.mutationEvidence!=="function")return {clear:false,uncertain:true,detail:"capture_unavailable"};
    let evidence=null;
    try{evidence=await capture.mutationEvidence();}
    catch(error){return {clear:false,uncertain:true,detail:String(error?.message||error).slice(0,120)};}
    const mutations=Array.isArray(evidence?.mutations)?evidence.mutations:null;
    if(evidence?.seen===false&&mutations&&mutations.length===0)return {clear:true};
    return {clear:false,uncertain:evidence?.seen!==true,seen:evidence?.seen===true,
      detail:typeof evidence?.error==="string"?evidence.error.slice(0,120):null};
  };
  const pre=await mutationGate();
  if(!pre.clear)return {unknown:true,reason:pre.seen?"mutation_evidence_before_intent":"mutation_evidence_uncertain_before_intent",
    detail:pre.detail};
  const collected=YangmaoUploadBind.collectUploadSessions(capture&&typeof capture.uploadRequests==="function"?capture.uploadRequests():[]);
  const provenIdsForMd5=md5=>{
    if(!md5)return [];
    const ids=[...new Set(collected.sessions.filter(session=>session.original_md5===md5).map(session=>session.media_id))];
    if(ids.length!==1)return [];
    const dirty=collected.contradictions.some(item=>
      item.original_md5===md5||item.media_id===ids[0]||
      (Array.isArray(item.ids)&&item.ids.includes(ids[0])));
    return dirty?[]:ids;
  };
  const reboundInput={...expected,rebind_media_proof:{
    single_media_ids:media?provenIdsForMd5(media.md5):[],
    ordered_media_ids:isOrdered?(orderedApproved||[]).map(item=>provenIdsForMd5(item?.md5)):null}};
  const rebound=await view("rebind_filled_composer",reboundInput);
  if(rebound.stop)return {access_stop:rebound.stop};
  if(!rebound.editor||rebound.rebound!==true||typeof rebound.documentId!=="string")
    return {recovered:false,reason:rebound.reason||"filled_composer_rebind_unconfirmed",diagnostics:rebound.diagnostics};
  if(reuse&&rebound.documentId!==reuse.document_id)
    return {recovered:false,reason:"composer_document_changed",diagnostics:{rebound_document_id:rebound.document_id,
      prepared_document_id:reuse.document_id}};
  setComposeDocument(rebound.documentId);
  const confirmed=await view("composer");
  if(confirmed.stop)return {access_stop:confirmed.stop};
  if(!confirmed.ready)return {recovered:false,reason:confirmed.reason||"rebound_composer_recheck_failed",
    diagnostics:confirmed.diagnostics};
  const post=await mutationGate();
  if(!post.clear)return {unknown:true,reason:post.seen?"mutation_evidence_before_intent":"mutation_evidence_uncertain_before_intent",
    detail:post.detail};
  return {recovered:true,observation:confirmed,document_id:rebound.documentId,rebound_kind:rebound.rebound_kind||null};
}
// 提交意图等待与点击授权闸门。抽取为共享生产函数，隔离测试必须调用它并
// 用真实返回值驱动，不允许测试自行推断是否允许点击。
async function resolveIntentForAct({send,core,expected,ready,media,isOrdered,evidence,
  orderedApproved,orderedTileFacts,buildOrderedEvidence,windowEnd,checked,view,waiting,
  finish,job,trackedEntry,finishSealed,getJobsEntry=()=>trackedEntry,progress=()=>{},recoverComposer=null}){
  const active=()=>{
    const current=getJobsEntry();
    return current && current===trackedEntry && current.lease===job.lease &&
      !current.finishUsed && !current.force_closing && !finishSealed.has(job.id);
  };
  let sent=null;
  for(;;){
    if(!active())return {outcome:"finish",value:await finish("unknown",
      {reason:"execution_closed_before_click",stage:"submit_intent"})};
    if(checked())return {outcome:"finish",value:await finish("access_stop",checked())};
    if(windowEnd!==null&&Date.now()>=windowEnd)
      return {outcome:"finish",value:await finish("not_submitted",
        {reason:"window_elapsed_waiting_budget",stage:"submit_intent",deadline:job.deadline})};
    let response;
    try{
      response=await send({action:"intent",...core,account:ready.account,account_binding:ready.accountBinding,
        body:ready.body,media_sha256:media?media.sha:null,tab_id:ready.tab_id,
        document_id:ready.document_id,attachment_evidence:evidence},{windowEnd});
    }catch(error){
      const text=String(error?.message||error);
      if(text.startsWith("refused: "))
        return {outcome:"finish",value:await finish("not_submitted",
          {reason:"intent_refused",stage:"submit_intent",detail:text.slice(9).slice(0,180)})};
      return {outcome:"finish",value:await finish("unknown",
        {reason:"intent_response_uncertain",stage:"submit_intent",detail:text.slice(0,120)})};
    }
    // budget_wait 必须属于同一 job，且不能夹带成功回执字段；异单、带
    // recorded/intent_at 的畸形等待都按不确定处理，不能继续申请。
    if(response&&response.budget_wait===true){
      // 等待回执必须与本单同 id，且不能夹带 recorded/intent_at 成功字段。
      if(response.id!==job.id||
         response.recorded!==undefined||response.intent_at!==undefined)
        return {outcome:"finish",value:await finish("unknown",
          {reason:"intent_answer_malformed",stage:"submit_intent"})};
      if(!active())
        return {outcome:"finish",value:await finish("unknown",
          {reason:"execution_closed_during_budget_wait",stage:"submit_intent"})};
      // r146：不再用长 setTimeout 在事件尾帧里盲等；挂起到全局 alarm 唤醒集合，
      // 由每30秒 POLL alarm 回调统一 resolve，让 async 续体在新事件里继续重发 intent。
      progress("budget_wait");
      await waitForBudgetTick(job.id);
      // 只有 alarm 真正唤醒了这个续体才记进步；alarm 自己打点会让同步死循环
      // 仍被误判存活。连续等待的 tick 在 trace 内折叠为一条并累加 count。
      progress("budget_wait_tick");
      if(!active())
        return {outcome:"finish",value:await finish("unknown",
          {reason:"execution_closed_during_budget_wait",stage:"submit_intent"})};
      // 复核必须发生在等待结束之后、下一次 submit_intent 之前：等待前完好
      // 不能证明几十分钟后仍完好。普通 ready 直接通过；不 ready 时只允许
      // recoverComposer 用完整证据链重绑可恢复 rebound，真实替换仍在这里
      // fail-closed。
      let still=await view("composer");
      if(still.stop)return {outcome:"finish",value:await finish("access_stop",still.stop)};
      let reboundFailure=null;
      if(!still.ready&&recoverComposer){
        const recovery=await recoverComposer(still);
        if(recovery?.access_stop)return {outcome:"finish",value:await finish("access_stop",recovery.access_stop)};
        if(recovery?.unknown)return {outcome:"finish",value:await finish("unknown",
          {reason:recovery.reason||"mutation_evidence_uncertain_before_intent",stage:"submit_intent",
            ...(recovery.detail?{detail:recovery.detail}:{})})};
        if(recovery?.recovered&&recovery.observation?.ready){
          still=recovery.observation;
          if(typeof recovery.document_id==="string")ready.document_id=recovery.document_id;
          // 跨文档重绑后 blob: 预览 URL 随旧文档一起灭失；点击前稳定性
          // 必须对准重绑复核时的新预览源。媒体等价性已在 rebind 相位用
          // 字节 SHA 或上传会话 media_id 证明，这里不是放宽媒体校验。
          if(!isOrdered&&"previewSrc" in recovery.observation)ready.previewSrc=recovery.observation.previewSrc;
          progress("budget_wait_composer_rebound_recovered",{rebound_kind:recovery.rebound_kind||null});
        }else if(recovery?.recovered===false){
          reboundFailure={reason:recovery.reason||"filled_composer_rebind_unconfirmed",
            ...(recovery.diagnostics?.rebind_checks?{rebind_checks:recovery.diagnostics.rebind_checks}:{})};
        }
      }
      if(!active())
        return {outcome:"finish",value:await finish("unknown",
          {reason:"execution_closed_during_budget_wait",stage:"submit_intent"})};
      if(!still.ready)return {outcome:"finish",value:await finish("not_submitted",
        {reason:"composer_changed_during_budget_wait",stage:"submit_intent",
          ...(reboundFailure?{rebind_failure:reboundFailure}:{})})};
      // 多图在每次等待后重采瓷砖证据；单图/纯文沿用原 composer 复核。
      if(isOrdered){
        if(!Array.isArray(still.orderedTiles)||
           still.orderedTiles.length!==orderedApproved.length||
           !still.orderedTiles.every(t=>t.loaded)||still.uploadError)
          return {outcome:"finish",value:await finish("not_submitted",
            {reason:"ordered_tiles_changed_during_budget_wait",stage:"submit_intent"})};
        orderedTileFacts.splice(0,orderedTileFacts.length,...still.orderedTiles);
        evidence=buildOrderedEvidence();
      }
      continue;
    }
    if(!response||typeof response!=="object"||response.recorded!==true||response.id!==job.id||
       typeof response.intent_at!=="string"||!Number.isFinite(Date.parse(response.intent_at)))
      return {outcome:"finish",value:await finish("unknown",
        {reason:"intent_answer_malformed",stage:"submit_intent",detail:String(response?.error||"").slice(0,120)})};
    sent=response;break;
  }
  if(checked())return {outcome:"finish",value:await finish("access_stop",checked())};
  if(windowEnd!==null&&Date.now()>=windowEnd)
    return {outcome:"finish",value:await finish("unknown",
      {reason:"window_elapsed_after_intent",stage:"act",deadline:job.deadline,intent_at:sent.intent_at})};
  if(!active())return {outcome:"finish",value:await finish("unknown",
    {reason:"execution_closed_before_click",stage:"act",intent_at:sent.intent_at})};
  const fresh=await view("composer");
  if(fresh.stop)return {outcome:"finish",value:await finish("access_stop",fresh.stop)};
  const mediaChanged=Boolean(media)!==Boolean(fresh.previewSrc)||
    Boolean(media)!==Boolean(fresh.attachmentCount);
  if(!fresh.ready||fresh.account!==expected.account||fresh.body!==expected.body||
     (isOrdered?!(Array.isArray(fresh.orderedTiles)&&fresh.orderedTiles.length===orderedApproved.length&&
       fresh.orderedTiles.every(t=>t.loaded)&&!fresh.uploadError):mediaChanged))
    return {outcome:"finish",value:await finish("unknown",
      {reason:"composer_changed_after_intent",stage:"act",intent_at:sent.intent_at})};
  if(checked())return {outcome:"finish",value:await finish("access_stop",checked())};
  if(windowEnd!==null&&Date.now()>=windowEnd)
    return {outcome:"finish",value:await finish("unknown",
      {reason:"window_elapsed_before_click",stage:"act",deadline:job.deadline,intent_at:sent.intent_at})};
  const orderedSnapshot=isOrdered&&orderedTileFacts?orderedTileFacts.map(fact=>({key:fact.key,src:fact.src})):null;
  if(!active())return {outcome:"finish",value:await finish("unknown",
    {reason:"execution_closed_before_click",stage:"act",intent_at:sent.intent_at})};
  const click=await view("act",{...expected,previewSrc:ready.previewSrc,orderedSnapshot,windowEnd});
  if(click.stop)return {outcome:"finish",value:await finish("access_stop",click.stop)};
  if(!click.clicked)return {outcome:"finish",value:await finish("unknown",
    {reason:click.reason||"click_unconfirmed",stage:"act",exception:click.exception})};
  // 提交点击落账（issue #346）：hit=false 不阻提交（DOM click 不依赖
  // 坐标命中），但配合 post_submit_observe 的 toast/撰写器实况,「点击
  // 落空」「平台静默吞帖」「平台拒发」三类根因首次可分诊。
  progress("submit_click",{hit:click.hit??null,visible:click.visible??null,
    x:click.x??null,y:click.y??null,width:click.width??null,height:click.height??null,
    visibility_state:click.visibility_state||null,label:click.label||null,
    ms_since_intent:Number.isFinite(Date.parse(sent.intent_at))?Date.now()-Date.parse(sent.intent_at):null});
  return {outcome:"act",intent:sent};
}

// 已提交后的公开回读与终态写入。execute 在点击完成后 await 本函数，并传入
// 本单原始绝对截止时间与同一个 finish；函数内部不再重算或延长窗口。
// 浏览器读页、导航、时钟与写账通过参数进入，便于只从已提交后路径回放。
async function settlePublishedReadback({job,expected,known,intentAt,deadline,daily,capture,
  finish,mark,checked,readPost,navigate,annotate,now,waiting,tab,tabLedger,
  onPublicReload=null,
  originalLink:originalLinkFn=originalLink,isOrdered=false,mergeBindings=()=>{},
  orderedTileFacts=null,orderedApproved=[],view=null,
  intentAt:readbackIntentAt=null}){
  let publicDocument=null;
  let booked=null;
  const finishOnce=async(state,receipt)=>{
    if(booked)return booked;
    const receiptBooked=await finish(state,receipt);
    booked=receiptBooked&&typeof receiptBooked.then==="function"?await receiptBooked:receiptBooked;
    return booked;
  };
  if(!originalLinkFn(known,expected.account))return {doc:publicDocument,booked:await finishOnce("unknown",{reason:"permalink_unconfirmed"})};
  if(checked())return {doc:publicDocument,booked:await finishOnce("access_stop",{...checked(),permalink:known})};
  if(navigate&&tab)await navigate(known,tab);
  if(annotate&&tabLedger&&tab)await annotate(known,tab,tabLedger);
  // item 274: creation response IDs only choose the direct-read target. A
  // conflict or mismatch is held for review before any existing verification.
  if(job.purpose!=="reconcile"&&capture){
    try{
      const resolved=globalThis.YangmaoPostverifyCore.resolveMutationEvidence(await capture.mutationEvidence());
       if(resolved.kind==="conflict")return {doc:publicDocument,booked:await finishOnce("unknown",{reason:"mutation_evidence_conflict",stage:"public",
        permalink:known,mutation_resolution:{kind:"conflict",ids:resolved.ids||[],why:resolved.why||null}})};
      if(resolved.kind==="direct_read"){
        const statusIdMatch=String(known).match(/\/status\/(\d+)(?:[/?#]|$)/);
        if(!statusIdMatch||statusIdMatch[1]!==resolved.tweet_rest_id)
           return {doc:publicDocument,booked:await finishOnce("unknown",{reason:"mutation_hint_conflict",stage:"public",permalink:known,
            mutation_resolution:{kind:"conflict",ids:[resolved.tweet_rest_id],why:"public_status_mismatch"}})};
      }
    }catch{}
  }
  const windowEnd=Number.isFinite(Date.parse(job.purpose==="reconcile"?job.readback_deadline:job.deadline))?
    Date.parse(job.purpose==="reconcile"?job.readback_deadline:job.deadline):null;
  const bounded=(promise,phase)=>{
    if(windowEnd===null)return promise;
    const remaining=windowEnd-now();
    if(remaining<=0)return Promise.resolve({reason:"execution_window_elapsed",stage:phase,deadline:job.deadline});
    return Promise.race([promise,waiting(remaining).then(()=>({reason:"execution_window_elapsed",stage:phase,deadline:job.deadline}))]);
  };
  // 发后直读的 X 媒体懒加载偶发卡在同一文档：正文已连续命中而媒体仍为 0
  // 时，继续原地轮询只是在重复同一快照。12 轮后最多做一次受控整页 reload，
  // 重新水合后再读；不重载第二轮，避免 profile 扫描历史上出现过的 reload 风暴。
  const publicMediaReload={staleRounds:0,used:false};
  const publicMediaRoundHook=async value=>{
    const stalled=value?.public_diagnostics?.normal_count===1&&(value?.image_count||0)===0;
    publicMediaReload.staleRounds=stalled?publicMediaReload.staleRounds+1:0;
    if(!stalled||publicMediaReload.used||publicMediaReload.staleRounds<12||!tab||!Number.isSafeInteger(tab.id))return;
    publicMediaReload.used=true;
    mark("public_media_reload",{stale_rounds:publicMediaReload.staleRounds});
    try{
      await chrome.tabs.reload(tab.id);
      if(typeof onPublicReload==="function")await onPublicReload({reason:"stale_media"});
      const settleUntil=now()+8000;
      for(;;){
        await waiting(400);
        if(windowEnd!==null&&now()>=windowEnd)break;
        const live=await chrome.tabs.get(tab.id).catch(()=>null);
        if(live&&live.status==="complete"&&!live.pendingUrl)break;
        if(now()>=settleUntil)break;
      }
    }catch{}
  };
  const boundedUntil=async(phase,predicate,input,limit)=>{
    const onRound=phase==="public"&&(input.expectsImage===true||Number.isSafeInteger(input.orderedCount))?
      publicMediaRoundHook:null;
    if(readPost)return bounded(readPost({...input,phase},limit,onRound),phase);
    return until(phase,predicate,input,limit,onRound);
  };
  // The original r53 post-submit block is retained below with only injected
  // boundaries: `until` reads through readPost, finish writes through finishOnce,
  // and the function returns the original booked result.
  const originalPublicPost=await boundedUntil("public",x=>x.media_verified===true,{...expected,permalink:known,intentAt},
    daily?40:(expected.expectsImage===true||Number.isSafeInteger(expected.orderedCount)?48:24));
  if(originalPublicPost&&originalPublicPost.reason==="execution_window_elapsed")
    return {doc:publicDocument,booked:await finishOnce("unknown",{reason:"execution_window_elapsed",stage:"public",permalink:known,deadline:job.deadline})};
  const publicPost=originalPublicPost;
  mark("public_readback",{media_verified:publicPost.media_verified===true,reason:publicPost.reason||null});
  if(publicPost.stop)return {doc:publicDocument,booked:await finishOnce("access_stop",{...publicPost.stop,permalink:known})};
  if(!publicPost.media_verified)return {doc:publicDocument,booked:await finishOnce("unknown",{reason:publicPost.reason||"original_post_not_verified",permalink:known,
    stage:"public",exception:publicPost.exception,...(daily?{emoji_observation:publicPost.emoji_observation,body_difference:publicPost.body_difference,
      image_count:publicPost.image_count,image_loaded:publicPost.image_loaded}:{}),
    ...(publicPost.public_diagnostics?{public_diagnostics:publicPost.public_diagnostics}:{}),
    ...(publicPost.media_samples?{media_samples:publicPost.media_samples}:{}),
    ...(publicPost.image_count!==undefined?{image_count:publicPost.image_count,image_loaded:publicPost.image_loaded,
      image_width:publicPost.image_width,image_height:publicPost.image_height}:{}),
    ...(publicPost.link_card_count!==undefined?{link_card_count:publicPost.link_card_count,link_card_target_verified:publicPost.link_card_target_verified}:{}),
    ...(publicPost.preview_images_excluded?{preview_images_excluded:publicPost.preview_images_excluded}:{}),
    ...(publicPost.body_readback?{body_readback:publicPost.body_readback}:{})})};
  if(publicPost.documentId)publicDocument=publicPost.documentId;
  if(isOrdered){
    if(job.purpose!=="reconcile")mergeBindings();
    const provenIds=job.purpose==="reconcile"?
      (Array.isArray(job.ordered_proven_ids)?job.ordered_proven_ids.map(x=>typeof x==="string"?x:null):[]):
      (orderedTileFacts||[]).map(tl=>tl.chain==="upload_session_md5"?tl.media_id:null);
    const weakPolicy=typeof job.postverify_weak_policy==="string"?job.postverify_weak_policy:"delete";
    const statusId=(known.match(/\/status\/(\d+)/)||[])[1]||null;
    const readTweetMedia=async()=>{
      if(!capture)return null;
      const bodies=await capture.collectBodies();
      for(const entry of bodies){
        if(typeof entry.body!=="string")continue;
        try{
          const text=entry.base64?atob(entry.body):entry.body;
          const parsed=JSON.parse(text);
          const media=YangmaoUploadBind.extractTweetMedia(parsed,statusId);
          if(media)return media;
        }catch{}
      }
      return null;
    };
    const VERIFY_ROUNDS=4;
    const verifyTraces=[];
    let verdict=null,tweetMedia=null,lastRead=null;
    for(let round=1;round<=VERIFY_ROUNDS;round++){
      if(checked())return {doc:publicDocument,booked:await finishOnce("access_stop",checked())};
      if(windowEnd!==null&&now()>=windowEnd)return {doc:publicDocument,booked:await finishOnce("unknown",{reason:"execution_window_elapsed",stage:"public_verify",deadline:job.deadline})};
      mark("verify_round",{round});
      lastRead=await boundedUntil("public",x=>x.media_verified===true,{...expected,permalink:known,intentAt:readbackIntentAt});
      if(lastRead&&lastRead.reason==="execution_window_elapsed")return {doc:publicDocument,booked:await finishOnce("unknown",{reason:"execution_window_elapsed",stage:"public_verify",deadline:job.deadline})};
      if(lastRead.stop)return {doc:publicDocument,booked:await finishOnce("access_stop",{...lastRead.stop,permalink:known})};
      if(lastRead?.documentId)publicDocument=lastRead.documentId;
      tweetMedia=await readTweetMedia();
      const domItems=(lastRead.media_items||[]).map(it=>({position:it.position,loaded:it.loaded,media_key:it.media_id}));
      verdict=YangmaoUploadBind.evaluateMediaProof(domItems,tweetMedia,provenIds,orderedApproved.length,weakPolicy);
      if(verdict.verdict==="delete"&&verdict.reason==="count_mismatch"&&domItems.length<orderedApproved.length&&round<VERIFY_ROUNDS){
        verdict={...verdict,verdict:"inconclusive",reason:"dom_render_incomplete",dom_count:domItems.length};
      }
      verifyTraces.push({round,at:now(),verdict:verdict.verdict,reason:verdict.reason,
        dom_count:domItems.length,tweet_count:Array.isArray(tweetMedia)?tweetMedia.length:null,
        ids_complete:provenIds.every(id=>typeof id==="string"&&id)});
      if(verdict.verdict!=="inconclusive")break;
      if(round<VERIFY_ROUNDS){
        await bounded(waiting(2500),"public_reload");
        if(windowEnd!==null&&now()>=windowEnd)return {doc:publicDocument,booked:await finishOnce("unknown",{reason:"execution_window_elapsed",stage:"public_reload",deadline:job.deadline})};
        try{
          await chrome.tabs.reload(tab.id);
          if(typeof onPublicReload==="function")await onPublicReload({reason:"ordered_verify_reload"});
          const settleUntil=now()+8000;
          for(;;){
            await waiting(400);
            const live=await chrome.tabs.get(tab.id).catch(()=>null);
            if(live&&live.status==="complete"&&!live.pendingUrl)break;
            if(now()>settleUntil||(windowEnd!==null&&now()>=windowEnd))break;
          }
        }catch{}
      }
    }
    const verificationEvidence={verdict:verdict.verdict,reason:verdict.reason,position:verdict.position||null,
      rounds:verifyTraces,strength:verdict.strength||null,tweet_media:tweetMedia,dom_items:(lastRead?.media_items||null)};
    if(verdict.verdict==="pass"){
      const confirmedPublic={...publicPost,media_items:Array.isArray(tweetMedia)?
        tweetMedia.map((tw,i)=>({position:i+1,loaded:true,media_id:tw.id_str,media_key:tw.media_key})):publicPost.media_items};
      return {doc:publicDocument,booked:await finishOnce("confirmed",{...confirmedPublic,media_order_proof:verdict.proof||"stable_media_ids",
        verification_strength:verdict.strength,postverify:verificationEvidence})};
    }
    if(job.purpose==="reconcile"){
      return {doc:publicDocument,booked:await finishOnce("unknown",{reason:"ordered_media_order_unproven",permalink:known,stage:"public",
        media_items:lastRead?.media_items||publicPost.media_items,postverify:verificationEvidence})};
    }
    const deleteEvidence={steps:[],attempts:0,verify_reason:verdict.reason,verify_rounds:verifyTraces};
    const deleteStep=async(phase,pick,attempts)=>{
      for(let k=0;k<attempts;k++){
        if(checked())return {stop:checked()};
        if(windowEnd!==null&&now()>=windowEnd)return {fail:phase,elapsed:true};
        const value=await view(phase,{...expected,permalink:known,intentAt});
        deleteEvidence.steps.push({phase,at:now(),result:value[pick]===true?pick:(value.reason||"unexpected")});
        if(value.stop)return {stop:value.stop};
        if(value[pick]===true)return {ok:value};
        await waiting(700);
      }
      return {fail:phase};
    };
    let failStep=null,deleteVerified=false;
    for(let cycle=0;cycle<2&&!deleteVerified&&!failStep;cycle++){
      deleteEvidence.attempts++;
      if(checked())return {doc:publicDocument,booked:await finishOnce("access_stop",checked())};
      if(windowEnd!==null&&now()>=windowEnd)return {doc:publicDocument,booked:await finishOnce("unknown",{reason:"execution_window_elapsed",stage:"postpublish_delete",deadline:job.deadline})};
      const opened=await deleteStep("delete_open","delete_open_clicked",1);
      if(opened.stop)return {doc:publicDocument,booked:await finishOnce("access_stop",opened.stop)};
      if(opened.fail){failStep=opened.elapsed?null:"delete_open";if(opened.elapsed)break;break;}
      await waiting(600);
      const picked=await deleteStep("delete_pick","delete_pick_clicked",5);
      if(picked.stop)return {doc:publicDocument,booked:await finishOnce("access_stop",picked.stop)};
      if(picked.fail){if(picked.elapsed){failStep=null;break;}if(cycle===1)failStep="delete_pick";continue;}
      await waiting(600);
      const confirmed=await deleteStep("delete_confirm","delete_confirm_clicked",5);
      if(confirmed.stop)return {doc:publicDocument,booked:await finishOnce("access_stop",confirmed.stop)};
      if(confirmed.fail){failStep=confirmed.elapsed?null:"delete_confirm";break;}
      for(let k=0;k<8&&!deleteVerified;k++){
        if(checked())return {doc:publicDocument,booked:await finishOnce("access_stop",checked())};
        if(windowEnd!==null&&now()>=windowEnd){failStep=null;deleteVerified=false;break;}
        await waiting(1000);
        const probe=await view("delete_verify",{...expected,permalink:known,intentAt});
        deleteEvidence.steps.push({phase:"delete_verify",at:now(),result:probe.deleted?"deleted":(probe.reason||"unexpected")});
        if(probe.stop)return {doc:publicDocument,booked:await finishOnce("access_stop",probe.stop)};
        deleteVerified=probe.deleted===true;
      }
      if(!deleteVerified&&failStep===null&&windowEnd!==null&&now()>=windowEnd)break;
      if(!deleteVerified)failStep="delete_verify";
    }
    const verificationReport={...verificationEvidence,decision:verdict.verdict};
    const deletionReport={verified:deleteVerified,attempts:deleteEvidence.attempts,steps:deleteEvidence.steps,fail_step:failStep||null};
    if(deleteVerified)return {doc:publicDocument,booked:await finishOnce("published_deleted",{reason:"postverify_"+(verdict.reason||"media_mismatch"),permalink:known,
      stage:"postpublish_delete",verification:verificationReport,deletion:deletionReport})};
    return {doc:publicDocument,booked:await finishOnce("published_unverified_delete_failed",{reason:"delete_flow_incomplete",permalink:known,
      stage:"postpublish_delete",fail_step:failStep,verification:verificationReport,deletion:deletionReport})};
  }
  return {doc:publicDocument,booked:await finishOnce("confirmed",publicPost)};
}

async function execute(message,workbench,pairedReadback=false,daily=null){
  const browser=engine();
  if(!browser)throw Error("这是 Chrome / Edge 扩展");
  const send=workbench&&!pairedReadback?(body=>workbenchCall(workbench.id,body)):directCall;
  const dailyArgs=daily?{metrics_reconcile:{id:daily.id,lease:daily.lease}}:{};
  const request={action:message.permalink||daily?"reconcile":"claim",id:message.id,
    permalink:message.permalink,engine:browser,browser:await globalThis.YangmaoDesktopIdentity.caller(browser),...dailyArgs,
    protocol:PROTOCOL,prepared_image_resume:true,ordered_media:true};
  const directClaim=send===directCall&&request.action==="claim";
  if(directClaim)request.claim_ticket=crypto.randomUUID().replaceAll("-","");
  let answer;
  try{answer=await send(request);}
  catch(error){
    // A lost reply is not a new grant. Only recover this invocation's unbound
    // lease, or resume the same read-only metrics check. Never retry intent.
    if(!directClaim&&!daily)throw error;
    if(!error.localUnavailable&&!["TimeoutError","AbortError","TypeError"].includes(error.name))throw error;
    if(jobs.get(message.id)?.force_closing||finishSealed.has(message.id))throw error;
    answer=await send({...request,...(directClaim?{recover_only:true}:{resume_read:true})});
  }
  const job=answer?.job;
  if(job&&(job.id!==message.id||!job.lease||daily&&job.lease!==daily.lease))
    throw Error("claim_identity_mismatch");
  if(!job)return {error:"本单未领取。请刷新工作台查看状态。"};
  // 四个外层调用者已经 track；这里只补直接调用路径缺失的租约绑定。
  const trackedEntry=jobs.get(job.id);
  if(trackedEntry&&!trackedEntry.lease)trackedEntry.lease=job.lease;
  if(daily&&(job.purpose!=="reconcile"||!Number.isFinite(Date.parse(job.intent_at))||
     !Number.isFinite(Date.parse(job.readback_deadline))||Date.now()>=Date.parse(job.readback_deadline)))
    return {error:"每日只读回采命令不符"};
  let intent=job.purpose==="reconcile", tab=null, known=null, filedIntentAt=job.intent_at;
  const core={id:job.id,lease:job.lease,...dailyArgs};
  // 冻结三件套之三:在途标记入 local——SW 一旦崩溃/换装,内存 jobs 集与
  // execute() 调用帧同灭,服务端收据永远缺席。必须等键落盘后再开始业务
  // 副作用;重启时无意图按 not_submitted 快退、有意图按 unknown 对账。
  if(!daily)await markInflight(job.id,job.lease);
  // 窄停点(单次子请求 429)随回执上交:只取最近四条,保留类别与平台恢复
  // 提示,供人工核验。每日只读单在发现受限时立即停止并单独标记。
  const narrowEvidence=()=>{
    const entries=tab==null?null:stops.get(tab.id)?.narrow;
    if(!entries?.length)return null;
    const actionable=entries.filter(e=>!globalThis.YangmaoAccessStops.isViewerBadgeCountsBypass429(e)).slice(-4);
    return actionable.length?actionable.map(e=>({reason:e.reason,http_status:e.http_status,endpoint:e.endpoint??null,network:e.network})):null;
  };
  const bypassedNetworkEvidence=()=>{
    const entries=tab==null?null:stops.get(tab.id)?.narrow;
    const bypassed=globalThis.YangmaoAccessStops.bypassedNarrowEvents(entries).slice(-4);
    return bypassed.length?bypassed.map(e=>({reason:e.reason,http_status:e.http_status,endpoint:e.endpoint??null,network:e.network})):null;
  };
  let outcomeState=null, composeOpening=null, composeDocument=null, composeNavigation=null, composerInput=null, possibleDraftEdit=false;
  let confirmedCloseResult=null,taskUrls=[],taskReason=null,otherDraft=false;
  // durableTerminal:本单终态回执被服务端真实记账(recorded===true)。
  // 收尾是否回收 unknown 留尸标签的唯一事实依据——落库成功的证据在
  // 数据库里,标签不再是孤本(12-13 留尸废除,CTO 评审裁)。
  let durableTerminal=false;
  let publicDocument=null, dailyProfileDocument=null, dailyOwnTab=false, dailyFinish=null, dailyTerminal=false;
  let capture=null;
  // closeoutAccount(12-13 三次评审修复):收尾关闭要传给页内核验的
  // 核验过的账号。expected 是 try 内 const,finally 作用域读不到它
  // (ReferenceError 曾把两条收尾路确定性打死)——在 execute 顶层
  // 声明,try 内构造好 expected 后赋值。异常早退时保持 null,页内
  // 核验按缺失保守处理(profile 宽松面失效,只剩 home/compose)。
  let closeoutAccount=null;
  // 运行时轨迹(纯观测,2026-12-05 部署后取证):按阶段打点,随终态回执
  // 上交。为什么需要它:18:29 换装后两轮实测的 receipt 与旧世代形状
  // 无法区分——诊断字段 ordered_diag 按源码语义必出现在超时结算路径,
  // 却连续缺席;没有轨迹就无法分辨「跑的不是这份代码」与「路径分叉」。
  // 打点本身不改变任何行为分支。
  const trace=[];
  // item 235 进步心跳:每次 mark 同步刷新 jobs 条目的 last_progress_at。
  // 慢重扫每拍有 mark 永不误杀;生死判据是进步而非耗时。
  // 高频循环打点折叠(CTO msg_ee16bc344c94 粒度硬前置的配套):循环内
  // 每拍 mark 若逐条进 trace,5-8 分钟重扫会产生数百条同型条目,把
  // 48000 字节回执帽下的后续证据挤出去。连续同 step 合并为一条并计
  // count、刷新 at 与 extra——心跳语义与最新读数全保留,体积有界。
  const mark=(step,extra)=>{try{
    jobsProgress(job.id,step);
    const at=Date.now();
    const last=trace[trace.length-1];
    if(last&&last.step===step){last.at=at;last.count=(last.count||1)+1;if(extra)Object.assign(last,extra);}
    else trace.push({step,at,...(extra||{})});
  }catch{}};
  mark("execute_enter");
  const executeWindowEnd=Number.isFinite(Date.parse(job.deadline))?Date.parse(job.deadline):null;
  // finish 链(r26 裁定 C):发送前按序提取 mutation_evidence——CreateTweet
  // 响应在点击后数秒内完成,结案时刻体已在调试器缓存,提取时机充分;
  // 提取异常安全(拿不到记 error 字段),绝不阻塞结案。finishPromise
  // 由 finally 在断开取证前等待——否则结案返回即 detach,提取必然失败。
  let finishPromise=null;
  // item 235 finish 单发令牌:首次调用唯一生效。看门狗强制结案后,
  // 僵尸 continuation 若苏醒再调 finish 直接丢弃(不调 send、不覆写),
  // 避免 unknown 落账被迟到帧重新竞争。完成帧按原样 set 旗标。
  const finish=(state,receipt)=>{
    if(daily){
      const entry=stops.get(tab?.id);
      const stop=globalThis.YangmaoAccessStops.accessStopFromObservation(entry,true);
      if(stop){state="access_stop";receipt={...receipt,...stop};}
      receipt={...receipt,read_status:state==="access_stop"?"access_restricted":
        state==="confirmed"?"confirmed":receipt.reason==="profile_scan_no_match"?"not_matched":"incomplete"};
    }
    if(finishSealed.has(job.id)){
      lastZombie={id:job.id,state,at:Date.now()};
      trace.push({at:new Date().toISOString(),step:"finish_discarded_zombie",state,via:"sealed"});
      return Promise.resolve({discarded:true});
    }
    const trackedEntry=jobs.get(job.id);
    if(trackedEntry){
      if(trackedEntry.finishUsed){
        trackedEntry.zombie_finish_at=Date.now();
        lastZombie={id:job.id,state,at:Date.now()};
        trace.push({at:new Date().toISOString(),step:"finish_discarded_zombie",state});
        return Promise.resolve({discarded:true});
      }
      trackedEntry.finishUsed=true;
    }
    outcomeState=state;
    taskReason=receipt?.reason;
    const narrow=narrowEvidence();
    const bypassedNetwork=bypassedNetworkEvidence();
    const booking=(async()=>{
      let mutationEvidenceField=null;
      if(capture){
        try{mutationEvidenceField=await capture.mutationEvidence();}
        catch(error){mutationEvidenceField={seen:null,mutations:[],error:String(error?.message||error).slice(0,160)};}
      }
      return send({action:"finish",...core,state,receipt:{gen:"postverify-r1",...receipt,trace,
        ...(daily&&tab?{reader_tab:{tab_id:tab.id,window_id:tab.windowId,document_id:publicDocument||dailyProfileDocument}}:{}),
        ...(mutationEvidenceField?{mutation_evidence:mutationEvidenceField}:{}),
        ...(narrow?{narrow_stops:narrow}:{}),...(bypassedNetwork?{bypassed_network_events:bypassedNetwork}:{}),
        ...(composeNavigation?{compose_navigation:composeNavigation}:{}),
        ...(composerInput?{composer_input:composerInput}:{})}});
    })()
      .then(booked=>{
        // 服务端终态真实记账后清除在途标记——SW 重启重放依赖此键:
        // 若 SW 在写入成功后崩溃,残余标记的重放会被服务端幂等链拦
        // 下不覆写;若写入根本没发生,重放落 unknown 是正确归宿。
        // durableTerminal(12-13 留尸废除):终态已持久化是本单标签可以
        // 回收的前提——证据全部进了数据库,浏览器里的页面不再是唯一
        // 副本。幂等拒答(discarded/terminal_refusal)不算:那个结局
        // 说明写账链没走通,标签照旧保留。
        if(booked?.recorded===true){
          if(trackedEntry)trackedEntry.terminalBooked=true;
          if(!daily)void clearInflight(job.id);durableTerminal=true;
        }else if(trackedEntry&&jobs.get(job.id)===trackedEntry&&!trackedEntry.terminalBooked){
          // 非 durable 的成功应答不得吞掉单发令牌；看门狗仍需能重试。
          trackedEntry.finishUsed=false;
        }
        return booked;
      },error=>{
        // 「已有终态」是服务端幂等终局护栏的正常应答,不是故障:本单已被
        // 原结账、看门狗结案或人工核销,重复 finish 不可能改变账本。抛给
        // 上层只会在 chrome://extensions 累积无害噪音条目,还会让看门狗
        // 每拍重试同一具尸体。按已丢弃吞掉,语义与僵尸单发令牌一致。
        if(/已有终态/.test(String(error?.message||""))){
          if(trackedEntry)trackedEntry.terminalBooked=true;
          return {discarded:true,terminal_refusal:true};
        }
        if(trackedEntry&&jobs.get(job.id)===trackedEntry&&!trackedEntry.terminalBooked)
          trackedEntry.finishUsed=false;
        throw error;
      });
    finishPromise=booking;
    if(!daily)return booking;
    dailyFinish=booking.then(booked=>{
      dailyTerminal=booked?.recorded===true&&booked.id===job.id&&booked.state===state&&state!=="access_stop";
      return booked;
    });
    return dailyFinish;
  };
  // item 235 看门狗注册:租约与 finish 闭包交给 jobs 条目——从此刻起
  // 本 execute 若悬挂,看门狗能在 5 分钟停滞后强制结案,不再靠人工。
  {
    const watchdogEntry=jobs.get(job.id);
    if(watchdogEntry){watchdogEntry.lease=job.lease;watchdogEntry.finish=finish;}
  }
  try{
    if(job.purpose==="publish"&&Date.parse(job.deadline)<=Date.now())
      return finish("not_submitted",{reason:"claim_reply_expired",stage:"claim"});
    const params=job.browser;
    if(params?.origin!=="https://x.com"||params.start_url!==params.origin+"/home"||
      params.compose_path!=="/compose/post"||!/^@[a-z0-9_]{1,15}$/.test(params.account)||
      params.mode!==(job.purpose==="reconcile"?"reconcile":"compose"))throw Error("缺本单业务与账号参数");
    const p=job.package;
    const isOrdered=Array.isArray(p.images)&&p.images.length>=2&&p.schema==="x_short_media_v2";
    // 声明提升到 execute 顶部:发后核验路径全链路共用,杜绝任何作用域/TDZ 疑点。
    let orderedTileFacts=null;
    const media=job.purpose==="reconcile"||isOrdered?null:await sourceMedia(send,p);
    // 有序多图的审定原图逐张下载核验;对账单只需要形状与逐位 ID 对照,
    // 不需要原件字节。
    const orderedList=isOrdered&&job.purpose!=="reconcile"?await sourceMediaList(send,p):null;
    const orderedApproved=isOrdered?p.images.map((img,i)=>({id:img.id,
      width:orderedList?orderedList[i].width:null,height:orderedList?orderedList[i].height:null,
      // 绑定内容键:md5 与字节数取自同一批已核原件,绑定环节不再碰字节。
      mime:orderedList?orderedList[i].mime:null,bytes_len:orderedList?orderedList[i].bytes_len:null,
      md5:orderedList?orderedList[i].md5:null})):null;
    let orderedBinding=null;
    // 提升到 execute 顶层(2026-12-06 mergeBindings 修复):发后核验调用点在
    // reconcile-skip 块之外,块内 const 定义使 postverify-r1 多图单全部崩在
    // ReferenceError(job 88 orderedFacts 同型/job 94 实证)。上传会话绑定只是
    // 诊断证据,定义位置不携带业务语义。
    const mergeBindings=()=>{
      if(!orderedTileFacts)return;
      const sessions=YangmaoUploadBind.collectUploadSessions(capture?capture.uploadRequests():[]).sessions;
      orderedBinding=YangmaoUploadBind.bindPositions(orderedApproved,sessions);
      for(let i=0;i<orderedTileFacts.length;i++){
        const hit=orderedBinding.positions[i];
        orderedTileFacts[i].chain=hit?.bound?"upload_session_md5":null;
        orderedTileFacts[i].media_id=hit?.bound?hit.media_id:null;
      }
    };
    const imageMeta=media?{sha:media.sha,width:media.width,height:media.height}:null;
    closeoutAccount=params.account||null;    const expected={account:params.account,origin:params.origin,startURL:params.start_url,composePath:params.compose_path,
      identity_src:globalThis.YangmaoIdentityProof?.source||"",
      nonce:crypto.randomUUID(),body:p.body,media:imageMeta,expectsImage:Boolean(p.media?.id),
      ...(daily?{daily:true,latestAt:job.latest_publication_at}:{}),
      ...(isOrdered?{orderedSha:orderedApproved.map(o=>o.id),orderedCount:p.images.length}:{})};
    let windowId=daily?null:await pickWindow(workbench);
    const reuse=job.reuse_tab;
    // 有序多图不支持预填重绑:v2 从未产生过 prepare_only 预填单,重绑
    // 语义(移除再装)会破坏节点连续性证据。如实停在未提交,不猜。
    if(reuse&&isOrdered)return finish("not_submitted",{reason:"ordered_media_rebind_unsupported"});
    if(reuse){
      if(reuse.media_mode!=="replace_once"||!Number.isSafeInteger(reuse.tab_id)||typeof reuse.document_id!=="string")
        return finish("not_submitted",{reason:"prepared_tab_changed"});
      tab=await chrome.tabs.get(reuse.tab_id);
      if(tab.incognito||tab.windowId!==windowId||tab.url!==expected.origin+expected.composePath||
         tab.pendingUrl&&tab.pendingUrl!==tab.url)return finish("not_submitted",{reason:"prepared_tab_changed"});
      await chrome.tabs.update(tab.id,{active:true});
    }else{
      // 同单复用:同一单(对账按单号+原帖链)已有台账登记且归属核验
      // 通过的标签,直接复用而不是再开一页——首轮网络中断留下的原帖
      // 页就是下一次对账的入口。登记漂移(用户导航走)的已被解除,
      // 这里正常新开,绝不抢用户的页面。
      let found=null;
      if(job.purpose==="reconcile"&&originalLink(message.permalink,params.account)&&tabLedger){
        found=await tabLedger.reusable("short",job.id,message.permalink).catch(()=>null);
      }
      if(found){
        tab=await chrome.tabs.get(found.tabId);
        windowId=tab.windowId;
      }else{
        // Reserve an empty tab first so the initial response can be observed.
        if(daily){
          const displays=await chrome.system.display.getInfo().catch(()=>[]);
          const display=displays.find(d=>d.isPrimary)||displays[0];
          const area=display?.workArea||display?.bounds;
          const geometry={width:800,height:600};
          if(area&&area.width>=800&&area.height>=600){
            geometry.left=area.left+Math.max(0,area.width-824);
            geometry.top=area.top+Math.max(0,area.height-664);
          }
          let createdWindowId=null;
          try{
            const createdWindow=await chrome.windows.create({type:"normal",state:"normal",focused:false,url:"about:blank",...geometry});
            createdWindowId=createdWindow?.id||null;
            const first=createdWindow?.tabs?.[0];
            if(!createdWindow||createdWindow.incognito||!Number.isSafeInteger(createdWindow.id)||
               !first||first.incognito||first.windowId!==createdWindow.id)throw Error("daily_readback_window_unconfirmed");
            tab=await chrome.tabs.get(first.id);
            windowId=createdWindow.id;
          }catch(error){
            if(createdWindowId)await chrome.windows.remove(createdWindowId).catch(()=>{});
            throw error;
          }
        }else{
          if(windowId===null)throw Error("managed_window_unavailable");
          tab=await chrome.tabs.create({windowId,url:"about:blank",active:true});
        }
        taskUrls=["about:blank",expected.startURL,expected.origin+expected.composePath,message.permalink];
      }
      if(tabLedger){
        // 归属从第一刻就是精确的:新开标签登记 about:blank,之后每一步
        // 只按业务已证明的导航更新,绝不用任意现状覆盖。复用标签已有
        // 台账登记,这里幂等刷新在场时刻,不改它的业务地址。
        const registered=await tabLedger.open(tab.id,{lane:"short",key:job.id,url:found?undefined:"about:blank",
          windowId:tab.windowId,retention:"in_progress",terminalReader:Boolean(daily&&!found),
          readerAttempt:daily?{id:daily.id,post_job:job.id,claimed_at:daily.claimed_at}:undefined}).catch(()=>false);
        dailyOwnTab=Boolean(daily&&!found&&registered);
        await tabLedger.use(tab.id).catch(()=>{});
      }
    }
    stops.set(tab.id,null);
    if(job.purpose!=="reconcile")await send({action:"bind_tab",...core,tab_id:tab.id,version:VERSION});
    // 只有主文档级停点(带 reason 的顶层条目)冻结本单;narrow-only 条目
    // 是受影响步骤的证据,不停止输入、编辑或本地操作。
    const checked=()=>globalThis.YangmaoAccessStops.accessStopFromObservation(stops.get(tab.id),daily);
    async function view(phase,input=expected,document=null){
      try{
        if(checked())return {stop:checked()};
        if(daily&&Date.now()>=Date.parse(job.readback_deadline))return {reason:"daily_readback_window_closed"};
        if(["open_native","prepare_text","upload","act","rebind_prepared"].includes(phase)){
          let own;
          try{own=await chrome.tabs.get(tab.id)}catch(error){
            return {reason:"business_tab_no_longer_active",stage:phase,tab_observation:{tab_id:tab.id,
              expected_window_id:windowId,lookup_error:String(error?.message||error).slice(0,180)}};
          }
          const observation=()=>({tab_id:own.id,window_id:own.windowId,expected_window_id:windowId,
            active:own.active,status:own.status||null,url:own.url||null,pending_url:own.pendingUrl||null,
            incognito:own.incognito===true,reacquired:false});
          if(!own.active||own.windowId!==windowId){
            // CTO 裁定第 2 条:窗口已变是硬失败,立即判死;同一窗口内
            // 只是失焦则走有界重激活(默认 300ms/1s/2s、总预算 4s,
            // 可配置)。重试前每次都重读标签实态,救不回来落
            // focus_conflict_retry_exhausted——它是「被打断」的诚实
            // 终态,不是内容损坏,绝不能按损坏流程误导后续处置。
            if(own.windowId!==windowId){
              return {reason:"business_tab_no_longer_active",stage:phase,tab_observation:observation()};
            }
            const recovery=await YangmaoFocusRecovery.reactivate(tab.id,windowId,Date.now());
            if(recovery){
              own=await chrome.tabs.get(tab.id);
            }else{
              return {reason:"focus_conflict_retry_exhausted",stage:phase,tab_observation:observation()};
            }
          }
        }
        const profileRead=phase==="published_profile"||phase==="published_profile_scroll";
        const deletePhase=/^delete_/.test(phase);
        const fixed=document||(daily?(profileRead?dailyProfileDocument:phase==="public"?publicDocument:null):null)
          ||(deletePhase?publicDocument:null)
          ||(!["hint","public","published_profile","rebind_filled_composer"].includes(phase)&&!deletePhase?reuse?.document_id||composeDocument:null);
        const target=fixed?{tabId:tab.id,documentIds:[fixed]}:{tabId:tab.id,frameIds:[0]};
        let entry;
        try{
          if(phase==="act"&&(!trackedEntry||jobs.get(job.id)!==trackedEntry||
             trackedEntry.lease!==job.lease||trackedEntry.finishUsed||trackedEntry.force_closing||
             finishSealed.has(job.id)))return {reason:"execution_closed_before_click"};
          if((phase==="identity"||phase==="open_native")&&globalThis.YangmaoIdentityProof&&globalThis.YangmaoIdentityProof.inPage){
            try{
              const [pr]=await chrome.scripting.executeScript({target:{tabId:tab.id,frameIds:[0]},func:globalThis.YangmaoIdentityProof.inPage,args:[expected.account,expected.startURL]});
              if(pr&&pr.result&&typeof pr.result==="object")expected.identity_proof=pr.result;
            }catch(e){}
          }
          const injected=await runInjection(
            chrome.scripting.executeScript({target,func:inspect,args:[phase,input]}),phase);
          [entry]=injected;
        }catch(error){
          if(isInjectionTimeout(error)){
            // 注入永悬已被拦截:页面/实例 JS 面冻结(或文档已死)。读路径
            // 与写路径统一按「注入不可达」返回;上层依据相位语义决定
            // not_submitted/unknown——写相位(act/upload/open_native 等)
            // 的 view 失败本来就走 unknown 分支,不会假阴性。
            return {reason:"script_injection_timeout",stage:phase,budget_ms:injectionBudget(phase)};
          }
          throw error;
        }
        if(fixed&&(entry?.frameId!==0||entry.documentId!==fixed))return {reason:"composer_document_changed"};
        if(["open_native","composer","bind_composer_document","rebind_filled_composer"].includes(phase)&&entry?.frameId===0&&entry.result)
          return {...entry.result,documentId:entry.documentId};
        // 原帖文档绑定:进入 public 相位的注入只要结果不是
        // public_target_changed,就证明它已越过 inspect 里的
        // location.href===permalink 守卫——注入所在的文档就是原帖文档。
        // 正文/链接核实失败(original_post_not_verified 等)同样是这个
        // 文档;正文核实是否通过是独立问题,不影响归属重绑。导航到原帖后
        // 撰写页文档已灭失,这里立即把台账重绑到真实原帖文档,否则下次
        // 对账会拿撰写页文档核验失败,误判 document_unreachable 再开新页。
        if(phase==="public"&&entry?.result&&entry.documentId&&
           !["public_target_changed","page_script_exception"].includes(entry.result.reason)){
          publicDocument=entry.documentId;
          if(tabLedger&&typeof known==="string")
            void tabLedger.annotate(tab.id,{url:known,document_id:entry.documentId}).catch(()=>{});
        }
        if(daily&&profileRead&&!dailyProfileDocument&&entry?.frameId===0&&entry.documentId&&entry.result&&
           !["public_target_changed","page_script_exception"].includes(entry.result.reason)){
          dailyProfileDocument=entry.documentId;
          if(tabLedger)await tabLedger.annotate(tab.id,{url:expected.origin+"/"+expected.account.slice(1),document_id:dailyProfileDocument},
            {expectedLane:"short",expectedKey:String(job.id)}).catch(()=>{});
        }
        if(phase==="prepare_text"&&entry?.result?.focused)return {...entry.result,documentId:entry.documentId};
        // 文档身份随结果透传(12-13 回收缺陷配套):published_profile 扫描
        // 需要它向台账重绑——整页 reload 后撰写期文档已灭失,不带上
        // documentId 上层没有任何重绑依据。元数据进结果对象不进业务
        // 语义,相位判定只看原有键。
        return entry?.result?{...entry.result,documentId:entry.documentId}:{reason:"script_result_missing",phase};
      }catch(error){
        let tabObservation=null;
        try{const ownTab=await chrome.tabs.get(tab.id);tabObservation={url:ownTab.url||null,pendingUrl:ownTab.pendingUrl||null,status:ownTab.status||null,active:ownTab.active===true};}catch(e){tabObservation={err:String(e?.message||e).slice(0,80)};}
        return {reason:"script_dispatch_exception",exception:{
          phase,name:String(error?.name||"Error").slice(0,80),message:String(error?.message||error).slice(0,220)
        },tab_observation:tabObservation};
      }
    }
    async function until(phase,predicate,input=expected,limit=24,onRound=null){
      let value={},lastException;
      for(let i=0;i<limit;i++){
        await waiting(500);
        if(executeWindowEnd!==null&&Date.now()>=executeWindowEnd)
          return {...value,reason:"execution_window_elapsed",stage:phase};
        value=await view(phase,input);
        // 逐轮观察钩子（issue #346）：toast 等实况证据生命周期短于整个
        // 轮询窗,只在末轮读快照必然漏采;钩子只做采集,不影响相位判定。
        if(onRound)try{await onRound(value);}catch{}
        if(value.exception)lastException=value.exception;
        if(value.reason==="page_script_exception")return value;
        // 冻结三件套:注入超时说明页面/实例 JS 面已死,重试注进去
        // 同样永悬——立即返回不再烧执行窗,由上层按相位语义判死或落
        // unknown。
        if(value.reason==="script_injection_timeout")return value;
        if(value.stop||predicate(value))return value;
      }
      return {...value,exception:value.exception||lastException};
    }
    async function stableComposer(key){
      let previous=null, streak=0, value={};
      for(let i=0;i<24;i++){
        await waiting(500);
        value=await view("composer");
        if(value.reason==="page_script_exception")return value;
        if(value.reason==="script_injection_timeout")return value;
        if(value.stop)return value;
        if(["wrong_account","composer_ambiguous","editor_changed_after_text_input"].includes(value.reason))return value;
        const signature=key(value);
        streak=signature===null?0:signature===previous?streak+1:1;
        previous=signature;
        if(streak>=3)return {...value,stable:true};
      }
      return value;
    }
    if(job.purpose!=="reconcile"){
      // mutation 取证挂接(r26 裁定 A):发布路径一律挂取证,先于任何
      // 上传/输入动作;对账路径只读历史,稍后按需挂(挂不上不拦)。
      // 挂不上=没有证据,绝不降级成无取证提交,按既有
      // upload_capture_unavailable 语义硬停 not_submitted。
      capture=createUploadCapture();
      mark("capture_created");
      try{await capture.attach(tab.id);}
      catch(error){
        capture=null;
        mark("capture_attach_failed",{err:String(error?.message||error).slice(0,120)});
        return finish("not_submitted",{reason:"upload_capture_unavailable",stage:"capture_attach",
          detail:String(error?.message||error).slice(0,160)});
      }
      if(reuse){
        const observed=await view("observe_prepared",{...expected,reuse:true});
        if(observed.stop)return finish("access_stop",observed.stop);
        if(observed.reason!=="prepared_image_observed")
          return finish("not_submitted",{...observed,reason:observed.reason||"prepared_tab_changed",stage:"existing_attachment"});
        await send({action:"begin_rebind",...core,tab_id:tab.id,document_id:reuse.document_id});
        const removed=await view("rebind_prepared",{...expected,reuse:true,previewSrc:observed.previewSrc});
        if(removed.stop)return finish("access_stop",removed.stop);
        if(!removed.removedRequested)return finish("not_submitted",{reason:removed.reason||"attachment_not_removed",stage:"rebind"});
        const cleared=await stableComposer(x=>x.textMatches&&x.attachmentCount===0&&!x.uploadError?"attachment_cleared":null);
        if(cleared.stop)return finish("access_stop",cleared.stop);
        if(!cleared.stable)return finish("not_submitted",{reason:"attachment_not_removed",stage:"rebind"});
      }else{
      await chrome.tabs.update(tab.id,{url:expected.startURL});
      if(tabLedger)await tabLedger.annotate(tab.id,{url:expected.startURL}).catch(()=>{});
      // 12-23 r137：确认导航真的发起（最长30s，url 离开 about:blank 或出现 pendingUrl 即通过）；
      // 没发起则早退并带 tab 实况，不再空转 120 轮身份等待。
      try{
        let navSeen=false,lastTab=null;
        for(let k=0;k<60;k++){
          await waiting(500);
          lastTab=await chrome.tabs.get(tab.id);
          if((lastTab.url&&lastTab.url!=="about:blank")||lastTab.pendingUrl){navSeen=true;break;}
        }
        if(!navSeen)return finish("not_submitted",{reason:"tab_navigation_not_started",stage:"identity",tab_observation:{url:lastTab?.url||null,pendingUrl:lastTab?.pendingUrl||null,status:lastTab?.status||null}});
      }catch(e){}
      // 身份相位的等待与初始撰写挂载同一先例(#11:首页应用壳在伴随性
      // 子请求受限下可能迟渲染,固定 24 轮约 12 秒不足以容纳;但慢渲染
      // 是假设不是实锤,故等待只是给它空间,不作根因断言)。边界与撰写
      // 挂载相同:本单剩余执行窗(deadline,服务端结算的同一时间)与有
      // 界本地等待;到位即返回,不按轮数判死,不重开不刷新。账号错位
      // 立即中止——那不是慢,继续等无意义。无关的 page_api 429 记窄账
      // 随回执上交,从未冻结任何一步,也不触发重试。
      const identityWait=(deadlineMs=>{
        const LOCAL_WAIT_ROUNDS=120;
        const startedAt=Date.now();
        return async()=>{
          let iterations=0,lastException,value={};
          for(;;){
            iterations++;
            await waiting(500);
            value=await view("identity");
            // 同型暴露(与 composer 挂载同构,一并覆盖):身份探测
            // 等待循环也是 deadline 级长窗,每拍必须有脉搏。
            mark("identity_wait_poll",{iteration:iterations});
            if(value.exception)lastException=value.exception;
            if(value.reason==="page_script_exception"||value.stop)return value;
            if(value.proofReady||value.reason==="wrong_account")return value;
            const windowLeft=Number.isFinite(deadlineMs)?deadlineMs-Date.now():Infinity;
            if(iterations>=LOCAL_WAIT_ROUNDS||windowLeft<=500)return {...value,
              exception:value.exception||lastException,
              mount_observation:{iterations,elapsed_ms:Date.now()-startedAt,
                bound:iterations>=LOCAL_WAIT_ROUNDS?"local_wait":"execution_window"}};
          }
        };
      })(Date.parse(job.deadline));
      const here=await identityWait();
      if(here.stop)return finish("access_stop",here.stop);
      if(!here.proofReady)return finish("not_submitted",{...here,stage:"identity",reason:here.reason||"home_account_unconfirmed",
        mount_observation:here.mount_observation,exception:here.exception});
      composeOpening=watchShortCompose(tab.id,windowId,expected.startURL,expected.origin+expected.composePath);
      const open=await view("open_native");
      if(open.stop)return finish("access_stop",open.stop);
      if(!open.opened||typeof open.documentId!=="string")
        return finish("not_submitted",{...open,stage:"open_native",reason:open.reason||"native_compose_unconfirmed"});
      // 初始撰写打开的等待:#11 证明编辑器挂载可能迟到(懒块加载),
      // 但静止的页面结构不能证明懒块不会再到——慢块在静止数秒后到达
      // 正是必须容纳的情形,故不按结构不变提前判死。等待只受两个客观
      // 边界约束:本单剩余执行窗(deadline,服务端结算的同一时间)和
      // 有界本地等待。就位即返回,不重开不刷新;耗尽时记未就位,
      // 实际耗时与稳定轮数只作观测随回执,不编造根因。
      const mountWait=(deadlineMs=>{
        // 本地等待上限:旧固定 24 轮(约 17 秒)被 #11 证明不足以容纳慢
        // 挂载;此值是实现选择而非平台文献,明显覆盖慢网络又不至于让
        // 死标签占用执行窗。执行窗约束优先于它。
        const LOCAL_WAIT_ROUNDS=120;
        let lastSignature=null,stable=0,iterations=0,targetDocument=null;
        const startedAt=Date.now();
        return async()=>{
          let lastException;
          for(;;){
            iterations++;
            await waiting(500);
            let value=await view("composer");
            // 进步心跳粒度(CTO msg_ee16bc344c94):composer 挂载轮询
            // 每拍打点——执行窗可达 deadline 级,等待过程必须有脉搏。
            mark("composer_mount_poll",{iteration:iterations});
            if(value.exception)lastException=value.exception;
            if(value.reason==="page_script_exception"||value.stop)return value;
            if(value.reason==="script_injection_timeout")return value;
            const doc=value.documentId;
            if(doc&&targetDocument&&doc!==targetDocument)
              return {reason:"composer_document_changed",diagnostics:{...value.diagnostics,replaced_again:true}};
            if(doc&&value.diagnostics?.location_href===expected.origin+expected.composePath){
              composeNavigation={type:doc===open.documentId?"same_document":"top_level",
                home_document_id:open.documentId,composer_document_id:doc,rebound:false};
              if(doc!==open.documentId&&value.reason==="composer_document_changed"&&value.diagnostics.proof_present===false){
                targetDocument=doc;
                if(await composeOpening.accepts()){
                  value=await view("bind_composer_document",expected,doc);
                  if(value.rebound)composeNavigation.rebound=true;
                }
              }
            }
            if(value.stop)return value;
            if(value.editor){
              if(typeof doc!=="string"||!await composeOpening.accepts())return {reason:"composer_document_changed",diagnostics:value.diagnostics};
              if(!composeNavigation)composeNavigation={type:doc===open.documentId?"same_document":"top_level",
                home_document_id:open.documentId,composer_document_id:doc,rebound:false};
              composeDocument=doc;
              return value;
            }
            if(["wrong_account","composer_ambiguous","draft_already_populated"].includes(value.reason))return value;
            // 稳定轮数只是观测:签名不变说明页面结构此刻没在变,慢块
            // 仍可能随后到达——记录它供判读,绝不按它判死。
            const signature=value.diagnostics?.mount_signature||null;
            stable=signature&&signature===lastSignature?stable+1:signature?1:0;
            lastSignature=signature||lastSignature;
            const windowLeft=Number.isFinite(deadlineMs)?deadlineMs-Date.now():Infinity;
            const exhausted=iterations>=LOCAL_WAIT_ROUNDS||windowLeft<=500;
            if(exhausted)return {...value,
              exception:value.exception||lastException,
              mount_observation:{iterations,elapsed_ms:Date.now()-startedAt,stable_rounds:stable,
                bound:iterations>=LOCAL_WAIT_ROUNDS?"local_wait":"execution_window"}};
          }
        };
      })(Date.parse(job.deadline));
      const visible=await mountWait();
      composeOpening.dispose();composeOpening=null;
      if(visible.stop)return finish("access_stop",visible.stop);
      if(!visible.editor)return finish("not_submitted",{reason:visible.reason||"composer_unconfirmed",stage:"composer",
        diagnostics:visible.diagnostics,mount_observation:visible.mount_observation,exception:visible.exception});
      const fill=await view("prepare_text");
      if(fill.stop)return finish("access_stop",fill.stop);
      if(!fill.focused||typeof fill.documentId!=="string")
        return finish("not_submitted",{reason:fill.reason||"text_input_unconfirmed",stage:"text",exception:fill.exception});
      composerInput={surface:fill.composerSurface,focus_bound:true,text_verified:false};
      // 编辑器就位即业务证明的地址:撰写覆盖层 URL 由 prepare_text 的
      // 成功本身就是证据(wrong_composer 检查在同一注入里),文档绑定
      // 此刻记下,后续关闭核验按它进行。
      if(tabLedger)await tabLedger.annotate(tab.id,{url:expected.origin+expected.composePath,document_id:fill.documentId}).catch(()=>{});
      // 逐字真实键盘输入,每字之后校验编辑器净增长;任何一字不符立即
      // 停住,绝不在已损坏的草稿上继续打字。
      let typing;
      try{
        possibleDraftEdit=true;
        typing=await typeComposerBody(tab.id,expected.body,{stopCheck:checked,
          documentId:fill.documentId,identity:{origin:expected.origin,composePath:expected.composePath,
            account:expected.account,nonce:expected.nonce,identity_src:expected.identity_src,identity_proof:expected.identity_proof}});
      }catch(error){
        return finish("not_submitted",{reason:"input_debugger_unavailable",stage:"text",
          detail:String(error?.message||error).slice(0,180)});
      }
      if(typing.stop)return finish("access_stop",typing.stop);
      if(!typing.textSent)return finish("not_submitted",{reason:typing.reason||"typed_body_mismatch",
        stage:typing.stage||"text",detail:{got:typeof typing.got==="string"?typing.got.slice(0,200):typing.got,
          typed_chars:typing.typed?.length??null,editor_length:typing.length??null,...(typing.observation?{difference_observation:typing.observation}:{})}});
      const written=await stableComposer(x=>x.textMatches?"exact_body":null);
      if(written.stop)return finish("access_stop",written.stop);
      if(!written.stable)return finish("not_submitted",{reason:written.reason||
        (written.unexpectedTextNodes?"unexpected_raw_text":"body_not_stable_or_mismatched"),stage:"text",exception:written.exception});
      composerInput.text_verified=true;
      }
      let orderedUpload=null;
      // 短帖上传终局门禁（issue #350）：blob 预览先行渲染，绝不代表
      // upload.x.com 管线终局。单图/多图共用同一链路证据裁决——INIT
      // 精确字节+MIME 或 FINALIZE md5 绑链、FINALIZE 2xx 齐全、处理
      // complete/succeeded 或管道静默 3 秒兜底；任何一环不齐都在提交
      // 意图落账前 fail-closed 为 not_submitted。证据字段随成功/失败
      // 同形上交，两个分支不得各自发明一套口径。
      const awaitShortUploads=async(mediaList)=>{
        const bind=globalThis.YangmaoUploadBind;
        const diag=[];
        let lastSignature=null,frozenRounds=0;
        const failClosed=async(reason,extra={})=>({
          reason,stage:"upload_finalize",
          upload_counts:capture.uploadCounts(),
          upload_diag:diag.slice(-8),
          upload_evidence:bind.compactUploadEvidence(await capture.uploadEvidence()),
          ...extra});
        for(let round=0;round<240;round++){
          if(checked())return {stop:checked()};
          const evidence=await capture.uploadEvidence();
          const counts=capture.uploadCounts();
          const collected=bind.collectUploadChains(evidence);
          const binding=bind.bindChains(mediaList.map(m=>({md5:m.md5,bytes_len:m.bytes_len,mime:m.mime})),collected.chains);
          const badResponses=Object.entries(counts.responses||{})
            .filter(([status])=>!(Number(status)>=200&&Number(status)<300))
            .map(([status,n])=>({status:Number(status),count:n}));
          const boundIds=new Set(binding.positions.filter(p=>p.bound).map(p=>p.media_id));
          const boundChains=collected.chains.filter(c=>boundIds.has(c.media_id));
          const failedChains=boundChains.filter(c=>c.processing==="failed");
          const lastActivity=Math.max(0,...collected.chains.map(c=>c.last_activity_at||0),...evidence.map(e=>e.at||0));
          const silentMs=lastActivity?Date.now()-lastActivity:0;
          const processingOk=boundChains.length>0&&boundChains.every(c=>
            c.processing==="complete"||c.processing==="succeeded"||
            (c.processing!=="failed"&&silentMs>=3000));
          const finalizeOk=boundChains.length>0&&boundChains.every(c=>
            c.finalize&&typeof c.finalize.status==="number"&&c.finalize.status>=200&&c.finalize.status<300);
          const ready=binding.all_bound&&!collected.contradictions.length&&!badResponses.length&&finalizeOk&&processingOk;
          const uploadsTotal=counts.init+counts.append+counts.finalize+counts.other;
          diag.push({round,at:Date.now(),init:counts.init,append:counts.append,finalize:counts.finalize,
            md5_sessions:counts.md5_sessions,chains:collected.chains.length,bound:binding.all_bound,
            processing:boundChains.map(c=>c.processing).join(","),silent_ms:silentMs,
            contradictions:collected.contradictions.length,bad_responses:badResponses.length});
          if(ready)return {ready:true,rounds:round+1,finalize_ms_span:counts.finalize_ms_span??null,
            media_ids:binding.positions.map(p=>p.media_id),chain_proof:binding.positions.map(p=>p.chain||null),
            processing:binding.positions.map(p=>p.processing||null),
            upload_counts:counts,upload_diag:diag.slice(-8),
            upload_evidence:bind.compactUploadEvidence(evidence)};
          if(failedChains.length)return failClosed("upload_processing_failed",
            {failed_media_ids:failedChains.map(c=>c.media_id)});
          if(uploadsTotal===0&&round>=20)return failClosed("upload_never_started");
          const signature=uploadsTotal+"/"+counts.finalize+"/"+collected.chains.length+"/"+boundChains.map(c=>c.processing).join(",");
          frozenRounds=signature===lastSignature?frozenRounds+1:0;
          lastSignature=signature;
          if(uploadsTotal>0&&frozenRounds>=30)return failClosed("upload_finalize_unconfirmed");
          if(executeWindowEnd!==null&&Date.now()+500>=executeWindowEnd)break;
          await waiting(500);
        }
        return failClosed("upload_finalize_unconfirmed");
      };
      const composerMediaReady=value=>{
        if(isOrdered)return (value?.image_count??0)===orderedApproved.length&&value?.image_loaded===true;
        if(media)return (value?.image_count??0)>=1&&value?.image_loaded===true;
        return true;
      };
      // 有序多图装版(2026-12-05 两段式裁定):上传后只确认瓷砖渲染与上传
      // 管线静默,不再维持连续性链与节点证明状态机;逐位位置事实(加载/
      // 尺寸/源字节 SHA)留作证据随回执上交。上传会话绑定按内容 md5 归位,
      // 只用于发后核验的数值 ID 对照与诊断对账,不再是提交门禁。
      const orderedObserve=async()=>{
        // 发前不再有连续性/绑定门禁(2026-12-05 CTO 裁定):装版观察只做
        // 一件事——确认瓷砖渲染完成且上传管线静默,然后放行提交;真伪裁决
        // 全部交给发后公开回读与删除流程。逐轮过程取证仍然保留,失败结算时
        // 它是区分「派发未发生」「派发后管道中断」「瓷砖存在但取证读不到」
        // 的唯一证据;成功路径不进回执,不扩散体积。
        const diag=[];
        let quiescent=0,lastSignature=null,lastObs=null;
        for(let round=0;round<40;round++){
          if(checked())return {stop:checked()};
          const obs=await view("composer");
          // 进步心跳粒度(CTO msg_ee16bc344c94):附件上传等待循环每拍。
          mark("upload_wait_round",{round});
          if(obs.stop)return obs;
          if(obs.reason==="page_script_exception")return obs;
          lastObs=obs;
          const counts=capture?capture.uploadCounts():null;
          diag.push({round,
            at:Date.now(),
            tiles:obs.orderedTiles?obs.orderedTiles.map((t,i)=>({position:i+1,
              loaded:t.loaded,complete:t.img_complete,nw:t.img_nw,nh:t.img_nh,
              src_kind:t.src_kind,sha:t.sha?1:0,sha_fetch_error:t.sha_fetch_error||null})):null,
            dom:obs.orderedDiag||null,
            uploads:counts});
          // 阶段时间戳回填:首次有附件节点与首个上传 INIT 各只落一次,
          // 它们的差值就是「注入后到管道醒来」的真实延迟分布。
          if(orderedTimeline){
            if(orderedTimeline.first_tile_at===null&&obs.orderedDiag&&obs.orderedDiag.tileImages>0)
              orderedTimeline.first_tile_at=Date.now();
            if(orderedTimeline.first_init_at===null&&capture){
              const initAt=counts.first_init_at;
              if(initAt!==null)orderedTimeline.first_init_at=initAt;
            }
          }
          if(obs.orderedTiles){
            orderedTileFacts=obs.orderedTiles;
            // 就绪 = 瓷砖全部加载 + 无上传报错 + 上传管线静默:FINALIZE 齐
            // 或连续两轮瓷砖/计数不变。复用媒体的场景上传会话可能为零,
            // 但瓷砖渲染与加载不变同样是「平台已消化这批输入」的实证;
            // 慢速网络下计数逐轮变化,静默计清零重新等,不超窗就继续。
            const allLoaded=obs.orderedTiles.length===orderedApproved.length&&
              obs.orderedTiles.every(t=>t.loaded)&&composerMediaReady(obs);
            if(allLoaded&&!obs.uploadError&&obs.ready){
              const uploadsTotal=(counts?.init||0)+(counts?.append||0)+(counts?.finalize||0);
              const loadedCount=obs.orderedTiles.filter(t=>t.loaded).length;
              const signature=[obs.orderedTiles.length,loadedCount,uploadsTotal].join("/");
              const finalizeDone=(counts?.finalize||0)>=orderedApproved.length;
              quiescent=finalizeDone||signature===lastSignature?quiescent+1:0;
              lastSignature=signature;
              if(quiescent>=2)return {...obs,ready:true,orderedReady:true};
            }else{
              quiescent=0;lastSignature=null;
            }
          }else{
            // 批次漂移(异步替换跨越采集)时取证读不到逐位事实:保持
            // 不提交,但不再有连续性链需要作废——下一轮稳定后照常重判。
            quiescent=0;lastSignature=null;
          }
          if(["wrong_account","composer_ambiguous","editor_changed_after_text_input"].includes(obs.reason))return obs;
          await waiting(500);
        }
        if(orderedTimeline)orderedTimeline.terminal_at=Date.now();
        return {reason:lastObs&&!composerMediaReady(lastObs)?"composer_media_not_ready":"ordered_upload_not_ready",
          ordered_diag:diag.slice(-6),diag_rounds:diag.length};
      };
      // 有序多图上传前必须先挂上网络取证:FINALIZE 会话只存在上传后
      // 几秒到十几秒的窗口里,上传一旦派发再挂取证就来不及。取证本身
      // 挂不上(调试器占用等)就是没有证据——这类单绝不降级成无绑定
      // 提交,如实停在未提交。
      let orderedTimeline=null;
      if(isOrdered&&!reuse){
        // 取证已在 publish 公共段全量挂上(r26 裁定 A),此处不再重挂;
        // capture 一定在场——缺席时公共段已硬停,走不到这里。
        possibleDraftEdit=true;
        // 执行阶段时间线(诊断):挂取证/注入/终态由 worker 侧记录,
        // 首次附件出现、首个 INIT 在观察循环里以捕获时间戳落位。
        // job_id/tab_id 冗余写入,跨层拼证据时不需要回查外层信封。
        orderedTimeline={job_id:job.id,tab_id:tab.id,capture_attach_at:Date.now(),upload_inject_at:null,
          first_tile_at:null,first_init_at:null,terminal_at:null};
        const upload=await view("upload",{...expected,orderedMedia:orderedList});
        if(upload.stop)return finish("access_stop",upload.stop);
        orderedUpload=upload;
        orderedTimeline.upload_inject_at=Date.now();
        mark("upload_injected");
        if(!upload.imageSent){mark("upload_not_sent",{reason:upload.reason||null});return finish("not_submitted",{reason:upload.reason||"image_upload_unconfirmed",stage:"image_upload",exception:upload.exception,
          ...(upload.injected_files?{injected_files:upload.injected_files}:{})});}
        mark("upload_sent",{injected:upload.injected_files?upload.injected_files.length:null});
      }else if(media){
        possibleDraftEdit=true;
        const upload=await view("upload",{...expected,media});
        if(upload.stop)return finish("access_stop",upload.stop);
        if(!upload.imageSent){mark("upload_not_sent",{reason:upload.reason||null});return finish("not_submitted",{reason:upload.reason||"image_upload_unconfirmed",stage:"image_upload",exception:upload.exception});}
        mark("upload_sent",{single:true});
      }
      let uploadFinality=null;
      const uploadMedia=isOrdered?orderedApproved:media?[media]:null;
      if(uploadMedia){
        mark("upload_finalize_wait_start",{expected_count:uploadMedia.length});
        uploadFinality=await awaitShortUploads(uploadMedia);
        if(uploadFinality.stop)return finish("access_stop",uploadFinality.stop);
        mark("upload_finalize_gate",{ready:uploadFinality.ready===true,reason:uploadFinality.reason||null,
          rounds:uploadFinality.rounds??null,media_ids:uploadFinality.media_ids||null});
        if(uploadFinality.ready!==true)return finish("not_submitted",{
          reason:uploadFinality.reason||"upload_finalize_unconfirmed",stage:uploadFinality.stage||"upload_finalize",
          upload_counts:uploadFinality.upload_counts||null,upload_diag:uploadFinality.upload_diag||null,
          upload_evidence:uploadFinality.upload_evidence||null,
          ...(uploadFinality.failed_media_ids?{failed_media_ids:uploadFinality.failed_media_ids}:{})});
      }
      const ready=isOrdered?await orderedObserve():await stableComposer(x=>x.ready&&composerMediaReady(x)?(x.previewSrc||"text_only"):null);
      if(!isOrdered)mark("observe_done",{stable:ready.stable===true,text_only:!media,reason:ready.reason||null,
        image_count:ready.image_count??null,image_loaded:ready.image_loaded??null});
      if(isOrdered)mark("observe_done",{proven:!!ready.orderedReady,reason:ready.reason||null,diag_len:Array.isArray(ready.ordered_diag)?ready.ordered_diag.length:null,uploads:capture?capture.uploadCounts():null});
      if(ready.stop)return finish("access_stop",ready.stop);
      if(isOrdered?!ready.orderedReady:!ready.stable){
        const composerMediaFailed=(isOrdered||Boolean(media))&&!composerMediaReady(ready);
        return finish("not_submitted",{exception:ready.exception,reason:ready.reason||
          (composerMediaFailed?"composer_media_not_ready":isOrdered?"ordered_upload_not_ready":
          !ready.textMatches?"text_changed_after_input":media&&!ready.imageReady?"image_preview_unconfirmed":"submit_control_unconfirmed"),
          stage:composerMediaFailed?"composer_media":!ready.textMatches?"text":isOrdered?"ordered_preview":media&&!ready.imageReady?"image_preview":"submit_control",
          composer_media:{image_count:ready.image_count??null,image_loaded:ready.image_loaded??null},
          ...(ready.ordered_diag?{ordered_diag:ready.ordered_diag}:{}),
          ...(orderedTimeline?{timeline:{...orderedTimeline,terminal_at:orderedTimeline.terminal_at||Date.now()}}:{}),
          ...(orderedUpload&&orderedUpload.injected_files?{injected_files:orderedUpload.injected_files}:{}),
          ...(orderedTileFacts?{ordered_tiles:orderedTileFacts}:{})});
      }
      if(job.purpose==="prepare_only")return finish("prepared",{reason:"prefilled_only",media_sha256:media?.sha});
      // Set local uncertainty before asking the server to persist the intent:
      // a lost response can never authorize a click.
      intent=true;
      // 附件证据按原稿已审媒体数分流:有图稿必须是一次成功的原图上传,
      // 纯文字稿声明零附件——服务端按包内媒体数核对,纯文永远不能因为
      // image_count==1 的硬编码而无法落 confirmed。
      const buildOrderedEvidence=()=>{
        // 会话绑定在此刻重算一次(上传管线已静默,绑定是定值):md5 归位
        // 只作发后核验的数值 ID 对照与诊断,服务端不再校验拒绝,原文留存。
        mergeBindings();
        return {kind:"ordered_original_upload",
        empty_before_upload:true,upload_count:1,upload_error:false,
        bound_files:orderedUpload.bound_files,
        upload_sessions:YangmaoUploadBind.collectUploadSessions(capture?capture.uploadRequests():[]).sessions,
        tiles:(orderedTileFacts||[]).map((tl,ti)=>({position:ti+1,
          media_id:tl.media_id||null,chain:tl.chain||null,loaded:tl.loaded,source_sha256:tl.sha||tl.source_sha256||null}))};
      };
      const sharedUploadEvidence=uploadMedia&&uploadFinality?{
        upload_finalize:{ready:true,rounds:uploadFinality.rounds??null,
          finalize_ms_span:uploadFinality.finalize_ms_span??null,
          media_ids:uploadFinality.media_ids||[],chain_proof:uploadFinality.chain_proof||[],
          processing:uploadFinality.processing||[]},
        upload_counts:uploadFinality.upload_counts||null,
        upload_diag:uploadFinality.upload_diag||null,
        upload_evidence:uploadFinality.upload_evidence||null,
        composer_media:{image_count:ready.image_count??null,image_loaded:ready.image_loaded===true}
      }:{};
      const baseEvidence=isOrdered?buildOrderedEvidence():media?{kind:"single_original_upload",source_sha256:ready.uploadedSha,
        empty_before_upload:true,upload_count:1,loaded_count:ready.attachmentCount,upload_error:ready.uploadError,
        source_width:media.width,source_height:media.height,image_width:ready.imageWidth,image_height:ready.imageHeight}
        :{kind:"text_only",attachment_count:ready.attachmentCount,upload_error:ready.uploadError};
      let evidence={...baseEvidence,...sharedUploadEvidence};
      // 预算节奏完全在服务端:装版证据随 intent 上报,服务端预算未到时
      // 回 budget_wait 并留存装版记录;扩展不持计时,只按固定节拍轮询同一
      // 请求。预算到点、过窗、授权变化与否全由本机服务裁定——扩展不封顶
      // 轮询次数,不在浏览器侧裁决「预算永远不来」;唯一的本机界限是服务端
      // 在领取时交付的执行窗截止(deadline),超过它服务端必定拒绝,继续
      // 轮询无意义。断线或浏览器关闭时本单按服务端原意图状态由工作台处理:
      // 有装版记录无意图,过窗由业务时钟结算,不在浏览器重建定时队列。
      // 409 拒绝是服务端已读请求后的决定,事务在写入前被拦,意图确定未落盘,
      // 如实按 not_submitted 交回;网络层异常无法排除响应丢失,沿用 unknown。
      const windowEnd=Date.parse(job.deadline);
      if(!Number.isFinite(windowEnd))return finish("not_submitted",{reason:"invalid_deadline",stage:"submit_intent"});
      const gate=await resolveIntentForAct({send,core,expected,
        ready:{...ready,tab_id:tab.id,document_id:reuse?.document_id||composeDocument},
        media,isOrdered,evidence,orderedApproved,orderedTileFacts,buildOrderedEvidence,
        windowEnd,checked,view,waiting,finish,job,trackedEntry,finishSealed,progress:mark,
        getJobsEntry:()=>jobs.get(job.id),
        recoverComposer:async()=>recoverComposerForBudgetWait({capture,view,expected,media,isOrdered,orderedApproved,reuse,
          setComposeDocument:doc=>{composeDocument=doc;}})});
      if(gate.outcome==="finish")return gate.value;
      const sent=gate.intent;
      filedIntentAt=sent.intent_at;
      // 提交后实况采集（issue #346）：hint 轮询本身是原地不导航的
      // 有界观察,逐轮并集采 toast 文本/错误态/撰写器存亡——成功 toast
      // 链不上 permalink、平台 error toast、零 toast 且撰写器不闭三种
      // 形态在 trace 中首次直接可分,事后不必真机猜点击是否落空。
      const toastUnion=[],errorUnion=[];
      let composerOpenLast=null,toastRounds=0;
      const collectSubmitObserve=value=>{
        if(!value||typeof value!=="object")return;
        for(const t of value.toast_texts||[])if(!toastUnion.includes(t)&&toastUnion.length<6)toastUnion.push(t);
        for(const t of value.error_toasts||[])if(!errorUnion.includes(t)&&errorUnion.length<4)errorUnion.push(t);
        if((value.toast_texts||[]).length||(value.error_toasts||[]).length)toastRounds++;
        if(typeof value.composer_open==="boolean")composerOpenLast=value.composer_open;
      };
      const hinted=await until("hint",x=>originalLink(x.permalink,expected.account),expected,16,collectSubmitObserve);
      if(hinted.stop)return finish("access_stop",hinted.stop);
      known=hinted.permalink;
      if(known)mark("permalink_hint");
      mark("post_submit_observe",{hint_observed:Boolean(known),
        toast_texts:toastUnion,error_toasts:errorUnion,
        composer_open:composerOpenLast,toast_rounds:toastRounds,
        ms_since_intent:Number.isFinite(Date.parse(sent.intent_at))?Date.now()-Date.parse(sent.intent_at):null});
      if(job.purpose!=="reconcile"&&capture){
        let mevEarly=null;
        try{mevEarly=await capture.mutationEvidence();}catch{}
        const resolution=globalThis.YangmaoPostverifyCore.resolveMutationEvidence(mevEarly);
        mark("mutation_resolution",{kind:resolution.kind,mutations:resolution.mutations??null,why:resolution.why||null});
        if(resolution.kind==="conflict"){
          return finish("unknown",{reason:"mutation_evidence_conflict",stage:"mutation_resolve",
            intent_at:sent.intent_at,mutation_resolution:{kind:"conflict",ids:resolution.ids||[],why:resolution.why||null}});
        }
        if(resolution.kind==="direct_read"){
          const directPermalink=expected.origin+"/"+expected.account.slice(1)+"/status/"+resolution.tweet_rest_id;
          if(known&&known!==directPermalink){
            return finish("unknown",{reason:"mutation_hint_conflict",stage:"mutation_resolve",
              intent_at:sent.intent_at,permalink_hint:known,
              mutation_resolution:{kind:"conflict",ids:[resolution.tweet_rest_id],why:"hint_mismatch"}});
          }
          if(!known){known=directPermalink;mark("mutation_direct_read",{rest_id:resolution.tweet_rest_id});}
        }
      }
      if(!known&&(hinted.reason||hinted.exception)){
        mark("hint_unproductive",{reason:hinted.reason||"permalink_unconfirmed",
          exception:typeof hinted.exception==="string"?hinted.exception.slice(0,160):null,
          ms_since_intent:Number.isFinite(Date.parse(sent.intent_at))?Date.now()-Date.parse(sent.intent_at):null});
      }
      if(!known&&Number.isFinite(Date.parse(sent.intent_at))){
        if(checked())return finish("access_stop",checked());
        // 回读重导航(#24 实证根因):个人主页是 SPA,发帖后主页立即可见,
        // 但扫描若持续读同一文档,SPA 不会主动重渲染首屏——逐轮读到的全是
        // intent 之前的旧帖,reads 永远为 0。修复:扫描全程受控重导航,
        // 每次重新进入个人主页强制重新渲染,绝不读后台挂了几十分钟的陈旧
        // 标签。每次重导航等全新文档就位(documentId 变化且行已渲染)再扫,
        // 看不到新帖不是平台没传,是文档没换。
        const profileURL=expected.origin+"/"+expected.account.slice(1);
        mark("profile_rescan_enter");
        await chrome.tabs.update(tab.id,{url:profileURL});
        // 归属跟随导航(12-13 台账堆积事故配套修复):重扫把标签从撰写页
        // 重导航到个人主页,登记地址不跟随的话,收尾关闭与审计核验全部
        // 按 url_drifted 失败——标签永远关不掉,只能留尸。业务导航的每一步
        // 都必须向台账登记,这是归属精确制的既有纪律。
        if(tabLedger)await tabLedger.annotate(tab.id,{url:profileURL}).catch(()=>{});
        let prior=null,reads=0;
        // 唯一候选跨轮观察:有一致候选但轮次不足或末轮页面未证实时,
        // 候选照样随回执落账供人工只读核对;绝不会被当成 permalink 使用。
        let lastCandidate=null,consistentReads=0,lastScan=null,reloads=0,reload_rounds=[];
        // 逐轮有界扫描档案(P0-2,CTO 12-13 二次评审裁):trace 折叠把连续
        // 同型打点合并成一条末轮快照,跨轮轨迹全丢——8 轮 reload 风暴把
        // DOM 越刷越瞎的过程在 trace 里只剩最后一帧。这里按轮各存一行
        // (articles/候选地址/判定 reads/一致性/重载结局),不写进 mark 的
        // 折叠区。轮数受 SCAN_ROUNDS 天然有界,超界(防御)丢中段留两端。
        const roundsLog=[];
        // 有界保留首尾+溢出计数(CTO 12-13 三次评审裁):scan_rounds 默认
        // 96 上限 480,不是个小数——定长截断会把后 48 轮全丢,而 reload
        // 风暴的退化轨迹恰恰在后段。策略:首 12 行原样(进入相是时序
        // 判据),末 24 行滚动保留(结案相必全),中段丢弃如实计数。
        const ROUNDS_HEAD=12,ROUNDS_TAIL=24;
        let roundsDropped=0;
        const roundsPush=rec=>{
          if(roundsLog.length<ROUNDS_HEAD+ROUNDS_TAIL){roundsLog.push(rec);return;}
          roundsLog.splice(ROUNDS_HEAD,1);
          roundsLog.push(rec);
          roundsDropped++;
        };
        // 受控重渲染(#24 实证根因):个人主页是 SPA,发帖后主页立即可见,
        // 但扫描若持续读同一文档,SPA 不会主动重渲染首屏——逐轮读到的全是
        // intent 之前的旧帖,reads 永远为 0。修复:扫描中周期性用
        // chrome.tabs.reload 强制整页重载(X 服务端重渲染时间线,不是 SPA
        // 局部刷新),重载后等标签载完再扫;候选一致性计数从每次重载后
        // 第一份文档起重新累计——重载前的候选与重载后的候选不混算,
        // 三次一致必须在同一轮新文档渲染链内完成。
        const tuning=await verifyTuning();
        const SCAN_ROUNDS=tuning.scan_rounds;
        const scanCtl=globalThis.YangmaoPostverifyCore.scanControllerInit({
          now:Date.now(),windowEnd:executeWindowEnd,scanBudgetMs:tuning.scan_budget_ms,
          reloadCap:tuning.reload_cap,stallRounds:tuning.stall_rounds});
        const scanSnapshot=()=>globalThis.YangmaoPostverifyCore.scanControllerSnapshot(scanCtl);
        const reloadAndSettle=async()=>{
          // 核验时序修复(2026-12-07):单次重载载不完不再是死刑。X 时间线
          // 在慢网络/CDN 抖动下 10 秒载不完是常态,旧实现一次 settle 失败
          // 直接 profile_reload_incomplete 判死——job 103 实测帖已发出仍落
          // unknown。现在按 tuning.reload_retries 追加尝试,全部失败才判死;
          // 每次尝试各自重新触发 reload(标签已在目标页,重复 reload 幂等)。
          // 复核修订(CTO 12-07):一是重载等待中与每次再次 reload 前都透传
          // checked() 停点——命中访问停点立即返回,不再刷新页面;二是
          // reload API 抛错与页面超时区分记录:API 抛错(标签消失/权限
          // 变化)不可能靠重试救回,不盲重试,直接返回 apiError 供判死分流。
          let attempts=0;
          const maxAttempts=1+Math.max(0,tuning.reload_retries);
          while(attempts<maxAttempts){
            const stopBefore=checked();
            if(stopBefore)return {ok:false,stop:stopBefore};
            attempts++;
            // 进步心跳粒度(CTO msg_ee16bc344c94):重载尝试循环内部
            // 打点,settle 等待(最长 settle_ms×尝试数)不再形成心跳真空。
            mark("profile_reload_attempt",{attempt:attempts,of:maxAttempts});
            try{
              await chrome.tabs.reload(tab.id);
            }catch(apiError){
              return {ok:false,apiError:(apiError&&apiError.message)||String(apiError)};
            }
            const settleUntil=Date.now()+tuning.settle_ms;
            for(;;){
              await waiting(400);
              mark("profile_reload_settle",{attempt:attempts});
              const stopDuring=checked();
              if(stopDuring)return {ok:false,stop:stopDuring};
              const live=await chrome.tabs.get(tab.id).catch(()=>null);
              if(live?.pendingUrl)continue;
              // Readiness is DOM hydration: the scan itself only reads mounted
              // articles, so any mounted article proves the scan can see. The
              // load event is not consulted—slow trailing resources hold it
              // back indefinitely while the timeline is already readable.
              try{
                const [probe]=await chrome.scripting.executeScript({target:{tabId:tab.id,frameIds:[0]},
                  injectImmediately:true,
                  func:()=>document.querySelector('article[data-testid="tweet"]')?1:0});
                if(probe?.frameId===0&&probe.result===1)return {ok:true};
                if(probe?.frameId===0&&probe.result===0&&live&&live.status==="complete")return {ok:true};
              }catch{}
              if(Date.now()>settleUntil)break;
            }
          }
          return {ok:false};
        };
        let profileScanDocument=null;
        const scanRound=async()=>{
          const value=await view("published_profile",{...expected,intentAt:sent.intent_at});
          // 无扫描不复用上一轮(CTO 12-13 二次评审裁):view 抛异常或
          // 返回缺 scan 时,上轮数据作废,本轮如实记 null——否则 8 轮
          // 全是第 8 轮的幽灵重播,reload 风暴的诊断价值归零。
          lastScan=null;
          if(value.scan)lastScan={articles_seen:Number.isSafeInteger(value.articles_seen)?value.articles_seen:null,
            marks:value.scan};
          // 文档重绑(12-13 回收缺陷配套):重扫导航与整页 reload 后,撰写期
          // 绑定的文档早已灭失——台账不重绑的话收尾关闭必死 document_unreachable,
          // 落库成功的 unknown 照旧留尸。成功注入本身就是「这个文档此刻
          // 停在个人主页」的证明,随扫描逐轮幂等重绑。
          if(tabLedger&&typeof value.documentId==="string"&&value.documentId!==profileScanDocument){
            profileScanDocument=value.documentId;
            void tabLedger.annotate(tab.id,{url:profileURL,document_id:value.documentId},
              {expectedLane:"short",expectedKey:String(job.id)}).catch(()=>{});
          }
          if(value.reason==="page_script_exception"||value.stop)return {halt:value};
          // 冻结三件套:注入超时=渲染面已死,扫描重试无意义,立即终止
          // 并落 unknown(此相在提交之后,点击副作用可能已发生)。
          if(value.reason==="script_injection_timeout")return {halt:value};
          if(value.reason==="profile_post_ambiguous")return {halt:{...value,ambiguous:true}};
          const link=originalLink(value.candidate_url,expected.account)?value.candidate_url:null;
          reads=link&&link===prior?reads+1:link?1:0;
          if(link){consistentReads=link===lastCandidate?consistentReads+1:1;lastCandidate=link;}
          prior=link;
          return {halt:null,matched:reads>=3};
        };
        let found=null,halted=null;
        for(let round=1;round<=SCAN_ROUNDS&&!found&&!halted;round++){
          if(checked()){halted={stop:checked()};break;}
          // 12-23 r144：预检不能把 prevArticles 冲成 null。旧调用不带 articles_seen，scanControllerRound
          // 会把 prevArticles 写为 null；随后正式调用的 6 !== null 每轮都被当「内容面变化」刷新 lastChangeRound，
          // 导致 stalledFor 永远 0、控制器永不发 reload（job499 实证 rounds96/reloads0）。预检复用上一轮读数。
          const pre=globalThis.YangmaoPostverifyCore.scanControllerRound(scanCtl,{round,now:Date.now(),
            articles_seen:Number.isSafeInteger(lastScan?.articles_seen)?lastScan.articles_seen:null});
          if(pre.action==="halt"){halted={reason:pre.halt.reason,controller:pre.halt};break;}
          await waiting(500);
          const r=await scanRound();
          const ctlVerdict=r.halt?null:globalThis.YangmaoPostverifyCore.scanControllerRound(scanCtl,{
            round,now:Date.now(),
            articles_seen:Number.isSafeInteger(lastScan?.articles_seen)?lastScan.articles_seen:null,
            candidate:Boolean(prior),reads,stop:checked()||null});
          // 进步心跳(CTO msg_ee16bc344c94 粒度硬前置):每轮扫描结束
          // 即 mark——慢网络下重扫合法跑 5-8 分钟,循环内不打点会被
          // 看门狗在第五分钟当悬挂误杀。判据是进步不是耗时。
          // 逐轮诊断(P0-2,12-13 失明事故):行数(渲染面是否退化)、候选与
          // 一致性计数随每轮落库——reload 风暴是否把页面越刷越瞎,靠
          // articles_seen 跨轮轨迹一锤定音,不用再猜。
          mark("profile_rescan_round",{round,
            articles_seen:Number.isFinite(lastScan?.articles_seen)?lastScan.articles_seen:null,
            candidate:prior?1:0,consistent:consistentReads});
          // 判定用计数是 reads(跨轮连续同链计数),不是 consistentReads
          // (reload 清零边界内计数)——两个量一起如实落档案,不再只留其一。
          const roundRec={round,at:Date.now(),
            articles_seen:Number.isFinite(lastScan?.articles_seen)?lastScan.articles_seen:null,
            scan_present:Boolean(lastScan),
            candidate_url:prior||null,reads,consistent:consistentReads,
            halt:r.halt?String(r.halt.reason||r.halt.stop?.reason||"halt").slice(0,80):null,
            matched:r.matched===true,reload:null};
          if(r.halt){roundsPush(roundRec);halted=r.halt;break;}
          if(r.matched){roundsPush(roundRec);found={candidate_url:prior};break;}
          if(ctlVerdict&&ctlVerdict.action==="halt"){
            roundRec.controller=ctlVerdict.halt.reason;
            roundsPush(roundRec);
            if(ctlVerdict.halt.reason==="access_stop")halted={stop:checked()||{reason:"rate_limit",http_status:429},controller:ctlVerdict.halt};
            else halted={reason:ctlVerdict.halt.reason==="window_elapsed"?"profile_scan_window_elapsed":ctlVerdict.halt.reason,stage:"published_profile",controller:ctlVerdict.halt};
            break;
          }
          if(ctlVerdict&&ctlVerdict.action==="reload"&&round<SCAN_ROUNDS){
            reloads++;reload_rounds.push(round);
            // 重载即新一轮渲染:计数清零,候选若在重载前后同一地址,
            // 也必须在新文档里重新连续读到三次,旧文档的读数不继承。
            prior=null;reads=0;
            globalThis.YangmaoPostverifyCore.scanControllerReloaded(scanCtl);
            const settled=await reloadAndSettle();
            // 复核修订(CTO 12-07):停点、API 抛错、页面载不完三路分流——
            // 停点走 access_stop 不计时序失败;API 抛错(profile_reload_error)
            // 与页面超时(profile_reload_incomplete)分开记录,不混淆根因。
            mark("profile_reload_done",{round,reloads});
            if(settled.stop){roundRec.reload={outcome:"access_stop"};roundsPush(roundRec);halted={stop:settled.stop};break;}
            if(settled.apiError){roundRec.reload={outcome:"api_error"};roundsPush(roundRec);halted={reason:"profile_reload_error",stage:"published_profile",exception:settled.apiError};break;}
            if(!settled.ok){roundRec.reload={outcome:"incomplete"};roundsPush(roundRec);halted={reason:"profile_reload_incomplete",stage:"published_profile"};break;}
            roundRec.reload={outcome:"ok"};
          }
          roundsPush(roundRec);
        }
        // 停点结案也须带上逐轮档案(CTO 12-13 三次评审裁):access_stop
        // 直接返回时,此前轮次已记的 reload.outcome 不许丢。档案随
        // 回执顶层附带,不动停点对象自身的语义字段。
        if(halted&&halted.stop)return finish("access_stop",{...halted.stop,
          rounds_detail:{log:roundsLog,dropped_middle:roundsDropped},scan_budget:scanSnapshot()});
        if(halted)return finish("unknown",{reason:halted.reason||"profile_post_not_verified",
          stage:"published_profile",exception:halted.exception,
          candidate_url:lastCandidate,candidate_consistent_reads:consistentReads,
          scan:lastScan||halted.scan||null,hint_observed:false,
          rounds_detail:{log:roundsLog,dropped_middle:roundsDropped},
          scan_budget:scanSnapshot(),
          profile_rescan:{reloads,rounds:reload_rounds}});
        if(!found)return finish("unknown",{
          reason:"profile_post_not_verified",stage:"published_profile",
          candidate_url:lastCandidate,candidate_consistent_reads:consistentReads,
          scan:lastScan||null,hint_observed:false,
          rounds_detail:{log:roundsLog,dropped_middle:roundsDropped},
          scan_budget:scanSnapshot(),
          profile_rescan:{reloads,rounds:reload_rounds}});
        known=found.candidate_url;
        mark("profile_rescan_found",{reloads,rounds:reload_rounds.length});
      }
    }else{
      known=job.permalink;
      if(daily&&!known){
        const profileURL=expected.origin+"/"+expected.account.slice(1);
        if(checked())return finish("access_stop",checked());
        await chrome.tabs.update(tab.id,{url:profileURL});
        if(tabLedger)await tabLedger.annotate(tab.id,{url:profileURL}).catch(()=>{});
        let navigationSeen=false,lastTab=null;
        for(let k=0;k<60;k++){
          await waiting(500);
          lastTab=await chrome.tabs.get(tab.id).catch(()=>null);
          if((lastTab?.url&&lastTab.url!=="about:blank")||lastTab?.pendingUrl){navigationSeen=true;break;}
          if(Date.now()>=Date.parse(job.readback_deadline))break;
        }
        if(!navigationSeen)return finish("unknown",{reason:"tab_navigation_not_started",stage:"published_profile",
          tab_observation:{url:lastTab?.url||null,pendingUrl:lastTab?.pendingUrl||null,status:lastTab?.status||null,active:lastTab?.active===true}});
        const profileExpected={...expected,intentAt:filedIntentAt};
        let observed={},complete=true;
        const pages=[];
        // Older attempts can be far below the first few screens. Continue only
        // while verified account timestamps move towards the target window.
        let oldest=null,lastProgress=0;
        for(let page=0;page<24;page++){
          observed=await until("published_profile",x=>x.candidate_url||x.reason==="profile_post_ambiguous",
            profileExpected,page===0?12:4);
          if(observed.stop)return finish("access_stop",observed.stop);
          const rows=observed.scan||[];
          pages.push({articles:observed.articles_seen??null,scan:rows,reason:observed.reason});
          complete=complete&&observed.reason==="profile_post_not_verified"&&rows.length>0&&
            rows.length===observed.articles_seen&&rows.every(r=>["body","time"].includes(r.via));
          if(observed.reason==="profile_post_ambiguous")break;
          if(originalLink(observed.candidate_url,expected.account)){known=observed.candidate_url;break;}
          if(Number.isFinite(observed.oldest)&&(oldest===null||observed.oldest<oldest)){
            oldest=observed.oldest; lastProgress=page;
          }
          if(page>=5&&(oldest===null||oldest<=Date.parse(job.latest_publication_at)||page-lastProgress>=3))break;
          if(page===23)break;
          const move=await view("published_profile_scroll",profileExpected);
          if(move.stop)return finish("access_stop",move.stop);
          if(!move.moved){if(move.reason)complete=false;break;}
        }
        if(!known){
          const beforeTarget=oldest!==null&&oldest>Date.parse(job.latest_publication_at);
          return finish("unknown",{reason:beforeTarget?"profile_window_not_reached":
            complete?"profile_scan_no_match":observed.reason||"profile_read_unconfirmed",
            stage:"published_profile",oldest_seen_ms:oldest,scan:observed.scan,pages});
        }
      }
    }
    const settledReadback=await settlePublishedReadback({
      job,expected,known,intentAt:filedIntentAt,deadline:job.deadline,daily,capture,finish,mark,checked,
      isOrdered,mergeBindings,
      readPost:async(input,limit,onRound)=>{
        return await until("public",x=>x.media_verified===true,input,limit,onRound);
      },
      onPublicReload:()=>{publicDocument=null;},
      navigate:async(url,t)=>{
        if((await chrome.tabs.get(t.id)).url!==url){
          if(isOrdered&&!capture){capture=createUploadCapture();try{await capture.attach(t.id);}catch{capture=null;}}
          await chrome.tabs.update(t.id,{url});
          if(tabLedger)await tabLedger.annotate(t.id,{url}).catch(()=>{});
        }
      },
      annotate:async(url,t,ledger)=>{publicDocument=publicDocument||null;},
      now:Date.now,waiting,view,
      orderedTileFacts,orderedApproved,
      tab,tabLedger,
    });
    publicDocument=settledReadback.doc||publicDocument;
    const booked=settledReadback.booked;
    if(publicDocument&&tabLedger)await tabLedger.annotate(tab.id,{url:known,document_id:publicDocument}).catch(()=>{});
    // reuse keeps the operator-visible draft open; confirmed owned tabs close
    // only after the real finish receipt is recorded.
    if(!daily&&!reuse&&booked?.id===job.id&&booked.recorded===true&&booked.state==="confirmed"){
      const scope={tab};
      confirmedCloseResult=await closeFinishedWorkTab(tab.id,windowId,publicDocument,known,scope);
      otherDraft=scope.otherDraft===true;

    }
    return booked;
  }catch(error){
    try{return await finish(intent?"unknown":"not_submitted",{reason:"extension_interrupted",permalink:known,
      detail:String(error.message).slice(0,180),stack:String(error.stack||"").slice(0,600)});}catch{}
    return {state:intent?"unknown":null,error:error.message};
  }finally{
    // 在途标记兜底清除:正常结案已在 finish() 服务端记账后清除;
    // 抛错/拒绝路径(finish 写入失败、claim 后早期 return)走到这里,
    // 此时 execute() 已终结,标记若残留只会造成 SW 下次重启的误重放。
    // 注意这与崩溃场景不冲突——崩溃时 SW 根本走不到 finally,标记
    // 如实残留,正是重启重放要救的孤儿。
    if(!daily)void clearInflight(job.id);
    composeOpening?.dispose();
    // finish 落账链先行(r26):结案返回后 finish 的异步链还在提取
    // mutation_evidence 与发送——先等它走完(有界),再断开取证会话,
    // 否则 detach 抢在 Network.getResponseBody 前,证据必然取空。
    if(finishPromise){
      try{
        await Promise.race([finishPromise.catch(()=>null),
          new Promise(resolve=>setTimeout(resolve,15000))]);
      }catch{}
    }
    // 网络取证收尾:调试器会话绝不带出本单。响应体在结案前已按
    // 需提取(collectBodies/mutationEvidence),这里只负责断开,不补取证。
    if(capture){try{await capture.detach();}catch{}capture=null;}
    if(tab){
      stops.delete(tab.id);
      if(tabLedger){
        if(taskUrls.length&&outcomeState!=="prepared"&&!otherDraft){
          if(daily)await dailyFinish?.catch(()=>{});
          await tabLedger.release(tab.id).catch(()=>{});
          await tabLedger.finishAuto(tab.id,{expectedLane:"short",expectedKey:String(job.id),
            created:true,windowId:tab.windowId,urls:publicDocument&&known?[known]:[...taskUrls,known].filter(Boolean),
            reason:[daily?"daily":"short",outcomeState||"interrupted",taskReason].filter(Boolean).join(":")}).catch(()=>{});
        }else if(daily){
          await dailyFinish?.catch(()=>{});
          const owner={expectedLane:"short",expectedKey:String(job.id),confirmedGone:true};
          if(publicDocument){
            await tabLedger.annotate(tab.id,{url:known,document_id:publicDocument},owner).catch(()=>{});
          }
          const documentId=publicDocument||(!known?dailyProfileDocument:null);
          const cleanup=dailyOwnTab&&dailyTerminal&&documentId?
            await tabLedger.terminalRead(tab.id,{lane:"short",key:job.id,documentId,receiptId:daily.id}).catch(()=>null):null;
          await tabLedger.release(tab.id).catch(()=>{});
          if(cleanup)await tabLedger.closeTerminal(tab.id,cleanup,"automatic").catch(()=>{});
          else if(dailyOwnTab&&outcomeState==="access_stop")
            await tabLedger.finishAuto(tab.id,{...owner,created:true,windowId:tab.windowId,
              urls:[known,dailyProfileDocument&&"https://x.com/ymtuanlive"].filter(Boolean),
              reason:"daily:access_stop"}).catch(()=>{});
        }else if(outcomeState!=="confirmed"){
          // 收尾走模块级 closeoutShortTab(12-13 三次评审配套提取)——
          // 原内联实现在这里读 try 内 const 声明的 expected,finally
          // 作用域根本看不到它,ReferenceError 确定性打死已落库 unknown
          // 与未提交两条收尾路,关页函数从未执行。账号由 execute 顶层
          // 局部变量供应,缺失时 null 保守处理(profile 宽松面自动失效)。
          await closeoutShortTab(tabLedger,tab,job,{intent,durableTerminal,outcomeState,
            possibleDraftEdit,account:closeoutAccount}).catch(()=>{});
        }else{
          await tabLedger.release(tab.id).catch(()=>{});
          if(confirmedCloseResult===false){
            if(typeof tabLedger.finishAuto==="function"){
              await tabLedger.finishAuto(tab.id,{expectedLane:"short",expectedKey:String(job.id),
                created:true,windowId:tab.windowId,urls:[known].filter(Boolean),
                reason:"short:confirmed_close_retry"}).catch(()=>{});
            }else{
              const owner=await tabLedger.verifyMine(tab.id).catch(()=>null);
              if(owner?.mine===true)await tabLedger.retain(tab.id,"short_confirmed_close_unconfirmed","evidence",
                {expectedLane:"short",expectedKey:String(job.id)}).catch(()=>{});
            }
          }
        }
      }
    }
  }
}

chrome.runtime.onMessage.addListener((message,sender,respond)=>{
  if(message?.type==="list-source-document"){
    respond({owned:listTransport.claimSourcePage(sender)});
    return;
  }
  if(message?.type==="tab-ledger"&&sender.id===chrome.runtime.id&&sender.frameId===0&&sender.tab&&!sender.tab.incognito&&
     typeof sender.url==="string"&&/^http:\/\/127\.0\.0\.1:8774\/browser-extension(?:[?#][\s\S]*)?$/.test(sender.url)&&tabLedger){
    if(message.op==="audit"){
      tabLedger.recoverTerminal(postMetrics.cleanupStatus).catch(()=>{}).then(()=>tabLedger.audit())
        .then(respond,error=>respond({error:error.message}));
      return true;
    }
    if(message.op==="close"&&Number.isSafeInteger(message.tab_id)&&typeof message.cleanup_id==="string"){
      tabLedger.closeTerminal(message.tab_id,message.cleanup_id,"manual").then(respond,error=>respond({error:error.message}));
      return true;
    }
    respond({error:"未知的台账操作"});
    return;
  }
  if(message?.type==="growth-chrome"&&sender.frameId===0&&!sender.tab?.incognito&&
     typeof sender.url==="string"&&/^http:\/\/127\.0\.0\.1:8774\/(?:[?#][\s\S]*)?$/.test(sender.url)){
    const key=message.day+":"+message.id;
    if(reloading||chromeGrowthJobs.has(key)){respond({error:"该采样正在读回，请稍候"});return;}
    chromeGrowthJobs.add(key);
    chromeGrowthCommand(message,sender).then(respond,error=>respond({error:error.message}))
      .finally(()=>chromeGrowthJobs.delete(key));
    return true;
  }
  if(message?.type==="night-review"&&sender.frameId===0&&!sender.tab?.incognito&&
     typeof sender.url==="string"&&/^http:\/\/127\.0\.0\.1:8774\/(?:[?#][\s\S]*)?$/.test(sender.url)){
    const key=message.day+":"+message.id;
    if(reloading||nightReviewJobs.has(key)){respond({error:"原取关单正在读回或办理"});return;}
    nightReviewJobs.add(key);
    nightReviewCommand(message,sender).then(respond,error=>respond({error:error.message}))
      .finally(()=>nightReviewJobs.delete(key));
    return true;
  }
  if(message?.type==="relation-follow"&&sender.frameId===0&&!sender.tab?.incognito&&
     typeof sender.url==="string"&&/^http:\/\/127\.0\.0\.1:8774\/(?:[?#][\s\S]*)?$/.test(sender.url)){
    const key=message.day+":"+message.id;
    if(reloading||followJobs.has(key)){respond({error:"此关注单正在核对，请等当前读回"});return;}
    followJobs.add(key);
    relationFollowCommand(message,sender).then(respond,error=>respond({error:error.message})).finally(()=>followJobs.delete(key));
    return true;
  }
  if(message?.type==="short-reconcile"&&sender.frameId===0&&!sender.tab?.incognito&&
     typeof sender.url==="string"&&/^http:\/\/127\.0\.0\.1:8774\/(?:[?#][\s\S]*)?$/.test(sender.url)){
    if(!Number.isSafeInteger(message.id)||message.id<1||!originalLink(message.permalink,"@ymtuanlive")){
      respond({error:"请填写原账号的精确原帖永久链接"});return;
    }
    if(reloading||jobs.has(message.id)){respond({error:"原单正在办理，请等待回执"});return;}
    jobsTrack(message.id);
    (async()=>{
      if(!await pairingToken())throw Error("请先在原工作台配对当前浏览器");
      // A business-page message can only enter the existing reconcile path.
      return execute({id:message.id,permalink:message.permalink},sender.tab,true);
    })().then(respond,error=>respond({error:error.message})).finally(()=>jobsRelease(message.id));
    return true;
  }
  let maintenance;
  try{maintenance=new URL(sender.url);}catch{return;}
  if(sender.frameId!==0||sender.tab?.incognito||maintenance.origin!==ORIGIN||
     maintenance.pathname!=="/browser-extension"||maintenance.username||maintenance.password)return;
  if(message?.type==="hello"){
    pairingToken().then(token=>{
      respond({version:VERSION,protocol:PROTOCOL,busy:jobs.size>0||listTransport.busy()||forumRedditTransport.busy()||w1RenderTransport.busy()||postMetrics.busy()||biliTransport.busy()||articleShell.busy()||articleTransport.busy()||desktopTransport.busy()||screenshotTransport.busy()||chromeGrowthJobs.size>0||followJobs.size>0||nightReviewJobs.size>0||unfollowDispatchBusy||followDispatchBusy||followReadbackBusy||followingScanTransport.busy()||reloading,paired:Boolean(token),
        poll:lastPollNote});
    });
    return true;
  }
  if(message?.type==="paired"){
    respond({paired:true});
    void pollDue();
    void pollGrowthObservation().catch(()=>{});
    return;
  }
  if(message?.type==="reload"){
    if(reloading||jobs.size||listTransport.busy()||forumRedditTransport.busy()||w1RenderTransport.busy()||postMetrics.busy()||biliTransport.busy()||articleShell.busy()||articleTransport.busy()||desktopTransport.busy()||screenshotTransport.busy()||chromeGrowthJobs.size>0||followJobs.size>0||nightReviewJobs.size>0||unfollowDispatchBusy||followDispatchBusy||followReadbackBusy||followingScanTransport.busy()){respond({error:"扩展正在办理任务，未重载"});return;}
    reloading=true;
    workbenchCall(sender.tab.id,{action:"maintenance_status"}).then(status=>{
      if(!status.may_reload){reloading=false;respond({error:"工作台仍有在办投递，未重载"});return;}
      respond({reloadRequested:true,version:VERSION});
      setTimeout(()=>chrome.runtime.reload(),250);
    },error=>{reloading=false;respond({error:error.message});});
    return true;
  }
  if(message?.type!=="work"||!Number.isSafeInteger(message.id))return;
  if(reloading){respond({error:"扩展正在重载"});return;}
  if(message.permalink&&!originalLink(message.permalink)){respond({error:"请输入本单账号的原帖永久链接。"});return;}
  if(jobs.has(message.id)){respond({error:"这一张单正在办理。"});return;}
  jobsTrack(message.id);
  const action=execute(message,sender.tab);
  action.then(respond,error=>respond({error:error.message})).finally(()=>jobsRelease(message.id));
  return true;
});

// Autonomous due-time execution: the service worker answers for due business
// even when the workbench page is closed. It polls the local workbench API,
// claims at most one job per wake, and opens the business tab itself.
// A browser that is fully closed cannot wake; such jobs expire honestly
// (expired_before_claim) instead of being silently posted late.
// 业务时钟在服务端:心跳只问「现在给我哪一张」,不下载队列表、不排序、
// 不挑稿、不挑重试——服务端答 null 就收工。
const POLL="ym-due-poll";
let lastPollNote=null;
// 运行时遥测:worker 自报 BUILD_ID/BOOTED_AT 给服务端只读诊断表。
// 这是换装验证的主证据——磁盘 SHA 证明不了运行中的是哪份代码。
// 独立于业务动作上报,因为正式业务守卫在副本/隔离环境会 403,
// 而指纹验证恰恰要先在副本完成。失败不吞,记进 lastTelemetryNote。
let lastTelemetryNote = null;
async function reportTelemetry(){
  try{
    // item 235 车道观测面:随心跳带 jobs 明细,悬挂单从此在服务端
    // 遥测里可见(entered_at/last_progress_at/last_mark/stall_ms),
    // 静默掐死不再有藏身之处。服务端 JSON 透传不改 schema。
    await directCall({action:"telemetry",jobs:jobsTelemetry(),
      diagnostics:{daily_video_publish:dailyVideoPublish.diagnostics?.(),wechat_mp:wechatMp.diagnostics?.(),list_transport:listTransport.diagnostics?.(),x_read_transport:readScanTransport.diagnostics?.(),forum_reddit_transport:forumRedditTransport.diagnostics?.(),x_thread_transport:xThreadTransport.diagnostics?.(),w1_render_transport:w1RenderTransport.diagnostics?.(),growth_surface:typeof chromeGrowthSurfaceDiagnostics==="function"?chromeGrowthSurfaceDiagnostics():null,growth_profile:typeof chromeGrowthProfileDiagnostics==="function"?chromeGrowthProfileDiagnostics():null,growth_poll:typeof growthPollDiagnostics==="function"?growthPollDiagnostics():null,unfollow_dispatch:typeof nightUnfollowDiagnostics==="function"?nightUnfollowDiagnostics():null}});
    lastTelemetryNote = {at:new Date().toISOString(),error:null};
  }catch(error){
    lastTelemetryNote = {at:new Date().toISOString(),error:String(error?.message||error).slice(0,160)};
  }
}
async function reportBootTelemetryAndReleaseListLane(){
  // 顺序是契约：先让服务端 durable 登记本次 BOOTED_AT，再询问 X 名单 next。
  // 服务端只有在看到同实例新一代 boot 后，才能把上一代 worker 留下的
  // claimed/capturing 判定为孤儿并释放串行位；并发发请求会把这步退化成
  // 最长 30 秒的竞态。reportTelemetry 自己记录错误且不抛出，因此即使
  // 遥测失败也仍会进入 list poll 的正常 30 秒重试链。
  await reportTelemetry();
  await listTransport.poll().catch(()=>{});
}
let pollDueBusy=false;
async function pollDue(){
  // 12-23 r146：短帖投递串行闸。旧版每个30秒alarm都问next并立刻claim；前一单在预算等待(preparing)时
  // 仍会继续领下一单，r144实证同一SW并发claim了job500/501/512/513四张，三张旧实例遗留preparing。
  // jobs 只记录本SW内存中真正在办的execute（含预算等待，watchdog结案后删除；不把旧SW遗留的DB preparing算入，
  // 因此不会因旧实例孤儿阻塞新实例）。pollDueBusy 封住 next 请求在途期间的重入；有在办任务时不再领新单，
  // 任务完成/失败 finally 删除后，下个30秒alarm自然恢复领取。
  if(pollDueBusy||jobs.size)return;
  pollDueBusy=true;
  try{
    let answer;
    try{
      answer=await directCall({action:"next",ordered_media:true});
    }catch(error){
      // 失败要能在工作台看到,不吞异常:心跳状态随握手回执暴露给页面。
      lastPollNote={at:new Date().toISOString(),error:String(error?.message||error).slice(0,160)};
      return;
    }
    lastPollNote={at:new Date().toISOString(),error:null};
    const target=answer?.job||null;
    if(!target||!Number.isSafeInteger(target.id))return;
    jobsTrack(target.id);
    execute({id:target.id,permalink:null},null)
      .catch(error=>{lastPollNote={at:new Date().toISOString(),id:target.id,
        error:String(error?.message||error).slice(0,160)};}).finally(()=>jobsRelease(target.id));
  }finally{
    pollDueBusy=false;
  }
}
const listTransport = YangmaoListTransport.create({engine,pairingToken,stops,inspect,waiting,reloading:()=>reloading,tabLedger});
const articleShell = YangmaoArticleShell.create({engine,pairingToken,stops,reloading:()=>reloading});
const articleTransport = YangmaoArticleTransport.create({engine,version:VERSION,pairingToken,stops,waiting,reloading:()=>reloading});
const postMetrics = YangmaoPostMetricsTransport.create({engine,pairingToken,tabLedger,stops,reloading:()=>reloading,
  inlineMentionReadback:true,
  async readback(id,metricsReconcile){
    if(jobs.has(id))return {error:"原发布单正在办理"};
    jobsTrack(id);
    try{return await execute({id},null,true,metricsReconcile);}
    finally{jobsRelease(id);}
  }});
const biliTransport = YangmaoBiliTransport.create({engine,pairingToken,reloading:()=>reloading});
const dailyVideoPublish = typeof YangmaoDailyVideoPublish==="object"&&YangmaoDailyVideoPublish
  ? YangmaoDailyVideoPublish.create({engine,pairingToken,reloading:()=>reloading})
  : {poll:async()=>{},busy:()=>false};
const wechatMp = typeof YangmaoWechatMp==="object"&&YangmaoWechatMp
  ? YangmaoWechatMp.create({pairingToken,reloading:()=>reloading})
  : {poll:async()=>{},busy:()=>false,diagnostics:()=>({})};
const readScanTransport = YangmaoReadScanTransport.create({engine,pairingToken,waiting,reloading:()=>reloading,stops});
const forumRedditTransport = globalThis.YangmaoForumRedditTransport.create({engine,pairingToken,waiting,reloading:()=>reloading,stops});
const w1RenderTransport = globalThis.YangmaoW1RenderTransport.create({engine,pairingToken,waiting,reloading:()=>reloading});
const desktopIdentity = globalThis.YangmaoDesktopIdentity.shared();
const desktopRuntime=async()=>{const ids=await desktopIdentity.fields();return{build_id:BUILD_ID,manifest_version:VERSION,booted_at:BOOTED_AT,
  extension_url:chrome.runtime.getURL(""),instance_uuid:ids.instance_uuid,engine:engine()||null,profile_tag:ids.profile_tag};};
// x_thread 受管执行车道（issue #256）：消费服务端 x_thread 放行后的
// prepare_thread_root/begin_segment 包。一次只办一段；已有意图的段只对账，
// 车道内不存在任何重投路径。
const xThreadTransport = globalThis.YangmaoXThreadTransport.create({
  engine,pairingToken,waiting,reloading:()=>reloading,stops,inspect,typeComposerBody,
  debuggerSessions,tabLedger,createUploadCapture,
  workWindow:()=>globalThis.YangmaoDesktopIdentity.workWindow(),
});
const followingScanTransport = globalThis.YangmaoFollowingScanTransport.create({pairingToken,waiting,reloading:()=>reloading,
  laneBusy:()=>followDispatchBusy||unfollowDispatchBusy||followReadbackBusy||followJobs.size>0||nightReviewJobs.size>0});
const desktopTransport = globalThis.YangmaoDesktopTransport.create({engine,identity:desktopIdentity,pairingToken,reloading:()=>reloading,runtime:desktopRuntime});
const screenshotTransport = globalThis.YangmaoScreenshotTransport.create({engine,identity:desktopIdentity,pairingToken,reloading:()=>reloading,
  debuggerSessions,workWindow:()=>globalThis.YangmaoDesktopIdentity.workWindow(),runtime:desktopRuntime});
chrome.runtime.onStartup.addListener(()=>{
  // Registering this event is the boot wake-up itself: Chrome starts the MV3
  // worker to dispatch onStartup even when no alarm or content-script event is due.
  // Top-level evaluation already reports telemetry; polling here also resumes work
  // immediately instead of waiting for the first 30-second alarm tick.
  void pollDue();
});
chrome.alarms.create(POLL,{periodInMinutes:0.5,persistAcrossSessions:true});
// Service-worker 启动本身就是孤儿回收触发点：先 durable 登记新 boot，
// 再询问服务端 next；服务端据此识别上一代 worker 留下的 claimed/capturing
// 并结算释放串行位。失败不吞进业务路径，30 秒 alarm 仍会重试。
void reportBootTelemetryAndReleaseListLane();
chrome.alarms.onAlarm.addListener(async alarm=>{
  if(alarm.name===CLOSEOUT_ALARM){
    if(!reloading)void runOrphanSweep("periodic").catch(()=>{});
    return;
  }
  if(alarm.name!==POLL)return;
  wakeBudgetTickWaiters();
  // 让被唤醒的真实续体先执行 jobsProgress；之后再跑 watchdog，避免同一
  // alarm 里先按旧时间戳误杀，也避免只由 alarm 自身打点掩盖续体卡死。
  await Promise.resolve();
  void reportTelemetry();
  void jobsWatchdog().catch(()=>{});
  // in-flight local 标记的启动重放可能撞上工作台维护停服;网络失败不是
  // 永久结局,每个业务心跳都补跑一次幂等回收,直到 finish 真实落账。
  void recoverInterruptedJobs().catch(()=>{});
  void pollDue();
  void listTransport.poll().catch(()=>{});
  void biliTransport.poll().catch(()=>{});
  if(typeof dailyVideoPublish!=="undefined"&&dailyVideoPublish?.poll)void dailyVideoPublish.poll().catch(()=>{});
  void wechatMp.poll().catch(()=>{});
  void readScanTransport.poll().catch(()=>{});
  void forumRedditTransport.poll().catch(()=>{});
  void w1RenderTransport.poll().catch(()=>{});
  void desktopTransport.poll().catch(()=>{});
  void screenshotTransport.poll().catch(()=>{});
  void postMetrics.poll().catch(()=>{});
  void xThreadTransport.poll().catch(()=>{});
  await followingScanTransport.poll().catch(()=>{});
  if(tabLedger&&!reloading)void tabLedger.recoverTerminal(postMetrics.cleanupStatus).catch(()=>{})
    .then(()=>tabLedger.settleTerminal()).catch(()=>{});
  // 僵尸 in_progress 收割已启用(12-26 三件套裁):走 CLOSEOUT_ALARM 独立
  // 通道,三件套齐——逐车道白名单(short 写单车道永远排除,SW 重启丢引用后
  // 按时间收割必误关在途写单)+真实换装边界(BOOTED_AT)+closeOwned 完整
  // 归属核验。换装前的存量尸体照旧不自动碰,等站主清扫裁决。
  // A relationship task activates its own tab. Keep it out of the editor's foreground interval.
  if(!articleTransport.busy()&&!articleShell.busy()&&!followDispatchBusy&&!unfollowDispatchBusy&&
     !followReadbackBusy&&!followingScanTransport.busy()&&!followJobs.size&&!nightReviewJobs.size){
    await articleShell.poll().catch(()=>{});
  }
  if(followDispatchBusy||unfollowDispatchBusy||followReadbackBusy||followingScanTransport.busy()||followJobs.size||nightReviewJobs.size)return;
  if(!articleTransport.busy()&&!articleShell.busy())await articleTransport.poll().catch(()=>{});
  if(articleShell.busy()||articleTransport.busy()||jobs.size||reloading)return;
  if(followDispatchBusy||unfollowDispatchBusy||followReadbackBusy||followingScanTransport.busy()||followJobs.size||nightReviewJobs.size)return;
  await pollScheduledFollow().catch(()=>{});
  await pollPendingFollowReadback().catch(()=>{});
  await pollScheduledUnfollow().catch(()=>{});
  void growthPollFromAlarm().catch(()=>{});
});
