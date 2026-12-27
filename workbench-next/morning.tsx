import React,{useState} from "react";
import type {FrameProps} from "../ui/main";
import {route} from "./controls";
import {DataTable,type DTCol} from "./data-table";
import {EvidenceLink,evidenceHref} from "./handoff-records";
import {useRead} from "./controls";
import {Badge,Button,EmptyState,LinkAction,PageHeader,Panel} from "./primitives";
import {MorningOverviewPanel} from "./morning-overview";

type W1Automatic=Record<string,any>;

function W1OpeningPanel({date}:{date:string}){
  const [revision,refresh]=useState(0);
  const [busy,setBusy]=useState(false);
  const [actionError,setActionError]=useState("");
  const {data,error}=useRead<{automatic?:W1Automatic}>(`/api/days/${date}/morning-w1`,revision);
  const automatic=data?.automatic;
  const state=String(automatic?.state||"");
  const label={
    accepted:automatic?.catchup?"已补跑接收":"已接收",
    missed_opening:"错过开班窗口",
    scheduled:"等待开班",
    disabled:"班次关闭",
    not_authorized:"未授权",
    authority_changed:"授权已变化",
    authority_error:"授权读取失败",
  }[state]||state||"读取中";
  const tone=state==="accepted"?"success":state==="missed_opening"||state==="authority_error"?"danger":
    state==="authority_changed"?"warning":state==="scheduled"?"info":"neutral";
  const attempts=(automatic?.opening_attempts||[]) as W1Automatic[];
  const last=attempts[attempts.length-1];
  const retry=automatic?.retry||{};
  const reason=automatic?.reason||retry.last_error||last?.reason||"";
  const catchup=async()=>{
    setBusy(true);setActionError("");
    try{
      const response=await fetch(`/api/days/${date}/morning-w1`,{
        method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({action:"catch_up"}),
      });
      if(!response.ok)throw Error(`补跑接口返回 ${response.status}`);
      refresh(n=>n+1);
    }catch(e){setActionError(e instanceof Error?e.message:String(e));}
    finally{setBusy(false);}
  };

  return (
    <Panel
      title="W1 官方来源开班"
      meta={<Badge tone={tone} dot>{label}</Badge>}
      actions={automatic?.catchup_available?<Button variant="primary" size="sm" disabled={busy} onClick={catchup}>{busy?"补跑中…":"补跑今天"}</Button>:undefined}
    >
      {error&&<p className="ds-note ds-note--danger" role="alert">{error}</p>}
      {actionError&&<p className="ds-note ds-note--danger" role="alert">{actionError}</p>}
      {!automatic&&!error&&<EmptyState text="正在读取 W1 开班状态…"/>}
      {automatic&&(
        <>
          <div className="ds-kv-row">
            <div className="ds-kv-row__label">
              <span className="ds-kv-row__title">07:30 开班窗口</span>
              <span className="ds-kv-row__hint">
                自动尝试 {retry.attempt_count??attempts.length} / {retry.max_attempts??"—"} 次
                {last?` · 最近第 ${last.attempt} 次 ${last.outcome==="success"?"成功":last.outcome==="running"?"进行中":"失败"}`:" · 尚无尝试记录"}
              </span>
            </div>
            <EvidenceLink href={`/api/days/${date}/morning-w1`} label="开班回执"/>
          </div>
          {automatic.engine_enabled===false&&(
            <div className="ds-kv-row">
              <div className="ds-kv-row__label">
                <span className="ds-kv-row__title">执行器状态</span>
                <span className="ds-kv-row__hint">本实例未启用 W1 正式执行器（缺 --w1-native）；归属账面仍有效，但不会自动开班。</span>
              </div>
            </div>
          )}
          {reason&&(
            <div className="ds-kv-row">
              <div className="ds-kv-row__label">
                <span className="ds-kv-row__title">未开班原因</span>
                <span className="ds-kv-row__hint">{reason}</span>
              </div>
            </div>
          )}
          {automatic.initially_missed_opening&&(
            <div className="ds-kv-row">
              <div className="ds-kv-row__label">
                <span className="ds-kv-row__title">补跑记录</span>
                <span className="ds-kv-row__hint">原窗口曾登记错过，本班由手动补跑接收；同一业务日不会重复入队。</span>
              </div>
            </div>
          )}
        </>
      )}
    </Panel>
  );
}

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

      <MorningOverviewPanel date={date}/>

      <div id="w1-opening"><W1OpeningPanel date={date}/></div>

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
