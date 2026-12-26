import React, { useState } from "react";
import { useRead } from "./controls";
import { Badge, Button, EmptyState, LinkAction, Panel } from "./primitives";

type AssetRef = { rel: string; path: string; exists: boolean; bytes: number };
type PublishJob = { id: number; platform: string; state: string };
type DayPublishData = {
  day: string;
  delivery_dir: string | null;
  has_publish_json: boolean;
  assets: Record<string, AssetRef> | null;
  jobs: PublishJob[];
};

const mb = (bytes?: number) => (bytes ? `${(bytes / (1024 * 1024)).toFixed(1)} MB` : "缺失");

export function DailyVideoPublishPanel({ date }: { date: string }) {
  const [tick, setTick] = useState(0);
  const { data, error } = useRead<DayPublishData>(`/api/days/${date}/daily-video-publish`, tick);

  if (error) {
    return (
      <Panel title="多平台视频发布入口">
        <p className="ds-note ds-note--danger" role="alert">读取当日成片交付状态失败：{error}</p>
      </Panel>
    );
  }
  if (!data) {
    return (
      <Panel title="多平台视频发布入口">
        <EmptyState text="正在检查当日成片交付目录…" />
      </Panel>
    );
  }

  const assets = data.assets;
  const pubHref = data.delivery_dir
    ? `?view=publisher&date=${encodeURIComponent(date)}&dir=${encodeURIComponent(data.delivery_dir)}`
    : `?view=publisher&date=${encodeURIComponent(date)}`;
  const activeCount = data.jobs.filter((j) => ["queued", "claimed", "running"].includes(j.state)).length;
  const doneCount = data.jobs.filter((j) => j.state === "published").length;

  return (
    <Panel
      title="多平台视频发布（已升级至独立「发布中心」）"
      meta={
        data.delivery_dir ? (
          <Badge tone={data.has_publish_json ? "success" : "info"} dot>
            {data.has_publish_json ? "今日成片就绪 · publish.json" : "今日成片目录已发现"}
          </Badge>
        ) : (
          <Badge tone="warning">今日尚无成片交付目录</Badge>
        )
      }
      actions={
        <div className="ds-inline-actions">
          <Button size="sm" onClick={() => setTick((t) => t + 1)}>
            重新扫描
          </Button>
          <LinkAction size="sm" variant="primary" href={pubHref}>
            {data.delivery_dir ? "在发布中心装填今日成片 →" : "前往发布中心 →"}
          </LinkAction>
        </div>
      }
    >
      {data.delivery_dir ? (
        <>
          <p className="ds-note">
            交付目录：{data.delivery_dir}
            {data.jobs.length > 0 ? ` · 本日已有 ${data.jobs.length} 条发布记录（已发布 ${doneCount}，在途 ${activeCount}）` : ""}
          </p>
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
        <EmptyState text={`未在 G:/Yangmao-Media/video/${date}-daily 下找到成片交付目录；你也可以直接前往「发布中心」指定任意本地文件夹发布。`} />
      )}
    </Panel>
  );
}
