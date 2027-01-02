import React, { useEffect, useMemo, useState } from "react";
import { copyText } from "./clipboard";
import { bjTime } from "./controls";
import { Icon } from "./icons";
import { Badge, Button, EmptyState, PageHeader, Panel } from "./primitives";
import { WechatMpPanel } from "./wechat-mp-panel";

type SelectOption = { value: string; label: string };
type CoverSlotSpec = { key: string; label: string; ratio: string };
type CopyFieldSpec = {
  key: string;
  label: string;
  kind: "input" | "textarea";
  rows?: number;
  required?: boolean;
  max_len?: number;
  placeholder?: string;
  shared_key?: "title" | "shortTitle" | "desc" | "text";
};
type ExtraFieldSpec = {
  key: string;
  label: string;
  kind: "input" | "select" | "tags" | "checkbox";
  placeholder?: string;
  shared_key?: "topics" | "tags";
  invert_bool?: boolean;
  config_backed?: boolean;
  options?: SelectOption[];
};
type PlatformSpec = {
  id: string;
  name: string;
  subtitle: string;
  icon: string;
  status: "active" | "planned";
  media_types: string[];
  supports_schedule: boolean;
  supports_subtitle: boolean;
  video_slot: { required: boolean; label: string; hint?: string };
  cover_slots: CoverSlotSpec[];
  copy_fields: CopyFieldSpec[];
  extra_fields: ExtraFieldSpec[];
};

type BilibiliDefaults = {
  auto_submit: boolean;
  category: string;
  topics: string[];
  tags: string[];
  copyright: string;
  creation_statement: string;
  collection: string;
};
type ChannelsDefaults = {
  auto_submit: boolean;
  topics: string[];
  original: boolean;
  collection: string;
};
type YoutubeDefaults = {
  auto_submit: boolean;
  made_for_kids: boolean;
  visibility: string;
  upload_subtitle: boolean;
  playlist: string;
  tags: string[];
};
type XDefaults = { auto_submit: boolean };
type PublishConfig = {
  bilibili: BilibiliDefaults;
  channels: ChannelsDefaults;
  youtube: YoutubeDefaults;
  x: XDefaults;
};

type ScannedVideo = { rel: string; path: string; name: string; bytes: number; hint: string };
type ScannedImage = {
  rel: string;
  path: string;
  name: string;
  bytes: number;
  width: number;
  height: number;
  ratio: string;
  preview_url: string;
};
type ScannedSubtitle = { rel: string; path: string; name: string; bytes: number; lang_hint: string };
type ScannedText = { rel: string; path: string; name: string; bytes: number };
type SharedDraft = {
  title: string;
  shortTitle: string;
  desc: string;
  topics: string[];
  tags: string[];
};
type PlatformDraft = Record<string, unknown> & {
  video?: string;
  covers?: Record<string, string>;
  subtitle?: string;
  auto_submit?: boolean;
  pinned_comment?: string;
};
type ScanResult = {
  dir: string;
  label: string;
  mode: "publish_json" | "smart_scan";
  has_publish_json: boolean;
  videos: ScannedVideo[];
  images: ScannedImage[];
  subtitles: ScannedSubtitle[];
  texts: ScannedText[];
  shared: SharedDraft;
  drafts: Record<string, PlatformDraft>;
  recent_dirs?: RecentDir[];
};
type RecentDir = { dir: string; label: string; last_used_at: string };
type DailyShortcut = { day: string; label: string; dir: string; has_publish_json: boolean };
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
  payload?: Record<string, unknown>;
  published_url?: string | null;
  error?: string | null;
};
type ExtensionHealth = {
  available?: boolean;
  online?: boolean;
  state?: string;
  build_id?: string;
  last_seen_at?: string;
  heartbeat_age_seconds?: number | null;
  diagnostics?: {
    daily_video_publish?: {
      busy?: boolean;
      active_job_id?: number | null;
      last_error?: string | null;
      last_error_at?: string | null;
      normal_window_count?: number | null;
    };
  } | null;
};
type BrowserHealth = {
  state?: string;
  message?: string;
  extension?: ExtensionHealth;
  watchdog?: { available?: boolean; enabled?: boolean; state?: string; browser_pid?: number | null; detail?: string | null };
  normal_window_count?: number | null;
  lane_busy?: boolean | null;
  can_launch?: boolean;
};
type QueueHealth = {
  queued_count?: number;
  active_count?: number;
  oldest_id?: number;
  oldest_age_seconds?: number | null;
  state?: string;
  message?: string;
};
type OverviewData = {
  platforms: PlatformSpec[];
  config: PublishConfig;
  config_updated_at?: string | null;
  recent_dirs: RecentDir[];
  daily_shortcuts: DailyShortcut[];
  jobs: PublishJob[];
  browser?: BrowserHealth;
  queue?: QueueHealth;
};

const JOB_STATE_LABEL: Record<string, { text: string; tone: "neutral" | "info" | "success" | "warning" | "danger" }> = {
  queued: { text: "排队待领", tone: "info" },
  claimed: { text: "扩展已领", tone: "info" },
  running: { text: "上传填写中", tone: "info" },
  awaiting_manual: { text: "待你点发 / 过验证", tone: "warning" },
  published: { text: "已发布", tone: "success" },
  failed: { text: "执行失败", tone: "danger" },
  canceled: { text: "已取消", tone: "neutral" },
};

const BROWSER_STATE_LABEL: Record<string, { text: string; tone: "neutral" | "info" | "success" | "warning" | "danger" }> = {
  ready: { text: "可领取", tone: "success" },
  offline: { text: "离线", tone: "danger" },
  no_windows: { text: "无窗口", tone: "warning" },
  starting: { text: "正在拉起", tone: "warning" },
  blocked: { text: "已阻塞", tone: "danger" },
};

