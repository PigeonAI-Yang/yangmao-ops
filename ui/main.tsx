import React, {useEffect, useState} from "react";
import {createRoot} from "react-dom/client";
import "./surface.css";

type Evidence = string | null;
type Link = {label:string; url?:string; evidence?:string};
type Candidate = {id:string; title:string; status:string; pool:string; summary:string; fact?:string; evidence:Evidence; links:Link[]};
type Fact = {id:string; title:string; evidence:Evidence};
type Draft = {fact:string; channel:"web"|"x"; owner:string; title:string; body:string; revision:number; saved_at:string; source:Fact};
type Stage = {id:string; name?:string; kind:string; status:string; reason?:string; window_unique?:number; evidence:Evidence};
type Inbox = {id:string; role:string; title:string; summary:string; fact_ids:string[]; evidence:Evidence; status:string};
type Ledger = {status:string; source:string; limit?:number; items:{id:string; kind:string; status:string; at:string; topic?:string; url?:string; receipt?:string}[]};
type Day = {date:string; revision:number; planned:string; started?:string; complete?:boolean; selection_allowed?:boolean;
  counts:{x_unique_observed:number; x_complete_lists:number; x_expected_lists:number; x_count_complete:boolean; pools_complete:boolean; candidates:number; facts:number};
  pools:{id:string; status:string; count?:number; evidence:Evidence}[]; stages:Stage[]; candidates:Candidate[]; facts:Fact[];
  inbox:Inbox[]; drafts:Draft[]; morning_job?:{state:string; pid?:number; attempt:number; started?:string};
  work:{role:string; summary:string; evidence:Evidence}[]; schedule:Ledger; interaction:Ledger;
  start_evidence:Evidence; intake_evidence:Evidence; receipt_evidence:Evidence};

