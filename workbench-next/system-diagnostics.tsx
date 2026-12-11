import React,{useState} from "react";
import type {FrameProps} from "../ui/main";
import {DiagnosticView,statusLabel,type RunDetail,type TaskAdminIndex,type TaskRun} from "../ui/task-admin";
import {bjTime,bjDay,Pager,Sheet,useRead} from "./controls";
import {collectionDiagnostics} from "./process-events";
import "./system-diagnostics.css";

type Props=Pick<FrameProps,"date"|"day"|"error">;
export const diagnosticsLink=(date:string,extra:Record<string,string>={})=>"?"+new URLSearchParams({view:"settings",tab:"diagnostics",...(date&&{date}),...extra});

function Collection({date,day,error}:Props){
 const rows=day?.date===date?collectionDiagnostics(day):[];
 const [n,setPage]=useState(0),count=Math.ceil(rows.length/8),page=Math.min(n,Math.max(0,count-1));
 return <section className="group diag-list" aria-label="采集来源与缺口">
 <div className="diag-toolbar"><h2>采集来源与缺口</h2><small className="dim">{date||"业务日未选定"}</small></div>
 <table className="diag-table" aria-label="采集来源与缺口"><colgroup><col style={{width:"16%"}}/><col style={{width:"25%"}}/><col/><col style={{width:"14%"}}/></colgroup>
 <thead><tr>{["类型","来源","状态或缺口","证据"].map(h=><th scope="col" key={h}>{h}</th>)}</tr></thead>
 <tbody>{rows.slice(page*8,page*8+8).map((row,i)=><tr key={i}><td>{row.kind}</td><th scope="row">{row.label}</th><td>{row.status||"—"}</td><td>{row.href?<a className="link-button" href={row.href} target="_blank" rel="noreferrer">查看原件 ↗</a>:"—"}</td></tr>)}
 {!rows.length&&<tr><td colSpan={4} role="status">{error||(!day?"正在读取业务日…":"该业务日没有登记采集来源或缺口。")}</td></tr>}</tbody></table>
 <Pager n={page} count={count} go={setPage} label="采集来源"/>
 </section>
}

function RunHistory({date}:Pick<Props,"date">){
 const params=new URLSearchParams(location.search);
 const [task,setTask]=useState(params.get("task")||""),[status,setStatus]=useState(""),[currentDay,setCurrentDay]=useState(false);
 const [picked,setPicked]=useState(params.get("run")||""),[n,setPage]=useState(0),[refresh,setRefresh]=useState(0);
 const index=useRead<TaskAdminIndex>("/api/task-admin",refresh);
 const tasks=index.data?.tasks||[];
 const chosen=tasks.find(t=>t.id===task)?.id||tasks.find(t=>t.last_actual_run||t.last_run)?.id||tasks[0]?.id;
 const query=new URLSearchParams({limit:"30",...(status&&{status}),...(currentDay&&date&&{date})});
 const history=useRead<TaskRun[]>(chosen?"/api/task-admin/"+encodeURIComponent(chosen)+"/runs?"+query:"",refresh);
 const detail=useRead<RunDetail>(picked?"/api/task-admin/runs/"+encodeURIComponent(picked):"",refresh);
 const rows=history.data||[],count=Math.ceil(rows.length/8),page=Math.min(n,Math.max(0,count-1));
 const fail=index.error||history.error;
 const close=()=>{setPicked("");if(params.has("run")){const url=new URL(location.href);url.searchParams.delete("run");window.history.replaceState(null,"",url)}};
 return <section className="group diag-list" aria-label="任务诊断记录">
 <div className="diag-toolbar page-inline-tools">
 <label>任务<select value={chosen||""} disabled={!tasks.length} onChange={e=>{setTask(e.target.value);setPage(0)}}>{!tasks.length&&<option value="">等待任务</option>}{tasks.map(t=><option key={t.id} value={t.id}>{t.name}</option>)}</select></label>
 <label>状态<select value={status} onChange={e=>{setStatus(e.target.value);setPage(0)}}><option value="">全部</option>{Object.entries(statusLabel).map(([k,v])=><option key={k} value={k}>{v}</option>)}</select></label>
 <label><input type="checkbox" checked={currentDay} disabled={!date} onChange={e=>{setCurrentDay(e.target.checked);setPage(0)}}/>仅 {date||"当前业务日"}</label>
 <button className="link-button" onClick={()=>setRefresh(v=>v+1)}>刷新记录</button>
 </div>
 <table className="diag-table" aria-label="任务诊断记录"><colgroup><col style={{width:"23%"}}/><col style={{width:"15%"}}/><col/><col style={{width:"14%"}}/></colgroup>
 <thead><tr>{["业务日与时间","状态","班次摘要","详情"].map(h=><th scope="col" key={h}>{h}</th>)}</tr></thead>
 <tbody>{rows.slice(page*8,page*8+8).map(run=><tr key={run.run_id}><td>{run.date} {bjTime(run.finished_at||run.started_at||undefined)}</td><td>{statusLabel[run.status]||run.status}</td><td>{run.summary||"—"}</td><td><button type="button" className="link-button" onClick={()=>setPicked(run.run_id)}>查看诊断 ›</button></td></tr>)}
 {!rows.length&&<tr><td colSpan={4} role={fail?"alert":"status"}>{fail||(!index.data||chosen&&!history.data?"正在读取班次记录…":"没有符合条件的班次记录。")}</td></tr>}</tbody></table>
 <Pager n={page} count={count} go={setPage} label="诊断记录"/>
 {picked&&<Sheet title="班次诊断" close={close}><div className="diag-detail"><DiagnosticView detail={detail.data} loading={!detail.data&&!detail.error} error={detail.error||""}/></div></Sheet>}
 </section>
}

