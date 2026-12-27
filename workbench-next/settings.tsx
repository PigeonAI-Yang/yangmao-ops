import React,{useState} from "react";
import {BrowserRouting,ScreenshotPanel,type BrowserRoutingData} from "../ui/browser-routing";
import {Pager,Sheet,useRead} from "./controls";
import {DataTable} from "./data-table";
import type {FrameProps} from "../ui/main";
import {SystemDiagnostics} from "./system-diagnostics";
import {HandoffNotificationsCard} from "./handoff-notifications";
import {Icon} from "./icons";
import {UpdateCard} from "./update-center";
import {Badge,Button,EmptyState,KeyValueRow,LinkAction,PageHeader,Panel,Segmented} from "./primitives";

type ChromeWatchdogSettings={
  enabled?:boolean;
  poll_seconds?:number;
  restart_delay_seconds?:number;
  retry_limit?:number;
  retry_delay_seconds?:number;
  startup_timeout_seconds?:number;
  health_timeout_seconds?:number;
  status_max_age_seconds?:number;
  startup_probe_milliseconds?:number;
  scheduler_retry_limit?:number;
  scheduler_retry_minutes?:number;
  ui_refresh_seconds?:number;
};

type ChromeWatchdogData={
  available?:boolean;
  enabled?:boolean;
  state?:string;
  browser_pid?:number|null;
  checked_at?:number|null;
  detail?:string|null;
  settings?:ChromeWatchdogSettings;
};

const watchdogFields:readonly [keyof ChromeWatchdogSettings,string,number,number,string][]=[
  ["poll_seconds","巡检周期",1,60,"秒"],
  ["restart_delay_seconds","掉线重拉延迟",0,120,"秒"],
  ["retry_limit","连续重拉上限",1,20,"次"],
  ["retry_delay_seconds","失败重试冷却",1,600,"秒"],
  ["startup_timeout_seconds","启动确认超时",1,120,"秒"],
  ["health_timeout_seconds","健康探测超时",1,120,"秒"],
  ["status_max_age_seconds","心跳保鲜上限",5,600,"秒"],
  ["startup_probe_milliseconds","启动轮询间隔",100,5000,"毫秒"],
  ["ui_refresh_seconds","页面刷新间隔",1,60,"秒"],
  ["scheduler_retry_limit","托管重试上限",1,999,"次"],
  ["scheduler_retry_minutes","托管重试窗口",1,60,"分"],
];

