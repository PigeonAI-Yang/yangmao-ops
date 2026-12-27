use crate::{connection, connection_read, invalid, same_host, valid_day, ApiResult, App};
use anyhow::{anyhow, ensure, Result};
use axum::{
    extract::{Path, Query, State},
    http::{header, HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    Json,
};
use chrono::{Duration, Utc};
use rusqlite::{params, Connection, OptionalExtension, TransactionBehavior};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    collections::{BTreeMap, HashMap},
    fs,
    io::Read,
    path::{Path as FsPath, PathBuf},
    sync::Arc,
};

const MEDIA_ROOT: &str = "G:/Yangmao-Media/video";
const PLATFORMS: [&str; 4] = ["bilibili", "channels", "youtube", "x"];

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(default)]
pub struct BilibiliDefaults {
    pub auto_submit: bool,
    pub category: String,
    pub topics: Vec<String>,
    pub tags: Vec<String>,
    pub copyright: String,
    pub creation_statement: String,
    pub collection: String,
}

impl Default for BilibiliDefaults {
    fn default() -> Self {
        Self {
            auto_submit: false,
            category: "人工智能".into(),
            topics: vec![],
            tags: vec!["羊毛团日报".into(), "AI".into(), "人工智能".into()],
            copyright: "original".into(),
            creation_statement: "none".into(),
            collection: String::new(),
        }
    }
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(default)]
pub struct ChannelsDefaults {
    pub auto_submit: bool,
    pub topics: Vec<String>,
    pub original: bool,
    pub collection: String,
}

impl Default for ChannelsDefaults {
    fn default() -> Self {
        Self {
            auto_submit: false,
            topics: vec!["AI".into(), "羊毛团日报".into()],
            original: true,
            collection: String::new(),
        }
    }
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(default)]
pub struct YoutubeDefaults {
    pub auto_submit: bool,
    pub made_for_kids: bool,
    pub visibility: String,
    pub upload_subtitle: bool,
    pub playlist: String,
    pub tags: Vec<String>,
}

impl Default for YoutubeDefaults {
    fn default() -> Self {
        Self {
            auto_submit: true,
            made_for_kids: false,
            visibility: "public".into(),
            upload_subtitle: true,
            playlist: String::new(),
            tags: vec!["AI".into(), "羊毛團日報".into()],
        }
    }
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(default)]
pub struct XDefaults {
    pub auto_submit: bool,
}

impl Default for XDefaults {
    fn default() -> Self {
        Self { auto_submit: true }
    }
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(default)]
pub struct DailyVideoPublishConfig {
    pub bilibili: BilibiliDefaults,
    pub channels: ChannelsDefaults,
    pub youtube: YoutubeDefaults,
    pub x: XDefaults,
}

pub fn schema(c: &Connection) -> Result<()> {
    c.execute_batch(
        "CREATE TABLE IF NOT EXISTS daily_video_publish_config(
            id INTEGER PRIMARY KEY CHECK(id=1),
            updated_at TEXT NOT NULL,
            config_json TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS daily_video_publish_jobs(
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            day TEXT NOT NULL,
            platform TEXT NOT NULL,
            state TEXT NOT NULL,
            auto_submit INTEGER NOT NULL,
            delivery_dir TEXT NOT NULL,
            payload_json TEXT NOT NULL,
            schedule TEXT,
            lease TEXT,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            claimed_at TEXT,
            finished_at TEXT,
            progress_json TEXT NOT NULL DEFAULT '[]',
            result_json TEXT,
            published_url TEXT,
            error TEXT
        );
        CREATE INDEX IF NOT EXISTS idx_dvp_jobs_day ON daily_video_publish_jobs(day, id DESC);
        CREATE INDEX IF NOT EXISTS idx_dvp_jobs_state ON daily_video_publish_jobs(state, id);
        CREATE TABLE IF NOT EXISTS publisher_recent_dirs(
            dir TEXT PRIMARY KEY,
            label TEXT NOT NULL,
            last_used_at TEXT NOT NULL
        );",
    )?;
    Ok(())
}

fn load_config(c: &Connection) -> Result<(DailyVideoPublishConfig, Option<String>)> {
    let row: Option<(String, String)> = c
        .query_row(
            "SELECT config_json, updated_at FROM daily_video_publish_config WHERE id=1",
            [],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()?;
    match row {
        Some((raw, at)) => Ok((serde_json::from_str(&raw).unwrap_or_default(), Some(at))),
        None => Ok((DailyVideoPublishConfig::default(), None)),
    }
}

fn clean_list(items: Vec<String>) -> Vec<String> {
    items
        .into_iter()
        .map(|s| s.trim().trim_start_matches('#').to_string())
        .filter(|s| !s.is_empty())
        .collect()
}

fn sanitize_config(mut cfg: DailyVideoPublishConfig) -> DailyVideoPublishConfig {
    cfg.bilibili.category = if cfg.bilibili.category.trim().is_empty() {
        "人工智能".into()
    } else {
        cfg.bilibili.category.trim().into()
    };
    cfg.bilibili.topics = clean_list(cfg.bilibili.topics);
    cfg.bilibili.tags = clean_list(cfg.bilibili.tags);
    cfg.bilibili.copyright = match cfg.bilibili.copyright.trim() {
        "repost" => "repost".into(),
        _ => "original".into(),
    };
    cfg.bilibili.creation_statement = cfg.bilibili.creation_statement.trim().into();
    cfg.bilibili.collection = cfg.bilibili.collection.trim().into();

    cfg.channels.topics = clean_list(cfg.channels.topics);
    cfg.channels.collection = cfg.channels.collection.trim().into();

    cfg.youtube.visibility = match cfg.youtube.visibility.trim() {
        "unlisted" => "unlisted".into(),
        "private" => "private".into(),
        _ => "public".into(),
    };
    cfg.youtube.playlist = cfg.youtube.playlist.trim().into();
    cfg.youtube.tags = clean_list(cfg.youtube.tags);
    cfg
}

fn read_opt_text(dir: &FsPath, names: &[&str]) -> String {
    for name in names {
        let p = dir.join(name);
        if let Ok(raw) = fs::read_to_string(&p) {
            let trimmed = raw.trim_start_matches('\u{feff}').trim();
            if !trimmed.is_empty() {
                return trimmed.to_string();
            }
        }
    }
    String::new()
}

fn collect_delivery_candidates(dir: &FsPath, day: &str, depth: usize, out: &mut Vec<(bool, u128, PathBuf)>) {
    if depth > 5 {
        return;
    }
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        if !path.is_dir() {
            continue;
        }
        let name = entry.file_name();
        let name_str = name.to_string_lossy();
        if name_str == "delivery" {
            let has_pj = path.join("publish.json").is_file();
            let cn_mp4 = path.join(format!("{day}-yangmao-zh-CN.mp4"));
            let has_mp4 = cn_mp4.is_file();
            if has_pj || has_mp4 {
                let mtime = fs::metadata(if has_pj { path.join("publish.json") } else { cn_mp4 })
                    .and_then(|m| m.modified())
                    .ok()
                    .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                    .map(|d| d.as_millis())
                    .unwrap_or(0);
                out.push((has_pj, mtime, path));
                continue;
            }
        }
        collect_delivery_candidates(&path, day, depth + 1, out);
    }
}

fn find_latest_delivery(media_root: &FsPath, day: &str) -> Option<(PathBuf, bool)> {
    let ep_root = media_root.join(format!("{day}-daily"));
    if !ep_root.is_dir() {
        return None;
    }
    let mut found = Vec::new();
    collect_delivery_candidates(&ep_root, day, 0, &mut found);
    found.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| b.1.cmp(&a.1)));
    found.into_iter().next().map(|(has_pj, _, p)| (p, has_pj))
}

fn find_latest_revision_dir(site_root: &FsPath, day: &str) -> Option<PathBuf> {
    let rev_root = site_root.join("video").join("episodes").join(day).join("revisions");
    let entries = fs::read_dir(&rev_root).ok()?;
    let mut best: Option<(u32, PathBuf)> = None;
    for entry in entries.flatten() {
        let p = entry.path();
        if !p.is_dir() {
            continue;
        }
        let name = entry.file_name();
        let s = name.to_string_lossy();
        if let Some(n) = s.strip_prefix("daily-v").and_then(|v| v.parse::<u32>().ok()) {
            if best.as_ref().is_none_or(|(bn, _)| n > *bn) {
                best = Some((n, p));
            }
        }
    }
    best.map(|(_, p)| p)
}

fn synthesize_manifest(day: &str, delivery_dir: &FsPath, site_root: &FsPath) -> Value {
    let rev_dir = find_latest_revision_dir(site_root, day);
    let bili_title = rev_dir
        .as_deref()
        .map(|d| read_opt_text(d, &["标题-B站.txt", "标题.txt", "封面文字.txt"]))
        .filter(|s| !s.is_empty())
        .map(|s| s.lines().next().unwrap_or("").trim().to_string())
        .unwrap_or_else(|| format!("羊毛团日报 {day}"));
    let bili_desc = rev_dir
        .as_deref()
        .map(|d| read_opt_text(d, &["简介-B站.txt", "简介.txt"]))
        .unwrap_or_default();
    let ch_short = rev_dir
        .as_deref()
        .map(|d| read_opt_text(d, &["短标题-视频号.txt"]))
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| {
            bili_title
                .split(['：', ':', '｜', '|', '，', ','])
                .next()
                .unwrap_or(&bili_title)
                .chars()
                .take(16)
                .collect()
        });
    let ch_body = rev_dir
        .as_deref()
        .map(|d| read_opt_text(d, &["简介-视频号.txt"]))
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| bili_desc.clone());
    let x_text = rev_dir
        .as_deref()
        .map(|d| read_opt_text(d, &["x-video-post.txt", "随帖-X.txt", "x-daily-text-only.txt"]))
        .unwrap_or_default();
    let yt_dir = delivery_dir.join("YouTube-繁中");
    let yt_title = {
        let from_del = read_opt_text(&yt_dir, &["標題.txt", "標題-zh-hant.txt"]);
        if !from_del.is_empty() {
            from_del
        } else {
            bili_title.clone()
        }
    };
    let yt_desc = {
        let from_del = read_opt_text(&yt_dir, &["簡介.txt", "簡介-zh-hant.txt"]);
        if !from_del.is_empty() {
            from_del
        } else {
            bili_desc.clone()
        }
    };
    let cn_mp4 = format!("{day}-yangmao-zh-CN.mp4");
    let x_mp4 = format!("{day}-yangmao-X.mp4");
    let yt_mp4 = format!("YouTube-繁中/{day}-yangmao-zh-Hant.mp4");
    let yt_srt = format!("YouTube-繁中/{day}-yangmao-zh-Hant.srt");

    let mut covers = serde_json::Map::new();
    for (k, rel) in [
        ("16x9", "cover-16x9.png"),
        ("4x3", "cover-4x3.png"),
        ("3x4", "cover-3x4.png"),
        ("9x16", "cover-9x16.png"),
        ("bili-16x9", "cover-16x9.png"),
        ("youtube", "YouTube-繁中/封面-YouTube.jpg"),
    ] {
        if delivery_dir.join(rel).is_file() {
            covers.insert(k.into(), json!(rel));
        }
    }
    json!({
        "version": 1,
        "day": day,
        "name": format!("羊毛团日报 {day}"),
        "video": cn_mp4,
        "covers": covers,
        "platforms": {
            "bilibili": {
                "title": bili_title,
                "desc": bili_desc,
                "tags": ["羊毛团日报", "AI", "人工智能"],
                "category": "人工智能",
                "topics": [],
                "copyright": "original",
                "creation_statement": "none",
                "collection": "",
                "covers": ["4x3", "bili-16x9"]
            },
            "channels": {
                "shortTitle": ch_short,
                "body": ch_body,
                "topics": ["AI", "羊毛团日报"],
                "original": true,
                "collection": "",
                "covers": ["3x4", "4x3"]
            },
            "youtube": {
                "title": yt_title,
                "desc": yt_desc,
                "tags": ["AI", "羊毛團日報"],
                "video": yt_mp4,
                "subtitle": if delivery_dir.join(&yt_srt).is_file() { yt_srt } else { String::new() },
                "covers": ["youtube"],
                "made_for_kids": false,
                "visibility": "public",
                "playlist": ""
            },
            "x": {
                "video": if delivery_dir.join(&x_mp4).is_file() { x_mp4 } else { cn_mp4 },
                "text": x_text
            }
        }
    })
}

fn asset_info(base: &FsPath, rel: &str) -> Value {
    if rel.trim().is_empty() {
        return json!({"rel": "", "path": "", "exists": false, "bytes": 0});
    }
    let p = if FsPath::new(rel).is_absolute() {
        PathBuf::from(rel)
    } else {
        base.join(rel)
    };
    let meta = fs::metadata(&p).ok();
    let exists = meta.as_ref().is_some_and(|m| m.is_file());
    let bytes = meta.map(|m| m.len()).unwrap_or(0);
    let abs = p.to_string_lossy().replace('\\', "/");
    json!({"rel": rel, "path": abs, "exists": exists, "bytes": bytes})
}

fn resolve_assets(delivery_dir: &FsPath, manifest: &Value) -> Value {
    let default_video = manifest["video"].as_str().unwrap_or("");
    let covers = &manifest["covers"];
    let yt_video = manifest["platforms"]["youtube"]["video"]
        .as_str()
        .unwrap_or(default_video);
    let yt_sub = manifest["platforms"]["youtube"]["subtitle"]
        .as_str()
        .unwrap_or("");
    let x_video = manifest["platforms"]["x"]["video"]
        .as_str()
        .unwrap_or(default_video);
    json!({
        "cn_video": asset_info(delivery_dir, default_video),
        "x_video": asset_info(delivery_dir, x_video),
        "youtube_video": asset_info(delivery_dir, yt_video),
        "youtube_subtitle": asset_info(delivery_dir, yt_sub),
        "cover_16x9": asset_info(delivery_dir, covers["16x9"].as_str().unwrap_or("cover-16x9.png")),
        "cover_4x3": asset_info(delivery_dir, covers["4x3"].as_str().unwrap_or("cover-4x3.png")),
        "cover_3x4": asset_info(delivery_dir, covers["3x4"].as_str().unwrap_or("cover-3x4.png")),
        "cover_9x16": asset_info(delivery_dir, covers["9x16"].as_str().unwrap_or("cover-9x16.png")),
        "cover_youtube": asset_info(delivery_dir, covers["youtube"].as_str().unwrap_or("YouTube-繁中/封面-YouTube.jpg")),
    })
}

