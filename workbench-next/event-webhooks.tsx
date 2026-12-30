import React,{useState} from "react";
import {bjTime,useRead} from "./controls";
import {Badge,Button,KeyValueRow,Panel} from "./primitives";

type CatalogItem={event:string;label:string;pull_hint:string};
type Subscription={
  id:string;
  name:string;
  configured?:boolean;
  delivery_type?:"http"|"orca_cli";
  target?:string;
  orca_target?:string|null;
  enabled?:boolean;
  events?:string[];
  debounce_seconds?:number;
  channel?:string|null;
  recipient?:string|null;
  created_at?:string;
  updated_at?:string;
};
type SubscriptionList={
  event_catalog?:CatalogItem[];
  subscriptions?:Subscription[];
  default_debounce_seconds?:number;
  debounce_range?:[number,number];
};
type Delivery={
  id:string;
  subscription_name:string;
  event:string;
  day:string;
  status:string;
  attempts:number;
  count:number;
  first_at?:string;
  latest_at?:string;
  attempted_at?:string|null;
  http_status?:number|null;
  last_status?:number|null;
  delivery_type?:"http"|"orca_cli";
  error?:string|null;
};
type LegacyConfig={
  enabled?:boolean;
  assigned_timeout_minutes?:number;
  assigned_timeout_range?:[number,number];
  updated_at?:string;
};

async function readError(r:Response){
  const body=await r.json().catch(()=>null);
  throw Error(body?.error||"接口返回 "+r.status);
}

function eventLabel(catalog:CatalogItem[],event:string){
  return catalog.find(x=>x.event===event)?.label||event;
}

function statusTone(status:string){
  if(status==="delivered")return "success" as const;
  if(status==="pending"||status==="retry"||status==="sending")return "warning" as const;
  if(status==="disabled")return "neutral" as const;
  return "danger" as const;
}