function ChromeWatchdogCard(){
  const [tick,reload]=useState(0);
  const [busy,setBusy]=useState(false);
  const [note,setNote]=useState("");
  const {data,error}=useRead<ChromeWatchdogData>("/api/workbench-host/chrome-watchdog",tick);
  const enabled=data?.enabled===true;
  const stateTone=data?.state==="running"?"success":data?.state==="blocked"?"danger":data?.state==="starting"?"warning":"neutral";
  const stateText=data?.state==="running"?`运行中${data.browser_pid?` · PID ${data.browser_pid}`:""}`
    :data?.state==="starting"?"正在拉起受管 Chrome"
    :data?.state==="blocked"?`已阻塞${data.detail?`：${data.detail}`:""}`
    :data?.state==="disabled"?"已关闭"
    :data?.state==="waiting"?"等待守护心跳"
    :data?"状态未知":"读取中…";

  async function patch(body:Record<string,unknown>,doneMsg:string){
    setBusy(true);setNote("");
    try{
      const r=await fetch("/api/workbench-host/chrome-watchdog",{method:"PUT",headers:{"Content-Type":"application/json"},body:JSON.stringify(body)});
      if(!r.ok)throw Error((await r.json().catch(()=>null))?.error||"接口返回 "+r.status);
      await r.json();reload(k=>k+1);setNote(doneMsg);
    }catch(e:unknown){setNote(e instanceof Error?e.message:"保存失败")}finally{setBusy(false)}
  }

  async function saveParams(e:React.FormEvent<HTMLFormElement>){
    e.preventDefault();
    const form=new FormData(e.currentTarget);
    const body:Record<string,number>={};
    for(const [key] of watchdogFields)body[key]=Number(form.get(key));
    await patch(body,"保活参数已保存。");
  }

  return (
    <Panel
      title="受管 Chrome 守护保活"
      meta={<Badge tone={stateTone} dot>{stateText}</Badge>}
      actions={
        <LinkAction variant="link" size="sm" href="/browser-extension#chrome-watchdog">扩展维护详情 ›</LinkAction>
      }
    >
      <KeyValueRow
        title="后台保活开关"
        hint="由桌面托盘程序在后台静默托管受管 Chrome；关闭保活不会强关当前浏览器窗口。"
      >
        <Segmented
          label="受管 Chrome 守护开关"
          value={enabled?"on":"off"}
          disabled={busy||!data?.available}
          options={[
            {value:"on",label:"开启保活"},
            {value:"off",label:"关闭保活"},
          ]}
          onChange={v=>void patch({enabled:v==="on"},v==="on"?"已开启 Chrome 守护保活。":"已关闭 Chrome 守护保活。")}
        />
      </KeyValueRow>
      {data?.checked_at&&(
        <p className="ds-note">最近心跳 {new Date(data.checked_at*1000).toLocaleString("zh-CN",{timeZone:"Asia/Shanghai",hour12:false})}</p>
      )}
      {data?.settings&&(
        <details className="ds-details">
          <summary>高级保活参数</summary>
          <form key={tick} onSubmit={saveParams}>
            <fieldset disabled={busy}>
              <table className="tbl data-table rel-param-table" aria-label="Chrome 守护参数">
                <tbody>
                  {watchdogFields.map(([key,label,min,max,unit])=>(
                    <tr key={key}>
                      <th scope="row">{label}（{min}–{max} {unit}）</th>
                      <td><input type="number" name={key} defaultValue={data.settings?.[key] as number} min={min} max={max} required/></td>
                    </tr>
                  ))}
                </tbody>
              </table>
              <div className="ds-inline-actions">
                <Button variant="primary" size="sm" type="submit">保存保活参数</Button>
              </div>
            </fieldset>
          </form>
        </details>
      )}
      {(error||note)&&<p className={error?"ds-note ds-note--danger":"ds-note ds-note--success"} role="status">{note||error}</p>}
    </Panel>
  );
}

// 发后核验策略(站长 2026-12-06 裁决):弱核验为现行默认——数量+逐位公开媒体键+顺序 DOM 核验通过即 confirmed。
type PostverifyPolicy={policy?:string;updated_at?:string;updated_by?:string;change_events?:number;values?:string[]};

function PostverifyPolicyCard(){
  const [tick,reload]=useState(0);
  const [busy,setBusy]=useState(false);
  const [note,setNote]=useState("");
  const {data,error}=useRead<PostverifyPolicy>("/api/browser-extension/postverify-policy",tick);
  const current=data?.policy||"";

  async function save(policy:string){
    setBusy(true);setNote("");
    try{
      const r=await fetch("/api/browser-extension/postverify-policy",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({policy,actor:"站长/工作台页面"})});
      if(!r.ok)throw Error("接口返回 "+r.status);
      await r.json();reload(k=>k+1);setNote("策略已更新。");
    }catch(e:unknown){setNote(e instanceof Error?e.message:"保存失败")}finally{setBusy(false)}
  }

  return (
    <Panel
      title="X 多图发后核验策略"
      meta={
        <Badge tone={current==="weak_pass"?"success":current==="strict"?"info":"neutral"} dot>
          {current==="weak_pass"?"弱核验（现行默认）":current==="strict"?"强核验":"读取中…"}
        </Badge>
      }
    >
      <KeyValueRow
        title="核验模式"
        hint="弱核验：数量 + 逐位公开媒体键 + 顺序核验通过即证实；强核验：缺上传会话 ID 按未知进删除流程。"
      >
        <Segmented
          label="发后核验策略"
          value={current||"weak_pass"}
          disabled={busy||!data}
          options={[
            {value:"weak_pass",label:"弱核验"},
            {value:"strict",label:"强核验"},
          ]}
          onChange={v=>void save(v)}
        />
      </KeyValueRow>
      {data?.updated_at&&(
        <p className="ds-note">最近变更 {new Date(data.updated_at).toLocaleString("zh-CN",{timeZone:"Asia/Shanghai"})} · {data.updated_by} · 累计变更 {data.change_events} 次</p>
      )}
      {(error||note)&&<p className={error?"ds-note ds-note--danger":"ds-note ds-note--success"} role="status">{note||error}</p>}
    </Panel>
  );
}

