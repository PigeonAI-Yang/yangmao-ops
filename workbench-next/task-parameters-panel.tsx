import React,{useState} from "react";
import {useRead} from "./controls";
import {Badge,Button,EmptyState,Panel} from "./primitives";

type ParamEnvelope<P,L=Record<string,[number,number]|string>>={
  task:string;
  owner:string;
  takes_effect:string;
  defaults:P;
  limits:L;
  latest:{version:number;parameters:P;saved_at?:string;actor?:string;reason?:string};
};

type WriterIntakeGateParams={
  enabled:boolean;
  applies_from:string;
  min_active_items:number;
};

type IntakeCloseoutGateParams={
  enabled:boolean;
  applies_from:string;
  require_channels:boolean;
  known_channels:string[];
  allow_partial:boolean;
};

type ForumW2Params={
  request_interval_seconds:number;
  reddit_topic_limit:number;
  forum_page_limit:number;
  forum_topic_limit:number;
};

async function putTaskParams(task:string,body:Record<string,unknown>){
  const res=await fetch(`/api/task-admin/${encodeURIComponent(task)}/parameters`,{
    method:"PUT",
    headers:{"Content-Type":"application/json"},
    body:JSON.stringify(body),
  });
  if(!res.ok)throw Error((await res.json().catch(()=>null))?.error||"保存失败："+res.status);
  return res.json();
}

export function WriterIntakeGatePanel(){
  const [rev,refresh]=useState(0);
  const {data,error}=useRead<ParamEnvelope<WriterIntakeGateParams,{min_active_items:[number,number]}>>("/api/task-admin/writer_intake_gate/parameters",rev);
  const [editing,edit]=useState(false);
  const [busy,wait]=useState(false);
  const [message,say]=useState("");

  async function submit(e:React.FormEvent<HTMLFormElement>){
    e.preventDefault();if(!data||busy)return;
    const form=new FormData(e.currentTarget);
    const restore=((e.nativeEvent as SubmitEvent).submitter as HTMLButtonElement)?.value==="restore_defaults";
    if(restore&&!window.confirm("恢复写手取料硬闸的默认参数？"))return;
    const parameters:WriterIntakeGateParams={
      enabled:form.get("enabled")==="on",
      applies_from:String(form.get("applies_from")||"").trim(),
      min_active_items:Number(form.get("min_active_items")),
    };
    wait(true);say("");
    try{
      await putTaskParams("writer_intake_gate",{
        action:restore?"restore_defaults":"save",
        expected_version:data.latest.version,
        actor:String(form.get("actor")||"").trim()||"站长/工作台页面",
        reason:String(form.get("reason")||"").trim()||(restore?"恢复写手取料硬闸默认":"调整写手取料硬闸"),
        ...(!restore&&{parameters}),
      });
      edit(false);refresh(v=>v+1);say(restore?"已恢复默认并立即生效。":"已保存并立即生效。");
    }catch(err){say((err as Error).message)}finally{wait(false)}
  }

  const p=data?.latest.parameters;
  const range=data?.limits?.min_active_items||[1,40];
  return (
    <Panel
      title="写手取料硬闸"
      meta={data?<Badge tone={p?.enabled?"success":"neutral"} dot>版本 {data.latest.version} · {p?.enabled?"已启用":"已关闭"}</Badge>:undefined}
      actions={data&&!editing?<Button size="sm" onClick={()=>{say("");edit(true)}}>编辑参数</Button>:undefined}
    >
      <p className="ds-note">每日创作清单达到最少有效选题行前，写手候选接口保持拦截，防止抢跑写出作废稿。</p>
      {error&&<p className="ds-note ds-note--danger" role="alert">{error}</p>}
      {!data&&!error&&<EmptyState text="正在读取参数…"/>}
      {data&&p&&(
        <form key={data.latest.version+"-"+rev} onSubmit={submit}>
          <fieldset disabled={busy}>
            <table className="tbl data-table rel-param-table" aria-label="写手取料硬闸">
              <thead><tr><th>参数</th><th>{editing?"修改值":"当前设置"}</th></tr></thead>
              <tbody>
                <tr><th scope="row">硬闸开关</th><td>{editing?<label><input type="checkbox" name="enabled" defaultChecked={p.enabled}/> 启用拦截</label>:(p.enabled?"已启用":"已关闭")}</td></tr>
                <tr><th scope="row">生效起始业务日</th><td>{editing?<input type="text" name="applies_from" defaultValue={p.applies_from} pattern="\d{4}-\d{2}-\d{2}" placeholder="YYYY-MM-DD" required/>:p.applies_from}</td></tr>
                <tr><th scope="row">清单最少有效行（{range[0]}–{range[1]}）</th><td>{editing?<input type="number" name="min_active_items" defaultValue={p.min_active_items} min={range[0]} max={range[1]} required/>:`${p.min_active_items} 行`}</td></tr>
              </tbody>
            </table>
            {editing&&(
              <div className="ds-stack">
                <div className="rel-audit"><label>办理人<input name="actor" required maxLength={80} defaultValue="站长"/></label><label>变更原因<input name="reason" required maxLength={400}/></label></div>
                <div className="ds-inline-actions">
                  <Button variant="primary" size="sm" type="submit">保存写手闸参数</Button>
                  <Button size="sm" onClick={()=>{edit(false);say("");refresh(v=>v+1)}}>取消</Button>
                  <Button variant="link" size="sm" type="submit" value="restore_defaults">恢复默认</Button>
                </div>
              </div>
            )}
          </fieldset>
        </form>
      )}
      {message&&<p className="ds-note ds-note--success" role="status">{message}</p>}
    </Panel>
  );
}