fn list_jobs_for_day(c: &Connection, day: &str) -> Result<Vec<Value>> {
    let mut stmt = c.prepare(
        "SELECT id, day, platform, state, auto_submit, delivery_dir, payload_json, schedule,
                created_at, updated_at, claimed_at, finished_at, progress_json, result_json,
                published_url, error
         FROM daily_video_publish_jobs WHERE day=?1 ORDER BY id DESC LIMIT 40",
    )?;
    let rows = stmt
        .query_map([day], |r| {
            let payload: Value =
                serde_json::from_str(&r.get::<_, String>(6)?).unwrap_or_else(|_| json!({}));
            let progress: Value =
                serde_json::from_str(&r.get::<_, String>(12)?).unwrap_or_else(|_| json!([]));
            let result: Option<Value> = r
                .get::<_, Option<String>>(13)?
                .and_then(|s| serde_json::from_str(&s).ok());
            Ok(json!({
                "id": r.get::<_, i64>(0)?,
                "day": r.get::<_, String>(1)?,
                "platform": r.get::<_, String>(2)?,
                "state": r.get::<_, String>(3)?,
                "auto_submit": r.get::<_, i64>(4)? != 0,
                "delivery_dir": r.get::<_, String>(5)?,
                "payload": payload,
                "schedule": r.get::<_, Option<String>>(7)?,
                "created_at": r.get::<_, String>(8)?,
                "updated_at": r.get::<_, String>(9)?,
                "claimed_at": r.get::<_, Option<String>>(10)?,
                "finished_at": r.get::<_, Option<String>>(11)?,
                "progress": progress,
                "result": result,
                "published_url": r.get::<_, Option<String>>(14)?,
                "error": r.get::<_, Option<String>>(15)?,
            }))
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    Ok(rows)
}

pub async fn get_config(State(app): State<Arc<App>>, h: HeaderMap) -> ApiResult<Json<Value>> {
    same_host(&app, &h)?;
    let c = connection_read(&app.db)?;
    let (config, updated_at) = load_config(&c)?;
    Ok(Json(json!({"config": config, "updated_at": updated_at})))
}

pub async fn save_config(
    State(app): State<Arc<App>>,
    h: HeaderMap,
    Json(v): Json<Value>,
) -> ApiResult<Json<Value>> {
    same_host(&app, &h)?;
    let raw = if v.get("config").is_some() {
        v["config"].clone()
    } else {
        v
    };
    let parsed: DailyVideoPublishConfig = serde_json::from_value(raw)
        .map_err(|e| invalid(StatusCode::BAD_REQUEST, &format!("发布配置格式无效：{e}")))?;
    let clean = sanitize_config(parsed);
    let at = Utc::now().to_rfc3339();
    let json_text = serde_json::to_string(&clean)?;
    let mut c = connection(&app.db)?;
    let tx = c.transaction_with_behavior(TransactionBehavior::Immediate)?;
    tx.execute(
        "INSERT INTO daily_video_publish_config(id, updated_at, config_json)
         VALUES(1, ?1, ?2)
         ON CONFLICT(id) DO UPDATE SET updated_at=excluded.updated_at, config_json=excluded.config_json",
        params![at, json_text],
    )?;
    tx.commit()?;
    Ok(Json(json!({"config": clean, "updated_at": at})))
}

fn site_root_for(app: &App) -> PathBuf {
    app.docs
        .ancestors()
        .find(|p| p.join("video").join("episodes").is_dir())
        .map(FsPath::to_path_buf)
        .unwrap_or_else(|| PathBuf::from("J:/PigeonYang/yangmao-workspace"))
}

pub async fn read_day(
    State(app): State<Arc<App>>,
    Path(day): Path<String>,
    h: HeaderMap,
) -> ApiResult<Json<Value>> {
    same_host(&app, &h)?;
    valid_day(&day)?;
    let c = connection_read(&app.db)?;
    let (config, config_updated_at) = load_config(&c)?;
    let jobs = list_jobs_for_day(&c, &day)?;
    let site_root = site_root_for(&app);
    let found = find_latest_delivery(FsPath::new(MEDIA_ROOT), &day);
    let (delivery_dir, has_publish_json, manifest, assets) = match found {
        Some((dir, has_pj)) => {
            let manifest = if has_pj {
                fs::read_to_string(dir.join("publish.json"))
                    .ok()
                    .and_then(|s| serde_json::from_str::<Value>(s.trim_start_matches('\u{feff}')).ok())
                    .unwrap_or_else(|| synthesize_manifest(&day, &dir, &site_root))
            } else {
                synthesize_manifest(&day, &dir, &site_root)
            };
            let assets = resolve_assets(&dir, &manifest);
            (
                Some(dir.to_string_lossy().replace('\\', "/")),
                has_pj,
                Some(manifest),
                Some(assets),
            )
        }
        None => (None, false, None, None),
    };
    Ok(Json(json!({
        "day": day,
        "delivery_dir": delivery_dir,
        "has_publish_json": has_publish_json,
        "manifest": manifest,
        "assets": assets,
        "config": config,
        "config_updated_at": config_updated_at,
        "jobs": jobs,
    })))
}

fn require_file_exists(path: &str, label: &str) -> Result<String> {
    let trimmed = path.trim();
    ensure!(!trimmed.is_empty(), "缺少{label}文件路径");
    let p = FsPath::new(trimmed);
    ensure!(p.is_absolute() && p.is_file(), "{label}文件不存在：{trimmed}");
    Ok(trimmed.replace('\\', "/"))
}

fn resolve_abs(base: &FsPath, raw: &str) -> String {
    let t = raw.trim();
    if t.is_empty() {
        return String::new();
    }
    let p = FsPath::new(t);
    if p.is_absolute() {
        t.replace('\\', "/")
    } else {
        base.join(t).to_string_lossy().replace('\\', "/")
    }
}

fn validate_platform_payload(platform: &str, delivery_dir: &FsPath, p: &Value) -> Result<Value> {
    let mut out = p.as_object().cloned().ok_or_else(|| anyhow!("{platform} 参数必须为对象"))?;
    let video_abs = resolve_abs(delivery_dir, p["video"].as_str().unwrap_or(""));
    let video_checked = require_file_exists(&video_abs, &format!("{platform} 视频"))?;
    out.insert("video".into(), json!(video_checked));

    if let Some(covers_obj) = p["covers"].as_object() {
        let mut resolved = serde_json::Map::new();
        for (k, v) in covers_obj {
            if let Some(s) = v.as_str() {
                if !s.trim().is_empty() {
                    let abs = resolve_abs(delivery_dir, s);
                    let checked = require_file_exists(&abs, &format!("{platform} 封面({k})"))?;
                    resolved.insert(k.clone(), json!(checked));
                }
            }
        }
        out.insert("covers".into(), Value::Object(resolved));
    }

    match platform {
        "bilibili" => {
            ensure!(
                !p["title"].as_str().unwrap_or("").trim().is_empty(),
                "B站标题不能为空"
            );
        }
        "channels" => {
            ensure!(
                !p["shortTitle"].as_str().unwrap_or("").trim().is_empty(),
                "视频号短标题不能为空"
            );
            ensure!(
                !p["body"].as_str().unwrap_or("").trim().is_empty(),
                "视频号正文描述不能为空"
            );
        }
        "youtube" => {
            ensure!(
                !p["title"].as_str().unwrap_or("").trim().is_empty(),
                "YouTube 标题不能为空"
            );
            let upload_sub = p["upload_subtitle"].as_bool().unwrap_or(true);
            let sub_raw = p["subtitle"].as_str().unwrap_or("").trim();
            if upload_sub && !sub_raw.is_empty() {
                let abs = resolve_abs(delivery_dir, sub_raw);
                let checked = require_file_exists(&abs, "YouTube 繁中字幕 SRT")?;
                out.insert("subtitle".into(), json!(checked));
            } else {
                out.insert("subtitle".into(), json!(""));
            }
        }
        "x" => {
            ensure!(
                !p["text"].as_str().unwrap_or("").trim().is_empty(),
                "X 随帖正文不能为空"
            );
        }
        _ => anyhow::bail!("不支持的平台：{platform}"),
    }
    Ok(Value::Object(out))
}

pub async fn dispatch_day(
    State(app): State<Arc<App>>,
    Path(day): Path<String>,
    h: HeaderMap,
    Json(v): Json<Value>,
) -> ApiResult<Json<Value>> {
    same_host(&app, &h)?;
    valid_day(&day)?;
    let delivery_str = v["delivery_dir"].as_str().unwrap_or("").trim();
    if delivery_str.is_empty() || !FsPath::new(delivery_str).is_dir() {
        return Err(invalid(StatusCode::BAD_REQUEST, "交付目录不存在，请先确认当日成片已导出"));
    }
    let delivery_path = FsPath::new(delivery_str);
    let selected = v["platforms"]
        .as_array()
        .ok_or_else(|| invalid(StatusCode::BAD_REQUEST, "请至少选择一个发布平台"))?;
    if selected.is_empty() {
        return Err(invalid(StatusCode::BAD_REQUEST, "请至少选择一个发布平台"));
    }
    let schedule = v["schedule"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    let payloads = v["payloads"]
        .as_object()
        .ok_or_else(|| invalid(StatusCode::BAD_REQUEST, "缺少平台发布参数 payloads"))?;

    let mut validated: BTreeMap<String, (bool, Value)> = BTreeMap::new();
    for item in selected {
        let plat = item.as_str().unwrap_or("").trim();
        if !PLATFORMS.contains(&plat) {
            return Err(invalid(StatusCode::BAD_REQUEST, &format!("不支持的平台：{plat}")));
        }
        let raw_p = payloads
            .get(plat)
            .ok_or_else(|| invalid(StatusCode::BAD_REQUEST, &format!("缺少 {plat} 发布参数")))?;
        let auto_submit = raw_p["auto_submit"].as_bool().unwrap_or(false);
        let checked = validate_platform_payload(plat, delivery_path, raw_p)
            .map_err(|e| invalid(StatusCode::BAD_REQUEST, &e.to_string()))?;
        validated.insert(plat.to_string(), (auto_submit, checked));
    }

    let at = Utc::now().to_rfc3339();
    let mut c = connection(&app.db)?;
    let tx = c.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let mut created_ids = Vec::new();
    for (plat, (auto_submit, payload)) in validated {
        let active: i64 = tx.query_row(
            "SELECT COUNT(*) FROM daily_video_publish_jobs
             WHERE day=?1 AND platform=?2 AND state IN ('queued','claimed','running')",
            params![day, plat],
            |r| r.get(0),
        )?;
        if active > 0 {
            return Err(invalid(
                StatusCode::CONFLICT,
                &format!("{plat} 已有在途发布任务，请等待完成或取消后再派发"),
            ));
        }
        let init_progress = serde_json::to_string(&json!([{"at": at, "step": "queued", "message": "已入队，等待受管 Chrome 扩展领取"}]))?;
        tx.execute(
            "INSERT INTO daily_video_publish_jobs(
                day, platform, state, auto_submit, delivery_dir, payload_json, schedule,
                created_at, updated_at, progress_json
             ) VALUES(?1, ?2, 'queued', ?3, ?4, ?5, ?6, ?7, ?7, ?8)",
            params![
                day,
                plat,
                if auto_submit { 1 } else { 0 },
                delivery_str.replace('\\', "/"),
                payload.to_string(),
                schedule,
                at,
                init_progress,
            ],
        )?;
        created_ids.push(tx.last_insert_rowid());
    }
    tx.commit()?;
    let jobs = list_jobs_for_day(&c, &day)?;
    Ok(Json(json!({"created_ids": created_ids, "jobs": jobs})))
}

pub async fn cancel_job(
    State(app): State<Arc<App>>,
    Path((day, id)): Path<(String, i64)>,
    h: HeaderMap,
) -> ApiResult<Json<Value>> {
    same_host(&app, &h)?;
    valid_day(&day)?;
    let at = Utc::now().to_rfc3339();
    let mut c = connection(&app.db)?;
    let tx = c.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let updated = tx.execute(
        "UPDATE daily_video_publish_jobs
         SET state='canceled', finished_at=?3, updated_at=?3, error='已由用户在工作台取消'
         WHERE id=?1 AND day=?2 AND state IN ('queued','claimed','running','awaiting_manual')",
        params![id, day, at],
    )?;
    tx.commit()?;
    if updated == 0 {
        return Err(invalid(StatusCode::CONFLICT, "任务不存在或已结束，无法取消"));
    }
    let jobs = list_jobs_for_day(&c, &day)?;
    Ok(Json(json!({"canceled": id, "jobs": jobs})))
}

pub async fn transport(
    State(app): State<Arc<App>>,
    h: HeaderMap,
    Json(v): Json<Value>,
) -> ApiResult<Json<Value>> {
    crate::extension_jobs::host_or_paired(&app, &h)?;
    let action = v["action"].as_str().unwrap_or("");
    let now = Utc::now();
    let at = now.to_rfc3339();
    let stale_before = (now - Duration::minutes(25)).to_rfc3339();

    let mut c = connection(&app.db)?;
    let tx = c.transaction_with_behavior(TransactionBehavior::Immediate)?;
    // Auto-expire stuck claimed/running jobs older than 25m so SW crashes never wedge the queue.
    tx.execute(
        "UPDATE daily_video_publish_jobs
         SET state='failed', finished_at=?1, updated_at=?1,
             error=coalesce(error, '扩展执行超时未回执，请核查受管 Chrome 标签页')
         WHERE state IN ('claimed','running') AND updated_at < ?2",
        params![at, stale_before],
    )?;

    let out = match action {
        "claim" => {
            let next: Option<(i64, String, String, i64, String, String, Option<String>)> = tx
                .query_row(
                    "SELECT id, day, platform, auto_submit, delivery_dir, payload_json, schedule
                     FROM daily_video_publish_jobs
                     WHERE state='queued'
                     ORDER BY id ASC LIMIT 1",
                    [],
                    |r| {
                        Ok((
                            r.get(0)?,
                            r.get(1)?,
                            r.get(2)?,
                            r.get(3)?,
                            r.get(4)?,
                            r.get(5)?,
                            r.get(6)?,
                        ))
                    },
                )
                .optional()?;
            if let Some((id, day, platform, auto_submit, delivery_dir, payload_raw, schedule)) = next {
                let lease = format!("dvp-{id}-{}", Utc::now().timestamp_millis());
                let mut progress: Vec<Value> = tx
                    .query_row(
                        "SELECT progress_json FROM daily_video_publish_jobs WHERE id=?1",
                        [id],
                        |r| r.get::<_, String>(0),
                    )
                    .ok()
                    .and_then(|s| serde_json::from_str(&s).ok())
                    .unwrap_or_default();
                progress.push(json!({"at": at, "step": "claimed", "message": "受管 Chrome 扩展已领取，正在打开发布页"}));
                tx.execute(
                    "UPDATE daily_video_publish_jobs
                     SET state='claimed', lease=?2, claimed_at=?3, updated_at=?3, progress_json=?4
                     WHERE id=?1",
                    params![id, lease, at, serde_json::to_string(&progress)?],
                )?;
                let payload: Value = serde_json::from_str(&payload_raw).unwrap_or_else(|_| json!({}));
                json!({
                    "job": {
                        "id": id,
                        "day": day,
                        "platform": platform,
                        "auto_submit": auto_submit != 0,
                        "delivery_dir": delivery_dir,
                        "payload": payload,
                        "schedule": schedule,
                        "lease": lease,
                    }
                })
            } else {
                json!({"job": null})
            }
        }
        "probe" => {
            let id = v["id"]
                .as_i64()
                .ok_or_else(|| invalid(StatusCode::BAD_REQUEST, "缺少任务 id"))?;
            let lease = v["lease"].as_str().unwrap_or("");
            let state: Option<String> = tx
                .query_row(
                    "SELECT state FROM daily_video_publish_jobs WHERE id=?1 AND lease=?2",
                    params![id, lease],
                    |r| r.get(0),
                )
                .optional()?;
            let Some(state) = state else {
                return Err(invalid(StatusCode::CONFLICT, "租约无效或任务已取消"));
            };
            if !matches!(state.as_str(), "claimed" | "running") {
                return Err(invalid(StatusCode::CONFLICT, "任务已不在执行中"));
            }
            json!({"ok": true, "state": state})
        }
        "progress" => {
            let id = v["id"]
                .as_i64()
                .ok_or_else(|| invalid(StatusCode::BAD_REQUEST, "缺少任务 id"))?;
            let lease = v["lease"].as_str().unwrap_or("");
            let step = v["step"].as_str().unwrap_or("running");
            let message = v["message"].as_str().unwrap_or("");
            let row: Option<(String, String)> = tx
                .query_row(
                    "SELECT state, progress_json FROM daily_video_publish_jobs WHERE id=?1 AND lease=?2",
                    params![id, lease],
                    |r| Ok((r.get(0)?, r.get(1)?)),
                )
                .optional()?;
            let Some((state, prog_raw)) = row else {
                return Err(invalid(StatusCode::CONFLICT, "租约无效或任务已取消"));
            };
            if !matches!(state.as_str(), "claimed" | "running") {
                return Err(invalid(StatusCode::CONFLICT, "任务已不在执行中"));
            }
            let mut progress: Vec<Value> = serde_json::from_str(&prog_raw).unwrap_or_default();
            progress.push(json!({"at": at, "step": step, "message": message}));
            if progress.len() > 80 {
                let keep = progress.len() - 80;
                progress.drain(0..keep);
            }
            tx.execute(
                "UPDATE daily_video_publish_jobs
                 SET state='running', updated_at=?2, progress_json=?3
                 WHERE id=?1",
                params![id, at, serde_json::to_string(&progress)?],
            )?;
            json!({"ok": true})
        }
        "finish" => {
            let id = v["id"]
                .as_i64()
                .ok_or_else(|| invalid(StatusCode::BAD_REQUEST, "缺少任务 id"))?;
            let lease = v["lease"].as_str().unwrap_or("");
            let next_state = match v["state"].as_str().unwrap_or("failed") {
                "published" => "published",
                "awaiting_manual" => "awaiting_manual",
                _ => "failed",
            };
            let published_url = v["published_url"]
                .as_str()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string);
            let error = v["error"]
                .as_str()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string);
            let summary_msg = v["message"]
                .as_str()
                .unwrap_or(match next_state {
                    "published" => "已发布并完成回读",
                    "awaiting_manual" => "已填满全部字段，等待人工确认或人机验证",
                    _ => "执行失败",
                });
            let row: Option<(String, String)> = tx
                .query_row(
                    "SELECT state, progress_json FROM daily_video_publish_jobs WHERE id=?1 AND lease=?2",
                    params![id, lease],
                    |r| Ok((r.get(0)?, r.get(1)?)),
                )
                .optional()?;
            let Some((state, prog_raw)) = row else {
                return Err(invalid(StatusCode::CONFLICT, "租约无效或任务已取消"));
            };
            if !matches!(state.as_str(), "claimed" | "running") {
                return Err(invalid(StatusCode::CONFLICT, "任务已不在执行中"));
            }
            let mut progress: Vec<Value> = serde_json::from_str(&prog_raw).unwrap_or_default();
            progress.push(json!({"at": at, "step": next_state, "message": summary_msg}));
            let result_json = v.get("result").map(|r| r.to_string());
            tx.execute(
                "UPDATE daily_video_publish_jobs
                 SET state=?2, updated_at=?3, finished_at=?3, progress_json=?4,
                     result_json=?5, published_url=?6, error=?7
                 WHERE id=?1",
                params![
                    id,
                    next_state,
                    at,
                    serde_json::to_string(&progress)?,
                    result_json,
                    published_url,
                    error,
                ],
            )?;
            json!({"ok": true, "state": next_state, "published_url": published_url})
        }
        _ => return Err(invalid(StatusCode::BAD_REQUEST, "未知 transport action")),
    };
    tx.commit()?;
    Ok(Json(out))
}

