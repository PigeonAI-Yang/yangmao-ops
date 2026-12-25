import React,{useState} from "react";
import type {FrameProps} from "../ui/main";
import {DiagnosticView,statusLabel,type RunDetail,type TaskAdminIndex,type TaskRun} from "../ui/task-admin";
import {bjTime,bjDay,Sheet,useRead} from "./controls";
import {DataTable} from "./data-table";
import {collectionDiagnostics} from "./process-events";
import {Badge,Button,EmptyState,LinkAction,Panel,Segmented} from "./primitives";
import "./system-diagnostics.css";

type Props=Pick<FrameProps,"date"|"day"|"error">;
export const diagnosticsLink=(date:string,extra:Record<string,string>={})=>"?"+new URLSearchParams({view:"settings",tab:"diagnostics",...(date&&{date}),...extra});

function Collection({date,day,error}:Props){
 const rows=day?.date===date?collectionDiagnostics(day):[];
 return <Panel title="采集来源与缺口" flush meta={<Badge>{date||"业务日未选定"}</Badge>}>
 <DataTable label="采集来源与缺口" data={rows} rowKey={row=>row.kind+"|"+row.label} resetKey={date}
  cols={[
    {key:"kind",label:"类型",weight:4},
    {key:"label",label:"来源",weight:6},
    {key:"status",label:"状态或缺口",weight:9,long:true},
    {key:"evidence",label:"证据",weight:4},
  ]}
  cell={(row,c)=>{
    if(c.key==="kind")return <Badge>{row.kind}</Badge>;
    if(c.key==="label")return row.label;
    if(c.key==="status")return row.status||"—";
    return row.href?<LinkAction variant="link" size="sm" href={row.href} target="_blank" rel="noreferrer">查看原件 ↗</LinkAction>:"—";
  }}
  emptyText={error||(!day?"正在读取业务日…":"该业务日没有登记采集来源或缺口。")}/>
 </Panel>
}

function RunHistory({date}:Pick<Props,"date">){
 const params=new URLSearchParams(location.search);
 const [task,setTask]=useState(params.get("task")||""),[status,setStatus]=useState(""),[currentDay,setCurrentDay]=useState(false);
 const [picked,setPicked]=useState(params.get("run")||""),[refresh,setRefresh]=useState(0);
 const index=useRead<TaskAdminIndex>("/api/task-admin",refresh);
 const tasks=index.data?.tasks||[];
 const chosen=tasks.find(t=>t.id===task)?.id||tasks.find(t=>t.last_actual_run||t.last_run)?.id||tasks[0]?.id;
 const query=new URLSearchParams({limit:"30",...(status&&{status}),...(currentDay&&date&&{date})});
 const history=useRead<TaskRun[]>(chosen?"/api/task-admin/"+encodeURIComponent(chosen)+"/runs?"+query:"",refresh);
 const detail=useRead<RunDetail>(picked?"/api/task-admin/runs/"+encodeURIComponent(picked):"",refresh);
 const rows=history.data||[];
 const fail=index.error||history.error;
 const close=()=>{setPicked("");if(params.has("run")){const url=new URL(location.href);url.searchParams.delete("run");window.history.replaceState(null,"",url)}};
 return <Panel title="任务诊断记录" flush meta={<Badge>{rows.length} 条</Badge>} actions={<Button variant="link" size="sm" onClick={()=>setRefresh(v=>v+1)}>刷新记录</Button>}>
 <div className="ds-table-toolbar">
  <div className="ds-inline-actions">
   <label className="ds-note">任务 <select value={chosen||""} disabled={!tasks.length} onChange={e=>setTask(e.target.value)}>{!tasks.length&&<option value="">等待任务</option>}{tasks.map(t=><option key={t.id} value={t.id}>{t.name}</option>)}</select></label>
   <label className="ds-note">状态 <select value={status} onChange={e=>setStatus(e.target.value)}><option value="">全部</option>{Object.entries(statusLabel).map(([k,v])=><option key={k} value={k}>{v}</option>)}</select></label>
   <label className="ds-note"><input type="checkbox" checked={currentDay} disabled={!date} onChange={e=>setCurrentDay(e.target.checked)}/> 仅 {date||"当前业务日"}</label>
  </div>
 </div>
 <DataTable label="任务诊断记录" data={rows} rowKey={run=>run.run_id} resetKey={(chosen||"")+"|"+status+"|"+currentDay}
  cols={[
    {key:"at",label:"业务日与时间",weight:5},
    {key:"status",label:"状态",weight:3},
    {key:"summary",label:"班次摘要",weight:10,long:true},
    {key:"detail",label:"详情",weight:3},
  ]}
  cell={(run,c)=>{
    if(c.key==="at")return <>{run.date} {bjTime(run.finished_at||run.started_at||undefined)}</>;
    if(c.key==="status")return <Badge tone={run.status==="succeeded"||run.status==="ok"?"success":run.status==="failed"?"danger":"neutral"}>{statusLabel[run.status]||run.status}</Badge>;
    if(c.key==="summary")return <span className="dt-text" title={run.summary||""}>{run.summary||"—"}</span>;
    return <Button variant="link" size="sm" onClick={()=>setPicked(run.run_id)}>查看诊断 ›</Button>;
  }}
  emptyText={fail||(!index.data||chosen&&!history.data?"正在读取班次记录…":"没有符合条件的班次记录。")}/>
 {picked&&<Sheet title="班次诊断" close={close}><div className="diag-detail"><DiagnosticView detail={detail.data} loading={!detail.data&&!detail.error} error={detail.error||""}/></div></Sheet>}
 </Panel>
}

