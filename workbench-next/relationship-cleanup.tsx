import React,{useEffect,useMemo,useState} from "react";
import {bjDay,bjTime,Sheet,useRead} from "./controls";
import {DataTable} from "./data-table";
import {Badge,Button,EmptyState,LinkAction,Panel,Segmented} from "./primitives";
import "./relationship-cleanup.css";

type ScanRun={
 id:number;state:string;created_at:string;updated_at:string;finished_at?:string|null;
 expected_count?:number|null;scanned_count:number;unique_count:number;duplicate_count:number;
 malformed_count:number;page_index:number;reason?:string|null;count_match:boolean;account_uid?:string|null;
};
type Review={
 review_state:string;human_group?:string|null;cleanup_decision:string;whitelist:boolean;
 note:string;updated_at?:string|null;updated_by?:string|null;
};
type Unfollow={
 task:number;state?:string|null;reason?:string|null;finished_at?:string|null;origin_kind?:string|null;
 confirmed_at?:string|null;request_evidence_count:number;
 outcome?:{state:string;reason?:string|null;text:string};
 readback?:{viewer_relationship?:string|null;observed_at?:string|null;unfollow_pacing?:unknown}|null;
};
type Entry={
 id:number;position:number;uid:string;screen_name:string;followback:string;scanned_at:string;evidence?:unknown;
 machine_group:string;machine_reasons:string[];review:Review;
 protection?:{code:string;explanation:string;until?:string|null}|null;
 batch_id?:number|null;unfollow?:Unfollow|null;eligible:boolean;selectable:boolean;
};
type Batch={
 id:number;actor:string;created_at:string;requested_limit:number;status:string;
 verified_at?:string|null;verified_by?:string|null;verification_note?:string|null;
 queue_states?:Record<string,number>|null;
 items?:{entry_id:number;task?:number|null;uid:string;target:string;state?:string|null;reason?:string|null;finished_at?:string|null}[]|null;
};
type Audit={seq:number;entry_id?:number|null;run_id?:number|null;batch_id?:number|null;uid?:string|null;target?:string|null;action:string;actor:string;at:string;detail?:unknown};
type CleanupData={
 account:string;handle:string;latest_run:ScanRun|null;runs:ScanRun[];entries:Entry[];
 counts:{
  followback:Record<string,number>;machine_group:Record<string,number>;review_state:Record<string,number>;
  cleanup_decision:Record<string,number>;whitelist:Record<string,number>;
 };
 batches:Batch[];audit:Audit[];
 followers:{rows:{entry_id:number;uid:string;target:string;they_followed_back_at_scan:string;unfollow_task?:number|null;unfollow_state?:string|null;we_unfollowed_at?:string|null;readback?:unknown;observation:string}[];observational_only:boolean;coverage?:string;actions_enabled:boolean};
 controls:{
  lane?:{enabled?:boolean;minimum_gap_seconds?:number;maximum_gap_seconds?:number;local_spacing_until?:string|null;last_unfollow_pacing?:unknown}|null;
  queue?:{states?:Record<string,number>;due_now?:number;confirmed_24h?:number;unknown_fail_closed_count?:number};
  active_stop?:{reason?:string;at?:string;source?:string}|null;
  recent_stops?:{scope:string;reason:string;at:string;task?:number|null;not_before?:string|null;cleared_at?:string|null;number?:number}[];
  limits?:{first_batch_hard_cap:number;later_batch_hard_cap:number;hourly_limit?:number|null;daily_limit?:number|null;hourly_limit_source?:string;daily_limit_source?:string;effective_constraint?:string};
  verify_batch?:string;
 };
 protection_check:string;
 pagination:{total:number;offset:number;limit:number;filters:Record<string,unknown>};
};
type EvidenceData={
 entry:Entry&{scan_evidence?:unknown};
 unfollow?:Record<string,unknown>|null;
 audit:{seq:number;batch_id?:number|null;action:string;actor:string;at:string;detail?:unknown}[];
};