// ============================================================================
// General-Purpose Media Publisher Center (Extensible Platform Registry +
// Smart Arbitrary Directory Scanner + Directory-Agnostic Job Queue)
// ============================================================================

pub fn platform_registry() -> Value {
    json!([
        {
            "id": "bilibili",
            "name": "B站",
            "subtitle": "4:3 + 16:9 双封 · 话题与分区",
            "icon": "bili",
            "status": "active",
            "media_types": ["video"],
            "supports_schedule": true,
            "supports_subtitle": false,
            "video_slot": { "required": true, "label": "上传视频", "hint": "建议 16:9 简体 MP4/MOV" },
            "cover_slots": [
                { "key": "4x3", "label": "4:3 推荐封面", "ratio": "4:3" },
                { "key": "bili-16x9", "label": "16:9 横版封面", "ratio": "16:9" }
            ],
            "copy_fields": [
                { "key": "title", "label": "标题", "kind": "input", "required": true, "shared_key": "title", "placeholder": "B站视频标题" },
                { "key": "desc", "label": "简介", "kind": "textarea", "rows": 3, "required": false, "shared_key": "desc", "placeholder": "视频简介（支持多行）" }
            ],
            "extra_fields": [
                { "key": "topics", "label": "参与话题（逗号分隔，自动搜索挂接）", "kind": "tags", "placeholder": "例：AI情报，人工智能", "shared_key": "topics", "config_backed": true },
                { "key": "tags", "label": "标签（逗号分隔）", "kind": "tags", "placeholder": "例：羊毛团日报，AI，人工智能", "shared_key": "tags", "config_backed": true },
                { "key": "category", "label": "分区", "kind": "input", "placeholder": "例：人工智能", "config_backed": true },
                { "key": "collection", "label": "合集名（选填，留空不选）", "kind": "input", "placeholder": "输入你的 B站合集名称", "config_backed": true },
                {
                    "key": "copyright",
                    "label": "类型",
                    "kind": "select",
                    "config_backed": true,
                    "options": [
                        { "value": "original", "label": "自制" },
                        { "value": "repost", "label": "转载" }
                    ]
                },
                {
                    "key": "creation_statement",
                    "label": "创作声明",
                    "kind": "select",
                    "config_backed": true,
                    "options": [
                        { "value": "none", "label": "默认不选" },
                        { "value": "ai", "label": "作者声明：包含 AI 创作" },
                        { "value": "personal", "label": "作者声明：个人观点，仅供参考" }
                    ]
                }
            ]
        },
        {
            "id": "channels",
            "name": "微信视频号",
            "subtitle": "3:4 + 4:3 双封 · 原创声明",
            "icon": "channels",
            "status": "active",
            "media_types": ["video"],
            "supports_schedule": true,
            "supports_subtitle": false,
            "video_slot": { "required": true, "label": "上传视频", "hint": "MP4 / MOV" },
            "cover_slots": [
                { "key": "3x4", "label": "3:4 竖版封面", "ratio": "3:4" },
                { "key": "4x3", "label": "4:3 横版封面", "ratio": "4:3" }
            ],
            "copy_fields": [
                { "key": "shortTitle", "label": "短标题（≤16字）", "kind": "input", "required": true, "max_len": 16, "shared_key": "shortTitle", "placeholder": "简短醒目标题（≤16字）" },
                { "key": "body", "label": "正文描述", "kind": "textarea", "rows": 3, "required": true, "shared_key": "desc", "placeholder": "视频号正文描述" }
            ],
            "extra_fields": [
                { "key": "topics", "label": "#话题（逗号分隔，自动追加高亮）", "kind": "tags", "placeholder": "例：AI，羊毛团日报", "shared_key": "topics", "config_backed": true },
                { "key": "collection", "label": "合集名（选填）", "kind": "input", "placeholder": "输入视频号合集名称", "config_backed": true },
                { "key": "original", "label": "自动勾选「声明原创」", "kind": "checkbox", "config_backed": true }
            ]
        },
        {
            "id": "youtube",
            "name": "YouTube",
            "subtitle": "16:9 缩略图 · SRT 字幕",
            "icon": "ytbrand",
            "status": "active",
            "media_types": ["video"],
            "supports_schedule": true,
            "supports_subtitle": true,
            "video_slot": { "required": true, "label": "上传视频", "hint": "优先匹配繁中/YouTube版，单视频自动沿用" },
            "cover_slots": [
                { "key": "youtube", "label": "16:9 缩略图（<2MB）", "ratio": "16:9" }
            ],
            "copy_fields": [
                { "key": "title", "label": "视频标题", "kind": "input", "required": true, "shared_key": "title", "placeholder": "YouTube 视频标题" },
                { "key": "desc", "label": "视频简介", "kind": "textarea", "rows": 3, "required": false, "shared_key": "desc", "placeholder": "YouTube 视频简介" }
            ],
            "extra_fields": [
                { "key": "tags", "label": "标签（逗号分隔）", "kind": "tags", "placeholder": "例：AI，羊毛團日報", "shared_key": "tags", "config_backed": true },
                { "key": "playlist", "label": "播放列表（选填）", "kind": "input", "placeholder": "输入 YouTube 播放列表名称", "config_backed": true },
                {
                    "key": "visibility",
                    "label": "公开范围",
                    "kind": "select",
                    "config_backed": true,
                    "options": [
                        { "value": "public", "label": "公开（Public）" },
                        { "value": "unlisted", "label": "不公开列出（Unlisted）" },
                        { "value": "private", "label": "私享（Private）" }
                    ]
                },
                { "key": "upload_subtitle", "label": "自动上传字幕（.srt / .vtt）", "kind": "checkbox", "config_backed": true },
                { "key": "made_for_kids", "label": "非面向儿童（YouTube 必填）", "kind": "checkbox", "invert_bool": true, "config_backed": true }
            ]
        },
        {
            "id": "x",
            "name": "X（推特）",
            "subtitle": "视频 + 随帖正文",
            "icon": "x",
            "status": "active",
            "media_types": ["video"],
            "supports_schedule": true,
            "supports_subtitle": false,
            "video_slot": { "required": true, "label": "上传视频", "hint": "优先匹配 X 精简版，单视频自动沿用" },
            "cover_slots": [],
            "copy_fields": [
                { "key": "text", "label": "随帖正文", "kind": "textarea", "rows": 8, "required": true, "shared_key": "text", "placeholder": "X 视频随帖正文" }
            ],
            "extra_fields": []
        },
        {
            "id": "douyin",
            "name": "抖音",
            "subtitle": "插件槽已预留（待接浏览器扩展适配器）",
            "icon": "douyin",
            "status": "planned",
            "media_types": ["video"],
            "supports_schedule": true,
            "supports_subtitle": false,
            "video_slot": { "required": true, "label": "上传视频", "hint": "横屏或 9:16 竖屏 MP4" },
            "cover_slots": [
                { "key": "9x16", "label": "9:16 竖版封面", "ratio": "9:16" },
                { "key": "16x9", "label": "16:9 横版封面", "ratio": "16:9" }
            ],
            "copy_fields": [
                { "key": "title", "label": "作品标题", "kind": "input", "required": true, "shared_key": "title" },
                { "key": "desc", "label": "作品描述", "kind": "textarea", "rows": 3, "required": false, "shared_key": "desc" }
            ],
            "extra_fields": [
                { "key": "topics", "label": "#话题", "kind": "tags", "shared_key": "topics", "config_backed": false }
            ]
        },
        {
            "id": "xiaohongshu",
            "name": "小红书",
            "subtitle": "插件槽已预留（待接浏览器扩展适配器）",
            "icon": "redbook",
            "status": "planned",
            "media_types": ["video", "image"],
            "supports_schedule": true,
            "supports_subtitle": false,
            "video_slot": { "required": true, "label": "上传视频", "hint": "3:4 或 9:16 优先" },
            "cover_slots": [
                { "key": "3x4", "label": "3:4 封面图", "ratio": "3:4" }
            ],
            "copy_fields": [
                { "key": "title", "label": "笔记标题（≤20字）", "kind": "input", "required": true, "max_len": 20, "shared_key": "shortTitle" },
                { "key": "desc", "label": "笔记正文", "kind": "textarea", "rows": 4, "required": false, "shared_key": "desc" }
            ],
            "extra_fields": [
                { "key": "topics", "label": "#话题标签", "kind": "tags", "shared_key": "topics", "config_backed": false }
            ]
        }
    ])
}

