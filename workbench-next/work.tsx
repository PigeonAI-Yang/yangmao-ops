import {RelationshipInboxLinks} from "./handoff-records";
import React,{useEffect,useState} from "react";
import {RoleWork,type Task} from "../ui/role-work";
import type {FrameProps} from "../ui/main";
import {Pager,Sheet,bjTime,route,useRead} from "./controls";
import {Icon} from "./icons";
import {Badge,Button,EmptyState,LinkAction,PageHeader,Panel,Segmented} from "./primitives";

const names:Record<string,string>={assigned:"待领取",claimed:"处理中",delivered:"待签收",received:"已签收"};
const actions:Record<string,string>={assign:"派发",claim:"领取",deliver:"交付",receive:"签收"};
/* 发布单的稿版来自服务端推导（publication.draft）：发布单自身没有交付包，
 * 稿在来源单的交付包里，取本单的 packages 会得到空，误显示「—」。
 * 非发布单仍按自己的交付包显示。 */
export function draftRevision(t:Task):string|null{
  if(t.publication)return t.publication.draft?`r${t.publication.draft.revision}`:null;
  return t.packages?.[0]?`r${t.packages[0].revision}`:null;
}
/* 岗位卡底部那一行：发布单的原工单状态与服务端推导结论可能不同
 * （已确认发布的单原工单仍停 claimed），并排写清「原单状态」，
 * 不裸写一个词，免得和上方状态栏互相矛盾。非发布单照旧只写状态。 */
export function footState(t:Task):string{
  const state=names[t.state]||t.state;
  return t.publication?`原单状态：${state}`:state;
}

type HandoffNoticeConfig={assigned_timeout_minutes?:number};

export function assignedAgeMinutes(t:Task,now=Date.now()):number|null{
  if(t.state!=="assigned")return null;
  const assignedAt=t.events.find(e=>e.action==="assign")?.at||t.created_at;
  const at=Date.parse(assignedAt||"");
  if(!Number.isFinite(at))return null;
  return Math.max(0,Math.floor((now-at)/60000));
}

export function assignedOverdue(t:Task,timeoutMinutes:number,now=Date.now()):boolean{
  const age=assignedAgeMinutes(t,now);
  return age!==null&&age>=timeoutMinutes;
}