const groupName:Record<string,string>={institution:"疑似机构",marketing:"疑似营销号",zombie:"疑似僵尸号",normal:"普通用户",insufficient:"信息不足"};
const followbackName:Record<string,string>={yes:"已回关",no:"未回关",unknown:"待核"};
const reviewName:Record<string,string>={unreviewed:"未人工复核",confirmed:"已确认机器分组",corrected:"已人工修正"};
const decisionName:Record<string,string>={undecided:"未决定",approved:"批准清理",excluded:"排除清理"};
const stateName:Record<string,string>={
 pending:"待扩展领取",leased:"扫描中",complete:"已完成",incomplete:"证据不足",canceled:"已取消",
 queued:"排队中",confirmed:"已确认",not_submitted:"未提交",unknown:"结果待核",access_stop:"访问停点",
};
const groups=["institution","marketing","zombie","normal","insufficient"];

function time(at?:string|null){return at?bjDay(at)+" "+bjTime(at):"—"}
async function postJson(url:string,body:Record<string,unknown>){
 const response=await fetch(url,{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(body)});
 const reply=await response.json().catch(()=>({}));
 if(!response.ok)throw Error(reply.error||"接口返回 "+response.status);
 return reply;
}
function queueStates(states?:Record<string,number>|null){
 const text=Object.entries(states||{}).map(([k,v])=>`${stateName[k]||k}:${v}`).join(" · ");
 return text||"—";
}
function entryTone(entry:Entry){
 if(entry.review.whitelist||entry.protection)return "warning" as const;
 if(entry.followback==="yes")return "success" as const;
 if(entry.followback==="unknown")return "danger" as const;
 return "neutral" as const;
}

