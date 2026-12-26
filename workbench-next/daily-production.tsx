import React,{useRef,useState} from "react";
import type {FrameProps} from "../ui/main";
import {Sheet,bjTime,useRead} from "./controls";
import {Badge,Button,EmptyState,PageHeader,Panel} from "./primitives";
import {DailyVideoPublishPanel} from "./daily-video-publish-panel";

type DailyRoleTask={id:number;state:string;session?:string;review?:string;preview?:string};
type DailyFile={path:string;sha256:string};
type DailyShot={section:string;image:DailyFile;line:string;label?:string};
type DailyOutput={file:DailyFile;revision:string;at:string;evidence:string};
type DailyPlatform={state:string;owner?:string;archived?:boolean;archive_ref?:string;archive_at?:string;evidence?:string;
  publication_at?:string;publication_ref?:string;confirmed_at?:string};
type DailyState={day:string;seq:number;status:string;updated_at?:string;package?:{
  day:string;revision:string;approval:string;signoff?:string;files:Record<string,DailyFile>;shots:DailyShot[];cover_source?:unknown};
  missing?:string[];invalidated?:string[];
  tasks:Record<string,DailyRoleTask>;outputs:Record<string,DailyOutput|null>;
  platforms:Record<string,DailyPlatform>;cancel_evidence?:string};
type DailyData=DailyState|{state:DailyState;readback?:boolean};
type PackageDraft=NonNullable<DailyState["package"]>&{signoff:string};

const ROLES=[["平面设计师","平面设计师 bot-3"],["剪辑师","剪辑师 bot-8"]] as const;
const OUTPUTS=["封面","配音对齐","画面","简体标准","X版","繁体YouTube"] as const;
const PLATFORMS=["X","B站","视频号","YouTube"] as const;
const ROLE_LABEL:Record<string,string>={平面设计师:"平面设计师 bot-3",剪辑师:"剪辑师 bot-8"};
const EDIT="剪辑师";
const ROLE_OUTPUT:Record<string,readonly string[]>={平面设计师:["封面"],剪辑师:["配音对齐","画面","简体标准","X版","繁体YouTube"]};
const FILE_FIELDS=["口播","繁体口播","屏显","繁体屏显","封面文字","繁体封面","简介","素材清单"] as const;
const CHECK_ITEMS:Record<string,readonly string[]>={
  平面设计师:["文字","形象","比例"],
  剪辑师:["开场","工具转社区","结尾","简繁","字幕下划线","口播同步","手机可读","三版成片","原图与文案"]
};
const STATE_LABEL:Record<string,string>={assigned:"待领取",claimed:"处理中",delivered:"待验收",received:"已验收"};
const PLATFORM_LABEL:Record<string,string>={待交付:"待交付（未发帖）",已交付:"已交付并归档（未发帖）",已排:"已排（未发帖）",待核:"平台结果待核",已确认:"平台已确认"};

const sha=(v?:string)=>v?`${v.slice(0,12)}…`:"—";
const bj=(v?:string)=>v?bjTime(v):"—";
const asDailyState=(v:unknown):DailyState|null=>{
  if(!v||typeof v!=="object")return null;
  const o=v as Record<string,unknown>;
  if(o.state&&typeof o.state==="object")return asDailyState(o.state);
  if(typeof o.day!=="string"||typeof o.status!=="string"||typeof o.seq!=="number"||!o.tasks||typeof o.tasks!=="object")return null;
  return o as unknown as DailyState;
};
const ZERO="0".repeat(64);
const stableKey=(...parts:(string|number)[])=>parts.join("|");
async function saveDaily(state:DailyState,body:Record<string,unknown>,refresh:()=>void){
  const response=await fetch(`/api/days/${state.day}/daily-production`,{
    method:"POST",headers:{"Content-Type":"application/json"},
    body:JSON.stringify({...body,expected_seq:state.seq})
  });
  const result=await response.json();
  if(!response.ok){
    if(response.status===409)refresh();
    throw Error(result.error||`接口返回 ${response.status}`);
  }
  refresh();
  return result;
}
const fileRef=(p:string):DailyFile=>({path:p,sha256:ZERO});
const emptyPackage=(day:string):PackageDraft=>({
  day,revision:"daily-v1",approval:"",signoff:"",
  files:Object.fromEntries(FILE_FIELDS.map(n=>[n,fileRef("")])),
  shots:[...Array.from({length:5},(_,i)=>({section:"主线",image:fileRef(""),line:""})),
    ...Array.from({length:5},(_,i)=>({section:"工具",image:fileRef(""),line:""})),
    ...Array.from({length:5},(_,i)=>({section:"社区",image:fileRef(""),line:""}))]
});

