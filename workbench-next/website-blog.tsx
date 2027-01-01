import React,{useCallback,useEffect,useState} from "react";
import {route,useRead} from "./controls";
import {DataTable} from "./data-table";
import {Badge,Button,LinkAction,PageHeader,Panel,Segmented} from "./primitives";

type Status="pending_sync"|"zh_published"|"published";
type StatusFilter=Status|"all";
type Publication={
  id:number;
  source_kind:string;
  source_label:string;
  source_day:string;
  source_fact:string;
  source_channel:string;
  title:string;
  x_post_url?:string|null;
  slug?:string|null;
  zh_url?:string|null;
  en_url?:string|null;
  zh_published_at?:string|null;
  en_published_at?:string|null;
  verified_at?:string|null;
  verification_mode?:string|null;
  role_work_id?:number|null;
  role_assignee?:string|null;
  role_recipient?:string|null;
  role_state?:string|null;
  actor?:string|null;
  note?:string|null;
  status:Status;
  created_at?:string;
  updated_at?:string;
};
type ListResponse={
  summary:{pending_sync?:number;zh_published?:number;published?:number;total?:number};
  total_matching:number;
  items:Publication[];
};
type Freshness={
  reachable?:boolean;
  error?:string;
  latest_blog_date?:string|null;
  blog_stale_days?:number|null;
  zh_blog_count?:number;
  en_blog_count?:number;
  en_gap_count?:number;
  en_gap_slugs?:string[];
  pending_sync_count?:number;
  zh_only_count?:number;
  published_count?:number;
  cache_hit?:boolean;
  stale_cache?:boolean;
  fetched_at?:string;
};

async function api<T>(url:string,init?:RequestInit):Promise<T>{
  const r=await fetch(url,init);
  const body=await r.json().catch(()=>({})) as {error?:string}&T;
  if(!r.ok)throw new Error(body.error||"接口返回 "+r.status);
  return body;
}

function statusText(status:Status){
  return status==="published"?"已双语上线":status==="zh_published"?"待补英文":"待同步官网";
}
function statusTone(status:Status){
  return status==="published"?"success":status==="zh_published"?"warning":"danger";
}
function freshnessTone(days?:number|null){
  if(days==null)return "neutral" as const;
  if(days>3)return "danger" as const;
  if(days>1)return "warning" as const;
  return "success" as const;
}
function linkCell(url?:string|null,label="打开"){
  return url?<a href={url} target="_blank" rel="noreferrer" title={url}>{label} ↗</a>:<span className="wb-empty-cell">—</span>;
}

function Metric({label,value,tone,hint}:{label:string;value:React.ReactNode;tone?:"neutral"|"success"|"warning"|"danger"|"info";hint?:string}){
  return <div className="wb-metric" title={hint}>
    <span>{label}</span>
    <strong>{value}</strong>
    {tone&&<Badge tone={tone} dot>{tone==="danger"?"危险":tone==="warning"?"预警":tone==="success"?"正常":"观测"}</Badge>}
  </div>;
}

