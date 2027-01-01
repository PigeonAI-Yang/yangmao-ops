import React from "react";
import type {FrameProps} from "../ui/main";
import {useOpenWork} from "../ui/open-work";
import type {DaySlice} from "../ui/timeline";
import {Icon} from "./icons";
import {bjDay,bjTime,route,useRead} from "./controls";
import {DataTable} from "./data-table";
import {Badge,LinkAction,PageHeader,Panel} from "./primitives";

type Props=Pick<FrameProps,"date"|"day"|"dates"|"notImported"|"error">;
type WebsiteFreshness={
  reachable?:boolean;
  latest_blog_date?:string|null;
  blog_stale_days?:number|null;
  pending_sync_count?:number;
  zh_only_count?:number;
  error?:string;
};
type Task={
  id:number;
  title:string;
  next_role?:string;
  assignee?:string;
  next_action?:string;
  events:{action:string;actor:string;at:string}[];
  /* 发布单的服务端统一推导：实际结果与归属照它显示，不在前端另立判断。 */
  publication?:{actual_result:string;owner?:string|null;group_label:string;status:string};
};

export function Today({date,day,notImported,error}:Props){
  const tl=useRead<DaySlice[]>("/api/timeline");
  const roles=useRead<{tasks:Task[]}>("/api/days/"+date+"/role-work");
  const website=useRead<WebsiteFreshness>("/api/website-blog/freshness");
  const {tasks,summary,error:openError}=useOpenWork();
  const pubs=tl.data?.find(d=>d.date===date)?.publications?.filter(p=>!!p.url);
  const posts=[...pubs||[]].sort((a,b)=>(b.published_at||"").localeCompare(a.published_at||""));
  const ds=[...day?.drafts||[]].filter(d=>d.revision>0&&bjDay(d.saved_at)===date).sort((a,b)=>b.saved_at.localeCompare(a.saved_at));
  const growth=(day?.interaction?.items||[]).filter(i=>bjDay(i.at)===date).sort((a,b)=>b.at.localeCompare(a.at));
  const handoffs=(roles.data?.tasks||[]).flatMap(t=>t.events.filter(e=>bjDay(e.at)===date).map(e=>({...e,task:t}))).sort((a,b)=>b.at.localeCompare(a.at));
  const jobs=(day?.video_metrics?.jobs||[]).filter(j=>j.state!=="archive_replayed"&&!/archiv/i.test(j.result?.scope||"")&&bjDay(j.finished_at||j.started_at)===date).sort((a,b)=>(b.finished_at||b.started_at||"").localeCompare(a.finished_at||a.started_at||""));
  const pending=(tasks||[]).filter(t=>t.day<=date).sort((a,b)=>b.day.localeCompare(a.day));
  const handoff=handoffs[0],job=jobs[0],post=posts[0],draft=ds[0],interaction=growth[0];
  const platforms=[...new Set((job?.result?.platforms||[]).map(p=>({bilibili:"B 站",youtube:"YouTube",wechat:"微信视频号",x:"X"} as Record<string,string>)[p.platform]||p.platform))];
  const dayStatus=!day?(error||"正在读取…"):undefined;
  const postStatus=tl.error||(!tl.data?"正在读取实发回执…":"尚无实发回执");

  type Receipt={time:string;kind:string;record:string;href?:string;action?:string;note?:string};
  const receipt=(time:string,kind:string,record:string,href?:string,action?:string,note?:string):Receipt=>({time,kind,record,href,action,note});
  const receipts:Receipt[]=[
    handoff?receipt(bjTime(handoff.at),"岗位交接",handoff.task.title,route("work",date,{task:String(handoff.task.id)}),"原单 #"+handoff.task.id):receipt("\u2014","岗位交接",roles.error||(!roles.data?"正在读取…":"暂无办理记录")),
    job?receipt(bjTime(job.finished_at||job.started_at),"数据回收",[platforms.join("\u3001"),"采样班次已记录"].filter(Boolean).join(" "),route("insights",date),"班次记录"):receipt("\u2014","数据回收",dayStatus||"暂无班次回执"),
    ...(post?[receipt(post.date_only?"当日":bjTime(post.published_at||""),"发帖",post.title,post.url||undefined,"原帖")]:[]),
    ...(draft?[receipt("\u2014","发帖",draft.title,route("write",date,{[/^C-/.test(draft.fact)?"candidate":"fact"]:draft.fact,channel:draft.channel}),"写稿","草稿 r"+draft.revision+(!post?"，"+postStatus:""))]:!post?[receipt("\u2014","发帖",postStatus)]:[]),
    interaction?receipt(bjTime(interaction.at),"增长",[interaction.kind,interaction.topic].filter(Boolean).join(" · "),route("ledger",date,{tab:"interaction"}),"流水"):receipt("\u2014","增长",dayStatus||"暂无可核记录"),
  ];

  const due=summary?.due_unclaimed;
  const overdueCount=due?.overdue||0;

  return (
    <div className="view" data-view="today">
      <PageHeader
        title="今天"
        subtitle={
          due ? (
            <>
              观测 {bjTime(summary?.observed_at_beijing || "") || "—"} 北京 · 到期未领 {due.total || 0}
              {overdueCount > 0 ? `（超期 ${overdueCount}）` : ""}
              {due.not_yet_due ? ` · 未到期 ${due.not_yet_due}` : ""}
            </>
          ) : (
            `业务日 ${date}`
          )
        }
        actions={
          <>
            <LinkAction variant="secondary" size="sm" href={route("creative-plan",date)}>每日创作清单</LinkAction>
            <LinkAction variant="secondary" size="sm" href={route("work",date)}>派单与交接</LinkAction>
          </>
        }
      />

      <Panel
        className="ds-today-pending"
        title="待办原单"
        flush
        meta={
          tasks && !openError ? (
            <Badge tone={overdueCount > 0 ? "warning" : pending.length > 0 ? "info" : "success"} dot>
              {pending.length} 项
            </Badge>
          ) : undefined
        }
        actions={
          due?.historical_expired_unclaimed ? (
            <span className="ds-note">另有历史未领过期单 {due.historical_expired_unclaimed} 张不计入当前待领</span>
          ) : undefined
        }
      >
        <DataTable
          label="待办"
          data={pending}
          rowKey={t=>t.id}
          resetKey={date}
          fillHeight={true}
          cols={[
            {key:"title",label:"事项",weight:12,long:true},
            {key:"origin",label:"原业务日",weight:4},
            {key:"owner",label:"负责",weight:3},
            {key:"next",label:"下一步",weight:3},
            {key:"entry",label:"入口",weight:4},
          ]}
          cell={(t,c)=>{
            if(c.key==="title")return <span className="dt-text" title={t.title}>{t.title}</span>;
            if(c.key==="origin")return <span className="task-origin"><time dateTime={t.day} title={t.day}>{t.day.slice(0,4)===date.slice(0,4)?t.day.slice(5):t.day}</time> · {t.day===date?"本日":"结转"}</span>;
            if(c.key==="owner")return t.publication?(t.publication.owner||"—"):(t.next_role||t.assignee||"—");
            if(c.key==="next"){
              const label=t.publication?.actual_result||{claim:"领取",deliver:"交付",receive:"签收",review:"复核"}[t.next_action||""]||t.next_action||"—";
              return <Badge tone={t.publication?.status==="confirmed"?"success":"neutral"}>{label}</Badge>;
            }
            return <LinkAction variant="link" size="sm" href={route("work",t.day,{task:String(t.id)})}>原单 #{t.id} ›</LinkAction>;
          }}
          emptyText={openError||(!tasks?"正在读取待办…":"当前没有未结原单。")}
        />
      </Panel>

      <Panel
        className="ds-today-receipts"
        title="当日回执"
        flush
        footer={
          <>
            <div className="ds-metric-strip">
              <Icon name="layers"/>
              <strong>采集</strong>
              {day&&!notImported?(
                <>
                  <span>去重帖 <b>{day.counts.x_count_complete||day.counts.x_unique_observed?day.counts.x_unique_observed:"—"}</b></span>
                  <span>候选 <b>{day.counts.candidates}</b></span>
                  <span>新事实卡 <b>{day.counts.facts}</b></span>
                </>
              ):(
                <span>{notImported?"当日素材尚未入台":error||"正在读取…"}</span>
              )}
            </div>
            <div className="ds-metric-strip">
              <Icon name="book"/>
              <strong>官网博客</strong>
              {website.data?(
                <>
                  <span>最新 <b>{website.data.latest_blog_date||"—"}</b></span>
                  <span>断更 <b>{website.data.blog_stale_days==null?"—":website.data.blog_stale_days+" 天"}</b></span>
                  <span>待同步 <b>{website.data.pending_sync_count??0}</b></span>
                  <span>待补英文 <b>{website.data.zh_only_count??0}</b></span>
                  {website.data.reachable===false&&<span className="ds-note">公开站暂不可达</span>}
                </>
              ):(
                <span>{website.error||"正在读取官网状态…"}</span>
              )}
              <LinkAction variant="link" size="sm" href={route("website-blog",date)}>同步台账 ›</LinkAction>
            </div>
          </>
        }
      >
        <DataTable
          label="当日回执"
          data={receipts}
          rowKey={r=>r.kind+"|"+r.record.slice(0,24)+"|"+r.time}
          resetKey={date}
          fillHeight={true}
          rowCost={()=>40}
          cols={[
            {key:"time",label:"时间",weight:3},
            {key:"kind",label:"类别",weight:3},
            {key:"record",label:"记录",weight:12,long:true},
            {key:"entry",label:"入口",weight:4},
          ]}
          cell={(r,c)=>{
            if(c.key==="time")return r.time;
            if(c.key==="kind")return <Badge>{r.kind}</Badge>;
            if(c.key==="record")return <div className="receipt-record"><span title={r.record}>{r.record}</span>{r.note&&<small className="ds-note">{r.note}</small>}</div>;
            return r.href?<LinkAction variant="link" size="sm" href={r.href} target={r.href.startsWith("?")?undefined:"_blank"} rel="noreferrer">{r.action} ›</LinkAction>:"—";
          }}
        />
      </Panel>
    </div>
  );
}
