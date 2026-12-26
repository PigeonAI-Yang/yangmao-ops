use crate::{connection, connection_read, invalid, same_host, valid_day, ApiResult, App};
use anyhow::{anyhow, ensure, Result};
use axum::{
    extract::{Path, State},
    http::{HeaderMap, StatusCode},
    Json,
};
use chrono::{Duration, Utc};
use rusqlite::{params, Connection, OptionalExtension, TransactionBehavior};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    collections::BTreeMap,
    fs,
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
        CREATE INDEX IF NOT EXISTS idx_dvp_jobs_state ON daily_video_publish_jobs(state, id);",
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
        .unwrap_or_else(|| PathBuf::from("J:/PigeonYang/yangmao-web"))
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
            let row: Option<String> = tx
                .query_row(
                    "SELECT progress_json FROM daily_video_publish_jobs WHERE id=?1 AND lease=?2",
                    params![id, lease],
                    |r| r.get(0),
                )
                .optional()?;
            let Some(prog_raw) = row else {
                return Err(invalid(StatusCode::CONFLICT, "租约无效或任务已取消"));
            };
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

#[cfg(test)]
mod tests {
    use super::*;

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
}