function RecordDialog({row,onClose,onDone}:{
  row:Publication;
  onClose:()=>void;
  onDone:(message:string)=>void;
}){
  const [actor,setActor]=useState(()=>localStorage.getItem("website-blog-actor")||"哈基米");
  const [zhUrl,setZhUrl]=useState(row.zh_url||"");
  const [enUrl,setEnUrl]=useState(row.en_url||"");
  const [note,setNote]=useState(row.note||"");
  const [verifyLive,setVerifyLive]=useState(true);
  const [busy,setBusy]=useState(false);
  const [error,setError]=useState("");
  useEffect(()=>{
    const key=(e:KeyboardEvent)=>{if(e.key==="Escape"&&!busy)onClose()};
    window.addEventListener("keydown",key);
    return ()=>window.removeEventListener("keydown",key);
  },[busy,onClose]);
  const submit=async(e:React.FormEvent)=>{
    e.preventDefault();
    setBusy(true);setError("");
    try{
      localStorage.setItem("website-blog-actor",actor.trim());
      const out=await api<{status?:Status;role_work_closed?:boolean}>(`/api/website-blog/${row.id}/record`,{
        method:"POST",
        headers:{"Content-Type":"application/json"},
        body:JSON.stringify({
          actor:actor.trim(),
          zh_url:zhUrl.trim()||null,
          en_url:enUrl.trim()||null,
          verify_live:verifyLive,
          note:note.trim()||null,
        }),
      });
      onDone(out.status==="published"?"中英双语已闭环，任务已签收":"已登记，仍待补英文译本");
    }catch(err){
      setError((err as Error).message);
      setBusy(false);
    }
  };
  return <div className="wb-record-backdrop">
    <section className="wb-record-dialog" role="dialog" aria-modal="true" aria-label="登记官网公开链接">
      <header className="wb-record-head">
        <div>
          <h2>登记官网公开链接</h2>
          <p>{row.title}</p>
        </div>
        <Button size="sm" variant="ghost" onClick={onClose} disabled={busy}>关闭</Button>
      </header>
      <form className="wb-record-form" onSubmit={submit}>
        <label>操作人
          <input value={actor} onChange={e=>setActor(e.target.value)} maxLength={40} required/>
        </label>
        <label>中文公开 URL
          <input value={zhUrl} onChange={e=>setZhUrl(e.target.value)} placeholder="https://ymtuan.live/blog/<slug>" inputMode="url"/>
        </label>
        <label>英文公开 URL
          <input value={enUrl} onChange={e=>setEnUrl(e.target.value)} placeholder="https://ymtuan.live/en/blog/<slug>" inputMode="url"/>
        </label>
        <label>备注
          <textarea value={note} onChange={e=>setNote(e.target.value)} rows={2} maxLength={500} placeholder="可选：译本、CMS 或核验说明"/>
        </label>
        <label className="wb-check"><input type="checkbox" checked={verifyLive} onChange={e=>setVerifyLive(e.target.checked)}/> 提交前只读 HTTP 核验公开页面</label>
        {error&&<p className="wb-form-error" role="alert">{error}</p>}
        <div className="wb-form-actions">
          <span className="ds-note">只填中文会保持待补英文；双语同 slug 才闭环。</span>
          <Button type="submit" variant="primary" disabled={busy}>{busy?"登记中…":"登记并验证"}</Button>
        </div>
      </form>
    </section>
  </div>;
}