const browser:Record<string,string>={chrome:"Chrome",firefox:"Firefox",edge:"Edge",auto:"跟随默认"};

const help=[
  ["写稿","先选候选或事实卡，再选渠道；常规短帖从事实卡（P 开头）写入，候选号用于已有的候选稿流程。「＋ 新稿」在同一素材下铸造独立稿号；已有空稿位时先沿用，保存首版后可再开一篇。保存产生新版本；另一窗口先保存时会提示冲突，载入新版本再核对修改。"],
  ["每日创作清单","双击题面字段（优先级/文体/分区/题目/方向/素材/载体/门禁）进入编辑；自动状态、正文、排期与证据由稿件、审核、交接、排期对象自动推导，不可手改。插队用优先级列调整，撤题保留历史版本。表格高度放不下时自动翻页，长文本格单击可展开。排期的特殊调度（插队/暂停/撤回）在「发布排期」页办理。配额判定区逐行直接填写，保存配额后生效。"],
  ["账号互动","按北京时间排班；已确认的关注记录满 24 小时后才进入到期复核，复核单和已取关回执分别记录。符合条件的原单进入取关队列。「运行状态」卡读取两个班次的最近结果，暂停与原因以服务端状态为准。运行参数的变更从下一批生效，已开始的批次沿用原参数，账号用量不会重置。"],
  ["派单与交接","从原单领取和交付，交接时选择实际保存的稿号、渠道与版本。签收针对本次交付；稿件更新后，旧交付不能代替新版审核。签发后系统自动完成后续交接与审定。"],
  ["发布排期","有实发回执的条目显示实发时刻；计划、入队、提交和证实分别记录。缺少时刻的条目单列，旧系统排期可从右上的「旧排期」打开。结果待核时先查原单。"],
  ["短帖队列","放行、入队、提交、证实是四个不同环节，分行核对；「已定时」指扩展通道队列接管后到点自动提交，人工 X 原生排期单独标注。数据每 30 秒按真实后台状态刷新，不从目标时间猜测已定时。核验不符且删除失败时禁止自动重发，先按置顶告警的链接人工处置。"],
  ["社媒总览","点击平台行可切换右侧详情。指标下拉用于选择账号或单件作品的读数；左右方向键可查看数据点。不同作品不会合并为一条趋势。"],
  ["时间线","日视图按时刻排列，周视图把同一业务日的记录放在一起。拖动滑杆可调整尺度，「适应高度」会重新适配窗口。滚轮只移动时间轴。"],
  ["浏览器路由","默认浏览器用于未单独指定的业务。配置组和独占窗口按业务分别管理；保存结果以重新读取的配置为准。"],
];

const tabs:Record<string,string>={routing:"浏览器路由",handoffs:"交接通知",appearance:"外观",recent:"最近打开",diagnostics:"系统诊断",update:"版本更新",help:"使用帮助"};

