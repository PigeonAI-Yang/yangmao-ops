import React,{useEffect,useState} from "react";
import type {FrameProps} from "../ui/main";
import {Sheet,bjTime,useRead} from "./controls";

type DailyRoleTask={id:number;state:string;session?:string;review?:string;preview?:string};
type DailyFile={path:string;sha256:string};
type DailyShot={section:string;image:DailyFile;line:string};
type DailyOutput={file:DailyFile;revision:string;at:string;evidence:string};
type DailyPlatform={state:string;owner?:string;archived?:boolean;archive_ref?:string;archive_at?:string;evidence?:string;
  publication_at?:string;publication_ref?:string;confirmed_at?:string};
type DailyState={day:string;seq:number;status:string;updated_at?:string;package?:{
  revision:string;approval:string;files:Record<string,DailyFile>;shots:DailyShot[]};
  missing?:string[];invalidated?:string[];
  tasks:Record<string,DailyRoleTask>;outputs:Record<string,DailyOutput|null>;
  platforms:Record<string,DailyPlatform>;cancel_evidence?:string};
type DailyData={state:DailyState;readback:boolean};

const ROLES=[["平面设计师","平面设计师 bot-3"],["剪辑师","剪辑师 bot-8"]] as const;
const OUTPUTS=["封面","配音对齐","画面","简体标准","X版","繁体YouTube"] as const;
const PLATFORMS=["X","B站","视频号","YouTube"] as const;
const ROLE_LABEL:Record<string,string>={平面设计师:"平面设计师 bot-3",剪辑师:"剪辑师 bot-8"};
const ROLE_OUTPUT:Record<string,readonly string[]>={平面设计师:["封面"],剪辑师:["配音对齐","画面","简体标准","X版","繁体YouTube"]};
const STATE_LABEL:Record<string,string>={assigned:"待领取",claimed:"处理中",delivered:"待验收",received:"已验收"};
const PLATFORM_LABEL:Record<string,string>={待交付:"待交付（未发帖）",已交付:"已交付并归档（未发帖）",已排:"已排（未发帖）",待核:"平台结果待核",已确认:"平台已确认"};

const sha=(v?:string)=>v?`${v.slice(0,12)}…`:"—";
const bj=(v?:string)=>v?bjTime(v):"—";

function RequestForm({state,onDone}:{state:DailyState;onDone:()=>void}){
  const [error,setError]=useState("");
  const [busy,setBusy]=useState(false);
  const [approval,setApproval]=useState("");
  async function post(body:Record<string,unknown>){
    setBusy(true);setError("");
    try{
      const r=await fetch(`/api/days/${state.day}/daily-production`,{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({...body,expected_seq:state.seq})});
      const d=await r.json();
      if(!r.ok)throw new Error(d.error||`接口返回 ${r.status}`);
      onDone();
    }catch(e){setError((e as Error).message)}finally{setBusy(false)}
  }
  const p=state.package;
  const file=(name:string)=>p?.files?.[name];
  return <div className="dp-form">
    {!p&&<><h3>CEO 按真实签发包建单</h3>
      <p className="dim">签发包来自哈基米终审消息或附件，可能没有固定目录。只登记你实际收到的来源、版次和文件指纹；缺件写清楚，禁止猜“最新文件”，也不要在这里代哈基米签发。</p>
      <label>签发依据（消息号、附件名或审定记录）<input value={approval} onChange={e=>setApproval(e.target.value)} placeholder="例：哈基米终审消息 msg_…"/></label>
      <button disabled={busy||!approval.trim()||state.status==="视频已取消"} onClick={()=>post({action:"start",actor:"CEO",request_key:`daily-start-${state.day}-${Date.now()}`,new_production:true,approval,package:stubPackage(state.day,approval)})}>建单并派设计与剪辑</button>
      <p className="dim">历史期次只回放，不对在制期重复派单。首个候选期次 2026-12-17。</p>
    </>}
    {p&&state.status!=="视频已取消"&&<><h3>CEO 登记变更或取消</h3>
      <p className="dim">签发包改版必须先由哈基米重新签发，再用更高 daily-vN 登记；只换图、只换封面分别只重做受影响产物。取消视频保留文字版与历史证据。</p>
      <button disabled={busy} onClick={()=>post({action:"revise",actor:"CEO",request_key:`daily-revise-${state.day}-${Date.now()}`,package:revisePackage(p) })}>登记已重签的新版本</button>
      <label>取消依据（站长明确指令）<input value={approval} onChange={e=>setApproval(e.target.value)}/></label>
      <button disabled={busy||!approval.trim()} onClick={()=>post({action:"cancel",actor:"CEO",request_key:`daily-cancel-${state.day}-${Date.now()}`,evidence:approval})}>记录视频取消</button>
    </>}
    {error&&<p role="alert">{error}</p>}
  </div>;
}

