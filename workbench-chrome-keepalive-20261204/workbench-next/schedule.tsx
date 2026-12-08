import React,{useEffect,useState} from "react";
import type {FrameProps} from "../ui/main";
import type {DaySlice} from "../ui/timeline";
import {composeShortQueue,statusLabel,statusDetail,type QueueRow,type QueueDraft} from "../ui/short-queue";
import {Pager,Sheet,bjDay,bjTime,route,useRead} from "./controls";
import {Icon} from "./icons";

type Row={id:string;time?:string|null;channel:string;title:string;state:string;tab:string;source:string;note?:string;links:{title:string;url:string}[]};
export function Schedule({day,date}:Pick<FrameProps,"date"|"day">){
 const [filter,set]=useState("全部"),[n,go]=useState(0),[selected,show]=useState<Row>(),[tick,refresh]=useState(0),[queue,load]=useState<{rows:QueueRow[];warnings:string[]}>(),[error,problem]=useState("");
 const timeline=useRead<DaySlice[]>("/api/timeline",tick);
 const signature=JSON.stringify((day?.drafts||[]).filter(d=>d.channel==="x"&&d.revision>0).map(d=>({fact:d.fact,title:d.title,revision:d.revision})));
 useEffect(()=>{let live=true;problem("");composeShortQueue(date,JSON.parse(signature) as QueueDraft[]).then(v=>{if(live)load(v)}).catch(e=>{if(live)problem(e.message)});return ()=>{live=false}},[date,signature,tick]);
 const rows:Row[]=[];
 for(const q of queue?.rows||[]){
   if(q.job&&q.job.day!==date)continue;
   const h=q.handoff?.receipt,tab=["published","manual_published"].includes(q.status)?"已发布":["queued_scheduled","manual_scheduled"].includes(q.status)?"已排期":["draft_only","prepared"].includes(q.status)?"待放行":"其他";
   const actual=tab==="已发布"?h?.published_at||String(q.job?.receipt?.published_at||""):null;
   const time=actual || (tab==="已发布"?null:(q.job?.due_at||h?.planned_at||h?.schedule_authorization?.target_at));
   rows.push({id:q.key,time,channel:"X 短帖",title:q.title||q.frozenFact||q.fact||("任务 #"+q.job?.task),state:statusLabel[q.status],tab,source:q.job?"队列原单":"稿件交接",note:statusDetail(q),links:[...(q.taskHref?[{title:"岗位原单",url:q.taskHref}]:[]),...(q.handoffHref?[{title:"稿版交接",url:q.handoffHref}]:[]),...(h?.url?[{title:"原帖",url:h.url}]:[])]})
 }
 for(const p of timeline.data?.find(d=>d.date===date)?.publications||[]){
   if(p.url&&rows.some(r=>r.tab==="已发布"&&r.links.some(l=>l.url===p.url)))continue;
   rows.push({id:"pub:"+(p.url||p.title),time:p.date_only?null:p.published_at,channel:p.platform==="bilibili"?"B 站":p.platform==="x"?p.kind==="article"?"X 长文":"X 帖文":p.platform,title:p.title,state:"已发布",tab:"已发布",source:"实发回执",links:p.url?[{title:"查看原帖",url:p.url}]:[]})
 }
 const items=rows.filter(r=>filter==="全部"||r.tab===filter).sort((a,b)=>(Date.parse(a.time||"")||Infinity)-(Date.parse(b.time||"")||Infinity));
 const count=Math.ceil(items.length/6),pg=Math.min(n,Math.max(0,count-1)),page=items.slice(pg*6,pg*6+6);
 const [archive,openArchive]=useState(false);
 const band=(title:string,data:Row[])=><section className="group"><h2 className="pane-heading">{title}</h2><table className="tbl"><thead><tr>{["时间","渠道","标题","状态","回执"].map(x=><th key={x}>{x}</th>)}</tr></thead><tbody>{data.map(r=><tr key={r.id}><td title={r.time||""}>{r.time?(bjDay(r.time)===date?"":bjDay(r.time).slice(5)+" ")+bjTime(r.time):"—"}</td><td>{r.channel}</td><td title={r.title}>{r.title}</td><td>{r.state}</td><td><button className="link-button" onClick={()=>show(r)}>{r.source} ›</button></td></tr>)}</tbody></table></section>;
 return <div className="view" data-view="schedule"><div className="bar"><h1 className="view-title">发布排期</h1><div className="controls"><button className="button" onClick={()=>openArchive(true)}>旧排期</button><button className="button" onClick={()=>refresh(t=>t+1)}><Icon name="refresh"/>刷新</button></div></div><div className="schedule-tools"><span className="date"><Icon name="calendar"/>{date}</span><div className="tabs">{["全部","已排期","待放行","已发布","其他"].map(t=><button className="tab" key={t} aria-pressed={t===filter} onClick={()=>{set(t);go(0)}}>{t}</button>)}</div></div>
 {page.some(r=>r.time)&&band("有时间记录",page.filter(r=>r.time))}{page.some(r=>!r.time)&&band("未记录时刻",page.filter(r=>!r.time))}
 {!page.length&&<p className="panel dim">{!queue&&!error||!timeline.data&&!timeline.error?"正在读取…":"没有符合条件的记录。"}</p>}<Pager n={pg} count={count} go={go} label="排期"/>
 {(error||timeline.error||queue?.warnings.length)?<details><summary>部分记录未读到</summary>{[error,timeline.error,...queue?.warnings||[]].filter(Boolean).map((x,i)=><p key={i}>{x}</p>)}</details>:null}
 {selected&&<Sheet title={selected.title} close={()=>show(undefined)}><p>{selected.channel} · {selected.state}</p><p>{selected.source} · {selected.time||"时刻未记录"}</p>{selected.note&&<p>{selected.note}</p>}{selected.links.filter(l=>l.url.startsWith("/")||/^https?:\/\//.test(l.url)).map(l=><a key={l.title} href={l.url} target={l.url.startsWith("/")?undefined:"_blank"} rel="noreferrer">{l.title} ↗</a>)}</Sheet>}
 {archive&&<Sheet title="旧系统排期" close={()=>openArchive(false)}><p>{day?.schedule.status==="archived"?"原库暂不可读，目前显示已保存的快照。":"旧系统的排期记录保留在台账中。"} </p><a href={route("ledger",date)}>打开旧排期台账 ›</a></Sheet>}</div>
}
