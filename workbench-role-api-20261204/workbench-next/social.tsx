import React,{useEffect,useMemo,useState} from "react";
import {useOverview,seriesKeyOf,type Platform,type MetricPoint} from "../ui/social-overview";
import {Pager,Sheet} from "./controls";
import {PlatformDetailPage} from "../ui/platform-detail";
import {Trend,type Point} from "./trend";
import {Icon} from "./icons";

const marks:Record<string,string>={x:"x",bilibili:"bili",youtube:"ytbrand",wechat:"channels",douyin:"douyin",xiaohongshu:"redbook",wechat_official:"wxpub"};
const states:Record<string,string>={partial:"部分完成",complete:"完成",completed:"完成",login_required:"需登录",failed:"失败",success:"成功",observed:"已记录",running:"执行中"};
const fmt=new Intl.DateTimeFormat("zh-CN",{timeZone:"Asia/Shanghai",month:"2-digit",day:"2-digit",hour:"2-digit",minute:"2-digit",hour12:false});
const stamp=(at?:string|null,day?:string)=>at?Date.parse(at):day?Date.parse(day+"T00:00:00+08:00"):NaN;
const when=(at?:string|null,day?:string)=>at&&Number.isFinite(stamp(at))?fmt.format(stamp(at)):day||"—";
function reads(p:Platform){
  const accounts=Array.isArray(p.account_metrics)?p.account_metrics:p.account_metrics?[p.account_metrics]:[];
  return {accounts,observations:p.work_metrics?.observations||[]}
}
function summarize(p:Platform){
  const {accounts,observations}=reads(p);
  const records=[...observations,...accounts.flatMap(a=>a.points||[])].sort((a,b)=>stamp(b.observed_at,b.day)-stamp(a.observed_at,a.day));
  return {number:records.length,latest:when(records[0]?.observed_at,records[0]?.day),state:records.length?"已入库":p.integration==="not_integrated"?"未接入":"暂无读数"}
}
function chartGroups(p:Platform){
  const {accounts,observations}=reads(p);
  const pool=new Map<string,{label:string;points:Point[]}>();
  function add(key:string,label:string,r:Pick<MetricPoint,"observed_at"|"day">,v:number){
    const t=stamp(r.observed_at,r.day);if(!Number.isFinite(t)||!Number.isFinite(v))return;
    if(!pool.has(key))pool.set(key,{label,points:[]});pool.get(key)!.points.push({time:t,label:when(r.observed_at,r.day),value:v})
  }
  for(const a of accounts)for(const r of a.points||[])add("account:"+a.id,a.label||"账号读数",r,r.value);
  for(const o of observations){
    if(!o.work_id || o.value==null || String(o.value).trim()==="")continue;
    const raw=String(o.value).trim().replaceAll(",",""),v=Number(raw);
    add(o.work_id+"|"+seriesKeyOf(o),(o.label||o.metric)+(o.unit?"（"+o.unit+"）":"")+" · "+o.work_id,o,v)
  }
  return Array.from(pool,([key,s])=>({key,label:s.label,points:s.points.sort((a,b)=>a.time-b.time).slice(-3)}))
}
function Details({p,theme,days,setDays}:{p:Platform;theme:string;days:number;setDays:(d:number)=>void}){
  const [full,open]=useState(false);
  const groups=useMemo(()=>chartGroups(p),[p]),[key,select]=useState("");
  const series=groups.find(s=>s.key===key)||groups[0],sum=summarize(p);
  const [n,setPage]=useState(0);
  const runs=[...(p.runs||[])].sort((a,b)=>stamp(b.finished_at||b.started_at,b.day)-stamp(a.finished_at||a.started_at,a.day)),pages=Math.ceil(runs.length/3),page=Math.max(0,Math.min(n,pages-1));
  return <section className="panel social-detail"><div className="head social-detail-head"><h2><Icon name={marks[p.id]}/>{p.name} 检查详情</h2><button className="link-button" onClick={()=>open(true)}>平台数据 ›</button></div><div className="compact-detail"><dl className="meta"><dt>最近采集时间</dt><dd>{sum.latest}</dd></dl>
    {series?<><div className="bar"><h3>指标趋势</h3><select aria-label="查看指标" value={series.key} onChange={e=>select(e.target.value)}>{groups.map(g=><option key={g.key} value={g.key}>{g.label}</option>)}</select></div><Trend name={series.label} points={series.points} theme={theme}/></>:<p className="dim">暂无可绘制的指标记录。</p>}
    <div className="head activity-head"><h3>工作记录</h3></div><div className="worklog">{runs.slice(page*3,(page+1)*3).map(r=><div key={r.id} className="worklog-row"><span className="dim">{when(r.finished_at||r.started_at,r.day)}</span><span title={r.id}>{r.work_id||r.id}</span><span className="dim worklog-state">{states[r.result||""]||states[r.state||""]||r.result||r.state||"—"}</span></div>)}{!runs.length&&<p className="dim">本时段没有班次记录。</p>}</div>
    {pages>1&&<div className="pager"><button className="icon-button plain" disabled={!page} onClick={()=>setPage(page-1)} aria-label="上一页工作记录">‹</button>{page+1} / {pages}<button className="icon-button plain" disabled={page+1>=pages} onClick={()=>setPage(page+1)} aria-label="下一页工作记录">›</button></div>}
    {p.account?.url&&/^https?:\/\//i.test(p.account.url)&&<a target="_blank" rel="noreferrer" href={p.account.url}>查看账号 ↗</a>}</div>
    {full&&<Sheet title={p.name+" 平台数据"} close={()=>open(false)}><div className="tabs" aria-label="统计时段">{[7,30,90].map(d=><button className="tab" key={d} aria-pressed={days===d} onClick={()=>setDays(d)}>{d} 天</button>)}</div><PlatformDetailPage p={p} days={days} onBack={()=>open(false)} chart={series?<Trend name={series.label} points={series.points} theme={theme}/>:null}/></Sheet>}</section>
}
export function Social({date,theme}:{date:string;theme:string}){
  const [refresh,reload]=useState(0),[days,setDays]=useState(7),{data,error,loading}=useOverview(date,days,refresh);
  const [selected,setSelected]=useState(location.hash.replace(/^#platform-/,""));
  const [short,compact]=useState(()=>matchMedia("(max-height:700px)").matches),[n,go]=useState<number|null>(null);
  useEffect(()=>{const mq=matchMedia("(max-height:700px)"),sync=()=>compact(mq.matches);mq.addEventListener("change",sync);return ()=>mq.removeEventListener("change",sync)},[]);
  const list=data?.platforms||[],size=short?5:7,count=Math.ceil(list.length/size),pg=Math.min(n??Math.max(0,Math.floor(list.findIndex(p=>p.id===selected)/size)),Math.max(0,count-1)),rows=list.slice(pg*size,pg*size+size),active=rows.find(p=>p.id===selected)||rows[0];
  return <div className="view" data-view="social"><div className="bar social-toolbar"><h1 className="view-title">社媒总览</h1><button className="button" disabled={loading} onClick={()=>reload(n=>n+1)}><Icon name="refresh"/>{loading?"读取中…":"刷新数据"}</button></div>
    {error?<p role="alert">{error}</p>:!data?<p role="status">正在读取平台记录…</p>:<div className="columns two"><div className="group"><table className="tbl"><colgroup>{[25,25,24,10,16].map((v,i)=><col key={i} style={{width:v+"%"}}/>)}</colgroup><thead><tr>{["平台","采集时间","状态","读数","详情"].map(t=><th key={t}>{t}</th>)}</tr></thead><tbody>{rows.map(p=>{const s=summarize(p);return <tr key={p.id} className={p===active?"selected":""} onClick={()=>setSelected(p.id)}><td><span className="cell-title"><Icon name={marks[p.id]}/>{p.name}</span></td><td>{s.latest}</td><td>{s.state}</td><td>{s.number||"—"}</td><td><button className="link-button" aria-pressed={p===active} aria-label={"查看"+p.name+"详情"}>详情 <Icon name="right"/></button></td></tr>})}</tbody></table><Pager n={pg} count={count} go={go} label="平台"/></div>{active&&<Details key={active.id} p={active} theme={theme} days={days} setDays={setDays}/>}</div>}</div>
}
