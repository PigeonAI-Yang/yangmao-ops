import React,{useState} from "react";
import {useRead} from "./controls";
import {Badge,Button,KeyValueRow,Panel} from "./primitives";

type WebhookPublic={configured?:boolean;target?:string};
type PushError={notification_id:string;recipient:string;attempts:number;attempted_at?:string|null;error?:string|null};
type HandoffNotificationConfig={
  enabled?:boolean;
  assigned_timeout_minutes?:number;
  assigned_timeout_range?:[number,number];
  webhooks?:Record<string,WebhookPublic>;
  updated_at?:string;
  stats?:{
    statuses?:Record<string,number>;
    recent_errors?:PushError[];
  };
};

const roles=["校对","哈基米","CEO","写手"] as const;

export function HandoffNotificationsCard(){
  const [tick,reload]=useState(0);
  const [busy,setBusy]=useState(false);
  const [note,setNote]=useState("");
  const {data,error}=useRead<HandoffNotificationConfig>("/api/writing-handoff/notification-config",tick);
  const statuses=data?.stats?.statuses||{};
  const recentErrors=data?.stats?.recent_errors||[];
  const pending=statuses.pending||0;
  const [minMinutes,maxMinutes]=data?.assigned_timeout_range||[1,480];

  async function save(e:React.FormEvent<HTMLFormElement>){
    e.preventDefault();
    if(!data)return;
    const form=new FormData(e.currentTarget);
    const webhooks:Record<string,string|null>={};
    for(const role of roles){
      const clear=form.get(`clear-${role}`)==="on";
      const url=String(form.get(`url-${role}`)||"").trim();
      if(clear)webhooks[role]=null;
      else if(url)webhooks[role]=url;
    }
    const body={
      enabled:form.get("enabled")==="on",
      assigned_timeout_minutes:Number(form.get("assigned_timeout_minutes")),
      webhooks,
    };
    setBusy(true);setNote("");
    try{
      const r=await fetch("/api/writing-handoff/notification-config",{
        method:"PUT",
        headers:{"Content-Type":"application/json"},
        body:JSON.stringify(body),
      });
      if(!r.ok)throw Error((await r.json().catch(()=>null))?.error||"接口返回 "+r.status);
      const result=await r.json();
      setNote(result.requeued?`已保存，并重新排队 ${result.requeued} 条待唤醒通知。`:"已保存交接通知配置。");
      reload(k=>k+1);
    }catch(e:unknown){
      setNote(e instanceof Error?e.message:"保存失败");
    }finally{
      setBusy(false);
    }
  }

  return (
    <Panel
      title="写作交接唤醒与未领取高亮"
      meta={
        <Badge tone={data?.enabled?"success":"neutral"} dot>
          {!data?"读取中…":data.enabled?"Webhook 已启用":"Webhook 已关闭"}
        </Badge>
      }
    >
      <p className="ds-note">
        新落库的写作交接通知会推给对应角色在 Orca 自动化卡里复制的 Webhook 地址。完整地址等同密码：保存后只显示主机，不在页面或 API 回显；输入框留空表示保持原地址不变。
      </p>
      {data?(
        <form key={data.updated_at||tick} onSubmit={save}>
          <fieldset disabled={busy}>
            <KeyValueRow
              title="唤醒推送"
              hint="关闭时新通知仍会落库并标记为未推送；重新开启并保存后可把部署后未配置或已停用的通知重新排队。"
            >
              <label className="ds-inline-actions"><input type="checkbox" name="enabled" defaultChecked={data.enabled===true}/> 启用 Webhook 推送</label>
            </KeyValueRow>
            <table className="tbl data-table rel-param-table" aria-label="交接通知配置">
              <tbody>
                <tr>
                  <th scope="row">待领取高亮阈值（{minMinutes}–{maxMinutes} 分钟）</th>
                  <td><input type="number" name="assigned_timeout_minutes" defaultValue={data.assigned_timeout_minutes} min={minMinutes} max={maxMinutes} required/></td>
                </tr>
                {roles.map(role=>{
                  const hook=data.webhooks?.[role];
                  return (
                    <tr key={role}>
                      <th scope="row">{role} Webhook{hook?.configured?`（已配置：${hook.target||"本机"}）`:"（未配置）"}</th>
                      <td colSpan={hook?.configured?1:2}>
                        <input
                          type="password"
                          name={`url-${role}`}
                          placeholder={hook?.configured?"留空保持原地址；粘贴新地址即轮换":"粘贴 Orca Webhook 地址"}
                          autoComplete="off"
                        />
                      </td>
                      {hook?.configured&&<td><label><input type="checkbox" name={`clear-${role}`}/> 清除</label></td>}
                    </tr>
                  );
                })}
              </tbody>
            </table>
            <div className="ds-inline-actions">
              <Button variant="primary" size="sm" type="submit" disabled={busy}>保存交接通知配置</Button>
            </div>
          </fieldset>
        </form>
      ):<p className="ds-note">正在读取交接通知配置…</p>}

      <div className="ds-inline-actions" aria-label="通知推送状态">
        <Badge tone={pending?"warning":"success"}>待推 {pending}</Badge>
        <Badge tone="success">已送达 {statuses.delivered||0}</Badge>
        <Badge>未配置 {statuses.unconfigured||0}</Badge>
        <Badge>已停用 {statuses.disabled||0}</Badge>
        <Badge>历史静默 {statuses.historical||0}</Badge>
      </div>
      {recentErrors.length>0&&(
        <details className="ds-details">
          <summary>最近推送失败（{recentErrors.length} 条）</summary>
          <ul>
            {recentErrors.map(item=>(
              <li key={item.notification_id}>
                {item.notification_id} · {item.recipient} · 已试 {item.attempts} 次
                {item.error?` · ${item.error}`:""}
              </li>
            ))}
          </ul>
        </details>
      )}
      {(error||note)&&<p className={error?"ds-note ds-note--danger":"ds-note ds-note--success"} role="status">{note||error}</p>}
    </Panel>
  );
}