function SubscriptionEditor({
  catalog,
  subscription,
  defaults,
  busy,
  onSubmit,
  onPing,
  onDelete,
}:{
  catalog:CatalogItem[];
  subscription?:Subscription;
  defaults?:SubscriptionList;
  busy:boolean;
  onSubmit:(body:Record<string,unknown>,create:boolean)=>Promise<void>;
  onPing?:(id:string)=>Promise<void>;
  onDelete?:(id:string)=>Promise<void>;
}){
  const editing=!!subscription;
  const originalDeliveryType=subscription?.delivery_type||"http";
  const [deliveryType,setDeliveryType]=useState<"http"|"orca_cli">(originalDeliveryType);
  const [min,max]=defaults?.debounce_range||[0,300];
  const allEvents=subscription?.events?.includes("*")||false;
  const selected=new Set(subscription?.events||[]);
  const submit=async(e:React.FormEvent<HTMLFormElement>)=>{
    e.preventDefault();
    const form=new FormData(e.currentTarget);
    const picked=form.getAll("events").map(String);
    const events=picked.includes("*")?["*"]:picked;
    const body:Record<string,unknown>={
      name:String(form.get("name")||""),
      delivery_type:deliveryType,
      enabled:form.get("enabled")==="on",
      events,
      debounce_seconds:Number(form.get("debounce_seconds")||0),
      channel:String(form.get("channel")||""),
      recipient:String(form.get("recipient")||""),
    };
    if(deliveryType==="orca_cli"){
      body.orca_target=String(form.get("orca_target")||"").trim();
    }else{
      const url=String(form.get("url")||"").trim();
      if(url)body.url=url;
    }
    await onSubmit(body,!editing);
  };
  return (
    <form key={subscription?.updated_at||"new"} onSubmit={submit}>
      <fieldset disabled={busy}>
        <table className="tbl data-table rel-param-table" aria-label={editing?"编辑 Webhook 订阅":"新建 Webhook 订阅"}>
          <tbody>
            <tr>
              <th scope="row">名称</th>
              <td><input name="name" defaultValue={subscription?.name||""} maxLength={80} required placeholder="例如：COO 哈基米-采集与终审"/></td>
            </tr>
            <tr>
              <th scope="row">投递方式</th>
              <td>
                <div className="ds-inline-actions">
                  <label><input type="radio" name="delivery_type" value="http" checked={deliveryType==="http"} onChange={()=>setDeliveryType("http")}/> HTTP Webhook</label>
                  <label><input type="radio" name="delivery_type" value="orca_cli" checked={deliveryType==="orca_cli"} onChange={()=>setDeliveryType("orca_cli")}/> 本机 Orca CLI</label>
                </div>
              </td>
            </tr>
            {deliveryType==="http"?(
            <tr>
              <th scope="row">Webhook 地址{subscription?.configured?`（已配置：${subscription.target||"本机"}）`:""}</th>
              <td>
                <input
                  type="password"
                  name="url"
                  autoComplete="off"
                  required={!editing||originalDeliveryType!=="http"}
                  placeholder={editing&&originalDeliveryType==="http"?"留空保持原地址；粘贴新地址即轮换":"粘贴 Orca 或通用 Agent Webhook 地址"}
                />
              </td>
            </tr>
            ):(
            <tr>
              <th scope="row">Orca 目标</th>
              <td>
                <input
                  name="orca_target"
                  defaultValue={subscription?.orca_target||""}
                  maxLength={80}
                  required
                  placeholder="bot:CEO SWE / automation:<uuid> / session:<orca_session_id>"
                />
              </td>
            </tr>
            )}
            <tr>
              <th scope="row">订阅事件</th>
              <td>
                <div className="ds-inline-actions">
                  <label><input type="checkbox" name="events" value="*" defaultChecked={allEvents}/> 全部事件</label>
                  {catalog.map(item=>(
                    <label key={item.event} title={item.pull_hint}>
                      <input type="checkbox" name="events" value={item.event} defaultChecked={allEvents||selected.has(item.event)}/> {item.label}
                    </label>
                  ))}
                </div>
              </td>
            </tr>
            <tr>
              <th scope="row">合并窗口（{min}–{max} 秒）</th>
              <td><input type="number" name="debounce_seconds" min={min} max={max} defaultValue={subscription?.debounce_seconds??defaults?.default_debounce_seconds??20} required/></td>
            </tr>
            <tr>
              <th scope="row">轻量过滤</th>
              <td>
                <div className="ds-inline-actions">
                  <input name="channel" defaultValue={subscription?.channel||""} maxLength={80} placeholder="channel（可空）"/>
                  <input name="recipient" defaultValue={subscription?.recipient||""} maxLength={80} placeholder="recipient（可空）"/>
                </div>
              </td>
            </tr>
            <tr>
              <th scope="row">启用状态</th>
              <td><label><input type="checkbox" name="enabled" defaultChecked={subscription?.enabled!==false}/> 启用这条订阅</label></td>
            </tr>
          </tbody>
        </table>
        <div className="ds-inline-actions">
          <Button variant="primary" size="sm" type="submit" disabled={busy}>{editing?"保存订阅":"创建订阅"}</Button>
          {editing&&onPing&&<Button size="sm" disabled={busy} onClick={()=>void onPing(subscription.id)}>{deliveryType==="orca_cli"?"只读连通校验":"发送测试 Ping"}</Button>}
          {editing&&onDelete&&<Button variant="danger" size="sm" disabled={busy} onClick={()=>void onDelete(subscription.id)}>删除订阅</Button>}
        </div>
      </fieldset>
    </form>
  );
}

