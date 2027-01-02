import React, { useEffect, useMemo, useState } from "react";
import { bjTime } from "./controls";
import { Badge, Button, EmptyState, Panel } from "./primitives";

type WechatMpConfig = {
  mode: "chrome_session" | "official_api";
  auto_enqueue: boolean;
  author: string;
  app_id: string;
  app_secret_configured: boolean;
  official_api_ready: boolean;
  updated_at?: string;
};
type WechatMpLogin = {
  logged_in: boolean;
  account_name?: string;
  user_name?: string;
  observed_at?: string;
  detail?: Record<string, unknown>;
};
type WechatMpCandidate = {
  x_task: number;
  day: string;
  fact: string;
  rev: number;
  fingerprint: string;
  x_post_id: string;
  title: string;
  x_updated_at: string;
  source_url: string;
  dispatch_id?: number | null;
  dispatch_state?: string | null;
  appmsgid?: string | null;
  enqueueable: boolean;
};
type WechatMpDispatch = {
  id: number;
  day: string;
  fact: string;
  rev: number;
  x_task: number;
  source_url: string;
  title: string;
  digest?: string;
  state: string;
  channel: string;
  appmsgid?: string | null;
  draft_url?: string | null;
  error?: string | null;
  login_required: boolean;
  image_count: number;
  last_progress?: string | null;
  created_at: string;
  updated_at: string;
  finished_at?: string | null;
};
type WechatMpOverview = {
  config: WechatMpConfig;
  login: WechatMpLogin;
  browser_route?: { ready?: boolean; reason?: string };
  dispatches: WechatMpDispatch[];
  candidates: WechatMpCandidate[];
};

const STATE_LABEL: Record<string, { text: string; tone: "neutral" | "info" | "success" | "warning" | "danger" }> = {
  pending_prepare: { text: "待排版准备", tone: "info" },
  preparing: { text: "排版准备中", tone: "info" },
  queued: { text: "待扩展领取", tone: "info" },
  claimed: { text: "扩展已领取", tone: "info" },
  running: { text: "草稿投递中", tone: "info" },
  draft_ready: { text: "草稿已回读", tone: "success" },
  login_required: { text: "待扫码登录", tone: "warning" },
  failed: { text: "失败", tone: "danger" },
};

function stateMeta(state: string) {
  return STATE_LABEL[state] || { text: state, tone: "neutral" as const };
}

async function readJson<T>(res: Response): Promise<T> {
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error((body as { error?: string }).error || `请求失败 (${res.status})`);
  return body as T;
}