export function IntakeCloseoutGatePanel(){
  const [rev,refresh]=useState(0);
  const {data,error}=useRead<ParamEnvelope<IntakeCloseoutGateParams>>("/api/task-admin/intake_closeout_gate/parameters",rev);
  const [editing,edit]=useState(false);
  const [busy,wait]=useState(false);
  const [message,say]=useState("");

  async function submit(e:React.FormEvent<HTMLFormElement>){
    e.preventDefault();if(!data||busy)return;
    const form=new FormData(e.currentTarget);
    const restore=((e.nativeEvent as SubmitEvent).submitter as HTMLButtonElement)?.value==="restore_defaults";
    if(restore&&!window.confirm("恢复采集收口硬闸的默认参数？"))return;
    const rawChannels=String(form.get("known_channels")||"");
    const known_channels=rawChannels.split(/[\n,，]/).map(s=>s.trim()).filter(Boolean);
    const parameters:IntakeCloseoutGateParams={
      enabled:form.get("enabled")==="on",
      applies_from:String(form.get("applies_from")||"").trim(),
      require_channels:form.get("require_channels")==="on",
      allow_partial:form.get("allow_partial")==="on",
      known_channels,
    };
    wait(true);say("");
    try{
      await putTaskParams("intake_closeout_gate",{
        action:restore?"restore_defaults":"save",
        expected_version:data.latest.version,
        actor:String(form.get("actor")||"").trim()||"站长/工作台页面",
        reason:String(form.get("reason")||"").trim()||(restore?"恢复采集收口硬闸默认":"调整采集收口硬闸"),
        ...(!restore&&{parameters}),
      });
      edit(false);refresh(v=>v+1);say(restore?"已恢复默认并立即生效。":"已保存并立即生效。");
    }catch(err){say((err as Error).message)}finally{wait(false)}
  }

  const p=data?.latest.parameters;
  return (
    <Panel
      title="采集收口硬闸"
      meta={data?<Badge tone={p?.enabled?"success":"neutral"} dot>版本 {data.latest.version} · {p?.enabled?"已启用":"已关闭"}</Badge>:undefined}
      actions={data&&!editing?<Button size="sm" onClick={()=>{say("");edit(true)}}>编辑参数</Button>:undefined}
    >
      <p className="ds-note">当日采集在工作台确认收口前，禁止写入当日创作清单。</p>
      {error&&<p className="ds-note ds-note--danger" role="alert">{error}</p>}
      {!data&&!error&&<EmptyState text="正在读取参数…"/>}
      {data&&p&&(
        <form key={data.latest.version+"-"+rev} onSubmit={submit}>
          <fieldset disabled={busy}>
            <table className="tbl data-table rel-param-table" aria-label="采集收口硬闸">
              <thead><tr><th>参数</th><th>{editing?"修改值":"当前设置"}</th></tr></thead>
              <tbody>
                <tr><th scope="row">硬闸开关</th><td>{editing?<label><input type="checkbox" name="enabled" defaultChecked={p.enabled}/> 启用拦截</label>:(p.enabled?"已启用":"已关闭")}</td></tr>
                <tr><th scope="row">生效起始业务日</th><td>{editing?<input type="text" name="applies_from" defaultValue={p.applies_from} pattern="\d{4}-\d{2}-\d{2}" placeholder="YYYY-MM-DD" required/>:p.applies_from}</td></tr>
                <tr><th scope="row">收口须申报通道</th><td>{editing?<label><input type="checkbox" name="require_channels" defaultChecked={p.require_channels}/> 必须申报通道清单</label>:(p.require_channels?"必须申报":"不强制")}</td></tr>
                <tr><th scope="row">允许部分收据收口</th><td>{editing?<label><input type="checkbox" name="allow_partial" defaultChecked={p.allow_partial}/> 允许 partial 通道收口</label>:(p.allow_partial?"允许":"禁止")}</td></tr>
                <tr><th scope="row">已冻结已知通道</th><td>{editing?<input type="text" name="known_channels" defaultValue={(p.known_channels||[]).join(", ")} placeholder="逗号分隔；留空表示不限制"/>:(p.known_channels?.length?p.known_channels.join("、"):"不限制（空数组）")}</td></tr>
              </tbody>
            </table>
            {editing&&(
              <div className="ds-stack">
                <div className="rel-audit"><label>办理人<input name="actor" required maxLength={80} defaultValue="站长"/></label><label>变更原因<input name="reason" required maxLength={400}/></label></div>
                <div className="ds-inline-actions">
                  <Button variant="primary" size="sm" type="submit">保存收口闸参数</Button>
                  <Button size="sm" onClick={()=>{edit(false);say("");refresh(v=>v+1)}}>取消</Button>
                  <Button variant="link" size="sm" type="submit" value="restore_defaults">恢复默认</Button>
                </div>
              </div>
            )}
          </fieldset>
        </form>
      )}
      {message&&<p className="ds-note ds-note--success" role="status">{message}</p>}
    </Panel>
  );
}