function LegacyTimeoutCard({reloadTick}:{reloadTick:number}){
  const [tick,reload]=useState(0);
  const [busy,setBusy]=useState(false);
  const [note,setNote]=useState("");
  const {data,error}=useRead<LegacyConfig>("/api/writing-handoff/notification-config",tick);
  const [min,max]=data?.assigned_timeout_range||[1,480];
  async function save(e:React.FormEvent<HTMLFormElement>){
    e.preventDefault();
    const form=new FormData(e.currentTarget);
    setBusy(true);setNote("");
    try{
      const r=await fetch("/api/writing-handoff/notification-config",{
        method:"PUT",
        headers:{"Content-Type":"application/json"},
        body:JSON.stringify({
          enabled:form.get("legacy_enabled")==="on",
          assigned_timeout_minutes:Number(form.get("assigned_timeout_minutes")),
          webhooks:{},
        }),
      });
      if(!r.ok)await readError(r);
      setNote("已保存兼容配置；既有角色 Webhook 已同步为停用状态的迁移订阅，可在上方检查后启用。");
      reload(k=>k+1);
    }catch(e:unknown){
      setNote(e instanceof Error?e.message:"保存失败");
    }finally{
      setBusy(false);
    }
  }
  return (
    <Panel title="写作交接兼容配置" meta={<Badge tone="info">看板高亮保留</Badge>}>
      <p className="ds-note">
        旧固定角色 Webhook 继续由兼容接口保管，并会镜像为上方停用的迁移订阅，避免切换期双发。这里的「已分配未领取」阈值仍控制看板 30 分钟高亮，也是 `writing.assignment_overdue` 事件的判定阈值。
      </p>
      {data?(
        <form key={`${data.updated_at||"legacy"}-${tick}-${reloadTick}`} onSubmit={save}>
          <fieldset disabled={busy}>
            <KeyValueRow title={`待领取高亮阈值（${min}–${max} 分钟）`} hint="默认 30 分钟；保存只更新兼容开关与阈值，不清空既有角色 Webhook。">
              <input type="number" name="assigned_timeout_minutes" min={min} max={max} defaultValue={data.assigned_timeout_minutes||30} required/>
            </KeyValueRow>
            <KeyValueRow title="旧写作交接推送" hint="新订阅建议直接使用上方事件 Webhook；迁移订阅启用前请关闭旧推送或删除对应旧角色地址，避免重复唤醒。">
              <label><input type="checkbox" name="legacy_enabled" defaultChecked={data.enabled===true}/> 启用旧推送</label>
            </KeyValueRow>
            <div className="ds-inline-actions"><Button variant="primary" size="sm" type="submit" disabled={busy}>保存兼容配置</Button></div>
          </fieldset>
        </form>
      ):<p className="ds-note">正在读取兼容配置…</p>}
      {(error||note)&&<p className={error?"ds-note ds-note--danger":"ds-note ds-note--success"} role="status">{note||error}</p>}
    </Panel>
  );
}

