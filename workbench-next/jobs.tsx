import React,{useState} from "react";
import {type TaskLayoutProps,type OpsTask,migratedTaskEntry,nextRunLabel,scheduleText,taskResult} from "../ui/task-admin";
import {GrowthPolicyPanel} from "../ui/growth-policy";
import {Pager,Sheet} from "./controls";
import {diagnosticsLink} from "./system-diagnostics";
import {useJobPages} from "./job-pages";
import {Icon} from "./icons";

const group=(t:OpsTask)=>["video_evening","video_late","x_post_metrics"].includes(t.id)?"回收":t.category==="归档"?"维护":t.category||"未分组";
export function Jobs({tasks,issues,error,message,loading,busy,toggle,reload,inspect,close,detail,host}:TaskLayoutProps){
 const [category,filter]=useState("采集"),[id,choose]=useState(""),[tab,select]=useState("概况"),[aux,open]=useState("");
 const {view,issues:issuePage,jobs:jobPage}=useJobPages();
 const groups=[...new Set(["采集","发布","互动","回收","维护",...tasks.map(group)])],all=tasks.filter(t=>group(t)===category),rows=all.slice(jobPage.start,jobPage.end),cur=rows.find(t=>t.id===id)||rows[0];

 const date=new URLSearchParams(location.search).get("date")||"";
 const diagnostic=(task:OpsTask)=>diagnosticsLink(date,{task:task.id});
 const run=cur?.last_actual_run||cur?.last_run,ext=cur?.external_result;
 return <div ref={view} className="view" data-view="jobs"><h1 className="view-title">任务管理</h1><section className="section jobs-issues"><div className="bar page-inline-tools"><h2>需要处理</h2><div className="controls"><a className="link-button" href={diagnosticsLink(date)}>系统诊断 ›</a><button className="link-button" onClick={()=>open("服务概况")}>服务概况</button><button className="link-button" onClick={reload} disabled={loading}>刷新</button></div></div>
 <div className="group"><div className="list">{issues.map((v,i)=><a key={v.task.id} data-off-page={i<issuePage.start||i>=(issuePage.end??Infinity)||undefined} className="item item-button issue-row" data-act="job-issue" href={diagnostic(v.task)}><Icon name="alert"/><span className="entry"><strong>{v.task.name}</strong><span className="ellipsis dim" title={v.text}>{v.text}</span></span><span className="end">查看诊断 ›</span></a>)}{!issues.length&&<p className="panel dim">{error||(loading?"正在读取班次…":"暂无需要处理的班次。")}</p>}</div><Pager n={issuePage.n} count={issuePage.count} go={issuePage.go} label="需要处理"/></div></section>
 <section className="section jobs-schedule"><div className="bar"><h2>班次</h2>{category==="互动"&&<button className="button" onClick={()=>open("互动规则")}>互动规则</button>}</div>
 {error&&<p role="alert">{error}</p>}{message&&<p role="status">{message}</p>}
 <div className="columns two job-columns"><div className="group"><div className="work-tools"><div className="tabs">{groups.map(g=><button key={g} className="tab" aria-pressed={g===category} onClick={()=>{filter(g);jobPage.go(0);choose("")}}>{g}</button>)}</div></div>
 <table className="tbl" aria-label="班次"><colgroup>{[26,11,12,17,19,15].map((v,i)=><col key={i} style={{width:v+"%"}}/>)}</colgroup><thead><tr>{["班次","时刻","归属","最近结果","下次","开关"].map(k=><th key={k}>{k}</th>)}</tr></thead><tbody>{all.map((t,i)=><tr key={t.id} data-off-page={i<jobPage.start||i>=(jobPage.end??Infinity)||undefined} className={t===cur?"selected":""} onClick={()=>choose(t.id)}><td><button className="text-button" title={t.name} onClick={()=>choose(t.id)}><Icon name="layers"/><span className="ellipsis">{t.name}</span></button></td>{[t.schedule?.at||scheduleText(t),t.owner,taskResult(t),nextRunLabel(t)].map((v,i)=><td key={i} title={v}>{v||"—"}</td>)}<td>{t.w1_control||t.backup||t.offers?<button className="link-button" title="办理班次开关与归属" onClick={()=>inspect(t.id)}>办理 ›</button>:t.controllable&&t.integration!=="not_integrated"?<button className="switch" role="switch" aria-label={t.name+"开关"} aria-checked={t.enabled===true} disabled={busy} onClick={()=>toggle(t,!t.enabled)}/>:<small title={t.reason}>{t.integration==="not_integrated"?"未接入":"只读"}</small>}</td></tr>)}</tbody></table><Pager n={jobPage.n} count={jobPage.count} go={jobPage.go} label="班次"/></div>
 {cur&&<section className="panel"><div className="head job-panel-head"><h2><Icon name="layers"/>{cur.name}</h2></div><div className="compact-detail"><div className="tabs">{["概况","来源回执","归属"].map(k=><button key={k} className="tab" aria-pressed={tab===k} onClick={()=>select(k)}>{k}</button>)}</div>
 <dl className="job-fields">{(tab==="归属"?[["当前归属",cur.owner],["接入",cur.controllable?"可管理":cur.integration==="not_integrated"?"未接入":"只读"],["说明",cur.reason]]:tab==="来源回执"?[["本台班次",run?.run_id],["原作业回执",ext?.summary||cur.last_artifact?.label],["原件日期",ext?.artifact_date||cur.last_artifact?.date]]:[["最近结果",taskResult(cur)],["执行时刻",scheduleText(cur)],["下次执行",nextRunLabel(cur)]]).map(([k,v])=><div key={k}><dt>{k}</dt><dd className="clipped" title={v||""}>{v||"—"}</dd></div>)}</dl><div className="controls"><a className="link-button" href={diagnostic(cur)}>诊断记录 ›</a><button className="link-button" onClick={()=>inspect(cur.id)}>班次参数与办理 ›</button></div></div></section>}</div></section>
 {(detail||aux)&&<Sheet title={detail?"班次参数与办理":aux} close={()=>{close();open("")}}>{detail|| (aux==="服务概况"?host:<GrowthPolicyPanel/>)}</Sheet>}</div>
}
