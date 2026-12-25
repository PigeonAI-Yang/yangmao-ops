import React,{useState} from "react";
import {BrowserRouting,ScreenshotPanel,type BrowserRoutingData} from "../ui/browser-routing";
import {Pager,Sheet,useRead} from "./controls";
import {DataTable} from "./data-table";
import type {FrameProps} from "../ui/main";
import {SystemDiagnostics} from "./system-diagnostics";
import {Icon} from "./icons";
import {UpdateCard} from "./update-center";
// 发后核验策略(站长 2026-12-06 裁决):弱核验为现行默认——数量+逐位
// 公开媒体键+顺序 DOM 核验通过即 confirmed;strict 为缺会话 ID 进删除流
// 的强保证,留作增强目标切换回。策略存服务端单行配置,变更留审计事件。
type ChromeWatchdogSettings={
 enabled?:boolean;
 poll_seconds?:number;
 restart_delay_seconds?:number;
 retry_limit?:number;
 retry_delay_seconds?:number;
 startup_timeout_seconds?:number;
 health_timeout_seconds?:number;
 status_max_age_seconds?:number;
 startup_probe_milliseconds?:number;
 scheduler_retry_limit?:number;
 scheduler_retry_minutes?:number;
 ui_refresh_seconds?:number;
};
type ChromeWatchdogData={
 available?:boolean;
 enabled?:boolean;
 state?:string;
 browser_pid?:number|null;
 checked_at?:number|null;
 detail?:string|null;
 settings?:ChromeWatchdogSettings;
};
const watchdogFields:readonly [keyof ChromeWatchdogSettings,string,number,number,string][]=[
 ["poll_seconds","巡检周期",1,60,"秒"],
 ["restart_delay_seconds","掉线重拉延迟",0,120,"秒"],
 ["retry_limit","连续重拉上限",1,20,"次"],
 ["retry_delay_seconds","失败重试冷却",1,600,"秒"],
 ["startup_timeout_seconds","启动确认超时",1,120,"秒"],
 ["health_timeout_seconds","健康探测超时",1,120,"秒"],
 ["status_max_age_seconds","心跳保鲜上限",5,600,"秒"],
 ["startup_probe_milliseconds","启动轮询间隔",100,5000,"毫秒"],
 ["ui_refresh_seconds","页面刷新间隔",1,60,"秒"],
 ["scheduler_retry_limit","托管重试上限",1,999,"次"],
 ["scheduler_retry_minutes","托管重试窗口",1,60,"分"],
];
function ChromeWatchdogCard(){
 const [tick,reload]=useState(0),[busy,setBusy]=useState(false),[note,setNote]=useState("");
 const {data,error}=useRead<ChromeWatchdogData>("/api/workbench-host/chrome-watchdog",tick);
 const enabled=data?.enabled===true;
 const stateText=data?.state==="running"?`运行中${data.browser_pid?`（PID ${data.browser_pid}）`:""}`
  :data?.state==="starting"?"正在拉起受管 Chrome"
  :data?.state==="blocked"?`已阻塞${data.detail?`：${data.detail}`:""}`
  :data?.state==="disabled"?"已关闭"
  :data?.state==="waiting"?"等待守护心跳"
  :data?"状态未知":"读取中…";
 async function patch(body:Record<string,unknown>,doneMsg:string){
  setBusy(true);setNote("");
  try{
   const r=await fetch("/api/workbench-host/chrome-watchdog",{method:"PUT",headers:{"Content-Type":"application/json"},body:JSON.stringify(body)});
   if(!r.ok)throw Error((await r.json().catch(()=>null))?.error||"接口返回 "+r.status);
   await r.json();reload(k=>k+1);setNote(doneMsg);
  }catch(e:any){setNote(e.message||"保存失败")}finally{setBusy(false)}
 }
 async function saveParams(e:React.FormEvent<HTMLFormElement>){
  e.preventDefault();
  const form=new FormData(e.currentTarget);
  const body:Record<string,number>={};
  for(const [key] of watchdogFields)body[key]=Number(form.get(key));
  await patch(body,"保活参数已保存。");
 }
 return <section className="panel"><h2>受管 Chrome 守护保活</h2>
  <div className="pref-row"><span>当前状态</span><strong>{stateText}</strong></div>
  <p className="dim">由工作台桌面托盘程序在后台静默托管受管 Chrome；关闭保活不会强关当前浏览器窗口。</p>
  <div className="seg" role="group" aria-label="受管 Chrome 守护开关">
   <button className="seg-btn" aria-pressed={enabled} disabled={busy||!data?.available} onClick={()=>void patch({enabled:true},"已开启 Chrome 守护保活。")}>开启保活</button>
   <button className="seg-btn" aria-pressed={!enabled&&Boolean(data)} disabled={busy||!data?.available} onClick={()=>void patch({enabled:false},"已关闭 Chrome 守护保活。")}>关闭保活</button>
  </div>
  {data?.checked_at&&<p className="dim">最近心跳 {new Date(data.checked_at*1000).toLocaleString("zh-CN",{timeZone:"Asia/Shanghai",hour12:false})} · <a href="/browser-extension#chrome-watchdog">扩展维护详情 ›</a></p>}
  {data?.settings&&<details><summary>高级保活参数</summary><form key={tick} onSubmit={saveParams}><fieldset disabled={busy}>
   <table className="tbl data-table rel-param-table" aria-label="Chrome 守护参数"><tbody>
    {watchdogFields.map(([key,label,min,max,unit])=><tr key={key}><th scope="row">{label}（{min}–{max} {unit}）</th><td><input type="number" name={key} defaultValue={data.settings?.[key] as number} min={min} max={max} required/></td></tr>)}
   </tbody></table>
   <div className="controls"><button className="button" type="submit">保存保活参数</button></div>
  </fieldset></form></details>}
  {(error||note)&&<p className="dim" role="status">{note||error}</p>}
 </section>;
}
type PostverifyPolicy={policy?:string;updated_at?:string;updated_by?:string;change_events?:number;values?:string[]};
function PostverifyPolicyCard(){
 const [tick,reload]=useState(0),[busy,setBusy]=useState(false),[note,setNote]=useState("");
 const {data,error}=useRead<PostverifyPolicy>("/api/browser-extension/postverify-policy",tick);
 const current=data?.policy||"";
 async function save(policy:string){
  setBusy(true);setNote("");
  try{
   const r=await fetch("/api/browser-extension/postverify-policy",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({policy,actor:"站长/工作台页面"})});
   if(!r.ok)throw Error("接口返回 "+r.status);
   await r.json();reload(k=>k+1);
  }catch(e:any){setNote(e.message||"保存失败")}finally{setBusy(false)}
 }
 return <section className="panel"><h2>X 多图发后核验策略</h2>
  <div className="pref-row"><span>当前策略</span><strong>{current==="weak_pass"?"弱核验（现行默认）":current==="strict"?"强核验":"读取中…"}</strong></div>
  <p className="dim">弱核验:数量+逐位公开媒体键+顺序核验通过即证实;强核验:缺上传会话 ID 的帖按未知进删除流程(裁定前的行为)。变更留审计记录。</p>
  <div className="seg" role="group" aria-label="发后核验策略">
   <button className="seg-btn" aria-pressed={current==="weak_pass"} disabled={busy||!data} onClick={()=>save("weak_pass")}>弱核验</button>
   <button className="seg-btn" aria-pressed={current==="strict"} disabled={busy||!data} onClick={()=>save("strict")}>强核验</button>
  </div>
  {data?.updated_at&&<p className="dim">最近变更 {new Date(data.updated_at).toLocaleString("zh-CN",{timeZone:"Asia/Shanghai"})} · {data.updated_by} · 累计变更 {data.change_events} 次</p>}
  {(error||note)&&<p className="dim">{note||error}</p>}
 </section>
}
const browser:Record<string,string>={chrome:"Chrome",firefox:"Firefox",edge:"Edge",auto:"跟随默认"};
const help=[
 // 站主 2026-12-06 裁定：操作指引与用法说明只收在帮助卡里，业务页面正文
 // 不再放说明文字。各页的日常操作说明按页归组；每卡加粗小标题（页名）+ 要点两三句。
 ["写稿","先选候选或事实卡，再选渠道；常规短帖从事实卡（P 开头）写入，候选号用于已有的候选稿流程。「＋ 新稿」在同一素材下铸造独立稿号；已有空稿位时先沿用，保存首版后可再开一篇。保存产生新版本；另一窗口先保存时会提示冲突，载入新版本再核对修改。"],
 ["每日创作清单","双击题面字段（优先级/文体/分区/题目/方向/素材/载体/门禁）进入编辑；自动状态、正文、排期与证据由稿件、审核、交接、排期对象自动推导，不可手改。插队用优先级列调整，撤题保留历史版本。表格高度放不下时自动翻页，长文本格单击可展开。排期的特殊调度（插队/暂停/撤回）在「发布排期」页办理。配额判定区逐行直接填写，保存配额后生效。"],
 ["账号互动","按北京时间排班；已确认的关注记录满 24 小时后才进入到期复核，复核单和已取关回执分别记录。符合条件的原单进入取关队列。「运行状态」卡读取两个班次的最近结果，暂停与原因以服务端状态为准。运行参数的变更从下一批生效，已开始的批次沿用原参数，账号用量不会重置。"],

 ["派单与交接","从原单领取和交付，交接时选择实际保存的稿号、渠道与版本。签收针对本次交付；稿件更新后，旧交付不能代替新版审核。事实版本的首见和证据更新记录的是工作台收到的版本，不能据此确认写手已读或签收。"],
 ["发布排期","有实发回执的条目显示实发时刻；计划、入队、提交和证实分别记录。缺少时刻的条目单列，旧系统排期可从右上的「旧排期」打开。结果待核时先查原单。"],
 ["短帖队列","放行、入队、提交、证实是四个不同环节，分行核对；「已定时」指扩展通道队列接管后到点自动提交，人工 X 原生排期单独标注。数据每 30 秒按真实后台状态刷新，不从目标时间猜测已定时。核验不符且删除失败时禁止自动重发，先按置顶告警的链接人工处置。"],
 ["社媒总览","点击平台行可切换右侧详情。指标下拉用于选择账号或单件作品的读数；左右方向键可查看数据点。不同作品不会合并为一条趋势。"],

 ["时间线","日视图按时刻排列，周视图把同一业务日的记录放在一起。拖动滑杆可调整尺度，「适应高度」会重新适配窗口。滚轮只移动时间轴。"],
 ["浏览器路由","默认浏览器用于未单独指定的业务。配置组和独占窗口按业务分别管理；保存结果以重新读取的配置为准。"]
];
const tabs:Record<string,string>={routing:"浏览器路由",appearance:"外观",recent:"最近打开",diagnostics:"系统诊断",update:"版本更新",help:"使用帮助"};
export function Settings({theme,setTheme,font,setFont,date,day,dayError}:{theme:string;setTheme:(s:string)=>void;font:string;setFont:(s:string)=>void;dayError:string} & Pick<FrameProps,"date"|"day">){
 const [tab,setTab]=useState(()=>(tabs[new URLSearchParams(location.search).get("tab")||"routing"]||tabs.routing)),[active,edit]=useState(""),[tick,reload]=useState(0),[helpAt,show]=useState(0);
 const {data,error}=useRead<BrowserRoutingData>("/api/browser-routing",tick);
 const routes=data?.routes||[];
 const [recentPage,setRecent]=useState(0),records=data?.desktop?.recent_open_requests||[],recentCount=Math.ceil(records.length/5),ri=Math.max(0,Math.min(recentPage,recentCount-1));
 function change(t:string){setTab(t);const u=new URL(location.href);u.searchParams.set("tab",Object.keys(tabs).find(k=>tabs[k]===t)||"routing");history.replaceState(null,"",u)}
 return <div className="view" data-view="settings"><div className="bar settings-heading"><h1 className="view-title">{tab}</h1><div className="settings-anchors controls">{Object.values(tabs).map(t=><button className="anchor-pill" key={t} aria-pressed={t===tab} onClick={()=>change(t)}>{t}</button>)}</div></div>
 {tab==="浏览器路由"&&<ChromeWatchdogCard/>}
 {tab==="浏览器路由"&&<PostverifyPolicyCard/>}
 {tab==="浏览器路由"&&<ScreenshotPanel/>}
 {tab==="浏览器路由"?<><section className="panel"><h2>全局默认</h2><div className="pref-row"><span>打开业务页面时使用</span><button className="button" onClick={()=>edit("desktop")}>{browser[data?.desktop?.default||""]||"选择浏览器"} ›</button></div></section><section className="group"><div className="pane-heading"><h2>业务专用路由</h2></div><DataTable label="业务路由" data={routes} rowKey={r=>r.lane}
    cols={[
      {key:"biz",label:"业务",weight:6},
      {key:"engine",label:"桌面浏览器",weight:4},
      {key:"mode",label:"配置模式",weight:4},
      {key:"group",label:"配置组",weight:4},
    ]}
    cell={(r,c)=>{
      if(c.key==="biz")return <button className="link-button" onClick={()=>edit(r.lane)}><Icon name={r.lane.startsWith("x-")?"x":"data"}/>{r.label} ›</button>;
      if(c.key==="engine")return browser[r.desktop_open?.engine||""]||r.desktop_open?.engine||"\u2014";
      if(c.key==="mode")return r.configured?.strategy==="shared"?"共享":r.configured?.strategy==="normal"?"普通":r.configured?.strategy==="exclusive"||r.effective==="existing_exclusive_profile"?"独占":"未配置";
      return r.configured?.group||"\u2014";
    }}
    emptyText={error||(!data?"正在读取路由…":"没有业务路由")}/></section></>
 :tab==="外观"?<section className="panel"><h2>外观</h2>{[["主题",[["light","白"],["dark","黑"]],theme,setTheme],["字号",[["small","小"],["standard","标准"],["large","大"]],font,setFont]].map(([name,opts,v,fn]:any)=><div className="pref-row" key={name}><strong>{name}</strong><div className="seg" role="group" aria-label={name}>{opts.map(([k,label]:string[])=><button className="seg-btn" aria-pressed={k===v} key={k} onClick={()=>fn(k)}>{label}</button>)}</div></div>)}</section>
 :tab==="最近打开"?<section className="panel"><h2>最近打开</h2>{records.slice(ri*5,ri*5+5).map(r=><div className="pref-row" key={r.id}><span>{new Date(r.requested_at).toLocaleString("zh-CN",{timeZone:"Asia/Shanghai"})}</span><strong>{routes.find(x=>x.lane===r.lane)?.label||r.lane}</strong><span>{browser[r.engine]||r.engine}</span></div>)}{!records.length&&<p className="dim">{error||(!data?"正在读取…":"没有已登记的打开记录。")}</p>}<Pager n={ri} count={recentCount} go={setRecent} label="最近记录"/></section>
 :tab==="版本更新"?<UpdateCard/>:tab==="系统诊断"?<SystemDiagnostics date={date} day={day} error={dayError}/>
 :<>{help.slice(helpAt*3,helpAt*3+3).map(([h,t])=><section key={h} className="panel help-topic"><h2>{h}</h2><p>{t}</p></section>)}<Pager n={helpAt} count={Math.ceil(help.length/3)} go={show} label="帮助"/></>}
 {active&&data&&<Sheet title={active==="desktop"?"默认浏览器":routes.find(r=>r.lane===active)?.label||"业务路由"} close={()=>{edit("");reload(k=>k+1)}}><BrowserRouting focus={active} initialData={data}/></Sheet>}</div>
}