export function Work({date,day}:Pick<FrameProps,"date"|"day">){
  const params=new URLSearchParams(location.search);
  const requested=Number(params.get("task"));
  const intent=params.get("relationship");
  const [tick,refresh]=useState(0);
  const {data,error}=useRead<{tasks:Task[];observed_at?:string;observation_replay?:boolean}>("/api/days/"+date+"/role-work",tick);
  const notice=useRead<HandoffNoticeConfig>("/api/writing-handoff/notification-config");
  const assignedTimeout=notice.data?.assigned_timeout_minutes||30;
  const observedAt=Date.parse(data?.observed_at||"");
  const referenceAt=data?.observation_replay&&Number.isFinite(observedAt)?observedAt:Date.now();
  const [state,filter]=useState("all");
  const [n,go]=useState<number|null>(null);
  const [id,pick]=useState(requested);
  const [drawer,inspect]=useState(true);
  const [sheet,open]=useState<null|number|"assign"|"receipts">(null);

  useEffect(()=>{const t=setInterval(()=>refresh(v=>v+1),15000);return ()=>clearInterval(t)},[]);

  const tasks=(data?.tasks||[]).filter(t=>!["follow_candidate","unfollow_review"].includes(intent||"")||t.relationship?.intent===intent);
  const filtered=tasks.filter(t=>state==="all"||t.state===state);
  const size=5;
  const count=Math.ceil(filtered.length/size);
  const idx=Math.min(n??Math.max(0,Math.floor(filtered.findIndex(t=>t.id===id)/size)),Math.max(0,count-1));
  const rows=filtered.slice(idx*size,idx*size+size);
  const cur=rows.find(t=>t.id===id)||rows[0];
  const curAssignedAge=cur?assignedAgeMinutes(cur,referenceAt):null;
  const close=()=>{open(null);refresh(x=>x+1)};

  return (
    <div className="view" data-view="work">
      <PageHeader
        title="派单与交接"
        subtitle={`业务日 ${date} · 共 ${tasks.length} 单`}
        actions={
          <>
            <Button onClick={()=>open("receipts")}>派单回执</Button>
            <LinkAction variant="secondary" href={route("queue",date)}>短帖队列</LinkAction>
            <Button variant="primary" onClick={()=>open("assign")}>新建派单</Button>
          </>
        }
      />

      <RelationshipInboxLinks day={day} date={date}/>

      <div className={drawer?"columns two work-columns":"columns"}>
        <Panel
          title="岗位任务"
          flush
          meta={<Badge>{filtered.length} 项</Badge>}
        >
          <div className="ds-table-toolbar">
            <Segmented
              label="状态筛选"
              value={state}
              options={[
                {value:"all",label:"全部"},
                {value:"assigned",label:"待领取"},
                {value:"claimed",label:"处理中"},
                {value:"delivered",label:"待签收"},
                {value:"received",label:"已签收"},
              ]}
              onChange={k=>{filter(k);go(0);inspect(true)}}
            />
          </div>
          <div className="list">
            {rows.map(t=>{
              const overdue=assignedOverdue(t,assignedTimeout,referenceAt);
              return (
                <button
                  key={t.id}
                  type="button"
                  className={overdue?"item item-button work-row work-row--overdue":"item item-button work-row"}
                  aria-pressed={drawer&&cur?.id===t.id}
                  onClick={()=>{pick(t.id);inspect(true)}}
                >
                  <Icon name="file"/>
                  <span className="work-title">
                    <strong className="ellipsis" title={t.title}>{t.title}</strong>
                    <small>#{t.id}</small>
                  </span>
                  <span className="work-role">{t.publication?(t.publication.owner||"—"):t.assignee}</span>
                  <Badge tone={overdue?"warning":t.publication?.status==="confirmed"||t.state==="received"?"success":"neutral"}>
                    {overdue?"超时":t.publication?.actual_result||names[t.state]||t.state}
                  </Badge>
                  <Icon name="right"/>
                </button>
              );
            })}
            {!rows.length&&<EmptyState text={error||(!data?"正在读取任务…":"没有符合条件的任务。")}/>}
          </div>
          <Pager n={idx} count={count} go={go} label="任务"/>
        </Panel>

        {drawer&&cur&&(
          <Panel
            title={`岗位卡 #${cur.id}`}
            meta={
              <Badge tone={cur.publication?.status==="confirmed"||cur.state==="received"?"success":"info"} dot>
                {cur.publication?.actual_result||names[cur.state]||cur.state}
              </Badge>
            }
            actions={<Button variant="ghost" size="sm" aria-label="关闭详情" onClick={()=>inspect(false)}>×</Button>}
          >
            <dl className="ds-dl">
              {[
                ["待处理人",cur.publication?(cur.publication.owner||"—"):cur.assignee],
                ["原工单经办",cur.assignee],
                ["接收",cur.recipient],
                ["稿版",draftRevision(cur)],
                ["原单口径",footState(cur)],
                ["未领取时长",curAssignedAge===null?"—":`${curAssignedAge} 分钟`],
              ].map(([k,v])=>(
                <div className="ds-dl__row" key={k}>
                  <dt>{k}</dt>
                  <dd>{v||"—"}</dd>
                </div>
              ))}
            </dl>
            {cur.brief&&<p className="ds-note clipped" title={cur.brief}>{cur.brief}</p>}
            <ol className="audit-trail">
              {cur.events.slice(-3).map((e,i)=>(
                <li key={i}><time>{bjTime(e.at)}</time>{e.actor} · {actions[e.action]||e.action}</li>
              ))}
            </ol>
            <div className="ds-inline-actions">
              <Button variant="primary" size="sm" onClick={()=>open(cur.id)}>打开原单 ›</Button>
              {cur.publication?.permalink&&(
                <LinkAction variant="link" size="sm" href={cur.publication.permalink} target="_blank" rel="noreferrer">打开原帖 ↗</LinkAction>
              )}
            </div>
          </Panel>
        )}
      </div>

      {sheet!==null&&(
        <Sheet title={typeof sheet==="number"?"岗位原单 #"+sheet:sheet==="assign"?"新建派单":"派单回执"} close={close}>
          <RoleWork date={date} onAssigned={close} focus={sheet} facts={day?.facts||[]} drafts={day?.drafts||[]}/>
        </Sheet>
      )}
    </div>
  );
}
