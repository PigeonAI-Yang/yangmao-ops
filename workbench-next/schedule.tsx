import React,{useEffect,useState} from "react";
import type {FrameProps} from "../ui/main";
import type {DaySlice} from "../ui/timeline";
import {composeShortQueue,statusLabel,statusDetail,type QueueRow,type QueueDraft} from "../ui/short-queue";
import {shortDeliveryProgress} from "../ui/short-delivery";
import type {Task} from "../ui/role-work";
import {Sheet,bjDay,bjTime,route,useRead} from "./controls";
import {DataTable} from "./data-table";
import {Icon} from "./icons";
import {Badge,Button,LinkAction,PageHeader,Panel,Segmented} from "./primitives";

type Row={
  id:string;
  time?:string|null;
  channel:string;
  title:string;
  state:string;
  tab:string;
  source:string;
  identity?:string;
  binding?:string;
  next?:string;
  note?:string;
  links:{title:string;url:string}[];
};

function queueProgress(row:QueueRow,date:string,current:boolean,tasks?:Task[]){
  const onlyReconcile=["awaiting_reconciliation","reconcile_manual_schedule","queue_unverified","unknown"].includes(row.status)||row.job?.state==="unknown";
  const progress=current&&tasks?shortDeliveryProgress(tasks,row.fact,row.revision):undefined;
  const binding=progress?.binding||(current&&!tasks?"交付包：岗位单未读到，绑定待核":undefined);
  if(row.handoffError)return {binding,onlyReconcile:true,next:row.taskHref?"请沿岗位原单核对本版交接回执。":"交接回执待核；当前没有可确认的岗位原单链接。"};
  if(onlyReconcile)return {binding,onlyReconcile:true,next:row.taskHref?"下一步：发布负责人沿岗位原单对账，勿重排或重发。":"下一步：先核对原单；当前没有可确认的岗位原单链接。"};
  if(!current)return {onlyReconcile};
  const actor=progress?.actor||row.grantable?.actor||"排期负责人";
  if(row.job||!["draft_only","prepared"].includes(row.status))return {binding,onlyReconcile};
  if(progress?.blocker)return {binding,onlyReconcile,next:progress.blocker};
  if(progress&&progress.next<6)return {
    binding,onlyReconcile,
    next:`下一步：${actor} · ${progress.step}。请在稿件审核中办理；未审核通过先审核。`,
    deliveryHref:progress.delivery?"/"+route("work",date,{task:String(progress.delivery.id)}):undefined,
  };
  return {binding,onlyReconcile,next:`下一步：${actor} · 放行并加入队列（系统自动补齐交接准备）。`};
}