export function EventWebhooksCard(){
  const [tick,reload]=useState(0);
  const [busy,setBusy]=useState(false);
  const [note,setNote]=useState("");
  const [showCreate,setShowCreate]=useState(false);
  const {data,error}=useRead<SubscriptionList>("/api/webhooks/subscriptions",tick);
  const deliveriesRead=useRead<{deliveries?:Delivery[]}>("/api/webhooks/deliveries?limit=30",tick);
  const catalog=data?.event_catalog||[];
  const subscriptions=data?.subscriptions||[];
  const deliveries=deliveriesRead.data?.deliveries||[];

  async function request(path:string,method:string,body?:unknown){
    const r=await fetch(path,{
      method,
      headers:body===undefined?undefined:{"Content-Type":"application/json"},
      body:body===undefined?undefined:JSON.stringify(body),
    });
    if(!r.ok)await readError(r);
    return r.json().catch(()=>({}));
  }
  async function run(action:()=>Promise<unknown>,ok:string){
    setBusy(true);setNote("");
    try{
      await action();
      setNote(ok);
      reload(k=>k+1);
    }catch(e:unknown){
      setNote(e instanceof Error?e.message:"操作失败");
    }finally{
      setBusy(false);
    }
  }
  const save=(body:Record<string,unknown>,create:boolean,id?:string)=>run(
    ()=>request(create?"/api/webhooks/subscriptions":`/api/webhooks/subscriptions/${id}`,create?"POST":"PUT",body),
    create?"已创建订阅。":"已保存订阅。"
  );
  const ping=(id:string)=>run(
    async()=>{
      const result=await request(`/api/webhooks/subscriptions/${id}/ping`,"POST");
      const delivery=result?.delivery;
      if(delivery?.status==="delivered")return;
      if(delivery?.error)throw Error(delivery.error);
    },
    "测试 Ping 已送达。"
  );
  const remove=(id:string)=>run(async()=>{
    if(!window.confirm("确定删除这条 Webhook 订阅？删除后不会再向该地址投递事件。"))return;
    await request(`/api/webhooks/subscriptions/${id}`,"DELETE");
  },"已删除订阅。");

  return (
    <>
      <Panel
        title="事件 Webhook 订阅"
        meta={<Badge tone={subscriptions.some(x=>x.enabled)?"success":"neutral"} dot>{subscriptions.length} 条订阅</Badge>}
        actions={<Button variant="primary" size="sm" onClick={()=>setShowCreate(v=>!v)}>{showCreate?"收起新建":"新建订阅"}</Button>}
      >
        <p className="ds-note">
          Webhook 只是门铃：下游收到轻量事件后按 `pull_hint` 拉取权威 API。本机团队首选「本机 Orca CLI」，无需粘贴密钥 URL；HTTP 完整地址等同密码，保存后页面与 API 只回显主机，`http://` 仅允许本机回环地址，远端必须使用 `https://`。Orca CLI 的默认 Ping 只做只读连通校验，不向 Bot 发测试消息。
        </p>
        <details className="ds-details">
          <summary>标准事件目录（{catalog.length} 类）</summary>
          <table className="tbl data-table">
            <thead><tr><th>事件</th><th>含义</th><th>建议拉取</th></tr></thead>
            <tbody>
              {catalog.map(item=>(
                <tr key={item.event}>
                  <td><code>{item.event}</code></td>
                  <td>{item.label}</td>
                  <td><code>{item.pull_hint}</code></td>
                </tr>
              ))}
            </tbody>
          </table>
        </details>
        {showCreate&&(
          <Panel title="新建订阅" className="ds-panel--nested">
            <SubscriptionEditor catalog={catalog} defaults={data} busy={busy} onSubmit={body=>save(body,true)}/>
          </Panel>
        )}
        {error&&<p className="ds-note ds-note--danger">{error}</p>}
        {!error&&!data&&<p className="ds-note">正在读取订阅…</p>}
        {data&&subscriptions.length===0&&<p className="ds-note">还没有订阅。本机团队可直接新建 Orca CLI 订阅；外部系统先准备 HTTP 接收地址。</p>}
        {subscriptions.map(subscription=>(
          <details className="ds-details" key={subscription.id}>
            <summary>
              <Badge tone={subscription.enabled?"success":"neutral"} dot>{subscription.enabled?"启用":"停用"}</Badge>{" "}
              {subscription.name} · {subscription.target||"未配置"} · {subscription.events?.includes("*")?"全部事件":subscription.events?.map(e=>eventLabel(catalog,e)).join("、")}
            </summary>
            <SubscriptionEditor
              catalog={catalog}
              defaults={data}
              subscription={subscription}
              busy={busy}
              onSubmit={body=>save(body,false,subscription.id)}
              onPing={ping}
              onDelete={remove}
            />
          </details>
        ))}
        {note&&<p className={note.includes("失败")||note.includes("无效")?"ds-note ds-note--danger":"ds-note ds-note--success"} role="status">{note}</p>}
      </Panel>

      <Panel title="最近投递" meta={<Badge tone="info">最多 30 条</Badge>}>
        {deliveries.length===0?<p className="ds-note">暂无投递记录。创建订阅后可点击「发送测试 Ping」。</p>:(
          <table className="tbl data-table">
            <thead><tr><th>状态</th><th>订阅</th><th>方式</th><th>事件</th><th>业务日</th><th>合并数</th><th>尝试</th><th>状态码</th><th>最近时间</th><th>错误</th></tr></thead>
            <tbody>
              {deliveries.map(item=>(
                <tr key={item.id}>
                  <td><Badge tone={statusTone(item.status)}>{item.status}</Badge></td>
                  <td>{item.subscription_name}</td>
                  <td>{item.delivery_type==="orca_cli"?"Orca CLI":"HTTP"}</td>
                  <td><code>{item.event}</code></td>
                  <td>{item.day}</td>
                  <td>{item.count}</td>
                  <td>{item.attempts}</td>
                  <td>{item.last_status??item.http_status??"—"}</td>
                  <td>{bjTime(item.attempted_at||item.latest_at)}</td>
                  <td>{item.error?<span title={item.error}>{item.error.slice(0,80)}</span>:"—"}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </Panel>

      <LegacyTimeoutCard reloadTick={tick}/>
    </>
  );
}