const forumW2Rows:readonly [keyof ForumW2Params,string,string][]=[
  ["request_interval_seconds","请求最小间隔","秒"],
  ["reddit_topic_limit","Reddit 话题上限","条"],
  ["forum_page_limit","论坛页数上限","页"],
  ["forum_topic_limit","论坛帖子上限","条"],
];

export function ForumW2ParametersPanel(){
  const [rev,refresh]=useState(0);
  const {data,error}=useRead<ParamEnvelope<ForumW2Params,Record<keyof ForumW2Params,[number,number]>>>("/api/task-admin/morning_forum_w2/parameters",rev);
  const [editing,edit]=useState(false);
  const [busy,wait]=useState(false);
  const [message,say]=useState("");

  async function submit(e:React.FormEvent<HTMLFormElement>){
    e.preventDefault();if(!data||busy)return;
    const form=new FormData(e.currentTarget);
    const restore=((e.nativeEvent as SubmitEvent).submitter as HTMLButtonElement)?.value==="restore_defaults";
    if(restore&&!window.confirm("恢复晨采 W2 论坛采集参数的默认值？"))return;
    const parameters:ForumW2Params={
      request_interval_seconds:Number(form.get("request_interval_seconds")),
      reddit_topic_limit:Number(form.get("reddit_topic_limit")),
      forum_page_limit:Number(form.get("forum_page_limit")),
      forum_topic_limit:Number(form.get("forum_topic_limit")),
    };
    wait(true);say("");
    try{
      await putTaskParams("morning_forum_w2",{
        action:restore?"restore_defaults":"save",
        expected_version:data.latest.version,
        actor:String(form.get("actor")||"").trim()||"站长/工作台页面",
        reason:String(form.get("reason")||"").trim()||(restore?"恢复晨采 W2 默认参数":"调整晨采 W2 参数"),
        ...(!restore&&{parameters}),
      });
      edit(false);refresh(v=>v+1);say(restore?"已恢复默认，下一未冻结班次生效。":"已保存，下一未冻结班次生效。");
    }catch(err){say((err as Error).message)}finally{wait(false)}
  }

  const p=data?.latest.parameters;
  return (
    <Panel
      title="晨采 W2 论坛采集参数"
      meta={data?<Badge>版本 {data.latest.version}</Badge>:undefined}
      actions={data&&!editing?<Button size="sm" onClick={()=>{say("");edit(true)}}>编辑参数</Button>:undefined}
    >
      {error&&<p className="ds-note ds-note--danger" role="alert">{error}</p>}
      {!data&&!error&&<EmptyState text="正在读取参数…"/>}
      {data&&p&&(
        <form key={data.latest.version+"-"+rev} onSubmit={submit}>
          <fieldset disabled={busy}>
            <table className="tbl data-table rel-param-table" aria-label="晨采 W2 参数">
              <thead><tr><th>参数</th><th>{editing?"修改值":"当前设置"}</th></tr></thead>
              <tbody>
                {forumW2Rows.map(([key,label,unit])=>{
                  const range=data.limits[key];
                  return (
                    <tr key={key}>
                      <th scope="row">{label}{range?`（${range[0]}–${range[1]}）`:""}</th>
                      <td>{editing?<input type="number" name={key} defaultValue={p[key]} min={range?.[0]} max={range?.[1]} required/>:`${p[key]} ${unit}`}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
            {editing&&(
              <div className="ds-stack">
                <div className="rel-audit"><label>办理人<input name="actor" required maxLength={80} defaultValue="站长"/></label><label>变更原因<input name="reason" required maxLength={400}/></label></div>
                <div className="ds-inline-actions">
                  <Button variant="primary" size="sm" type="submit">保存 W2 参数</Button>
                  <Button size="sm" onClick={()=>{edit(false);say("");refresh(v=>v+1)}}>取消</Button>
                  <Button variant="link" size="sm" type="submit" value="restore_defaults">恢复默认</Button>
                </div>
              </div>
            )}
          </fieldset>
        </form>
      )}
      {message&&<p className="ds-note ds-note--success" role="status">{message}</p>}
    </Panel>
  );
}

export function TaskParametersPanels(){
  return (
    <div className="ds-stack">
      <WriterIntakeGatePanel/>
      <IntakeCloseoutGatePanel/>
      <ForumW2ParametersPanel/>
    </div>
  );
}
