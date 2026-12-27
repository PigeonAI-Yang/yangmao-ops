import React from "react";
import {DailyScriptPanel,externalSourceKindLabel,type FrameProps} from "../ui/main";
import {route} from "./controls";
import {Badge,EmptyState,LinkAction,PageHeader,Panel} from "./primitives";

type Day=NonNullable<FrameProps["day"]>;

export function EvidenceLink({href,label="打开原件"}:{href?:string|null;label?:string}){
  return href?.startsWith("/api/")?<LinkAction variant="link" size="sm" href={href} target="_blank" rel="noreferrer">{label} ↗</LinkAction>:null;
}

export const evidenceHref=(date:string,id?:string|null)=>id?`/api/days/${date}/evidence/${encodeURIComponent(id)}`:undefined;
export const writerRecords=(date:string)=>route("write",date,{tab:"handoffs"});
export const dailyScriptLink=(date:string)=>route("write",date,{tab:"daily-script"});
export const morningLink=(date:string)=>route("task-admin",date,{tab:"morning"});
export const productionRecords=(date:string)=>route("ledger",date,{tab:"production"});
export const relationshipsLink=(date:string)=>route("task-admin",date,{tab:"relationships"});

export function WriterRecords({day,date,error,tab}:{day:Day|null|undefined;date:string;error?:string;tab:string|null}){
  const daily=tab==="daily-script";
  const rows=day?.inbox.filter(r=>daily?r.kind==="daily_script":
    r.kind!=="daily_script"&&r.kind!=="morning_source"&&!r.evidence_url?.endsWith("/morning-w1"))||[];

  return (
    <div className="view" data-view="write-records">
      <PageHeader
        title={daily?"日报审定与留存稿":"写手交接与事实版本"}
        subtitle={`业务日 ${date}`}
        actions={
          <nav className="ds-subnav" aria-label="写稿入口">
            <a href={route("write",date)}>写稿</a>
            <a aria-current={!daily?"page":undefined} href={writerRecords(date)}>写手交接与事实版本</a>
            <a aria-current={daily?"page":undefined} href={dailyScriptLink(date)}>日报审定与留存稿</a>
          </nav>
        }
      />

      {error&&<p className="ds-note ds-note--danger" role="alert">{error}</p>}
      {rows.length===0&&!error&&(
        <Panel>
          <EmptyState text={!day?"正在读取业务日…":daily?"本业务日没有可查的日报审定记录。":"本业务日没有可查的写手交接。"}/>
        </Panel>
      )}

      {rows.map(r=>(
        <Panel key={r.id} title={r.title} meta={<Badge>{r.status}</Badge>}>
          <p className="ds-note">{r.summary}</p>
          {r.daily_script?(
            <>
              <p className="ds-note">当前版本：{r.daily_script.current_revision} · {r.daily_script.versions.length} 条审定记录</p>
              <DailyScriptPanel ds={r.daily_script}/>
            </>
          ):(
            <EvidenceLink href={r.source_href||r.evidence_url||evidenceHref(date,r.evidence)}/>
          )}
          <div className="ds-inline-actions">
            {r.fact_ids.map(id=><LinkAction key={id} variant="secondary" size="sm" href={route("write",date,{fact:id})}>{id}</LinkAction>)}
            {r.candidate_ids?.map(id=><LinkAction key={id} variant="secondary" size="sm" href={route("write",date,{candidate:id})}>{id}</LinkAction>)}
          </div>
        </Panel>
      ))}

      {!daily&&(
        <Panel title="工作台收到的事实版本" meta={<Badge>{(day?.material_handoff||[]).length} 项</Badge>}>
          {!(day?.material_handoff||[]).length&&<EmptyState text="暂无事实版本记录。"/>}
          {(day?.material_handoff||[]).map(r=>(
            <div className="ds-kv-row" key={r.fact+":"+r.digest}>
              <div className="ds-kv-row__label">
                <span className="ds-kv-row__title">{r.title}</span>
                <span className="ds-kv-row__hint">{r.fact} · {r.status} · 快照 {r.snapshot_revision} · {r.first_seen_at}</span>
                {r.summary&&<span className="ds-kv-row__hint">{r.summary}</span>}
              </div>
              {day?.facts.some(f=>f.id===r.fact)&&(
                <LinkAction variant="link" size="sm" href={route("write",date,{fact:r.fact})}>打开事实卡 {r.fact} ›</LinkAction>
              )}
            </div>
          ))}
        </Panel>
      )}

      {!daily&&Boolean(day?.drafts.length)&&(
        <Panel title="本地草稿" meta={<Badge>{day?.drafts.length} 篇</Badge>}>
          {day?.drafts.map(r=>{
            const sourceKind=r.slot_source?.source_kind||r.source.source_kind;
            const sourceRef=r.slot_source?.source_ref||r.source.source_ref;
            return (
            <div className="ds-kv-row" key={r.fact+":"+r.channel}>
              <div className="ds-kv-row__label">
                <LinkAction variant="link" size="sm" href={route("write",date,{[/^C-/.test(r.fact)?"candidate":"fact"]:r.fact,channel:r.channel})}>
                  {r.title||"未写首版"} · {r.fact}
                </LinkAction>
                <span className="ds-kv-row__hint">{r.channel} · {r.revision?`第 ${r.revision} 版`:"空槽"}{r.owner?` · ${r.owner}`:""}</span>
                {sourceKind&&<span className="ds-kv-row__hint">来源类型：{externalSourceKindLabel[sourceKind]||sourceKind}{sourceRef?` · 原始引用：${sourceRef}`:""}</span>}
              </div>
            </div>
            );
          })}
        </Panel>
      )}
    </div>
  );
}

