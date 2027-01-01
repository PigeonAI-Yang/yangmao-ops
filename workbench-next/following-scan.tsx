import React,{useEffect,useState} from "react";
import {bjDay,bjTime,Sheet,useRead} from "./controls";
import {DataTable} from "./data-table";
import {Badge,Button,EmptyState,LinkAction,Panel,Segmented} from "./primitives";
import "./following-scan.css";

type ScanRun={
  id:number;state:string;created_at:string;updated_at:string;finished_at?:string|null;
  expected_count?:number|null;scanned_count:number;unique_count:number;duplicate_count:number;
  malformed_count:number;page_index:number;reason?:string|null;count_match:boolean;account_uid?:string|null;
};
type ScanEntry={
  id:number;position:number;uid:string;screen_name:string;followback:"yes"|"no"|"unknown"|string;
  scanned_at:string;evidence?:unknown;batch_id?:number|null;eligible:boolean;
  protection?:{code:string;explanation:string;until?:string|null}|null;
  unfollow?:{task:number;state?:string|null;reason?:string|null;finished_at?:string|null;origin_kind?:string|null}|null;
};
type ScanBatch={
  id:number;actor:string;created_at:string;requested_limit:number;status:string;
  verified_at?:string|null;verified_by?:string|null;verification_note?:string|null;
  queue_states?:Record<string,number>|null;
};
type ScanData={
  account:string;handle:string;latest_run:ScanRun|null;runs:ScanRun[];entries:ScanEntry[];
  counts:Record<string,number>;batches:ScanBatch[];protection_check:string;
  pagination:{total:number;offset:number;limit:number;filter:string};
};

const followbackName:Record<string,string>={yes:"已回关",no:"未回关",unknown:"待核"};
const stateName:Record<string,string>={
  pending:"待扩展领取",leased:"扫描中",complete:"已完成",incomplete:"证据不足",canceled:"已取消",
  queued:"排队中",leased_unfollow:"办理中",confirmed:"已确认",not_submitted:"未提交",unknown:"结果待核",access_stop:"访问停点",
};

async function postControl(body:Record<string,unknown>){
  const response=await fetch("/api/relationship-following-scan/control",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(body)});
  const reply=await response.json().catch(()=>({}));
  if(!response.ok)throw Error(reply.error||"接口返回 "+response.status);
  return reply;
}

function time(at?:string|null){return at?bjDay(at)+" "+bjTime(at):"—"}
function stateBadge(state?:string|null){
  if(!state)return <Badge>未排队</Badge>;
  return <Badge tone={state==="confirmed"?"success":state==="unknown"||state==="access_stop"?"warning":"neutral"}>{stateName[state]||state}</Badge>;
}