function stubPackage(day:string,approval:string){
  const f={path:"待从实际签发消息或附件登记",sha256:"0".repeat(64)};
  return {day,revision:"daily-v1",approval,files:{口播:f,繁体口播:f,屏显:f,繁体屏显:f,封面文字:f,繁体封面:f,简介:f,素材清单:f},shots:[]};
}
function revisePackage(p:NonNullable<DailyState["package"]>){
  const n=Number(p.revision.replace("daily-v",""))+1;
  return {...p,revision:`daily-v${n}`};
}

function RoleCard({date,state,role,task,onDone}:{date:string;state:DailyState;role:string;task?:DailyRoleTask;onDone:()=>void}){
  const [session,setSession]=useState("");
  const [error,setError]=useState("");
  const [busy,setBusy]=useState(false);
  async function post(body:Record<string,unknown>){
    setBusy(true);setError("");
    try{
      const r=await fetch(body.__url as string,{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(body.payload)});
      const d=await r.json();if(!r.ok)throw new Error(d.error||`接口返回 ${r.status}`);onDone();
    }catch(e){setError((e as Error).message)}finally{setBusy(false)}
  }
  const send=(action:string,extra:Record<string,unknown>={})=>post({__url:`/api/days/${date}/daily-production`,payload:{action,actor:role,expected_seq:state.seq,request_key:`daily-${date}-${action}-${role}-${task?.id||0}-${Date.now()}`,role,task_id:task?.id,session,...extra}});
  if(!task)return <div className="dp-role"><h4>{ROLE_LABEL[role]}</h4><p className="dim">等待 CEO 建单。</p></div>;
  return <div className="dp-role"><h4>{ROLE_LABEL[role]} · #{task.id}</h4>
    <p>状态：{STATE_LABEL[task.state]||task.state}{task.session?` · 领取会话 ${task.session}`:""}</p>
    {task.review&&<p className="dim">验收依据：{task.review}</p>}{task.preview&&<p className="dim">预览：{task.preview}</p>}
    <label>我的办理会话<input value={session} onChange={e=>setSession(e.target.value)} placeholder="例：bot-3 / 会话 C1"/></label>
    {task.state==="assigned"&&<button disabled={busy||!session.trim()} onClick={()=>send("claim")}>领取</button>}
    {task.state==="claimed"&&<><button disabled={busy||!session.trim()} onClick={()=>send("checkpoint",{part:ROLE_OUTPUT[role]?.[0]||"封面",file:{path:"实际交付路径",sha256:"0".repeat(64)},evidence:"实际产物回执"})}>登记检查点</button>
      <button disabled={busy||!session.trim()} onClick={()=>send("deliver",{preview:"实际预览路径"})}>交付并通知 CEO</button></>}
    {task.state==="delivered"&&<button disabled={busy} onClick={()=>post({__url:`/api/days/${date}/daily-production`,payload:{action:"receive",actor:"CEO",expected_seq:state.seq,request_key:`daily-${date}-receive-${role}-${Date.now()}`,role,task_id:task.id,checks:{"文字":true,"形象":true,"比例":true,"开场":true,"工具转社区":true,"结尾":true,"简繁":true,"字幕下划线":true,"口播同步":true,"手机可读":true,"三版成片":true,"原图与文案":true},evidence:"设计/剪辑自查回执"}})}>CEO 验收</button>}
    <p className="dim">具体制作按[日报制作 Skill](../yangmao-web/skills/yangmao-daily-video/SKILL.md) 和 tools/daily-video/daily_run.py 办理；工作台只登记状态与回执。</p>
    {error&&<p role="alert">{error}</p>}
  </div>;
}