// item 264：各窗口健康。口径与服务端 window-health 一致——供给以 shadow
// （entries/candidates/inserted）为准，绝不把扫描批主回执的空 seen 读成断供。
type WindowHealth={
 now?:string;
 posting?:{status?:string;heartbeat_age_min?:number|null;build_id?:string;last_seen_at?:string;queued?:number;inflight?:number;next_due_at?:string;outcomes_24h?:Record<string,number>};
 attention?:{status?:string;last_scan_at?:string;scan_age_min?:number|null;last_batch?:string;supply_entries?:number|null;supply_candidates?:number|null;supply_inserted?:number|null;supply_at?:string;open_alerts?:number;follow_open?:number;follow_confirmed_24h?:number};
 collection?:{status?:string;latest_state?:string;latest_at?:string;latest_age_min?:number|null;done_24h?:number;states_24h?:Record<string,number>;lane_hold_until?:string;lane_hold_reason?:string};
};
const healthLabel:Record<string,string>={ok:"正常",warn:"留意",bad:"异常"};
function healthBadge(status?:string){
 const key=status||"warn";
 return <strong className={"wh-badge wh-"+key}>{healthLabel[key]||"未知"}</strong>;
}
function age(min?:number|null){
 if(min==null)return "无记录";
 if(min<1)return "刚刚";
 if(min<60)return min+" 分钟前";
 return Math.round(min/60)+" 小时前";
}
function row(label:string,value:React.ReactNode){return <tr><th scope="row">{label}</th><td>{value}</td></tr>}