export function Settings({theme,setTheme,font,setFont,date,day,dayError}:{theme:string;setTheme:(s:string)=>void;font:string;setFont:(s:string)=>void;dayError:string} & Pick<FrameProps,"date"|"day">){
  const [tab,setTab]=useState(()=>(tabs[new URLSearchParams(location.search).get("tab")||"routing"]||tabs.routing));
  const [active,edit]=useState("");
  const [tick,reload]=useState(0);
  const [helpAt,show]=useState(0);
  const {data,error}=useRead<BrowserRoutingData>("/api/browser-routing",tick);
  const routes=data?.routes||[];
  const [recentPage,setRecent]=useState(0);
  const records=data?.desktop?.recent_open_requests||[];
  const recentCount=Math.ceil(records.length/5);
  const ri=Math.max(0,Math.min(recentPage,recentCount-1));

  function change(t:string){
    setTab(t);
    const u=new URL(location.href);
    u.searchParams.set("tab",Object.keys(tabs).find(k=>tabs[k]===t)||"routing");
    history.replaceState(null,"",u);
  }

  return (
    <div className="view" data-view="settings">
      <PageHeader
        title="设置"
        subtitle={tab}
        actions={
          <Segmented
            label="设置分类"
            value={tab}
            options={Object.values(tabs).map(t=>({value:t,label:t}))}
            onChange={change}
          />
        }
      />

      {tab==="浏览器路由"&&(
        <div className="ds-stack">
          <ChromeWatchdogCard/>
          <PostverifyPolicyCard/>
          <ScreenshotPanel/>
          <Panel title="全局默认浏览器">
            <KeyValueRow title="打开业务页面时使用" hint="所有未单独指定路由的业务均沿用此处配置。">
              <Button onClick={()=>edit("desktop")}>{browser[data?.desktop?.default||""]||"选择浏览器"} ›</Button>
            </KeyValueRow>
          </Panel>
          <Panel title="业务专用路由" flush meta={<Badge>{routes.length} 条</Badge>}>
            <DataTable
              label="业务路由"
              data={routes}
              rowKey={r=>r.lane}
              cols={[
                {key:"biz",label:"业务",weight:6},
                {key:"engine",label:"桌面浏览器",weight:4},
                {key:"mode",label:"配置模式",weight:4},
                {key:"group",label:"配置组",weight:4},
              ]}
              cell={(r,c)=>{
                if(c.key==="biz")return <Button variant="link" size="sm" onClick={()=>edit(r.lane)}><Icon name={r.lane.startsWith("x-")?"x":"data"}/>{r.label} ›</Button>;
                if(c.key==="engine")return browser[r.desktop_open?.engine||""]||r.desktop_open?.engine||"—";
                if(c.key==="mode")return <Badge>{r.configured?.strategy==="shared"?"共享":r.configured?.strategy==="normal"?"普通":r.configured?.strategy==="exclusive"||r.effective==="existing_exclusive_profile"?"独占":"未配置"}</Badge>;
                return r.configured?.group||"—";
              }}
              emptyText={error||(!data?"正在读取路由…":"没有业务路由")}
            />
          </Panel>
        </div>
      )}

      {tab==="交接通知"&&<HandoffNotificationsCard/>}

      {tab==="外观"&&(
        <Panel title="外观与阅读偏好">
          <KeyValueRow title="界面主题" hint="全站统一使用同一套语义设计令牌。">
            <Segmented
              label="主题"
              value={theme}
              options={[{value:"light",label:"浅色"},{value:"dark",label:"深色"}]}
              onChange={setTheme}
            />
          </KeyValueRow>
          <KeyValueRow title="全局字号" hint="调整标题、正文与表格元信息密度。">
            <Segmented
              label="字号"
              value={font}
              options={[{value:"small",label:"紧凑"},{value:"standard",label:"标准"},{value:"large",label:"舒展"}]}
              onChange={setFont}
            />
          </KeyValueRow>
        </Panel>
      )}

      {tab==="最近打开"&&(
        <Panel title="最近打开记录" meta={<Badge>{records.length} 条</Badge>}>
          {records.slice(ri*5,ri*5+5).map(r=>(
            <KeyValueRow
              key={r.id}
              title={routes.find(x=>x.lane===r.lane)?.label||r.lane}
              hint={new Date(r.requested_at).toLocaleString("zh-CN",{timeZone:"Asia/Shanghai"})}
            >
              <Badge>{browser[r.engine]||r.engine}</Badge>
            </KeyValueRow>
          ))}
          {!records.length&&<EmptyState text={error||(!data?"正在读取…":"没有已登记的打开记录。")}/>}
          <Pager n={ri} count={recentCount} go={setRecent} label="最近记录"/>
        </Panel>
      )}

      {tab==="版本更新"&&<UpdateCard/>}
      {tab==="系统诊断"&&<SystemDiagnostics date={date} day={day} error={dayError}/>}

      {tab==="使用帮助"&&(
        <div className="ds-stack">
          {help.slice(helpAt*3,helpAt*3+3).map(([h,t])=>(
            <Panel key={h} title={h}>
              <p className="ds-note">{t}</p>
            </Panel>
          ))}
          <Pager n={helpAt} count={Math.ceil(help.length/3)} go={show} label="帮助"/>
        </div>
      )}

      {active&&data&&(
        <Sheet title={active==="desktop"?"默认浏览器":routes.find(r=>r.lane===active)?.label||"业务路由"} close={()=>{edit("");reload(k=>k+1)}}>
          <BrowserRouting focus={active} initialData={data}/>
        </Sheet>
      )}
    </div>
  );
}
