import React,{useState} from "react";
import {BrowserRouting,type BrowserRoutingData} from "../ui/browser-routing";
import {Pager,Sheet,useRead} from "./controls";
import type {FrameProps} from "../ui/main";
import {SystemDiagnostics} from "./system-diagnostics";
import {Icon} from "./icons";
const browser:Record<string,string>={chrome:"Chrome",firefox:"Firefox",edge:"Edge",auto:"跟随默认"};
const help=[
 ["写稿","先选候选或事实卡，再选渠道。「新稿」创建独立稿号；没有写内容的空稿会重复打开。保存后会产生新版本。如果另一窗口先保存，请载入新版本再核对修改。"],
 ["派单与交接","从原单领取和交付，交接时选择实际保存的稿号、渠道与版本。签收针对本次交付；稿件更新后，旧交付不能代替新版审核。"],
 ["发布排期","有实发回执的条目显示实发时刻；计划、入队、提交和证实分别记录。缺少时刻的条目单列，旧系统排期可从右上的「旧排期」打开。结果待核时先查原单。"],

 ["社媒总览","点击平台行可切换右侧详情。指标下拉用于选择账号或单件作品的读数；左右方向键可查看数据点。不同作品不会合并为一条趋势。"],
 ["时间线","日视图按时刻排列，周视图把同一业务日的记录放在一起。拖动滑杆可调整尺度，「适应高度」会重新适配窗口。滚轮只移动时间轴。"],
 ["浏览器路由","默认浏览器用于未单独指定的业务。配置组和独占窗口按业务分别管理；保存结果以重新读取的配置为准。"]
];
const tabs:Record<string,string>={routing:"浏览器路由",appearance:"外观",recent:"最近打开",diagnostics:"系统诊断",help:"使用帮助"};
export function Settings({theme,setTheme,font,setFont,date,day,dayError}:{theme:string;setTheme:(s:string)=>void;font:string;setFont:(s:string)=>void;dayError:string} & Pick<FrameProps,"date"|"day">){
 const [tab,setTab]=useState(()=>(tabs[new URLSearchParams(location.search).get("tab")||"routing"]||tabs.routing)),[n,go]=useState(0),[active,edit]=useState(""),[tick,reload]=useState(0),[helpAt,show]=useState(0);
 const {data,error}=useRead<BrowserRoutingData>("/api/browser-routing",tick);
 const routes=data?.routes||[],count=Math.ceil(routes.length/4),pg=Math.min(n,Math.max(0,count-1));
 const [recentPage,setRecent]=useState(0),records=data?.desktop?.recent_open_requests||[],recentCount=Math.ceil(records.length/5),ri=Math.max(0,Math.min(recentPage,recentCount-1));
 function change(t:string){setTab(t);const u=new URL(location.href);u.searchParams.set("tab",Object.keys(tabs).find(k=>tabs[k]===t)||"routing");history.replaceState(null,"",u)}
 return <div className="view" data-view="settings"><div className="bar settings-heading"><h1 className="view-title">{tab}</h1><div className="settings-anchors controls">{Object.values(tabs).map(t=><button className="anchor-pill" key={t} aria-pressed={t===tab} onClick={()=>change(t)}>{t}</button>)}</div></div>
 {tab==="浏览器路由"&&<p><a href="/browser-extension#chrome-watchdog">受管 Chrome 保活设置 ›</a></p>}
 {tab==="浏览器路由"?<><section className="panel"><h2>全局默认</h2><div className="pref-row"><span>打开业务页面时使用</span><button className="button" onClick={()=>edit("desktop")}>{browser[data?.desktop?.default||""]||"选择浏览器"} ›</button></div></section><section className="group"><div className="pane-heading"><h2>业务专用路由</h2></div><table className="tbl"><thead><tr>{["业务","桌面浏览器","配置模式","配置组"].map(t=><th key={t}>{t}</th>)}</tr></thead><tbody>{routes.slice(pg*4,pg*4+4).map(r=><tr key={r.lane}><td><button className="link-button" onClick={()=>edit(r.lane)}><Icon name={r.lane.startsWith("x-")?"x":"data"}/>{r.label} ›</button></td><td>{browser[r.desktop_open?.engine||""]||r.desktop_open?.engine||"—"}</td><td>{r.configured?.strategy==="shared"?"共享":r.configured?.strategy==="normal"?"普通":r.configured?.strategy==="exclusive"||r.effective==="existing_exclusive_profile"?"独占":"未配置"}</td><td>{r.configured?.group||"—"}</td></tr>)}</tbody></table>{!routes.length&&<p className="panel">{error||(!data?"正在读取路由…":"没有业务路由")}</p>}<Pager n={pg} count={count} go={go} label="业务路由"/></section></>
 :tab==="外观"?<section className="panel"><h2>外观</h2>{[["主题",[["light","白"],["dark","黑"]],theme,setTheme],["字号",[["small","小"],["standard","标准"],["large","大"]],font,setFont]].map(([name,opts,v,fn]:any)=><div className="pref-row" key={name}><strong>{name}</strong><div className="seg" role="group" aria-label={name}>{opts.map(([k,label]:string[])=><button className="seg-btn" aria-pressed={k===v} key={k} onClick={()=>fn(k)}>{label}</button>)}</div></div>)}</section>
 :tab==="最近打开"?<section className="panel"><h2>最近打开</h2>{records.slice(ri*5,ri*5+5).map(r=><div className="pref-row" key={r.id}><span>{new Date(r.requested_at).toLocaleString("zh-CN",{timeZone:"Asia/Shanghai"})}</span><strong>{routes.find(x=>x.lane===r.lane)?.label||r.lane}</strong><span>{browser[r.engine]||r.engine}</span></div>)}{!records.length&&<p className="dim">{error||(!data?"正在读取…":"没有已登记的打开记录。")}</p>}<Pager n={ri} count={recentCount} go={setRecent} label="最近记录"/></section>
 :tab==="系统诊断"?<SystemDiagnostics date={date} day={day} error={dayError}/>
 :<>{help.slice(helpAt*3,helpAt*3+3).map(([h,t])=><section key={h} className="panel help-topic"><h2>{h}</h2><p>{t}</p></section>)}<Pager n={helpAt} count={Math.ceil(help.length/3)} go={show} label="帮助"/></>}
 {active&&data&&<Sheet title={active==="desktop"?"默认浏览器":routes.find(r=>r.lane===active)?.label||"业务路由"} close={()=>{edit("");reload(k=>k+1)}}><BrowserRouting focus={active} initialData={data}/></Sheet>}</div>
}