fn read_image_dimensions(path: &FsPath) -> Option<(u32, u32)> {
    let mut f = fs::File::open(path).ok()?;
    let mut buf = vec![0u8; 65536];
    let n = f.read(&mut buf).ok()?;
    buf.truncate(n);
    parse_image_dimensions(&buf)
}

fn parse_image_dimensions(b: &[u8]) -> Option<(u32, u32)> {
    // PNG: 8-byte signature + IHDR chunk (width at 16..20, height at 20..24)
    if b.len() >= 24 && &b[0..8] == b"\x89PNG\r\n\x1a\n" {
        let w = u32::from_be_bytes([b[16], b[17], b[18], b[19]]);
        let h = u32::from_be_bytes([b[20], b[21], b[22], b[23]]);
        if w > 0 && h > 0 {
            return Some((w, h));
        }
    }
    // JPEG: SOI (FF D8), scan segments for SOF0..SOF15 (excluding DHT/JPG/DAC)
    if b.len() >= 4 && b[0] == 0xFF && b[1] == 0xD8 {
        let mut i = 2usize;
        while i + 4 < b.len() {
            while i < b.len() && b[i] != 0xFF {
                i += 1;
            }
            while i < b.len() && b[i] == 0xFF {
                i += 1;
            }
            if i >= b.len() {
                break;
            }
            let marker = b[i];
            i += 1;
            if marker == 0xD9 || marker == 0xDA {
                break;
            }
            if (0xD0..=0xD7).contains(&marker) || marker == 0x01 {
                continue;
            }
            if i + 2 > b.len() {
                break;
            }
            let seg_len = u16::from_be_bytes([b[i], b[i + 1]]) as usize;
            if seg_len < 2 || i + seg_len > b.len() {
                break;
            }
            let is_sof = matches!(
                marker,
                0xC0 | 0xC1 | 0xC2 | 0xC3 | 0xC5 | 0xC6 | 0xC7 | 0xC9 | 0xCA | 0xCB | 0xCD | 0xCE | 0xCF
            );
            if is_sof && seg_len >= 7 && i + 7 <= b.len() {
                let h = u16::from_be_bytes([b[i + 3], b[i + 4]]) as u32;
                let w = u16::from_be_bytes([b[i + 5], b[i + 6]]) as u32;
                if w > 0 && h > 0 {
                    return Some((w, h));
                }
            }
            i += seg_len;
        }
    }
    // WebP: RIFF....WEBP + VP8X / VP8L / VP8
    if b.len() >= 30 && &b[0..4] == b"RIFF" && &b[8..12] == b"WEBP" {
        match &b[12..16] {
            b"VP8X" if b.len() >= 30 => {
                let w = 1 + (b[24] as u32 | ((b[25] as u32) << 8) | ((b[26] as u32) << 16));
                let h = 1 + (b[27] as u32 | ((b[28] as u32) << 8) | ((b[29] as u32) << 16));
                return Some((w, h));
            }
            b"VP8L" if b.len() >= 25 && b[20] == 0x2F => {
                let bits = u32::from_le_bytes([b[21], b[22], b[23], b[24]]);
                let w = (bits & 0x3FFF) + 1;
                let h = ((bits >> 14) & 0x3FFF) + 1;
                return Some((w, h));
            }
            b"VP8 " if b.len() >= 30 && &b[23..26] == b"\x9d\x01\x2a" => {
                let w = (u16::from_le_bytes([b[26], b[27]]) & 0x3FFF) as u32;
                let h = (u16::from_le_bytes([b[28], b[29]]) & 0x3FFF) as u32;
                if w > 0 && h > 0 {
                    return Some((w, h));
                }
            }
            _ => {}
        }
    }
    None
}

fn classify_aspect_ratio(w: u32, h: u32) -> &'static str {
    if w == 0 || h == 0 {
        return "未知";
    }
    let r = w as f64 / h as f64;
    let targets: [(&str, f64); 5] = [
        ("16:9", 16.0 / 9.0),
        ("4:3", 4.0 / 3.0),
        ("1:1", 1.0),
        ("3:4", 3.0 / 4.0),
        ("9:16", 9.0 / 16.0),
    ];
    for (label, target) in targets {
        if ((r - target) / target).abs() <= 0.085 {
            return label;
        }
    }
    if r > 1.08 {
        "横版"
    } else if r < 0.92 {
        "竖版"
    } else {
        "方图"
    }
}

fn url_encode_query_val(raw: &str) -> String {
    form_urlencoded::byte_serialize(raw.as_bytes()).collect()
}

fn is_skipped_scan_dir(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    matches!(
        lower.as_str(),
        ".git" | "node_modules" | "target" | ".venv" | "__pycache__" | "tmp" | ".cache"
    ) || name.starts_with('.')
}

#[derive(Clone, Debug)]
struct ScannedVideo {
    rel: String,
    path: String,
    name: String,
    bytes: u64,
    hint: String,
}

#[derive(Clone, Debug)]
struct ScannedImage {
    rel: String,
    path: String,
    name: String,
    bytes: u64,
    width: u32,
    height: u32,
    ratio: String,
}

#[derive(Clone, Debug)]
struct ScannedSubtitle {
    rel: String,
    path: String,
    name: String,
    bytes: u64,
    lang_hint: String,
}

#[derive(Clone, Debug)]
struct ScannedText {
    rel: String,
    path: String,
    name: String,
    bytes: u64,
    content: String,
}

fn infer_video_hint(rel: &str) -> &'static str {
    let l = rel.to_ascii_lowercase();
    if l.contains("hant") || l.contains("youtube") || l.contains("yt") || rel.contains("繁") {
        "youtube"
    } else if l.contains("-x.") || l.contains("_x.") || l.contains("twitter") || l.contains("/x-") {
        "x"
    } else if l.contains("vertical") || l.contains("9x16") || rel.contains("竖") {
        "vertical"
    } else if l.contains("zh-cn") || l.contains("cn") || rel.contains("简") {
        "zh_cn"
    } else {
        "default"
    }
}

fn infer_sub_hint(rel: &str) -> &'static str {
    let l = rel.to_ascii_lowercase();
    if l.contains("hant") || l.contains("youtube") || rel.contains("繁") {
        "zh_hant"
    } else if l.contains("zh-cn") || rel.contains("简") {
        "zh_cn"
    } else if l.contains(".en.") || l.contains("_en") || l.contains("-en") {
        "en"
    } else {
        "default"
    }
}

fn walk_publisher_dir(
    root: &FsPath,
    cur: &FsPath,
    depth: usize,
    videos: &mut Vec<ScannedVideo>,
    images: &mut Vec<ScannedImage>,
    subtitles: &mut Vec<ScannedSubtitle>,
    texts: &mut Vec<ScannedText>,
    publish_json_path: &mut Option<PathBuf>,
) {
    if depth > 3 {
        return;
    }
    let Ok(entries) = fs::read_dir(cur) else {
        return;
    };
    let mut items: Vec<PathBuf> = entries.flatten().map(|e| e.path()).collect();
    items.sort();
    for p in items {
        let Some(fname) = p.file_name().and_then(|s| s.to_str()) else {
            continue;
        };
        if p.is_dir() {
            if !is_skipped_scan_dir(fname) {
                walk_publisher_dir(
                    root,
                    &p,
                    depth + 1,
                    videos,
                    images,
                    subtitles,
                    texts,
                    publish_json_path,
                );
            }
            continue;
        }
        if !p.is_file() {
            continue;
        }
        let rel = p
            .strip_prefix(root)
            .unwrap_or(&p)
            .to_string_lossy()
            .replace('\\', "/");
        let abs = p.to_string_lossy().replace('\\', "/");
        let bytes = fs::metadata(&p).map(|m| m.len()).unwrap_or(0);
        let lower_name = fname.to_ascii_lowercase();
        if lower_name == "publish.json" && publish_json_path.is_none() && depth <= 1 {
            *publish_json_path = Some(p.clone());
            continue;
        }
        let ext = p
            .extension()
            .and_then(|e| e.to_str())
            .map(|s| s.to_ascii_lowercase())
            .unwrap_or_default();
        match ext.as_str() {
            "mp4" | "mov" | "mkv" | "webm" => {
                videos.push(ScannedVideo {
                    hint: infer_video_hint(&rel).into(),
                    rel,
                    path: abs,
                    name: fname.into(),
                    bytes,
                });
            }
            "png" | "jpg" | "jpeg" | "webp" => {
                let (w, h) = read_image_dimensions(&p).unwrap_or((0, 0));
                let ratio = classify_aspect_ratio(w, h).to_string();
                images.push(ScannedImage {
                    rel,
                    path: abs,
                    name: fname.into(),
                    bytes,
                    width: w,
                    height: h,
                    ratio,
                });
            }
            "srt" | "vtt" => {
                subtitles.push(ScannedSubtitle {
                    lang_hint: infer_sub_hint(&rel).into(),
                    rel,
                    path: abs,
                    name: fname.into(),
                    bytes,
                });
            }
            "txt" | "md" => {
                if bytes <= 65_536 && texts.len() < 24 {
                    if let Ok(raw) = fs::read_to_string(&p) {
                        let clean = raw.trim_start_matches('\u{feff}').trim().to_string();
                        if !clean.is_empty() {
                            texts.push(ScannedText {
                                rel,
                                path: abs,
                                name: fname.into(),
                                bytes,
                                content: clean,
                            });
                        }
                    }
                }
            }
            _ => {}
        }
    }
}

fn extract_hashtags(text: &str) -> Vec<String> {
    let mut out = Vec::new();
    let chars: Vec<char> = text.chars().collect();
    let mut i = 0;
    while i < chars.len() {
        if chars[i] == '#' {
            let prev_ok = i == 0 || chars[i - 1].is_whitespace() || matches!(chars[i - 1], '，' | ',' | '。' | '：' | ':' | '(' | '（');
            if prev_ok {
                let start = i + 1;
                let mut j = start;
                while j < chars.len()
                    && !chars[j].is_whitespace()
                    && !matches!(chars[j], '#' | '，' | ',' | '。' | '!' | '！' | '?' | '？' | ';' | '；' | ')' | '）')
                {
                    j += 1;
                }
                if j > start {
                    let tag: String = chars[start..j].iter().collect();
                    if tag.chars().count() <= 24 && !out.contains(&tag) {
                        out.push(tag);
                    }
                    i = j;
                    continue;
                }
            }
        }
        i += 1;
    }
    out
}

fn strip_md_heading(line: &str) -> String {
    line.trim().trim_start_matches('#').trim().to_string()
}

fn make_short_title(title: &str) -> String {
    let first_seg = title
        .split(['：', ':', '｜', '|', '，', ','])
        .next()
        .unwrap_or(title)
        .trim();
    let chosen = if first_seg.chars().count() >= 4 {
        first_seg
    } else {
        title.trim()
    };
    chosen.chars().take(16).collect()
}

fn pick_best_video(videos: &[ScannedVideo], prefer: &[&str]) -> String {
    for h in prefer {
        if let Some(v) = videos.iter().find(|v| v.hint == *h) {
            return v.path.clone();
        }
    }
    videos
        .iter()
        .max_by_key(|v| v.bytes)
        .map(|v| v.path.clone())
        .unwrap_or_default()
}

fn pick_best_cover(images: &[ScannedImage], target_ratio: &str, name_hints: &[&str], max_bytes: Option<u64>) -> String {
    let mut best: Option<(i32, &ScannedImage)> = None;
    for img in images {
        let mut score = 0i32;
        if img.ratio == target_ratio {
            score += 100;
        }
        let lower = img.rel.to_ascii_lowercase();
        for hint in name_hints {
            if lower.contains(hint) || img.rel.contains(hint) {
                score += 40;
            }
        }
        if let Some(limit) = max_bytes {
            if img.bytes > 0 && img.bytes <= limit {
                score += 20;
            } else {
                score -= 25;
            }
        }
        if lower.ends_with(".jpg") || lower.ends_with(".jpeg") {
            if max_bytes.is_some() {
                score += 15;
            }
        }
        if best.as_ref().is_none_or(|(bs, _)| score > *bs) {
            best = Some((score, img));
        }
    }
    best.filter(|(s, _)| *s > 0)
        .or_else(|| images.first().map(|i| (0, i)))
        .map(|(_, i)| i.path.clone())
        .unwrap_or_default()
}

fn pick_best_subtitle(subs: &[ScannedSubtitle]) -> String {
    for h in ["zh_hant", "zh_cn", "default", "en"] {
        if let Some(s) = subs.iter().find(|s| s.lang_hint == h) {
            return s.path.clone();
        }
    }
    subs.first().map(|s| s.path.clone()).unwrap_or_default()
}

