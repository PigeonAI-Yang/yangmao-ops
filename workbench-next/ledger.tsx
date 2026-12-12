import {ProductionRecords,productionRecords} from "./handoff-records";
import React,{useState} from "react";
import type {FrameProps} from "../ui/main";
import {Icon} from "./icons";
import {DataTable} from "./data-table";

type Day = NonNullable<FrameProps["day"]>;
type Row = Day["schedule"]["items"][number];
const stateName:Record<string,string>={queued:"待执行",published:"已发布",followed:"已关注",unfollowed:"已取关",failed:"失败",scheduled:"已排期",cancelled:"已取消"};
function dayOf(stamp:string){
  if(!stamp) return "";
  const date=new Date(stamp);
  return Number.isFinite(date.valueOf())?date.toLocaleDateString("en-CA",{timeZone:"Asia/Shanghai"}):"";
}
export function Ledger({day}:{day:Day}){
  const [kind,setKind]=useState<"schedule"|"interaction">(()=>new URLSearchParams(location.search).get("tab")==="interaction"?"interaction":"schedule"),[filter,setFilter]=useState(""),[q,search]=useState(""),[active,show]=useState<Row>();
  const [,redraw]=useState(0);
  const ledger=day[kind],dates=Array.from(new Set(ledger.items.map(r=>dayOf(r.at)).filter(Boolean))).sort();
  const rows=ledger.items.filter(r=>(!filter||dayOf(r.at)===filter)&&[r.id,"#"+r.id,r.kind,r.topic,stateName[r.status],r.status].join(" ").toLowerCase().includes(q.toLowerCase()));
  return <div className="view" data-view="ledger"><div className="bar ledger-title"><h1 className="view-title">台账</h1></div>
    <div className="tabs">{(["schedule","interaction"] as const).map(k=><button key={k} className="tab" aria-pressed={k===kind} onClick={()=>{const u=new URL(location.href);u.searchParams.set("tab",k);history.replaceState(null,"",u);setKind(k);setFilter("");search("");show(undefined);if(k===kind)redraw(v=>v+1)}}>{k==="schedule"?"旧排期":"互动流水"}</button>)}<a href={productionRecords(day.date)}>历史制作记录</a></div>
    {new URLSearchParams(location.search).get("tab")==="production"?<ProductionRecords day={day}/>:<>
    <div className="bar ledger-tools"><div className="controls"><span className="ledger-date-wrap"><Icon name="calendar"/><span>{dates.length?dates[0]+" — "+dates.at(-1):"业务日"}</span><select aria-label="按业务日筛选" value={filter} onChange={e=>setFilter(e.target.value)}><option value="">全部日期</option>{dates.map(d=><option key={d}>{d}</option>)}</select></span>
    <label className="search-wrap"><Icon name="search"/><input type="search" placeholder="按原单查找" aria-label="按原单查找" value={q} onChange={e=>search(e.target.value)}/></label></div></div>
    <div className="group"><DataTable label="台账" data={rows} rowKey={r=>r.id} resetKey={kind+"|"+filter+"|"+q}
      cols={[
        {key:"day",label:"业务日",weight:3},
        {key:"kind",label:kind==="schedule"?"渠道":"操作",weight:3},
        {key:"topic",label:kind==="schedule"?"稿件":"对象",weight:8,long:true},
        {key:"status",label:"状态",weight:3},
        {key:"id",label:"原单",weight:3},
      ]}
      cell={(r,c)=>{
        if(c.key==="day")return dayOf(r.at)||"\u2014";
        if(c.key==="kind")return r.kind;
        if(c.key==="topic")return <span className="dt-text">{r.topic||"\u2014"}</span>;
        if(c.key==="status")return stateName[r.status]||r.status;
        return <button className="link-button" onClick={()=>show(r)}>#{r.id}</button>;
      }}
      emptyText={ledger.status==="missing"?"台账未找到":ledger.items.length?"没有符合条件的记录":"暂无记录"}/></div>
    {active&&<dialog ref={d=>{if(d&&!d.open)d.showModal()}} onClose={()=>show(undefined)}><header className="dialog-title"><h2>原单 #{active.id}</h2><form method="dialog"><button className="icon-button" aria-label="关闭">×</button></form></header><div className="dialog-content"><p>{active.kind} · {active.topic||"—"}</p><p>{stateName[active.status]||active.status} · {active.at||"时间未记录"}</p>{active.receipt&&<p>{active.receipt}</p>}{active.url&&/^https?:\/\//i.test(active.url)&&<a href={active.url} target="_blank" rel="noreferrer">打开原址 ↗</a>}</div></dialog>}
    </>}
  </div>
}
