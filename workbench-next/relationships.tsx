import React,{createContext,useContext,useState} from "react";
import type {FrameProps} from "../ui/main";
import type {Task} from "../ui/role-work";
import {useOverview} from "../ui/social-overview";
import {TaskAdmin,ScheduleControl,taskResult,type TaskLayoutProps} from "../ui/task-admin";
import {GrowthPolicyPanel} from "../ui/growth-policy";
import {FollowParameters} from "./follow-parameters";
import {FollowingScanPanel} from "./following-scan";
import {RelationshipCleanupPanel} from "./relationship-cleanup";
import {Sheet,bjDay,bjTime,route,useRead} from "./controls";
import {DataTable} from "./data-table";
import {Badge,Button,EmptyState,LinkAction,PageHeader,Panel,Segmented} from "./primitives";
import "./relationships.css";

const names:Record<string,string>={
  follow_candidate:"关注候选",unfollow_review:"取关复核",nightly_audit:"夜审复核",
  assigned:"待领取",claimed:"处理中",delivered:"待签收",received:"已签收",
  followed_manually:"已关注",unfollowed_manually:"已取关",followback_confirmed:"已确认回关",
  no_followback_observed:"已核未回关",observation_unknown:"回关待核",no_action:"决定不操作",
  action_unknown:"动作待对账",followed:"已关注",unfollowed:"已取关",
};

function LaneStatus({tasks,error,message,loading,busy,toggle,saveSchedule,reload,editingParams}:TaskLayoutProps & {editingParams:boolean}){
  return (
    <Panel
      title="运行状态"
      actions={<Button variant="link" size="sm" disabled={loading||busy} onClick={reload}>刷新状态</Button>}
    >
      <div className="rel-status">
        {["relationship_follow","relationship_review"].map((id,i)=>{
          const task=tasks.find(t=>t.id===id);
          const label=i?"取关 · 到期复核":"X 关注";
          if(!task)return <p className="ds-note" key={id}>{label}：{loading?"正在读取…":"未取得班次状态"}</p>;
          return (
            <div className="rel-lane" key={id}>
              <div>
                <strong>{label}</strong>
                <small>{task.schedule?.text?.replace(/^全天持续[；， ]*/,"")||""}</small>
              </div>
              <div>
                <small>最近班次</small>
                <span>{taskResult(task)}</span>
                {task.online_hold&&<Badge tone="warning" dot>暂停：{task.online_hold.reason||"待复核"}</Badge>}
              </div>
              <div>
                {i&&!editingParams?<ScheduleControl task={task} busy={busy} onSave={saveSchedule}/>:<span>{i?task.schedule?.at||"—":"全天持续"}</span>}
              </div>
              <div className="rel-switch">
                <Badge tone={task.enabled===true?"success":"neutral"} dot>
                  {task.enabled===true?"已开启":task.enabled===false?"已关闭":"状态未知"}
                </Badge>
                {typeof task.enabled==="boolean"&&(
                  <button
                    type="button"
                    role="switch"
                    className="switch"
                    aria-label={label+"开关"}
                    aria-checked={task.enabled}
                    disabled={busy||loading||!!error||!task.controllable||task.integration==="not_integrated"}
                    onClick={()=>toggle(task,!task.enabled)}
                  />
                )}
              </div>
            </div>
          );
        })}
      </div>
      {error&&<p className="ds-note ds-note--danger" role="alert">{error}</p>}
      {message&&<p className="ds-note ds-note--success" role="status">{message}</p>}
    </Panel>
  );
}

type Row={id:string;kind:string;target:string;state:string;at?:string;href?:string;evidence?:string};
type PageData=Pick<FrameProps,"date"|"day"|"error">;
const PageContext=createContext<PageData|null>(null);