const QUEUE_STATE_LABEL: Record<string, { text: string; tone: "neutral" | "info" | "success" | "warning" | "danger" }> = {
  empty: { text: "无排队", tone: "neutral" },
  waiting: { text: "等待领取", tone: "info" },
  stalled: { text: "领取异常", tone: "danger" },
};

const WATCHDOG_STATE_LABEL: Record<string, string> = {
  running: "运行中",
  starting: "启动中",
  waiting: "等待守护上报",
  blocked: "已阻塞",
  disabled: "未启用",
  stale: "状态过期",
  error: "读取失败",
  unavailable: "不可用",
};

const splitList = (raw: string) =>
  raw
    .split(/[，,\s]+/)
    .map((s) => s.trim().replace(/^#+/, ""))
    .filter(Boolean);

const joinList = (val: unknown): string => {
  if (Array.isArray(val)) return val.map((x) => String(x)).filter(Boolean).join("，");
  return typeof val === "string" ? val : "";
};

const fmtMb = (bytes?: number) => {
  if (!bytes) return "0 MB";
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
};

const shortDir = (dir: string) => {
  const parts = dir.replace(/\\/g, "/").split("/").filter(Boolean);
  if (parts.length <= 3) return dir;
  return `…/${parts.slice(-3).join("/")}`;
};

function asStr(v: unknown, fallback = ""): string {
  return typeof v === "string" ? v : fallback;
}

function asBool(v: unknown, fallback = false): boolean {
  return typeof v === "boolean" ? v : fallback;
}

type PublisherShortcutInput = { dir: string; label: string; day?: string; last_used_at?: string };
type PublisherShortcut = { dir: string; label: string; day: string | null };

const SHORTCUT_DAY_RE = /(20\d{2}-\d{2}-\d{2})/;

function shortcutDayOf(item: PublisherShortcutInput): string | null {
  if (item.day && SHORTCUT_DAY_RE.test(item.day)) return item.day;
  return item.label.match(SHORTCUT_DAY_RE)?.[1] || item.dir.replace(/\\/g, "/").match(SHORTCUT_DAY_RE)?.[1] || null;
}

// 发布中心快捷目录只按业务日期倒序；daily_shortcuts 优先于 recent_dirs，
// 同日期只保留先出现（更权威）的目录，非日期目录稳定排在日期目录之后。
export function mergePublisherShortcuts(
  daily: PublisherShortcutInput[],
  recent: PublisherShortcutInput[],
  limit = 6
): PublisherShortcut[] {
  const seenDirs = new Set<string>();
  const seenDays = new Set<string>();
  const merged: (PublisherShortcut & { order: number })[] = [];
  const push = (item: PublisherShortcutInput, order: number) => {
    if (!item.dir || seenDirs.has(item.dir)) return;
    const day = shortcutDayOf(item);
    if (day && seenDays.has(day)) return;
    seenDirs.add(item.dir);
    if (day) seenDays.add(day);
    merged.push({ dir: item.dir, label: item.label, day, order });
  };
  daily.forEach((item, i) => push(item, i));
  recent.forEach((item, i) => push(item, daily.length + i));
  return merged
    .sort((a, b) => {
      if (a.day && b.day) return b.day.localeCompare(a.day) || a.order - b.order;
      if (a.day) return -1;
      if (b.day) return 1;
      return a.order - b.order;
    })
    .slice(0, limit)
    .map(({ dir, label, day }) => ({ dir, label, day }));
}

function relativeErrorTime(rawAt?: string | null, nowMs = Date.now()): string {
  const at = Date.parse(rawAt || "");
  if (!Number.isFinite(at)) return "时间未知";
  const seconds = Math.max(0, Math.floor((nowMs - at) / 1000));
  if (seconds < 60) return "刚刚";
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes} 分钟前`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} 小时前`;
  const days = Math.floor(hours / 24);
  if (days < 7) return `${days} 天前`;
  return new Date(at).toLocaleString("zh-CN", {
    timeZone: "Asia/Shanghai",
    month: "numeric",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
}

// 扩展车道诊断面向运营而不是开发者控制台：主文案说人话，
// 原始英文仍保留在次要文本与 title 里供排障。
export function publisherLaneErrorCopy(error: string, at?: string | null, nowMs = Date.now()) {
  const raw = String(error || "").trim();
  const when = relativeErrorTime(at, nowMs);
  const fetchBroken = /failed to fetch|networkerror|network error/i.test(raw);
  const detail = fetchBroken
    ? "发布扩展与工作台连接中断（常见于工作台重启/自动更新窗口），一般会自行恢复；持续出现请重新扫描目录后再试"
    : "视频发布车道报告了未分类错误；持续出现请重新扫描目录后再试，并按原始错误信息排障";
  return { when, detail, raw, text: `${when} · ${detail}` };
}

function BilibiliPinnedComment({ text, onCopy }: { text: string; onCopy: (text: string) => void }) {
  if (!text.trim()) return null;
  return (
    <section className="pub-pinned-comment" aria-label="B 站置顶时间戳评论">
      <div className="pub-pinned-comment__head">
        <div>
          <strong>B 站置顶时间戳评论</strong>
          <span>视频发布后粘贴为评论并置顶</span>
        </div>
        <Button size="sm" variant="primary" onClick={() => onCopy(text)}>
          <Icon name="file" />
          一键复制 B 站置顶评论
        </Button>
      </div>
      <pre>{text}</pre>
    </section>
  );
}

function PublisherToast({ text }: { text: string }) {
  if (!text) return null;
  return (
    <div className="pub-toast" role="status" aria-live="polite">
      <Icon name="check" />
      {text}
    </div>
  );
}

export function Publisher({ initialDir }: { initialDir?: string }) {
  const [overview, setOverview] = useState<OverviewData | null>(null);
  const [loadError, setLoadError] = useState("");
  const [dirInput, setDirInput] = useState(initialDir || "");
  const [scan, setScan] = useState<ScanResult | null>(null);
  const [scanning, setScanning] = useState(false);

  const [selected, setSelected] = useState<Record<string, boolean>>({});
  const [drafts, setDrafts] = useState<Record<string, PlatformDraft>>({});
  const [sharedTitle, setSharedTitle] = useState("");
  const [sharedShort, setSharedShort] = useState("");
  const [sharedDesc, setSharedDesc] = useState("");
  const [sharedTopics, setSharedTopics] = useState("");
  const [sharedTags, setSharedTags] = useState("");
  const [schedule, setSchedule] = useState("");

  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState("");
  const [copyToast, setCopyToast] = useState("");
  const [errMsg, setErrMsg] = useState("");
  const [manualUrls, setManualUrls] = useState<Record<number, string>>({});

  async function fetchOverview(quiet = false): Promise<OverviewData | null> {
    try {
      const res = await fetch("/api/publisher/overview");
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || `加载失败 (${res.status})`);
      setOverview(data as OverviewData);
      setSelected((prev) => {
        if (Object.keys(prev).length > 0) return prev;
        const init: Record<string, boolean> = {};
        for (const p of (data as OverviewData).platforms) {
          if (p.status === "active") init[p.id] = true;
        }
        return init;
      });
      if (!quiet) setLoadError("");
      return data as OverviewData;
    } catch (e) {
      if (!quiet) setLoadError((e as Error).message);
      return null;
    }
  }

  async function scanDir(targetDir: string) {
    const clean = targetDir.trim().replace(/^"|"$/g, "");
    if (!clean) {
      setErrMsg("请先输入或选择一个本地素材文件夹。");
      return;
    }
    setScanning(true);
    setErrMsg("");
    setNotice("");
    try {
      const res = await fetch("/api/publisher/scan", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ dir: clean }),
      });
      const out = await res.json();
      if (!res.ok) throw new Error(out.error || `扫描失败 (${res.status})`);
      const result = out as ScanResult;
      setDirInput(result.dir);
      setScan(result);
      setSharedTitle(result.shared.title || "");
      setSharedShort(result.shared.shortTitle || "");
      setSharedDesc(result.shared.desc || "");
      setSharedTopics(joinList(result.shared.topics));
      setSharedTags(joinList(result.shared.tags));

      // Normalize tag/topic fields to editable strings in draft state
      const normalized: Record<string, PlatformDraft> = {};
      for (const [pid, d] of Object.entries(result.drafts || {})) {
        const copy: PlatformDraft = { ...d, covers: { ...(d.covers || {}) } };
        if (Array.isArray(copy.topics)) copy.topics = joinList(copy.topics);
        if (Array.isArray(copy.tags)) copy.tags = joinList(copy.tags);
        normalized[pid] = copy;
      }
      setDrafts(normalized);
      if (result.recent_dirs) {
        setOverview((prev) => (prev ? { ...prev, recent_dirs: result.recent_dirs! } : prev));
      }
      setNotice(
        result.has_publish_json
          ? `已按 publish.json 载入目录：识别 ${result.videos.length} 个视频、${result.images.length} 张封面、${result.subtitles.length} 个字幕。`
          : `智能目录嗅探完成：识别 ${result.videos.length} 个视频、${result.images.length} 张封面（已按真实像素比例自动配对）、${result.subtitles.length} 个字幕、${result.texts.length} 份文案。`
      );
    } catch (e) {
      setErrMsg((e as Error).message);
    } finally {
      setScanning(false);
    }
  }

  useEffect(() => {
    let active = true;
    void fetchOverview().then((ov) => {
      if (!active || !ov) return;
      const autoDir =
        initialDir?.trim() ||
        ov.recent_dirs[0]?.dir ||
        ov.daily_shortcuts[0]?.dir ||
        "";
      if (autoDir) {
        setDirInput(autoDir);
        void scanDir(autoDir);
      }
    });
    return () => {
      active = false;
    };
  }, [initialDir]);

  // Poll jobs every 3 seconds whenever any publish job is active
  const hasActiveJobs = Boolean(
    overview?.jobs.some((j) => j.state === "queued" || j.state === "claimed" || j.state === "running")
  );
  useEffect(() => {
    if (!hasActiveJobs) return;
    const timer = window.setInterval(() => void fetchOverview(true), 3000);
    return () => window.clearInterval(timer);
  }, [hasActiveJobs]);

  useEffect(() => {
    if (!copyToast) return;
    const timer = window.setTimeout(() => setCopyToast(""), 2600);
    return () => window.clearTimeout(timer);
  }, [copyToast]);

  const activePlatforms = useMemo(
    () => (overview?.platforms || []).filter((p) => p.status === "active"),
    [overview]
  );
  const plannedPlatforms = useMemo(
    () => (overview?.platforms || []).filter((p) => p.status === "planned"),
    [overview]
  );
  const imageByPath = useMemo(() => {
    const m = new Map<string, ScannedImage>();
    for (const img of scan?.images || []) m.set(img.path, img);
    return m;
  }, [scan]);

  const selectedActiveIds = activePlatforms.filter((p) => selected[p.id]).map((p) => p.id);

  function patchDraft(pid: string, patch: Record<string, unknown>) {
    setDrafts((prev) => ({
      ...prev,
      [pid]: { ...(prev[pid] || {}), ...patch },
    }));
  }

  function patchCover(pid: string, slotKey: string, imgPath: string) {
    setDrafts((prev) => {
      const cur = prev[pid] || {};
      return {
        ...prev,
        [pid]: {
          ...cur,
          covers: { ...(cur.covers || {}), [slotKey]: imgPath },
        },
      };
    });
  }

  function copyPinnedComment(text: string) {
    copyText(text)
      .then(() => setCopyToast("B 站置顶评论已复制"))
      .catch(() => setErrMsg("复制 B 站置顶评论失败，请检查浏览器剪贴板权限"));
  }

  function applySharedToSelected() {
    if (!selectedActiveIds.length) {
      setErrMsg("请先勾选至少一个目标平台。");
      return;
    }
    setErrMsg("");
    const combinedText = sharedDesc.trim()
      ? `${sharedTitle.trim()}\n\n${sharedDesc.trim()}`
      : sharedTitle.trim();
    const sharedMap: Record<string, string> = {
      title: sharedTitle,
      shortTitle: sharedShort || sharedTitle.slice(0, 16),
      desc: sharedDesc,
      text: combinedText,
      topics: sharedTopics,
      tags: sharedTags,
    };
    setDrafts((prev) => {
      const next = { ...prev };
      for (const plat of activePlatforms) {
        if (!selected[plat.id]) continue;
        const cur: PlatformDraft = { ...(next[plat.id] || {}) };
        for (const f of plat.copy_fields) {
          if (f.shared_key && sharedMap[f.shared_key] !== undefined) {
            cur[f.key] = f.max_len ? sharedMap[f.shared_key].slice(0, f.max_len) : sharedMap[f.shared_key];
          }
        }
        for (const f of plat.extra_fields) {
          if (f.shared_key && sharedMap[f.shared_key] !== undefined) {
            cur[f.key] = sharedMap[f.shared_key];
          }
        }
        next[plat.id] = cur;
      }
      return next;
    });
    setNotice(`已将通用文案同步到 ${selectedActiveIds.length} 个已勾选平台（视频与封面配对保持不变）。`);
  }

  async function pickFolder() {
    setBusy(true);
    setErrMsg("");
    try {
      const res = await fetch("/api/publisher/pick-dir", { method: "POST" });
      const out = await res.json();
      if (!res.ok) throw new Error(out.error || `打开目录选择器失败 (${res.status})`);
      if (out.dir) {
        setDirInput(out.dir);
        await scanDir(out.dir);
      }
    } catch (e) {
      setErrMsg((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function saveDefaults() {
    if (!overview) return;
    setBusy(true);
    setErrMsg("");
    setNotice("");
    try {
      const bili = drafts.bilibili || {};
      const ch = drafts.channels || {};
      const yt = drafts.youtube || {};
      const x = drafts.x || {};
      const cfg: PublishConfig = {
        bilibili: {
          auto_submit: asBool(bili.auto_submit, overview.config.bilibili.auto_submit),
          category: asStr(bili.category, overview.config.bilibili.category),
          topics: splitList(joinList(bili.topics)),
          tags: splitList(joinList(bili.tags)),
          copyright: asStr(bili.copyright, overview.config.bilibili.copyright),
          creation_statement: asStr(bili.creation_statement, overview.config.bilibili.creation_statement),
          collection: asStr(bili.collection, overview.config.bilibili.collection),
        },
        channels: {
          auto_submit: asBool(ch.auto_submit, overview.config.channels.auto_submit),
          topics: splitList(joinList(ch.topics)),
          original: asBool(ch.original, overview.config.channels.original),
          collection: asStr(ch.collection, overview.config.channels.collection),
        },
        youtube: {
          auto_submit: asBool(yt.auto_submit, overview.config.youtube.auto_submit),
          made_for_kids: asBool(yt.made_for_kids, overview.config.youtube.made_for_kids),
          visibility: asStr(yt.visibility, overview.config.youtube.visibility),
          upload_subtitle: asBool(yt.upload_subtitle, overview.config.youtube.upload_subtitle),
          playlist: asStr(yt.playlist, overview.config.youtube.playlist),
          tags: splitList(joinList(yt.tags)),
        },
        x: {
          auto_submit: asBool(x.auto_submit, overview.config.x.auto_submit),
        },
      };
      const res = await fetch("/api/daily-video-publish/config", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ config: cfg }),
      });
      const out = await res.json();
      if (!res.ok) throw new Error(out.error || `保存默认配置失败 (${res.status})`);
      setOverview((prev) => (prev ? { ...prev, config: out.config, config_updated_at: out.updated_at } : prev));
      setNotice("已保存各平台默认参数与自动直发开关，后续扫描任意目录都会自动沿用。");
    } catch (e) {
      setErrMsg((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function dispatchSelected() {
    if (!scan) {
      setErrMsg("请先扫描一个本地素材目录。");
      return;
    }
    if (!selectedActiveIds.length) {
      setErrMsg("请至少勾选一个要发布的平台。");
      return;
    }
    setBusy(true);
    setErrMsg("");
    setNotice("");
    try {
      const payloads: Record<string, Record<string, unknown>> = {};
      for (const plat of activePlatforms) {
        if (!selected[plat.id]) continue;
        const d = drafts[plat.id] || {};
        const p: Record<string, unknown> = {
          auto_submit: asBool(d.auto_submit, false),
          video: asStr(d.video),
          covers: d.covers || {},
        };
        if (plat.supports_subtitle) {
          p.subtitle = asStr(d.subtitle);
        }
        for (const f of plat.copy_fields) {
          p[f.key] = asStr(d[f.key]);
        }
        for (const f of plat.extra_fields) {
          if (f.kind === "tags") {
            p[f.key] = splitList(joinList(d[f.key]));
          } else if (f.kind === "checkbox") {
            p[f.key] = asBool(d[f.key], false);
          } else {
            p[f.key] = asStr(d[f.key]);
          }
        }
        if (plat.id === "bilibili" && asStr(d.pinned_comment).trim()) {
          p.pinned_comment = asStr(d.pinned_comment);
        }
        payloads[plat.id] = p;
      }

      const res = await fetch("/api/publisher/dispatch", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          dir: scan.dir,
          platforms: selectedActiveIds,
          schedule: schedule.trim() || null,
          payloads,
        }),
      });
      const out = await res.json();
      if (!res.ok) throw new Error(out.error || `派发失败 (${res.status})`);
      setOverview((prev) => (prev ? {
        ...prev,
        jobs: out.jobs || prev.jobs,
        browser: out.browser || prev.browser,
        queue: out.queue || prev.queue,
      } : prev));
      const browserState = typeof out.browser?.state === "string" ? out.browser.state : "";
      const laneReady = browserState === "ready" || browserState === "no_windows";
      const browserHint = laneReady
        ? "下方每 3 秒自动刷新实时进度。"
        : `注意：${out.browser?.message || "受管 Chrome 当前不可领取"}；请在上方“受管 Chrome 与领取链路”中点击一键拉起或按提示处理。`;
      setNotice(`已向受管 Chrome 派发 ${selectedActiveIds.length} 个平台发布任务。${browserHint}`);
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
      const res = await fetch(`/api/publisher/jobs/${id}/cancel`, { method: "POST" });
      const out = await res.json();
      if (!res.ok) throw new Error(out.error || `取消失败 (${res.status})`);
      setOverview((prev) => (prev ? { ...prev, jobs: out.jobs || prev.jobs } : prev));
    } catch (e) {
      setErrMsg((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function retryJob(id: number) {
    setBusy(true);
    setErrMsg("");
    try {
      const res = await fetch(`/api/publisher/jobs/${id}/retry`, { method: "POST" });
      const out = await res.json();
      if (!res.ok) throw new Error(out.error || `重发失败 (${res.status})`);
      setOverview((prev) => (prev ? { ...prev, jobs: out.jobs || prev.jobs } : prev));
      setNotice(`任务 #${id} 已重新入队（新任务 #${out.new_id}），等待受管 Chrome 领取。`);
    } catch (e) {
      setErrMsg((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function confirmManualPublished(job: PublishJob) {
    const url = (manualUrls[job.id] || "").trim();
    if (!url) {
      setErrMsg(`请先粘贴 #${job.id} 在 ${platformName(job.platform)} 的公开链接。`);
      return;
    }
    setBusy(true);
    setErrMsg("");
    setNotice("");
    try {
      const res = await fetch(`/api/publisher/jobs/${job.id}/reconcile`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          segment_index: 0,
          resolution: "confirmed_published",
          published_url: url,
          note: "发布中心人工核对后回填公开链接",
        }),
      });
      const out = await res.json();
      if (!res.ok) throw new Error(out.error || `回填失败 (${res.status})`);
      setOverview((prev) => (
        prev
          ? { ...prev, jobs: prev.jobs.map((item) => (item.id === job.id ? { ...item, ...(out.job || {}) } : item)) }
          : prev
      ));
      setManualUrls((prev) => ({ ...prev, [job.id]: "" }));
      setNotice(`#${job.id} 已登记为 published；官网 /videos 同步台账与写手任务已幂等派生。`);
    } catch (e) {
      setErrMsg((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function launchManagedChrome() {
    setBusy(true);
    setErrMsg("");
    setNotice("");
    try {
      const res = await fetch("/api/workbench-host/chrome-watchdog", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ enabled: true, restart: true }),
      });
      const out = await res.json();
      if (!res.ok) throw new Error(out.error || `拉起受管 Chrome 失败 (${res.status})`);
      setNotice(out.state === "running" ? "受管 Chrome 已在运行，扩展会在下一次轮询领取任务。" : "已开启受管 Chrome 守护保活，正在拉起浏览器，请稍候。");
      await fetchOverview(true);
    } catch (e) {
      setErrMsg((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  if (loadError) {
    return (
      <div className="view" data-view="publisher">
        <PageHeader title="发布中心" subtitle="任意本地目录智能识别 · 多平台分发" />
        <Panel>
          <p className="ds-note ds-note--danger" role="alert">读取发布中心配置失败：{loadError}</p>
        </Panel>
      </div>
    );
  }

  if (!overview) {
    return (
      <div className="view" data-view="publisher">
        <PageHeader title="发布中心" subtitle="任意本地目录智能识别 · 多平台分发" />
        <Panel>
          <EmptyState text="正在加载平台插件注册表与历史任务…" />
        </Panel>
      </div>
    );
  }

  const platformName = (id: string) => overview.platforms.find((p) => p.id === id)?.name || id;
  const browser = overview.browser;
  const queue = overview.queue;
  const browserMeta = BROWSER_STATE_LABEL[browser?.state || ""] || { text: "状态未知", tone: "neutral" as const };
  const queueMeta = QUEUE_STATE_LABEL[queue?.state || ""] || { text: "队列未知", tone: "neutral" as const };
  const heartbeatSeconds = browser?.extension?.heartbeat_age_seconds;
  const laneDiagnostics = browser?.extension?.diagnostics?.daily_video_publish;
  const laneError = laneDiagnostics?.last_error;
  const laneErrorCopy = laneError ? publisherLaneErrorCopy(laneError, laneDiagnostics?.last_error_at) : null;
  const shortcutItems = mergePublisherShortcuts(overview.daily_shortcuts, overview.recent_dirs);
  const browserNeedsAttention = browser?.state === "offline" || browser?.state === "blocked" || queue?.state === "stalled";

  return (
    <div className="view" data-view="publisher">
      <PageHeader
        title="发布中心"
        subtitle="指定任意本地目录自动识别视频、封面比例、字幕与文案 · 受管 Chrome 多平台分发"
        actions={
          <div className="ds-inline-actions">
            <Button size="sm" disabled={busy} onClick={saveDefaults}>
              保存平台默认配置
            </Button>
            <Button size="sm" variant="primary" disabled={busy || !scan || !selectedActiveIds.length} onClick={dispatchSelected}>
              发布所选平台（{selectedActiveIds.length}）
            </Button>
          </div>
        }
      />

      <Panel
        title="受管 Chrome 与领取链路"
        meta={<Badge tone={browserMeta.tone} dot>{browserMeta.text}</Badge>}
        actions={
          <div className="ds-inline-actions">
            {browser?.can_launch && browser.state !== "ready" && browser.state !== "no_windows" && (
              <Button size="sm" variant="primary" disabled={busy} onClick={() => void launchManagedChrome()}>
                一键拉起受管 Chrome
              </Button>
            )}
            <Button size="sm" disabled={busy} onClick={() => void fetchOverview()}>
              刷新链路状态
            </Button>
          </div>
        }
      >
        <div className="pub-summary-row">
          <Badge tone={browser?.extension?.online ? "success" : "danger"}>
            扩展心跳 · {browser?.extension?.available ? (typeof heartbeatSeconds === "number" ? `${heartbeatSeconds}s 前` : "未知") : "从未上报"}
          </Badge>
          <Badge tone={browser?.normal_window_count === 0 ? "warning" : "info"}>
            正常窗口 · {typeof browser?.normal_window_count === "number" ? `${browser.normal_window_count} 个` : "未上报"}
          </Badge>
          <Badge tone={browser?.watchdog?.state === "running" ? "success" : browser?.watchdog?.state === "blocked" ? "danger" : "neutral"}>
            守护保活 · {WATCHDOG_STATE_LABEL[browser?.watchdog?.state || ""] || "不可用"}
          </Badge>
          <Badge tone={browser?.lane_busy ? "info" : "neutral"}>
            发布车道 · {browser?.lane_busy ? "执行中" : browser?.lane_busy === false ? "空闲" : "未上报"}
          </Badge>
          <Badge tone={queueMeta.tone} dot={queue?.state === "stalled"}>
            队列 · {queueMeta.text}{typeof queue?.queued_count === "number" ? `（${queue.queued_count}）` : ""}
          </Badge>
        </div>
        <p className={browserNeedsAttention ? "ds-note ds-note--danger" : "ds-note"} role={browserNeedsAttention ? "alert" : "status"}>
          {browser?.message || "正在读取受管 Chrome 扩展心跳与守护状态。"}
        </p>
        {queue?.state !== "empty" && queue?.message && (
          <p className={queue?.state === "stalled" ? "ds-note ds-note--danger" : "ds-note"} role={queue?.state === "stalled" ? "alert" : "status"}>
            {queue.message}
          </p>
        )}
        {laneErrorCopy && (
          <p className="ds-note ds-note--danger" title={`原始错误：${laneErrorCopy.raw}`}>
            视频发布车道最近错误：{laneErrorCopy.text}
            {laneErrorCopy.raw && <span className="pub-error-raw">原始信息：{laneErrorCopy.raw}</span>}
          </p>
        )}
        {browser && !browser.can_launch && (
          <p className="ds-note ds-note--danger">
            当前工作台实例未接入受管 Chrome 守护，无法代为一键拉起；请手动打开受管 Chrome 或改用受管宿主实例后点击“刷新链路状态”。
          </p>
        )}
      </Panel>

      <Panel
        title="1. 素材目录与智能识别"
        meta={
          scan ? (
            <Badge tone={scan.has_publish_json ? "success" : "info"} dot>
              {scan.has_publish_json ? "publish.json 精确载入" : "智能目录嗅探"}
            </Badge>
          ) : (
            <Badge tone="neutral">待选择目录</Badge>
          )
        }
      >
        <div className="pub-dir-bar">
          <input
            aria-label="本地素材目录路径"
            value={dirInput}
            onChange={(e) => setDirInput(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") void scanDir(dirInput);
            }}
            placeholder="粘贴或选择任意本地文件夹路径，如 G:/Yangmao-Media/video/... 或 J:/项目素材"
          />
          <Button size="sm" disabled={busy || scanning} onClick={pickFolder}>
            选择文件夹…
          </Button>
          <Button size="sm" variant="primary" disabled={busy || scanning || !dirInput.trim()} onClick={() => void scanDir(dirInput)}>
            {scanning ? "扫描中…" : "扫描识别"}
          </Button>
        </div>

        {(overview.daily_shortcuts.length > 0 || overview.recent_dirs.length > 0) && (
          <div className="pub-shortcuts">
            <span className="pub-shortcuts-label">快捷目录：</span>
            {shortcutItems.map((s) => (
              <button
                type="button"
                key={`shortcut-${s.dir}`}
                className={scan?.dir === s.dir ? "pub-chip pub-chip--active" : "pub-chip"}
                title={s.dir}
                onClick={() => void scanDir(s.dir)}
              >
                {s.label}
              </button>
            ))}
          </div>
        )}

        {scan ? (
          <>
            <div className="pub-summary-row">
              <Badge tone={scan.videos.length > 0 ? "success" : "danger"}>视频 · {scan.videos.length} 个</Badge>
              <Badge tone={scan.images.length > 0 ? "success" : "warning"}>封面图 · {scan.images.length} 张</Badge>
              <Badge tone={scan.subtitles.length > 0 ? "success" : "neutral"}>字幕 · {scan.subtitles.length} 个</Badge>
              <Badge tone="neutral">文案文件 · {scan.texts.length} 份</Badge>
              <span className="ds-note">{scan.dir}</span>
            </div>

            {scan.images.length > 0 && (
              <div className="pub-thumb-strip">
                {scan.images.map((img) => (
                  <div className="pub-thumb-card" key={img.path} title={img.rel}>
                    <div className="pub-thumb-frame">
                      <img src={img.preview_url} alt={img.name} loading="lazy" />
                    </div>
                    <div className="pub-thumb-meta">
                      <span className="pub-thumb-name">{img.name}</span>
                      <div className="pub-thumb-dims">
                        <span>{img.width && img.height ? `${img.width}×${img.height}` : fmtMb(img.bytes)}</span>
                        <Badge tone="info">{img.ratio}</Badge>
                      </div>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </>
        ) : (
          <EmptyState text="输入任意包含视频/封面/文案的本地文件夹路径，或点击上方快捷目录开始识别。" />
        )}
      </Panel>

      <Panel
        title="2. 通用草稿与定时（一处编辑，可一键同步到已勾选平台）"
        actions={
          <Button size="sm" disabled={!scan || !selectedActiveIds.length} onClick={applySharedToSelected}>
            同步通用文案到已勾选平台
          </Button>
        }
      >
        <div className="ds-grid-2 pub-form">
          <div>
            <label>
              通用标题
              <input value={sharedTitle} onChange={(e) => setSharedTitle(e.target.value)} placeholder="主标题（同步到 B站 / YouTube 等）" />
            </label>
            <label>
              通用短标题（≤16字）
              <input value={sharedShort} onChange={(e) => setSharedShort(e.target.value)} placeholder="视频号等平台短标题" />
            </label>
            <label>
              统一预定时发布（可选，北京时间 YYYY-MM-DD HH:mm，留空则立即发布）
              <input value={schedule} onChange={(e) => setSchedule(e.target.value)} placeholder="例如：2026-12-27 08:00" />
            </label>
          </div>
          <div>
            <label>
              通用简介 / 正文
              <textarea rows={4} value={sharedDesc} onChange={(e) => setSharedDesc(e.target.value)} placeholder="通用简介或正文（可同步后按平台单独微调）" />
            </label>
            <div className="ds-grid-2">
              <label>
                通用话题（逗号分隔）
                <input value={sharedTopics} onChange={(e) => setSharedTopics(e.target.value)} placeholder="例：AI，效率工具" />
              </label>
              <label>
                通用标签（逗号分隔）
                <input value={sharedTags} onChange={(e) => setSharedTags(e.target.value)} placeholder="例：AI，科技，教程" />
              </label>
            </div>
          </div>
        </div>
      </Panel>

      <Panel
        title="3. 目标平台配置（Schema 插件化注册表）"
        meta={
          <Badge tone="info">
            已接入 {activePlatforms.length} 平台 · 预留 {plannedPlatforms.length} 扩展槽
          </Badge>
        }
      >
        <div className="ds-grid-2">
          {activePlatforms.map((plat) => {
            const isChecked = Boolean(selected[plat.id]);
            const d = drafts[plat.id] || {};
            const autoSubmit = asBool(d.auto_submit, false);
            const checkboxFields = plat.extra_fields.filter((f) => f.kind === "checkbox");
            const regularExtras = plat.extra_fields.filter((f) => f.kind !== "checkbox");

            return (
              <div key={plat.id} className={isChecked ? "pub-card" : "pub-card pub-card--dim"}>
                <div className="pub-card-head">
                  <label className="pub-check">
                    <input
                      type="checkbox"
                      checked={isChecked}
                      onChange={(e) => setSelected({ ...selected, [plat.id]: e.target.checked })}
                    />
                    <span className="pub-card-title">
                      <Icon name={plat.icon} />
                      <strong>{plat.name}</strong>
                      <span className="pub-card-sub">{plat.subtitle}</span>
                    </span>
                  </label>
                  <label className="pub-check">
                    <input
                      type="checkbox"
                      checked={autoSubmit}
                      onChange={(e) => patchDraft(plat.id, { auto_submit: e.target.checked })}
                    />
                    {autoSubmit ? "自动直发" : "填满待我点发"}
                  </label>
                </div>

                {plat.id === "bilibili" && (
                  <BilibiliPinnedComment text={asStr(d.pinned_comment)} onCopy={copyPinnedComment} />
                )}

                <div className="pub-form">
                  <div className="pub-media-slots">
                    <label>
                      {plat.video_slot.label}
                      <select
                        value={asStr(d.video)}
                        onChange={(e) => patchDraft(plat.id, { video: e.target.value })}
                      >
                        <option value="">{scan?.videos.length ? "— 选择视频文件 —" : "目录中未发现视频文件"}</option>
                        {(scan?.videos || []).map((v) => (
                          <option key={v.path} value={v.path}>
                            {v.rel}（{fmtMb(v.bytes)}）
                          </option>
                        ))}
                      </select>
                    </label>

                    {plat.cover_slots.map((slot) => {
                      const chosenPath = asStr(d.covers?.[slot.key]);
                      const chosenImg = chosenPath ? imageByPath.get(chosenPath) : undefined;
                      return (
                        <div className="pub-cover-slot-row" key={slot.key}>
                          <label>
                            {slot.label}
                            <select
                              value={chosenPath}
                              onChange={(e) => patchCover(plat.id, slot.key, e.target.value)}
                            >
                              <option value="">不传此封面</option>
                              {(scan?.images || []).map((img) => (
                                <option key={img.path} value={img.path}>
                                  {img.rel}（{img.width && img.height ? `${img.width}×${img.height} · ` : ""}{img.ratio}）
                                </option>
                              ))}
                            </select>
                          </label>
                          {chosenImg && (
                            <div className="pub-slot-thumb" title={`${chosenImg.name} (${chosenImg.ratio})`}>
                              <img src={chosenImg.preview_url} alt={slot.label} />
                            </div>
                          )}
                        </div>
                      );
                    })}

                    {plat.supports_subtitle && (
                      <label>
                        字幕文件（.srt / .vtt）
                        <select
                          value={asStr(d.subtitle)}
                          onChange={(e) => patchDraft(plat.id, { subtitle: e.target.value })}
                        >
                          <option value="">不上传字幕</option>
                          {(scan?.subtitles || []).map((sub) => (
                            <option key={sub.path} value={sub.path}>
                              {sub.rel}（{fmtMb(sub.bytes)}）
                            </option>
                          ))}
                        </select>
                      </label>
                    )}
                  </div>

                  {plat.copy_fields.map((f) => (
                    <label key={f.key}>
                      {f.label}
                      {f.kind === "textarea" ? (
                        <textarea
                          rows={f.rows || 3}
                          value={asStr(d[f.key])}
                          placeholder={f.placeholder}
                          onChange={(e) => patchDraft(plat.id, { [f.key]: e.target.value })}
                        />
                      ) : (
                        <input
                          value={asStr(d[f.key])}
                          placeholder={f.placeholder}
                          onChange={(e) => patchDraft(plat.id, { [f.key]: e.target.value })}
                        />
                      )}
                    </label>
                  ))}

                  {regularExtras.map((f) => (
                    <label key={f.key}>
                      {f.label}
                      {f.kind === "select" ? (
                        <select
                          value={asStr(d[f.key])}
                          onChange={(e) => patchDraft(plat.id, { [f.key]: e.target.value })}
                        >
                          {(f.options || []).map((opt) => (
                            <option key={opt.value} value={opt.value}>
                              {opt.label}
                            </option>
                          ))}
                        </select>
                      ) : (
                        <input
                          value={joinList(d[f.key])}
                          placeholder={f.placeholder}
                          onChange={(e) => patchDraft(plat.id, { [f.key]: e.target.value })}
                        />
                      )}
                    </label>
                  ))}

                  {checkboxFields.length > 0 && (
                    <div className="pub-checks-row">
                      {checkboxFields.map((f) => {
                        const rawVal = asBool(d[f.key], false);
                        const checked = f.invert_bool ? !rawVal : rawVal;
                        return (
                          <label className="pub-check" key={f.key}>
                            <input
                              type="checkbox"
                              checked={checked}
                              onChange={(e) =>
                                patchDraft(plat.id, { [f.key]: f.invert_bool ? !e.target.checked : e.target.checked })
                              }
                            />
                            {f.label}
                          </label>
                        );
                      })}
                    </div>
                  )}
                </div>
              </div>
            );
          })}
        </div>

        {plannedPlatforms.length > 0 && (
          <div className="pub-planned-strip">
            <span className="pub-shortcuts-label">可扩展平台插件槽（统一 Schema 驱动，后续加扩展适配器即自动激活）：</span>
            {plannedPlatforms.map((p) => (
              <span className="pub-planned-item" key={p.id}>
                <Icon name={p.icon} />
                {p.name}
                <Badge tone="neutral">预留</Badge>
              </span>
            ))}
          </div>
        )}

        {notice && <p className="ds-note">{notice}</p>}
        {errMsg && <p className="ds-note ds-note--danger" role="alert">{errMsg}</p>}
      </Panel>

      <WechatMpPanel />

      <Panel
        title="4. 发布任务队列与历史"
        meta={<Badge tone={hasActiveJobs ? "info" : "neutral"} dot={hasActiveJobs}>{overview.jobs.length} 条记录</Badge>}
        actions={
          <Button size="sm" disabled={busy} onClick={() => void fetchOverview()}>
            刷新状态
          </Button>
        }
      >
        {overview.jobs.length === 0 ? (
          <EmptyState text="还没有通过发布中心派发过任务；扫描任意目录并点击「发布所选平台」后，这里会实时追踪各平台上传与发布状态。" />
        ) : (
          <table className="tbl data-table">
            <thead>
              <tr>
                <th>#</th>
                <th>来源目录</th>
                <th>平台</th>
                <th>模式</th>
                <th>状态</th>
                <th>最新进度 / 发布链接</th>
                <th>更新时间</th>
                <th>操作</th>
              </tr>
            </thead>
            <tbody>
              {overview.jobs.map((job) => {
                const meta = JOB_STATE_LABEL[job.state] || { text: job.state, tone: "neutral" as const };
                const lastStep = job.progress[job.progress.length - 1];
                const canCancel = ["queued", "claimed", "running", "awaiting_manual"].includes(job.state);
                const canRetry = ["failed", "canceled", "awaiting_manual"].includes(job.state);
                return (
                  <tr key={job.id}>
                    <td>#{job.id}</td>
                    <td title={job.delivery_dir}>
                      <div className="pub-job-dir">{shortDir(job.delivery_dir)}</div>
                    </td>
                    <td>{platformName(job.platform)}</td>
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
                      <div className="ds-inline-actions">
                        {canCancel && (
                          <Button size="sm" variant="danger" disabled={busy} onClick={() => void cancelJob(job.id)}>
                            取消
                          </Button>
                        )}
                        {canRetry && (
                          <Button size="sm" disabled={busy} onClick={() => void retryJob(job.id)}>
                            重发
                          </Button>
                        )}
                      </div>
                      {job.platform !== "x" && ["awaiting_manual", "failed", "canceled"].includes(job.state) && (
                        <div className="pub-manual-url">
                          <input
                            value={manualUrls[job.id] || ""}
                            onChange={(e) => setManualUrls((prev) => ({ ...prev, [job.id]: e.target.value }))}
                            placeholder="人工已发？粘贴公开 URL"
                            aria-label={`任务 ${job.id} 公开链接`}
                          />
                          <Button size="sm" variant="primary" disabled={busy} onClick={() => void confirmManualPublished(job)}>
                            回填已发
                          </Button>
                        </div>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
      </Panel>
      <PublisherToast text={copyToast} />
    </div>
  );
}