async function sha256File(file:File){
  const buf=await file.arrayBuffer();
  if(typeof crypto?.subtle?.digest!=="function")throw new Error("当前浏览器不支持 SHA-256 计算");
  return [...new Uint8Array(await crypto.subtle.digest("SHA-256",buf))].map(b=>b.toString(16).padStart(2,"0")).join("");
}

function ImportedPackage({day,draft,onChange,busy,setBusy}:{day:string;draft:PackageDraft;onChange:(p:PackageDraft)=>void;busy:boolean;setBusy:(value:boolean)=>void}){
  const [error,setError]=useState("");
  const importRef=useRef<HTMLInputElement>(null);
  const [importId,setImportId]=useState(0);
  const set=(patch:Partial<PackageDraft>)=>onChange({...draft,...patch});
  async function readManifest(file:File){
    setBusy(true);setError("");
    try{
      const text=await file.text();let v=JSON.parse(text);
      if(Array.isArray(v))v={files:v};
      if(v.day&&v.day!==day)throw Error("签发业务日不符");
      const full=!!(v.revision||v.shots||v.day);
      const base=full?emptyPackage(day):draft;
      const files={...base.files};
      for(const [k,val] of Object.entries(v.files||v)){
        const rec=val as DailyFile&{label?:string};
        const key=Array.isArray(v.files)?rec?.label:k;
        if(!key||typeof rec?.path!=="string"||typeof rec?.sha256!=="string")continue;
        files[key]=rec;
      }
      const shots=Array.isArray(v.shots)?v.shots.map((row:DailyShot)=>{
        if(!row?.section)throw Error("画面项缺少所属段落");
        const image=row.image;
        return {...row,section:String(row.section),line:String(row.line||""),
          image:{...image,path:String(image?.path||""),sha256:String(image?.sha256||ZERO)}};
      }):base.shots;
      onChange({...base,approval:String(v.approval||base.approval),signoff:String(v.signoff||base.signoff),
        revision:String(v.revision||base.revision),files,shots,cover_source:v.cover_source??base.cover_source});
      setImportId(n=>n+1);
    }catch(e){setError(`签发留存件无法读取：${(e as Error).message}`)}finally{setBusy(false)}
  }
  async function hashInput(index:number,kind:"file"|"shot",file:File){
    setBusy(true);setError("");
    try{
      const hash=await sha256File(file);
      if(kind==="file"){
        const name=FILE_FIELDS[index];set({files:{...draft.files,[name]:{path:file.name,sha256:hash}}});
      }else{
        const shots=[...draft.shots];shots[index]={...shots[index],image:{path:file.name,sha256:hash}};set({shots});
      }
    }catch(e){setError((e as Error).message)}finally{setBusy(false)}
  }
  return <fieldset className="dp-form" disabled={busy} key={importId}>
    <h3>登记哈基米实际签发留存件</h3>
    <p className="dim">导入签发消息 JSON 留存件，或逐项选定明确文件；页面直接计算 SHA-256。禁止全零占位，禁止只自增版号。</p>
    <input ref={importRef} type="file" accept="application/json,.json" hidden onChange={e=>{const f=e.target.files?.[0];if(f)void readManifest(f)}}/>
    <button type="button" disabled={busy} onClick={()=>importRef.current?.click()}>导入签发留存件 JSON</button>
    <label>签发依据（消息号或附件名）<input value={draft.approval} onChange={e=>set({approval:e.target.value})} placeholder="哈基米终审消息 msg_…"/></label>
    <label>真实签发版次<input value={draft.revision} onChange={e=>set({revision:e.target.value})} placeholder="daily-vN"/></label>
    <label>重签依据（换版时填写新的消息号或附件名）<input value={draft.signoff} onChange={e=>set({signoff:e.target.value})} placeholder="新签发消息或附件名"/></label>
    <table><thead><tr><th>签发包文件</th><th>选择真实文件</th><th>指纹</th></tr></thead><tbody>{FILE_FIELDS.map((name,i)=><tr key={name}><td>{name}</td>
      <td><input type="file" onChange={e=>{const f=e.target.files?.[0];if(f)void hashInput(i,"file",f)}}/></td><td>{sha(draft.files[name].sha256)}</td></tr>)}</tbody></table>
    <table><thead><tr><th>画面项</th><th>选择原图</th><th>已批准文案</th><th>指纹</th></tr></thead><tbody>{draft.shots.map((shot,i)=><tr key={i}><td>{shot.section} 第 {i-draft.shots.findIndex(s=>s.section===shot.section)+1} 项</td>
      <td><input type="file" accept="image/*" onChange={e=>{const f=e.target.files?.[0];if(f)void hashInput(i,"shot",f)}}/></td>
      <td><input value={shot.line} onChange={e=>{const shots=[...draft.shots];shots[i]={...shots[i],line:e.target.value};set({shots})}}/></td>
      <td>{sha(shot.image.sha256)}</td></tr>)}</tbody></table>
    {error&&<p role="alert">{error}</p>}
  </fieldset>;
}