export function WechatMpPanel() {
  const [overview, setOverview] = useState<WechatMpOverview | null>(null);
  const [loadError, setLoadError] = useState("");
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [showConfig, setShowConfig] = useState(false);
  const [mode, setMode] = useState<"chrome_session" | "official_api">("chrome_session");
  const [author, setAuthor] = useState("羊毛团");
  const [autoEnqueue, setAutoEnqueue] = useState(true);
  const [appId, setAppId] = useState("");
  const [appSecret, setAppSecret] = useState("");
  const [clearSecret, setClearSecret] = useState(false);

  async function load(quiet = false) {
    try {
      const data = await fetch("/api/wechat-mp/overview").then((res) => readJson<WechatMpOverview>(res));
      setOverview(data);
      if (!quiet) setLoadError("");
      return data;
    } catch (err) {
      if (!quiet) setLoadError((err as Error).message);
      return null;
    }
  }

  useEffect(() => {
    void load().then((data) => {
      if (!data) return;
      setMode(data.config.mode);
      setAuthor(data.config.author || "羊毛团");
      setAutoEnqueue(Boolean(data.config.auto_enqueue));
      setAppId(data.config.app_id || "");
    });
  }, []);

  const hasActive = useMemo(
    () => Boolean(overview?.dispatches.some((row) => ["pending_prepare", "preparing", "queued", "claimed", "running"].includes(row.state))),
    [overview]
  );
  useEffect(() => {
    if (!hasActive) return;
    const timer = window.setInterval(() => void load(true), 3000);
    return () => window.clearInterval(timer);
  }, [hasActive]);

  async function call<T>(url: string, body?: unknown): Promise<T> {
    const res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body || {}),
    });
    return readJson<T>(res);
  }

  async function enqueue(candidate: WechatMpCandidate) {
    setBusy(true);
    setError("");
    setNotice("");
    try {
      await call(`/api/wechat-mp/dispatch`, { day: candidate.day, fact: candidate.fact, rev: candidate.rev });
      setNotice(`《${candidate.title || candidate.fact}》已入队，开始准备公众号排版投递包。`);
      await load(true);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function enqueueAll() {
    setBusy(true);
    setError("");
    setNotice("");
    try {
      const out = await call<{ inserted: number }>(`/api/wechat-mp/batch-enqueue`);
      setNotice(out.inserted ? `已批量入队 ${out.inserted} 篇 X 长文。` : "没有新的已闭环 X 长文需要入队。");
      await load(true);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function retry(id: number) {
    setBusy(true);
    setError("");
    setNotice("");
    try {
      await call(`/api/wechat-mp/jobs/${id}/retry`);
      setNotice(`公众号分发 #${id} 已按幂等键重新入队；已有 appmsgid 会优先更新原草稿。`);
      await load(true);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function saveConfig() {
    setBusy(true);
    setError("");
    setNotice("");
    try {
      const payload: Record<string, unknown> = {
        config: {
          mode,
          author,
          auto_enqueue: autoEnqueue,
          app_id: appId,
          clear_app_secret: clearSecret,
        },
      };
      if (appSecret.trim()) (payload.config as Record<string, unknown>).app_secret = appSecret.trim();
      await call<{ config: WechatMpConfig }>(`/api/wechat-mp/config`, payload);
      setAppSecret("");
      setClearSecret(false);
      setNotice("微信公众号通道配置已保存。无论哪种通道，本链路只写草稿箱，绝不自动群发。");
      await load(true);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  if (loadError) {
    return (
      <Panel title="微信公众号 · X 长文草稿同步">
        <p className="ds-note ds-note--danger" role="alert">读取微信公众号通道失败：{loadError}</p>
      </Panel>
    );
  }
  if (!overview) {
    return (
      <Panel title="微信公众号 · X 长文草稿同步">
        <EmptyState text="正在读取微信公众号登录态、通道配置与分发队列…" />
      </Panel>
    );
  }

  const login = overview.login;
  const routeReady = overview.browser_route?.ready === true;
  const enqueueable = overview.candidates.filter((row) => row.enqueueable);

  return (
    <Panel
      title="微信公众号 · X 长文草稿同步"
      meta={<Badge tone={login.logged_in ? "success" : "warning"} dot>{login.logged_in ? "后台已登录" : "登录态未知 / 待扫码"}</Badge>}
      actions={
        <>
          <Button size="sm" disabled={busy || enqueueable.length === 0} onClick={() => void enqueueAll()}>
            批量入队 {enqueueable.length || ""}
          </Button>
          <Button size="sm" disabled={busy} onClick={() => setShowConfig((v) => !v)}>
            {showConfig ? "收起通道配置" : "通道配置"}
          </Button>
          <Button size="sm" disabled={busy} onClick={() => void load()}>
            刷新
          </Button>
        </>
      }
    >
      <div className="wxmp-status-strip">
        <Badge tone={login.logged_in ? "success" : "warning"}>
          登录态 · {login.logged_in ? `已登录${login.account_name ? ` · ${login.account_name}` : ""}` : "未确认"}
        </Badge>
        <Badge tone={routeReady ? "success" : "warning"}>
          受管 Chrome · {routeReady ? "可领取" : overview.browser_route?.reason || "未就绪"}
        </Badge>
        <Badge tone="info">
          通道 · {overview.config.mode === "official_api" ? "官方 API 兼容" : "受管 Chrome 会话"}
        </Badge>
        <Badge tone={overview.config.auto_enqueue ? "info" : "neutral"}>
          自动入队 · {overview.config.auto_enqueue ? "开" : "关"}
        </Badge>
        <Badge tone="neutral">只推草稿箱 · 不自动群发</Badge>
      </div>
      {!login.logged_in && (
        <p className="ds-note ds-note--warning">
          公众号登录态尚未确认。扩展每 10 分钟做一次只读探测；若命中登录墙，请直接在受管 Chrome 打开的 mp.weixin.qq.com 页面扫码，成功后重试任务。
        </p>
      )}

      {showConfig && (
        <div className="wxmp-config pub-form">
          <div className="ds-grid-2">
            <label>
              投递通道
              <select value={mode} onChange={(e) => setMode(e.target.value as "chrome_session" | "official_api")}>
                <option value="chrome_session">受管 Chrome 会话（默认，无需 AppSecret）</option>
                <option value="official_api">官方 OpenAPI 兼容（需要 AppID/AppSecret）</option>
              </select>
            </label>
            <label>
              作者名
              <input value={author} maxLength={64} onChange={(e) => setAuthor(e.target.value)} />
            </label>
            <label>
              WECHAT_MP_APP_ID（可选）
              <input value={appId} onChange={(e) => setAppId(e.target.value)} placeholder="仅官方 API 兼容通道使用" />
            </label>
            <label>
              WECHAT_MP_APP_SECRET（可选，不回显）
              <input
                value={appSecret}
                type="password"
                onChange={(e) => setAppSecret(e.target.value)}
                placeholder={overview.config.app_secret_configured ? "已配置；输入新值才会替换" : "仅官方 API 兼容通道使用"}
              />
            </label>
          </div>
          <div className="pub-checks-row">
            <label className="pub-check">
              <input type="checkbox" checked={autoEnqueue} onChange={(e) => setAutoEnqueue(e.target.checked)} />
              X 长文正式发布闭环后自动入队
            </label>
            <label className="pub-check">
              <input type="checkbox" checked={clearSecret} onChange={(e) => setClearSecret(e.target.checked)} />
              清除已保存 AppSecret
            </label>
            <Button size="sm" variant="primary" disabled={busy} onClick={() => void saveConfig()}>
              保存公众号通道配置
            </Button>
          </div>
        </div>
      )}

      {notice && <p className="ds-note">{notice}</p>}
      {error && <p className="ds-note ds-note--danger" role="alert">{error}</p>}

      <div className="wxmp-section">
        <h3 className="wxmp-heading">可分发的 X 长文</h3>
        {overview.candidates.length === 0 ? (
          <EmptyState text="还没有正式发布闭环的 X 长文；X 长文发布成功后会出现在这里，自动入队开启时会直接进入准备队列。" />
        ) : (
          <table className="tbl data-table">
            <thead>
              <tr>
                <th>长文</th>
                <th>版本</th>
                <th>X 发布</th>
                <th>公众号状态</th>
                <th>操作</th>
              </tr>
            </thead>
            <tbody>
              {overview.candidates.slice(0, 10).map((row) => (
                <tr key={`${row.day}:${row.fact}:${row.rev}`}>
                  <td>
                    <div className="wxmp-title">{row.title || row.fact}</div>
                    <div className="wxmp-meta">{row.day} · {row.fact}</div>
                  </td>
                  <td>r{row.rev}</td>
                  <td>{row.x_post_id ? <a href={row.source_url} target="_blank" rel="noreferrer">#{row.x_post_id}</a> : "—"}</td>
                  <td>
                    {row.dispatch_state ? (
                      <Badge tone={stateMeta(row.dispatch_state).tone}>{stateMeta(row.dispatch_state).text}</Badge>
                    ) : (
                      <Badge tone="neutral">未入队</Badge>
                    )}
                  </td>
                  <td>
                    {row.enqueueable ? (
                      <Button size="sm" disabled={busy} onClick={() => void enqueue(row)}>推草稿箱</Button>
                    ) : (
                      <span className="wxmp-meta">已入队</span>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>

      <div className="wxmp-section">
        <h3 className="wxmp-heading">公众号草稿分发队列</h3>
        {overview.dispatches.length === 0 ? (
          <EmptyState text="还没有公众号分发记录。" />
        ) : (
          <table className="tbl data-table">
            <thead>
              <tr>
                <th>#</th>
                <th>长文</th>
                <th>状态</th>
                <th>进度 / 错误</th>
                <th>草稿</th>
                <th>更新时间</th>
                <th>操作</th>
              </tr>
            </thead>
            <tbody>
              {overview.dispatches.slice(0, 12).map((row) => {
                const meta = stateMeta(row.state);
                const canRetry = ["failed", "login_required", "draft_ready"].includes(row.state);
                return (
                  <tr key={row.id}>
                    <td>#{row.id}</td>
                    <td>
                      <div className="wxmp-title">{row.title || row.fact}</div>
                      <div className="wxmp-meta">{row.day} · r{row.rev} · 图 {row.image_count}</div>
                    </td>
                    <td><Badge tone={meta.tone} dot>{meta.text}</Badge></td>
                    <td>{row.error || row.last_progress || "—"}</td>
                    <td>
                      {row.draft_url ? (
                        <a href={row.draft_url} target="_blank" rel="noreferrer">打开草稿 #{row.appmsgid}</a>
                      ) : row.appmsgid ? (
                        <span>#{row.appmsgid}</span>
                      ) : "—"}
                    </td>
                    <td>{bjTime(row.updated_at)}</td>
                    <td>
                      {canRetry && (
                        <Button size="sm" disabled={busy} onClick={() => void retry(row.id)}>
                          {row.state === "draft_ready" ? "更新重跑" : "重试"}
                        </Button>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
      </div>
    </Panel>
  );
}
