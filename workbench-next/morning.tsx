import React,{useState} from "react";
import type {FrameProps} from "../ui/main";
import {route} from "./controls";
import {DataTable,type DTCol} from "./data-table";
import {EvidenceLink,evidenceHref} from "./handoff-records";
import {Badge,EmptyState,LinkAction,PageHeader,Panel} from "./primitives";

export function Morning({day,date,error}:Pick<FrameProps,"day"|"date"|"error">){
  const [query,search]=useState("");
  const base=`/api/days/${date}`;
  const rows=day?.native_material||[];
  const sources=day?.inbox.filter(r=>r.kind==="morning_source"||r.evidence_url?.endsWith("/morning-w1"))||[];
  const matching=rows.filter(r=>[r.id,r.source,r.kind,r.status].join(" ").toLowerCase().includes(query.trim().toLowerCase()));

  return (
    <div className="view" data-view="morning">
      <PageHeader
        title="资讯晨采"
        subtitle={`业务日 ${date}`}
        actions={
          <>
            <EvidenceLink href={base+"/morning-round"} label="完整晨班来源回执"/>
            <EvidenceLink href={base+"/morning-w1"} label="W1 逐组原单"/>
            <LinkAction variant="secondary" size="sm" href={route("task-admin",date)+"#ta-task-morning_w1"}>W1 班次参数与办理 ›</LinkAction>
          </>
        }
      />

      <Panel title="晨班来源回执" meta={<Badge>{sources.length} 项</Badge>}>
        {sources.length===0&&<EmptyState text="暂无晨班来源回执。"/>}
        {sources.map(r=>(
          <div className="ds-kv-row" key={r.id}>
            <div className="ds-kv-row__label">
              <span className="ds-kv-row__title">{r.title}</span>
              <span className="ds-kv-row__hint">{r.status} · {r.summary}</span>
            </div>
            <EvidenceLink
              href={r.evidence_url||r.source_href||evidenceHref(date,r.evidence)}
              label={r.evidence_url?.endsWith("/morning-w1")?"打开 W1 原单":"打开来源回执"}
            />
          </div>
        ))}
      </Panel>

      <Panel
        title="采集原件索引"
        flush
        meta={<Badge>{query.trim()?`${matching.length} / ${rows.length}`:`${rows.length} 项`}</Badge>}
      >
        <div className="ds-table-toolbar">
          <label className="ds-note">
            查找采集原件{" "}
            <input type="search" value={query} onChange={e=>search(e.target.value)} placeholder="来源、类型、状态或编号"/>
          </label>
        </div>
        {error&&<p className="ds-note ds-note--danger" role="alert">{error}</p>}
        {!day&&!error&&<EmptyState text="正在读取原件索引…"/>}
        {matching.length>0&&(
          <DataTable
            label="采集原件"
            data={matching}
            rowKey={r=>r.id}
            resetKey={query}
            cols={[
              {key:"source",label:"原件",weight:8,long:true},
              {key:"status",label:"状态",weight:5},
              {key:"received",label:"收件时间",weight:5},
              {key:"bytes",label:"字节",weight:3},
            ] as DTCol<typeof matching[number]>[]}
            cell={(r,c)=>{
              if(c.key==="source")return <span className="dt-text"><EvidenceLink href={`${base}/native-material/${encodeURIComponent(r.id)}`} label={r.source}/><br/><small className="ds-note">{r.id}</small></span>;
              if(c.key==="status")return <Badge>{r.status}{r.fixture?" · 回环演练":r.kind?` · ${r.kind}`:""}</Badge>;
              if(c.key==="received")return <time dateTime={r.received_at}>{r.received_at}</time>;
              return r.bytes;
            }}
          />
        )}
      </Panel>
    </div>
  );
}
