import React,{useState} from "react";
import {DayNotImported,Source,type FrameProps} from "../ui/main";
import {TodayProgress} from "../ui/today-progress";
import {useOpenWork} from "../ui/open-work";
import type {DaySlice} from "../ui/timeline";
import {Icon} from "./icons";
import {Pager,Sheet,bjDay,bjTime,route,useRead} from "./controls";

type Props=Pick<FrameProps,"date"|"day"|"dates"|"notImported"|"error">;
type Task={id:number;title:string;events:{action:string;actor:string;at:string}[]};
export function Today({date,dates,day,notImported,error}:Props){
 const tl=useRead<DaySlice[]>("/api/timeline"),roles=useRead<{tasks:Task[]}>("/api/days/"+date+"/role-work");
 const {tasks,error:openError}=useOpenWork(),[n,go]=useState(0),[process,open]=useState(false);
 const pubs=tl.data?.find(d=>d.date===date)?.publications?.filter(p=>!!p.url);
 const posts=[...pubs||[]].sort((a,b)=>(b.published_at||"").localeCompare(a.published_at||""));
 const ds=[...day?.drafts||[]].filter(d=>d.revision>0&&bjDay(d.saved_at)===date).sort((a,b)=>b.saved_at.localeCompare(a.saved_at));
 const growth=(day?.interaction?.items||[]).filter(i=>bjDay(i.at)===date).sort((a,b)=>b.at.localeCompare(a.at));
 const handoffs=(roles.data?.tasks||[]).flatMap(t=>t.events.filter(e=>bjDay(e.at)===date).map(e=>({...e,task:t}))).sort((a,b)=>b.at.localeCompare(a.at));
 const jobs=(day?.video_metrics?.jobs||[]).filter(j=>j.state!=="archive_replayed"&&!/archiv/i.test(j.result?.scope||"")&&bjDay(j.finished_at||j.started_at)===date).sort((a,b)=>(b.finished_at||b.started_at||"").localeCompare(a.finished_at||a.started_at||""));
 const pending=(tasks||[]).filter(t=>t.day<=date),count=Math.ceil(pending.length/4),idx=Math.min(n,Math.max(0,count-1)),prev=dates.filter(d=>d<date).sort().at(-1);
 const cell=(label:string,icon:string,lines:React.ReactNode)=><div className="today-cell"><h3><Icon name={icon}/>{label}</h3>{lines}</div>;
 const row=(time:string,title:string,href:string,cta:string,progress=false)=><div className={"event"+(progress?" progress":"")}><span className="dim time">{time}</span><span className="bodyline ellipsis" title={title}>{title}</span><a className="link-button" href={href} target={href.startsWith("?")?undefined:"_blank"} rel="noreferrer">{cta} ›</a></div>;
 const blank=(text:string)=><p className="dim">{text}</p>;
 return <div className="view" data-view="today"><section className="section"><div className="head"><h2>今天都做了什么</h2></div>
 <div className="group"><div className="today-grid">{cell("发帖","send",<>{posts[0]?row(posts[0].date_only?"当日":bjTime(posts[0].published_at||""),posts[0].title,posts[0].url!,"原帖"):blank(tl.error||(!tl.data?"正在读取…":"没有实发回执"))}
 {ds[0]&&row("进展",ds[0].title+" r"+ds[0].revision,route("write",date,{[/^C-/.test(ds[0].fact)?"candidate":"fact"]:ds[0].fact,channel:ds[0].channel}),"写稿",true)}</>)}
 {cell("增长","growth",growth[0]?row(bjTime(growth[0].at),[growth[0].kind,growth[0].topic].filter(Boolean).join(" · "),route("ledger",date,{tab:"interaction"}),"流水"):blank("无可核记录"))}
 {cell("岗位交接","people",handoffs[0]?row(bjTime(handoffs[0].at),handoffs[0].task.title,route("work",date,{task:String(handoffs[0].task.id)}),"任务 #"+handoffs[0].task.id):blank(roles.error||(!roles.data?"正在读取…":"没有当日办理记录")))}
 {cell("数据回收","data",jobs[0]?row(bjTime(jobs[0].finished_at||jobs[0].started_at),jobs[0].slot,route("insights",date),"班次记录"):blank("没有当日班次回执"))}</div>
 <div className="intake"><Icon name="layers"/><strong>采集</strong>{day&&!notImported?<><span>去重帖 <b>{day.counts.x_count_complete||day.counts.x_unique_observed?day.counts.x_unique_observed:"—"}</b></span><span>候选 <b>{day.counts.candidates}</b></span><span>新事实卡 <b>{day.counts.facts}</b></span></>:<span>{notImported?"当日素材尚未入台":error||"正在读取…"}</span>}</div></div></section>
 <section className="section"><div className="head"><h2>还要做什么</h2></div><div className="group data-group"><table className="tbl"><thead><tr>{["事项","负责","下一步","入口"].map(h=><th key={h}>{h}</th>)}</tr></thead><tbody>{pending.slice(idx*4,idx*4+4).map(t=><tr key={t.id}><td><span className="cell-title"><Icon name={t.day===date?"file":"repeat"}/><small className="chip">{t.day===date?"本日任务":"跨日结转"}</small><span className="today-row-key"/><span className="ellipsis" title={t.title}>{t.title}</span></span></td><td>{t.next_role||t.assignee||"—"}</td><td>{{claim:"领取",deliver:"交付",receive:"签收",review:"复核"}[t.next_action||""]||t.next_action||"—"}</td><td><a className="link-button" href={route("work",t.day,{task:String(t.id)})}>原单 #{t.id} ›</a></td></tr>)}{!pending.length&&<tr><td colSpan={4}>{openError||(!tasks?"正在读取待办…":"没有读到当前未结原单。")}</td></tr>}</tbody></table><Pager n={idx} count={count} go={go} label="待办"/></div></section>
 <button type="button" className="disclosure" onClick={()=>open(true)}><span><Icon name="layers"/>过程参考 <small className="dim">业务进展 · 晨班与来源</small></span><Icon name="right"/></button>
 {process&&<Sheet title="过程参考" close={()=>open(false)}>{notImported?<DayNotImported date={date} previousDate={prev||null}/>:day&&<><TodayProgress date={date} day={day} publicationsOverride={pubs}/><h3>晨班</h3><p>计划 {bjTime(day.planned)} · 启动 {bjTime(day.started||day.morning_job?.started)} <Source date={date} id={day.start_evidence}/></p><h3>来源与缺口</h3>{day.pools.map(s=><p key={s.id}>{s.id} · {s.status} <Source date={date} id={s.evidence}/></p>)}{day.stages.map(s=><p key={s.id}>{s.name||s.id} · {s.reason||s.status} <Source date={date} id={s.evidence}/></p>)}</>}</Sheet>}</div>
}