export function Relationships(props:PageData){
  const catalog=useOverview(props.date,7);
  const [platform,selectPlatform]=useState(()=>new URLSearchParams(location.search).get("platform")||"x");
  const platforms=catalog.data?.platforms||[];
  const active=platforms.find(p=>p.id===platform);
  const isX=platform==="x";
  const name=active?.name||(isX?"X":"");

  function select(id:string){
    const url=new URL(location.href);
    url.searchParams.set("platform",id);
    history.pushState(null,"",url);
    selectPlatform(id);
  }

  return (
    <div className="view" data-view="relationships">
      <PageHeader
        title={isX?"账号互动 · X 关注与取关":name?`${name} · 账号互动`:"账号互动"}
        subtitle={active?.account?.id||`业务日 ${props.date}`}
        actions={
          <label className="ds-note">
            平台{" "}
            <select aria-label="社媒平台" value={platform} onChange={e=>select(e.target.value)}>
              {!platforms.some(p=>p.id==="x")&&<option value="x">X</option>}
              {!isX&&!active&&<option value={platform}>{catalog.loading?"读取中…":"未知平台"}</option>}
              {platforms.map(p=><option value={p.id} key={p.id}>{p.name}</option>)}
            </select>
          </label>
        }
      />
      {catalog.error&&<p className="ds-note ds-note--danger" role="alert">平台列表读取失败：{catalog.error}</p>}
      {isX?(
        <PageContext.Provider value={props}><TaskAdmin Layout={RelationshipLayout}/></PageContext.Provider>
      ):(
        <Panel>
          <EmptyState text={active?name+"尚未接入账号互动。":catalog.loading?"正在读取平台…":catalog.error?"暂时无法确认这个平台。":"未找到这个平台，请重新选择。"}/>
        </Panel>
      )}
    </div>
  );
}