export function DailyProduction({date}:Pick<FrameProps,"date">){
  const [tick,refresh]=useState(0);
  const {data,error}=useRead<DailyData>(`/api/days/${date}/daily-production?view=work`,tick);
  const [sheet,setSheet]=useState("");
  const s=data?.state;
  const done=()=>refresh(v=>v+1);
  if(error)return <div className="view" data-view="daily-production"><h1>日报制作协作</h1><p role="alert">{error}</p></div>;
  if(!s)return <div className="view" data-view="daily-production"><h1>日报制作协作</h1><p className="dim">正在读取日报协作状态…</p></div>;
  const missing=s.missing||[];
  return <div className="view" data-view="daily-production">
    <div className="bar"><h1 className="view-title">日报制作协作</h1><div className="controls"><small>{date} · 北京时间</small><button className="button" onClick={done}>回读</button></div></div>
    <section className="group"><div className="head"><h2>本期状态</h2><span className="chip">{s.status}</span></div>
      <p>{s.package?`签发包 ${s.package.revision} · 依据 ${s.package.approval}`:"还没有办理正式签发包。"}</p>
      <p className="dim">{s.package?`文件指纹 ${Object.values(s.package.files).map(f=>sha(f.sha256)).join(" · ")}`:"先由 CEO 从哈基米终审消息或附件建单，不猜最新文件。"}</p>
      <p className="dim">步骤 {s.seq} · 最近更新 {bj(s.updated_at)}</p>
      {s.invalidated?.length?<p>本版重做：{s.invalidated.join("、")}</p>:null}
      {s.cancel_evidence&&<p role="note">视频取消依据：{s.cancel_evidence}。文字版与历史证据保留。</p>}
    </section>
    <div className="columns two">
      <section className="panel"><div className="head"><h2>岗位领取与交付</h2></div>
        {ROLES.map(([role])=><RoleCard key={role} date={date} state={s} role={role} task={s.tasks[role]} onDone={done}/>)}
        <p className="dim">同一动作只由原领取会话办理；换会话先回读当前负责人和版本，不覆盖在制成果。</p>
      </section>
      <section className="panel"><div className="head"><h2>缺件与产物</h2><button className="link-button" onClick={()=>setSheet("matrix")}>查看变更矩阵 ›</button></div>
        {missing.length?<ul>{missing.map((m,i)=><li key={i}>{m}</li>)}</ul>:<p className="dim">签发包已列入画面清单；成片内容仍须剪辑师逐图目检。</p>}
        <table><thead><tr><th>产物</th><th>责任岗</th><th>状态</th></tr></thead><tbody>{OUTPUTS.map(o=>{
          const out=s.outputs?.[o];const role=ROLE_OUTPUT["封面"].includes(o)?"平面设计师 bot-3":"剪辑师 bot-8";
          return <tr key={o}><td>{o}{out?` · ${sha(out.file.sha256)}`:""}</td><td>{role}</td><td>{out?`同版 ${out.revision} · ${bj(out.at)}`:"未交"}</td></tr>;
        })}</tbody></table>
      </section>
    </div>
    <section className="group"><div className="head"><h2>平台收尾</h2></div>
      <table><thead><tr><th>平台</th><th>归档</th><th>平台结果</th><th>下一步</th></tr></thead><tbody>{PLATFORMS.map(p=>{
        const row=s.platforms?.[p]||{state:"待交付"};return <tr key={p}><td>{p}</td>
          <td>{row.archived?`已归档 · ${row.archive_ref||"—"} · ${bj(row.archive_at)}`:"未归档"}</td>
          <td>{PLATFORM_LABEL[row.state]||row.state}{row.publication_ref?` · ${row.publication_ref}`:""}</td>
          <td>{row.state==="已交付"?"等站长手动发布后登记平台证据；归档不触发发帖":row.state==="待核"?"平台侧核实，禁止重发":"按岗位手册办理"}</td></tr>;
      })}</tbody></table>
      <p className="dim">归档由剪辑师本人完成并只通知 CEO。平台发布由站长手动进行；平台未知不当作已发，归档也不要求先发帖。</p>
    </section>
    <RequestForm state={s} onDone={done}/>
    {sheet==="matrix"&&<Sheet title="D03 变更与恢复矩阵" close={()=>setSheet("")}>
      <table><thead><tr><th>触发</th><th>重做</th><th>保留</th></tr></thead><tbody>
        <tr><td>口播改版</td><td>先重签；配音对齐、简体标准、X版、繁体YouTube</td><td>未变化的已核原图</td></tr>
        <tr><td>只换某张图</td><td>画面及依赖它的成片</td><td>口播与对齐</td></tr>
        <tr><td>只换平台封面</td><td>封面与嵌入它的版本</td><td>不依赖该封面的成片</td></tr>
        <tr><td>会话中断</td><td>从首个缺项续办</td><td>同版可用成果</td></tr>
        <tr><td>取消视频</td><td>停止该范围派单与恢复</td><td>文字版、历史证据</td></tr>
      </tbody></table>
    </Sheet>}
  </div>;
}
