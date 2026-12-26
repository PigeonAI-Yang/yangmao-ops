import React, { useEffect, useState } from "react";
import { bjTime, useRead } from "./controls";
import { Badge, Button, EmptyState, Panel } from "./primitives";

type AssetRef = { rel: string; path: string; exists: boolean; bytes: number };
type BilibiliConfig = {
  auto_submit: boolean;
  category: string;
  topics: string[];
  tags: string[];
  copyright: string;
  creation_statement: string;
  collection: string;
};
type ChannelsConfig = {
  auto_submit: boolean;
  topics: string[];
  original: boolean;
  collection: string;
};
type YoutubeConfig = {
  auto_submit: boolean;
  made_for_kids: boolean;
  visibility: string;
  upload_subtitle: boolean;
  playlist: string;
  tags: string[];
};
type XConfig = { auto_submit: boolean };
type PublishConfig = {
  bilibili: BilibiliConfig;
  channels: ChannelsConfig;
  youtube: YoutubeConfig;
  x: XConfig;
};
type ProgressItem = { at: string; step: string; message: string };
type PublishJob = {
  id: number;
  day: string;
  platform: string;
  state: string;
  auto_submit: boolean;
  delivery_dir: string;
  schedule?: string | null;
  created_at: string;
  updated_at: string;
  finished_at?: string | null;
  progress: ProgressItem[];
  published_url?: string | null;
  error?: string | null;
};
type DayPublishData = {
  day: string;
  delivery_dir: string | null;
  has_publish_json: boolean;
  manifest: Record<string, unknown> | null;
  assets: Record<string, AssetRef> | null;
  config: PublishConfig;
  config_updated_at?: string | null;
  jobs: PublishJob[];
};

const PLATFORM_META = [
  { id: "bilibili", name: "B站" },
  { id: "channels", name: "微信视频号" },
  { id: "youtube", name: "YouTube（繁中）" },
  { id: "x", name: "X（推特）" },
] as const;

type PlatformId = (typeof PLATFORM_META)[number]["id"];

const JOB_STATE_LABEL: Record<string, { text: string; tone: "neutral" | "info" | "success" | "warning" | "danger" }> = {
  queued: { text: "排队待领", tone: "info" },
  claimed: { text: "扩展已领", tone: "info" },
  running: { text: "上传填写中", tone: "info" },
  awaiting_manual: { text: "待你点发 / 过验证", tone: "warning" },
  published: { text: "已发布", tone: "success" },
  failed: { text: "执行失败", tone: "danger" },
  canceled: { text: "已取消", tone: "neutral" },
};