// item 264 移植（item 271 合并回发行候选）：各窗口健康。口径与服务端
// window-health 一致——供给以 shadow（entries/candidates/inserted）为准，
// 绝不把扫描批主回执的空 seen 读成断供。三张键值卡统一走 DataTable 两列，
// 保持表格系统一致（站主 12-09 裁定：不允许每次手搓表格）。
type WindowHealth={
 now?:string;
 posting?:{status?:string;heartbeat_age_min?:number|null;build_id?:string;last_seen_at?:string;queued?:number;inflight?:number;next_due_at?:string;outcomes_24h?:Record<string,number>};
 attention?:{status?:string;last_scan_at?:string;scan_age_min?:number|null;last_batch?:string;supply_entries?:number|null;supply_candidates?:number|null;supply_inserted?:number|null;supply_at?:string;open_alerts?:number;follow_open?:number;follow_confirmed_24h?:number};
 collection?:{status?:string;latest_state?:string;latest_at?:string;latest_age_min?:number|null;done_24h?:number;states_24h?:Record<string,number>;lane_hold_until?:string;lane_hold_reason?:string};
};
const healthLabel:Record<string,string>={ok:"正常",warn:"留意",bad:"异常"};
function healthBadge(status?:string){
 const key=status||"warn";
 return <Badge tone={key==="ok"?"success":key==="bad"?"danger":"warning"} dot>{healthLabel[key]||"未知"}</Badge>;
}
function age(min?:number|null){
 if(min==null)return "无记录";
 if(min<1)return "刚刚";
 if(min<60)return min+" 分钟前";
 return Math.round(min/60)+" 小时前";
}
type HealthRow={label:string;value:React.ReactNode};
function HealthCard({title,status,rows}:{title:React.ReactNode;status?:string;rows:HealthRow[]}){
 return <Panel title={title} actions={healthBadge(status)} flush className="wh-card">
  <DataTable label={typeof title==="string"?title:"窗口健康"} data={rows} rowKey={r=>r.label} rowHeight={30}
   cols={[
    {key:"label",label:"项目",weight:3},
    {key:"value",label:"状态",weight:5,long:true},
   ]}
   cell={(r,c)=>c.key==="label"?<span className="wh-key">{r.label}</span>:r.value}
   emptyText=""/>
 </Panel>
}
function Windows(){
 const [refresh,setRefresh]=useState(0);
 const read=useRead<WindowHealth>("/api/browser-extension/window-health",refresh);
 const h=read.data;
 const p=h?.posting,a=h?.attention,c=h?.collection;
 const outcomes=Object.entries(p?.outcomes_24h||{}).filter(([,n])=>n>0);
 const states=Object.entries(c?.states_24h||{}).filter(([,n])=>n>0);
 return <Panel
  title="各窗口健康"
  meta={h?.now?bjDay(h.now)+" "+bjTime(h.now):"读取中…"}
  actions={<Button size="sm" variant="link" onClick={()=>setRefresh(v=>v+1)}>刷新</Button>}
  className="diag-list wh"
 >
 {read.error&&<p role="alert" className="ds-note ds-note--danger">读取失败：{read.error}</p>}
 {!h&&!read.error&&<EmptyState text="正在读取各窗口状态…"/>}
 {h&&<div className="wh-grid">
  <HealthCard title="发帖窗口" status={p?.status} rows={[
   {label:"扩展心跳",value:p?.heartbeat_age_min!=null?age(p.heartbeat_age_min):"读不到"},
   {label:"在飞 / 排队",value:(p?.inflight??0)+" 在飞 · "+(p?.queued??0)+" 排队"},
   {label:"下一单",value:p?.next_due_at?bjTime(p.next_due_at):"\u2014"},
   {label:"近 24 小时结局",value:outcomes.length?outcomes.map(([s,n])=>s+"×"+n).join("，"):"\u2014"},
   {label:"版本",value:p?.build_id?(p.build_id.length>26?"\u2026"+p.build_id.slice(-25):p.build_id):"\u2014"},
  ]}/>
  <HealthCard title="关注取关" status={a?.status} rows={[
   {label:"上次扫描",value:a?.scan_age_min!=null?age(a.scan_age_min):"无记录"},
   {label:"扫描供给",value:(a?.supply_entries!=null)?a.supply_entries+" 帖 · "+(a.supply_candidates??0)+" 候选 · 新入 "+(a.supply_inserted??0):"\u2014"},
   {label:"供给时刻",value:a?.supply_at?bjTime(a.supply_at):"\u2014"},
   {label:"打开中告警",value:a?.open_alerts?a.open_alerts+" 条":"无"},
   {label:"关注队列",value:(a?.follow_open??0)+" 待办 · 24h 成功 "+(a?.follow_confirmed_24h??0)},
  ]}/>
  <HealthCard title="采集窗口（X 名单）" status={c?.status} rows={[
   {label:"最近一单",value:c?.latest_age_min!=null?age(c.latest_age_min):"无记录"},
   {label:"单子状态",value:c?.latest_state||"\u2014"},
   {label:"近 24 小时完成",value:c?.done_24h!=null?c.done_24h+" 单":"\u2014"},
   {label:"24h 状态分布",value:states.length?states.map(([s,n])=>s+"×"+n).join("，"):"\u2014"},
   {label:"占用闸",value:c?.lane_hold_until?"占用至 "+bjTime(c.lane_hold_until)+(c?.lane_hold_reason?"（"+c.lane_hold_reason+"）":""):"空闲"},
  ]}/>
 </div>}
 {h&&<p className="ds-note">说明：扫描「供给」取自逐帖实测数量（shadow 口径）。空数组不等于断供——12-11 曾用旧字段误判，此页已按修正后的口径展示。</p>}
 </Panel>
}

export function SystemDiagnostics(props:Props){
 const initial=()=>{const s=new URLSearchParams(location.search).get("section");return s==="collection"||s==="windows"?s:"tasks"};
 const [section,select]=useState(initial);
 function change(value:string){
  select(value);const url=new URL(location.href);url.searchParams.set("section",value);url.searchParams.delete("run");window.history.replaceState(null,"",url);
 }
 return <div className="diagnostics ds-stack">
  <Segmented
   label="诊断类型"
   value={section}
   onChange={change}
   options={[{value:"tasks",label:"任务班次"},{value:"collection",label:"采集来源与缺口"},{value:"windows",label:"各窗口健康"}]}
  />
  {section==="collection"?<Collection key={props.date} {...props}/>:section==="windows"?<Windows/>:<RunHistory date={props.date}/>}
 </div>
}