function RequestForm({state,onDone}:{state:DailyState;onDone:()=>void}){
  const [error,setError]=useState("");
  const [busy,setBusy]=useState(false);
  const [approval,setApproval]=useState("");
  const [imported,setImported]=useState<PackageDraft|null>(null);
  const [missing,setMissing]=useState<string[]>([]);
  async function post(body:Record<string,unknown>){
    setBusy(true);setError("");
    try{
      const d=await saveDaily(state,body,onDone);
      if(d.missing)setMissing(d.missing);
      setImported(null);
    }catch(e){setError((e as Error).message)}finally{setBusy(false)}
  }
  const p=state.package;
  const submitPackage=async()=>{
    if(!imported)return;
    setBusy(true);setError("");
    try{
      const res=await fetch("/api/daily-package/preview",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(imported)});
      const draft=await res.json();if(!res.ok)throw new Error(draft.error||`签发检查返回 ${res.status}`);
      setMissing(draft.missing||[]);
      if((draft.missing||[]).length)return;
      const action=p?"revise":"start";
      await post({action,actor:"CEO",request_key:stableKey("daily",state.day,action,imported.revision,p?imported.signoff:imported.approval),
        ...(!p?{new_production:true}:{}),package:imported});
    }catch(e){setError((e as Error).message)}finally{setBusy(false)}
  };
  return <div className="dp-form">
    {state.status!=="视频已取消"&&<>
      {!imported&&<Button size="sm" disabled={busy} onClick={()=>setImported(p?{...p,approval:"",signoff:""}:emptyPackage(state.day))}>{p?"登记哈基米重签的新版本":"从真实签发包建单"}</Button>}
      {imported&&<><ImportedPackage day={state.day} draft={imported} busy={busy} setBusy={setBusy} onChange={d=>{setMissing([]);setImported(d)}}/>
        {missing.length?<p className="ds-note ds-note--danger" role="alert">缺件未补齐：{missing.join("；")}</p>:null}
        <div className="ds-inline-actions">
          <Button size="sm" variant="primary" disabled={busy} onClick={submitPackage}>{p?"登记已重签的新版本":"建单并派设计与剪辑"}</Button>
          <Button size="sm" disabled={busy} onClick={()=>setImported(null)}>取消登记</Button>
        </div></>}
    </>}
    {p&&state.status!=="视频已取消"&&<><h3>CEO 记录取消</h3>
      <label>取消依据（站长明确指令）<input value={approval} onChange={e=>setApproval(e.target.value)}/></label>
      <Button size="sm" variant="danger" disabled={busy||!approval.trim()} onClick={()=>post({action:"cancel",actor:"CEO",request_key:stableKey("daily",state.day,"cancel",approval),evidence:approval})}>记录视频取消</Button>
    </>}
    {error&&<p role="alert">{error}</p>}
  </div>;
}

