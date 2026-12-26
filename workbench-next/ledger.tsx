import {ProductionRecords,productionRecords} from "./handoff-records";
import React,{useState} from "react";
import type {FrameProps} from "../ui/main";
import {Icon} from "./icons";
import {DataTable} from "./data-table";
import {Badge,Button,LinkAction,PageHeader,Panel,Segmented} from "./primitives";

type Day=NonNullable<FrameProps["day"]>;
type Row=Day["schedule"]["items"][number];
const stateName:Record<string,string>={queued:"待执行",published:"已发布",followed:"已关注",unfollowed:"已取关",failed:"失败",scheduled:"已排期",cancelled:"已取消"};

function dayOf(stamp:string){
  if(!stamp)return "";
  const date=new Date(stamp);
  return Number.isFinite(date.valueOf())?date.toLocaleDateString("en-CA",{timeZone:"Asia/Shanghai"}):"";
}

export function Ledger({day}:{day:Day}){
  const [kind,setKind]=useState<"schedule"|"interaction">(()=>new URLSearchParams(location.search).get("tab")==="interaction"?"interaction":"schedule");
  const [filter,setFilter]=useState("");
  const [q,search]=useState("");
  const [active,show]=useState<Row>();
  const [,redraw]=useState(0);
  const isProd=new URLSearchParams(location.search).get("tab")==="production";
  const ledger=day[kind];
  const dates=Array.from(new Set(ledger.items.map(r=>dayOf(r.at)).filter(Boolean))).sort();
  const rows=ledger.items.filter(r=>(!filter||dayOf(r.at)===filter)&&[r.id,"#"+r.id,r.kind,r.topic,stateName[r.status],r.status].join(" ").toLowerCase().includes(q.toLowerCase()));

  function switchKind(k:"schedule"|"interaction"){
    const u=new URL(location.href);
    u.searchParams.set("tab",k);
    history.replaceState(null,"",u);
    setKind(k);setFilter("");search("");show(undefined);
    if(k===kind)redraw(v=>v+1);
  }

  return (
    <div className="view" data-view="ledger">
      <PageHeader
        title="台账"
        subtitle={`业务日 ${day.date}`}
        actions={
          <div className="ds-inline-actions">
            <Segmented
              label="台账类型"
              value={isProd?"production":kind}
              options={[
                {value:"schedule",label:"旧排期"},
                {value:"interaction",label:"互动流水"},
              ]}
              onChange={v=>{if(v==="schedule"||v==="interaction")switchKind(v)}}
            />
            <LinkAction variant="secondary" size="sm" href={productionRecords(day.date)}>历史制作记录</LinkAction>
          </div>
        }
      />

      {isProd?(
        <ProductionRecords day={day}/>
      ):(
        <Panel
          title={kind==="schedule"?"旧排期台账":"互动流水台账"}
          flush
          meta={<Badge>{rows.length} 条</Badge>}
        >
          <div className="ds-table-toolbar">
            <div className="ds-inline-actions">
              <span className="ledger-date-wrap">
                <Icon name="calendar"/>
                <span>{dates.length?dates[0]+" — "+dates.at(-1):"业务日"}</span>
                <select aria-label="按业务日筛选" value={filter} onChange={e=>setFilter(e.target.value)}>
                  <option value="">全部日期</option>
                  {dates.map(d=><option key={d}>{d}</option>)}
                </select>
              </span>
              <label className="search-wrap">
                <Icon name="search"/>
                <input type="search" placeholder="按原单查找" aria-label="按原单查找" value={q} onChange={e=>search(e.target.value)}/>
              </label>
            </div>
          </div>
          <DataTable
            label="台账"
            data={rows}
            rowKey={r=>r.id}
            resetKey={kind+"|"+filter+"|"+q}
            cols={[
              {key:"day",label:"业务日",weight:3},
              {key:"kind",label:kind==="schedule"?"渠道":"操作",weight:3},
              {key:"topic",label:kind==="schedule"?"稿件":"对象",weight:8,long:true},
              {key:"status",label:"状态",weight:3},
              {key:"id",label:"原单",weight:3},
            ]}
            cell={(r,c)=>{
              if(c.key==="day")return dayOf(r.at)||"—";
              if(c.key==="kind")return <Badge>{r.kind}</Badge>;
              if(c.key==="topic")return <span className="dt-text">{r.topic||"—"}</span>;
              if(c.key==="status")return <Badge tone={r.status==="published"||r.status==="followed"?"success":r.status==="failed"?"danger":"neutral"}>{stateName[r.status]||r.status}</Badge>;
              return <Button variant="link" size="sm" onClick={()=>show(r)}>#{r.id}</Button>;
            }}
            emptyText={ledger.status==="missing"?"台账未找到":ledger.items.length?"没有符合条件的记录":"暂无记录"}
          />
        </Panel>
      )}

      {active&&(
        <dialog ref={d=>{if(d&&!d.open)d.showModal()}} onClose={()=>show(undefined)}>
          <header className="dialog-title">
            <h2>原单 #{active.id}</h2>
            <form method="dialog"><Button variant="ghost" size="sm" type="submit" aria-label="关闭">×</Button></form>
          </header>
          <div className="dialog-content ds-stack">
            <p>{active.kind} · {active.topic||"—"}</p>
            <p className="ds-note"><Badge>{stateName[active.status]||active.status}</Badge> · {active.at||"时间未记录"}</p>
            {active.receipt&&<p className="ds-note">{active.receipt}</p>}
            {active.url&&/^https?:\/\//i.test(active.url)&&<LinkAction variant="link" size="sm" href={active.url} target="_blank" rel="noreferrer">打开原址 ↗</LinkAction>}
          </div>
        </dialog>
      )}
    </div>
  );
}
