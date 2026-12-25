import React,{useState} from "react";
import {type TaskLayoutProps,type OpsTask,migratedTaskEntry,nextRunLabel,scheduleText,taskResult} from "../ui/task-admin";
import {GrowthPolicyPanel} from "../ui/growth-policy";
import {TaskParametersPanels} from "./task-parameters-panel";
import {FollowParameters} from "./follow-parameters";
import {Pager,Sheet} from "./controls";
import {DataTable} from "./data-table";
import {diagnosticsLink} from "./system-diagnostics";
import {Icon} from "./icons";
import {Badge,Button,EmptyState,LinkAction,PageHeader,Panel,Segmented} from "./primitives";

const group=(t:OpsTask)=>["video_evening","video_late","x_post_metrics"].includes(t.id)?"回收":t.category==="归档"?"维护":t.category||"未分组";

export function Jobs({tasks,issues,error,message,loading,busy,toggle,reload,inspect,close,detail,host}:TaskLayoutProps){
  const [category,filter]=useState("采集");
  const [issuePage,showIssues]=useState(0);
  const [id,choose]=useState("");
  const [tab,select]=useState("概况");
  const [aux,open]=useState("");

  const groups=[...new Set(["采集","发布","互动","回收","维护",...tasks.map(group)])];
  const rows=tasks.filter(t=>group(t)===category);
  const cur=rows.find(t=>t.id===id)||rows[0];
  const ip=Math.min(issuePage,Math.max(0,Math.ceil(issues.length/2)-1));
  const date=new URLSearchParams(location.search).get("date")||"";
  const diagnostic=(task:OpsTask)=>diagnosticsLink(date,{task:task.id});
  const run=cur?.last_actual_run||cur?.last_run;
  const ext=cur?.external_result;
  const entry=cur&&migratedTaskEntry(cur,date);

  return (
    <div className="view" data-view="jobs">
      <PageHeader
        title="任务管理"
        subtitle={`共 ${tasks.length} 个班次`}
        actions={
          <>
            <Button onClick={()=>open("运行闸门与采集参数")}>运行闸门与采集参数</Button>
            <Button onClick={()=>open("服务概况")}>服务概况</Button>
            <LinkAction variant="secondary" href={diagnosticsLink(date)}>系统诊断 ›</LinkAction>
            <Button variant="primary" onClick={reload} disabled={loading}>{loading?"刷新中…":"刷新"}</Button>
          </>
        }
      />

      <Panel
        title="需要处理"
        flush
        meta={
          <Badge tone={issues.length>0?"warning":"success"} dot>
            {issues.length>0?`${issues.length} 项待关注`:"运行正常"}
          </Badge>
        }
      >
        <div className="list">
          {issues.slice(ip*2,ip*2+2).map(v=>(
            <a key={v.task.id} className="item item-button issue-row" data-act="job-issue" href={diagnostic(v.task)}>
              <Icon name="alert"/>
              <span className="entry">
                <strong>{v.task.name}</strong>
                <span className="ellipsis dim" title={v.text}>{v.text}</span>
              </span>
              <span className="end">查看诊断 ›</span>
            </a>
          ))}
          {!issues.length&&<EmptyState text={error||(loading?"正在读取班次…":"暂无需要处理的异常班次。")}/>}
        </div>
        <Pager n={ip} count={Math.ceil(issues.length/2)} go={showIssues} label="需要处理"/>
      </Panel>

      {error&&<p className="ds-note ds-note--danger" role="alert">{error}</p>}
      {message&&<p className="ds-note ds-note--success" role="status">{message}</p>}

      <div className="columns two job-columns">
        <Panel
          title="班次列表"
          flush
          meta={<Badge>{rows.length} 项</Badge>}
          actions={
            category==="互动" ? (
              <>
                <Button size="sm" onClick={()=>open("关注运行参数")}>关注运行参数</Button>
                <Button size="sm" onClick={()=>open("互动规则")}>互动规则</Button>
              </>
            ) : undefined
          }
        >
          <div className="ds-table-toolbar">
            <Segmented
              label="班次分组"
              value={category}
              options={groups.map(g=>({value:g,label:g}))}
              onChange={g=>{filter(g);choose("")}}
            />
          </div>
          <DataTable
            label="班次"
            data={rows}
            rowKey={t=>t.id}
            resetKey={category}
            cols={[
              {key:"name",label:"班次",weight:26,long:true},
              {key:"at",label:"时刻",weight:11},
              {key:"owner",label:"归属",weight:12},
              {key:"result",label:"最近结果",weight:17,long:true},
              {key:"next",label:"下次",weight:19,long:true},
              {key:"ctl",label:"开关",weight:15},
            ]}
            rowClass={t=>t===cur?"selected":""}
            onRowClick={t=>choose(t.id)}
            cell={(t,c)=>{
              if(c.key==="name")return <span className="dt-text" title={t.name}><Icon name="layers"/> {t.name}</span>;
              if(c.key==="at")return <span title={t.schedule?.at||scheduleText(t)}>{t.schedule?.at||scheduleText(t)||"—"}</span>;
              if(c.key==="owner")return t.owner||"—";
              if(c.key==="result")return <span title={taskResult(t)}>{taskResult(t)||"—"}</span>;
              if(c.key==="next")return <span title={nextRunLabel(t)}>{nextRunLabel(t)||"—"}</span>;
              return t.w1_control||t.backup||t.offers
                ?<Button variant="link" size="sm" title="办理班次开关与归属" onClick={e=>{e.stopPropagation();inspect(t.id)}}>办理 ›</Button>
                :t.controllable&&t.integration!=="not_integrated"
                ?<button type="button" className="switch" role="switch" aria-label={t.name+"开关"} aria-checked={t.enabled===true} disabled={busy} onClick={e=>{e.stopPropagation();toggle(t,!t.enabled)}}/>
                :<Badge>{t.integration==="not_integrated"?"未接入":"只读"}</Badge>;
            }}
            emptyText="该分组暂无班次。"
          />
        </Panel>

        {cur&&(
          <Panel
            title={cur.name}
            meta={
              <Badge tone={cur.enabled===true?"success":"neutral"} dot>
                {cur.enabled===true?"已启用":cur.controllable?"已关闭":"托管/只读"}
              </Badge>
            }
          >
            <Segmented
              label="班次详情分页"
              value={tab}
              options={[
                {value:"概况",label:"概况"},
                {value:"来源回执",label:"来源回执"},
                {value:"归属",label:"归属"},
              ]}
              onChange={select}
            />
            <dl className="ds-dl">
              {(tab==="归属"
                ?[["当前归属",cur.owner],["接入状态",cur.controllable?"可管理":cur.integration==="not_integrated"?"未接入":"只读"],["说明",cur.reason]]
                :tab==="来源回执"
                ?[["本台班次",run?.run_id],["原作业回执",ext?.summary||cur.last_artifact?.label],["原件日期",ext?.artifact_date||cur.last_artifact?.date]]
                :[["最近结果",taskResult(cur)],["执行时刻",scheduleText(cur)],["下次执行",nextRunLabel(cur)]]
              ).map(([k,v])=>(
                <div className="ds-dl__row" key={k}>
                  <dt>{k}</dt>
                  <dd className="clipped" title={v||""}>{v||"—"}</dd>
                </div>
              ))}
            </dl>
            <div className="ds-inline-actions">
              <Button variant="primary" size="sm" onClick={()=>inspect(cur.id)}>班次参数与办理 ›</Button>
              <LinkAction variant="secondary" size="sm" href={diagnostic(cur)}>诊断记录</LinkAction>
              {entry&&<LinkAction variant="link" size="sm" href={entry.href}>{entry.label} ›</LinkAction>}
            </div>
          </Panel>
        )}
      </div>

      {(detail||aux)&&(
        <Sheet title={detail?"班次参数与办理":aux} close={()=>{close();open("")}}>
          {detail||(aux==="服务概况"?host:aux==="运行闸门与采集参数"?<TaskParametersPanels/>:aux==="关注运行参数"?<FollowParameters/>:<GrowthPolicyPanel/>)}
        </Sheet>
      )}
    </div>
  );
}