export function ProductionRecords({day}:{day:Day}){
  return (
    <Panel title="历史制作记录" meta={<Badge>{day.date}</Badge>}>
      <p className="ds-note">历史送达记录只供查证，不作为制作授权。</p>
      {day.work.length===0&&<EmptyState text="本业务日没有制作记录。"/>}
      {day.work.map((r,i)=>(
        <div className="ds-kv-row" key={i}>
          <div className="ds-kv-row__label">
            <span className="ds-kv-row__title">{r.role}</span>
            <span className="ds-kv-row__hint">{r.summary}</span>
          </div>
          <EvidenceLink href={evidenceHref(day.date,r.evidence)}/>
        </div>
      ))}
    </Panel>
  );
}

export function RelationshipInboxLinks({day,date}:{day?:Day|null;date:string}){
  if(!day)return null;
  const rows=day.relationship_inbox||[];
  if(rows.length===0)return null;
  return (
    <Panel title="关系待办" meta={<Badge tone="info">{rows.length} 项</Badge>}>
      <details className="ds-details">
        <summary>
          业务日 {date} · 共 {rows.length} 条关系待办（如 {rows[0].title}）— 点击展开办理入口
        </summary>
        {rows.map(r=>(
          <div className="ds-kv-row" key={r.id}>
            <div className="ds-kv-row__label">
              <span className="ds-kv-row__title">{r.title}</span>
              <span className="ds-kv-row__hint">经办：{r.assignee}</span>
            </div>
            <LinkAction variant="link" size="sm" href={route("work",date,{task:String(r.id)})}>打开关系原单 #{r.id} ›</LinkAction>
          </div>
        ))}
      </details>
    </Panel>
  );
}

export function LegacyInboxNotice({date}:{date:string}){
  return (
    <Panel title="旧收件箱入口已迁移" meta={<Badge>{date}</Badge>}>
      <div className="ds-inline-actions">
        <LinkAction variant="secondary" size="sm" href={dailyScriptLink(date)}>日报审定与留存稿</LinkAction>
        <LinkAction variant="secondary" size="sm" href={morningLink(date)}>资讯晨采</LinkAction>
        <LinkAction variant="secondary" size="sm" href={writerRecords(date)}>写手交接与事实版本</LinkAction>
        <LinkAction variant="secondary" size="sm" href={relationshipsLink(date)}>关系待办</LinkAction>
        <LinkAction variant="secondary" size="sm" href={productionRecords(date)}>历史制作记录</LinkAction>
      </div>
    </Panel>
  );
}