function RoleCard({date,state,role,task,onDone}:{date:string;state:DailyState;role:string;task?:DailyRoleTask;onDone:()=>void}){
  const [session,setSession]=useState("");
  const [error,setError]=useState("");
  const [busy,setBusy]=useState(false);
  const readyParts=ROLE_OUTPUT[role]?.filter(p=>!state.outputs?.[p])||[];
  const [selected,setPart]=useState("");
  const part=readyParts.includes(selected)?selected:readyParts[0]||"";
  const sameSession=!!session.trim()&&session.trim()===task?.session;
  const [file,setFile]=useState<{part:string;ref:DailyFile}|null>(null);
  const [evidence,setEvidence]=useState("");
  const [preview,setPreview]=useState("");
  const [checks,setChecks]=useState<Record<string,boolean>>({});
  const [acceptEvidence,setAcceptEvidence]=useState("");
  async function post(body:Record<string,unknown>){
    setBusy(true);setError("");
    try{
      await saveDaily(state,body,onDone);
      if(body.action==="checkpoint"){setFile(null);setEvidence("");setPart("");}
    }catch(e){setError((e as Error).message)}finally{setBusy(false)}
  }
  const send=(action:string,extra:Record<string,unknown>={},label=action)=>post({action,actor:role,
    request_key:stableKey("daily",date,label,role,task?.id||0,state.package?.revision||""),role,task_id:task?.id,session:session.trim(),...extra});
  async function readFile(input:HTMLInputElement){
    const f=input.files?.[0];setFile(null);
    if(!f)return;
    setError("");
    try{
      const ref={path:f.name,sha256:await sha256File(f)};
      if(input.isConnected&&input.files?.[0]===f)setFile({part,ref});
    }catch(e){setError((e as Error).message)}
  }
  if(!task)return <div className="dp-role"><h4>{ROLE_LABEL[role]}</h4><p className="dim">等待 CEO 建单。</p></div>;
  return <div className="dp-role"><h4>{ROLE_LABEL[role]} · #{task.id}</h4>
    <p>状态：{STATE_LABEL[task.state]||task.state}{task.session?` · 领取会话 ${task.session}`:""}</p>
    {task.review&&<p className="dim">验收依据：{task.review}</p>}{task.preview&&<p className="dim">预览：{task.preview}</p>}
    <label>我的办理会话<input value={session} onChange={e=>setSession(e.target.value)} placeholder="例：bot-3 / 会话 C1"/></label>
    {task.state==="assigned"&&<Button size="sm" variant="primary" disabled={busy||!session.trim()} onClick={()=>send("claim")}>领取</Button>}
    {task.state==="claimed"&&!task.session&&<>
      <label>本人恢复领取依据<input value={evidence} onChange={e=>setEvidence(e.target.value)} placeholder="说明原单、重签依据与本人会话"/></label>
      <Button size="sm" disabled={busy||!session.trim()||!evidence.trim()} onClick={()=>send("claim_recover",{evidence},"claim-recover")}>本人恢复领取</Button>
    </>}
    {task.state==="claimed"&&task.session&&<>
      {part&&<><label>检查点产物<select value={part} onChange={e=>{setPart(e.target.value);setFile(null);setEvidence("")}}>{readyParts.map(p=><option key={p}>{p}</option>)}</select></label>
      <label>选择该产物的真实文件<input key={part} type="file" onChange={e=>void readFile(e.currentTarget)}/></label></>}
      <label>检查证据<input value={evidence} onChange={e=>setEvidence(e.target.value)} placeholder="实际目检或校验依据"/></label>
      {session.trim()&&!sameSession&&<p className="ds-note ds-note--danger" role="alert">请用原领取会话办理。</p>}
      {part?<Button size="sm" variant="primary" disabled={busy||!sameSession||file?.part!==part||!evidence.trim()} onClick={()=>send("checkpoint",{part,file:file?.ref,evidence},`checkpoint-${part}`)}>登记检查点 {part}</Button>:<>
        <label>交付预览文件<input type="file" onChange={e=>setPreview(e.target.files?.[0]?.name||"")}/></label>
        <Button size="sm" variant="primary" disabled={busy||!sameSession||!preview||!evidence.trim()} onClick={()=>send("deliver",{preview,evidence})}>交付待 CEO 验收</Button>
      </>}</>}
    {task.state==="delivered"&&<>
      {CHECK_ITEMS[role]?.map(name=><label key={name}><input type="checkbox" checked={!!checks[name]} onChange={e=>setChecks({...checks,[name]:e.target.checked})}/>{name}</label>)}
      <label>逐项验收证据<input value={acceptEvidence} onChange={e=>setAcceptEvidence(e.target.value)} placeholder="验收人看到的具体依据"/></label>
      <Button size="sm" variant="primary" disabled={busy||!acceptEvidence.trim()||CHECK_ITEMS[role]?.some(n=>!checks[n])} onClick={()=>post({action:"receive",actor:"CEO",request_key:stableKey("daily",date,"receive",role,task.id,state.package?.revision||""),role,task_id:task.id,checks,evidence:acceptEvidence})}>CEO 逐项验收</Button></>}
    <p className="dim">具体制作按[日报制作 Skill](../yangmao-web/skills/yangmao-daily-video/SKILL.md) 和 tools/daily-video/daily_run.py 办理；工作台只登记状态与回执。</p>
    {error&&<p role="alert">{error}</p>}
  </div>;
}