export function FollowingScanPanel(){
  const [revision,refresh]=useState(0);
  const [filter,setFilter]=useState("all");
  const [actor,setActor]=useState("CEO");
  const [limit,setLimit]=useState("20");
  const [busy,setBusy]=useState(false);
  const [message,setMessage]=useState("");
  const [error,setError]=useState("");
  const [picked,pick]=useState<ScanEntry>();
  const read=useRead<ScanData>("/api/relationship-following-scan?filter="+encodeURIComponent(filter)+"&limit=200",revision);
  const data=read.data;
  const run=data?.latest_run||null;
  const active=run?.state==="pending"||run?.state==="leased";

  useEffect(()=>{
    if(!active)return;
    const timer=setInterval(()=>refresh(v=>v+1),8000);
    return()=>clearInterval(timer);
  },[active]);

  async function act(body:Record<string,unknown>,ok:string){
    setBusy(true);setError("");setMessage("");
    try{
      await postControl({actor:actor.trim()||"CEO",...body});
      setMessage(ok);
      refresh(v=>v+1);
    }catch(e){setError(e instanceof Error?e.message:String(e));}
    finally{setBusy(false);}
  }

  const firstBatch=data?.batches?.length? [...data.batches].sort((a,b)=>a.id-b.id)[0] : null;
  const canEnqueue=run?.state==="complete"&&run.count_match===true&&data?.protection_check==="available";
  const requested=Math.max(1,Math.min(100,Number.parseInt(limit,10)||20));
  const entries=data?.entries||[];

  return (
    <div className="ds-stack">
      <Panel
        title="全量 following 扫描"
        meta={run?<Badge tone={run.state==="complete"?"success":run.state==="incomplete"?"warning":"neutral"}>{stateName[run.state]||run.state}</Badge>:undefined}
        actions={<Button variant="link" size="sm" disabled={busy} onClick={()=>refresh(v=>v+1)}>刷新</Button>}
      >
        {!run?(
          <EmptyState text="尚未发起全量扫描。扫描只读 X following 列表；未完成或计数对不上时不会产生任何取关动作。"/>
        ):(
          <div className="rel-status">
            <div><strong>扫描 #{run.id}</strong><small>发起：{time(run.created_at)}</small></div>
            <div><small>X 页面 following 数</small><span>{run.expected_count??"未确认"}</span></div>
            <div><small>台账唯一账号</small><span>{run.unique_count} / 原始行 {run.scanned_count}</span></div>
            <div><small>页数 / 畸形条目</small><span>{run.page_index} / {run.malformed_count}</span></div>
            <div><small>收口</small><span>{run.finished_at?time(run.finished_at):"未收口"}{run.reason?` · ${run.reason}`:""}</span></div>
          </div>
        )}
        <div className="ds-inline-actions scan-start-actions">
          <label className="ds-note">操作者 <input aria-label="操作者" value={actor} onChange={e=>setActor(e.target.value)}/></label>
          {!active?<Button variant="primary" size="sm" disabled={busy} onClick={()=>act({action:"start"},"已发起全量扫描；等待配对扩展领取。")}>发起全量扫描</Button>:
          <Button variant="danger" size="sm" disabled={busy} onClick={()=>act({action:"cancel",run_id:run?.id},"已取消本轮扫描。")}>取消本轮扫描</Button>}
        </div>
        <p className="ds-note">fail-closed：回关待核、已回关、白名单/宽限账号都不会进入取关批；扫描总数与 X 页面数对不上时整轮不可排批。</p>
        {data?.protection_check==="unavailable_fail_closed"&&<p className="ds-note ds-note--danger" role="alert">原夜审白名单/宽限当前不可核，排批闸已关闭。</p>}
      </Panel>

      <Panel
        title="不回关清单"
        flush
        meta={data?<Badge>{data.pagination.total} 条</Badge>:undefined}
        actions={<Segmented label="回关状态" value={filter} onChange={setFilter} options={[
          {value:"all",label:"全部"},{value:"no",label:"未回关"},{value:"yes",label:"已回关"},{value:"unknown",label:"待核"},
        ]}/>}
      >
        <DataTable
          label="不回关清单"
          data={entries}
          rowKey={r=>String(r.id)}
          resetKey={filter+"|"+(run?.id||0)+"|"+revision}
          cols={[
            {key:"position",label:"序号",weight:2},
            {key:"screen_name",label:"账号 / UID",weight:5},
            {key:"followback",label:"回关判定",weight:3},
            {key:"protection",label:"保护",weight:4},
            {key:"unfollow",label:"取关状态",weight:4},
            {key:"entry",label:"证据",weight:2},
          ]}
          cell={(r,c)=>{
            if(c.key==="position")return "#"+r.position;
            if(c.key==="screen_name")return <span>@{r.screen_name||"未知"}<br/><small className="ds-note">{r.uid}</small></span>;
            if(c.key==="followback")return <Badge tone={r.followback==="no"?"warning":r.followback==="yes"?"success":"neutral"}>{followbackName[r.followback]||r.followback}</Badge>;
            if(c.key==="protection")return r.protection?<Badge tone="warning">保护中</Badge>:<span className="ds-note">—</span>;
            if(c.key==="unfollow")return r.unfollow?<span>{stateBadge(r.unfollow.state)}<br/><small className="ds-note">#{r.unfollow.task}{r.batch_id?` · 批 ${r.batch_id}`:""}</small></span>:<span className="ds-note">未排队</span>;
            return <Button variant="link" size="sm" onClick={()=>pick(r)}>查看 ›</Button>;
          }}
          emptyText={read.error||(read.data?"当前筛选没有扫描条目":"正在读取扫描台账…")}
        />
      </Panel>

      <Panel title="分批取关保护闸">
        <div className="ds-stack">
          <p className="ds-note">第一批最多 20 个；首批全部脱离在办/未知且至少一个 confirmed 后，必须由人工销记核验，之后才允许放量。只有「关系清理」中人工确认/修正并批准、且未加白名单或排除的账号会入批；每次执行仍会走既有取关 pacing、现场 UID/文档/未回关复核与 readback。</p>
          <div className="ds-inline-actions">
            <label className="ds-note">本批数量 <input aria-label="本批数量" inputMode="numeric" className="scan-limit-input" value={limit} onChange={e=>setLimit(e.target.value)}/></label>
            <Button variant="primary" size="sm" disabled={busy||!canEnqueue} onClick={()=>act({action:"enqueue_batch",run_id:run?.id,limit:requested},"已按保护闸生成取关批。")}>生成取关批</Button>
            {firstBatch&&!firstBatch.verified_at&&<Button size="sm" disabled={busy} onClick={()=>act({action:"verify_batch",batch_id:firstBatch.id,note:"首批已抽查，未见错取"},"已销记首批核验，后续可放量。")}>销记首批核验</Button>}
          </div>
          {!canEnqueue&&<p className="ds-note">当前不可排批：需要一轮 complete、计数匹配且白名单可核的扫描。</p>}
          {data?.batches?.length?(
            <DataTable
              label="取关批次"
              data={data.batches}
              rowKey={b=>String(b.id)}
              resetKey={"batches|"+revision}
              cols={[
                {key:"id",label:"批次",weight:2},
                {key:"created_at",label:"创建",weight:4},
                {key:"states",label:"队列状态",weight:6},
                {key:"verified",label:"核验",weight:5},
              ]}
              cell={(b,c)=>{
                if(c.key==="id")return `#${b.id} / 限 ${b.requested_limit}`;
                if(c.key==="created_at")return time(b.created_at);
                if(c.key==="states")return Object.entries(b.queue_states||{}).map(([k,v])=>`${stateName[k]||k}:${v}`).join(" · ")||"—";
                return b.verified_at?<Badge tone="success">{b.verified_by||"已核验"} · {time(b.verified_at)}</Badge>:<Badge tone="warning">未销记</Badge>;
              }}
              emptyText="尚无批次"
            />
          ):<EmptyState text="尚无取关批次。"/>}
        </div>
      </Panel>

      {error&&<p className="ds-note ds-note--danger" role="alert">{error}</p>}
      {message&&<p className="ds-note ds-note--success" role="status">{message}</p>}
      {picked&&(
        <Sheet title={`扫描证据 @${picked.screen_name||picked.uid}`} close={()=>pick(undefined)}>
          <div className="ds-stack">
            <p><Badge>{followbackName[picked.followback]||picked.followback}</Badge> UID {picked.uid} · 扫描于 {time(picked.scanned_at)}</p>
            {picked.protection&&<p className="ds-note">保护：{picked.protection.explanation}</p>}
            {picked.unfollow?.task&&<p><LinkAction href={"?view=work&task="+picked.unfollow.task} variant="link" size="sm">打开取关原单 #{picked.unfollow.task} ›</LinkAction></p>}
            <pre className="scan-evidence">{JSON.stringify(picked.evidence,null,2)}</pre>
          </div>
        </Sheet>
      )}
    </div>
  );
}