function RelationshipLayout(control:TaskLayoutProps){
  const {date,day,error}=useContext(PageContext)!;
  const reviewTask=control.tasks.find(t=>t.id==="relationship_review");
  const [tab,select]=useState(()=>new URLSearchParams(location.search).get("relTab")||"复核单");
  const [filter,setFilter]=useState("全部");
  const [history,showHistory]=useState(false);
  const [query,search]=useState("");
  const [revision,refresh]=useState(0);
  const [picked,pick]=useState<Row>();
  const cases=useRead<{tasks:Task[]}>("/api/days/"+date+"/role-work",revision);
  const related=(cases.data?.tasks||[]).filter(t=>t.relationship).sort((a,b)=>b.id-a.id);
  const review=tab==="复核单";
  const legacy=!review&&history;
  const rows:Row[]=review
    ?related.map(t=>({id:String(t.id),kind:names[t.relationship!.intent]||t.relationship!.intent,target:t.relationship!.target,state:names[t.state]||t.state,href:route("work",date,{task:String(t.id)})}))
    :legacy
    ?(day?.interaction.items||[]).filter(r=>/关注|取关|follow/i.test(r.kind+" "+r.status)).map(r=>({id:String(r.id),kind:r.kind,target:r.topic||"—",state:names[r.status]||r.status,at:r.at,evidence:r.receipt||undefined}))
    :related.flatMap(t=>{
      const r=t.relationship!,href=route("work",date,{task:String(t.id)});
      const observed=r.observations.map(o=>({id:String(t.id),kind:names[r.intent]||r.intent,target:r.target,state:names[o.outcome]||o.outcome,at:o.at,href,evidence:o.evidence}));
      if(r.manual_action&&!r.manual_action.confirmed_at&&!observed.some(o=>o.state===names.action_unknown))observed.push({id:String(t.id),kind:names[r.intent]||r.intent,target:r.target,state:"动作待对账",at:r.manual_action.prepared_at,href,evidence:"尚无确认回执"});
      return observed;
    }).sort((a,b)=>Date.parse(b.at)-Date.parse(a.at));

  const matches=rows.filter(r=>(!review||filter==="全部"||r.kind===filter)&&[r.id,r.target,r.state,r.kind].join(" ").toLowerCase().includes(query.trim().replace(/^@/,"").toLowerCase()));
  const problem=legacy?error:cases.error;
  const loading=legacy?!day:!cases.data;

  return (
    <div className="ds-stack">
      <LaneStatus {...control} editingParams={tab==="运行参数"}/>
      <div className="ds-inline-actions">
        <Segmented
          label="账号互动视图"
          value={tab}
          options={["复核单","动作台账","关系清理","不回关清查","运行参数","增长规则"].map(k=>({value:k,label:k}))}
          onChange={k=>{
            select(k);search("");
            const url=new URL(location.href);
            if(k==="复核单")url.searchParams.delete("relTab");else url.searchParams.set("relTab",k);
            window.history.pushState(null,"",url);
          }}
        />
      </div>

      {tab==="关系清理"?(
        <RelationshipCleanupPanel/>
      ):tab==="不回关清查"?(
        <FollowingScanPanel/>
      ):tab==="运行参数"?(
        <div className="ds-stack">
          <FollowParameters/>
          <Panel title="取关复核定时">
            {reviewTask?<ScheduleControl task={reviewTask} busy={control.busy||!!control.error} onSave={control.saveSchedule}/>:<EmptyState text="未读取到取关复核班次。"/>}
          </Panel>
        </div>
      ):tab==="增长规则"?(
        <Panel title="增长筛选规则">
          <GrowthPolicyPanel collapsible={false}/>
        </Panel>
      ):(
        <Panel
          title={tab}
          flush
          meta={!loading&&!problem?<Badge>{matches.length} 条</Badge>:undefined}
          actions={!legacy?<Button variant="link" size="sm" onClick={()=>refresh(v=>v+1)}>刷新记录</Button>:undefined}
        >
          <div className="ds-table-toolbar">
            <div className="ds-inline-actions">
              {review?(
                <select aria-label="复核类型" value={filter} onChange={e=>setFilter(e.target.value)}>
                  {["全部","关注候选","取关复核","夜审复核"].map(k=><option key={k}>{k}</option>)}
                </select>
              ):(
                <select aria-label="台账来源" value={history?"history":"cases"} onChange={e=>showHistory(e.target.value==="history")}>
                  <option value="cases">当日原单回执</option>
                  <option value="history">历史互动流水</option>
                </select>
              )}
              <input aria-label="搜索关系记录" placeholder="账号、状态或单号" value={query} onChange={e=>search(e.target.value)}/>
            </div>
          </div>
          <DataTable
            label={tab}
            data={matches}
            rowKey={r=>r.id+"|"+(r.at||"")+"|"+r.kind+"|"+r.state}
            resetKey={tab+"|"+filter+"|"+history+"|"+query+"|"+date}
            cols={[
              {key:"a",label:review?"复核类型":"记录时间",weight:5},
              {key:"target",label:"账号",weight:5},
              {key:"state",label:review?"办理状态":"记录结果",weight:5},
              {key:"entry",label:"原单",weight:3},
            ]}
            cell={(r,c)=>{
              if(c.key==="a")return review?<Badge>{r.kind}</Badge>:r.at?bjDay(r.at)+" "+bjTime(r.at):"—";
              if(c.key==="target")return r.target==="—"?"—":"@"+r.target.replace(/^@/,"");
              if(c.key==="state")return <Badge tone={r.state.includes("已确认")||r.state.includes("已关注")||r.state.includes("已签收")?"success":"neutral"}>{r.state}</Badge>;
              return r.href?<LinkAction variant="link" size="sm" href={r.href}>#{r.id} ›</LinkAction>:<Button variant="link" size="sm" onClick={()=>pick(r)}>#{r.id} ›</Button>;
            }}
            emptyText={problem||(loading?"正在读取…":query?"没有匹配的记录":legacy?"没有读到历史关注或取关流水":review?"该业务日没有符合条件的复核单":"该业务日原单暂无关系回执")}
          />
        </Panel>
      )}

      {picked&&(
        <Sheet title={"历史流水 #"+picked.id} close={()=>pick(undefined)}>
          <div className="ds-stack">
            <p>{picked.kind} · {picked.target} · <Badge>{picked.state}</Badge></p>
            {picked.at&&<p className="ds-note">{bjDay(picked.at)+" "+bjTime(picked.at)}</p>}
            <p className="ds-note">{picked.evidence||"这条历史流水没有附加回执。"}</p>
          </div>
        </Sheet>
      )}
    </div>
  );
}