function PlatformRegistry({state,onDone}:{state:DailyState;onDone:()=>void}){
  const [platform,setPlatform]=useState<string>(PLATFORMS[0]);
  const [archive,setArchive]=useState("");
  const [archiveFile,setArchiveFile]=useState<DailyFile|null>(null);
  const [session,setSession]=useState("");
  const [result,setResult]=useState("待核");
  const confirmed=state.platforms[platform]?.state==="已确认";
  const [evidence,setEvidence]=useState("");
  const [error,setError]=useState("");
  const [busy,setBusy]=useState(false);
  async function submit(action:"archive"|"platform"){
    setBusy(true);setError("");
    try{
      const body=action==="archive"
        ?{action:"platform",actor:EDIT,expected_seq:state.seq,request_key:stableKey("daily",state.day,"archive",platform,state.tasks[EDIT]?.id||0,session,archiveFile?.sha256||archive),platform,state:"已交付",owner:EDIT,role:EDIT,task_id:state.tasks[EDIT]?.id,session,evidence:archiveFile?`${archiveFile.path}#${archiveFile.sha256}`:archive}
        :{action:"platform",actor:"CEO",expected_seq:state.seq,request_key:stableKey("daily",state.day,"platform",platform,result,evidence),platform,state:result,owner:"站长",evidence};
      await saveDaily(state,body,onDone);
    }catch(e){setError((e as Error).message)}finally{setBusy(false)}
  }
  return <div className="dp-form">
    <h3>剪辑师归档与平台登记（两件事分开）</h3>
    <label>平台<select disabled={busy} value={platform} onChange={e=>{setPlatform(e.target.value);setArchive("");setArchiveFile(null);setResult("待核");setEvidence("");setError("")}}>{PLATFORMS.map(p=><option key={p}>{p}</option>)}</select></label>
    <label>剪辑师办理会话<input value={session} onChange={e=>setSession(e.target.value)} placeholder="bot-8 的实际会话"/></label>
    <label>选择归档证据文件<input key={platform} type="file" onChange={async e=>{
      const input=e.currentTarget,f=input.files?.[0];setArchiveFile(null);
      if(!f)return;
      setBusy(true);setError("");
      try{
        const hash=await sha256File(f);
        if(input.isConnected&&input.files?.[0]===f)setArchiveFile({path:f.name,sha256:hash});
      }catch(e){setError((e as Error).message)}finally{setBusy(false)}
    }} disabled={busy}/></label>
    <label>或填写已实际归档的目录与回执<input value={archive} onChange={e=>setArchive(e.target.value)} placeholder="G:/Yangmao-Media/video/…/delivery"/></label>
    <Button size="sm" variant="primary" disabled={busy||!session.trim()||!state.tasks[EDIT]||state.tasks[EDIT].session!==session||(!archiveFile&&!archive.trim())} onClick={()=>submit("archive")}>剪辑师本人登记归档</Button>
    {!state.tasks[EDIT]?.session&&<p className="ds-note">请先回读剪辑师当前领取会话；未领取时不能登记归档。</p>}
    {state.tasks[EDIT]?.session&&session.trim()&&state.tasks[EDIT].session!==session&&<p className="ds-note ds-note--danger" role="alert">会话与当前领取人不符，不能代登记。</p>}
    {!confirmed&&<><label>平台结果<select value={result} onChange={e=>setResult(e.target.value)}>{["待核","已排","已确认"].map(v=><option key={v}>{v}</option>)}</select></label>
    <label>平台证据（已确认必须填真实链接）<input value={evidence} onChange={e=>setEvidence(e.target.value)} placeholder="https://…"/></label>
    <Button size="sm" variant="primary" disabled={busy||!evidence.trim()} onClick={()=>submit("platform")}>登记平台结果</Button></>}
    {error&&<p role="alert">{error}</p>}
  </div>;
}