fn find_text_by_keywords(texts: &[ScannedText], includes: &[&str], excludes: &[&str]) -> Option<String> {
    for t in texts {
        let l = t.rel.to_ascii_lowercase();
        let hit = includes.iter().any(|k| l.contains(k) || t.rel.contains(k));
        let skip = excludes.iter().any(|k| l.contains(k) || t.rel.contains(k));
        if hit && !skip {
            return Some(t.content.clone());
        }
    }
    None
}

fn scan_directory(dir: &FsPath, cfg: &DailyVideoPublishConfig) -> Result<Value> {
    ensure!(dir.is_dir(), "目录不存在或无法访问：{}", dir.display());
    let dir_str = dir.to_string_lossy().replace('\\', "/");
    let label = dir
        .file_name()
        .and_then(|s| s.to_str())
        .filter(|s| !s.trim().is_empty())
        .map(str::to_string)
        .unwrap_or_else(|| dir_str.clone());

    let mut videos = Vec::new();
    let mut images = Vec::new();
    let mut subtitles = Vec::new();
    let mut texts = Vec::new();
    let mut publish_json_path = None;
    walk_publisher_dir(
        dir,
        dir,
        0,
        &mut videos,
        &mut images,
        &mut subtitles,
        &mut texts,
        &mut publish_json_path,
    );
    videos.sort_by(|a, b| b.bytes.cmp(&a.bytes).then_with(|| a.rel.cmp(&b.rel)));

    let pj_manifest: Option<(PathBuf, Value)> = publish_json_path.and_then(|p| {
        let raw = fs::read_to_string(&p).ok()?;
        let val = serde_json::from_str::<Value>(raw.trim_start_matches('\u{feff}')).ok()?;
        let base = p.parent().unwrap_or(dir).to_path_buf();
        Some((base, val))
    });

    // Heuristic copy discovery from text/markdown files
    let generic_doc = find_text_by_keywords(&texts, &["文案", "copy", "readme", "简介", "desc", "post"], &["繁", "youtube", "yt"])
        .or_else(|| texts.first().map(|t| t.content.clone()))
        .unwrap_or_default();
    let (doc_first_line, doc_rest) = {
        let mut lines = generic_doc.lines().map(str::trim).filter(|l| !l.is_empty());
        let first = lines.next().map(strip_md_heading).unwrap_or_default();
        let rest = lines.collect::<Vec<_>>().join("\n");
        (first, rest)
    };
    let explicit_title = find_text_by_keywords(&texts, &["标题", "title"], &["短标题", "short", "繁", "youtube"])
        .map(|s| strip_md_heading(s.lines().next().unwrap_or("")))
        .filter(|s| !s.is_empty());

    let mut shared_title = explicit_title
        .or_else(|| if !doc_first_line.is_empty() && doc_first_line.chars().count() <= 80 { Some(doc_first_line.clone()) } else { None })
        .unwrap_or_else(|| label.clone());
    let mut shared_desc = find_text_by_keywords(&texts, &["简介", "desc", "文案", "copy"], &["繁", "youtube", "x-video", "随帖"])
        .unwrap_or_else(|| if !doc_rest.is_empty() { doc_rest.clone() } else { generic_doc.clone() });
    let mut shared_topics = extract_hashtags(&format!("{shared_title}\n{shared_desc}"));
    if shared_topics.is_empty() {
        shared_topics = cfg.channels.topics.clone();
    }
    let mut shared_tags = if !cfg.bilibili.tags.is_empty() {
        cfg.bilibili.tags.clone()
    } else {
        shared_topics.clone()
    };

    // Smart default asset bindings
    let default_cn_video = pick_best_video(&videos, &["zh_cn", "default"]);
    let default_yt_video = pick_best_video(&videos, &["youtube", "zh_cn", "default"]);
    let default_x_video = pick_best_video(&videos, &["x", "zh_cn", "default"]);
    let default_sub = pick_best_subtitle(&subtitles);

    let default_cover_4x3 = pick_best_cover(&images, "4:3", &["4x3", "bili", "cover"], None);
    let default_cover_16x9 = pick_best_cover(&images, "16:9", &["16x9", "bili", "cover"], None);
    let default_cover_3x4 = pick_best_cover(&images, "3:4", &["3x4", "channels", "视频号", "cover"], None);
    let default_cover_yt = pick_best_cover(&images, "16:9", &["youtube", "yt", "16x9", "封面"], Some(2 * 1024 * 1024));

    let bili_title = find_text_by_keywords(&texts, &["标题-b站", "bili-title", "b站标题"], &[])
        .map(|s| strip_md_heading(s.lines().next().unwrap_or("")))
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| shared_title.clone());
    let bili_desc = find_text_by_keywords(&texts, &["简介-b站", "bili-desc", "b站简介"], &[])
        .unwrap_or_else(|| shared_desc.clone());
    let ch_short = find_text_by_keywords(&texts, &["短标题", "shorttitle", "short-title"], &[])
        .map(|s| strip_md_heading(s.lines().next().unwrap_or("")))
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| make_short_title(&shared_title));
    let ch_body = find_text_by_keywords(&texts, &["简介-视频号", "视频号", "channels"], &["短标题"])
        .unwrap_or_else(|| shared_desc.clone());
    let yt_title = find_text_by_keywords(&texts, &["標題", "youtube-title", "繁"], &["簡介", "desc"])
        .map(|s| strip_md_heading(s.lines().next().unwrap_or("")))
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| shared_title.clone());
    let yt_desc = find_text_by_keywords(&texts, &["簡介", "youtube-desc"], &[])
        .unwrap_or_else(|| shared_desc.clone());
    let x_text = find_text_by_keywords(&texts, &["x-video-post", "随帖-x", "x-daily", "twitter"], &[])
        .unwrap_or_else(|| {
            if shared_desc.is_empty() {
                shared_title.clone()
            } else {
                format!("{shared_title}\n\n{shared_desc}")
            }
        });

    let mut drafts = json!({
        "bilibili": {
            "video": default_cn_video,
            "covers": { "4x3": default_cover_4x3, "bili-16x9": default_cover_16x9 },
            "title": bili_title,
            "desc": bili_desc,
            "topics": if cfg.bilibili.topics.is_empty() { shared_topics.clone() } else { cfg.bilibili.topics.clone() },
            "tags": shared_tags.clone(),
            "category": cfg.bilibili.category,
            "collection": cfg.bilibili.collection,
            "copyright": cfg.bilibili.copyright,
            "creation_statement": cfg.bilibili.creation_statement,
            "auto_submit": cfg.bilibili.auto_submit
        },
        "channels": {
            "video": default_cn_video,
            "covers": { "3x4": default_cover_3x4, "4x3": default_cover_4x3 },
            "shortTitle": ch_short,
            "body": ch_body,
            "topics": if cfg.channels.topics.is_empty() { shared_topics.clone() } else { cfg.channels.topics.clone() },
            "collection": cfg.channels.collection,
            "original": cfg.channels.original,
            "auto_submit": cfg.channels.auto_submit
        },
        "youtube": {
            "video": default_yt_video,
            "covers": { "youtube": default_cover_yt },
            "subtitle": default_sub,
            "title": yt_title,
            "desc": yt_desc,
            "tags": cfg.youtube.tags,
            "playlist": cfg.youtube.playlist,
            "visibility": cfg.youtube.visibility,
            "upload_subtitle": cfg.youtube.upload_subtitle && !default_sub.is_empty(),
            "made_for_kids": cfg.youtube.made_for_kids,
            "auto_submit": cfg.youtube.auto_submit
        },
        "x": {
            "video": default_x_video,
            "covers": {},
            "text": x_text,
            "auto_submit": cfg.x.auto_submit
        }
    });

    let has_publish_json = pj_manifest.is_some();
    if let Some((pj_base, m)) = pj_manifest {
        let resolve_if_exists = |raw: &str| -> Option<String> {
            let abs = resolve_abs(&pj_base, raw);
            if !abs.is_empty() && FsPath::new(&abs).is_file() {
                Some(abs)
            } else {
                None
            }
        };
        let root_video = m["video"].as_str().and_then(resolve_if_exists);
        let covers_map = m["covers"].as_object();
        let cover_for = |k: &str| -> Option<String> {
            covers_map
                .and_then(|o| o.get(k))
                .and_then(|v| v.as_str())
                .and_then(resolve_if_exists)
        };
        let plats = &m["platforms"];
        if let Some(b) = plats.get("bilibili") {
            if let Some(v) = b["video"].as_str().and_then(resolve_if_exists).or_else(|| root_video.clone()) {
                drafts["bilibili"]["video"] = json!(v);
            }
            if let Some(c) = cover_for("4x3") {
                drafts["bilibili"]["covers"]["4x3"] = json!(c);
            }
            if let Some(c) = cover_for("bili-16x9").or_else(|| cover_for("16x9")) {
                drafts["bilibili"]["covers"]["bili-16x9"] = json!(c);
            }
            if let Some(t) = b["title"].as_str().filter(|s| !s.trim().is_empty()) {
                drafts["bilibili"]["title"] = json!(t);
                shared_title = t.to_string();
            }
            if let Some(d) = b["desc"].as_str().filter(|s| !s.trim().is_empty()) {
                drafts["bilibili"]["desc"] = json!(d);
                shared_desc = d.to_string();
            }
            if let Some(arr) = b["tags"].as_array() {
                let tags: Vec<String> = arr.iter().filter_map(|x| x.as_str().map(str::to_string)).collect();
                if !tags.is_empty() {
                    drafts["bilibili"]["tags"] = json!(tags);
                    shared_tags = tags;
                }
            }
            if cfg.bilibili.topics.is_empty() {
                if let Some(arr) = b["topics"].as_array() {
                    let topics: Vec<String> = arr.iter().filter_map(|x| x.as_str().map(str::to_string)).collect();
                    if !topics.is_empty() {
                        drafts["bilibili"]["topics"] = json!(topics);
                    }
                }
            }
        }
        if let Some(ch) = plats.get("channels") {
            if let Some(v) = ch["video"].as_str().and_then(resolve_if_exists).or_else(|| root_video.clone()) {
                drafts["channels"]["video"] = json!(v);
            }
            if let Some(c) = cover_for("3x4") {
                drafts["channels"]["covers"]["3x4"] = json!(c);
            }
            if let Some(c) = cover_for("4x3") {
                drafts["channels"]["covers"]["4x3"] = json!(c);
            }
            if let Some(t) = ch["shortTitle"].as_str().filter(|s| !s.trim().is_empty()) {
                drafts["channels"]["shortTitle"] = json!(t);
            }
            if let Some(d) = ch["body"].as_str().filter(|s| !s.trim().is_empty()) {
                drafts["channels"]["body"] = json!(d);
            }
        }
        if let Some(yt) = plats.get("youtube") {
            if let Some(v) = yt["video"].as_str().and_then(resolve_if_exists).or_else(|| root_video.clone()) {
                drafts["youtube"]["video"] = json!(v);
            }
            if let Some(c) = cover_for("youtube").or_else(|| cover_for("16x9")) {
                drafts["youtube"]["covers"]["youtube"] = json!(c);
            }
            if let Some(sub) = yt["subtitle"].as_str().and_then(resolve_if_exists) {
                drafts["youtube"]["subtitle"] = json!(sub);
                drafts["youtube"]["upload_subtitle"] = json!(cfg.youtube.upload_subtitle);
            }
            if let Some(t) = yt["title"].as_str().filter(|s| !s.trim().is_empty()) {
                drafts["youtube"]["title"] = json!(t);
            }
            if let Some(d) = yt["desc"].as_str().filter(|s| !s.trim().is_empty()) {
                drafts["youtube"]["desc"] = json!(d);
            }
        }
        if let Some(x) = plats.get("x") {
            if let Some(v) = x["video"].as_str().and_then(resolve_if_exists).or_else(|| root_video.clone()) {
                drafts["x"]["video"] = json!(v);
            }
            if let Some(t) = x["text"].as_str().filter(|s| !s.trim().is_empty()) {
                drafts["x"]["text"] = json!(t);
            }
        }
    }

    let video_json: Vec<Value> = videos
        .iter()
        .map(|v| {
            json!({
                "rel": v.rel,
                "path": v.path,
                "name": v.name,
                "bytes": v.bytes,
                "hint": v.hint,
            })
        })
        .collect();
    let image_json: Vec<Value> = images
        .iter()
        .map(|img| {
            json!({
                "rel": img.rel,
                "path": img.path,
                "name": img.name,
                "bytes": img.bytes,
                "width": img.width,
                "height": img.height,
                "ratio": img.ratio,
                "preview_url": format!("/api/publisher/asset?path={}", url_encode_query_val(&img.path)),
            })
        })
        .collect();
    let sub_json: Vec<Value> = subtitles
        .iter()
        .map(|s| {
            json!({
                "rel": s.rel,
                "path": s.path,
                "name": s.name,
                "bytes": s.bytes,
                "lang_hint": s.lang_hint,
            })
        })
        .collect();
    let text_json: Vec<Value> = texts
        .iter()
        .map(|t| {
            json!({
                "rel": t.rel,
                "path": t.path,
                "name": t.name,
                "bytes": t.bytes,
            })
        })
        .collect();

    Ok(json!({
        "dir": dir_str,
        "label": label,
        "mode": if has_publish_json { "publish_json" } else { "smart_scan" },
        "has_publish_json": has_publish_json,
        "videos": video_json,
        "images": image_json,
        "subtitles": sub_json,
        "texts": text_json,
        "shared": {
            "title": shared_title,
            "shortTitle": make_short_title(&shared_title),
            "desc": shared_desc,
            "topics": shared_topics,
            "tags": shared_tags,
        },
        "drafts": drafts,
    }))
}

