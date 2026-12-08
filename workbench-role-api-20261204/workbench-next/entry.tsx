import React,{useEffect,useRef,useState} from "react";
import {createRoot} from "react-dom/client";
import {App,type FrameProps} from "../ui/main";
import {Icon} from "./icons";
import {Jobs} from "./jobs";
import {TaskAdmin} from "../ui/task-admin";
import {Business} from "./business";
import {Settings} from "./settings";
import {Schedule} from "./schedule";
import {Work} from "./work";
import {Today} from "./today";
import {Inbox} from "./inbox";
import {Writing} from "./writing";
import {Ledger} from "./ledger";
import {Social} from "./social";
import {AxisPage} from "./timeline";
import brand from "./brand.svg";
import "./reference.css";
import "./workbench.css";

const groups=[
  ["日常",[["today","今天","今天","cal-marks"],["write","写稿","选题与草稿","pen"],["work","派单与交接","新任务","handoff"],["calendar","发布排期","排期","schedcal"],["inbox","收件箱","收件箱","cal-check"]]],
  ["数据",[["social","社媒总览","社媒总览","bars"],["insights","经营","经营","layers"],["timeline","时间线","时间线","trending"]]],
  ["系统",[["task-admin","任务管理","任务管理","square-check"],["ledger","台账","台账","data"]]]
] as const;
const settings=["settings","设置","设置","settings"] as const;
const routes=[...groups.flatMap(([,items])=>[...items] as readonly (readonly string[])[]),settings];
const view=new URLSearchParams(location.search).get("view");
function Frame({page,date,dates,day,error,notImported,writing,chooseDate,children}:FrameProps){
  const [theme,setTheme]=useState(()=>localStorage.getItem("workbench-theme")||(matchMedia("(prefers-color-scheme: dark)").matches?"dark":"light"));
  const [font,setFont]=useState(()=>localStorage.getItem("workbench-font")||"standard");
  useEffect(()=>{const scale=font==="small"?.92:font==="large"?1.08:1;
    for(const [k,n] of Object.entries({"--t-heading":15,"--t-body":14,"--t-meta":13,"--lh-heading":20,"--lh-body":20,"--lh-meta":18}))document.documentElement.style.setProperty(k,(n*scale)+"px");
    localStorage.setItem("workbench-font",font)},[font]);
  const [search,setSearch]=useState("");const jump=useRef<HTMLDialogElement>(null);
  const selected=routes.find(r=>r[2]===page);
  useEffect(()=>{
    const html=document.documentElement;html.dataset.theme=theme;localStorage.setItem("workbench-theme",theme);
    const host=location.ancestorOrigins?.[0];
    if(window.parent!==window && host && /^https?:\/\/(?:dev)?tauri\.localhost$/.test(host)){
      html.dataset.desktop="true";
      window.parent.postMessage({type:"workbench-frame",theme},host);
    }
  },[theme]);
  useEffect(()=>{document.title=(selected?.[1]||page)+" · 羊毛团运营工作台"},[page]);
  useEffect(()=>{const f=(e:KeyboardEvent)=>{if((e.ctrlKey||e.metaKey)&&e.key.toLowerCase()==="k"){e.preventDefault();setSearch("");jump.current?.showModal()}};window.addEventListener("keydown",f);return ()=>window.removeEventListener("keydown",f)},[]);
  const link=(id:string)=>{const q=new URLSearchParams({view:id});if(date)q.set("date",date);return "?"+q};
  const item=(r:readonly string[])=><a key={r[0]} title={r[1]} href={link(r[0])} aria-current={r[2]===page?"page":undefined}><Icon name={r[3]}/><span className="nav-label">{r[1]}</span></a>;
  return <div className="screen"><header className="top"><a className="logo" href={link("today")} aria-label="羊毛团运营工作台，返回今天"><img src={brand} alt=""/><span>羊毛团</span></a><div className="top-right"><label className="date"><Icon name="calendar"/><select aria-label="业务日" value={date} onChange={e=>{const d=e.target.value;const u=new URL(link(selected?.[0]||"today"),location.href);u.searchParams.set("date",d);history.replaceState(null,"",u);chooseDate(d)}}>{dates.map(d=><option key={d}>{d}</option>)}</select> · 北京</label><button className="icon-button plain" onClick={()=>setTheme(theme==="dark"?"light":"dark")} aria-label="切换主题" title="切换主题">{theme==="dark"?"☾":"☼"}</button><button className="icon-button plain" onClick={()=>{setSearch("");jump.current?.showModal()}} title="跳转页面 · Ctrl+K" aria-label="跳转页面"><Icon name="search"/></button></div></header>
    <div className="app-body"><aside className="rail"><nav aria-label="主导航">{groups.map(([g,items])=><div className="nav-group" key={g}><p>{g}</p>{items.map(item)}</div>)}</nav><nav className="nav-foot" aria-label="设置">{item(settings)}</nav></aside>
    <main aria-label="当前页面">{page==="经营"?<Business key={date} date={date} day={day} error={error}/>:page==="任务管理"?<TaskAdmin selectedDay={new URLSearchParams(location.search).has("date")?date:null} Layout={Jobs}/>:page==="设置"?<Settings theme={theme} setTheme={setTheme} font={font} setFont={setFont}/>:page==="排期"&&date?<Schedule key={date} date={date} day={day}/>:page==="新任务"&&date?<Work key={date} date={date} day={day}/>:page==="今天"&&date?<Today key={date} date={date} dates={dates} day={day} notImported={notImported} error={error}/>:page==="收件箱"&&date?<Inbox key={date} date={date} day={day} error={error}/>:page==="选题与草稿"&&date?<Writing key={date} date={date} day={day} error={error} writing={writing}/>:page==="时间线"&&date?<AxisPage key={date} date={date} dates={dates}/>:page==="社媒总览"&&date?<Social key={date} date={date} theme={theme}/>:page==="台账"?(day?<Ledger key={date} day={day}/>:<p role="status">{error||"正在读取台账…"}</p>):<div className="business-content">{children}</div>}</main></div>
    <dialog ref={jump}><header className="dialog-title"><h2>跳转页面</h2><form method="dialog"><button className="icon-button plain" aria-label="关闭">×</button></form></header><div className="dialog-content"><input aria-label="搜索页面" value={search} onChange={e=>setSearch(e.target.value)} placeholder="输入页面名称"/><div className="nav-group">{routes.filter(r=>r[1].includes(search)).map(item)}</div></div></dialog></div>;
}
createRoot(document.getElementById("root")!).render(<App Frame={Frame} initialPage={routes.find(r=>r[0]===view)?.[2]||"今天"}/>);