export function DailyProductionView({date,state:s,onDone:done}:{date:string;state:DailyState;onDone:()=>void}){
  const [sheet,setSheet]=useState("");
  const missing=s.missing||[];
  return <div className="view" data-view="daily-production">
    <PageHeader
      title="日报制作协作"
      subtitle={`${date} · 北京时间`}
      actions={<Button variant="primary" size="sm" onClick={done}>回读刷新</Button>}
    />
    <Panel title="本期状态" meta={<Badge tone={s.status==="制作已验收"?"success":s.status==="视频已取消"?"danger":"info"} dot>{s.status}</Badge>}>
      <p>{s.package?`签发包 ${s.package.revision} · 依据 ${s.package.approval}`:"还没有办理正式签发包。"}</p>
      <p className="ds-note">{s.package?`文件指纹 ${Object.values(s.package.files).map(f=>sha(f.sha256)).join(" · ")}`:"先由 CEO 从哈基米终审消息或附件建单，不猜最新文件。"}</p>
      <p className="ds-note">步骤 {s.seq} · 最近更新 {bj(s.updated_at)}</p>
      {s.invalidated?.length?<p className="ds-note ds-note--danger">本版重做：{s.invalidated.join("、")}</p>:null}
      {s.cancel_evidence&&<p className="ds-note" role="note">视频取消依据：{s.cancel_evidence}。文字版与历史证据保留。</p>}
    </Panel>
    <div className="ds-grid-2">
      <Panel title="岗位领取与交付">
        {s.status!=="视频已取消"&&ROLES.map(([role])=><RoleCard key={`${role}:${s.tasks[role]?.id}:${s.package?.revision}`} date={date} state={s} role={role} task={s.tasks[role]} onDone={done}/>)}
        <p className="ds-note">同一动作只由原领取会话办理；换会话先回读当前负责人和版本，不覆盖在制成果。</p>
      </Panel>
      <Panel title="缺件与产物" actions={<Button variant="link" size="sm" onClick={()=>setSheet("matrix")}>查看变更矩阵 ›</Button>}>
        {missing.length?<ul>{missing.map((m,i)=><li key={i}>{m}</li>)}</ul>:<p className="ds-note">签发包已列入画面清单；成片内容仍须剪辑师逐图目检。</p>}
        <table className="tbl data-table"><thead><tr><th>产物</th><th>责任岗</th><th>状态</th></tr></thead><tbody>{OUTPUTS.map(o=>{
          const out=s.outputs?.[o];const role=ROLE_OUTPUT["平面设计师"]?.includes(o)?ROLE_LABEL["平面设计师"]:ROLE_LABEL["剪辑师"];
          return <tr key={o}><td>{o}{out?` · ${sha(out.file.sha256)}`:""}</td><td>{role}</td><td>{out?`同版 ${out.revision} · ${bj(out.at)}`:"未交"}</td></tr>;
        })}</tbody></table>
      </Panel>
    </div>
    <Panel title="平台收尾">
      {s.status==="制作已验收"&&<PlatformRegistry key={s.tasks[EDIT]?.id} state={s} onDone={done}/>}
      <table className="tbl data-table"><thead><tr><th>平台</th><th>归档</th><th>平台结果</th><th>下一步</th></tr></thead><tbody>{PLATFORMS.map(p=>{
        const row=s.platforms?.[p]||{state:"待交付"};return <tr key={p}><td>{p}</td>
          <td>{row.archived?`已归档 · ${row.archive_ref||"—"} · ${bj(row.archive_at)}`:"未归档"}</td>
          <td><Badge tone={row.state==="已确认"?"success":row.state==="待核"?"warning":"neutral"}>{PLATFORM_LABEL[row.state]||row.state}</Badge>{(row.publication_ref||row.evidence)?` · ${row.publication_ref||row.evidence}`:""}</td>
          <td>{row.state==="已交付"?"等站长手动发布后登记平台证据；归档不触发发帖":row.state==="待核"?"平台侧核实，禁止重发":"按岗位手册办理"}</td></tr>;
      })}</tbody></table>
      <p className="ds-note">归档由剪辑师本人完成并只通知 CEO。平台发布支持在下方通过工作台受管 Chrome 一键执行（可按平台选自动直发或预填待点发）。</p>
    </Panel>
    <DailyVideoPublishPanel date={date}/>
    <RequestForm key={s.package?.revision||"new"} state={s} onDone={done}/>
    {sheet==="matrix"&&<Sheet title="D03 变更与恢复矩阵" close={()=>setSheet("")}>
      <table className="tbl data-table"><thead><tr><th>触发</th><th>重做</th><th>保留</th></tr></thead><tbody>
        <tr><td>口播改版</td><td>先重签；配音对齐、简体标准、X版、繁体YouTube</td><td>未变化的已核原图</td></tr>
        <tr><td>只换某张图</td><td>画面及依赖它的成片</td><td>口播与对齐</td></tr>
        <tr><td>只换平台封面</td><td>封面与嵌入它的版本</td><td>不依赖该封面的成片</td></tr>
        <tr><td>会话中断</td><td>从首个缺项续办</td><td>同版可用成果</td></tr>
        <tr><td>取消视频</td><td>停止该范围派单与恢复</td><td>文字版、历史证据</td></tr>
      </tbody></table>
    </Sheet>}
  </div>;
}

export function DailyProduction({date}:Pick<FrameProps,"date">){
  const [tick,refresh]=useState(0);
  const {data,error}=useRead<DailyData>(`/api/days/${date}/daily-production`,tick);
  const s=asDailyState(data);
  const done=()=>refresh(v=>v+1);
  if(error)return <div className="view" data-view="daily-production"><PageHeader title="日报制作协作" subtitle={date}/><Panel><p className="ds-note ds-note--danger" role="alert">{error}</p></Panel></div>;
  if(!data||(s&&s.day!==date))return <div className="view" data-view="daily-production"><PageHeader title="日报制作协作" subtitle={date}/><Panel><EmptyState text="正在读取日报协作状态…"/></Panel></div>;
  if(!s)return <div className="view" data-view="daily-production"><PageHeader title="日报制作协作" subtitle={date}/><Panel><p className="ds-note ds-note--danger" role="alert">日报接口返回缺少 day/status/seq/tasks，已停止加载；请核对 API 形状，不会无限等待。</p></Panel></div>;
  return <DailyProductionView key={date} date={date} state={s} onDone={done}/>;
}
