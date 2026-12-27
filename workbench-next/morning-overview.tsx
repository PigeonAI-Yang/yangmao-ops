import React,{useCallback,useEffect,useRef,useState} from "react";
import {jsonRequest} from "../ui/operations";
import {EvidenceLink} from "./handoff-records";
import {Badge,Button,EmptyState,LinkAction,Panel,type BadgeTone} from "./primitives";
import "./morning-overview.css";

export type LaneStatus = "healthy"|"partial"|"running"|"access_stop"|"failed"|"blocked"|"scheduled"|"not_open"|"missing"|string;

export type OverviewLane = {
  id: string;
  label: string;
  group: string;
  kind: string;
  owner?: string;
  status: LaneStatus;
  status_label?: string;
  access_stop?: boolean;
  items?: number | null;
  bodies?: number | null;
  updated_at?: string | null;
  started_at?: string | null;
  finished_at?: string | null;
  reason?: string | null;
  detail?: string | null;
  expected_url?: string | null;
  receipt?: string | null;
  extra_receipts?: {label:string;href:string}[];
  control_href?: string | null;
  control_label?: string | null;
  action_available?: boolean;
  source?: Record<string, unknown>;
};

export type OverviewGroup = {
  id: string;
  label: string;
  summary: Record<string, number | undefined>;
  lanes: OverviewLane[];
};

export type MorningOverviewData = {
  date: string;
  generated_at?: string;
  day_imported?: boolean;
  engine_enabled?: boolean;
  release_state?: {state?:string;reason?:string};
  summary: Record<string, number | undefined>;
  groups: OverviewGroup[];
  lanes: OverviewLane[];
};

export function statusTone(status: LaneStatus): BadgeTone {
  switch (status) {
    case "healthy": return "success";
    case "partial": return "warning";
    case "running": return "info";
    case "access_stop":
    case "failed":
    case "blocked": return "danger";
    case "scheduled":
    case "not_open": return "info";
    default: return "neutral";
  }
}

export function statusText(lane: Pick<OverviewLane,"status"|"status_label">): string {
  if (lane.status_label) return lane.status_label;
  const labels: Record<string,string> = {
    healthy:"健康",partial:"部分",running:"进行中",access_stop:"访问停点",failed:"失败",blocked:"受阻",
    scheduled:"待开班",not_open:"未开班",missing:"缺回执",
  };
  return labels[lane.status] ?? "待核";
}

export function beijingMinute(value?: string | null): string {
  if (!value) return "—";
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) return value;
  return `${new Date(ms).toLocaleString("zh-CN", {
    timeZone:"Asia/Shanghai",hour12:false,month:"2-digit",day:"2-digit",hour:"2-digit",minute:"2-digit",
  })} 北京`;
}

export function countText(lane: Pick<OverviewLane,"items"|"bodies"|"kind">): string {
  const items = typeof lane.items === "number" ? lane.items : null;
  const bodies = typeof lane.bodies === "number" ? lane.bodies : null;
  if (items === null && bodies === null) return "—";
  if (bodies === null || lane.kind === "x") return `${items ?? 0} 条`;
  if (items === null) return `${bodies} 件正文`;
  return `${items} 条 / ${bodies} 件`;
}

const REASON_LABELS: Record<string,string> = {
  managed_chrome_platform_hold:"同平台访问停点，未继续敲门",
  managed_chrome_delivery_missing:"受管 Chrome 领取后未交回",
  managed_chrome_grant_refused:"受管采集授单被拒绝",
  topic_body_incomplete:"正文未完整",
  timeline_gap:"时间线有缺口",
  scroll_stalled:"滚动停滞",
  boundary_reached:"已到边界",
  empty_window:"窗口内没有原帖",
  window_closed_before_claim:"窗口关闭前未领取",
  window_closed_while_waiting_for_visibility:"等待可见时窗口关闭",
  claim_expired_without_receipt:"领取后未交回",
  deadline_expired:"超过交回期限",
  local_entry_before_navigation:"本机入口未达平台",
  environment_zero_capture:"未达平台零捕获",
  known_reader_099_failure:"名单读取器已知故障",
  technical_partial:"技术中断，原件未到界",
  platform_hold:"平台停点",
  page_or_time_limit_before_window_start:"页面或时限先于窗口起点，未证实覆盖完整窗口",
  window_oldest_item_before_start:"列表最旧项已早于窗口起点",
  listing_unconfirmed:"列表连续性未证实",
  continuity_not_proven:"翻页连续性未证实",
};

export function reasonText(reason?: string | null): string {
  if (!reason) return "";
  return reason.split("；").map(part => REASON_LABELS[part.trim()] ?? part).join("；");
}

export function attentionLanes(data: MorningOverviewData): OverviewLane[] {
  return data.lanes.filter(lane => ["partial","access_stop","failed","blocked","missing"].includes(lane.status));
}

function ownerText(owner?: string) {
  if (owner === "workbench") return "工作台";
  if (owner === "legacy") return "原采集岗";
  return owner || "未定";
}

