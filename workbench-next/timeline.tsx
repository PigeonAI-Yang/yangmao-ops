import React,{useEffect,useLayoutEffect,useMemo,useRef,useState} from "react";
import {collectAllEvents,collectRelationshipEvents,type DaySlice,type RlTask} from "../ui/timeline";
import {mountAxis} from "./axis";
import type {FrameProps} from "../ui/main";
import {processEvents,type AxisEvent} from "./process-events";
import {Icon} from "./icons";
import {Badge,Button,EmptyState,LinkAction,PageHeader,Segmented} from "./primitives";

const dayAt=(ms:number)=>new Date(ms+28800000).toISOString().slice(0,10);
const clock=(ms:number)=>new Date(ms+28800000).toISOString().slice(11,16);
const glyph=(e:AxisEvent)=>e.isSchedule?"schedcal":e.lane==="互动"?"people":e.platform==="bilibili"?"bili":e.platform==="x"?"x":"file";

function Popup({items,close}:{items:AxisEvent[];close:()=>void}){
  const [n,set]=useState(0);
  const dialog=useRef<HTMLDialogElement>(null);
  useEffect(()=>{dialog.current?.showModal()},[]);
  const e=items[n];
  return (
    <dialog ref={dialog} onClose={close}>
      <header className="dialog-title">
        <h2>{e.stateLabel}</h2>
        <form method="dialog"><Button variant="ghost" size="sm" type="submit" aria-label="关闭">×</Button></form>
      </header>
      <div className="dialog-content ds-stack">
        <h3>{e.title}</h3>
        <p className="ds-note">
          {dayAt(e.ms)} · {e.dateOnly?"当日记录，时刻未记录":e.timePrefix+" "+clock(e.ms)} · <Badge>{e.lane}</Badge>
        </p>
        {e.subLabel&&<p>{e.subLabel}</p>}
        {e.excerpt&&<p className="ds-note">{e.excerpt}</p>}
        {e.url&&/^https?:\/\//i.test(e.url)&&<LinkAction variant="link" size="sm" target="_blank" rel="noreferrer" href={e.url}>打开原址 ↗</LinkAction>}
        {e.details?.length?(
          <ul className="axis-evidence">
            {e.details.map((d,i)=>(
              <li key={i}>
                {d.href?<LinkAction variant="link" size="sm" href={d.href} target={d.original?"_blank":undefined} rel={d.original?"noreferrer":undefined}>{d.label}{d.original?" ↗":" ›"}</LinkAction>:d.label}
                {d.status&&<span className="ds-note"> · {d.status}</span>}
              </li>
            ))}
          </ul>
        ):null}
        {items.length>1&&(
          <nav className="pager">
            <Button variant="ghost" size="sm" disabled={!n} onClick={()=>set(n-1)} aria-label="上一条">‹</Button>
            {n+1} / {items.length}
            <Button variant="ghost" size="sm" disabled={n===items.length-1} onClick={()=>set(n+1)} aria-label="下一条">›</Button>
          </nav>
        )}
      </div>
    </dialog>
  );
}

async function get<T>(url:string,signal:AbortSignal):Promise<T>{
  const r=await fetch(url,{signal});
  if(!r.ok)throw Error("读取失败："+r.status);
  return r.json();
}

export function AxisPage({date,dates}:{date:string;dates:string[]}){
  const [range,setRange]=useState("日");
  const [base,setBase]=useState<AxisEvent[]>();
  const [relations,setRelations]=useState<AxisEvent[]>([]);
  const [error,setError]=useState("");
  const [missing,setMissing]=useState<string[]>([]);
  const [show,setShow]=useState<AxisEvent[]>();
  const root=useRef<HTMLDivElement>(null);
  const weekly=range==="周";
  const endDay=Date.parse(date+"T00:00:00Z")/60000+1440;
  const startDate=new Date((endDay-(weekly?7:1)*1440)*60000).toISOString().slice(0,10);
  const requested=dates.filter(d=>d>=startDate&&d<=date).sort().join(",");

  useEffect(()=>{
    const a=new AbortController();
    get<DaySlice[]>("/api/timeline",a.signal).then(d=>setBase(collectAllEvents(d))).catch(e=>{if(!a.signal.aborted)setError(e.message)});
    return ()=>a.abort();
  },[]);

  useEffect(()=>{
    const a=new AbortController();
    setRelations([]);setMissing([]);
    const days=requested?requested.split(","):[];
    Promise.allSettled(days.map(async d=>({date:d,tasks:(await get<{tasks:RlTask[]}>("/api/days/"+d+"/role-work",a.signal)).tasks}))).then(rs=>{
      if(!a.signal.aborted){
        setRelations(collectRelationshipEvents(rs.flatMap(r=>r.status==="fulfilled"?[r.value]:[])));
        setMissing(days.filter((_,i)=>rs[i].status==="rejected"));
      }
    });
    return ()=>a.abort();
  },[requested]);

  const [process,setProcess]=useState<AxisEvent[]>([]);
  const [unread,setUnread]=useState<string[]>([]);
  useEffect(()=>{
    const controller=new AbortController();
    const days=requested?requested.split(","):[];
    setProcess([]);setUnread([]);setShow(undefined);
    Promise.allSettled(days.map(async d=>processEvents(await get<NonNullable<FrameProps["day"]>>("/api/days/"+d,controller.signal)))).then(results=>{
      if(controller.signal.aborted)return;
      setProcess(results.flatMap(result=>result.status==="fulfilled"?result.value:[]));
      setUnread(days.filter((_,i)=>results[i].status==="rejected"));
    });
    return ()=>controller.abort();
  },[requested]);

  const groups=useMemo(()=>{
    const dated=new Map<number,AxisEvent[]>();
    const undated:AxisEvent[]=[];
    for(const e of [...base||[],...relations,...process].sort((a,b)=>a.ms-b.ms)){
      const d=dayAt(e.ms);if(d<startDate||d>date)continue;
      if(e.dateOnly&&!weekly){undated.push(e);continue}
      const t=weekly?Date.parse(d+"T00:00:00Z")/60000:Math.floor((e.ms+28800000)/60000)%1440;
      if(!dated.has(t))dated.set(t,[]);
      dated.get(t)!.push(e);
    }
    return {stops:Array.from(dated).sort(([a],[b])=>a-b),undated};
  },[base,relations,process,date,startDate,weekly]);

  useLayoutEffect(()=>{if(root.current)return mountAxis(root.current,range,endDay)},[range,groups,endDay]);

  return (
    <div className="view" data-view="timeline" ref={root}>
      <PageHeader
        title="时间线"
        subtitle={`业务日 ${date}`}
        actions={
          <div className="ds-inline-actions">
            <Segmented
              label="时间范围"
              value={range}
              options={[{value:"日",label:"日视图"},{value:"周",label:"周视图"}]}
              onChange={r=>{setShow(undefined);setRange(r)}}
            />
            <div className="chrono-scale" role="group" aria-label="时间刻度">
              <Button size="sm" className="fit-scale" disabled={!groups.stops.length}>适应高度</Button>
              <span>−</span>
              <input type="range" min="0" max="100" step="1" aria-label="时间轴缩放" disabled={!groups.stops.length}/>
              <span>+</span>
              <output/>
            </div>
          </div>
        }
      />
      {error&&<p className="ds-note ds-note--danger" role="alert">{error}</p>}
      {missing.length>0&&<p className="ds-note" role="status">以下日期的互动记录未读到：{missing.join("、")}</p>}
      {unread.length>0&&<p className="ds-note" role="status">以下业务日的过程记录未读到：{unread.join("、")}</p>}
      {groups.undated.length>0&&(
        <Button size="sm" className="axis-undated" onClick={()=>setShow(groups.undated)}>
          {groups.undated.length===1?groups.undated[0].title:"当日记录（"+groups.undated.length+" 条）"} · 时刻未记录 ›
        </Button>
      )}
      <section className="chrono-viewport" tabIndex={0} aria-label="时间轴事件" key={range+date}>
        {groups.stops.length?(
          <div className="chrono-paper">
            <div className="chrono-plot">
              <div className="chrono-ruler" aria-hidden="true"/>
              <ol className={"chronicle"+(weekly?" by-day":"")} aria-label="按时间排列的事件">
                {groups.stops.map(([minute,items],i)=>(
                  <li key={minute} className="chrono-stop" data-minute={minute}>
                    <span className="chrono-dot" aria-hidden="true"/>
                    {[items.slice(0,1),items.slice(1)].filter(a=>a.length).map((batch,j)=>{
                      const e=batch[0];
                      return (
                        <button key={j} type="button" className={"chrono-entry "+((i+j)%2?"right":"left")} onClick={()=>setShow(batch)}>
                          <span className="chrono-meta"><time>{weekly?dayAt(e.ms).slice(5):clock(e.ms)}</time> · <Icon name={glyph(e)}/>{weekly?"当日记录":e.stateLabel}</span>
                          <span className="chrono-name">{e.title}{batch.length>1?" 等 "+batch.length+" 条":""}</span>
                        </button>
                      );
                    })}
                  </li>
                ))}
              </ol>
            </div>
          </div>
        ):(
          <EmptyState text={base?"本时段没有已记录时刻的事件。":"正在读取时间线…"}/>
        )}
      </section>
      {show&&<Popup items={show} close={()=>setShow(undefined)}/>}
    </div>
  );
}
