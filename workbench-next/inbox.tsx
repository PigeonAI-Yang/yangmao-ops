import React,{useState} from "react";
import {DailyScriptPanel,type FrameProps} from "../ui/main";
import {Icon} from "./icons";
import {Pager,Sheet,bjTime,route} from "./controls";
type Props=Pick<FrameProps,"day"|"date"|"error">;
type Row={key:string;title:string;kind:string;who?:string;status:string;at?:string;body?:string;links:{name:string;href:string}[];more?:React.ReactNode};
const link=(name:string,href:string)=>({name,href});
export function Inbox({day,date,error}:Props){
 const [seenTab,tab]=useState(false),[kind,filter]=useState("全部类型"),[n,go]=useState(0),[picked,select]=useState(""),[full,open]=useState(false);
 const storage="workbench-inbox-seen:"+date;
 const [seen,setSeen]=useState<string[]>(()=>{try{const v=JSON.parse(localStorage.getItem(storage)||"[]");return Array.isArray(v)?v:[]}catch{return []}});
 const rows:Row[]=[];
 const proof=(id?:string|null)=>id?[link("查看原件",`/api/days/${date}/evidence/${encodeURIComponent(id)}`)]:[];
 for(const r of day?.inbox||[])rows.push({key:"in:"+r.id,title:r.title,kind:r.kind==="daily_script"?"口播稿":r.kind==="morning_source"?"来源回执":"写手交接",who:r.role,status:r.status,body:r.summary,links:[...(r.source_href?[link("查看回执",r.source_href)]:proof(r.evidence)),...r.fact_ids.map(f=>link(f,route("write",date,{fact:f}))),...(r.candidate_ids||[]).map(c=>link(c,route("write",date,{candidate:c})))],more:r.daily_script?<DailyScriptPanel ds={r.daily_script}/>:null});
 for(const r of day?.relationship_inbox||[])rows.push({key:"rel:"+r.id,title:r.title,who:r.assignee,kind:"关系待办",status:"待办理",links:[link("打开原单 #"+r.id,route("work",date,{task:String(r.id)}))]});
 for(const r of day?.drafts||[])rows.push({key:"draft:"+r.fact+":"+r.channel,title:r.title||"未写首版",kind:"本地草稿",status:r.revision?"r"+r.revision:"待创建",who:r.owner,at:r.saved_at,links:[link("打开稿件",route("write",date,{[/^C-/.test(r.fact)?"candidate":"fact"]:r.fact,channel:r.channel}))]});
 for(const r of day?.native_material||[])rows.push({key:"native:"+r.id,title:r.source,kind:"采集原件",status:r.status,at:r.received_at,body:r.bytes+" 字节",links:[link("查看来源原件",`/api/days/${date}/native-material/${encodeURIComponent(r.id)}`)]});
 for(const r of day?.material_handoff||[])rows.push({key:"received:"+r.fact+":"+r.digest,title:r.title,kind:"事实卡交接",status:r.status,at:r.first_seen_at,body:"快照 "+r.snapshot_revision,links:day?.facts.some(f=>f.id===r.fact)?[link("打开事实卡",route("write",date,{fact:r.fact}))]:[]});
 for(const [i,r] of (day?.work||[]).entries())rows.push({key:"work:"+(r.evidence||i),title:r.role+"制作记录",kind:"制作记录",status:"已登记",who:r.role,body:r.summary,links:proof(r.evidence)});
 const receipt=(r:Row)=>[r.key,r.status,r.at,r.body?.length,r.links.length].join("|");
 const matching=rows.filter(r=>seen.includes(receipt(r))===seenTab&&(kind==="全部类型"||r.kind===kind)),count=Math.ceil(matching.length/6),idx=Math.min(n,Math.max(0,count-1)),slice=matching.slice(idx*6,idx*6+6),cur=slice.find(r=>r.key===picked)||slice[0];
 const jump=(l:Row["links"][number])=><a key={l.href+l.name} className="link-button" href={l.href} target={l.href.startsWith("?")?undefined:"_blank"} rel="noreferrer">{l.name} ↗</a>;
 function toggle(){if(!cur)return;const stamp=receipt(cur),list=seenTab?seen.filter(v=>v!==stamp):[...seen,stamp];localStorage.setItem(storage,JSON.stringify(list));setSeen(list)}
 return <div className="view" data-view="inbox"><h1 className="view-title">收件箱</h1><div className="bar page-inline-tools"><div className="tabs">{["待查看","已读"].map((t,i)=><button className="tab" aria-pressed={seenTab===!!i} key={t} onClick={()=>{tab(!!i);go(0);select("")}}>{t}</button>)}</div><select aria-label="筛选收件类型" value={kind} onChange={e=>{filter(e.target.value);go(0)}}>{["全部类型",...new Set(rows.map(r=>r.kind))].map(k=><option key={k}>{k}</option>)}</select></div>
 <div className="columns two"><div className="group"><div className="list">{slice.map(r=><button className="item item-button inbox-row" aria-pressed={r===cur} key={r.key} onClick={()=>select(r.key)}><Icon name={r.kind==="关系待办"?"square-check":r.kind==="口播稿"?"file":"layers"}/><span className="entry"><span className="ellipsis" title={r.title}>{r.title}</span></span><span className="end"><small>{r.at?bjTime(r.at):r.kind}</small><Icon name="right"/></span></button>)}{!slice.length&&<p className="panel dim">{error||(!day?"正在读取…":"没有符合条件的收件")}</p>}</div><Pager n={idx} count={count} go={go} label="收件"/></div>
 {cur&&<section className="panel inbox-detail"><div className="head"><h2>{cur.title}</h2><button className="link-button" onClick={toggle}>{seenTab?"标为未读":"标为已读"}</button></div>{[cur.kind,cur.who,cur.status].filter(Boolean).map((v,i)=><div key={i} className="inbox-fact"><Icon name={["file","people","layers"][i]}/>{v}</div>)}{cur.body&&<p className="inbox-desc clipped">{cur.body}</p>}<div className="controls">{cur.links.slice(0,2).map(jump)}<button className="link-button" onClick={()=>open(true)}>查看完整收件 ›</button></div></section>}</div>
 {full&&cur&&<Sheet title={cur.title} close={()=>open(false)}><p>{cur.body}</p>{cur.more}{cur.links.map(jump)}</Sheet>}</div>
}