export function RelationshipCleanupPanel(){
 const [revision,refresh]=useState(0);
 const [offset,setOffset]=useState(0);
 const [followback,setFollowback]=useState("no");
 const [machineGroup,setMachineGroup]=useState("all");
 const [reviewState,setReviewState]=useState("all");
 const [decision,setDecision]=useState("all");
 const [whitelist,setWhitelist]=useState("all");
 const [batchState,setBatchState]=useState("unbatched");
 const [queryText,setQueryText]=useState("");
 const [actor,setActor]=useState("CEO");
 const [verifyNote,setVerifyNote]=useState("首批已抽查，未见错取");
 const [selected,setSelected]=useState<Record<number,boolean>>({});
 const [busy,setBusy]=useState(false);
 const [message,setMessage]=useState("");
 const [error,setError]=useState("");
 const [picked,pick]=useState<Entry>();
 const [note,setNote]=useState("");
 const params=useMemo(()=>{
  const p=new URLSearchParams({followback,machine_group:machineGroup,review_state:reviewState,cleanup_decision:decision,whitelist,batch:batchState,limit:"100",offset:String(offset)});
  if(queryText.trim())p.set("q",queryText.trim());
  return p.toString();
 },[followback,machineGroup,reviewState,decision,whitelist,batchState,queryText,offset]);
 const read=useRead<CleanupData>("/api/relationship-cleanup?"+params,revision);
 const data=read.data;
 const run=data?.latest_run||null;
 const entries=data?.entries||[];
 const reviewSelectable=(entry:Entry)=>entry.followback==="no"&&!entry.protection&&!entry.batch_id&&!entry.unfollow;
 const selectedIds=entries.filter(e=>selected[e.id]&&reviewSelectable(e)).map(e=>e.id);
 const batchReadyIds=entries.filter(e=>selected[e.id]&&e.selectable).map(e=>e.id);
 const evidence=useRead<EvidenceData>(picked?"/api/relationship-cleanup/evidence?entry_id="+picked.id:"",revision);

 useEffect(()=>{setSelected({})},[params]);
 useEffect(()=>{setNote(picked?.review.note||"")},[picked?.id]);
 useEffect(()=>{
  if(run?.state==="pending"||run?.state==="leased"){
   const timer=setInterval(()=>refresh(v=>v+1),8000);
   return()=>clearInterval(timer);
  }
 },[run?.state]);

 function resetPage(){setOffset(0)}
 async function mark(entry:Entry,patch:Record<string,unknown>,ok:string){
  setBusy(true);setError("");setMessage("");
  try{
   await postJson("/api/relationship-cleanup/review",{actor:actor.trim()||"CEO",entry_id:entry.id,...patch});
   setMessage(ok);
   refresh(v=>v+1);
  }catch(e){setError(e instanceof Error?e.message:String(e))}
  finally{setBusy(false)}
 }
 async function scanControl(body:Record<string,unknown>,ok:string){
  setBusy(true);setError("");setMessage("");
  try{
   await postJson("/api/relationship-following-scan/control",{actor:actor.trim()||"CEO",...body});
   setMessage(ok);
   refresh(v=>v+1);
  }catch(e){setError(e instanceof Error?e.message:String(e))}
  finally{setBusy(false)}
 }
 async function createBatch(){
  setBusy(true);setError("");setMessage("");
  try{
   const reply=await postJson("/api/relationship-cleanup/batches",{actor:actor.trim()||"CEO",run_id:run?.id,entry_ids:batchReadyIds});
   const skipped=Array.isArray(reply.skipped)?reply.skipped.length:0;
   setMessage(`已创建批次 #${reply.batch_id}，入队 ${reply.created_count} 个${skipped?`，跳过 ${skipped} 个`:""}。`);
   setSelected({});
   refresh(v=>v+1);
  }catch(e){setError(e instanceof Error?e.message:String(e))}
  finally{setBusy(false)}
 }
 function choose(entry:Entry,checked:boolean){
  setSelected(current=>({...current,[entry.id]:checked}));
 }
 function chooseVisible(checked:boolean){
  const next={...selected};
  for(const entry of entries)if(reviewSelectable(entry))next[entry.id]=checked;
  setSelected(next);
 }
 async function bulkReview(kind:"approve"|"exclude"|"whitelist"){
  const candidates=entries.filter(e=>selected[e.id]&&reviewSelectable(e));
  const actionable=kind==="approve"
   ?candidates.filter(e=>!e.review.whitelist&&e.review.cleanup_decision!=="excluded")
   :candidates;
  if(!actionable.length){
   setError(kind==="approve"?"选中项里没有可批准账号；白名单或已排除账号需要先单独移出保护。":"没有选中可批量标记的账号。");
   return;
  }
  setBusy(true);setError("");setMessage("");
  let done=0,failed="";
  for(const entry of actionable){
   const patch:Record<string,unknown>=kind==="approve"
    ?{review_state:entry.review.review_state==="corrected"?"corrected":"confirmed",human_group:entry.review.human_group||entry.machine_group,cleanup_decision:"approved"}
    :kind==="exclude"?{cleanup_decision:"excluded"}:{whitelist:true,cleanup_decision:"undecided"};
   try{await postJson("/api/relationship-cleanup/review",{actor:actor.trim()||"CEO",entry_id:entry.id,...patch});done++}
   catch(e){failed=e instanceof Error?e.message:String(e);break}
  }
  const skipped=candidates.length-actionable.length;
  const label=kind==="approve"?"批准清理":kind==="exclude"?"排除清理":"加入白名单";
  if(done)setMessage(`已批量${label} ${done} 个账号${skipped?`，按保护闸跳过 ${skipped} 个`:""}。`);
  if(failed)setError(`批量标记在第 ${done+1} 个可办账号处停止：${failed}`);
  if(kind!=="approve")setSelected({});
  refresh(v=>v+1);
  setBusy(false);
 }
 function corrected(entry:Entry,group:string){
  void mark(entry,{review_state:"corrected",human_group:group},`已把 @${entry.screen_name} 人工修正为${groupName[group]}。`);
 }
 function approve(entry:Entry){
  void mark(entry,{review_state:entry.review.review_state==="corrected"?"corrected":"confirmed",human_group:entry.review.human_group||entry.machine_group,cleanup_decision:"approved"},`已人工批准 @${entry.screen_name} 进入可选清理清单。`);
 }
 function exclude(entry:Entry){
  void mark(entry,{cleanup_decision:"excluded"},`已把 @${entry.screen_name} 排除出清理范围。`);
 }
 function toggleWhitelist(entry:Entry){
  const patch:Record<string,unknown>=entry.review.whitelist?{whitelist:false}:{whitelist:true,cleanup_decision:"undecided"};
  void mark(entry,patch,entry.review.whitelist?`已移出白名单：@${entry.screen_name}`:`已加入保护白名单：@${entry.screen_name}`);
 }
 const firstOpenBatch=data?.batches?.filter(b=>!b.verified_at).sort((a,b)=>a.id-b.id)[0];
 const total=data?.pagination.total||0;
 const limit=data?.pagination.limit||100;
 const pageCount=Math.max(1,Math.ceil(total/limit));
 const page=Math.floor((data?.pagination.offset||0)/limit)+1;

 return (
  <div className="ds-stack cleanup-workbench">
   <Panel
    title="关系清理总览"
    meta={run?<Badge tone={run.state==="complete"?"success":run.state==="incomplete"?"warning":"neutral"}>{stateName[run.state]||run.state}</Badge>:undefined}
    actions={<Button variant="link" size="sm" disabled={busy} onClick={()=>refresh(v=>v+1)}>刷新</Button>}
   >
    {!run?<EmptyState text="尚无全量 following 扫描。先发起扫描；扫描只读，不产生任何取关动作。"/>:(
     <div className="cleanup-run-grid">
      <div><strong>扫描 #{run.id}</strong><small>创建 {time(run.created_at)}</small></div>
      <div><small>页面计数 / 台账唯一</small><span>{run.expected_count??"未确认"} / {run.unique_count}</span></div>
      <div><small>未回关 / 已回关 / 待核</small><span>{data?.counts.followback.no??0} / {data?.counts.followback.yes??0} / {data?.counts.followback.unknown??0}</span></div>
      <div><small>计数收口</small><span>{run.count_match?"一致":"不一致或未完成"}</span></div>
     </div>
    )}
    <div className="ds-inline-actions cleanup-operator">
      <label className="ds-note">操作者 <input aria-label="操作者" value={actor} onChange={e=>setActor(e.target.value)}/></label>
      {run&&(run.state==="pending"||run.state==="leased")?(
       <Button variant="danger" size="sm" disabled={busy} onClick={()=>scanControl({action:"cancel",run_id:run.id},"已取消本轮扫描。")}>取消扫描</Button>
      ):(
       <Button variant="primary" size="sm" disabled={busy} onClick={()=>scanControl({action:"start"},"已发起全量扫描；等待配对扩展领取。")}>发起全量扫描</Button>
      )}
    </div>
    <p className="ds-note">机器分组只用于排序和提示；只有人工确认/修正并批准清理的账号才可入批。白名单、排除、已回关和 unknown 一律 fail-closed。</p>
   </Panel>

   <Panel title="管控、限额与熔断">
    <div className="cleanup-control-grid">
     <div><small>取关车道</small><span>{data?.controls.lane?.enabled===true?"已开启":data?.controls.lane?.enabled===false?"已关闭":"未知"}</span></div>
     <div><small>pacing</small><span>{data?.controls.lane?.minimum_gap_seconds??"—"}–{data?.controls.lane?.maximum_gap_seconds??"—"} 秒 + 突发停顿</span></div>
     <div><small>小时/每日硬限额</small><span>{data?.controls.limits?.hourly_limit??"未独立配置"} / {data?.controls.limits?.daily_limit??"未独立配置"}</span></div>
     <div><small>批次硬上限</small><span>首批 {data?.controls.limits?.first_batch_hard_cap??20}；后续 {data?.controls.limits?.later_batch_hard_cap??100}</span></div>
     <div><small>到期 / 24h confirmed / unknown</small><span>{data?.controls.queue?.due_now??0} / {data?.controls.queue?.confirmed_24h??0} / {data?.controls.queue?.unknown_fail_closed_count??0}</span></div>
     <div><small>熔断/停点</small><span>{data?.controls.active_stop?`生效：${data.controls.active_stop.reason||"未命名"}`:"无生效停点"}</span></div>
    </div>
    {data?.controls.limits?.hourly_limit==null&&<p className="ds-note ds-note--danger">真实合同提示：当前取关执行链没有独立每小时/每日硬上限；页面不伪造数字。实际约束为批次上限、人工 verify、pacing、突发停顿、访问停点、lease deadline 与 fail-closed readback。</p>}
    {data?.controls.active_stop&&<p className="ds-note ds-note--danger" role="alert">访问停点生效：{data.controls.active_stop.reason||"未命名"} · {time(data.controls.active_stop.at)}</p>}
   </Panel>

   <Panel
    title="人工复核清单"
    flush
    meta={<Badge>{total} 条</Badge>}
    actions={<Segmented label="回关状态" value={followback} onChange={v=>{setFollowback(v);resetPage()}} options={[
     {value:"all",label:"全部"},{value:"no",label:"未回关"},{value:"yes",label:"已回关"},{value:"unknown",label:"待核"},
    ]}/>}
   >
    <div className="cleanup-filterbar">
     <select aria-label="机器分组" value={machineGroup} onChange={e=>{setMachineGroup(e.target.value);resetPage()}}>
      <option value="all">机器分组：全部</option>{groups.map(g=><option value={g} key={g}>{groupName[g]} ({data?.counts.machine_group[g]??0})</option>)}
     </select>
     <select aria-label="人工复核" value={reviewState} onChange={e=>{setReviewState(e.target.value);resetPage()}}>
      <option value="all">复核：全部</option><option value="unreviewed">未复核</option><option value="confirmed">已确认</option><option value="corrected">已修正</option>
     </select>
     <select aria-label="清理决定" value={decision} onChange={e=>{setDecision(e.target.value);resetPage()}}>
      <option value="all">决定：全部</option><option value="undecided">未决定</option><option value="approved">批准清理</option><option value="excluded">排除清理</option>
     </select>
     <select aria-label="白名单" value={whitelist} onChange={e=>{setWhitelist(e.target.value);resetPage()}}>
      <option value="all">白名单：全部</option><option value="yes">仅白名单</option><option value="no">非白名单</option>
     </select>
     <select aria-label="批次状态" value={batchState} onChange={e=>{setBatchState(e.target.value);resetPage()}}>
      <option value="all">批次：全部</option><option value="unbatched">未入批</option><option value="batched">已入批</option>
     </select>
     <input aria-label="搜索账号、UID 或备注" placeholder="搜索账号 / UID / 备注" value={queryText} onChange={e=>{setQueryText(e.target.value);resetPage()}}/>
    </div>
    <div className="cleanup-selectbar">
     <span>{selectedIds.length} 个已选；{batchReadyIds.length} 个已批准可入批</span>
     <Button variant="link" size="sm" onClick={()=>chooseVisible(true)}>选本页可复核</Button>
     <Button variant="link" size="sm" onClick={()=>chooseVisible(false)}>清本页</Button>
     <Button size="sm" disabled={busy||!selectedIds.length} onClick={()=>bulkReview("approve")}>批准选中</Button>
     <Button size="sm" disabled={busy||!selectedIds.length} onClick={()=>bulkReview("whitelist")}>白名单选中</Button>
     <Button size="sm" disabled={busy||!selectedIds.length} onClick={()=>bulkReview("exclude")}>排除选中</Button>
     <Button variant="primary" size="sm" disabled={busy||!batchReadyIds.length} onClick={createBatch}>创建小批量取关批（{batchReadyIds.length}）</Button>
    </div>
    <DataTable
     label="人工复核清单"
     data={entries}
     rowKey={r=>String(r.id)}
     resetKey={params+"|"+revision}
     cols={[
      {key:"pick",label:"选",weight:1,minWidth:34,maxWidth:42,span:1},
      {key:"account",label:"账号 / 证据时间",weight:5,span:2},
      {key:"machine",label:"机器分组 / 人工复核",weight:5,span:2},
      {key:"status",label:"回关 / 保护 / 批次",weight:4,span:2},
      {key:"outcome",label:"取关 outcome / readback",weight:4,span:2},
      {key:"actions",label:"人工动作",weight:6,span:2},
     ]}
     cell={(r,c)=>{
      if(c.key==="pick")return <input type="checkbox" aria-label={"选择 @"+r.screen_name} disabled={!reviewSelectable(r)||busy} checked={!!selected[r.id]} onChange={e=>choose(r,e.target.checked)}/>;
      if(c.key==="account")return <span><strong>@{r.screen_name||"未知"}</strong><br/><small className="ds-note">UID {r.uid} · #{r.position} · {time(r.scanned_at)}</small></span>;
      if(c.key==="machine")return <span><Badge tone={r.machine_group==="insufficient"?"warning":"info"}>{groupName[r.machine_group]||r.machine_group}</Badge><br/><small className="ds-note">{reviewName[r.review.review_state]||r.review.review_state}{r.review.human_group?` → ${groupName[r.review.human_group]}`:""}</small></span>;
      if(c.key==="status")return <span><Badge tone={entryTone(r)}>{followbackName[r.followback]||r.followback}</Badge>{r.review.whitelist&&<> <Badge tone="warning">白名单</Badge></>}{r.protection&&<> <Badge tone="warning">保护</Badge></>}<br/><small className="ds-note">{decisionName[r.review.cleanup_decision]||r.review.cleanup_decision}{r.batch_id?` · 批 ${r.batch_id}`:" · 未入批"}</small></span>;
      if(c.key==="outcome")return r.unfollow?<span><Badge tone={r.unfollow.state==="confirmed"?"success":r.unfollow.state==="unknown"?"danger":"neutral"}>{stateName[r.unfollow.state||""]||r.unfollow.state}</Badge><br/><small className="ds-note">{r.unfollow.outcome?.text||"—"}</small></span>:<span className="ds-note">未执行</span>;
      return (
       <span className="cleanup-row-actions">
        <select aria-label={"修正 @"+r.screen_name+" 分组"} value={r.review.human_group||r.machine_group} disabled={busy} onChange={e=>corrected(r,e.target.value)}>
         {groups.map(g=><option value={g} key={g}>{groupName[g]}</option>)}
        </select>
        <Button size="sm" disabled={busy||r.followback!=="no"||!!r.unfollow} onClick={()=>approve(r)}>批准清理</Button>
        <Button size="sm" disabled={busy} onClick={()=>exclude(r)}>排除</Button>
        <Button size="sm" disabled={busy} onClick={()=>toggleWhitelist(r)}>{r.review.whitelist?"移出白名单":"白名单"}</Button>
        <Button variant="link" size="sm" onClick={()=>pick(r)}>证据 ›</Button>
       </span>
      );
     }}
     emptyText={read.error||(read.data?"当前筛选没有扫描条目":"正在读取清理台账…")}
    />
    <div className="cleanup-pager">
     <Button variant="link" size="sm" disabled={offset<=0} onClick={()=>setOffset(Math.max(0,offset-limit))}>‹ 上一页</Button>
     <span>{page} / {pageCount} · 本页 {entries.length} 条</span>
     <Button variant="link" size="sm" disabled={offset+limit>=total} onClick={()=>setOffset(offset+limit)}>下一页 ›</Button>
    </div>
   </Panel>

   <Panel title="批次与人工 verify">
    <div className="ds-stack">
     <p className="ds-note">批次创建只接受清单中人工批准的账号；服务器在入队事务内再次拒绝白名单、排除、未复核、已入批、既有取关 episode、冲突单和保护账号。入队后若加入白名单、排除或撤销批准，扫描来源单在领取/确认前 fail-closed 结案。verify_batch 永远只能人工触发。</p>
     {firstOpenBatch&&(
      <div className="cleanup-verify">
       <span>首批/未销记批次 #{firstOpenBatch.id}：{queueStates(firstOpenBatch.queue_states)}</span>
       <input aria-label="verify 备注" value={verifyNote} onChange={e=>setVerifyNote(e.target.value)}/>
       <Button variant="primary" size="sm" disabled={busy} onClick={()=>scanControl({action:"verify_batch",batch_id:firstOpenBatch.id,note:verifyNote},"已人工销记批次核验；后续批次仍需逐批创建。")}>人工 verify 后允许放量</Button>
      </div>
     )}
     <DataTable
      label="取关批次"
      data={data?.batches||[]}
      rowKey={b=>String(b.id)}
      resetKey={"cleanup-batches|"+revision}
      cols={[
       {key:"id",label:"批次",weight:2,span:1},
       {key:"created_at",label:"创建",weight:3,span:1},
       {key:"states",label:"执行状态",weight:5,span:2},
       {key:"items",label:"明细",weight:5,span:2},
       {key:"verified",label:"人工核验",weight:4,span:2},
      ]}
      cell={(b,c)=>{
       if(c.key==="id")return `#${b.id} / 限 ${b.requested_limit}`;
       if(c.key==="created_at")return <span>{time(b.created_at)}<br/><small className="ds-note">{b.actor}</small></span>;
       if(c.key==="states")return queueStates(b.queue_states);
       if(c.key==="items")return <span className="cleanup-batch-items">{(b.items||[]).slice(0,8).map(i=>`@${i.target}:${stateName[i.state||""]||i.state||"缺队列"}`).join(" · ")}{(b.items||[]).length>8?" …":""}</span>;
       return b.verified_at?<Badge tone="success">{b.verified_by||"已核验"} · {time(b.verified_at)}</Badge>:<Badge tone="warning">未人工 verify</Badge>;
      }}
      emptyText="尚无取关批次。"
     />
    </div>
   </Panel>

   <Panel title="粉丝反向观察（只读）" meta={<Badge>不执行动作</Badge>}>
    <p className="ds-note">当前切片只从 following 扫描 + 已 confirmed 的取关 readback 派生「对方曾回关、我方已确认不再关注」的反向观察；它不是独立全量 follower 扫描，覆盖范围在 API 中明示。</p>
    <DataTable
     label="粉丝反向观察"
     data={data?.followers.rows||[]}
     rowKey={r=>String(r.entry_id)}
     resetKey={"cleanup-followers|"+revision}
     cols={[
      {key:"target",label:"账号",weight:4,span:2},
      {key:"scan",label:"扫描时关系",weight:4,span:2},
      {key:"unfollow",label:"我方动作",weight:4,span:2},
      {key:"observation",label:"观察结论",weight:5,span:2},
     ]}
     cell={(r,c)=>{
      if(c.key==="target")return <span>@{r.target}<br/><small className="ds-note">{r.uid}</small></span>;
      if(c.key==="scan")return time(r.they_followed_back_at_scan);
      if(c.key==="unfollow")return <span>{stateName[r.unfollow_state||""]||r.unfollow_state||"—"}<br/><small className="ds-note">{time(r.we_unfollowed_at)}</small></span>;
      return "对方关注我；我方 readback 证成未回关（若无后续手动回关）";
     }}
     emptyText="暂无可反向观察的已确认记录。"
    />
   </Panel>

   <Panel title="台账审计">
    <DataTable
     label="清理审计"
     data={data?.audit||[]}
     rowKey={a=>String(a.seq)}
     resetKey={"cleanup-audit|"+revision}
     cols={[
      {key:"at",label:"时间",weight:3,span:1},
      {key:"action",label:"动作",weight:3,span:1},
      {key:"target",label:"对象/批次",weight:4,span:2},
      {key:"actor",label:"操作者",weight:2,span:1},
      {key:"detail",label:"留痕",weight:5,span:2},
     ]}
     cell={(a,c)=>{
      if(c.key==="at")return time(a.at);
      if(c.key==="action")return <Badge>{a.action}</Badge>;
      if(c.key==="target")return <span>{a.target?"@"+a.target:"—"}<br/><small className="ds-note">{a.entry_id?`条目 ${a.entry_id}`:""}{a.batch_id?` · 批 ${a.batch_id}`:""}</small></span>;
      if(c.key==="actor")return a.actor;
      return <span className="cleanup-audit-detail">{JSON.stringify(a.detail)}</span>;
     }}
     emptyText="尚无清理审计。"
    />
   </Panel>

   {error&&<p className="ds-note ds-note--danger" role="alert">{error}</p>}
   {message&&<p className="ds-note ds-note--success" role="status">{message}</p>}

   {picked&&(
    <Sheet title={`证据与备注 @${picked.screen_name||picked.uid}`} close={()=>pick(undefined)}>
     <div className="ds-stack cleanup-evidence">
      <p><Badge tone={entryTone(picked)}>{followbackName[picked.followback]||picked.followback}</Badge> UID {picked.uid} · 扫描 {time(picked.scanned_at)}</p>
      <p className="ds-note">机器分组：{groupName[picked.machine_group]}；理由：{(picked.machine_reasons||[]).join("、")||"无"}</p>
      <label className="cleanup-note-label">人工备注
       <textarea value={note} onChange={e=>setNote(e.target.value)} rows={4} maxLength={300} placeholder="给老板/接班人的复核备注"/>
      </label>
      <div className="ds-inline-actions">
       <Button size="sm" disabled={busy} onClick={()=>mark(picked,{note},"已保存备注。")}>保存备注</Button>
       {picked.unfollow?.task&&<LinkAction href={"?view=work&task="+picked.unfollow.task} variant="link" size="sm">打开取关原单 #{picked.unfollow.task} ›</LinkAction>}
      </div>
      {evidence.data?(
       <>
        <h3>扫描证据</h3>
        <pre>{JSON.stringify(evidence.data.entry.scan_evidence||picked.evidence,null,2)}</pre>
        <h3>执行/回读证据</h3>
        <pre>{JSON.stringify(evidence.data.unfollow||{"state":"not_batched"},null,2)}</pre>
        <h3>本账号审计</h3>
        <pre>{JSON.stringify(evidence.data.audit,null,2)}</pre>
       </>
      ):<p className="ds-note">{evidence.error||"正在读取证据链…"}</p>}
     </div>
    </Sheet>
   )}
  </div>
 );
}