fn list_recent_jobs(c: &Connection, limit: i64) -> Result<Vec<Value>> {
    let mut stmt = c.prepare(
        "SELECT id, day, platform, state, auto_submit, delivery_dir, payload_json, schedule,
                created_at, updated_at, claimed_at, finished_at, progress_json, result_json,
                published_url, error
         FROM daily_video_publish_jobs ORDER BY id DESC LIMIT ?1",
    )?;
    let rows = stmt
        .query_map([limit], |r| {
            let payload: Value =
                serde_json::from_str(&r.get::<_, String>(6)?).unwrap_or_else(|_| json!({}));
            let progress: Value =
                serde_json::from_str(&r.get::<_, String>(12)?).unwrap_or_else(|_| json!([]));
            let result: Option<Value> = r
                .get::<_, Option<String>>(13)?
                .and_then(|s| serde_json::from_str(&s).ok());
            Ok(json!({
                "id": r.get::<_, i64>(0)?,
                "day": r.get::<_, String>(1)?,
                "platform": r.get::<_, String>(2)?,
                "state": r.get::<_, String>(3)?,
                "auto_submit": r.get::<_, i64>(4)? != 0,
                "delivery_dir": r.get::<_, String>(5)?,
                "payload": payload,
                "schedule": r.get::<_, Option<String>>(7)?,
                "created_at": r.get::<_, String>(8)?,
                "updated_at": r.get::<_, String>(9)?,
                "claimed_at": r.get::<_, Option<String>>(10)?,
                "finished_at": r.get::<_, Option<String>>(11)?,
                "progress": progress,
                "result": result,
                "published_url": r.get::<_, Option<String>>(14)?,
                "error": r.get::<_, Option<String>>(15)?,
            }))
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    Ok(rows)
}

fn record_recent_dir(c: &mut Connection, dir: &str, label: &str) -> Result<()> {
    let at = Utc::now().to_rfc3339();
    let tx = c.transaction_with_behavior(TransactionBehavior::Immediate)?;
    tx.execute(
        "INSERT INTO publisher_recent_dirs(dir, label, last_used_at)
         VALUES(?1, ?2, ?3)
         ON CONFLICT(dir) DO UPDATE SET label=excluded.label, last_used_at=excluded.last_used_at",
        params![dir, label, at],
    )?;
    tx.execute(
        "DELETE FROM publisher_recent_dirs WHERE dir NOT IN (
            SELECT dir FROM publisher_recent_dirs ORDER BY last_used_at DESC LIMIT 12
        )",
        [],
    )?;
    tx.commit()?;
    Ok(())
}

fn list_recent_dirs(c: &Connection) -> Result<Vec<Value>> {
    let mut stmt = c.prepare(
        "SELECT dir, label, last_used_at FROM publisher_recent_dirs ORDER BY last_used_at DESC LIMIT 10",
    )?;
    let rows = stmt
        .query_map([], |r| {
            let dir: String = r.get(0)?;
            let label: String = r.get(1)?;
            let last_used_at: String = r.get(2)?;
            Ok((dir, label, last_used_at))
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    Ok(rows
        .into_iter()
        .filter(|(dir, _, _)| FsPath::new(dir).is_dir())
        .map(|(dir, label, last_used_at)| {
            json!({ "dir": dir, "label": label, "last_used_at": last_used_at })
        })
        .collect())
}

fn list_daily_shortcuts(media_root: &FsPath) -> Vec<Value> {
    let Ok(entries) = fs::read_dir(media_root) else {
        return Vec::new();
    };
    let mut days: Vec<String> = entries
        .flatten()
        .filter_map(|e| {
            let name = e.file_name().to_string_lossy().to_string();
            name.strip_suffix("-daily").map(str::to_string)
        })
        .filter(|d| d.len() == 10 && chrono::NaiveDate::parse_from_str(d, "%Y-%m-%d").is_ok())
        .collect();
    days.sort();
    days.reverse();
    let mut out = Vec::new();
    for day in days.into_iter().take(6) {
        if let Some((dir, has_pj)) = find_latest_delivery(media_root, &day) {
            out.push(json!({
                "day": day,
                "label": format!("日报 {day}"),
                "dir": dir.to_string_lossy().replace('\\', "/"),
                "has_publish_json": has_pj,
            }));
            if out.len() >= 3 {
                break;
            }
        }
    }
    out
}

const EXTENSION_ONLINE_AFTER_SECONDS: i64 = 90;
const QUEUED_STALE_AFTER_SECONDS: i64 = 90;

fn seconds_since_rfc3339(now: chrono::DateTime<Utc>, raw: &str) -> Option<i64> {
    let at = chrono::DateTime::parse_from_rfc3339(raw).ok()?.with_timezone(&Utc);
    Some((now - at).num_seconds().max(0))
}

fn publisher_extension_state(c: &Connection, now: chrono::DateTime<Utc>) -> Result<Value> {
    let row: Option<(
        String,
        String,
        String,
        i64,
        Option<String>,
        Option<String>,
        Option<String>,
        Option<String>,
    )> = c
        .query_row(
            "SELECT build_id, booted_at, last_seen_at, seen_count, engine, profile_tag, instance_uuid, diagnostics
             FROM browser_extension_runtime WHERE engine='chrome' ORDER BY last_seen_at DESC LIMIT 1",
            [],
            |r| {
                Ok((
                    r.get(0)?,
                    r.get(1)?,
                    r.get(2)?,
                    r.get(3)?,
                    r.get(4)?,
                    r.get(5)?,
                    r.get(6)?,
                    r.get(7)?,
                ))
            },
        )
        .optional()?;
    let Some((build_id, booted_at, last_seen_at, seen_count, engine, profile_tag, instance_uuid, diagnostics_raw)) = row else {
        return Ok(json!({
            "available": false,
            "online": false,
            "state": "offline",
            "heartbeat_age_seconds": null,
            "online_after_seconds": EXTENSION_ONLINE_AFTER_SECONDS,
        }));
    };
    let age = seconds_since_rfc3339(now, &last_seen_at);
    let online = age.is_some_and(|seconds| seconds <= EXTENSION_ONLINE_AFTER_SECONDS);
    let diagnostics = diagnostics_raw.and_then(|raw| serde_json::from_str::<Value>(&raw).ok());
    Ok(json!({
        "available": true,
        "online": online,
        "state": if online { "online" } else { "stale" },
        "build_id": build_id,
        "booted_at": booted_at,
        "last_seen_at": last_seen_at,
        "seen_count": seen_count,
        "engine": engine,
        "profile_tag": profile_tag,
        "instance_uuid": instance_uuid,
        "heartbeat_age_seconds": age,
        "online_after_seconds": EXTENSION_ONLINE_AFTER_SECONDS,
        "diagnostics": diagnostics,
    }))
}

fn publisher_queue_state(c: &Connection, now: chrono::DateTime<Utc>) -> Result<Value> {
    let queued_count: i64 = c.query_row(
        "SELECT COUNT(*) FROM daily_video_publish_jobs WHERE state='queued'",
        [],
        |r| r.get(0),
    )?;
    let oldest: Option<(i64, String, String)> = c
        .query_row(
            "SELECT id, platform, created_at FROM daily_video_publish_jobs
             WHERE state='queued' ORDER BY id ASC LIMIT 1",
            [],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )
        .optional()?;
    let Some((oldest_id, platform, created_at)) = oldest else {
        return Ok(json!({
            "queued_count": 0,
            "state": "empty",
            "stale_after_seconds": QUEUED_STALE_AFTER_SECONDS,
            "message": "当前没有排队待领取的视频发布任务",
        }));
    };
    let active_count: i64 = c.query_row(
        "SELECT COUNT(*) FROM daily_video_publish_jobs WHERE state IN ('claimed','running')",
        [],
        |r| r.get(0),
    )?;
    let age = seconds_since_rfc3339(now, &created_at);
    let stalled = active_count == 0 && age.is_some_and(|seconds| seconds >= QUEUED_STALE_AFTER_SECONDS);
    let age_text = age.map(|seconds| format!("{seconds} 秒")).unwrap_or_else(|| "未知时长".into());
    Ok(json!({
        "queued_count": queued_count,
        "active_count": active_count,
        "oldest_id": oldest_id,
        "oldest_platform": platform,
        "oldest_created_at": created_at,
        "oldest_age_seconds": age,
        "state": if stalled { "stalled" } else { "waiting" },
        "stale_after_seconds": QUEUED_STALE_AFTER_SECONDS,
        "message": if stalled {
            format!("最早任务 #{oldest_id} 已排队 {age_text} 仍未被受管 Chrome 领取；请检查扩展/受管 Chrome，可取消后重发")
        } else if active_count > 0 {
            format!("最早任务 #{oldest_id} 已排队 {age_text}；受管 Chrome 正在执行前一发布任务，完成后会自动续领")
        } else {
            format!("最早任务 #{oldest_id} 已排队 {age_text}，等待受管 Chrome 扩展下一次领取")
        },
    }))
}

fn publisher_browser_state(
    c: &Connection,
    host_control: Option<&FsPath>,
    now: chrono::DateTime<Utc>,
) -> Result<Value> {
    let extension = publisher_extension_state(c, now)?;
    let watchdog = crate::workbench_host::watchdog_status(host_control).unwrap_or_else(|err| {
        json!({
            "available": false,
            "enabled": false,
            "state": "error",
            "detail": err.to_string(),
        })
    });
    let extension_online = extension["online"].as_bool().unwrap_or(false);
    let watchdog_state = watchdog["state"].as_str().unwrap_or("unavailable");
    let normal_window_count = extension["diagnostics"]["daily_video_publish"]["normal_window_count"].as_i64();
    let lane_busy = extension["diagnostics"]["daily_video_publish"]["busy"].as_bool();
    let lane_last_error = extension["diagnostics"]["daily_video_publish"]["last_error"].as_str();

    let state = if !extension_online {
        "offline"
    } else if matches!(watchdog_state, "starting" | "waiting") {
        "starting"
    } else if watchdog_state == "blocked" {
        "blocked"
    } else if normal_window_count == Some(0) {
        "no_windows"
    } else {
        "ready"
    };
    let message = match state {
        "offline" => format!(
            "受管 Chrome 扩展心跳不可用或已超过 {} 秒；新任务会排队等待，请先拉起受管 Chrome",
            EXTENSION_ONLINE_AFTER_SECONDS
        ),
        "no_windows" => "扩展在线，但受管 Chrome 当前没有正常窗口；扩展领单后会自动拉新窗口，若持续未领取请检查浏览器".to_string(),
        "starting" => "受管 Chrome 守护正在拉起浏览器，请稍候".to_string(),
        "blocked" => format!(
            "受管 Chrome 守护已阻塞{}{}",
            watchdog["detail"].as_str().map(|d| format!("：{d}")).unwrap_or_default(),
            lane_last_error.map(|e| format!("；扩展最近错误：{e}")).unwrap_or_default()
        ),
        _ => format!(
            "扩展在线，受管 Chrome 可领取发布任务{}",
            if lane_busy == Some(true) { "（视频发布车道执行中）" } else { "" }
        ),
    };
    Ok(json!({
        "state": state,
        "message": message,
        "extension": extension,
        "watchdog": watchdog,
        "normal_window_count": normal_window_count,
        "lane_busy": lane_busy,
        "can_launch": watchdog["available"].as_bool().unwrap_or(false),
    }))
}

pub async fn publisher_overview(
    State(app): State<Arc<App>>,
    h: HeaderMap,
) -> ApiResult<Json<Value>> {
    same_host(&app, &h)?;
    let c = connection_read(&app.db)?;
    let (config, config_updated_at) = load_config(&c)?;
    let recent_dirs = list_recent_dirs(&c)?;
    let jobs = list_recent_jobs(&c, 50)?;
    let daily_shortcuts = list_daily_shortcuts(FsPath::new(MEDIA_ROOT));
    let now = Utc::now();
    let browser = publisher_browser_state(&c, app.host_control.as_deref(), now)?;
    let queue = publisher_queue_state(&c, now)?;
    Ok(Json(json!({
        "platforms": platform_registry(),
        "config": config,
        "config_updated_at": config_updated_at,
        "recent_dirs": recent_dirs,
        "daily_shortcuts": daily_shortcuts,
        "jobs": jobs,
        "browser": browser,
        "queue": queue,
    })))
}

pub async fn publisher_scan(
    State(app): State<Arc<App>>,
    h: HeaderMap,
    Json(v): Json<Value>,
) -> ApiResult<Json<Value>> {
    same_host(&app, &h)?;
    let raw_dir = v["dir"].as_str().unwrap_or("").trim().trim_matches('"');
    if raw_dir.is_empty() {
        return Err(invalid(StatusCode::BAD_REQUEST, "请输入要扫描的本地素材目录路径"));
    }
    let dir_path = PathBuf::from(raw_dir);
    if !dir_path.is_dir() {
        return Err(invalid(
            StatusCode::BAD_REQUEST,
            &format!("目录不存在或不是文件夹：{raw_dir}"),
        ));
    }
    let (config, config_updated_at) = {
        let c = connection_read(&app.db)?;
        load_config(&c)?
    };
    let mut scanned = scan_directory(&dir_path, &config)
        .map_err(|e| invalid(StatusCode::BAD_REQUEST, &e.to_string()))?;
    let clean_dir = scanned["dir"].as_str().unwrap_or(raw_dir).to_string();
    let label = scanned["label"].as_str().unwrap_or("素材目录").to_string();
    let mut c = connection(&app.db)?;
    let _ = record_recent_dir(&mut c, &clean_dir, &label);
    let recent_dirs = list_recent_dirs(&c)?;
    if let Some(obj) = scanned.as_object_mut() {
        obj.insert("config".into(), serde_json::to_value(&config)?);
        obj.insert("config_updated_at".into(), json!(config_updated_at));
        obj.insert("recent_dirs".into(), json!(recent_dirs));
    }
    Ok(Json(scanned))
}

pub async fn publisher_asset(
    State(app): State<Arc<App>>,
    Query(q): Query<HashMap<String, String>>,
    h: HeaderMap,
) -> ApiResult<Response> {
    same_host(&app, &h)?;
    let raw = q.get("path").map(String::as_str).unwrap_or("").trim();
    if raw.is_empty() {
        return Err(invalid(StatusCode::BAD_REQUEST, "缺少图片路径参数 path"));
    }
    let p = FsPath::new(raw);
    if !p.is_absolute() || !p.is_file() {
        return Err(invalid(StatusCode::NOT_FOUND, "图片文件不存在"));
    }
    let ext = p
        .extension()
        .and_then(|e| e.to_str())
        .map(|s| s.to_ascii_lowercase())
        .unwrap_or_default();
    let mime = match ext.as_str() {
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "webp" => "image/webp",
        _ => return Err(invalid(StatusCode::FORBIDDEN, "仅允许预览 png/jpg/webp 封面图")),
    };
    let bytes = fs::read(p).map_err(|_| invalid(StatusCode::NOT_FOUND, "读取图片失败"))?;
    Ok((
        [
            (header::CONTENT_TYPE, mime),
            (header::CACHE_CONTROL, "no-cache"),
            (header::X_CONTENT_TYPE_OPTIONS, "nosniff"),
        ],
        bytes,
    )
        .into_response())
}

pub async fn publisher_pick_dir(
    State(app): State<Arc<App>>,
    h: HeaderMap,
) -> ApiResult<Json<Value>> {
    same_host(&app, &h)?;
    #[cfg(windows)]
    {
        let picked = tokio::task::spawn_blocking(|| -> Result<Option<String>> {
            use std::os::windows::process::CommandExt;
            const CREATE_NO_WINDOW: u32 = 0x0800_0000;
            let script = r#"
Add-Type -AssemblyName System.Windows.Forms
$dlg = New-Object System.Windows.Forms.FolderBrowserDialog
$dlg.Description = '选择要发布的视频/图文素材文件夹'
$dlg.UseDescriptionForTitle = $true
$dlg.ShowNewFolderButton = $false
$top = New-Object System.Windows.Forms.Form
$top.TopMost = $true
$top.StartPosition = 'CenterScreen'
$res = $dlg.ShowDialog($top)
$top.Dispose()
if ($res -eq [System.Windows.Forms.DialogResult]::OK) {
  [Console]::OutputEncoding = [System.Text.Encoding]::UTF8
  Write-Output $dlg.SelectedPath
}
"#;
            let out = std::process::Command::new("powershell.exe")
                .args(["-NoProfile", "-STA", "-Command", script])
                .creation_flags(CREATE_NO_WINDOW)
                .output()?;
            let text = String::from_utf8_lossy(&out.stdout).trim().to_string();
            if text.is_empty() {
                Ok(None)
            } else {
                Ok(Some(text.replace('\\', "/")))
            }
        })
        .await
        .map_err(|e| invalid(StatusCode::INTERNAL_SERVER_ERROR, &format!("目录选择器异常：{e}")))?
        .map_err(|e| invalid(StatusCode::INTERNAL_SERVER_ERROR, &format!("打开目录选择器失败：{e}")))?;
        Ok(Json(json!({ "dir": picked, "canceled": picked.is_none() })))
    }
    #[cfg(not(windows))]
    {
        Ok(Json(json!({ "dir": null, "canceled": true })))
    }
}

fn infer_day_tag_for_dir(dir: &str) -> String {
    for part in dir.split(['/', '\\']) {
        if part.len() >= 10 {
            let head = &part[..10];
            if chrono::NaiveDate::parse_from_str(head, "%Y-%m-%d").is_ok() {
                return head.to_string();
            }
        }
    }
    (Utc::now() + Duration::hours(8)).format("%Y-%m-%d").to_string()
}

pub async fn publisher_dispatch(
    State(app): State<Arc<App>>,
    h: HeaderMap,
    Json(v): Json<Value>,
) -> ApiResult<Json<Value>> {
    same_host(&app, &h)?;
    let dir_str = v["dir"]
        .as_str()
        .or_else(|| v["delivery_dir"].as_str())
        .unwrap_or("")
        .trim()
        .trim_matches('"');
    if dir_str.is_empty() || !FsPath::new(dir_str).is_dir() {
        return Err(invalid(StatusCode::BAD_REQUEST, "素材目录不存在，请先扫描有效本地目录"));
    }
    let dir_path = FsPath::new(dir_str);
    let selected = v["platforms"]
        .as_array()
        .ok_or_else(|| invalid(StatusCode::BAD_REQUEST, "请至少选择一个发布平台"))?;
    if selected.is_empty() {
        return Err(invalid(StatusCode::BAD_REQUEST, "请至少选择一个发布平台"));
    }
    let schedule = v["schedule"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    let payloads = v["payloads"]
        .as_object()
        .ok_or_else(|| invalid(StatusCode::BAD_REQUEST, "缺少平台发布参数 payloads"))?;

    let mut validated: BTreeMap<String, (bool, Value)> = BTreeMap::new();
    for item in selected {
        let plat = item.as_str().unwrap_or("").trim();
        if !PLATFORMS.contains(&plat) {
            return Err(invalid(
                StatusCode::BAD_REQUEST,
                &format!("平台 {plat} 尚未启用执行适配器"),
            ));
        }
        let raw_p = payloads
            .get(plat)
            .ok_or_else(|| invalid(StatusCode::BAD_REQUEST, &format!("缺少 {plat} 发布参数")))?;
        let auto_submit = raw_p["auto_submit"].as_bool().unwrap_or(false);
        let checked = validate_platform_payload(plat, dir_path, raw_p)
            .map_err(|e| invalid(StatusCode::BAD_REQUEST, &e.to_string()))?;
        validated.insert(plat.to_string(), (auto_submit, checked));
    }

    let day_tag = infer_day_tag_for_dir(dir_str);
    let at = Utc::now().to_rfc3339();
    let clean_dir = dir_str.replace('\\', "/");
    let mut c = connection(&app.db)?;
    let tx = c.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let mut created_ids = Vec::new();
    for (plat, (auto_submit, payload)) in validated {
        let active: i64 = tx.query_row(
            "SELECT COUNT(*) FROM daily_video_publish_jobs
             WHERE platform=?1 AND state IN ('queued','claimed','running')",
            params![plat],
            |r| r.get(0),
        )?;
        if active > 0 {
            return Err(invalid(
                StatusCode::CONFLICT,
                &format!("{plat} 已有在途发布任务，请等待完成或取消后再派发"),
            ));
        }
        let init_progress = serde_json::to_string(
            &json!([{"at": at, "step": "queued", "message": "已入队，等待受管 Chrome 扩展领取"}]),
        )?;
        tx.execute(
            "INSERT INTO daily_video_publish_jobs(
                day, platform, state, auto_submit, delivery_dir, payload_json, schedule,
                created_at, updated_at, progress_json
             ) VALUES(?1, ?2, 'queued', ?3, ?4, ?5, ?6, ?7, ?7, ?8)",
            params![
                day_tag,
                plat,
                if auto_submit { 1 } else { 0 },
                clean_dir,
                payload.to_string(),
                schedule,
                at,
                init_progress,
            ],
        )?;
        created_ids.push(tx.last_insert_rowid());
    }
    tx.commit()?;
    let label = dir_path
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or(&clean_dir);
    let _ = record_recent_dir(&mut c, &clean_dir, label);
    let jobs = list_recent_jobs(&c, 50)?;
    let now = Utc::now();
    let browser = publisher_browser_state(&c, app.host_control.as_deref(), now)?;
    let queue = publisher_queue_state(&c, now)?;
    Ok(Json(json!({"created_ids": created_ids, "jobs": jobs, "browser": browser, "queue": queue})))
}

pub async fn publisher_cancel_job(
    State(app): State<Arc<App>>,
    Path(id): Path<i64>,
    h: HeaderMap,
) -> ApiResult<Json<Value>> {
    same_host(&app, &h)?;
    let at = Utc::now().to_rfc3339();
    let mut c = connection(&app.db)?;
    let tx = c.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let updated = tx.execute(
        "UPDATE daily_video_publish_jobs
         SET state='canceled', finished_at=?2, updated_at=?2, error='已由用户在发布中心取消'
         WHERE id=?1 AND state IN ('queued','claimed','running','awaiting_manual')",
        params![id, at],
    )?;
    tx.commit()?;
    if updated == 0 {
        return Err(invalid(StatusCode::CONFLICT, "任务不存在或已结束，无法取消"));
    }
    let jobs = list_recent_jobs(&c, 50)?;
    Ok(Json(json!({"canceled": id, "jobs": jobs})))
}

pub async fn publisher_retry_job(
    State(app): State<Arc<App>>,
    Path(id): Path<i64>,
    h: HeaderMap,
) -> ApiResult<Json<Value>> {
    same_host(&app, &h)?;
    let at = Utc::now().to_rfc3339();
    let mut c = connection(&app.db)?;
    let tx = c.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let row: Option<(String, String, i64, String, String, Option<String>)> = tx
        .query_row(
            "SELECT day, platform, auto_submit, delivery_dir, payload_json, schedule
             FROM daily_video_publish_jobs
             WHERE id=?1 AND state IN ('failed','canceled','awaiting_manual')",
            [id],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?, r.get(5)?)),
        )
        .optional()?;
    let Some((day, platform, auto_submit, delivery_dir, payload_json, schedule)) = row else {
        return Err(invalid(
            StatusCode::CONFLICT,
            "仅失败、已取消或待人工确认的任务支持重新入队",
        ));
    };
    let active: i64 = tx.query_row(
        "SELECT COUNT(*) FROM daily_video_publish_jobs
         WHERE platform=?1 AND state IN ('queued','claimed','running')",
        [&platform],
        |r| r.get(0),
    )?;
    if active > 0 {
        return Err(invalid(
            StatusCode::CONFLICT,
            &format!("{platform} 当前已有在途任务，请稍后再重试"),
        ));
    }
    let init_progress = serde_json::to_string(
        &json!([{"at": at, "step": "queued", "message": format!("由任务 #{id} 发起重发，等待受管 Chrome 领取")}]),
    )?;
    tx.execute(
        "INSERT INTO daily_video_publish_jobs(
            day, platform, state, auto_submit, delivery_dir, payload_json, schedule,
            created_at, updated_at, progress_json
         ) VALUES(?1, ?2, 'queued', ?3, ?4, ?5, ?6, ?7, ?7, ?8)",
        params![
            day,
            platform,
            auto_submit,
            delivery_dir,
            payload_json,
            schedule,
            at,
            init_progress,
        ],
    )?;
    let new_id = tx.last_insert_rowid();
    tx.commit()?;
    let jobs = list_recent_jobs(&c, 50)?;
    Ok(Json(json!({"retried_from": id, "new_id": new_id, "jobs": jobs})))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn fixture_app(name: &str) -> Arc<App> {
        let root = std::env::temp_dir().join(format!(
            "ym-dvp-publisher-{}-{}",
            std::process::id(),
            name
        ));
        let _ = fs::remove_dir_all(&root);
        fs::create_dir_all(root.join("state")).unwrap();
        fs::create_dir_all(root.join("docs/operations")).unwrap();
        fs::create_dir_all(root.join("assets")).unwrap();
        fs::create_dir_all(root.join("reader")).unwrap();
        fs::create_dir_all(root.join("plugins")).unwrap();
        Arc::new(App {
            db: root.join("state/ops.sqlite3"),
            assets: root.join("assets"),
            docs: root.join("docs/operations"),
            reader: root.join("reader"),
            port: 8774,
            daily: true,
            host_control: Some(root.join("state/runtime/workbench/host")),
            task_clock: false,
            video_clock: false,
            video_bili_chrome: false,
            video_x_live: false,
            video_creator_live: false,
            growth_observer: false,
            relationship_legacy_baseline: false,
            x_dispatch_fixture: false,
            x_short_live: false,
            w1: crate::morning_w1::Execution::Disabled,
            w1_busy: Arc::default(),
            forum_w2_native: false,
            round_source_busy: Arc::default(),
            firefox_observer: None,
            observed_firefox: Arc::default(),
            shared_metrics: Arc::default(),
            observation_clock: None,
            plugin_root: root.join("plugins"),
            plugin_runtime: Default::default(),
            isolated_api: false,
            installed: None,
            reader_bundle: None,
            updater: None,
        })
    }

    fn host_headers() -> HeaderMap {
        let mut h = HeaderMap::new();
        h.insert(header::HOST, axum::http::HeaderValue::from_static("127.0.0.1:8774"));
        h
    }

    #[tokio::test]
    async fn publisher_dispatch_cancel_retry_still_work_with_health_fields() {
        let app = fixture_app("dispatch-cancel-retry");
        let media_dir = app.docs.join("publisher-media-test");
        fs::create_dir_all(&media_dir).unwrap();
        fs::write(media_dir.join("video.mp4"), b"test-video").unwrap();
        let dir = media_dir.to_string_lossy().replace('\\', "/");
        let request = || {
            json!({
                "dir": dir,
                "platforms": ["x"],
                "payloads": {
                    "x": {"video": "video.mp4", "text": "发布中心回归测试", "auto_submit": false}
                }
            })
        };
        let Json(out) = publisher_dispatch(State(app.clone()), host_headers(), Json(request()))
            .await
            .unwrap();
        let id = out["created_ids"][0].as_i64().unwrap();
        assert!(out["browser"].is_object());
        assert!(out["queue"].is_object());
        assert_eq!(out["queue"]["queued_count"], 1);

        let duplicate = publisher_dispatch(State(app.clone()), host_headers(), Json(request()))
            .await
            .unwrap_err();
        assert_eq!(duplicate.0, StatusCode::CONFLICT);

        let Json(canceled) = publisher_cancel_job(State(app.clone()), Path(id), host_headers())
            .await
            .unwrap();
        assert_eq!(canceled["canceled"], id);
        assert!(canceled["jobs"].as_array().unwrap().iter().any(|j| j["id"] == id && j["state"] == "canceled"));

        let Json(retried) = publisher_retry_job(State(app), Path(id), host_headers())
            .await
            .unwrap();
        let new_id = retried["new_id"].as_i64().unwrap();
        assert_ne!(new_id, id);
        assert!(retried["jobs"].as_array().unwrap().iter().any(|j| j["id"] == new_id && j["state"] == "queued"));
    }

    #[tokio::test]
    async fn publisher_overview_exposes_browser_queue_and_stale_diagnostics() {
        let app = fixture_app("overview");
        let now = Utc::now();
        {
            let c = crate::connection(&app.db).unwrap();
            assert_eq!(publisher_extension_state(&c, now).unwrap()["state"], "offline");
            assert_eq!(publisher_queue_state(&c, now).unwrap()["state"], "empty");
            let fresh = now.to_rfc3339();
            let old = (now - Duration::seconds(QUEUED_STALE_AFTER_SECONDS + 30)).to_rfc3339();
            let diagnostics = serde_json::to_string(&json!({
                "daily_video_publish": {"busy": false, "normal_window_count": 0}
            }))
            .unwrap();
            c.execute(
                "INSERT INTO browser_extension_runtime(
                    build_id, booted_at, manifest_version, extension_url, instance_uuid, engine, profile_tag,
                    diagnostics, first_seen_at, last_seen_at, seen_count
                 ) VALUES('test-build', ?1, 'test', 'chrome-extension://test', 'instance', 'chrome', 'profile', ?2, ?1, ?1, 1)",
                params![fresh, diagnostics],
            )
            .unwrap();
            c.execute(
                "INSERT INTO daily_video_publish_jobs(
                    day, platform, state, auto_submit, delivery_dir, payload_json, schedule,
                    created_at, updated_at, progress_json
                 ) VALUES('2026-12-27', 'youtube', 'queued', 1, ?1, '{}', NULL, ?2, ?2, '[]')",
                params![std::env::temp_dir().to_string_lossy().replace('\\', "/"), old],
            )
            .unwrap();
        }

        let Json(out) = publisher_overview(State(app.clone()), host_headers()).await.unwrap();
        assert_eq!(out["browser"]["extension"]["online"], true);
        assert_eq!(out["browser"]["normal_window_count"], 0);
        assert_eq!(out["browser"]["state"], "no_windows");
        assert_eq!(out["browser"]["watchdog"]["available"], true);
        assert_eq!(out["queue"]["state"], "stalled");
        assert_eq!(out["queue"]["queued_count"], 1);
        assert!(out["queue"]["message"].as_str().unwrap().contains("仍未被受管 Chrome 领取"));

        let stale = (now - Duration::seconds(EXTENSION_ONLINE_AFTER_SECONDS + 10)).to_rfc3339();
        {
            let c = crate::connection(&app.db).unwrap();
            c.execute(
                "UPDATE browser_extension_runtime SET last_seen_at=?1 WHERE build_id='test-build'",
                [stale],
            )
            .unwrap();
        }
        let Json(stale_out) = publisher_overview(State(app.clone()), host_headers()).await.unwrap();
        assert_eq!(stale_out["browser"]["extension"]["state"], "stale");
        assert_eq!(stale_out["browser"]["extension"]["online"], false);
        assert_eq!(stale_out["browser"]["state"], "offline");

        let job_id: i64 = {
            let c = crate::connection(&app.db).unwrap();
            c.query_row("SELECT id FROM daily_video_publish_jobs ORDER BY id LIMIT 1", [], |r| r.get(0)).unwrap()
        };
        {
            let c = crate::connection(&app.db).unwrap();
            c.execute(
                "INSERT INTO daily_video_publish_jobs(
                    day, platform, state, auto_submit, delivery_dir, payload_json, schedule,
                    created_at, updated_at, progress_json
                 ) VALUES('2026-12-27', 'x', 'queued', 1, ?1, '{}', NULL, ?2, ?2, '[]')",
                params![std::env::temp_dir().to_string_lossy().replace('\\', "/"), (now - Duration::seconds(QUEUED_STALE_AFTER_SECONDS + 30)).to_rfc3339()],
            )
            .unwrap();
            c.execute(
                "UPDATE daily_video_publish_jobs SET state='claimed', lease='lease-test', claimed_at=?1, updated_at=?1 WHERE id=?2",
                params![now.to_rfc3339(), job_id],
            )
            .unwrap();
            let queue = publisher_queue_state(&c, now).unwrap();
            assert_eq!(queue["state"], "waiting");
            assert_eq!(queue["active_count"], 1);
            assert!(queue["message"].as_str().unwrap().contains("正在执行前一发布任务"));
        }
        let Json(probe) = transport(
            State(app.clone()),
            host_headers(),
            Json(json!({"action":"probe","id":job_id,"lease":"lease-test"})),
        )
        .await
        .unwrap();
        assert_eq!(probe["state"], "claimed");
        {
            let c = crate::connection(&app.db).unwrap();
            c.execute(
                "UPDATE daily_video_publish_jobs SET state='canceled', updated_at=?1 WHERE id=?2",
                params![now.to_rfc3339(), job_id],
            )
            .unwrap();
        }
        let err = transport(
            State(app.clone()),
            host_headers(),
            Json(json!({"action":"probe","id":job_id,"lease":"lease-test"})),
        )
        .await
        .unwrap_err();
        assert_eq!(err.0, StatusCode::CONFLICT);
        let progress_err = transport(
            State(app.clone()),
            host_headers(),
            Json(json!({"action":"progress","id":job_id,"lease":"lease-test","step":"uploading","message":"late progress"})),
        )
        .await
        .unwrap_err();
        assert_eq!(progress_err.0, StatusCode::CONFLICT);
        let finish_err = transport(
            State(app.clone()),
            host_headers(),
            Json(json!({"action":"finish","id":job_id,"lease":"lease-test","state":"failed","error":"late failure"})),
        )
        .await
        .unwrap_err();
        assert_eq!(finish_err.0, StatusCode::CONFLICT);
        {
            let c = crate::connection(&app.db).unwrap();
            let state: String = c
                .query_row("SELECT state FROM daily_video_publish_jobs WHERE id=?1", [job_id], |r| r.get(0))
                .unwrap();
            assert_eq!(state, "canceled");
        }

        let mut enable = serde_json::Map::new();
        enable.insert("enabled".into(), json!(true));
        let Json(first) = crate::workbench_host::set_browser_watchdog(
            State(app.clone()),
            host_headers(),
            Json(enable),
        )
        .await
        .unwrap();
        assert_eq!(first["settings"]["activation"], 1);
        let mut restart = serde_json::Map::new();
        restart.insert("enabled".into(), json!(true));
        restart.insert("restart".into(), json!(true));
        let Json(second) = crate::workbench_host::set_browser_watchdog(
            State(app),
            host_headers(),
            Json(restart),
        )
        .await
        .unwrap();
        assert_eq!(second["settings"]["activation"], 2);
        assert!(second["settings"].get("restart").is_none());
    }

    #[test]
    fn config_roundtrip_and_defaults() {
        let c = Connection::open_in_memory().unwrap();
        schema(&c).unwrap();
        let (def, at) = load_config(&c).unwrap();
        assert!(at.is_none());
        assert!(!def.bilibili.auto_submit);
        assert!(!def.channels.auto_submit);
        assert!(def.youtube.auto_submit);
        assert!(def.x.auto_submit);
        assert_eq!(def.bilibili.category, "人工智能");

        let mut custom = def;
        custom.bilibili.topics = vec!["#AI科技".into(), "  羊毛团 ".into()];
        custom.bilibili.collection = " 羊毛团日报合集 ".into();
        custom.bilibili.auto_submit = true;
        let clean = sanitize_config(custom);
        assert_eq!(clean.bilibili.topics, vec!["AI科技", "羊毛团"]);
        assert_eq!(clean.bilibili.collection, "羊毛团日报合集");
        assert!(clean.bilibili.auto_submit);
    }

    #[test]
    fn discover_and_validate_platform_payload() {
        let base = std::env::temp_dir().join(format!(
            "dvp-test-{}-{}",
            std::process::id(),
            Utc::now().timestamp_nanos_opt().unwrap_or(0)
        ));
        let delivery = base.join("2026-12-26-daily/daily-v1/fixed/cut01/daily-v1/delivery");
        fs::create_dir_all(delivery.join("YouTube-繁中")).unwrap();
        fs::write(delivery.join("2026-12-26-yangmao-zh-CN.mp4"), b"mp4").unwrap();
        fs::write(delivery.join("cover-4x3.png"), b"png").unwrap();
        fs::write(delivery.join("cover-16x9.png"), b"png").unwrap();
        fs::write(delivery.join("YouTube-繁中/2026-12-26-yangmao-zh-Hant.mp4"), b"yt").unwrap();
        fs::write(delivery.join("YouTube-繁中/2026-12-26-yangmao-zh-Hant.srt"), b"srt").unwrap();

        let (found_dir, has_pj) = find_latest_delivery(&base, "2026-12-26").unwrap();
        assert_eq!(found_dir, delivery);
        assert!(!has_pj);

        let manifest = synthesize_manifest("2026-12-26", &delivery, &base);
        assert_eq!(manifest["video"], "2026-12-26-yangmao-zh-CN.mp4");

        let bili_ok = validate_platform_payload(
            "bilibili",
            &delivery,
            &json!({
                "title": "测试标题",
                "desc": "测试简介",
                "video": "2026-12-26-yangmao-zh-CN.mp4",
                "covers": {"4x3": "cover-4x3.png", "bili-16x9": "cover-16x9.png"},
                "topics": ["AI情报"]
            }),
        );
        assert!(bili_ok.is_ok(), "{bili_ok:?}");

        let bili_missing_video = validate_platform_payload(
            "bilibili",
            &delivery,
            &json!({"title": "测试标题", "video": "missing.mp4"}),
        );
        assert!(bili_missing_video.is_err());

        let yt_ok = validate_platform_payload(
            "youtube",
            &delivery,
            &json!({
                "title": "繁中標題",
                "video": "YouTube-繁中/2026-12-26-yangmao-zh-Hant.mp4",
                "upload_subtitle": true,
                "subtitle": "YouTube-繁中/2026-12-26-yangmao-zh-Hant.srt"
            }),
        );
        assert!(yt_ok.is_ok(), "{yt_ok:?}");
        let _ = fs::remove_dir_all(&base);
    }

    fn fake_png_bytes(w: u32, h: u32) -> Vec<u8> {
        let mut out = Vec::with_capacity(24);
        out.extend_from_slice(b"\x89PNG\r\n\x1a\n");
        out.extend_from_slice(&13u32.to_be_bytes());
        out.extend_from_slice(b"IHDR");
        out.extend_from_slice(&w.to_be_bytes());
        out.extend_from_slice(&h.to_be_bytes());
        out
    }

    #[test]
    fn parse_png_and_classify_aspect_ratios() {
        assert_eq!(parse_image_dimensions(&fake_png_bytes(1920, 1080)), Some((1920, 1080)));
        assert_eq!(classify_aspect_ratio(1920, 1080), "16:9");
        assert_eq!(classify_aspect_ratio(1440, 1080), "4:3");
        assert_eq!(classify_aspect_ratio(1080, 1440), "3:4");
        assert_eq!(classify_aspect_ratio(1080, 1920), "9:16");
        assert_eq!(classify_aspect_ratio(1000, 1000), "1:1");
    }

    #[test]
    fn smart_scan_arbitrary_folder_without_publish_json() {
        let base = std::env::temp_dir().join(format!(
            "pub-scan-test-{}-{}",
            std::process::id(),
            Utc::now().timestamp_nanos_opt().unwrap_or(0)
        ));
        fs::create_dir_all(&base).unwrap();
        fs::write(base.join("product-demo.mp4"), b"video-data").unwrap();
        fs::write(base.join("a.png"), fake_png_bytes(1920, 1080)).unwrap();
        fs::write(base.join("b.png"), fake_png_bytes(1440, 1080)).unwrap();
        fs::write(base.join("c.png"), fake_png_bytes(1080, 1440)).unwrap();
        fs::write(base.join("zh.srt"), b"1\n00:00:00,000 --> 00:00:02,000\nhello\n").unwrap();
        fs::write(
            base.join("文案.md"),
            "# 自建开源工作流实测\n一条通用目录也能自动识别并分发四平台 #效率工具 #AI工作流\n",
        )
        .unwrap();

        let cfg = DailyVideoPublishConfig::default();
        let scanned = scan_directory(&base, &cfg).unwrap();
        assert_eq!(scanned["mode"], "smart_scan");
        assert_eq!(scanned["has_publish_json"], false);
        assert_eq!(scanned["videos"].as_array().unwrap().len(), 1);
        assert_eq!(scanned["images"].as_array().unwrap().len(), 3);
        assert_eq!(scanned["subtitles"].as_array().unwrap().len(), 1);
        assert_eq!(scanned["shared"]["title"], "自建开源工作流实测");
        assert!(scanned["shared"]["topics"].as_array().unwrap().iter().any(|v| v == "效率工具"));
        // Aspect-ratio auto-matching (even when filenames are just a.png/b.png/c.png!)
        assert!(scanned["drafts"]["bilibili"]["covers"]["4x3"].as_str().unwrap().ends_with("/b.png"));
        assert!(scanned["drafts"]["bilibili"]["covers"]["bili-16x9"].as_str().unwrap().ends_with("/a.png"));
        assert!(scanned["drafts"]["channels"]["covers"]["3x4"].as_str().unwrap().ends_with("/c.png"));
        assert!(scanned["drafts"]["youtube"]["covers"]["youtube"].as_str().unwrap().ends_with("/a.png"));
        assert!(scanned["drafts"]["youtube"]["subtitle"].as_str().unwrap().ends_with("/zh.srt"));
        assert!(scanned["drafts"]["x"]["video"].as_str().unwrap().ends_with("/product-demo.mp4"));

        let reg = platform_registry();
        assert!(reg.as_array().unwrap().len() >= 6);
        let _ = fs::remove_dir_all(&base);
    }
}