function SummaryStrip({data}:{data:MorningOverviewData}) {
  const summary = data.summary;
  const total = summary.total_lanes ?? data.lanes.length;
  const healthy = summary.healthy_lanes ?? 0;
  const running = summary.running_lanes ?? 0;
  const scheduled = (summary.scheduled_lanes ?? 0) + (summary.not_open_lanes ?? 0);
  const attention = summary.attention_lanes ?? attentionLanes(data).length;
  const tone: BadgeTone = attention > 0 ? "warning" : healthy === total ? "success" : "info";
  return <div className="mo-summary" aria-label="晨采总览汇总">
    <div className="mo-summary__lead">
      <Badge tone={tone} dot>{attention > 0 ? `${attention} 条需处理` : "全部车道无阻塞"}</Badge>
      <strong>{healthy}/{total} 健康</strong>
      {running > 0 && <span>{running} 进行中</span>}
      {scheduled > 0 && <span>{scheduled} 待开班</span>}
    </div>
    <div className="mo-summary__meta">
      {!data.day_imported && <span>素材池未导入也可实时查看</span>}
      <span>更新 {beijingMinute(data.generated_at)}</span>
      {data.release_state?.state && <span>论坛/W2 授权：{data.release_state.state === "released" ? "已让出" : data.release_state.state === "legacy_owner" ? "原岗" : "授权异常"}</span>}
    </div>
  </div>;
}

function LaneRow({lane}:{lane:OverviewLane}) {
  const reason = reasonText(lane.reason);
  const receiptLinks = [
    ...(lane.receipt ? [{label:"原件",href:lane.receipt}] : []),
    ...(lane.extra_receipts ?? []),
  ].filter((link,index,all)=>all.findIndex(row=>row.href===link.href)===index);
  return <tr data-lane={lane.id} data-status={lane.status}>
    <td className="mo-cell-status"><Badge tone={statusTone(lane.status)} dot>{statusText(lane)}</Badge></td>
    <td className="mo-cell-lane">
      <div className="mo-lane-name">{lane.label}</div>
      <div className="mo-lane-sub">
        <span>{ownerText(lane.owner)}</span>
        {lane.expected_url && <a href={lane.expected_url} target="_blank" rel="noreferrer">来源 ↗</a>}
      </div>
    </td>
    <td className="mo-cell-count">{countText(lane)}</td>
    <td className="mo-cell-time">{beijingMinute(lane.updated_at ?? lane.finished_at ?? lane.started_at)}</td>
    <td className="mo-cell-reason">
      {reason && <span>{reason}</span>}
      {lane.detail && lane.detail !== reason && <span className="mo-detail">{lane.detail}</span>}
      {!reason && !lane.detail && <span className="mo-detail">—</span>}
    </td>
    <td className="mo-cell-actions">
      {receiptLinks.map(link => <EvidenceLink key={`${link.label}:${link.href}`} href={link.href} label={link.label}/>)}
      {lane.control_href && (
        <LinkAction variant="link" size="sm" href={lane.control_href}>
          {lane.control_label ?? (lane.action_available ? "处理" : "详情")} ›
        </LinkAction>
      )}
    </td>
  </tr>;
}

export function MorningOverviewView({data,error,busy,onRefresh}:{
  data: MorningOverviewData;
  error?: string;
  busy?: boolean;
  onRefresh?: () => void;
}) {
  const attention = attentionLanes(data);
  return <Panel
    className="mo-panel"
    title="晨采总盘"
    meta={`业务日 ${data.date}`}
    actions={onRefresh && <Button size="sm" onClick={onRefresh} disabled={busy}>{busy ? "刷新中…" : "刷新"}</Button>}
  >
    <SummaryStrip data={data}/>
    {error && <p className="ds-note ds-note--danger" role="alert">{error}</p>}
    {attention.length > 0 && (
      <div className="mo-attention" role="status">
        <strong>先看：</strong>
        {attention.slice(0,4).map(lane => <span key={lane.id}>{lane.label} · {statusText(lane)}</span>)}
        {attention.length > 4 && <span>另 {attention.length - 4} 条</span>}
      </div>
    )}
    {data.groups.map(group => <section className="mo-group" key={group.id} aria-label={group.label}>
      <header className="mo-group__head">
        <h3>{group.label}</h3>
        <span>{group.lanes.filter(lane => lane.status === "healthy").length}/{group.lanes.length} 健康</span>
      </header>
      <div className="mo-table-wrap">
        <table className="mo-table">
          <thead><tr><th>状态</th><th>车道</th><th>条数</th><th>更新</th><th>原因 / 证据</th><th>操作</th></tr></thead>
          <tbody>{group.lanes.map(lane => <LaneRow key={lane.id} lane={lane}/>)}</tbody>
        </table>
      </div>
    </section>)}
  </Panel>;
}

export function MorningOverviewPanel({date}:{date:string}) {
  const [data,setData] = useState<MorningOverviewData | null>(null);
  const [error,setError] = useState("");
  const [busy,setBusy] = useState(false);
  const seq = useRef(0);
  const read = useCallback(async () => {
    const current = ++seq.current;
    setBusy(true);
    try {
      const next = await jsonRequest<MorningOverviewData>(`/api/days/${date}/morning-overview`);
      if (current === seq.current && next.date === date) {
        setData(next);
        setError("");
      }
    } catch (e) {
      if (current === seq.current) setError((e as Error).message);
    } finally {
      if (current === seq.current) setBusy(false);
    }
  },[date]);
  useEffect(() => {
    void read();
    const timer = window.setInterval(() => void read(),30000);
    const again = () => void read();
    window.addEventListener("focus",again);
    document.addEventListener("visibilitychange",again);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener("focus",again);
      document.removeEventListener("visibilitychange",again);
      seq.current += 1;
    };
  },[read]);
  if (!data) {
    return <Panel title="晨采总盘" meta={`业务日 ${date}`}>
      {error ? <p className="ds-note ds-note--danger" role="alert">{error}</p> : <EmptyState text="正在读取各晨采车道实时状态…"/>}
    </Panel>;
  }
  return <MorningOverviewView data={data} error={error} busy={busy} onRefresh={() => void read()}/>;
}