function Windows(){
 const [refresh,setRefresh]=useState(0);
 const read=useRead<WindowHealth>("/api/browser-extension/window-health",refresh);
 const h=read.data;
 const p=h?.posting,a=h?.attention,c=h?.collection;
 const outcomes=Object.entries(p?.outcomes_24h||{}).filter(([,n])=>n>0);
 const states=Object.entries(c?.states_24h||{}).filter(([,n])=>n>0);
 return <section className="group diag-list wh" aria-label="各窗口健康">
 <div className="diag-toolbar"><h2>各窗口健康</h2>
 <small className="dim">{h?.now?bjDay(h.now)+" "+bjTime(h.now):"读取中…"}</small>
 <button className="link-button" onClick={()=>setRefresh(v=>v+1)}>刷新</button></div>
 {read.error&&<p role="alert" className="wh-error">读取失败：{read.error}</p>}
 {!h&&!read.error&&<p role="status">正在读取各窗口状态…</p>}
 {h&&<div className="wh-grid">
 <table className="diag-table wh-card" aria-label="发帖窗口">
 <thead><tr><th scope="col" colSpan={2}>发帖窗口 {healthBadge(p?.status)}</th></tr></thead>
 <tbody>
 {row("扩展心跳",p?.heartbeat_age_min!=null?age(p.heartbeat_age_min):"读不到")}
 {row("在飞 / 排队",(p?.inflight??0)+" 在飞 · "+(p?.queued??0)+" 排队")}
 {row("下一单",p?.next_due_at?bjTime(p.next_due_at):"—")}
 {row("近 24 小时结局",outcomes.length?outcomes.map(([s,n])=>s+"×"+n).join("，"):"—")}
 {row("版本",p?.build_id?(p.build_id.length>26?"…"+p.build_id.slice(-25):p.build_id):"—")}
 </tbody></table>
 <table className="diag-table wh-card" aria-label="关注取关窗口">
 <thead><tr><th scope="col" colSpan={2}>关注取关 {healthBadge(a?.status)}</th></tr></thead>
 <tbody>
 {row("上次扫描",a?.scan_age_min!=null?age(a.scan_age_min):"无记录")}
 {row("扫描供给",(a?.supply_entries!=null)?a.supply_entries+" 帖 · "+(a.supply_candidates??0)+" 候选 · 新入 "+(a.supply_inserted??0):"—")}
 {row("供给时刻",a?.supply_at?bjTime(a.supply_at):"—")}
 {row("打开中告警",a?.open_alerts?a.open_alerts+" 条":"无")}
 {row("关注队列",(a?.follow_open??0)+" 待办 · 24h 成功 "+(a?.follow_confirmed_24h??0))}
 </tbody></table>
 <table className="diag-table wh-card" aria-label="采集窗口">
 <thead><tr><th scope="col" colSpan={2}>采集窗口（X 名单） {healthBadge(c?.status)}</th></tr></thead>
 <tbody>
 {row("最近一单",c?.latest_age_min!=null?age(c.latest_age_min):"无记录")}
 {row("单子状态",c?.latest_state||"—")}
 {row("近 24 小时完成",c?.done_24h!=null?c.done_24h+" 单":"—")}
 {row("24h 状态分布",states.length?states.map(([s,n])=>s+"×"+n).join("，"):"—")}
 {row("占用闸",c?.lane_hold_until?"占用至 "+bjTime(c.lane_hold_until)+(c?.lane_hold_reason?"（"+c.lane_hold_reason+"）":""):"空闲")}
 </tbody></table>
 </div>}
 {h&&<p className="wh-note dim">说明：扫描「供给」取自逐帖实测数量（shadow 口径）。空数组不等于断供——12-11 曾用旧字段误判，此页已按修正后的口径展示。</p>}
 </section>
}

export function SystemDiagnostics(props:Props){
 const initial=()=>{const s=new URLSearchParams(location.search).get("section");return s==="collection"||s==="windows"?s:"tasks"};
 const [section,select]=useState(initial);
 function change(value:string){
  select(value);const url=new URL(location.href);url.searchParams.set("section",value);url.searchParams.delete("run");window.history.replaceState(null,"",url);
 }
 return <div className="diagnostics">
  <div className="tabs" role="group" aria-label="诊断类型">{[["tasks","任务班次"],["collection","采集来源与缺口"],["windows","各窗口健康"]].map(([key,label])=><button className="tab" key={key} aria-pressed={section===key} onClick={()=>change(key)}>{label}</button>)}</div>
  {section==="collection"?<Collection key={props.date} {...props}/>:section==="windows"?<Windows/>:<RunHistory date={props.date}/>}
 </div>
}