const splitList = (raw: string) =>
  raw
    .split(/[，,\s]+/)
    .map((s) => s.trim().replace(/^#+/, ""))
    .filter(Boolean);

const joinList = (items?: string[]) => (items && items.length ? items.join("，") : "");

const mb = (bytes?: number) => (bytes ? `${(bytes / (1024 * 1024)).toFixed(1)} MB` : "缺失");

function strField(obj: unknown, key: string, fallback = ""): string {
  if (!obj || typeof obj !== "object") return fallback;
  const v = (obj as Record<string, unknown>)[key];
  return typeof v === "string" ? v : fallback;
}

function arrField(obj: unknown, key: string, fallback: string[] = []): string[] {
  if (!obj || typeof obj !== "object") return fallback;
  const v = (obj as Record<string, unknown>)[key];
  return Array.isArray(v) ? v.map((x) => String(x)).filter(Boolean) : fallback;
}

export function DailyVideoPublishPanel({ date }: { date: string }) {
  const [tick, setTick] = useState(0);
  const { data, error } = useRead<DayPublishData>(`/api/days/${date}/daily-video-publish`, tick);
  const [selected, setSelected] = useState<Record<PlatformId, boolean>>({
    bilibili: true,
    channels: true,
    youtube: true,
    x: true,
  });
  const [schedule, setSchedule] = useState("");
  const [cfg, setCfg] = useState<PublishConfig | null>(null);
  const [biliTitle, setBiliTitle] = useState("");
  const [biliDesc, setBiliDesc] = useState("");
  const [biliTopicsText, setBiliTopicsText] = useState("");
  const [biliTagsText, setBiliTagsText] = useState("");
  const [chShort, setChShort] = useState("");
  const [chBody, setChBody] = useState("");
  const [chTopicsText, setChTopicsText] = useState("");
  const [ytTitle, setYtTitle] = useState("");
  const [ytDesc, setYtDesc] = useState("");
  const [ytTagsText, setYtTagsText] = useState("");
  const [xText, setXText] = useState("");
  const [initializedKey, setInitializedKey] = useState("");
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState("");
  const [errMsg, setErrMsg] = useState("");

  useEffect(() => {
    if (!data || data.day !== date) return;
    const key = `${date}|${data.delivery_dir || ""}|${data.config_updated_at || ""}`;
    if (initializedKey === key) return;
    setCfg(data.config);
    const plats = (data.manifest?.platforms || {}) as Record<string, unknown>;
    const bili = plats.bilibili;
    const ch = plats.channels;
    const yt = plats.youtube;
    const x = plats.x;
    setBiliTitle(strField(bili, "title"));
    setBiliDesc(strField(bili, "desc"));
    const biliTopics = data.config.bilibili.topics.length ? data.config.bilibili.topics : arrField(bili, "topics");
    const biliTags = data.config.bilibili.tags.length ? data.config.bilibili.tags : arrField(bili, "tags");
    setBiliTopicsText(joinList(biliTopics));
    setBiliTagsText(joinList(biliTags));

    setChShort(strField(ch, "shortTitle"));
    setChBody(strField(ch, "body"));
    const chTopics = data.config.channels.topics.length ? data.config.channels.topics : arrField(ch, "topics");
    setChTopicsText(joinList(chTopics));

    setYtTitle(strField(yt, "title"));
    setYtDesc(strField(yt, "desc"));
    const ytTags = data.config.youtube.tags.length ? data.config.youtube.tags : arrField(yt, "tags");
    setYtTagsText(joinList(ytTags));

    setXText(strField(x, "text"));
    setInitializedKey(key);
  }, [data, date, initializedKey]);

  // 只要有在途发布单，自动每 3 秒刷新进度
  const hasActiveJobs = Boolean(data?.jobs?.some((j) => j.state === "queued" || j.state === "claimed" || j.state === "running"));
  useEffect(() => {
    if (!hasActiveJobs) return;
    const timer = window.setInterval(() => setTick((t) => t + 1), 3000);
    return () => window.clearInterval(timer);
  }, [hasActiveJobs]);

  if (error) {
    return (
      <Panel title="四平台视频一键发布">
        <p className="ds-note ds-note--danger" role="alert">读取四平台发布状态失败：{error}</p>
      </Panel>
    );
  }
  if (!data || !cfg) {
    return (
      <Panel title="四平台视频一键发布">
        <EmptyState text="正在扫描当日交付目录与四平台配置…" />
      </Panel>
    );
  }

  const assets = data.assets;
  const patchBili = (patch: Partial<BilibiliConfig>) => setCfg({ ...cfg, bilibili: { ...cfg.bilibili, ...patch } });
  const patchCh = (patch: Partial<ChannelsConfig>) => setCfg({ ...cfg, channels: { ...cfg.channels, ...patch } });
  const patchYt = (patch: Partial<YoutubeConfig>) => setCfg({ ...cfg, youtube: { ...cfg.youtube, ...patch } });
  const patchX = (patch: Partial<XConfig>) => setCfg({ ...cfg, x: { ...cfg.x, ...patch } });

  async function saveDefaults() {
    if (!cfg) return;
    setBusy(true);
    setErrMsg("");
    setNotice("");
    try {
      const nextCfg: PublishConfig = {
        bilibili: { ...cfg.bilibili, topics: splitList(biliTopicsText), tags: splitList(biliTagsText) },
        channels: { ...cfg.channels, topics: splitList(chTopicsText) },
        youtube: { ...cfg.youtube, tags: splitList(ytTagsText) },
        x: { ...cfg.x },
      };
      const res = await fetch("/api/daily-video-publish/config", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ config: nextCfg }),
      });
      const out = await res.json();
      if (!res.ok) throw new Error(out.error || `保存失败 (${res.status})`);
      setCfg(out.config);
      setNotice("已保存四平台默认配置与自动直发开关，后续每期自动沿用。");
      setTick((t) => t + 1);
    } catch (e) {
      setErrMsg((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function dispatchSelected() {
    if (!cfg || !data?.delivery_dir) return;
    const platforms = (Object.keys(selected) as PlatformId[]).filter((k) => selected[k]);
    if (!platforms.length) {
      setErrMsg("请至少勾选一个要发布的平台。");
      return;
    }
    setBusy(true);
    setErrMsg("");
    setNotice("");
    try {
      const payloads = {
        bilibili: {
          auto_submit: cfg.bilibili.auto_submit,
          video: assets?.cn_video?.path || "",
          covers: {
            "4x3": assets?.cover_4x3?.path || "",
            "bili-16x9": assets?.cover_16x9?.path || "",
          },
          title: biliTitle,
          desc: biliDesc,
          category: cfg.bilibili.category,
          topics: splitList(biliTopicsText),
          tags: splitList(biliTagsText),
          copyright: cfg.bilibili.copyright,
          creation_statement: cfg.bilibili.creation_statement,
          collection: cfg.bilibili.collection,
        },
        channels: {
          auto_submit: cfg.channels.auto_submit,
          video: assets?.cn_video?.path || "",
          covers: {
            "3x4": assets?.cover_3x4?.path || "",
            "4x3": assets?.cover_4x3?.path || "",
          },
          shortTitle: chShort,
          body: chBody,
          topics: splitList(chTopicsText),
          original: cfg.channels.original,
          collection: cfg.channels.collection,
        },
        youtube: {
          auto_submit: cfg.youtube.auto_submit,
          video: assets?.youtube_video?.path || "",
          covers: {
            youtube: assets?.cover_youtube?.path || assets?.cover_16x9?.path || "",
          },
          title: ytTitle,
          desc: ytDesc,
          tags: splitList(ytTagsText),
          made_for_kids: cfg.youtube.made_for_kids,
          visibility: cfg.youtube.visibility,
          upload_subtitle: cfg.youtube.upload_subtitle,
          subtitle: assets?.youtube_subtitle?.path || "",
          playlist: cfg.youtube.playlist,
        },
        x: {
          auto_submit: cfg.x.auto_submit,
          video: assets?.x_video?.path || assets?.cn_video?.path || "",
          text: xText,
        },
      };
      const res = await fetch(`/api/days/${date}/daily-video-publish/dispatch`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          delivery_dir: data.delivery_dir,
          platforms,
          schedule: schedule.trim() || null,
          payloads,
        }),
      });
      const out = await res.json();
      if (!res.ok) throw new Error(out.error || `派发失败 (${res.status})`);
      setNotice(`已向受管 Chrome 派发 ${platforms.length} 个平台发布任务，下方将每 3 秒自动刷新进度。`);
      setTick((t) => t + 1);
    } catch (e) {
      setErrMsg((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function cancelJob(id: number) {
    setBusy(true);
    setErrMsg("");
    try {
      const res = await fetch(`/api/days/${date}/daily-video-publish/jobs/${id}/cancel`, { method: "POST" });
      const out = await res.json();
      if (!res.ok) throw new Error(out.error || `取消失败 (${res.status})`);
      setTick((t) => t + 1);
    } catch (e) {
      setErrMsg((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <Panel
      title="四平台视频一键发布（受管 Chrome 原生驱动）"
      meta={
        data.delivery_dir ? (
          <Badge tone={data.has_publish_json ? "success" : "info"} dot>
            {data.has_publish_json ? "已载入 publish.json" : "已自动聚合交付目录"}
          </Badge>
        ) : (
          <Badge tone="warning">今日尚无成片交付目录</Badge>
        )
      }
      actions={
        <div className="ds-inline-actions">
          <Button size="sm" disabled={busy} onClick={() => setTick((t) => t + 1)}>
            重新扫描目录
          </Button>
          <Button size="sm" disabled={busy} onClick={saveDefaults}>
            保存四平台默认配置
          </Button>
          <Button size="sm" variant="primary" disabled={busy || !data.delivery_dir} onClick={dispatchSelected}>
            发布所选平台
          </Button>
        </div>
      }
    >
      {data.delivery_dir ? (
        <>
          <p className="ds-note">交付目录：{data.delivery_dir}</p>
          <div className="dvp-assets">
            <Badge tone={assets?.cn_video?.exists ? "success" : "danger"}>简中 MP4 · {mb(assets?.cn_video?.bytes)}</Badge>
            <Badge tone={assets?.x_video?.exists ? "success" : "warning"}>X版 MP4 · {mb(assets?.x_video?.bytes)}</Badge>
            <Badge tone={assets?.youtube_video?.exists ? "success" : "danger"}>繁中 YouTube MP4 · {mb(assets?.youtube_video?.bytes)}</Badge>
            <Badge tone={assets?.youtube_subtitle?.exists ? "success" : "neutral"}>繁中 SRT · {assets?.youtube_subtitle?.exists ? "就绪" : "无"}</Badge>
            <Badge tone={assets?.cover_16x9?.exists && assets?.cover_4x3?.exists && assets?.cover_3x4?.exists && assets?.cover_9x16?.exists ? "success" : "warning"}>
              四比例封面 · {assets?.cover_4x3?.exists && assets?.cover_3x4?.exists ? "4/4 齐备" : "不完整"}
            </Badge>
            <Badge tone={assets?.cover_youtube?.exists ? "success" : "warning"}>YouTube 缩略图 · {assets?.cover_youtube?.exists ? "就绪" : "缺"}</Badge>
          </div>
        </>
      ) : (
        <EmptyState text={`未在 G:/Yangmao-Media/video/${date}-daily 下找到成片交付目录；剪辑师跑完 daily_run.py export 后点击「重新扫描目录」即可自动装弹。`} />
      )}

      <div className="dp-form dvp-schedule-row">
        <label>
          统一预定时发布（可选，北京时间 YYYY-MM-DD HH:mm，留空则立即发布）
          <input value={schedule} onChange={(e) => setSchedule(e.target.value)} placeholder="例如：2026-12-27 08:00" />
        </label>
      </div>

      <div className="ds-grid-2">
        <div className="dvp-card">
          <div className="dvp-card-head">
            <label className="dvp-check">
              <input type="checkbox" checked={selected.bilibili} onChange={(e) => setSelected({ ...selected, bilibili: e.target.checked })} />
              <strong>B站（4:3 + 16:9 双封）</strong>
            </label>
            <label className="dvp-check">
              <input type="checkbox" checked={cfg.bilibili.auto_submit} onChange={(e) => patchBili({ auto_submit: e.target.checked })} />
              {cfg.bilibili.auto_submit ? "自动直发" : "填满待我点发"}
            </label>
          </div>
          <div className="dp-form">
            <label>标题<input value={biliTitle} onChange={(e) => setBiliTitle(e.target.value)} /></label>
            <label>简介<textarea rows={3} value={biliDesc} onChange={(e) => setBiliDesc(e.target.value)} /></label>
            <label>参与话题（逗号分隔，自动搜索挂接）<input value={biliTopicsText} onChange={(e) => setBiliTopicsText(e.target.value)} placeholder="例：AI情报，人工智能" /></label>
            <label>标签（逗号分隔）<input value={biliTagsText} onChange={(e) => setBiliTagsText(e.target.value)} /></label>
            <label>分区<input value={cfg.bilibili.category} onChange={(e) => patchBili({ category: e.target.value })} /></label>
            <label>合集名（选填，留空不选）<input value={cfg.bilibili.collection} onChange={(e) => patchBili({ collection: e.target.value })} placeholder="输入你的 B站合集名称" /></label>
            <label>
              类型
              <select value={cfg.bilibili.copyright} onChange={(e) => patchBili({ copyright: e.target.value })}>
                <option value="original">自制</option>
                <option value="repost">转载</option>
              </select>
            </label>
            <label>
              创作声明
              <select value={cfg.bilibili.creation_statement} onChange={(e) => patchBili({ creation_statement: e.target.value })}>
                <option value="none">默认不选</option>
                <option value="ai">作者声明：包含 AI 创作</option>
                <option value="personal">作者声明：个人观点，仅供参考</option>
              </select>
            </label>
          </div>
        </div>

        <div className="dvp-card">
          <div className="dvp-card-head">
            <label className="dvp-check">
              <input type="checkbox" checked={selected.channels} onChange={(e) => setSelected({ ...selected, channels: e.target.checked })} />
              <strong>微信视频号（3:4 + 4:3 双封）</strong>
            </label>
            <label className="dvp-check">
              <input type="checkbox" checked={cfg.channels.auto_submit} onChange={(e) => patchCh({ auto_submit: e.target.checked })} />
              {cfg.channels.auto_submit ? "自动直发" : "填满待我点发"}
            </label>
          </div>
          <div className="dp-form">
            <label>短标题（≤16字）<input value={chShort} onChange={(e) => setChShort(e.target.value)} /></label>
            <label>正文描述<textarea rows={3} value={chBody} onChange={(e) => setChBody(e.target.value)} /></label>
            <label>#话题（逗号分隔，自动追加高亮）<input value={chTopicsText} onChange={(e) => setChTopicsText(e.target.value)} placeholder="例：AI，羊毛团日报" /></label>
            <label>合集名（选填）<input value={cfg.channels.collection} onChange={(e) => patchCh({ collection: e.target.value })} placeholder="输入视频号合集名称" /></label>
            <label className="dvp-check">
              <input type="checkbox" checked={cfg.channels.original} onChange={(e) => patchCh({ original: e.target.checked })} />
              自动勾选「声明原创」
            </label>
          </div>
        </div>

        <div className="dvp-card">
          <div className="dvp-card-head">
            <label className="dvp-check">
              <input type="checkbox" checked={selected.youtube} onChange={(e) => setSelected({ ...selected, youtube: e.target.checked })} />
              <strong>YouTube 繁中版（16:9 真JPEG + SRT）</strong>
            </label>
            <label className="dvp-check">
              <input type="checkbox" checked={cfg.youtube.auto_submit} onChange={(e) => patchYt({ auto_submit: e.target.checked })} />
              {cfg.youtube.auto_submit ? "自动直发" : "填满待我点发"}
            </label>
          </div>
          <div className="dp-form">
            <label>繁中標題<input value={ytTitle} onChange={(e) => setYtTitle(e.target.value)} /></label>
            <label>繁中簡介<textarea rows={3} value={ytDesc} onChange={(e) => setYtDesc(e.target.value)} /></label>
            <label>標籤（逗號分隔）<input value={ytTagsText} onChange={(e) => setYtTagsText(e.target.value)} /></label>
            <label>播放清單（選填）<input value={cfg.youtube.playlist} onChange={(e) => patchYt({ playlist: e.target.value })} placeholder="輸入 YouTube 播放列表名稱" /></label>
            <label>
              公開範圍
              <select value={cfg.youtube.visibility} onChange={(e) => patchYt({ visibility: e.target.value })}>
                <option value="public">公开（Public）</option>
                <option value="unlisted">不公开列出（Unlisted）</option>
                <option value="private">私享（Private）</option>
              </select>
            </label>
            <div className="dvp-checks-row">
              <label className="dvp-check">
                <input type="checkbox" checked={cfg.youtube.upload_subtitle} onChange={(e) => patchYt({ upload_subtitle: e.target.checked })} />
                自动上传繁中 .srt 字幕
              </label>
              <label className="dvp-check">
                <input type="checkbox" checked={!cfg.youtube.made_for_kids} onChange={(e) => patchYt({ made_for_kids: !e.target.checked })} />
                非面向儿童（YouTube 必填）
              </label>
            </div>
          </div>
        </div>

        <div className="dvp-card">
          <div className="dvp-card-head">
            <label className="dvp-check">
              <input type="checkbox" checked={selected.x} onChange={(e) => setSelected({ ...selected, x: e.target.checked })} />
              <strong>X 推特（X版 MP4 + 完整无外链随帖）</strong>
            </label>
            <label className="dvp-check">
              <input type="checkbox" checked={cfg.x.auto_submit} onChange={(e) => patchX({ auto_submit: e.target.checked })} />
              {cfg.x.auto_submit ? "自动直发" : "填满待我点发"}
            </label>
          </div>
          <div className="dp-form">
            <label>完整随帖正文<textarea rows={10} value={xText} onChange={(e) => setXText(e.target.value)} /></label>
          </div>
        </div>
      </div>

      {notice && <p className="ds-note">{notice}</p>}
      {errMsg && <p className="ds-note ds-note--danger" role="alert">{errMsg}</p>}

      {data.jobs.length > 0 && (
        <table className="tbl data-table">
          <thead>
            <tr>
              <th>#</th>
              <th>平台</th>
              <th>模式</th>
              <th>状态</th>
              <th>最新进度 / 发布链接</th>
              <th>更新时间</th>
              <th>操作</th>
            </tr>
          </thead>
          <tbody>
            {data.jobs.map((job) => {
              const meta = JOB_STATE_LABEL[job.state] || { text: job.state, tone: "neutral" as const };
              const lastStep = job.progress[job.progress.length - 1];
              const platLabel = PLATFORM_META.find((m) => m.id === job.platform)?.name || job.platform;
              return (
                <tr key={job.id}>
                  <td>#{job.id}</td>
                  <td>{platLabel}</td>
                  <td>{job.auto_submit ? "自动直发" : "预填待点发"}</td>
                  <td>
                    <Badge tone={meta.tone} dot>{meta.text}</Badge>
                  </td>
                  <td>
                    {job.published_url ? (
                      <a href={job.published_url} target="_blank" rel="noreferrer">{job.published_url}</a>
                    ) : (
                      job.error || lastStep?.message || "—"
                    )}
                  </td>
                  <td>{bjTime(job.updated_at)}</td>
                  <td>
                    {(job.state === "queued" || job.state === "claimed" || job.state === "running" || job.state === "awaiting_manual") && (
                      <Button size="sm" variant="danger" disabled={busy} onClick={() => cancelJob(job.id)}>
                        取消
                      </Button>
                    )}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      )}
    </Panel>
  );
}