const label:Record<string,string> = {
  complete:"完整", sampled:"有样本", partial:"部分", access_stop:"访问已停", ready:"可用", watch:"待核",
  pending:"未读", not_run:"未读", loaded:"已读入", missing:"缺原件", queued:"待执行", published:"已发布",
  running:"采集中", starting:"启动中", reconcile:"待对账", legacy_observed:"原流程已有记录",
};
const name:Record<string,string> = {
  "linux-do-welfare":"Linux DO 福利羊毛", "v2ex-deals":"V2EX 优惠信息",
  "v2ex-coupon-hunting":"V2EX 薅羊毛", "v2ex-gemini":"V2EX Gemini", "v2ex-create":"V2EX 分享创造",
  W1:"官方必查", W2:"常规社区",
};
function time(value?:string) {
  return value ? new Date(value).toLocaleTimeString("zh-CN",{timeZone:"Asia/Shanghai",hour12:false}) : "未记录";
}
const compact = (text:string) => text.replace(/\[([^\]]+)\]\([^)]+\)/g,"$1").replace(/`/g,"");
const urlOkay = (s:string) => /^https?:\/\//.test(s);
async function load<T>(url:string, init?:RequestInit):Promise<T> {
  const r=await fetch(url,init); const result=await r.json();
  if (!r.ok) throw new Error(result.error || "无法读取本地工作台");
  return result as T;
}
function Source({date,id,children="查看原件"}:{date:string; id?:Evidence; children?:React.ReactNode}) {
  return id ? <a className="source" href={`/api/days/${date}/evidence/${id}`} target="_blank" rel="noreferrer">{children} ↗</a> : null;
}
function Tag({status}:{status:string}) {return <span className={`tag ${status}`}>{label[status] || status}</span>}
function DraftEditor({day,fact,channel,onSaved}:{day:Day;fact:Fact;channel:"web"|"x";onSaved:(draft:Draft)=>void}) {
  const draft=day.drafts.find(r=>r.fact===fact.id && r.channel===channel);
  const [title,setTitle]=useState(draft?.title || fact.title);
  const [body,setBody]=useState(draft?.body || "");
  const [baseRevision,setBaseRevision]=useState(draft?.revision || 0);
  const [message,setMessage]=useState("");
  const [busy,setBusy]=useState(false);
  return <form className="draft" onSubmit={async e=>{
    e.preventDefault(); setMessage(""); setBusy(true);
    try {
      const result=await load<Draft>(`/api/days/${day.date}/drafts/${fact.id}/${channel}`,{
        method:"PUT", headers:{"Content-Type":"application/json"}, body:JSON.stringify({title,body,expected_revision:baseRevision}),
      });
      onSaved(result); setBaseRevision(result.revision); setMessage(`已保存 · 第 ${result.revision} 版`);
    } catch(e) {setMessage(String((e as Error).message))}
    finally {setBusy(false)}
  }}>
    <h3>{channel==="web"?"网站草稿":"X 草稿"} <small>{draft ? `第 ${draft.revision} 版 · ${draft.owner}` : "待创建"}</small></h3>
    <label>标题<input required maxLength={300} value={title} onChange={e=>setTitle(e.target.value)}/></label>
    <label>正文<textarea rows={7} value={body} onChange={e=>setBody(e.target.value)}/></label>
    {draft && draft.revision !== baseRevision && <p><button type="button" onClick={()=>{
      setTitle(draft.title);setBody(draft.body);setBaseRevision(draft.revision);setMessage("");
    }}>载入第 {draft.revision} 版</button></p>}
    <button type="submit" disabled={busy}>{busy?"保存中…":"保存本地草稿"}</button> <span role="status">{message}</span>
  </form>;
}
function LedgerTable({who,data}:{who:string;data:Ledger}) {
  return <section><h2>{who}</h2><p className="dim path">{data.source}</p>
    {!data.items.length?<p className="dim">{data.status==="missing"?"台账未找到":"台账暂无记录"}</p>:
    <table><thead><tr><th>编号</th><th>内容</th><th>状态</th><th>时间</th><th>去向</th></tr></thead><tbody>
    {data.items.map(r=><tr key={r.id}><td>{r.id}</td><td>{r.kind} {r.topic || ""}</td><td><Tag status={r.status}/></td>
      <td>{r.at}</td><td>{r.url && urlOkay(r.url)?<a href={r.url} target="_blank" rel="noreferrer">打开 ↗</a>:r.receipt || "—"}</td></tr>)}
    </tbody></table>}</section>;
}
function App(){
  const [dates,setDates]=useState<string[]>([]);
  const [date,setDate]=useState("");
  const [day,setDay]=useState<Day>();
  const [page,setPage]=useState("今天");
  const [candidate,setCandidate]=useState("");
  const [pickedFact,setPickedFact]=useState("");
  const [channel,setChannel]=useState<"web"|"x">("web");
  const [error,setError]=useState("");
  const [query,setQuery]=useState("");
  useEffect(()=>{ load<string[]>("/api/days").then(d=>{setDates(d);setDate(d[0]||"")}).catch(e=>setError(e.message)) },[]);
  useEffect(()=>{
    if (!date) return;
    let cancelled=false;
    setError(""); setDay(undefined); setCandidate(""); setPickedFact("");
    const read=()=>load<Day>(`/api/days/${date}`).then(d=>{if(!cancelled){setDay(d);setError("")}}).catch(e=>{if(!cancelled)setError(e.message)});
    read(); const timer=setInterval(read,15000);
    return ()=>{cancelled=true;clearInterval(timer)};
  },[date]);
  function route(to:string) {setPage(to);setPickedFact("")}
  const chosen=day?.candidates.find(c=>c.id===candidate);
  const fact=day?.facts.find(f=>f.id===pickedFact) || day?.facts.find(f=>f.id===chosen?.fact);
  const chooseFact=(id:string)=>{setCandidate("");setPickedFact(id);setPage("选题与草稿")};
  return <div className="shell">
    <aside>
      <div className="brand"><strong>羊毛团</strong><span>运营工作台</span></div>
      <nav>{["今天","选题与草稿","收件箱","台账"].map(p=><button key={p} aria-current={page===p?"page":undefined} onClick={()=>route(p)}>{p}</button>)}</nav>
      <label className="business">业务日<select value={date} onChange={e=>setDate(e.target.value)}>{dates.map(d=><option key={d}>{d}</option>)}</select></label>
    </aside>
    <main>
      <header><h1>{page}</h1>{day && <span className="dim">{day.date} · 北京时间</span>}</header>
      {error && <p role="alert">{error}</p>}
      {!error && !day && <p className="dim">{date?"正在读入…":"还没有业务日记录"}</p>}
      {day && page==="今天" && <>
        <div className="metrics">
          <section><strong>{day.counts.x_complete_lists || day.counts.x_unique_observed ? day.counts.x_unique_observed:"—"}</strong>
            <span>X 窗内去重帖</span><small>{day.counts.x_complete_lists}/{day.counts.x_expected_lists} 列表达到边界{day.counts.x_count_complete?"":" · 当前已读"}</small></section>
          <section><strong>{day.counts.candidates}</strong><span>候选</span><small>{day.counts.pools_complete?"主池与社区工具池":"部分素材池缺失"}</small></section>
          <section><strong>{day.counts.facts}</strong><span>新事实卡</span><small>当日入池</small></section>
        </div>
        <section><h2>晨班时间线</h2>
          <ul className="timeline"><li><b>{time(day.planned)}</b> 计划启动</li>
            <li><b>{time(day.started || day.morning_job?.started)}</b> 实际启动 <Source date={date} id={day.start_evidence}/></li>
            {day.morning_job && <li>本地执行 · <Tag status={day.morning_job.state}/> · 尝试 {day.morning_job.attempt}</li>}
            {day.inbox.map(r=><li key={r.id}>{r.title} · {r.status} <Source date={date} id={r.evidence}/></li>)}
          </ul>
        </section>
        <section><h2>来源与缺口</h2><p className="dim">{day.complete===true?"原入口判定本轮完整":day.complete===false?"本轮有未读完的来源":"本轮尚无汇总回执"} <Source date={date} id={day.receipt_evidence}/></p>
          <ul className="rows">{day.pools.map(p=><li key={p.id}><span>{p.id}</span><Tag status={p.status}/><span>{p.count===undefined?"—":`${p.count} 候选`}</span><Source date={date} id={p.evidence}/></li>)}
          {day.stages.map(s=><li key={s.id}><span>{name[s.id] || s.name || s.id}</span><Tag status={s.status}/>
            <span className="dim">{s.window_unique!=null?`${s.window_unique} 条窗内帖子`:s.reason}</span><Source date={date} id={s.evidence}/></li>)}</ul>
        </section>
      </>}
      {day && page==="选题与草稿" && <div className="split">
        <section><h2>候选</h2><input type="search" aria-label="搜索候选" placeholder="搜索候选" value={query} onChange={e=>setQuery(e.target.value)}/>
          <ul className="pick">{day.candidates.filter(c=>`${c.id} ${c.title}`.toLowerCase().includes(query.toLowerCase())).map(c=><li key={c.id}>
            <button aria-pressed={c.id===candidate} onClick={()=>{setCandidate(c.id);setPickedFact("")}}>{c.title} <Tag status={c.status}/></button>
          </li>)}</ul>
        </section>
        <section>
          {chosen && <><h2>{chosen.title}</h2><p className="dim">{chosen.id} · {chosen.pool} · <Tag status={chosen.status}/></p><p>{compact(chosen.summary)}</p>
            <p className="links">{chosen.links.map((l,i)=>l.url && urlOkay(l.url)?<a key={i} href={l.url} target="_blank" rel="noreferrer">{l.label} ↗</a>:<Source key={i} date={date} id={l.evidence}>{l.label}</Source>)}
              <Source date={date} id={chosen.evidence}/></p></>}
          {fact ? <><h2>{fact.title}</h2><p className="dim">{fact.id} · <Source date={date} id={fact.evidence}>事实卡出处</Source></p>
            <div className="tabs">{(["web","x"] as const).map(c=><button key={c} aria-pressed={channel===c} onClick={()=>setChannel(c)}>{c==="web"?"网站":"X"}</button>)}</div>
            <DraftEditor key={`${date}:${fact.id}:${channel}`} day={day} fact={fact} channel={channel} onSaved={saved=>setDay(current=>current ? {...current,drafts:[...current.drafts.filter(d=>!(d.fact===saved.fact&&d.channel===saved.channel)),saved]} : current)}/>
          </> : <><h2>事实卡</h2><ul className="pick">{day.facts.map(f=><li key={f.id}><button onClick={()=>chooseFact(f.id)}>{f.title}</button></li>)}</ul></>}
        </section>
      </div>}
      {day && page==="收件箱" && <>
        <section><h2>写手交接</h2>{!day.inbox.length && <p className="dim">还没有可读回的交接记录</p>}
          {day.inbox.map(r=><article key={r.id}><h3>{r.title}</h3><small>{r.status}</small><p>{compact(r.summary)}</p><Source date={date} id={r.evidence}/>
            <div className="tabs">{r.fact_ids.map(id=><button key={id} onClick={()=>chooseFact(id)}>{id}</button>)}</div></article>)}</section>
        <section><h2>本地草稿</h2>{day.drafts.map(r=><article key={r.fact+":"+r.channel}><strong>{r.title}</strong><p>{r.owner} · 第 {r.revision} 版</p>
          <button onClick={()=>{setChannel(r.channel);chooseFact(r.fact)}}>打开草稿</button></article>)}</section>
        <section><h2>在途稿与制作记录</h2>{day.work.map((r,i)=><article key={i}><small>{r.role}</small> {compact(r.summary)} <Source date={date} id={r.evidence}/></article>)}</section>
      </>}
      {day && page==="台账" && <><LedgerTable who="X 长文排期" data={day.schedule}/><LedgerTable who="X 关注互动" data={day.interaction}/></>}
    </main>
  </div>;
}
createRoot(document.getElementById("root")!).render(<App/>);