export function Schedule({day,date}:Pick<FrameProps,"date"|"day">){
  const [filter,set]=useState("全部");
  const [selected,show]=useState<Row>();
  const [tick,refresh]=useState(0);
  const [queue,load]=useState<Awaited<ReturnType<typeof composeShortQueue>>>();
  const [error,problem]=useState("");
  const timeline=useRead<DaySlice[]>("/api/timeline",tick);
  const signature=JSON.stringify((day?.drafts||[]).filter(d=>d.channel==="x"&&d.revision>0).map(d=>({fact:d.fact,title:d.title,revision:d.revision})));

  useEffect(()=>{
    let live=true;problem("");
    composeShortQueue(date,JSON.parse(signature) as QueueDraft[]).then(v=>{if(live)load(v)}).catch(e=>{if(live)problem(e.message)});
    return ()=>{live=false};
  },[date,signature,tick]);

  const rows:Row[]=[];
  for(const q of queue?.rows||[]){
    if(q.job&&q.job.day!==date)continue;
    const h=q.handoff?.receipt;
    const tab=["published","manual_published"].includes(q.status)?"已发布"
      :["queued_scheduled","manual_scheduled","queued_due","preparing","intent"].includes(q.status)&&(!q.job||q.job.purpose==="publish")?"已排期"
      :["draft_only","prepared"].includes(q.status)&&!q.job?"待放行":"其他";
    const actual=tab==="已发布"?h?.published_at||String(q.job?.receipt?.published_at||""):null;
    const time=actual||(tab==="已发布"?null:(q.job?.due_at||h?.planned_at||h?.schedule_authorization?.target_at));
    const current=Boolean(day?.drafts.some(d=>d.fact===q.fact&&d.channel==="x"&&d.revision===q.revision));
    const {binding,next,onlyReconcile,deliveryHref}=queueProgress(q,date,current,queue?.tasks);
    const state=q.handoffError?"交接回执待核":q.status==="prepared"&&!q.job?(h?.state==="prepared"?"已准备，待放行":"待放行"):(q.status==="queued_scheduled"?"已入队，已定时":statusLabel[q.status]);
    const identity=`${date} · ${q.fact||"稿号待核"} · X 短帖 · ${q.revision?`第 ${q.revision} 版`:"稿版待核"}`;
    const permalink=h?.url||(q.status==="published"&&typeof q.job?.receipt?.permalink==="string"?q.job.receipt.permalink:undefined);
    rows.push({
      id:q.key,time,channel:"X 短帖",title:q.title||q.fact||("任务 #"+q.job?.task),identity,state,tab,
      source:q.job?"队列原单":"稿件交接",binding,next,note:statusDetail(q),
      links:[
        ...(q.taskHref?[{title:"岗位原单",url:q.taskHref}]:[]),
        ...(!onlyReconcile&&deliveryHref?[{title:"交付原单",url:deliveryHref}]:[]),
        ...(!onlyReconcile&&q.handoffHref?[{title:"稿版交接",url:q.handoffHref}]:[]),
        ...(!onlyReconcile&&permalink?[{title:"原帖",url:permalink}]:[]),
      ],
    });
  }
  for(const p of timeline.data?.find(d=>d.date===date)?.publications||[]){
    if(p.url&&rows.some(r=>r.tab==="已发布"&&r.links.some(l=>l.url===p.url)))continue;
    rows.push({
      id:"pub:"+(p.url||p.title),time:p.date_only?null:p.published_at,
      channel:p.platform==="bilibili"?"B 站":p.platform==="x"?p.kind==="article"?"X 长文":"X 帖文":p.platform,
      title:p.title,state:"已发布",tab:"已发布",source:"实发回执",
      links:p.url?[{title:"查看原帖",url:p.url}]:[],
    });
  }

  const items=rows.filter(r=>filter==="全部"||r.tab===filter).sort((a,b)=>(Date.parse(a.time||"")||Infinity)-(Date.parse(b.time||"")||Infinity));
  const [archive,openArchive]=useState(false);

  return (
    <div className="view" data-view="schedule">
      <PageHeader
        title="发布排期"
        subtitle={`业务日 ${date} · 北京时间`}
        actions={
          <>
            <Button onClick={()=>openArchive(true)}>旧排期</Button>
            <Button variant="primary" onClick={()=>refresh(t=>t+1)}><Icon name="refresh"/>刷新</Button>
          </>
        }
      />

      <Panel
        title="排期列表"
        flush
        meta={<Badge>{items.length} 条</Badge>}
      >
        <div className="ds-table-toolbar">
          <Segmented
            label="排期状态筛选"
            value={filter}
            options={["全部","已排期","待放行","已发布","其他"].map(t=>({value:t,label:t}))}
            onChange={set}
          />
        </div>
        <DataTable
          label="排期"
          data={items}
          rowKey={r=>r.id}
          resetKey={filter+"|"+date}
          cols={[
            {key:"time",label:"时间",weight:4},
            {key:"channel",label:"渠道",weight:3},
            {key:"title",label:"标题",weight:9,long:true},
            {key:"state",label:"状态",weight:4,long:true},
            {key:"receipt",label:"回执",weight:4},
          ]}
          cell={(r,c)=>{
            if(c.key==="time")return <span title={r.time||""}>{r.time?(bjDay(r.time)===date?"":bjDay(r.time).slice(5)+" ")+bjTime(r.time):"—"}</span>;
            if(c.key==="channel")return <Badge>{r.channel}</Badge>;
            if(c.key==="title")return <span className="dt-text" title={r.title}>{r.title}{r.identity&&<div className="ds-note">{r.identity}</div>}</span>;
            if(c.key==="state")return <Badge tone={r.tab==="已发布"?"success":r.tab==="已排期"?"info":r.tab==="待放行"?"warning":"neutral"}>{r.state}</Badge>;
            return <Button variant="link" size="sm" aria-label={r.identity?`${r.source} · ${r.identity}`:undefined} onClick={()=>show(r)}>{r.source} ›</Button>;
          }}
          emptyText={!queue&&!error||!timeline.data&&!timeline.error?"正在读取…":"没有符合条件的记录。"}
        />
      </Panel>

      {(error||timeline.error||queue?.warnings.length)?(
        <details className="ds-details">
          <summary>部分记录未读到</summary>
          {[error,timeline.error,...queue?.warnings||[]].filter(Boolean).map((x,i)=><p className="ds-note ds-note--danger" key={i}>{x}</p>)}
        </details>
      ):null}

      {selected&&(
        <Sheet title={selected.title} close={()=>show(undefined)}>
          <div className="ds-stack">
            <p className="ds-note">{selected.identity||selected.channel}</p>
            <p><Badge tone={selected.tab==="已发布"?"success":"info"}>{selected.state}</Badge> · {selected.time||"时刻未记录"}</p>
            {selected.binding&&<p className="ds-note">{selected.binding}</p>}
            {selected.next&&<p>{selected.next}</p>}
            {selected.note&&<p className="ds-note">{selected.note}</p>}
            <div className="ds-inline-actions">
              {selected.links.filter(l=>l.url.startsWith("/")||/^https?:\/\//.test(l.url)).map(l=>(
                <LinkAction key={l.title} variant="secondary" size="sm" href={l.url} target={l.url.startsWith("/")?undefined:"_blank"} rel="noreferrer">{l.title} ↗</LinkAction>
              ))}
            </div>
          </div>
        </Sheet>
      )}

      {archive&&(
        <Sheet title="旧系统排期" close={()=>openArchive(false)}>
          <div className="ds-stack">
            <p className="ds-note">{day?.schedule.status==="archived"?"原库暂不可读，目前显示已保存的快照。":"旧系统的排期记录保留在台账中。"}</p>
            <LinkAction variant="link" href={route("ledger",date)}>打开旧排期台账 ›</LinkAction>
          </div>
        </Sheet>
      )}
    </div>
  );
}