export function WebsiteBlog({date}:{date?:string}){
  const [status,setStatus]=useState<StatusFilter>("all");
  const [revision,setRevision]=useState(0);
  const [recording,setRecording]=useState<Publication|null>(null);
  const [notice,setNotice]=useState("");
  const [busy,setBusy]=useState<"scan"|"refresh"|null>(null);
  const list=useRead<ListResponse>(`/api/website-blog?status=${status}&limit=300`,revision);
  const fresh=useRead<Freshness>("/api/website-blog/freshness",revision);
  const refresh=useCallback(()=>setRevision(v=>v+1),[]);
  const scan=async()=>{
    setBusy("scan");setNotice("");
    try{
      const out=await api<{result?:{created?:number;existing?:number;scanned?:number};start_day?:string;end_day?:string}>("/api/website-blog/backfill-x-articles",{
        method:"POST",headers:{"Content-Type":"application/json"},body:"{}",
      });
      const r=out.result||{};
      setNotice(`扫描完成：检查 ${r.scanned??0} 条，新建 ${r.created??0} 条，复用 ${r.existing??0} 条（${out.start_day||"—"} 至 ${out.end_day||"—"}）`);
      refresh();
    }catch(e){setNotice(`扫描失败：${(e as Error).message}`)}
    finally{setBusy(null)}
  };
  const refreshFreshness=async()=>{
    setBusy("refresh");setNotice("");
    try{
      await api<Freshness>("/api/website-blog/freshness?refresh=1");
      setNotice("官网公开状态已刷新");
      refresh();
    }catch(e){setNotice(`刷新失败：${(e as Error).message}`)}
    finally{setBusy(null)}
  };
  const f=fresh.data;
  const stale=f?.blog_stale_days??null;
  const rows=list.data?.items;
  return <div className="view website-blog" data-view="website-blog">
    <PageHeader
      title="官网博客"
      subtitle={`公开站只读观测 · 工作台不写 ymtuan.live${date?` · 当前业务日 ${date}`:""}`}
      actions={<>
        <Button size="sm" onClick={scan} disabled={busy!==null}>{busy==="scan"?"扫描中…":"扫描近 30 天 X 长文补单"}</Button>
        <Button size="sm" variant="primary" onClick={refreshFreshness} disabled={busy!==null}>{busy==="refresh"?"刷新中…":"刷新官网状态"}</Button>
      </>}
    />

    <Panel title="同步与新鲜度" meta={f?.cache_hit?(f.stale_cache?"缓存（站点暂不可达）":"缓存"):"实时"}>
      {fresh.error&&<p className="wb-form-error" role="alert">{fresh.error}</p>}
      {!f&&!fresh.error&&<p className="ds-note">正在读取官网公开状态…</p>}
      {f&&<>
        <div className="wb-metrics">
          <Metric label="最新中文博客" value={f.latest_blog_date||"—"} tone={freshnessTone(stale)} hint={f.reachable===false?f.error:undefined}/>
          <Metric label="断更天数" value={stale==null?"—":`${stale} 天`} tone={freshnessTone(stale)}/>
          <Metric label="中文 / 英文篇数" value={`${f.zh_blog_count??"—"} / ${f.en_blog_count??"—"}`} tone={(f.en_gap_count||0)>0?"warning":"success"}/>
          <Metric label="英文缺口" value={f.en_gap_count??"—"} tone={(f.en_gap_count||0)>0?"warning":"success"} hint={(f.en_gap_slugs||[]).join("、")}/>
          <Metric label="待同步 X 长文" value={f.pending_sync_count??0} tone={(f.pending_sync_count||0)>0?"danger":"success"}/>
          <Metric label="待补英文" value={f.zh_only_count??0} tone={(f.zh_only_count||0)>0?"warning":"success"}/>
        </div>
        {f.reachable===false&&<p className="wb-form-error" role="alert">官网公开 sitemap 暂不可达：{f.error||"未知网络错误"}。工作台其他流程不受影响。</p>}
      </>}
    </Panel>

    <Panel
      title="发布与同步台账"
      meta={list.data?`${list.data.total_matching} 条匹配 · 待同步 ${list.data.summary.pending_sync||0} · 待补英文 ${list.data.summary.zh_published||0} · 闭环 ${list.data.summary.published||0}`:undefined}
      actions={<Segmented<StatusFilter>
        label="按状态筛选"
        value={status}
        onChange={setStatus}
        options={[
          {value:"all",label:"全部"},
          {value:"pending_sync",label:"待同步"},
          {value:"zh_published",label:"待补英文"},
          {value:"published",label:"已双语上线"},
        ]}
      />}
      flush
    >
      {notice&&<p className="wb-notice" role="status">{notice}</p>}
      <DataTable
        label="官网博客发布与同步台账"
        data={rows}
        rowKey={r=>r.id}
        resetKey={status}
        cols={[
          {key:"day",label:"业务日",weight:4,minWidth:72,maxWidth:92,span:1},
          {key:"source",label:"来源",weight:4,minWidth:76,maxWidth:105,span:1},
          {key:"title",label:"标题",weight:14,long:true},
          {key:"x",label:"X 原帖",weight:4,minWidth:52,maxWidth:72,span:1},
          {key:"zh",label:"中文官网",weight:5,minWidth:64,maxWidth:86,span:1},
          {key:"en",label:"英文官网",weight:5,minWidth:64,maxWidth:86,span:1},
          {key:"status",label:"状态",weight:5,minWidth:86,maxWidth:112,span:1},
          {key:"owner",label:"负责 / 原单",weight:5,minWidth:82,maxWidth:112,span:1},
          {key:"action",label:"操作",weight:4,minWidth:76,maxWidth:96,span:1},
        ]}
        cell={(r,c)=>{
          if(c.key==="day")return r.source_day;
          if(c.key==="source")return <span className="dt-text" title={r.source_fact}>{r.source_label}</span>;
          if(c.key==="title")return <div className="wb-title"><span className="dt-text" title={r.title}>{r.title}</span>{r.note&&<small title={r.note}>{r.note}</small>}</div>;
          if(c.key==="x")return linkCell(r.x_post_url,"原帖");
          if(c.key==="zh")return linkCell(r.zh_url,"中文");
          if(c.key==="en")return linkCell(r.en_url,"英文");
          if(c.key==="status")return <div className="wb-status"><Badge tone={statusTone(r.status)} dot>{statusText(r.status)}</Badge>{r.verification_mode&&<small>{r.verification_mode==="live_http"?"HTTP 已核":"人工登记"}</small>}</div>;
          if(c.key==="owner"){
            const work=r.role_work_id?<LinkAction variant="link" size="sm" href={route("work",r.source_day,{task:String(r.role_work_id)})}>#{r.role_work_id}</LinkAction>:<span className="wb-empty-cell">—</span>;
            return <div className="wb-status"><span className="dt-text" title={r.role_state?`${r.role_assignee||"—"} · ${r.role_state}`:r.role_assignee||undefined}>{r.role_assignee||"—"}</span><small>{work}</small></div>;
          }
          return <Button size="sm" onClick={()=>setRecording(r)}>{r.status==="published"?"更正链接":"登记链接"}</Button>;
        }}
        emptyText={list.error||(!list.data?"正在读取台账…":"当前筛选下没有官网博客记录。")}
      />
    </Panel>

    {recording&&<RecordDialog row={recording} onClose={()=>setRecording(null)} onDone={msg=>{
      setRecording(null);
      setNotice(msg);
      refresh();
    }}/>}
  </div>;
}
