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
use sha2::{Digest, Sha256};
use std::{
    collections::{BTreeMap, HashMap},
    fs,
    io::Read,
    path::{Path as FsPath, PathBuf},
    sync::Arc,
};

const MEDIA_ROOT: &str = "G:/Yangmao-Media/video";
const PLATFORMS: [&str; 4] = ["bilibili", "channels", "youtube", "x"];
const BILI_PINNED_COMMENT_FILE: &str = "B站置顶评论-章节导读.txt";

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
        );
        CREATE TABLE IF NOT EXISTS daily_video_publish_x_reply_segments(
            job_id INTEGER NOT NULL,
            segment_index INTEGER NOT NULL CHECK(segment_index >= 1),
            thread_segment INTEGER NOT NULL CHECK(thread_segment >= 2),
            intent_id TEXT NOT NULL UNIQUE,
            parent_url TEXT,
            parent_post_id TEXT,
            reply_mode TEXT NOT NULL DEFAULT 'chain',
            text TEXT NOT NULL DEFAULT '',
            images_json TEXT NOT NULL DEFAULT '[]',
            state TEXT NOT NULL DEFAULT 'pending',
            stop_kind TEXT,
            intent_at TEXT,
            published_url TEXT,
            post_id TEXT,
            receipt_json TEXT,
            error TEXT,
            updated_at TEXT NOT NULL,
            PRIMARY KEY(job_id, segment_index),
            FOREIGN KEY(job_id) REFERENCES daily_video_publish_jobs(id)
        );
        CREATE INDEX IF NOT EXISTS idx_dvp_x_reply_parent
            ON daily_video_publish_x_reply_segments(parent_post_id, state);
        CREATE TABLE IF NOT EXISTS daily_video_publish_x_delete_targets(
            job_id INTEGER NOT NULL,
            target_index INTEGER NOT NULL CHECK(target_index >= 1),
            intent_id TEXT NOT NULL UNIQUE,
            permalink TEXT NOT NULL,
            post_id TEXT NOT NULL,
            thread_segment INTEGER,
            operation_context TEXT NOT NULL DEFAULT '',
            state TEXT NOT NULL DEFAULT 'pending',
            stop_kind TEXT,
            intent_at TEXT,
            deleted_at TEXT,
            precheck_json TEXT,
            public_readback_json TEXT,
            receipt_json TEXT,
            error TEXT,
            updated_at TEXT NOT NULL,
            PRIMARY KEY(job_id, target_index),
            FOREIGN KEY(job_id) REFERENCES daily_video_publish_jobs(id)
        );
        CREATE INDEX IF NOT EXISTS idx_dvp_x_delete_post
            ON daily_video_publish_x_delete_targets(post_id, state);",
    )?;
    Ok(())
}

const MAX_X_REPLY_SEGMENTS: usize = 24;
const MAX_X_REPLY_IMAGES: usize = 4;
const MAX_X_REPLY_TEXT_CHARS: usize = 4_000;

#[derive(Clone, Debug)]
struct ValidatedReplySegment {
    segment_index: i64,
    thread_segment: i64,
    text: String,
    images: Vec<String>,
}

const MAX_X_DELETE_TARGETS: usize = 12;
const X_DELETE_CONFIRMATION_PHRASE: &str = "DELETE_OWN_X_POSTS";

#[derive(Clone, Debug)]
struct ValidatedDeleteTarget {
    target_index: i64,
    thread_segment: Option<i64>,
    permalink: String,
    post_id: String,
}

#[derive(Clone, Debug)]
struct ValidatedDeleteCleanup {
    operation: String,
    context: Value,
    targets: Vec<ValidatedDeleteTarget>,
}

fn parse_x_post_id_loose(raw: &str) -> Option<String> {
    parse_x_status_id(raw).map(|(id, _)| id)
}

fn validate_x_delete_cleanup(raw_cleanup: &Value) -> Result<ValidatedDeleteCleanup> {
    let obj = raw_cleanup
        .as_object()
        .ok_or_else(|| anyhow!("cleanup_posts 必须为对象且显式确认"))?;
    ensure!(
        obj.get("confirm").and_then(Value::as_bool) == Some(true)
            && obj.get("confirmation_phrase").and_then(Value::as_str)
                == Some(X_DELETE_CONFIRMATION_PHRASE),
        "删除自有 X 帖必须显式 confirm=true 且 confirmation_phrase=DELETE_OWN_X_POSTS"
    );
    let operation = obj
        .get("operation")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("manual_cleanup")
        .to_string();
    ensure!(
        operation.chars().count() <= 80 && !operation.contains('\0'),
        "cleanup_posts.operation 最长 80 字符且不能含空字节"
    );
    let context = obj
        .get("context")
        .filter(|v| v.is_object())
        .cloned()
        .unwrap_or_else(|| json!({}));
    let raw_targets = obj
        .get("targets")
        .and_then(Value::as_array)
        .ok_or_else(|| anyhow!("cleanup_posts.targets 必须为数组"))?;
    ensure!(
        !raw_targets.is_empty() && raw_targets.len() <= MAX_X_DELETE_TARGETS,
        "cleanup_posts.targets 需包含 1–{MAX_X_DELETE_TARGETS} 个明确 permalink/post_id"
    );

    let mut preserved = std::collections::HashSet::new();
    if let Some(raw_preserve) = obj.get("preserve_post_ids").and_then(Value::as_array) {
        for item in raw_preserve {
            let raw = item.as_str().unwrap_or("").trim();
            let Some(id) = parse_x_post_id_loose(raw) else {
                anyhow::bail!("cleanup_posts.preserve_post_ids 包含无效 X 帖 ID/URL：{raw}")
            };
            preserved.insert(id);
        }
    }

    let mut seen = std::collections::HashSet::new();
    let mut targets = Vec::with_capacity(raw_targets.len());
    for (idx, item) in raw_targets.iter().enumerate() {
        let target_index = (idx as i64) + 1;
        let target_obj = item
            .as_object()
            .ok_or_else(|| anyhow!("cleanup_posts.targets 第 {target_index} 项必须为对象"))?;
        let permalink_raw = target_obj
            .get("permalink")
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim();
        let post_id_raw = target_obj
            .get("post_id")
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim();
        let (post_id, canonical_url) = match (permalink_raw.is_empty(), post_id_raw.is_empty()) {
            (false, true) => parse_x_status_id(permalink_raw)
                .ok_or_else(|| anyhow!("cleanup_posts 第 {target_index} 项 permalink 不是有效 X status URL"))?,
            (true, false) => parse_x_status_id(post_id_raw)
                .ok_or_else(|| anyhow!("cleanup_posts 第 {target_index} 项 post_id 不是有效数字 ID"))?,
            (false, false) => {
                let (from_url, url_norm) = parse_x_status_id(permalink_raw)
                    .ok_or_else(|| anyhow!("cleanup_posts 第 {target_index} 项 permalink 不是有效 X status URL"))?;
                let (from_id, _) = parse_x_status_id(post_id_raw)
                    .ok_or_else(|| anyhow!("cleanup_posts 第 {target_index} 项 post_id 不是有效数字 ID"))?;
                ensure!(
                    from_url == from_id,
                    "cleanup_posts 第 {target_index} 项 permalink 与 post_id 不一致：{from_url} != {from_id}"
                );
                (from_url, url_norm)
            }
            (true, true) => anyhow::bail!("cleanup_posts 第 {target_index} 项必须提供 permalink 或 post_id"),
        };
        ensure!(
            seen.insert(post_id.clone()),
            "cleanup_posts.targets 含重复 post_id：{post_id}"
        );
        ensure!(
            !preserved.contains(&post_id),
            "cleanup_posts 第 {target_index} 项命中 preserve_post_ids，拒绝删除保护帖 {post_id}"
        );
        let thread_segment = match target_obj.get("thread_segment") {
            Some(v) if !v.is_null() => {
                let n = v.as_i64()
                    .ok_or_else(|| anyhow!("cleanup_posts 第 {target_index} 项 thread_segment 必须为整数"))?;
                ensure!(
                    (2..=99).contains(&n),
                    "cleanup_posts 第 {target_index} 项 thread_segment 必须在 2–99 之间"
                );
                Some(n)
            }
            _ => None,
        };
        targets.push(ValidatedDeleteTarget {
            target_index,
            thread_segment,
            permalink: canonical_url,
            post_id,
        });
    }
    Ok(ValidatedDeleteCleanup {
        operation,
        context,
        targets,
    })
}

fn x_delete_cleanup_payload(cleanup: &ValidatedDeleteCleanup) -> Value {
    json!({
        "confirm": true,
        "confirmation_phrase": X_DELETE_CONFIRMATION_PHRASE,
        "operation": cleanup.operation,
        "context": cleanup.context,
        "targets": cleanup.targets.iter().map(|t| json!({
            "target_index": t.target_index,
            "thread_segment": t.thread_segment,
            "permalink": t.permalink,
            "post_id": t.post_id,
        })).collect::<Vec<_>>(),
    })
}

fn x_delete_request_key(cleanup: &ValidatedDeleteCleanup, explicit: Option<&str>) -> Result<String> {
    if let Some(key) = explicit.map(str::trim).filter(|s| !s.is_empty()) {
        ensure!(
            key.chars().count() <= 120
                && key.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b':' | b'.')),
            "idempotency_key 最长 120 字符，仅允许字母数字以及 - _ : ."
        );
        return Ok(key.to_string());
    }
    let mut ids = cleanup.targets.iter().map(|t| t.post_id.clone()).collect::<Vec<_>>();
    ids.sort();
    Ok(format!("sha256:{:x}", Sha256::digest(ids.join(",").as_bytes())))
}

fn parse_x_status_id(raw: &str) -> Option<(String, String)> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    if (10..=22).contains(&trimmed.len())
        && trimmed.bytes().all(|b| b.is_ascii_digit())
        && !trimmed.starts_with('0')
    {
        return Some((trimmed.to_string(), format!("https://x.com/i/status/{trimmed}")));
    }
    let clean = trimmed.split(['?', '#']).next().unwrap_or(trimmed).trim_end_matches('/');
    let rest = clean
        .strip_prefix("https://x.com/")
        .or_else(|| clean.strip_prefix("https://twitter.com/"))
        .or_else(|| clean.strip_prefix("http://x.com/"))
        .or_else(|| clean.strip_prefix("http://twitter.com/"))?;
    let parts: Vec<&str> = rest.split('/').collect();
    if parts.len() < 3 || parts[1] != "status" {
        return None;
    }
    let handle = parts[0];
    let id = parts[2];
    if handle.is_empty()
        || handle.len() > 32
        || !handle.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_')
    {
        return None;
    }
    if !(10..=22).contains(&id.len())
        || !id.bytes().all(|b| b.is_ascii_digit())
        || id.starts_with('0')
    {
        return None;
    }
    Some((id.to_string(), format!("https://x.com/{handle}/status/{id}")))
}

fn extract_x_handle(raw: &str) -> Option<String> {
    let clean = raw.trim().split(['?', '#']).next().unwrap_or(raw).trim_end_matches('/');
    let rest = clean
        .strip_prefix("https://x.com/")
        .or_else(|| clean.strip_prefix("https://twitter.com/"))
        .or_else(|| clean.strip_prefix("http://x.com/"))
        .or_else(|| clean.strip_prefix("http://twitter.com/"))?;
    let parts: Vec<&str> = rest.split('/').collect();
    if parts.len() < 3 || parts[1] != "status" {
        return None;
    }
    let handle = parts[0];
    if handle.is_empty()
        || handle.eq_ignore_ascii_case("i")
        || handle.len() > 32
        || !handle.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_')
    {
        return None;
    }
    Some(handle.to_ascii_lowercase())
}

fn validate_x_reply_published_url(
    tx: &rusqlite::Transaction<'_>,
    job_id: i64,
    seg_idx: i64,
    raw_url: &str,
    in_reply_to_hint: Option<&str>,
) -> std::result::Result<(String, String), (StatusCode, String)> {
    let (pid, canonical_url) = parse_x_status_id(raw_url).ok_or_else(|| {
        (
            StatusCode::BAD_REQUEST,
            "分段 published_url 不是有效的 X status URL".to_string(),
        )
    })?;

    let (payload_raw, job_root_url): (String, Option<String>) = tx
        .query_row(
            "SELECT payload_json, published_url FROM daily_video_publish_jobs WHERE id=?1",
            [job_id],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;

    let mut forbidden_ids = std::collections::HashSet::<String>::new();
    let mut expected_handle: Option<String> = None;
    let mut root_pid: Option<String> = None;

    if let Some(ref ru) = job_root_url {
        if let Some((rpid, _)) = parse_x_status_id(ru) {
            forbidden_ids.insert(rpid.clone());
            root_pid = Some(rpid);
        }
        if expected_handle.is_none() {
            expected_handle = extract_x_handle(ru);
        }
    }
    if let Ok(payload_val) = serde_json::from_str::<Value>(&payload_raw) {
        if let Some(pu) = payload_val["parent_url"].as_str() {
            if let Some((ppid, _)) = parse_x_status_id(pu) {
                forbidden_ids.insert(ppid.clone());
                if root_pid.is_none() {
                    root_pid = Some(ppid);
                }
            }
            if expected_handle.is_none() {
                expected_handle = extract_x_handle(pu);
            }
        }
        if let Some(ppid) = payload_val["parent_post_id"].as_str().map(str::trim).filter(|s| !s.is_empty()) {
            forbidden_ids.insert(ppid.to_string());
            if root_pid.is_none() {
                root_pid = Some(ppid.to_string());
            }
        }
    }

    let mut seg_parent_pid: Option<String> = None;
    let mut stmt = tx
        .prepare(
            "SELECT segment_index, parent_url, parent_post_id, post_id, published_url
             FROM daily_video_publish_x_reply_segments
             WHERE job_id=?1",
        )
        .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;
    let rows = stmt
        .query_map([job_id], |r| {
            Ok((
                r.get::<_, i64>(0)?,
                r.get::<_, Option<String>>(1)?,
                r.get::<_, Option<String>>(2)?,
                r.get::<_, Option<String>>(3)?,
                r.get::<_, Option<String>>(4)?,
            ))
        })
        .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;
    for row in rows {
        let (idx, p_url, p_pid, s_pid, s_url) =
            row.map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;
        if let Some(ref pp) = p_pid {
            if !pp.trim().is_empty() {
                forbidden_ids.insert(pp.trim().to_string());
                if idx == seg_idx {
                    seg_parent_pid = Some(pp.trim().to_string());
                }
            }
        }
        if let Some(ref pu) = p_url {
            if let Some((pp, _)) = parse_x_status_id(pu) {
                forbidden_ids.insert(pp.clone());
                if idx == seg_idx && seg_parent_pid.is_none() {
                    seg_parent_pid = Some(pp);
                }
            }
            if expected_handle.is_none() {
                expected_handle = extract_x_handle(pu);
            }
        }
        if idx != seg_idx {
            if let Some(ref sp) = s_pid {
                if !sp.trim().is_empty() {
                    forbidden_ids.insert(sp.trim().to_string());
                }
            }
            if let Some(ref su) = s_url {
                if let Some((sp, _)) = parse_x_status_id(su) {
                    forbidden_ids.insert(sp);
                }
            }
        }
    }

    if forbidden_ids.contains(&pid) {
        return Err((
            StatusCode::UNPROCESSABLE_ENTITY,
            format!("拒绝将根帖/父帖/祖先帖或已用帖 ID（{pid}）记为新回复 permalink"),
        ));
    }

    if let Ok(pid_num) = pid.parse::<u64>() {
        if let Some(ref parent_pid) = seg_parent_pid {
            if let Ok(parent_num) = parent_pid.parse::<u64>() {
                if pid_num <= parent_num {
                    return Err((
                        StatusCode::UNPROCESSABLE_ENTITY,
                        format!("拒绝将非新帖 ID（{pid} <= 父帖 {parent_pid}）记为新回复 permalink"),
                    ));
                }
            }
        }
        if let Some(ref rpid) = root_pid {
            if let Ok(root_num) = rpid.parse::<u64>() {
                if pid_num <= root_num {
                    return Err((
                        StatusCode::UNPROCESSABLE_ENTITY,
                        format!("拒绝将非新帖 ID（{pid} <= 根帖 {rpid}）记为新回复 permalink"),
                    ));
                }
            }
        }
    }

    if let (Some(expected), Some(actual)) = (expected_handle.as_deref(), extract_x_handle(&canonical_url)) {
        if actual != expected {
            return Err((
                StatusCode::UNPROCESSABLE_ENTITY,
                format!("拒绝将非本账号回复（@{actual} != @{expected}）记为新回复 permalink"),
            ));
        }
    }

    if let Some(irt) = in_reply_to_hint.map(str::trim).filter(|s| !s.is_empty()) {
        if let Some(ref parent_pid) = seg_parent_pid {
            if irt != parent_pid {
                return Err((
                    StatusCode::UNPROCESSABLE_ENTITY,
                    format!("新回复 in_reply_to（{irt}）与当段父帖（{parent_pid}）不一致，拒绝标记 published"),
                ));
            }
        }
    }

    Ok((pid, canonical_url))
}

fn is_supported_reply_image_ext(path: &str) -> bool {
    FsPath::new(path)
        .extension()
        .and_then(|s| s.to_str())
        .map(|s| matches!(s.to_ascii_lowercase().as_str(), "png" | "jpg" | "jpeg" | "webp" | "gif"))
        .unwrap_or(false)
}

fn validate_x_reply_chain(
    base_dir: Option<&FsPath>,
    raw_chain: &Value,
    reply_mode_raw: Option<&str>,
) -> Result<(String, Vec<ValidatedReplySegment>)> {
    let reply_mode = match reply_mode_raw.unwrap_or("chain").trim() {
        "" | "chain" => "chain".to_string(),
        "parent" => "parent".to_string(),
        other => anyhow::bail!("X reply_mode 仅支持 chain 或 parent，收到：{other}"),
    };
    let arr = raw_chain
        .as_array()
        .ok_or_else(|| anyhow!("X reply_chain 必须为数组"))?;
    ensure!(
        !arr.is_empty() && arr.len() <= MAX_X_REPLY_SEGMENTS,
        "X reply_chain 需包含 1–{MAX_X_REPLY_SEGMENTS} 段"
    );
    let mut out = Vec::with_capacity(arr.len());
    let mut prev_thread_seg: i64 = 1;
    for (idx, item) in arr.iter().enumerate() {
        let obj = item
            .as_object()
            .ok_or_else(|| anyhow!("reply_chain 第 {} 项必须为对象", idx + 1))?;
        let segment_index = (idx as i64) + 1;
        let thread_segment = match obj.get("segment") {
            Some(v) if !v.is_null() => {
                let n = v
                    .as_i64()
                    .ok_or_else(|| anyhow!("reply_chain 第 {} 项 segment 必须为整数", idx + 1))?;
                ensure!(
                    n >= 2 && n > prev_thread_seg,
                    "reply_chain 第 {} 项 segment={n} 必须 >=2 且严格递增",
                    idx + 1
                );
                n
            }
            _ => prev_thread_seg + 1,
        };
        prev_thread_seg = thread_segment;

        let text_raw = obj
            .get("text")
            .and_then(|v| v.as_str())
            .unwrap_or("");
        ensure!(
            !text_raw.contains('\0'),
            "reply_chain 第 {thread_segment} 段正文包含非法空字节"
        );
        let text = text_raw.replace("\r\n", "\n").replace('\r', "\n").trim().to_string();
        ensure!(
            text.chars().count() <= MAX_X_REPLY_TEXT_CHARS,
            "reply_chain 第 {thread_segment} 段正文超过 {MAX_X_REPLY_TEXT_CHARS} 字符"
        );

        let mut images = Vec::new();
        if let Some(raw_imgs) = obj.get("images") {
            if !raw_imgs.is_null() {
                let imgs = raw_imgs
                    .as_array()
                    .ok_or_else(|| anyhow!("reply_chain 第 {thread_segment} 段 images 必须为数组"))?;
                ensure!(
                    imgs.len() <= MAX_X_REPLY_IMAGES,
                    "reply_chain 第 {thread_segment} 段最多允许 {MAX_X_REPLY_IMAGES} 张图片"
                );
                for (i_idx, img_val) in imgs.iter().enumerate() {
                    let s = img_val
                        .as_str()
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .ok_or_else(|| {
                            anyhow!(
                                "reply_chain 第 {thread_segment} 段第 {} 张图片路径不能为空",
                                i_idx + 1
                            )
                        })?;
                    let abs = if FsPath::new(s).is_absolute() {
                        s.replace('\\', "/")
                    } else {
                        let base = base_dir.ok_or_else(|| {
                            anyhow!(
                                "reply_chain 第 {thread_segment} 段使用相对图片路径 {s} 时必须提供 delivery_dir"
                            )
                        })?;
                        resolve_abs(base, s)
                    };
                    let checked = require_file_exists(
                        &abs,
                        &format!("X reply_chain 第 {thread_segment} 段图片 #{}", i_idx + 1),
                    )?;
                    ensure!(
                        is_supported_reply_image_ext(&checked),
                        "X reply_chain 第 {thread_segment} 段图片格式不支持（仅支持 png/jpg/jpeg/webp/gif）：{checked}"
                    );
                    images.push(checked);
                }
            }
        }
        ensure!(
            !text.is_empty() || !images.is_empty(),
            "reply_chain 第 {thread_segment} 段正文与图片不能同时为空"
        );
        out.push(ValidatedReplySegment {
            segment_index,
            thread_segment,
            text,
            images,
        });
    }
    Ok((reply_mode, out))
}

fn list_reply_segments(c: &Connection, job_id: i64) -> Result<Vec<Value>> {
    let mut stmt = c.prepare(
        "SELECT segment_index, thread_segment, intent_id, parent_url, parent_post_id, reply_mode,
                text, images_json, state, stop_kind, intent_at, published_url, post_id,
                receipt_json, error, updated_at
         FROM daily_video_publish_x_reply_segments
         WHERE job_id=?1
         ORDER BY segment_index ASC",
    )?;
    let rows = stmt
        .query_map([job_id], |r| {
            let images: Value =
                serde_json::from_str(&r.get::<_, String>(7)?).unwrap_or_else(|_| json!([]));
            let receipt: Option<Value> = r
                .get::<_, Option<String>>(13)?
                .and_then(|s| serde_json::from_str(&s).ok());
            Ok(json!({
                "segment_index": r.get::<_, i64>(0)?,
                "thread_segment": r.get::<_, i64>(1)?,
                "intent_id": r.get::<_, String>(2)?,
                "parent_url": r.get::<_, Option<String>>(3)?,
                "parent_post_id": r.get::<_, Option<String>>(4)?,
                "reply_mode": r.get::<_, String>(5)?,
                "text": r.get::<_, String>(6)?,
                "images": images,
                "state": r.get::<_, String>(8)?,
                "stop_kind": r.get::<_, Option<String>>(9)?,
                "intent_at": r.get::<_, Option<String>>(10)?,
                "published_url": r.get::<_, Option<String>>(11)?,
                "post_id": r.get::<_, Option<String>>(12)?,
                "receipt": receipt,
                "error": r.get::<_, Option<String>>(14)?,
                "updated_at": r.get::<_, String>(15)?,
            }))
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    Ok(rows)
}

fn insert_reply_segments_from_payload(
    tx: &rusqlite::Transaction<'_>,
    job_id: i64,
    payload: &Value,
    at: &str,
) -> Result<()> {
    let Some(chain) = payload["reply_chain"].as_array() else {
        return Ok(());
    };
    if chain.is_empty() {
        return Ok(());
    }
    let reply_mode = payload["reply_mode"].as_str().unwrap_or("chain");
    let root_parent_url = payload["parent_url"].as_str().map(str::trim).filter(|s| !s.is_empty());
    let root_parent_id = payload["parent_post_id"].as_str().map(str::trim).filter(|s| !s.is_empty());
    for (idx, seg) in chain.iter().enumerate() {
        let segment_index = seg["segment_index"].as_i64().unwrap_or((idx as i64) + 1);
        let thread_segment = seg["thread_segment"].as_i64().unwrap_or(segment_index + 1);
        let intent_id = format!("dvp-{job_id}-seg-{segment_index}");
        let text = seg["text"].as_str().unwrap_or("");
        let images_json = serde_json::to_string(&seg["images"])?;
        let (init_parent_url, init_parent_id) = if segment_index == 1 || reply_mode == "parent" {
            (root_parent_url, root_parent_id)
        } else {
            (None, None)
        };
        tx.execute(
            "INSERT INTO daily_video_publish_x_reply_segments(
                job_id, segment_index, thread_segment, intent_id, parent_url, parent_post_id,
                reply_mode, text, images_json, state, updated_at
             ) VALUES(?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, 'pending', ?10)",
            params![
                job_id,
                segment_index,
                thread_segment,
                intent_id,
                init_parent_url,
                init_parent_id,
                reply_mode,
                text,
                images_json,
                at,
            ],
        )?;
    }
    Ok(())
}

fn list_delete_targets(c: &Connection, job_id: i64) -> Result<Vec<Value>> {
    let mut stmt = c.prepare(
        "SELECT target_index, intent_id, permalink, post_id, thread_segment, operation_context,
                state, stop_kind, intent_at, deleted_at, precheck_json, public_readback_json,
                receipt_json, error, updated_at
         FROM daily_video_publish_x_delete_targets
         WHERE job_id=?1
         ORDER BY target_index ASC",
    )?;
    let rows = stmt
        .query_map([job_id], |r| {
            let precheck: Option<Value> = r
                .get::<_, Option<String>>(10)?
                .and_then(|s| serde_json::from_str(&s).ok());
            let public_readback: Option<Value> = r
                .get::<_, Option<String>>(11)?
                .and_then(|s| serde_json::from_str(&s).ok());
            let receipt: Option<Value> = r
                .get::<_, Option<String>>(12)?
                .and_then(|s| serde_json::from_str(&s).ok());
            Ok(json!({
                "target_index": r.get::<_, i64>(0)?,
                "intent_id": r.get::<_, String>(1)?,
                "permalink": r.get::<_, String>(2)?,
                "post_id": r.get::<_, String>(3)?,
                "thread_segment": r.get::<_, Option<i64>>(4)?,
                "operation": r.get::<_, String>(5)?,
                "state": r.get::<_, String>(6)?,
                "stop_kind": r.get::<_, Option<String>>(7)?,
                "intent_at": r.get::<_, Option<String>>(8)?,
                "deleted_at": r.get::<_, Option<String>>(9)?,
                "precheck": precheck,
                "public_readback": public_readback,
                "receipt": receipt,
                "error": r.get::<_, Option<String>>(13)?,
                "updated_at": r.get::<_, String>(14)?,
            }))
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    Ok(rows)
}

fn insert_delete_targets_from_payload(
    tx: &rusqlite::Transaction<'_>,
    job_id: i64,
    payload: &Value,
    at: &str,
) -> Result<()> {
    let Some(targets) = payload["cleanup_posts"]["targets"].as_array() else {
        return Ok(());
    };
    if targets.is_empty() {
        return Ok(());
    }
    let operation = payload["cleanup_posts"]["operation"]
        .as_str()
        .unwrap_or("manual_cleanup");
    for (idx, target) in targets.iter().enumerate() {
        let target_index = target["target_index"].as_i64().unwrap_or((idx as i64) + 1);
        let intent_id = format!("dvp-{job_id}-del-{target_index}");
        tx.execute(
            "INSERT INTO daily_video_publish_x_delete_targets(
                job_id, target_index, intent_id, permalink, post_id, thread_segment,
                operation_context, state, updated_at
             ) VALUES(?1, ?2, ?3, ?4, ?5, ?6, ?7, 'pending', ?8)",
            params![
                job_id,
                target_index,
                intent_id,
                target["permalink"].as_str().unwrap_or(""),
                target["post_id"].as_str().unwrap_or(""),
                target["thread_segment"].as_i64(),
                operation,
                at,
            ],
        )?;
    }
    Ok(())
}

fn delete_targets_from_payload(payload: &Value) -> Vec<ValidatedDeleteTarget> {
    payload["cleanup_posts"]["targets"]
        .as_array()
        .map(|rows| {
            rows.iter()
                .enumerate()
                .map(|(idx, t)| ValidatedDeleteTarget {
                    target_index: t["target_index"].as_i64().unwrap_or((idx as i64) + 1),
                    thread_segment: t["thread_segment"].as_i64(),
                    permalink: t["permalink"].as_str().unwrap_or("").to_string(),
                    post_id: t["post_id"].as_str().unwrap_or("").to_string(),
                })
                .filter(|t| !t.post_id.is_empty())
                .collect()
        })
        .unwrap_or_default()
}

fn unresolved_x_delete_count(tx: &rusqlite::Transaction<'_>, job_id: i64) -> Result<i64> {
    Ok(tx.query_row(
        "SELECT COUNT(*) FROM daily_video_publish_x_delete_targets
         WHERE job_id=?1 AND state IN ('intent_recorded','unknown')",
        [job_id],
        |r| r.get(0),
    )?)
}

fn x_delete_public_gone_evidence(v: &Value) -> bool {
    let candidates = [
        v.get("public_readback"),
        v.get("receipt").and_then(|r| r.get("public_readback")),
        v.get("receipt").and_then(|r| r.get("oembed_after")),
    ];
    candidates.into_iter().flatten().any(|readback| {
        readback["http_status"].as_i64() == Some(404)
            || readback["status"].as_i64() == Some(404)
            || readback["oembed_http_status"].as_i64() == Some(404)
    })
}

fn check_x_delete_target_conflicts(
    tx: &rusqlite::Transaction<'_>,
    targets: &[ValidatedDeleteTarget],
) -> ApiResult<()> {
    for target in targets {
        let mut stmt = tx.prepare(
            "SELECT d.job_id, j.state, d.state
             FROM daily_video_publish_x_delete_targets d
             JOIN daily_video_publish_jobs j ON j.id=d.job_id
             WHERE d.post_id=?1",
        )?;
        let rows = stmt
            .query_map([&target.post_id], |r| {
                Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?, r.get::<_, String>(2)?))
            })?
            .collect::<std::result::Result<Vec<_>, _>>()?;
        if let Some((job_id, _, _)) = rows.iter().find(|(_, _, state)| state == "rejected") {
            return Err(invalid(
                StatusCode::CONFLICT,
                &format!("X 帖 {} 已在任务 #{job_id} 被正式拒绝（非自有/不存在/不可删），禁止换单绕过", target.post_id),
            ));
        }
        if let Some((job_id, _, _)) = rows.iter().find(|(_, _, state)| state == "deleted") {
            return Err(invalid(
                StatusCode::CONFLICT,
                &format!("X 帖 {} 已由任务 #{job_id} 删除并留 404 回执；重复删除请使用原 idempotency_key 回读原单", target.post_id),
            ));
        }
        if let Some((job_id, job_state, target_state)) = rows.iter().find(|(_, job_state, target_state)| {
            matches!(job_state.as_str(), "queued" | "claimed" | "running" | "awaiting_reconciliation")
                || matches!(target_state.as_str(), "pending" | "intent_recorded" | "unknown")
        }) {
            return Err(invalid(
                StatusCode::CONFLICT,
                &format!("X 帖 {} 已在删除任务 #{job_id} 中（job={job_state}, target={target_state}），禁止重复派发", target.post_id),
            ));
        }
    }
    Ok(())
}

fn check_parent_reconciliation_conflict(
    tx: &rusqlite::Transaction<'_>,
    payload: &Value,
) -> ApiResult<()> {
    let Some(parent_id) = payload["parent_post_id"].as_str().map(str::trim).filter(|s| !s.is_empty()) else {
        return Ok(());
    };
    let existing: Option<(i64, String)> = tx
        .query_row(
            "SELECT DISTINCT j.id, j.state
             FROM daily_video_publish_jobs j
             JOIN daily_video_publish_x_reply_segments s ON s.job_id = j.id
             WHERE s.parent_post_id = ?1
               AND (j.state IN ('queued','claimed','running','awaiting_reconciliation')
                    OR s.state IN ('intent_recorded','unknown'))
             ORDER BY j.id DESC LIMIT 1",
            [parent_id],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()?;
    if let Some((job_id, state)) = existing {
        return Err(invalid(
            StatusCode::CONFLICT,
            &format!("父帖 {parent_id} 已有在途或待对账的回复串任务 #{job_id}（state={state}），请先查看/对账原任务，禁止重复派发"),
        ));
    }
    Ok(())
}

fn load_job_by_id(c: &Connection, id: i64) -> Result<Option<Value>> {
    let row = c
        .query_row(
            "SELECT id, day, platform, state, auto_submit, delivery_dir, payload_json, schedule,
                    created_at, updated_at, claimed_at, finished_at, progress_json, result_json,
                    published_url, error
             FROM daily_video_publish_jobs WHERE id=?1",
            [id],
            |r| {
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
            },
        )
        .optional()?;
    let Some(mut job) = row else {
        return Ok(None);
    };
    if job["platform"].as_str() == Some("bilibili") {
        let delivery_dir = job["delivery_dir"].as_str().unwrap_or("").to_string();
        let payload = job["payload"].take();
        job["payload"] = payload_with_bilibili_pinned_comment(payload, &delivery_dir);
    }
    let segs = list_reply_segments(c, id)?;
    let delete_targets = list_delete_targets(c, id)?;
    if let Some(obj) = job.as_object_mut() {
        obj.insert("reply_segments".into(), json!(segs));
        obj.insert("delete_targets".into(), json!(delete_targets));
    }
    Ok(Some(job))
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


fn read_bilibili_pinned_comment(delivery_dir: &FsPath) -> String {
    read_opt_text(delivery_dir, &[BILI_PINNED_COMMENT_FILE])
}

fn manifest_with_bilibili_pinned_comment(mut manifest: Value, delivery_dir: &FsPath) -> Value {
    let existing = manifest["platforms"]["bilibili"]["pinned_comment"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    let text = existing.unwrap_or_else(|| read_bilibili_pinned_comment(delivery_dir));
    if !text.is_empty() {
        if let Some(bilibili) = manifest
            .get_mut("platforms")
            .and_then(|platforms| platforms.get_mut("bilibili"))
            .and_then(Value::as_object_mut)
        {
            bilibili.insert("pinned_comment".into(), json!(text));
        }
    }
    manifest
}

fn payload_with_bilibili_pinned_comment(mut payload: Value, delivery_dir: &str) -> Value {
    if delivery_dir.trim().is_empty()
        || payload["pinned_comment"].as_str().is_some_and(|s| !s.trim().is_empty())
    {
        return payload;
    }
    let text = read_bilibili_pinned_comment(FsPath::new(delivery_dir));
    if !text.is_empty() {
        if let Some(obj) = payload.as_object_mut() {
            obj.insert("pinned_comment".into(), json!(text));
        }
    }
    payload
}

fn enrich_bilibili_pinned_comment_rows(rows: &mut [Value]) {
    for row in rows {
        if row["platform"].as_str() != Some("bilibili") {
            continue;
        }
        let delivery_dir = row["delivery_dir"].as_str().unwrap_or("").to_string();
        let payload = row["payload"].take();
        row["payload"] = payload_with_bilibili_pinned_comment(payload, &delivery_dir);
    }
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
    let pinned_comment = read_bilibili_pinned_comment(delivery_dir);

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
                "pinned_comment": pinned_comment,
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
    let mut rows = stmt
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
    enrich_bilibili_pinned_comment_rows(&mut rows);
    for row in &mut rows {
        if let Some(job_id) = row["id"].as_i64() {
            let segs = list_reply_segments(c, job_id)?;
            if let Some(obj) = row.as_object_mut() {
                obj.insert("reply_segments".into(), json!(segs));
            }
        }
    }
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
            let manifest = manifest_with_bilibili_pinned_comment(manifest, &dir);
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

fn https_url_host(raw: &str) -> Option<String> {
    let rest = raw.strip_prefix("https://")?;
    let end = rest.find(['/', '?', '#']).unwrap_or(rest.len());
    let authority = &rest[..end];
    let host = authority.rsplit('@').next()?.split(':').next()?.trim();
    (!host.is_empty()).then(|| host.to_ascii_lowercase())
}

fn validate_platform_published_url(
    platform: &str,
    raw: &str,
) -> std::result::Result<String, String> {
    let url = raw.trim();
    if url.is_empty() || url.len() > 500 || url.bytes().any(|b| b <= 32) {
        return Err("published_url 必须是不含空白的 https 链接".to_string());
    }
    if platform == "x" {
        return parse_x_status_id(url)
            .map(|(_, canonical)| canonical)
            .ok_or_else(|| "published_url 不是有效的 X status URL".to_string());
    }
    let Some(host) = https_url_host(url) else {
        return Err("published_url 必须使用 https".to_string());
    };
    let lower = url.to_ascii_lowercase();
    let ok = match platform {
        "bilibili" => {
            ((host == "www.bilibili.com" || host == "bilibili.com") && lower.contains("/video/bv"))
                || host == "b23.tv"
        }
        "channels" => (host == "weixin.qq.com" || host == "wechat.com") && lower.contains("sph"),
        "youtube" => {
            (host == "www.youtube.com" || host == "youtube.com")
                && (lower.contains("/watch?") || lower.contains("/shorts/"))
                || host == "youtu.be"
        }
        _ => false,
    };
    if ok {
        Ok(url.to_string())
    } else {
        Err(format!(
            "published_url 与平台 {platform} 的公开链接形态不符"
        ))
    }
}

fn validate_platform_payload(platform: &str, delivery_dir: &FsPath, p: &Value) -> Result<Value> {
    let mut out = p.as_object().cloned().ok_or_else(|| anyhow!("{platform} 参数必须为对象"))?;
    let is_x_reply_only = platform == "x"
        && p["video"].as_str().unwrap_or("").trim().is_empty()
        && (p["parent_url"].as_str().map(str::trim).is_some_and(|s| !s.is_empty())
            || p["parent_post_id"].as_str().map(str::trim).is_some_and(|s| !s.is_empty()));

    if is_x_reply_only {
        out.insert("video".into(), json!(""));
    } else {
        let video_abs = resolve_abs(delivery_dir, p["video"].as_str().unwrap_or(""));
        let video_checked = require_file_exists(&video_abs, &format!("{platform} 视频"))?;
        out.insert("video".into(), json!(video_checked));
    }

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
            let parent_url_raw = p["parent_url"].as_str().unwrap_or("").trim();
            let parent_id_raw = p["parent_post_id"].as_str().unwrap_or("").trim();
            let has_parent = !parent_url_raw.is_empty() || !parent_id_raw.is_empty();
            let has_reply_chain = p.get("reply_chain").is_some_and(|v| !v.is_null());

            if is_x_reply_only {
                let (post_id, canonical_url) = match (parent_url_raw.is_empty(), parent_id_raw.is_empty()) {
                    (false, true) => parse_x_status_id(parent_url_raw)
                        .ok_or_else(|| anyhow!("X parent_url 必须是有效的 X status URL"))?,
                    (true, false) => parse_x_status_id(parent_id_raw)
                        .ok_or_else(|| anyhow!("X parent_post_id 必须是有效的数字 post id"))?,
                    (false, false) => {
                        let (id_from_url, url_norm) = parse_x_status_id(parent_url_raw)
                            .ok_or_else(|| anyhow!("X parent_url 必须是有效的 X status URL"))?;
                        let (id_from_id, _) = parse_x_status_id(parent_id_raw)
                            .ok_or_else(|| anyhow!("X parent_post_id 必须是有效的数字 post id"))?;
                        ensure!(
                            id_from_url == id_from_id,
                            "X parent_url 与 parent_post_id 指向不同帖文：{id_from_url} != {id_from_id}"
                        );
                        (id_from_url, url_norm)
                    }
                    (true, true) => anyhow::bail!("X reply_chain 续接模式缺少 parent_url 或 parent_post_id"),
                };
                ensure!(has_reply_chain, "X reply_chain 续接模式必须提供非空 reply_chain");
                let (reply_mode, segs) = validate_x_reply_chain(
                    Some(delivery_dir),
                    &p["reply_chain"],
                    p["reply_mode"].as_str(),
                )?;
                out.insert("mode".into(), json!("reply_chain"));
                out.insert("parent_url".into(), json!(canonical_url));
                out.insert("parent_post_id".into(), json!(post_id));
                out.insert("reply_mode".into(), json!(reply_mode));
                out.insert(
                    "reply_chain".into(),
                    json!(segs
                        .into_iter()
                        .map(|s| json!({
                            "segment_index": s.segment_index,
                            "thread_segment": s.thread_segment,
                            "text": s.text,
                            "images": s.images,
                        }))
                        .collect::<Vec<_>>()),
                );
            } else {
                ensure!(
                    !has_parent,
                    "X 视频主帖模式不能同时传 parent_url/parent_post_id；若要续接已发主帖请不传 video"
                );
                ensure!(
                    !p["text"].as_str().unwrap_or("").trim().is_empty(),
                    "X 随帖正文不能为空"
                );
                if has_reply_chain {
                    let (reply_mode, segs) = validate_x_reply_chain(
                        Some(delivery_dir),
                        &p["reply_chain"],
                        p["reply_mode"].as_str(),
                    )?;
                    out.insert("mode".into(), json!("video_with_reply_chain"));
                    out.insert("reply_mode".into(), json!(reply_mode));
                    out.insert(
                        "reply_chain".into(),
                        json!(segs
                            .into_iter()
                            .map(|s| json!({
                                "segment_index": s.segment_index,
                                "thread_segment": s.thread_segment,
                                "text": s.text,
                                "images": s.images,
                            }))
                            .collect::<Vec<_>>()),
                    );
                }
            }
            if let Some(raw_cleanup) = p.get("cleanup_posts").filter(|v| !v.is_null()) {
                let cleanup = validate_x_delete_cleanup(raw_cleanup)?;
                out.insert("cleanup_posts".into(), x_delete_cleanup_payload(&cleanup));
            }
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
        if schedule.is_some()
            && plat == "x"
            && checked["reply_chain"].as_array().is_some_and(|a| !a.is_empty())
        {
            return Err(invalid(
                StatusCode::BAD_REQUEST,
                "X 带 reply_chain 时不支持定时排期，请立即发布或待主帖发布后再续接 reply_chain",
            ));
        }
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
        if plat == "x" {
            check_parent_reconciliation_conflict(&tx, &payload)?;
            check_x_delete_target_conflicts(&tx, &delete_targets_from_payload(&payload))?;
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
        let job_id = tx.last_insert_rowid();
        if plat == "x" {
            insert_reply_segments_from_payload(&tx, job_id, &payload, &at)?;
            insert_delete_targets_from_payload(&tx, job_id, &payload, &at)?;
        }
        created_ids.push(job_id);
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
    tx.execute(
        "UPDATE daily_video_publish_x_reply_segments
         SET state='unknown',
             stop_kind=coalesce(stop_kind, 'manual_review'),
             error=coalesce(error, '任务在提交后被取消，分段结果未知，需先对账原 intent'),
             updated_at=?2
         WHERE job_id=?1 AND state='intent_recorded'",
        params![id, at],
    )?;
    tx.execute(
        "UPDATE daily_video_publish_x_delete_targets
         SET state='unknown',
             stop_kind=coalesce(stop_kind, 'manual_review'),
             error=coalesce(error, '任务在删除确认后被取消，删除结果未知，需先对账原 intent'),
             updated_at=?2
         WHERE job_id=?1 AND state='intent_recorded'",
        params![id, at],
    )?;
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
    // Safety invariant: if a stale job has any reply segment in intent_recorded/unknown, move those
    // segments to unknown and expire the job into awaiting_reconciliation (never blindly retryable).
    tx.execute(
        "UPDATE daily_video_publish_x_reply_segments
         SET state='unknown',
             stop_kind=coalesce(stop_kind, 'program_defect'),
             error=coalesce(error, '扩展在提交后超时中断，结果未知，需先对账原 intent'),
             updated_at=?1
         WHERE state='intent_recorded'
           AND job_id IN (
               SELECT id FROM daily_video_publish_jobs
               WHERE state IN ('claimed','running') AND updated_at < ?2
           )",
        params![at, stale_before],
    )?;
    tx.execute(
        "UPDATE daily_video_publish_x_delete_targets
         SET state='unknown',
             stop_kind=coalesce(stop_kind, 'program_defect'),
             error=coalesce(error, '扩展在删除确认后超时中断，结果未知，需先对账原 intent'),
             updated_at=?1
         WHERE state='intent_recorded'
           AND job_id IN (
               SELECT id FROM daily_video_publish_jobs
               WHERE state IN ('claimed','running') AND updated_at < ?2
           )",
        params![at, stale_before],
    )?;
    tx.execute(
        "UPDATE daily_video_publish_jobs
         SET state='awaiting_reconciliation', finished_at=?1, updated_at=?1,
             error=coalesce(error, '扩展在提交后超时中断，存在结果未知的分段 intent，需先对账后再决定是否继续')
         WHERE state IN ('claimed','running') AND updated_at < ?2
           AND EXISTS (
               SELECT 1 FROM daily_video_publish_x_reply_segments s
               WHERE s.job_id = daily_video_publish_jobs.id
                 AND s.state IN ('intent_recorded','unknown')
           )",
        params![at, stale_before],
    )?;
    tx.execute(
        "UPDATE daily_video_publish_jobs
         SET state='awaiting_reconciliation', finished_at=?1, updated_at=?1,
             error=coalesce(error, '扩展在删除确认后超时中断，存在结果未知的删除 intent，需先对账后再决定是否继续')
         WHERE state IN ('claimed','running') AND updated_at < ?2
           AND state <> 'awaiting_reconciliation'
           AND EXISTS (
               SELECT 1 FROM daily_video_publish_x_delete_targets d
               WHERE d.job_id = daily_video_publish_jobs.id
                 AND d.state IN ('intent_recorded','unknown')
           )",
        params![at, stale_before],
    )?;
    tx.execute(
        "UPDATE daily_video_publish_jobs
         SET state='failed', finished_at=?1, updated_at=?1,
             error=coalesce(error, '扩展执行超时未回执，请核查受管 Chrome 标签页')
         WHERE state IN ('claimed','running') AND updated_at < ?2",
        params![at, stale_before],
    )?;

    let out = match action {
        "claim" => {
            let next: Option<(i64, String, String, i64, String, String, Option<String>, Option<String>)> = tx
                .query_row(
                    "SELECT id, day, platform, auto_submit, delivery_dir, payload_json, schedule, published_url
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
                            r.get(7)?,
                        ))
                    },
                )
                .optional()?;
            if let Some((id, day, platform, auto_submit, delivery_dir, payload_raw, schedule, published_url)) = next {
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
                let reply_segments = list_reply_segments(&tx, id)?;
                let delete_targets = list_delete_targets(&tx, id)?;
                json!({
                    "job": {
                        "id": id,
                        "day": day,
                        "platform": platform,
                        "auto_submit": auto_submit != 0,
                        "delivery_dir": delivery_dir,
                        "payload": payload,
                        "schedule": schedule,
                        "published_url": published_url,
                        "reply_segments": reply_segments,
                        "delete_targets": delete_targets,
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
        "x_root_published" => {
            let id = v["id"]
                .as_i64()
                .ok_or_else(|| invalid(StatusCode::BAD_REQUEST, "缺少任务 id"))?;
            let lease = v["lease"].as_str().unwrap_or("");
            let raw_url = v["published_url"].as_str().unwrap_or("").trim();
            let (post_id, canonical_url) = parse_x_status_id(raw_url)
                .ok_or_else(|| invalid(StatusCode::BAD_REQUEST, "published_url 不是有效的 X status URL"))?;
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
            progress.push(json!({"at": at, "step": "x_root_published", "message": format!("X 视频主帖已确认发布：{canonical_url}")}));
            tx.execute(
                "UPDATE daily_video_publish_jobs
                 SET state='running', published_url=?2, updated_at=?3, progress_json=?4
                 WHERE id=?1",
                params![id, canonical_url, at, serde_json::to_string(&progress)?],
            )?;
            json!({"ok": true, "published_url": canonical_url, "post_id": post_id})
        }
        "x_reply_intent" => {
            let id = v["id"]
                .as_i64()
                .ok_or_else(|| invalid(StatusCode::BAD_REQUEST, "缺少任务 id"))?;
            let lease = v["lease"].as_str().unwrap_or("");
            let seg_idx = v["segment_index"]
                .as_i64()
                .ok_or_else(|| invalid(StatusCode::BAD_REQUEST, "缺少 segment_index"))?;
            let intent_id = v["intent_id"].as_str().unwrap_or("").trim();
            let parent_url_raw = v["parent_url"].as_str().unwrap_or("").trim();
            let (parent_post_id, parent_url) = parse_x_status_id(parent_url_raw)
                .ok_or_else(|| invalid(StatusCode::BAD_REQUEST, "parent_url 不是有效的 X status URL"))?;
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
            let seg: Option<(String, i64, String, Option<String>, Option<String>)> = tx
                .query_row(
                    "SELECT intent_id, thread_segment, state, published_url, post_id
                     FROM daily_video_publish_x_reply_segments
                     WHERE job_id=?1 AND segment_index=?2",
                    params![id, seg_idx],
                    |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?)),
                )
                .optional()?;
            let Some((stored_intent_id, thread_seg, seg_state, seg_url, seg_post_id)) = seg else {
                return Err(invalid(StatusCode::NOT_FOUND, "未找到对应的 reply_chain 分段"));
            };
            if !intent_id.is_empty() && intent_id != stored_intent_id {
                return Err(invalid(StatusCode::CONFLICT, "分段 intent_id 不匹配"));
            }
            if seg_state == "published" {
                json!({
                    "ok": true,
                    "action": "skip",
                    "intent_id": stored_intent_id,
                    "published_url": seg_url,
                    "post_id": seg_post_id,
                })
            } else if matches!(seg_state.as_str(), "intent_recorded" | "unknown" | "awaiting_reconciliation") {
                return Err(invalid(
                    StatusCode::CONFLICT,
                    &format!("第 {thread_seg} 段（{stored_intent_id}）已记录提交意图或结果未知，禁止重复提交，请先对账原 intent"),
                ));
            } else {
                tx.execute(
                    "UPDATE daily_video_publish_x_reply_segments
                     SET state='intent_recorded', intent_at=?3, parent_url=?4, parent_post_id=?5,
                         stop_kind=NULL, error=NULL, updated_at=?3
                     WHERE job_id=?1 AND segment_index=?2",
                    params![id, seg_idx, at, parent_url, parent_post_id],
                )?;
                let mut progress: Vec<Value> = serde_json::from_str(&prog_raw).unwrap_or_default();
                progress.push(json!({"at": at, "step": "x_reply_intent", "message": format!("已落库第 {thread_seg} 段提交意图（{stored_intent_id}）")}));
                tx.execute(
                    "UPDATE daily_video_publish_jobs SET state='running', updated_at=?2, progress_json=?3 WHERE id=?1",
                    params![id, at, serde_json::to_string(&progress)?],
                )?;
                json!({
                    "ok": true,
                    "action": "submit",
                    "intent_id": stored_intent_id,
                    "intent_at": at,
                    "parent_url": parent_url,
                    "parent_post_id": parent_post_id,
                })
            }
        }
        "x_reply_segment_result" => {
            let id = v["id"]
                .as_i64()
                .ok_or_else(|| invalid(StatusCode::BAD_REQUEST, "缺少任务 id"))?;
            let lease = v["lease"].as_str().unwrap_or("");
            let seg_idx = v["segment_index"]
                .as_i64()
                .ok_or_else(|| invalid(StatusCode::BAD_REQUEST, "缺少 segment_index"))?;
            let req_state = v["state"].as_str().unwrap_or("failed");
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
            let seg: Option<(String, i64, String)> = tx
                .query_row(
                    "SELECT intent_id, thread_segment, state
                     FROM daily_video_publish_x_reply_segments
                     WHERE job_id=?1 AND segment_index=?2",
                    params![id, seg_idx],
                    |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
                )
                .optional()?;
            let Some((stored_intent_id, thread_seg, prev_seg_state)) = seg else {
                return Err(invalid(StatusCode::NOT_FOUND, "未找到对应的 reply_chain 分段"));
            };
            let receipt_json = v.get("receipt").map(|r| r.to_string());
            let err_msg = v["error"]
                .as_str()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string);
            let stop_kind_req = match v["stop_kind"].as_str().map(str::trim) {
                Some("platform_access") => Some("platform_access"),
                Some("program_defect") => Some("program_defect"),
                Some("manual_review") => Some("manual_review"),
                _ => None,
            };

            let (final_seg_state, final_url, final_post_id, final_stop_kind) = match req_state {
                "published" => {
                    let raw_url = v["published_url"].as_str().unwrap_or("").trim();
                    let in_reply_to_hint = v["in_reply_to_status_id"]
                        .as_str()
                        .or_else(|| v["receipt"]["in_reply_to_status_id"].as_str());
                    let (pid, url) = validate_x_reply_published_url(&tx, id, seg_idx, raw_url, in_reply_to_hint)
                        .map_err(|(code, msg)| invalid(code, &msg))?;
                    ("published", Some(url), Some(pid), None)
                }
                "unknown" => (
                    "unknown",
                    None,
                    None,
                    Some(stop_kind_req.unwrap_or("program_defect")),
                ),
                "platform_stop" => {
                    if prev_seg_state == "intent_recorded" {
                        ("unknown", None, None, Some("platform_access"))
                    } else {
                        ("platform_stop", None, None, Some("platform_access"))
                    }
                }
                _ => {
                    if prev_seg_state == "intent_recorded" {
                        ("unknown", None, None, Some(stop_kind_req.unwrap_or("program_defect")))
                    } else {
                        ("failed", None, None, Some(stop_kind_req.unwrap_or("program_defect")))
                    }
                }
            };

            tx.execute(
                "UPDATE daily_video_publish_x_reply_segments
                 SET state=?3, stop_kind=?4, published_url=coalesce(?5, published_url),
                     post_id=coalesce(?6, post_id), receipt_json=coalesce(?7, receipt_json),
                     error=?8, updated_at=?9
                 WHERE job_id=?1 AND segment_index=?2",
                params![
                    id,
                    seg_idx,
                    final_seg_state,
                    final_stop_kind,
                    final_url,
                    final_post_id,
                    receipt_json,
                    err_msg,
                    at,
                ],
            )?;
            let mut progress: Vec<Value> = serde_json::from_str(&prog_raw).unwrap_or_default();
            let note = match final_seg_state {
                "published" => format!("第 {thread_seg} 段已发布：{}", final_url.as_deref().unwrap_or("")),
                "unknown" => format!("第 {thread_seg} 段提交后结果未知（{stored_intent_id}），保持 unknown/reconciliation"),
                "platform_stop" => format!("第 {thread_seg} 段命中平台访问停点：{}", err_msg.as_deref().unwrap_or("")),
                _ => format!("第 {thread_seg} 段执行失败：{}", err_msg.as_deref().unwrap_or("")),
            };
            progress.push(json!({"at": at, "step": format!("x_reply_{final_seg_state}"), "message": note}));
            tx.execute(
                "UPDATE daily_video_publish_jobs SET state='running', updated_at=?2, progress_json=?3 WHERE id=?1",
                params![id, at, serde_json::to_string(&progress)?],
            )?;
            json!({
                "ok": true,
                "segment_index": seg_idx,
                "intent_id": stored_intent_id,
                "state": final_seg_state,
                "stop_kind": final_stop_kind,
                "published_url": final_url,
                "post_id": final_post_id,
            })
        }
        "x_delete_intent" => {
            let id = v["id"]
                .as_i64()
                .ok_or_else(|| invalid(StatusCode::BAD_REQUEST, "缺少任务 id"))?;
            let lease = v["lease"].as_str().unwrap_or("");
            let target_idx = v["target_index"]
                .as_i64()
                .ok_or_else(|| invalid(StatusCode::BAD_REQUEST, "缺少 target_index"))?;
            let intent_id = v["intent_id"].as_str().unwrap_or("").trim();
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
            let target: Option<(String, String, String, String)> = tx
                .query_row(
                    "SELECT intent_id, post_id, permalink, state
                     FROM daily_video_publish_x_delete_targets
                     WHERE job_id=?1 AND target_index=?2",
                    params![id, target_idx],
                    |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
                )
                .optional()?;
            let Some((stored_intent_id, post_id, permalink, target_state)) = target else {
                return Err(invalid(StatusCode::NOT_FOUND, "未找到对应的 X 删除目标"));
            };
            if !intent_id.is_empty() && intent_id != stored_intent_id {
                return Err(invalid(StatusCode::CONFLICT, "删除目标 intent_id 不匹配"));
            }
            if target_state == "deleted" {
                json!({
                    "ok": true,
                    "action": "skip",
                    "intent_id": stored_intent_id,
                    "post_id": post_id,
                    "permalink": permalink,
                })
            } else if matches!(target_state.as_str(), "intent_recorded" | "unknown") {
                return Err(invalid(
                    StatusCode::CONFLICT,
                    &format!("删除目标 {post_id}（{stored_intent_id}）已记录删除意图或结果未知，禁止重复删除，请先对账原 intent"),
                ));
            } else if target_state == "rejected" {
                return Err(invalid(
                    StatusCode::CONFLICT,
                    &format!("删除目标 {post_id} 已被正式拒绝，禁止借重试绕过非自有/不存在/不可删判定"),
                ));
            } else {
                let mut protected = std::collections::HashSet::<String>::new();
                let root_url: Option<String> = tx.query_row(
                    "SELECT published_url FROM daily_video_publish_jobs WHERE id=?1",
                    [id],
                    |r| r.get(0),
                )?;
                if let Some(raw) = root_url.as_deref() {
                    if let Some(pid) = parse_x_post_id_loose(raw) {
                        protected.insert(pid);
                    }
                }
                let mut stmt = tx.prepare(
                    "SELECT post_id, published_url FROM daily_video_publish_x_reply_segments WHERE job_id=?1",
                )?;
                let rows = stmt.query_map([id], |r| {
                    Ok((r.get::<_, Option<String>>(0)?, r.get::<_, Option<String>>(1)?))
                })?;
                for row in rows {
                    let (seg_post_id, seg_url) = row?;
                    if let Some(raw) = seg_post_id.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
                        protected.insert(raw.to_string());
                    }
                    if let Some(raw) = seg_url.as_deref() {
                        if let Some(pid) = parse_x_post_id_loose(raw) {
                            protected.insert(pid);
                        }
                    }
                }
                if protected.contains(&post_id) {
                    return Err(invalid(
                        StatusCode::CONFLICT,
                        &format!("删除目标 {post_id} 命中本任务根帖/新链帖保护集合，拒绝删除"),
                    ));
                }
                tx.execute(
                    "UPDATE daily_video_publish_x_delete_targets
                     SET state='intent_recorded', intent_at=?3, stop_kind=NULL, error=NULL, updated_at=?3
                     WHERE job_id=?1 AND target_index=?2",
                    params![id, target_idx, at],
                )?;
                let mut progress: Vec<Value> = serde_json::from_str(&prog_raw).unwrap_or_default();
                progress.push(json!({"at": at, "step": "x_delete_intent", "message": format!("已落库 X 帖 {post_id} 删除确认意图（{stored_intent_id}）")}));
                tx.execute(
                    "UPDATE daily_video_publish_jobs SET state='running', updated_at=?2, progress_json=?3 WHERE id=?1",
                    params![id, at, serde_json::to_string(&progress)?],
                )?;
                json!({
                    "ok": true,
                    "action": "confirm_delete",
                    "intent_id": stored_intent_id,
                    "intent_at": at,
                    "post_id": post_id,
                    "permalink": permalink,
                })
            }
        }
        "x_delete_target_result" => {
            let id = v["id"]
                .as_i64()
                .ok_or_else(|| invalid(StatusCode::BAD_REQUEST, "缺少任务 id"))?;
            let lease = v["lease"].as_str().unwrap_or("");
            let target_idx = v["target_index"]
                .as_i64()
                .ok_or_else(|| invalid(StatusCode::BAD_REQUEST, "缺少 target_index"))?;
            let req_state = v["state"].as_str().unwrap_or("failed");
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
            let target: Option<(String, String, String)> = tx
                .query_row(
                    "SELECT intent_id, post_id, state
                     FROM daily_video_publish_x_delete_targets
                     WHERE job_id=?1 AND target_index=?2",
                    params![id, target_idx],
                    |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
                )
                .optional()?;
            let Some((stored_intent_id, post_id, prev_target_state)) = target else {
                return Err(invalid(StatusCode::NOT_FOUND, "未找到对应的 X 删除目标"));
            };
            if prev_target_state == "deleted" && req_state == "deleted" {
                return Err(invalid(StatusCode::CONFLICT, "该删除目标已确认删除，无需重复回执"));
            }
            let err_msg = v["error"]
                .as_str()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string);
            let stop_kind_req = match v["stop_kind"].as_str().map(str::trim) {
                Some("platform_access") => Some("platform_access"),
                Some("program_defect") => Some("program_defect"),
                Some("manual_review") => Some("manual_review"),
                _ => None,
            };
            let precheck_json = v.get("precheck").map(|r| r.to_string());
            let public_readback_json = v.get("public_readback").map(|r| r.to_string());
            let receipt_json = v.get("receipt").map(|r| r.to_string());

            let (final_state, final_stop_kind) = match req_state {
                "deleted" => {
                    if !x_delete_public_gone_evidence(&v) {
                        return Err(invalid(
                            StatusCode::UNPROCESSABLE_ENTITY,
                            "deleted 回执必须带公开 oembed 404 证据（public_readback.http_status/status=404），拒绝标记已删除",
                        ));
                    }
                    ("deleted", None)
                }
                "rejected" => {
                    if prev_target_state == "intent_recorded" {
                        ("unknown", Some(stop_kind_req.unwrap_or("program_defect")))
                    } else {
                        if err_msg.as_deref().unwrap_or("").is_empty() {
                            return Err(invalid(StatusCode::BAD_REQUEST, "rejected 必须提供拒绝原因 error"));
                        }
                        ("rejected", Some(stop_kind_req.unwrap_or("manual_review")))
                    }
                }
                "unknown" => ("unknown", Some(stop_kind_req.unwrap_or("program_defect"))),
                _ => {
                    if prev_target_state == "intent_recorded" {
                        ("unknown", Some(stop_kind_req.unwrap_or("program_defect")))
                    } else {
                        ("failed", Some(stop_kind_req.unwrap_or("program_defect")))
                    }
                }
            };

            tx.execute(
                "UPDATE daily_video_publish_x_delete_targets
                 SET state=?3, stop_kind=?4, deleted_at=CASE WHEN ?3='deleted' THEN coalesce(deleted_at, ?9) ELSE deleted_at END,
                     precheck_json=coalesce(?5, precheck_json), public_readback_json=coalesce(?6, public_readback_json),
                     receipt_json=coalesce(?7, receipt_json), error=?8, updated_at=?9
                 WHERE job_id=?1 AND target_index=?2",
                params![
                    id,
                    target_idx,
                    final_state,
                    final_stop_kind,
                    precheck_json,
                    public_readback_json,
                    receipt_json,
                    err_msg,
                    at,
                ],
            )?;
            let mut progress: Vec<Value> = serde_json::from_str(&prog_raw).unwrap_or_default();
            let note = match final_state {
                "deleted" => format!("X 帖 {post_id} 已删除并完成公开 404 回读"),
                "rejected" => format!("X 帖 {post_id} 删除被正式拒绝：{}", err_msg.as_deref().unwrap_or("")),
                "unknown" => format!("X 帖 {post_id} 删除确认后结果未知（{stored_intent_id}），保持 unknown/reconciliation"),
                _ => format!("X 帖 {post_id} 删除执行失败：{}", err_msg.as_deref().unwrap_or("")),
            };
            progress.push(json!({"at": at, "step": format!("x_delete_{final_state}"), "message": note}));
            tx.execute(
                "UPDATE daily_video_publish_jobs SET state='running', updated_at=?2, progress_json=?3 WHERE id=?1",
                params![id, at, serde_json::to_string(&progress)?],
            )?;
            json!({
                "ok": true,
                "target_index": target_idx,
                "intent_id": stored_intent_id,
                "state": final_state,
                "stop_kind": final_stop_kind,
                "post_id": post_id,
            })
        }
        "finish" => {
            let id = v["id"]
                .as_i64()
                .ok_or_else(|| invalid(StatusCode::BAD_REQUEST, "缺少任务 id"))?;
            let lease = v["lease"].as_str().unwrap_or("");
            let mut next_state = match v["state"].as_str().unwrap_or("failed") {
                "published" => "published",
                "completed" => "completed",
                "awaiting_manual" => "awaiting_manual",
                "awaiting_reconciliation" => "awaiting_reconciliation",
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
            let row: Option<(String, String, Option<String>, String, String, String)> = tx
                .query_row(
                    "SELECT state, progress_json, published_url, day, platform, payload_json FROM daily_video_publish_jobs WHERE id=?1 AND lease=?2",
                    params![id, lease],
                    |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?, r.get(5)?)),
                )
                .optional()?;
            let Some((state, prog_raw, existing_url, job_day, job_platform, job_payload_raw)) = row else {
                return Err(invalid(StatusCode::CONFLICT, "租约无效或任务已取消"));
            };
            if !matches!(state.as_str(), "claimed" | "running") {
                return Err(invalid(StatusCode::CONFLICT, "任务已不在执行中"));
            }
            // Safety invariant: any segment left in intent_recorded at finish time becomes unknown,
            // and any job with unknown/intent_recorded segments MUST land in awaiting_reconciliation.
            tx.execute(
                "UPDATE daily_video_publish_x_reply_segments
                 SET state='unknown',
                     stop_kind=coalesce(stop_kind, 'program_defect'),
                     error=coalesce(error, '任务结束时该分段提交结果未知，需先对账原 intent'),
                     updated_at=?2
                 WHERE job_id=?1 AND state='intent_recorded'",
                params![id, at],
            )?;
            tx.execute(
                "UPDATE daily_video_publish_x_delete_targets
                 SET state='unknown',
                     stop_kind=coalesce(stop_kind, 'program_defect'),
                     error=coalesce(error, '任务结束时该删除目标确认结果未知，需先对账原 intent'),
                     updated_at=?2
                 WHERE job_id=?1 AND state='intent_recorded'",
                params![id, at],
            )?;
            let unresolved_unknown: i64 = tx.query_row(
                "SELECT COUNT(*) FROM daily_video_publish_x_reply_segments
                 WHERE job_id=?1 AND state IN ('intent_recorded','unknown')",
                [id],
                |r| r.get(0),
            )?;
            let unresolved_delete_unknown = unresolved_x_delete_count(&tx, id)?;
            if unresolved_unknown + unresolved_delete_unknown > 0 {
                next_state = "awaiting_reconciliation";
            } else if matches!(next_state, "published" | "completed") {
                let total_segs: i64 = tx.query_row(
                    "SELECT COUNT(*) FROM daily_video_publish_x_reply_segments WHERE job_id=?1",
                    [id],
                    |r| r.get(0),
                )?;
                if total_segs > 0 {
                    let unpublished_segs: i64 = tx.query_row(
                        "SELECT COUNT(*) FROM daily_video_publish_x_reply_segments
                         WHERE job_id=?1 AND (state != 'published' OR post_id IS NULL OR trim(post_id) = '')",
                        [id],
                        |r| r.get(0),
                    )?;
                    if unpublished_segs > 0 {
                        next_state = "failed";
                    }
                }
                let total_delete_targets: i64 = tx.query_row(
                    "SELECT COUNT(*) FROM daily_video_publish_x_delete_targets WHERE job_id=?1",
                    [id],
                    |r| r.get(0),
                )?;
                if total_delete_targets > 0 {
                    let not_deleted: i64 = tx.query_row(
                        "SELECT COUNT(*) FROM daily_video_publish_x_delete_targets
                         WHERE job_id=?1 AND state <> 'deleted'",
                        [id],
                        |r| r.get(0),
                    )?;
                    if not_deleted > 0 {
                        next_state = "failed";
                    }
                }
            }
            let summary_msg = v["message"]
                .as_str()
                .unwrap_or(match next_state {
                    "published" => "已发布并完成回读",
                    "completed" => "清理动作已完成并留公开回读回执",
                    "awaiting_manual" => "已填满全部字段，等待人工确认或人机验证",
                    "awaiting_reconciliation" => "存在结果未知的提交 intent，保持待对账状态，禁止二次提交",
                    _ => "执行失败",
                });
            let mut progress: Vec<Value> = serde_json::from_str(&prog_raw).unwrap_or_default();
            progress.push(json!({"at": at, "step": next_state, "message": summary_msg}));
            let result_json = v.get("result").map(|r| r.to_string());
            let final_published_url = published_url.or(existing_url);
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
                    final_published_url.clone(),
                    error,
                ],
            )?;
            if next_state == "published" {
                if let Some(url) = final_published_url.as_deref() {
                    let payload: Value =
                        serde_json::from_str(&job_payload_raw).unwrap_or_else(|_| json!({}));
                    crate::website_blog::ensure_daily_video_sync_tx(
                        &tx,
                        &job_day,
                        &job_platform,
                        id,
                        url,
                        &payload,
                    )?;
                }
            }
            json!({"ok": true, "state": next_state, "published_url": final_published_url})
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
    let fallback_pinned_comment = pj_manifest
        .as_ref()
        .map(|(base, _)| read_bilibili_pinned_comment(base))
        .filter(|s| !s.is_empty())
        .or_else(|| {
            let direct = read_bilibili_pinned_comment(dir);
            if direct.is_empty() {
                find_text_by_keywords(&texts, &["b站置顶评论-章节导读", "置顶评论-章节导读"], &[])
            } else {
                Some(direct)
            }
        })
        .unwrap_or_default();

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
            "pinned_comment": fallback_pinned_comment,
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
            if let Some(pinned) = b["pinned_comment"].as_str().filter(|s| !s.trim().is_empty()) {
                drafts["bilibili"]["pinned_comment"] = json!(pinned.trim());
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

fn valid_delivery_day(day: &str) -> Result<()> {
    ensure!(
        chrono::NaiveDate::parse_from_str(day, "%Y-%m-%d").is_ok(),
        "业务日必须是 YYYY-MM-DD：{day}"
    );
    Ok(())
}

fn normalize_delivery_dir_input(raw: &str) -> Result<PathBuf> {
    let cleaned = raw.trim().trim_matches('"');
    ensure!(!cleaned.is_empty(), "缺少交付目录 delivery_dir");
    let path = PathBuf::from(cleaned);
    if path.is_file() && path.file_name().is_some_and(|n| n == "publish.json") {
        return path
            .parent()
            .map(PathBuf::from)
            .ok_or_else(|| anyhow!("publish.json 缺少父目录"));
    }
    ensure!(path.is_dir(), "交付目录不存在或不是文件夹：{cleaned}");
    Ok(path)
}

fn read_publish_manifest(delivery_dir: &FsPath) -> Result<Value> {
    let path = delivery_dir.join("publish.json");
    ensure!(
        path.is_file(),
        "交付目录缺少 publish.json：{}",
        delivery_dir.display()
    );
    let raw = fs::read_to_string(&path)
        .map_err(|e| anyhow!("读取 publish.json 失败：{}：{e}", path.display()))?;
    serde_json::from_str(raw.trim_start_matches('\u{feff}'))
        .map_err(|e| anyhow!("publish.json 不是有效 JSON：{}：{e}", path.display()))
}

fn first_nonempty_line(raw: &str) -> String {
    raw.lines()
        .map(str::trim)
        .find(|s| !s.is_empty())
        .unwrap_or("")
        .to_string()
}

fn delivery_registration_meta(day: &str, scanned: &Value, manifest: &Value) -> Value {
    let drafts = &scanned["drafts"];
    let title_zh = drafts["bilibili"]["title"]
        .as_str()
        .filter(|s| !s.trim().is_empty())
        .or_else(|| {
            scanned["shared"]["title"]
                .as_str()
                .filter(|s| !s.trim().is_empty())
        })
        .unwrap_or("羊毛团日报")
        .trim()
        .to_string();
    let title_zh_hant = drafts["youtube"]["title"]
        .as_str()
        .filter(|s| !s.trim().is_empty())
        .unwrap_or("")
        .trim()
        .to_string();
    let x_first_line = drafts["x"]["text"]
        .as_str()
        .map(first_nonempty_line)
        .unwrap_or_default();
    let title_en = manifest["title_en"]
        .as_str()
        .or_else(|| manifest["platforms"]["x"]["title_en"].as_str())
        .or_else(|| manifest["platforms"]["youtube"]["title_en"].as_str())
        .filter(|s| !s.trim().is_empty())
        .unwrap_or("")
        .trim()
        .to_string();
    json!({
        "day": day,
        "source": "publish_json",
        "title_zh": title_zh,
        "title_en": title_en,
        "title_zh_hant": title_zh_hant,
        "x_first_line": x_first_line,
    })
}

fn validate_delivery_payloads(
    delivery_dir: &FsPath,
    scanned: &Value,
    manifest: &Value,
    day: &str,
) -> Result<BTreeMap<String, Value>> {
    let meta = delivery_registration_meta(day, scanned, manifest);
    let mut out = BTreeMap::new();
    for platform in PLATFORMS {
        let draft = scanned["drafts"][platform].clone();
        ensure!(
            draft.is_object(),
            "publish.json 扫描结果缺 {platform} draft"
        );
        let mut payload = validate_platform_payload(platform, delivery_dir, &draft)
            .map_err(|e| anyhow!("{platform} 发布载荷无效：{e:#}"))?;
        payload["daily_video"] = meta.clone();
        out.insert(platform.to_string(), payload);
    }
    Ok(out)
}

fn prepare_delivery_registration(
    db: &FsPath,
    delivery_dir: &FsPath,
    explicit_day: Option<&str>,
) -> Result<(String, Value, BTreeMap<String, Value>)> {
    let manifest = read_publish_manifest(delivery_dir)?;
    let manifest_day = manifest["day"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty());
    if let Some(day) = manifest_day {
        valid_delivery_day(day)?;
    }
    let path_day = business_day_from_dir(&delivery_dir.to_string_lossy());
    let day = explicit_day
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .or_else(|| manifest_day.map(str::to_string))
        .or(path_day)
        .ok_or_else(|| anyhow!("无法从 publish.json 或路径判断业务日，请显式传 day"))?;
    valid_delivery_day(&day)?;
    if let Some(manifest_day) = manifest_day {
        ensure!(
            manifest_day == day,
            "publish.json 业务日 {manifest_day} 与请求业务日 {day} 不一致"
        );
    }
    let cfg = {
        let c = connection(db)?;
        load_config(&c)?.0
    };
    let scanned =
        scan_directory(delivery_dir, &cfg).map_err(|e| anyhow!("扫描交付目录失败：{e:#}"))?;
    ensure!(
        scanned["has_publish_json"].as_bool().unwrap_or(false),
        "交付目录 publish.json 未被扫描识别"
    );
    let payloads = validate_delivery_payloads(delivery_dir, &scanned, &manifest, &day)?;
    Ok((day, scanned, payloads))
}

fn register_prepared_delivery(
    db: &FsPath,
    day: &str,
    delivery_dir: &FsPath,
    scanned: &Value,
    payloads: &BTreeMap<String, Value>,
) -> Result<Value> {
    let delivery = delivery_dir.to_string_lossy().replace('\\', "/");
    let label = scanned["label"].as_str().unwrap_or("日报成片交付");
    let at = Utc::now().to_rfc3339();
    let mut c = connection(db)?;
    let tx = c.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let mut created_ids = Vec::new();
    let mut created_platforms = Vec::new();
    let mut existing = Vec::new();
    for platform in PLATFORMS {
        if let Some((id, state)) = tx
            .query_row(
                "SELECT id,state FROM daily_video_publish_jobs WHERE day=?1 AND platform=?2 ORDER BY id DESC LIMIT 1",
                params![day, platform],
                |r| Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?)),
            )
            .optional()?
        {
            existing.push(json!({"platform":platform,"job_id":id,"state":state}));
            continue;
        }
        let payload = payloads
            .get(platform)
            .ok_or_else(|| anyhow!("内部错误：缺 {platform} 发布载荷"))?;
        if platform == "x" {
            check_parent_reconciliation_conflict(&tx, payload)
                .map_err(|e| anyhow!("{e:?}"))?;
            check_x_delete_target_conflicts(&tx, &delete_targets_from_payload(payload))
                .map_err(|e| anyhow!("{e:?}"))?;
        }
        let auto_submit = payload["auto_submit"].as_bool().unwrap_or(false);
        tx.execute(
            "INSERT INTO daily_video_publish_jobs(
               day,platform,state,auto_submit,delivery_dir,payload_json,created_at,updated_at
             ) VALUES (?1,?2,'queued',?3,?4,?5,?6,?6)",
            params![
                day,
                platform,
                auto_submit,
                delivery,
                payload.to_string(),
                at
            ],
        )?;
        let id = tx.last_insert_rowid();
        if platform == "x" {
            insert_reply_segments_from_payload(&tx, id, payload, &at)?;
            insert_delete_targets_from_payload(&tx, id, payload, &at)?;
        }
        created_ids.push(id);
        created_platforms.push(platform);
    }
    tx.execute(
        "INSERT INTO publisher_recent_dirs(dir,label,last_used_at) VALUES (?1,?2,?3)
         ON CONFLICT(dir) DO UPDATE SET label=excluded.label,last_used_at=excluded.last_used_at",
        params![delivery, recent_dir_label(&delivery, label), at],
    )?;
    let event_emitted = if created_ids.is_empty() {
        false
    } else {
        crate::workbench_webhooks::emit_tx_keyed(
            &tx,
            "video.delivery_ready",
            day,
            &format!("daily-video-delivery-{day}"),
            &format!("羊毛团日报 {day} 成片交付"),
            "daily_video",
            "发布",
            json!({
                "day": day,
                "delivery_dir": delivery.clone(),
                "created_job_ids": created_ids.clone(),
                "created_platforms": created_platforms.clone(),
                "existing_platforms": existing.clone(),
                "pull_hint": "/api/publisher/overview",
            }),
            Some(&format!("video.delivery_ready:{day}")),
        )?
    };
    tx.commit()?;
    let jobs = list_recent_jobs(&c, 20)?;
    Ok(json!({
        "ok": true,
        "day": day,
        "delivery_dir": delivery,
        "created_ids": created_ids,
        "created_platforms": created_platforms,
        "existing_platforms": existing,
        "created_count": created_ids.len(),
        "deduplicated": created_ids.is_empty() && !existing.is_empty(),
        "event_emitted": event_emitted,
        "jobs": jobs,
    }))
}

fn register_delivery_location(
    db: &FsPath,
    delivery_dir: &FsPath,
    explicit_day: Option<&str>,
) -> Result<Value> {
    let (day, scanned, payloads) = prepare_delivery_registration(db, delivery_dir, explicit_day)?;
    register_prepared_delivery(db, &day, delivery_dir, &scanned, &payloads)
}

pub(crate) fn scan_media_root_delivery(
    db: &FsPath,
    media_root: &FsPath,
    day: &str,
) -> Result<Option<Value>> {
    valid_delivery_day(day)?;
    let Some((delivery_dir, has_publish_json)) = find_latest_delivery(media_root, day) else {
        return Ok(None);
    };
    if !has_publish_json {
        return Ok(None);
    }

    let c = connection(db)?;
    let mut existing = Vec::new();
    for platform in PLATFORMS {
        if let Some((id, state)) = c
            .query_row(
                "SELECT id,state FROM daily_video_publish_jobs WHERE day=?1 AND platform=?2 ORDER BY id DESC LIMIT 1",
                params![day, platform],
                |r| Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?)),
            )
            .optional()?
        {
            existing.push(json!({"platform":platform,"job_id":id,"state":state}));
        }
    }
    if existing.len() == PLATFORMS.len() {
        let jobs = list_recent_jobs(&c, 20)?;
        return Ok(Some(json!({
            "ok": true,
            "day": day,
            "delivery_dir": delivery_dir.to_string_lossy().replace('\\', "/"),
            "created_ids": [],
            "created_platforms": [],
            "existing_platforms": existing,
            "created_count": 0,
            "deduplicated": true,
            "event_emitted": false,
            "jobs": jobs,
        })));
    }
    drop(c);
    register_delivery_location(db, &delivery_dir, Some(day)).map(Some)
}

pub(crate) fn tick(app: &App) -> Result<()> {
    if !app.daily {
        return Ok(());
    }
    let today = (Utc::now() + Duration::hours(8)).date_naive();
    for offset in 0..=1 {
        let day = (today - Duration::days(offset))
            .format("%Y-%m-%d")
            .to_string();
        if let Err(e) = scan_media_root_delivery(&app.db, FsPath::new(MEDIA_ROOT), &day) {
            eprintln!("日报视频成片交付扫描失败（{day}）：{e:#}");
        }
    }
    Ok(())
}

pub async fn deliver_daily_video(
    State(app): State<Arc<App>>,
    h: HeaderMap,
    Json(v): Json<Value>,
) -> ApiResult<Json<Value>> {
    same_host(&app, &h)?;
    let explicit_day = v["day"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    if let Some(day) = explicit_day.as_deref() {
        valid_day(day)?;
    }
    let raw_dir = v["delivery_dir"].as_str().unwrap_or("").trim();
    let delivery_dir = if raw_dir.is_empty() {
        let day = explicit_day.clone().unwrap_or_else(|| {
            (Utc::now() + Duration::hours(8))
                .format("%Y-%m-%d")
                .to_string()
        });
        let Some((dir, has_publish_json)) = find_latest_delivery(FsPath::new(MEDIA_ROOT), &day)
        else {
            return Err(invalid(
                StatusCode::NOT_FOUND,
                &format!("未发现 {day} 的日报成片交付目录"),
            ));
        };
        if !has_publish_json {
            return Err(invalid(
                StatusCode::NOT_FOUND,
                &format!("{day} 成片目录已发现，但 publish.json 尚未落盘"),
            ));
        }
        dir
    } else {
        normalize_delivery_dir_input(raw_dir)
            .map_err(|e| invalid(StatusCode::BAD_REQUEST, &e.to_string()))?
    };
    let out = register_delivery_location(&app.db, &delivery_dir, explicit_day.as_deref())
        .map_err(|e| invalid(StatusCode::BAD_REQUEST, &e.to_string()))?;
    Ok(Json(out))
}

fn list_recent_jobs(c: &Connection, limit: i64) -> Result<Vec<Value>> {
    let mut stmt = c.prepare(
        "SELECT id, day, platform, state, auto_submit, delivery_dir, payload_json, schedule,
                created_at, updated_at, claimed_at, finished_at, progress_json, result_json,
                published_url, error
         FROM daily_video_publish_jobs ORDER BY id DESC LIMIT ?1",
    )?;
    let mut rows = stmt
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
    enrich_bilibili_pinned_comment_rows(&mut rows);
    for row in &mut rows {
        if let Some(job_id) = row["id"].as_i64() {
            let segs = list_reply_segments(c, job_id)?;
            if let Some(obj) = row.as_object_mut() {
                obj.insert("reply_segments".into(), json!(segs));
            }
        }
    }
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

fn business_day_from_dir(dir: &str) -> Option<String> {
    for part in dir.split(['/', '\\']) {
        let candidate = if part.len() == 10 {
            Some(part)
        } else {
            part.strip_suffix("-daily")
        };
        if let Some(day) = candidate {
            if day.len() == 10 && chrono::NaiveDate::parse_from_str(day, "%Y-%m-%d").is_ok() {
                return Some(day.to_string());
            }
        }
    }
    None
}

fn recent_dir_label(dir: &str, label: &str) -> String {
    business_day_from_dir(dir)
        .map(|day| format!("日报 {day}"))
        .unwrap_or_else(|| label.to_string())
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
            let display_label = recent_dir_label(&dir, &label);
            json!({ "dir": dir, "label": display_label, "last_used_at": last_used_at })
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
        if schedule.is_some()
            && plat == "x"
            && checked["reply_chain"].as_array().is_some_and(|a| !a.is_empty())
        {
            return Err(invalid(
                StatusCode::BAD_REQUEST,
                "X 带 reply_chain 时不支持定时排期，请立即发布或待主帖发布后再续接 reply_chain",
            ));
        }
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
        if plat == "x" {
            check_parent_reconciliation_conflict(&tx, &payload)?;
            check_x_delete_target_conflicts(&tx, &delete_targets_from_payload(&payload))?;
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
        let job_id = tx.last_insert_rowid();
        if plat == "x" {
            insert_reply_segments_from_payload(&tx, job_id, &payload, &at)?;
            insert_delete_targets_from_payload(&tx, job_id, &payload, &at)?;
        }
        created_ids.push(job_id);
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

pub async fn publisher_x_reply_chain(
    State(app): State<Arc<App>>,
    h: HeaderMap,
    Json(v): Json<Value>,
) -> ApiResult<Json<Value>> {
    same_host(&app, &h)?;
    let parent_url_raw = v["parent_url"].as_str().unwrap_or("").trim();
    let parent_id_raw = v["parent_post_id"].as_str().unwrap_or("").trim();
    let (post_id, canonical_url) = match (parent_url_raw.is_empty(), parent_id_raw.is_empty()) {
        (false, true) => parse_x_status_id(parent_url_raw)
            .ok_or_else(|| invalid(StatusCode::BAD_REQUEST, "parent_url 必须是有效的 X status URL"))?,
        (true, false) => parse_x_status_id(parent_id_raw)
            .ok_or_else(|| invalid(StatusCode::BAD_REQUEST, "parent_post_id 必须是有效的数字 post id"))?,
        (false, false) => {
            let (id_from_url, url_norm) = parse_x_status_id(parent_url_raw)
                .ok_or_else(|| invalid(StatusCode::BAD_REQUEST, "parent_url 必须是有效的 X status URL"))?;
            let (id_from_id, _) = parse_x_status_id(parent_id_raw)
                .ok_or_else(|| invalid(StatusCode::BAD_REQUEST, "parent_post_id 必须是有效的数字 post id"))?;
            if id_from_url != id_from_id {
                return Err(invalid(
                    StatusCode::BAD_REQUEST,
                    &format!("parent_url 与 parent_post_id 指向不同帖文：{id_from_url} != {id_from_id}"),
                ));
            }
            (id_from_url, url_norm)
        }
        (true, true) => {
            return Err(invalid(
                StatusCode::BAD_REQUEST,
                "必须提供 parent_url 或 parent_post_id",
            ))
        }
    };
    let dir_str = v["dir"]
        .as_str()
        .or_else(|| v["delivery_dir"].as_str())
        .unwrap_or("")
        .trim()
        .trim_matches('"');
    let base_dir = if dir_str.is_empty() {
        None
    } else {
        let p = FsPath::new(dir_str);
        if !p.is_dir() {
            return Err(invalid(StatusCode::BAD_REQUEST, "delivery_dir 目录不存在"));
        }
        Some(p)
    };
    let (reply_mode, segs) = validate_x_reply_chain(base_dir, &v["reply_chain"], v["reply_mode"].as_str())
        .map_err(|e| invalid(StatusCode::BAD_REQUEST, &e.to_string()))?;
    let cleanup = match v.get("cleanup_posts").filter(|v| !v.is_null()) {
        Some(raw) => Some(
            validate_x_delete_cleanup(raw)
                .map_err(|e| invalid(StatusCode::BAD_REQUEST, &e.to_string()))?,
        ),
        None => None,
    };
    if let Some(cleanup) = cleanup.as_ref() {
        if cleanup.targets.iter().any(|t| t.post_id == post_id) {
            return Err(invalid(
                StatusCode::UNPROCESSABLE_ENTITY,
                "cleanup_posts 命中本次重建根帖 parent_post_id，拒绝派发",
            ));
        }
    }
    let auto_submit = v["auto_submit"].as_bool().unwrap_or(true);
    let day_tag = match v["day"].as_str().map(str::trim).filter(|s| !s.is_empty()) {
        Some(d) => {
            valid_day(d)?;
            d.to_string()
        }
        None => infer_day_tag_for_dir(dir_str),
    };
    let clean_dir = if !dir_str.is_empty() {
        dir_str.replace('\\', "/")
    } else {
        segs.iter()
            .flat_map(|s| s.images.first())
            .next()
            .and_then(|img| FsPath::new(img).parent())
            .map(|p| p.to_string_lossy().replace('\\', "/"))
            .unwrap_or_default()
    };
    let mut payload = json!({
        "mode": "reply_chain",
        "video": "",
        "parent_url": canonical_url,
        "parent_post_id": post_id,
        "reply_mode": reply_mode,
        "auto_submit": auto_submit,
        "reply_chain": segs.iter().map(|s| json!({
            "segment_index": s.segment_index,
            "thread_segment": s.thread_segment,
            "text": s.text,
            "images": s.images,
        })).collect::<Vec<_>>(),
    });
    if let Some(cleanup) = cleanup.as_ref() {
        payload["cleanup_posts"] = x_delete_cleanup_payload(cleanup);
    }

    let at = Utc::now().to_rfc3339();
    let mut c = connection(&app.db)?;
    let tx = c.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let active: i64 = tx.query_row(
        "SELECT COUNT(*) FROM daily_video_publish_jobs
         WHERE platform='x' AND state IN ('queued','claimed','running')",
        [],
        |r| r.get(0),
    )?;
    if active > 0 {
        return Err(invalid(
            StatusCode::CONFLICT,
            "x 已有在途发布任务，请等待完成或取消后再派发",
        ));
    }
    check_parent_reconciliation_conflict(&tx, &payload)?;
    if let Some(cleanup) = cleanup.as_ref() {
        check_x_delete_target_conflicts(&tx, &cleanup.targets)?;
    }
    let init_progress = serde_json::to_string(&json!([{
        "at": at,
        "step": "queued",
        "message": format!("X reply_chain（{} 段，父帖 {post_id}）已入队，等待受管 Chrome 扩展领取", segs.len())
    }]))?;
    tx.execute(
        "INSERT INTO daily_video_publish_jobs(
            day, platform, state, auto_submit, delivery_dir, payload_json, schedule,
            created_at, updated_at, progress_json
         ) VALUES(?1, 'x', 'queued', ?2, ?3, ?4, NULL, ?5, ?5, ?6)",
        params![
            day_tag,
            if auto_submit { 1 } else { 0 },
            clean_dir,
            payload.to_string(),
            at,
            init_progress,
        ],
    )?;
    let job_id = tx.last_insert_rowid();
    insert_reply_segments_from_payload(&tx, job_id, &payload, &at)?;
    insert_delete_targets_from_payload(&tx, job_id, &payload, &at)?;
    tx.commit()?;
    let job = load_job_by_id(&c, job_id)?;
    let jobs = list_recent_jobs(&c, 50)?;
    let now = Utc::now();
    let browser = publisher_browser_state(&c, app.host_control.as_deref(), now)?;
    let queue = publisher_queue_state(&c, now)?;
    Ok(Json(json!({
        "created_id": job_id,
        "job": job,
        "jobs": jobs,
        "browser": browser,
        "queue": queue,
    })))
}

pub async fn publisher_x_delete_posts(
    State(app): State<Arc<App>>,
    h: HeaderMap,
    Json(v): Json<Value>,
) -> ApiResult<Json<Value>> {
    same_host(&app, &h)?;
    let cleanup = validate_x_delete_cleanup(&v)
        .map_err(|e| invalid(StatusCode::BAD_REQUEST, &e.to_string()))?;
    let request_key = x_delete_request_key(
        &cleanup,
        v["idempotency_key"].as_str().map(str::trim).filter(|s| !s.is_empty()),
    )
    .map_err(|e| invalid(StatusCode::BAD_REQUEST, &e.to_string()))?;
    let day_tag = match v["day"].as_str().map(str::trim).filter(|s| !s.is_empty()) {
        Some(d) => {
            valid_day(d)?;
            d.to_string()
        }
        None => infer_day_tag_for_dir(""),
    };

    let at = Utc::now().to_rfc3339();
    let mut c = connection(&app.db)?;
    let tx = c.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let existing_row: Option<(i64, String)> = tx
        .query_row(
            "SELECT id, payload_json FROM daily_video_publish_jobs
             WHERE platform='x' AND json_extract(payload_json, '$.delete_request_key')=?1
             ORDER BY id DESC LIMIT 1",
            [&request_key],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()?;
    if let Some((existing, existing_payload_raw)) = existing_row {
        let existing_payload: Value = serde_json::from_str(&existing_payload_raw).unwrap_or_else(|_| json!({}));
        let mut existing_ids = existing_payload["cleanup_posts"]["targets"]
            .as_array()
            .map(|rows| rows.iter().filter_map(|t| t["post_id"].as_str().map(str::to_string)).collect::<Vec<_>>())
            .unwrap_or_default();
        let mut requested_ids = cleanup.targets.iter().map(|t| t.post_id.clone()).collect::<Vec<_>>();
        existing_ids.sort();
        requested_ids.sort();
        if existing_ids != requested_ids {
            return Err(invalid(
                StatusCode::CONFLICT,
                &format!("idempotency_key {request_key} 已绑定另一组 X 删除目标（原任务 #{existing}），禁止换内容复用"),
            ));
        }
        tx.commit()?;
        let job = load_job_by_id(&c, existing)?;
        let jobs = list_recent_jobs(&c, 50)?;
        return Ok(Json(json!({
            "created_id": existing,
            "deduplicated": true,
            "idempotency_key": request_key,
            "job": job,
            "jobs": jobs,
        })));
    }

    let active: i64 = tx.query_row(
        "SELECT COUNT(*) FROM daily_video_publish_jobs
         WHERE platform='x' AND state IN ('queued','claimed','running')",
        [],
        |r| r.get(0),
    )?;
    if active > 0 {
        return Err(invalid(
            StatusCode::CONFLICT,
            "x 已有在途发布/清理任务，请等待完成或取消后再派发删除",
        ));
    }
    check_x_delete_target_conflicts(&tx, &cleanup.targets)?;

    let mut cleanup_payload = x_delete_cleanup_payload(&cleanup);
    cleanup_payload["request_key"] = json!(request_key);
    let payload = json!({
        "mode": "delete_posts",
        "video": "",
        "auto_submit": true,
        "delete_request_key": request_key,
        "cleanup_posts": cleanup_payload,
    });
    let count = cleanup.targets.len();
    let init_progress = serde_json::to_string(&json!([{
        "at": at,
        "step": "queued",
        "message": format!("X 自有帖删除/清理（{count} 帖，{request_key}）已入队，等待受管 Chrome 扩展领取")
    }]))?;
    tx.execute(
        "INSERT INTO daily_video_publish_jobs(
            day, platform, state, auto_submit, delivery_dir, payload_json, schedule,
            created_at, updated_at, progress_json
         ) VALUES(?1, 'x', 'queued', 1, '', ?2, NULL, ?3, ?3, ?4)",
        params![day_tag, payload.to_string(), at, init_progress],
    )?;
    let job_id = tx.last_insert_rowid();
    insert_delete_targets_from_payload(&tx, job_id, &payload, &at)?;
    tx.commit()?;

    let job = load_job_by_id(&c, job_id)?;
    let jobs = list_recent_jobs(&c, 50)?;
    let now = Utc::now();
    let browser = publisher_browser_state(&c, app.host_control.as_deref(), now)?;
    let queue = publisher_queue_state(&c, now)?;
    Ok(Json(json!({
        "created_id": job_id,
        "deduplicated": false,
        "idempotency_key": request_key,
        "job": job,
        "jobs": jobs,
        "browser": browser,
        "queue": queue,
    })))
}

pub async fn publisher_get_job(
    State(app): State<Arc<App>>,
    Path(id): Path<i64>,
    h: HeaderMap,
) -> ApiResult<Json<Value>> {
    same_host(&app, &h)?;
    let c = connection_read(&app.db)?;
    let Some(job) = load_job_by_id(&c, id)? else {
        return Err(invalid(StatusCode::NOT_FOUND, "未找到对应的发布任务"));
    };
    Ok(Json(json!({"job": job})))
}

pub async fn publisher_reconcile_job(
    State(app): State<Arc<App>>,
    Path(id): Path<i64>,
    h: HeaderMap,
    Json(v): Json<Value>,
) -> ApiResult<Json<Value>> {
    same_host(&app, &h)?;
    let seg_idx = if v["delete_target_index"].as_i64().is_some() {
        v["segment_index"].as_i64().unwrap_or(0)
    } else {
        v["segment_index"]
            .as_i64()
            .ok_or_else(|| invalid(StatusCode::BAD_REQUEST, "缺少 segment_index（0=主帖，>=1=reply_chain 分段）"))?
    };
    let resolution = v["resolution"].as_str().unwrap_or("").trim();
    if !matches!(
        resolution,
        "confirmed_published" | "confirmed_not_posted" | "confirmed_deleted" | "confirmed_not_deleted"
    ) {
        return Err(invalid(
            StatusCode::BAD_REQUEST,
            "resolution 仅支持 confirmed_published / confirmed_not_posted / confirmed_deleted / confirmed_not_deleted",
        ));
    }
    let at = Utc::now().to_rfc3339();
    let mut c = connection(&app.db)?;
    let tx = c.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let job_row: Option<(String, String, Option<String>, String, String, String)> = tx
        .query_row(
            "SELECT state, progress_json, published_url, payload_json, day, platform FROM daily_video_publish_jobs WHERE id=?1",
            [id],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?, r.get(5)?)),
        )
        .optional()?;
    let Some((job_state, prog_raw, existing_root_url, job_payload_raw, job_day, job_platform)) = job_row else {
        return Err(invalid(StatusCode::NOT_FOUND, "未找到对应的发布任务"));
    };
    if matches!(job_state.as_str(), "queued" | "claimed" | "running") {
        return Err(invalid(StatusCode::CONFLICT, "任务仍在执行或排队中，请等待结束或取消后再对账"));
    }

    let mut progress: Vec<Value> = serde_json::from_str(&prog_raw).unwrap_or_default();

    if job_platform != "x"
        && seg_idx == 0
        && v["delete_target_index"].as_i64().is_none()
        && resolution == "confirmed_published"
    {
        let raw_url = v["published_url"].as_str().unwrap_or("").trim();
        let canonical_url = validate_platform_published_url(&job_platform, raw_url)
            .map_err(|msg| invalid(StatusCode::BAD_REQUEST, &msg))?;
        if let Some(old_url) = existing_root_url.as_deref() {
            if old_url != canonical_url {
                return Err(invalid(
                    StatusCode::CONFLICT,
                    "该任务已有不同的 published_url，不能覆盖",
                ));
            }
        }
        if job_state != "published" {
            progress.push(json!({"at": at, "step": "reconciled", "message": format!("已人工确认 {job_platform} 发布并回填公开 URL：{canonical_url}")}));
            tx.execute(
                "UPDATE daily_video_publish_jobs
                 SET state='published', published_url=?2, error=NULL, finished_at=coalesce(finished_at,?3),
                     updated_at=?3, progress_json=?4
                 WHERE id=?1",
                params![id, canonical_url, at, serde_json::to_string(&progress)?],
            )?;
        }
        let payload: Value = serde_json::from_str(&job_payload_raw).unwrap_or_else(|_| json!({}));
        crate::website_blog::ensure_daily_video_sync_tx(
            &tx,
            &job_day,
            &job_platform,
            id,
            &canonical_url,
            &payload,
        )?;
        tx.commit()?;
        let job = load_job_by_id(&c, id)?;
        return Ok(Json(json!({"ok": true, "job": job})));
    }

    if let Some(delete_idx) = v["delete_target_index"].as_i64() {
        if !matches!(resolution, "confirmed_deleted" | "confirmed_not_deleted") {
            return Err(invalid(
                StatusCode::BAD_REQUEST,
                "删除目标对账 resolution 仅支持 confirmed_deleted 或 confirmed_not_deleted",
            ));
        }
        let intent_id_req = v["intent_id"].as_str().unwrap_or("").trim();
        if intent_id_req.is_empty() {
            return Err(invalid(StatusCode::BAD_REQUEST, "对账删除目标必须提供原 intent_id"));
        }
        let target: Option<(String, String, String)> = tx
            .query_row(
                "SELECT intent_id, post_id, state
                 FROM daily_video_publish_x_delete_targets
                 WHERE job_id=?1 AND target_index=?2",
                params![id, delete_idx],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .optional()?;
        let Some((stored_intent_id, post_id, target_state)) = target else {
            return Err(invalid(StatusCode::NOT_FOUND, "未找到对应的 X 删除目标"));
        };
        if stored_intent_id != intent_id_req {
            return Err(invalid(
                StatusCode::CONFLICT,
                &format!("intent_id 不匹配：期望 {stored_intent_id}，收到 {intent_id_req}"),
            ));
        }
        if !matches!(target_state.as_str(), "intent_recorded" | "unknown") {
            return Err(invalid(
                StatusCode::CONFLICT,
                &format!("删除目标当前状态为 {target_state}，仅 intent_recorded/unknown 可对账"),
            ));
        }
        let note = v["note"].as_str().unwrap_or("").trim();
        if resolution == "confirmed_deleted" {
            if !x_delete_public_gone_evidence(&v) {
                return Err(invalid(
                    StatusCode::UNPROCESSABLE_ENTITY,
                    "confirmed_deleted 必须提供公开 oembed 404 证据（public_readback.http_status/status=404）",
                ));
            }
            let receipt = json!({
                "reconciled": true,
                "resolution": "confirmed_deleted",
                "previous_state": target_state,
                "intent_id": stored_intent_id,
                "at": at,
                "note": note,
                "public_readback": v.get("public_readback").cloned().unwrap_or(Value::Null),
                "detail": v.get("receipt").cloned().unwrap_or(Value::Null),
            });
            tx.execute(
                "UPDATE daily_video_publish_x_delete_targets
                 SET state='deleted', stop_kind=NULL, deleted_at=coalesce(deleted_at, ?3),
                     public_readback_json=coalesce(?4, public_readback_json), receipt_json=?5,
                     error=NULL, updated_at=?3
                 WHERE job_id=?1 AND target_index=?2",
                params![
                    id,
                    delete_idx,
                    at,
                    v.get("public_readback").map(|r| r.to_string()),
                    receipt.to_string(),
                ],
            )?;
            progress.push(json!({"at": at, "step": "reconciled", "message": format!("已对账确认 X 帖 {post_id}（{stored_intent_id}）删除成功并具备公开 404 证据")}));
        } else {
            if note.is_empty() {
                return Err(invalid(StatusCode::BAD_REQUEST, "confirmed_not_deleted 必须提供核查说明 note"));
            }
            let receipt = json!({
                "reconciled": true,
                "resolution": "confirmed_not_deleted",
                "previous_state": target_state,
                "intent_id": stored_intent_id,
                "at": at,
                "note": note,
                "detail": v.get("receipt").cloned().unwrap_or(Value::Null),
            });
            tx.execute(
                "UPDATE daily_video_publish_x_delete_targets
                 SET state='pending', stop_kind=NULL, intent_at=NULL, deleted_at=NULL,
                     receipt_json=?3, error=NULL, updated_at=?4
                 WHERE job_id=?1 AND target_index=?2",
                params![id, delete_idx, receipt.to_string(), at],
            )?;
            progress.push(json!({"at": at, "step": "reconciled", "message": format!("已对账确认 X 帖 {post_id}（{stored_intent_id}）未删除，目标复位 pending：{note}")}));
        }

        let unresolved_reply: i64 = tx.query_row(
            "SELECT COUNT(*) FROM daily_video_publish_x_reply_segments
             WHERE job_id=?1 AND state IN ('intent_recorded','unknown')",
            [id],
            |r| r.get(0),
        )?;
        let unresolved_delete = unresolved_x_delete_count(&tx, id)?;
        let unfinished_reply: i64 = tx.query_row(
            "SELECT COUNT(*) FROM daily_video_publish_x_reply_segments
             WHERE job_id=?1 AND state != 'published'",
            [id],
            |r| r.get(0),
        )?;
        let unfinished_delete: i64 = tx.query_row(
            "SELECT COUNT(*) FROM daily_video_publish_x_delete_targets
             WHERE job_id=?1 AND state <> 'deleted'",
            [id],
            |r| r.get(0),
        )?;
        let payload: Value = serde_json::from_str(&job_payload_raw).unwrap_or_else(|_| json!({}));
        let delete_only = payload["mode"].as_str() == Some("delete_posts");
        let next_job_state = if unresolved_reply + unresolved_delete > 0 {
            "awaiting_reconciliation"
        } else if unfinished_reply + unfinished_delete == 0 {
            if delete_only { "completed" } else { "published" }
        } else {
            "failed"
        };
        tx.execute(
            "UPDATE daily_video_publish_jobs
             SET state=?2, error=NULL, updated_at=?3, progress_json=?4
             WHERE id=?1",
            params![id, next_job_state, at, serde_json::to_string(&progress)?],
        )?;
        if next_job_state == "published" {
            if let Some(url) = existing_root_url.as_deref() {
                crate::website_blog::ensure_daily_video_sync_tx(
                    &tx,
                    &job_day,
                    &job_platform,
                    id,
                    url,
                    &payload,
                )?;
            }
        }
        tx.commit()?;
        let job = load_job_by_id(&c, id)?;
        return Ok(Json(json!({"ok": true, "job": job})));
    }
    if seg_idx == 0 {
        if !matches!(resolution, "confirmed_published" | "confirmed_not_posted") {
            return Err(invalid(StatusCode::BAD_REQUEST, "主帖/分段对账不能使用删除 resolution"));
        }
        if resolution == "confirmed_published" {
            let raw_url = v["published_url"].as_str().unwrap_or("").trim();
            let (_pid, canonical_url) = parse_x_status_id(raw_url)
                .ok_or_else(|| invalid(StatusCode::BAD_REQUEST, "confirmed_published 必须提供有效的 X status URL"))?;
            progress.push(json!({"at": at, "step": "reconciled", "message": format!("已对账确认主帖 URL：{canonical_url}")}));
            let unresolved: i64 = tx.query_row(
                "SELECT COUNT(*) FROM daily_video_publish_x_reply_segments
                 WHERE job_id=?1 AND state IN ('intent_recorded','unknown')",
                [id],
                |r| r.get(0),
            )?;
            let next_job_state = if unresolved > 0 { "awaiting_reconciliation" } else { "failed" };
            tx.execute(
                "UPDATE daily_video_publish_jobs
                 SET state=?2, published_url=?3, error=NULL, updated_at=?4, progress_json=?5
                 WHERE id=?1",
                params![id, next_job_state, canonical_url, at, serde_json::to_string(&progress)?],
            )?;
        } else {
            let note = v["note"].as_str().unwrap_or("").trim();
            if note.is_empty() {
                return Err(invalid(StatusCode::BAD_REQUEST, "confirmed_not_posted 必须提供核查说明 note"));
            }
            if existing_root_url.is_some() {
                return Err(invalid(StatusCode::CONFLICT, "主帖已有已确认 published_url，不能改为未发布"));
            }
            progress.push(json!({"at": at, "step": "reconciled", "message": format!("已对账确认主帖未发布：{note}")}));
            tx.execute(
                "UPDATE daily_video_publish_jobs
                 SET state='failed', error=NULL, updated_at=?2, progress_json=?3
                 WHERE id=?1",
                params![id, at, serde_json::to_string(&progress)?],
            )?;
        }
    } else {
        let intent_id_req = v["intent_id"].as_str().unwrap_or("").trim();
        if intent_id_req.is_empty() {
            return Err(invalid(StatusCode::BAD_REQUEST, "对账分段必须提供原 intent_id"));
        }
        let seg: Option<(String, i64, String, Option<String>, Option<String>)> = tx
            .query_row(
                "SELECT intent_id, thread_segment, state, published_url, post_id
                 FROM daily_video_publish_x_reply_segments
                 WHERE job_id=?1 AND segment_index=?2",
                params![id, seg_idx],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?)),
            )
            .optional()?;
        let Some((stored_intent_id, thread_seg, seg_state, prev_published_url, prev_post_id)) = seg else {
            return Err(invalid(StatusCode::NOT_FOUND, "未找到对应的 reply_chain 分段"));
        };
        if stored_intent_id != intent_id_req {
            return Err(invalid(
                StatusCode::CONFLICT,
                &format!("intent_id 不匹配：期望 {stored_intent_id}，收到 {intent_id_req}"),
            ));
        }
        if seg_state == "published" && resolution == "confirmed_published" {
            return Err(invalid(StatusCode::CONFLICT, "该分段已确认发布，无需重复对账"));
        }
        if resolution == "confirmed_published" {
            let raw_url = v["published_url"].as_str().unwrap_or("").trim();
            let in_reply_to_hint = v["in_reply_to_status_id"]
                .as_str()
                .or_else(|| v["receipt"]["in_reply_to_status_id"].as_str());
            let (pid, canonical_url) =
                validate_x_reply_published_url(&tx, id, seg_idx, raw_url, in_reply_to_hint)
                    .map_err(|(code, msg)| invalid(code, &msg))?;
            let receipt = json!({
                "reconciled": true,
                "resolution": "confirmed_published",
                "intent_id": stored_intent_id,
                "at": at,
                "note": v["note"].as_str().unwrap_or("").trim(),
                "detail": v.get("receipt").cloned().unwrap_or(Value::Null),
            });
            tx.execute(
                "UPDATE daily_video_publish_x_reply_segments
                 SET state='published', stop_kind=NULL, published_url=?3, post_id=?4,
                     receipt_json=?5, error=NULL, updated_at=?6
                 WHERE job_id=?1 AND segment_index=?2",
                params![id, seg_idx, canonical_url, pid, receipt.to_string(), at],
            )?;
            progress.push(json!({"at": at, "step": "reconciled", "message": format!("已对账确认第 {thread_seg} 段（{stored_intent_id}）发布成功：{canonical_url}")}));
        } else {
            let note = v["note"].as_str().unwrap_or("").trim();
            if note.is_empty() {
                return Err(invalid(StatusCode::BAD_REQUEST, "confirmed_not_posted 必须提供核查说明 note"));
            }
            let receipt = json!({
                "reconciled": true,
                "resolution": "confirmed_not_posted",
                "previous_state": seg_state,
                "previous_published_url": prev_published_url,
                "previous_post_id": prev_post_id,
                "intent_id": stored_intent_id,
                "at": at,
                "note": note,
                "detail": v.get("receipt").cloned().unwrap_or(Value::Null),
            });
            tx.execute(
                "UPDATE daily_video_publish_x_reply_segments
                 SET state='pending', stop_kind=NULL, intent_at=NULL,
                     published_url=NULL, post_id=NULL,
                     receipt_json=?3, error=NULL, updated_at=?4
                 WHERE job_id=?1 AND segment_index=?2",
                params![id, seg_idx, receipt.to_string(), at],
            )?;
            let action_label = if seg_state == "published" {
                "误判 published 已复位为 pending"
            } else {
                "未发布"
            };
            progress.push(json!({"at": at, "step": "reconciled", "message": format!("已对账确认第 {thread_seg} 段（{stored_intent_id}）{action_label}：{note}")}));
        }

        let unresolved_unknown: i64 = tx.query_row(
            "SELECT COUNT(*) FROM daily_video_publish_x_reply_segments
             WHERE job_id=?1 AND state IN ('intent_recorded','unknown')",
            [id],
            |r| r.get(0),
        )?;
        let pending_or_failed: i64 = tx.query_row(
            "SELECT COUNT(*) FROM daily_video_publish_x_reply_segments
             WHERE job_id=?1 AND state != 'published'",
            [id],
            |r| r.get(0),
        )?;
        let last_seg_url: Option<String> = tx
            .query_row(
                "SELECT published_url FROM daily_video_publish_x_reply_segments
                 WHERE job_id=?1 AND state='published' ORDER BY segment_index DESC LIMIT 1",
                [id],
                |r| r.get(0),
            )
            .optional()?
            .flatten();
        let next_job_state = if unresolved_unknown > 0 {
            "awaiting_reconciliation"
        } else if pending_or_failed == 0 {
            "published"
        } else {
            "failed"
        };
        let next_url = existing_root_url.clone().or(last_seg_url);
        tx.execute(
            "UPDATE daily_video_publish_jobs
             SET state=?2, published_url=coalesce(?3, published_url), error=NULL,
                 updated_at=?4, progress_json=?5
             WHERE id=?1",
            params![id, next_job_state, next_url.clone(), at, serde_json::to_string(&progress)?],
        )?;
        if next_job_state == "published" {
            if let Some(url) = next_url.as_deref() {
                let payload: Value =
                    serde_json::from_str(&job_payload_raw).unwrap_or_else(|_| json!({}));
                crate::website_blog::ensure_daily_video_sync_tx(
                    &tx,
                    &job_day,
                    &job_platform,
                    id,
                    url,
                    &payload,
                )?;
            }
        }
    }

    tx.commit()?;
    let job = load_job_by_id(&c, id)?;
    Ok(Json(json!({"ok": true, "job": job})))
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
    tx.execute(
        "UPDATE daily_video_publish_x_reply_segments
         SET state='unknown',
             stop_kind=coalesce(stop_kind, 'manual_review'),
             error=coalesce(error, '任务在提交后被取消，分段结果未知，需先对账原 intent'),
             updated_at=?2
         WHERE job_id=?1 AND state='intent_recorded'",
        params![id, at],
    )?;
    tx.execute(
        "UPDATE daily_video_publish_x_delete_targets
         SET state='unknown',
             stop_kind=coalesce(stop_kind, 'manual_review'),
             error=coalesce(error, '任务在删除确认后被取消，删除结果未知，需先对账原 intent'),
             updated_at=?2
         WHERE job_id=?1 AND state='intent_recorded'",
        params![id, at],
    )?;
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
    let row: Option<(String, String, String, i64, String, String, Option<String>, String)> = tx
        .query_row(
            "SELECT state, day, platform, auto_submit, delivery_dir, payload_json, schedule, progress_json
             FROM daily_video_publish_jobs
             WHERE id=?1",
            [id],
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
    let Some((state, day, platform, auto_submit, delivery_dir, payload_json, schedule, prog_raw)) = row else {
        return Err(invalid(StatusCode::NOT_FOUND, "未找到对应的发布任务"));
    };
    if state == "awaiting_reconciliation" {
        return Err(invalid(
            StatusCode::CONFLICT,
            "任务处于待对账状态（awaiting_reconciliation），禁止重复提交；请先调用 /api/publisher/jobs/:id/reconcile 对账原 intent",
        ));
    }
    if !matches!(state.as_str(), "failed" | "canceled" | "awaiting_manual") {
        return Err(invalid(
            StatusCode::CONFLICT,
            "仅失败、已取消或待人工确认的任务支持重新入队",
        ));
    }
    let total_segs: i64 = tx.query_row(
        "SELECT COUNT(*) FROM daily_video_publish_x_reply_segments WHERE job_id=?1",
        [id],
        |r| r.get(0),
    )?;
    if total_segs > 0 {
        let unresolved_unknown: i64 = tx.query_row(
            "SELECT COUNT(*) FROM daily_video_publish_x_reply_segments
             WHERE job_id=?1 AND state IN ('intent_recorded','unknown')",
            [id],
            |r| r.get(0),
        )?;
        if unresolved_unknown > 0 {
            return Err(invalid(
                StatusCode::CONFLICT,
                "存在结果未知的分段 intent，禁止重复提交；请先调用 /api/publisher/jobs/:id/reconcile 对账原 intent",
            ));
        }
        let remaining: i64 = tx.query_row(
            "SELECT COUNT(*) FROM daily_video_publish_x_reply_segments
             WHERE job_id=?1 AND state != 'published'",
            [id],
            |r| r.get(0),
        )?;
        if remaining == 0 {
            return Err(invalid(StatusCode::CONFLICT, "所有 reply_chain 分段均已发布，无需重试"));
        }
    }
    let total_delete_targets: i64 = tx.query_row(
        "SELECT COUNT(*) FROM daily_video_publish_x_delete_targets WHERE job_id=?1",
        [id],
        |r| r.get(0),
    )?;
    if total_delete_targets > 0 {
        let unresolved_delete = unresolved_x_delete_count(&tx, id)?;
        if unresolved_delete > 0 {
            return Err(invalid(
                StatusCode::CONFLICT,
                "存在结果未知的删除 intent，禁止重复删除；请先调用 /api/publisher/jobs/:id/reconcile 对账原 intent",
            ));
        }
        let remaining_delete: i64 = tx.query_row(
            "SELECT COUNT(*) FROM daily_video_publish_x_delete_targets
             WHERE job_id=?1 AND state <> 'deleted'",
            [id],
            |r| r.get(0),
        )?;
        if remaining_delete == 0 && total_segs == 0 {
            return Err(invalid(StatusCode::CONFLICT, "所有 X 删除目标均已完成，无需重试"));
        }
    }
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
    if total_segs > 0 || total_delete_targets > 0 {
        let mut progress: Vec<Value> = serde_json::from_str(&prog_raw).unwrap_or_default();
        progress.push(json!({"at": at, "step": "queued", "message": format!("原任务 #{id} 重新入队续跑未完成分段/删除目标，已完成分段与已删除目标将自动跳过")}));
        tx.execute(
            "UPDATE daily_video_publish_jobs
             SET state='queued', lease=NULL, finished_at=NULL, error=NULL, updated_at=?2, progress_json=?3
             WHERE id=?1",
            params![id, at, serde_json::to_string(&progress)?],
        )?;
        tx.commit()?;
        let jobs = list_recent_jobs(&c, 50)?;
        return Ok(Json(json!({"retried_from": id, "new_id": id, "resumed": true, "jobs": jobs})));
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

    fn write_daily_publish_fixture(media_root: &FsPath, day: &str) -> PathBuf {
        let delivery = media_root.join(format!("{day}-daily/daily-v1/delivery"));
        fs::create_dir_all(delivery.join("YouTube-繁中")).unwrap();
        fs::write(
            delivery.join(format!("{day}-yangmao-zh-CN.mp4")),
            b"cn-video",
        )
        .unwrap();
        fs::write(delivery.join(format!("{day}-yangmao-X.mp4")), b"x-video").unwrap();
        fs::write(
            delivery.join(format!("YouTube-繁中/{day}-yangmao-zh-Hant.mp4")),
            b"yt-video",
        )
        .unwrap();
        fs::write(
            delivery.join(format!("YouTube-繁中/{day}-yangmao-zh-Hant.srt")),
            "1\n00:00:00,000 --> 00:00:01,000\n测试\n",
        )
        .unwrap();
        fs::write(delivery.join("cover-16x9.png"), fake_png_bytes(1920, 1080)).unwrap();
        fs::write(delivery.join("cover-4x3.png"), fake_png_bytes(1440, 1080)).unwrap();
        fs::write(delivery.join("cover-3x4.png"), fake_png_bytes(1080, 1440)).unwrap();
        fs::write(
            delivery.join("YouTube-繁中/封面-YouTube.jpg"),
            fake_png_bytes(1920, 1080),
        )
        .unwrap();
        let manifest = json!({
            "version": 1,
            "day": day,
            "revision": "daily-v1",
            "name": format!("羊毛团日报 {day} (daily-v1)"),
            "video": format!("{day}-yangmao-zh-CN.mp4"),
            "title_en": "Daily video English regression title",
            "covers": {
                "16x9": "cover-16x9.png",
                "4x3": "cover-4x3.png",
                "3x4": "cover-3x4.png",
                "bili-16x9": "cover-16x9.png",
                "youtube": "YouTube-繁中/封面-YouTube.jpg"
            },
            "platforms": {
                "bilibili": {
                    "title": "测试中文标题：四平台闭环",
                    "desc": "测试中文简介",
                    "tags": ["羊毛团日报", "AI"],
                    "category": "人工智能",
                    "topics": [],
                    "copyright": "original",
                    "creation_statement": "none",
                    "collection": "",
                    "covers": ["4x3", "bili-16x9"]
                },
                "channels": {
                    "shortTitle": "四平台闭环",
                    "body": "测试视频号正文",
                    "topics": ["AI", "羊毛团日报"],
                    "original": true,
                    "collection": "",
                    "covers": ["3x4", "4x3"]
                },
                "youtube": {
                    "title": "測試繁體標題：四平台閉環",
                    "desc": "測試繁體簡介",
                    "tags": ["AI", "羊毛團日報"],
                    "video": format!("YouTube-繁中/{day}-yangmao-zh-Hant.mp4"),
                    "subtitle": format!("YouTube-繁中/{day}-yangmao-zh-Hant.srt"),
                    "covers": ["youtube"],
                    "made_for_kids": false,
                    "visibility": "public",
                    "playlist": ""
                },
                "x": {
                    "video": format!("{day}-yangmao-X.mp4"),
                    "text": "测试 X 首行标题\n\nX 正文",
                    "title_en": "Daily video English regression title"
                }
            }
        });
        fs::write(
            delivery.join("publish.json"),
            serde_json::to_string_pretty(&manifest).unwrap(),
        )
        .unwrap();
        delivery
    }

    fn job_id_for(c: &Connection, day: &str, platform: &str) -> i64 {
        c.query_row(
            "SELECT id FROM daily_video_publish_jobs WHERE day=?1 AND platform=?2",
            params![day, platform],
            |r| r.get(0),
        )
        .unwrap()
    }

    #[tokio::test]
    async fn daily_delivery_scan_creates_four_platform_jobs_once_and_emits_event() {
        let app = fixture_app("delivery-auto-register");
        let day = "2027-01-02";
        let media_root = app.docs.join("media-root");
        let delivery = write_daily_publish_fixture(&media_root, day);
        let registration_pinned = "📌 本期羊毛团日报时间轴（点时间直接跳）：\n00:00 今日重点速览\n00:43 主线一";
        fs::write(delivery.join(BILI_PINNED_COMMENT_FILE), registration_pinned).unwrap();

        let first = scan_media_root_delivery(&app.db, &media_root, day)
            .unwrap()
            .unwrap();
        assert_eq!(first["created_count"], 4);
        assert_eq!(first["event_emitted"], true);
        assert_eq!(first["created_platforms"].as_array().unwrap().len(), 4);
        let jobs = first["jobs"].as_array().unwrap();
        assert_eq!(jobs.iter().filter(|j| j["day"] == day).count(), 4);
        for (platform, auto) in [
            ("bilibili", false),
            ("channels", false),
            ("youtube", true),
            ("x", true),
        ] {
            let job = jobs.iter().find(|j| j["platform"] == platform).unwrap();
            assert_eq!(job["state"], "queued");
            assert_eq!(job["auto_submit"], auto);
            assert_eq!(
                job["payload"]["daily_video"]["title_zh"],
                "测试中文标题：四平台闭环"
            );
            assert_eq!(
                job["payload"]["daily_video"]["title_en"],
                "Daily video English regression title"
            );
        }

        let c = connection_read(&app.db).unwrap();
        let stored_bili_payload: String = c
            .query_row(
                "SELECT payload_json FROM daily_video_publish_jobs WHERE day=?1 AND platform='bilibili'",
                [day],
                |r| r.get(0),
            )
            .unwrap();
        let stored_bili_payload: Value = serde_json::from_str(&stored_bili_payload).unwrap();
        assert_eq!(stored_bili_payload["pinned_comment"], registration_pinned);
        let event_count: i64 = c.query_row(
            "SELECT COUNT(*) FROM workbench_events WHERE event_type='video.delivery_ready' AND day=?1",
            [day],
            |r| r.get(0),
        ).unwrap();
        assert_eq!(event_count, 1);
        let stable_events: i64 = c
            .query_row(
                "SELECT COUNT(*) FROM workbench_events WHERE event_id=?1",
                [format!("video.delivery_ready:{day}")],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(stable_events, 1);
        drop(c);

        let second = scan_media_root_delivery(&app.db, &media_root, day)
            .unwrap()
            .unwrap();
        assert_eq!(second["created_count"], 0);
        assert_eq!(second["deduplicated"], true);
        assert_eq!(second["event_emitted"], false);
        assert_eq!(second["existing_platforms"].as_array().unwrap().len(), 4);

        let Json(endpoint) = deliver_daily_video(
            State(app.clone()),
            host_headers(),
            Json(json!({"day": day, "delivery_dir": delivery.to_string_lossy()})),
        )
        .await
        .unwrap();
        assert_eq!(endpoint["created_count"], 0);
        assert_eq!(endpoint["deduplicated"], true);
        let c = connection_read(&app.db).unwrap();
        let job_count: i64 = c
            .query_row(
                "SELECT COUNT(*) FROM daily_video_publish_jobs WHERE day=?1",
                [day],
                |r| r.get(0),
            )
            .unwrap();
        let event_count: i64 = c.query_row(
            "SELECT COUNT(*) FROM workbench_events WHERE event_type='video.delivery_ready' AND day=?1",
            [day],
            |r| r.get(0),
        ).unwrap();
        assert_eq!(job_count, 4);
        assert_eq!(event_count, 1);
    }

    #[tokio::test]
    async fn published_daily_video_derives_website_sync_once_and_supplements_platform_links() {
        let app = fixture_app("published-derives-videos-ledger");
        let day = "2027-01-03";
        let media_root = app.docs.join("media-root");
        write_daily_publish_fixture(&media_root, day);
        scan_media_root_delivery(&app.db, &media_root, day)
            .unwrap()
            .unwrap();

        let x_url = "https://x.com/ymtuanlive/status/2137000000000000001";
        let bili_url = "https://www.bilibili.com/video/BV1test12345/";
        let (x_id, bili_id) = {
            let c = connection_read(&app.db).unwrap();
            (job_id_for(&c, day, "x"), job_id_for(&c, day, "bilibili"))
        };
        {
            let c = connection(&app.db).unwrap();
            c.execute(
                "UPDATE daily_video_publish_jobs SET state='claimed',lease='lease-x-test',claimed_at=?2,updated_at=?2 WHERE id=?1",
                params![x_id, Utc::now().to_rfc3339()],
            ).unwrap();
        }
        let Json(finished) = transport(
            State(app.clone()),
            host_headers(),
            Json(json!({"action":"finish","id":x_id,"lease":"lease-x-test","state":"published","published_url":x_url})),
        ).await.unwrap();
        assert_eq!(finished["state"], "published");

        {
            let c = connection_read(&app.db).unwrap();
            let sync_count: i64 = c
                .query_row(
                    "SELECT COUNT(*) FROM website_daily_video_syncs WHERE day=?1",
                    [day],
                    |r| r.get(0),
                )
                .unwrap();
            let platform_count: i64 = c
                .query_row(
                    "SELECT COUNT(*) FROM website_daily_video_sync_platforms WHERE day=?1",
                    [day],
                    |r| r.get(0),
                )
                .unwrap();
            let role_count: i64 = c.query_row(
                "SELECT COUNT(*) FROM role_work WHERE day=?1 AND request_key=?2 AND kind='website_sync'",
                params![day, format!("website:video-sync:{day}")],
                |r| r.get(0),
            ).unwrap();
            let website_event_count: i64 = c.query_row(
                "SELECT COUNT(*) FROM workbench_events WHERE event_type='website.sync_required' AND day=?1",
                [day],
                |r| r.get(0),
            ).unwrap();
            assert_eq!(
                (sync_count, platform_count, role_count, website_event_count),
                (1, 1, 1, 1)
            );
            let brief: String = c
                .query_row(
                    "SELECT brief FROM role_work WHERE day=?1 AND request_key=?2",
                    params![day, format!("website:video-sync:{day}")],
                    |r| r.get(0),
                )
                .unwrap();
            assert!(brief.contains("src/data/published-videos.ts"));
            assert!(brief.contains(x_url));
            assert!(brief.contains("测试中文标题：四平台闭环"));
            assert!(brief.contains("Daily video English regression title"));
        }

        {
            let c = connection(&app.db).unwrap();
            c.execute(
                "UPDATE daily_video_publish_jobs SET state='awaiting_manual',updated_at=?2 WHERE id=?1",
                params![bili_id, Utc::now().to_rfc3339()],
            ).unwrap();
        }
        for _ in 0..2 {
            let Json(reconciled) = publisher_reconcile_job(
                State(app.clone()),
                Path(bili_id),
                host_headers(),
                Json(json!({"segment_index":0,"resolution":"confirmed_published","published_url":bili_url,"note":"人工核对已投稿"})),
            ).await.unwrap();
            assert_eq!(reconciled["job"]["state"], "published");
            assert_eq!(reconciled["job"]["published_url"], bili_url);
        }

        let c = connection_read(&app.db).unwrap();
        let sync_count: i64 = c
            .query_row(
                "SELECT COUNT(*) FROM website_daily_video_syncs WHERE day=?1",
                [day],
                |r| r.get(0),
            )
            .unwrap();
        let platform_count: i64 = c
            .query_row(
                "SELECT COUNT(*) FROM website_daily_video_sync_platforms WHERE day=?1",
                [day],
                |r| r.get(0),
            )
            .unwrap();
        let distinct_platforms: i64 = c.query_row("SELECT COUNT(DISTINCT platform) FROM website_daily_video_sync_platforms WHERE day=?1", [day], |r| r.get(0)).unwrap();
        let role_count: i64 = c.query_row(
            "SELECT COUNT(*) FROM role_work WHERE day=?1 AND request_key=?2 AND kind='website_sync'",
            params![day, format!("website:video-sync:{day}")],
            |r| r.get(0),
        ).unwrap();
        let website_event_count: i64 = c.query_row(
            "SELECT COUNT(*) FROM workbench_events WHERE event_type='website.sync_required' AND day=?1",
            [day],
            |r| r.get(0),
        ).unwrap();
        assert_eq!(
            (
                sync_count,
                platform_count,
                distinct_platforms,
                role_count,
                website_event_count
            ),
            (1, 2, 2, 1, 1)
        );
        let brief: String = c
            .query_row(
                "SELECT brief FROM role_work WHERE day=?1 AND request_key=?2",
                params![day, format!("website:video-sync:{day}")],
                |r| r.get(0),
            )
            .unwrap();
        assert!(brief.contains(x_url));
        assert!(brief.contains(bili_url));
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
    fn recent_dirs_use_daily_label_when_path_has_business_day() {
        let windows_dir: String = "G:/Yangmao-Media/video/2026-12-25/delivery"
            .chars()
            .map(|ch| if ch == '/' { char::from(92) } else { ch })
            .collect();
        assert_eq!(
            business_day_from_dir("G:/Yangmao-Media/video/2026-12-26-daily/daily-v1/fixed/cut02/daily-v1/delivery"),
            Some("2026-12-26".to_string())
        );
        assert_eq!(
            business_day_from_dir(&windows_dir),
            Some("2026-12-25".to_string())
        );
        assert_eq!(business_day_from_dir("G:/video/2026-99-99-daily/delivery"), None);

        let base = std::env::temp_dir().join(format!(
            "ym-recent-dirs-{}-{}",
            std::process::id(),
            Utc::now().timestamp_nanos_opt().unwrap_or(0)
        ));
        let daily = base.join("video/2026-12-25-daily/daily-v1/fixed/cut03/daily-v1/delivery");
        let plain = base.join("plain/delivery");
        fs::create_dir_all(&daily).unwrap();
        fs::create_dir_all(&plain).unwrap();
        let daily_dir = daily.to_string_lossy().replace(char::from(92), "/");
        let plain_dir = plain.to_string_lossy().replace(char::from(92), "/");

        let mut c = Connection::open_in_memory().unwrap();
        schema(&c).unwrap();
        record_recent_dir(&mut c, &daily_dir, "delivery").unwrap();
        record_recent_dir(&mut c, &plain_dir, "delivery").unwrap();
        let rows = list_recent_dirs(&c).unwrap();
        let daily_row = rows.iter().find(|r| r["dir"] == daily_dir).unwrap();
        let plain_row = rows.iter().find(|r| r["dir"] == plain_dir).unwrap();
        assert_eq!(daily_row["label"], "日报 2026-12-25");
        assert_eq!(plain_row["label"], "delivery");
        let _ = fs::remove_dir_all(&base);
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

    #[test]
    fn bilibili_pinned_comment_scan_publish_json_and_txt_fallback() {
        let base = std::env::temp_dir().join(format!(
            "ym-dvp-pinned-scan-{}-{}",
            std::process::id(),
            Utc::now().timestamp_nanos_opt().unwrap_or(0)
        ));
        fs::create_dir_all(&base).unwrap();
        let pinned = "📌 本期羊毛团日报时间轴（点时间直接跳）：\n00:00 今日重点速览\n00:43 主线一";
        fs::write(
            base.join("publish.json"),
            serde_json::to_string_pretty(&json!({
                "platforms": {"bilibili": {"title": "新期标题", "pinned_comment": pinned}}
            }))
            .unwrap(),
        )
        .unwrap();
        let cfg = DailyVideoPublishConfig::default();
        let scanned = scan_directory(&base, &cfg).unwrap();
        assert_eq!(scanned["drafts"]["bilibili"]["pinned_comment"], pinned);

        let legacy = base.join("legacy");
        fs::create_dir_all(&legacy).unwrap();
        fs::write(
            legacy.join("publish.json"),
            serde_json::to_string_pretty(&json!({
                "platforms": {"bilibili": {"title": "旧期标题"}}
            }))
            .unwrap(),
        )
        .unwrap();
        fs::write(
            legacy.join(BILI_PINNED_COMMENT_FILE),
            format!("\u{feff}  {pinned}  \n"),
        )
        .unwrap();
        let scanned_legacy = scan_directory(&legacy, &cfg).unwrap();
        assert_eq!(scanned_legacy["drafts"]["bilibili"]["pinned_comment"], pinned);
        let manifest = read_publish_manifest(&legacy).unwrap();
        let enriched = manifest_with_bilibili_pinned_comment(manifest, &legacy);
        assert_eq!(enriched["platforms"]["bilibili"]["pinned_comment"], pinned);
        let raw_manifest = fs::read_to_string(legacy.join("publish.json")).unwrap();
        assert!(!raw_manifest.contains("pinned_comment"), "fallback must not mutate legacy publish.json");

        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn bilibili_job_rows_fallback_to_delivery_txt() {
        let base = std::env::temp_dir().join(format!(
            "ym-dvp-pinned-jobs-{}-{}",
            std::process::id(),
            Utc::now().timestamp_nanos_opt().unwrap_or(0)
        ));
        fs::create_dir_all(&base).unwrap();
        let pinned = "📌 本期羊毛团日报时间轴（点时间直接跳）：\n00:00 今日重点速览\n00:43 主线一";
        fs::write(base.join(BILI_PINNED_COMMENT_FILE), pinned).unwrap();
        let delivery = base.to_string_lossy().replace(char::from(92), "/");
        let c = Connection::open_in_memory().unwrap();
        schema(&c).unwrap();
        let at = Utc::now().to_rfc3339();
        c.execute(
            "INSERT INTO daily_video_publish_jobs(
                day, platform, state, auto_submit, delivery_dir, payload_json,
                created_at, updated_at, progress_json
             ) VALUES('2027-01-02', 'bilibili', 'queued', 0, ?1, '{}', ?2, ?2, '[]')",
            params![delivery, at],
        )
        .unwrap();
        let job_id = c.last_insert_rowid();
        for rows in [list_jobs_for_day(&c, "2027-01-02").unwrap(), list_recent_jobs(&c, 20).unwrap()] {
            assert_eq!(rows[0]["payload"]["pinned_comment"], pinned);
        }
        let detail = load_job_by_id(&c, job_id).unwrap().unwrap();
        assert_eq!(detail["payload"]["pinned_comment"], pinned);
        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn x_reply_chain_validation_rules() {
        let base = std::env::temp_dir().join(format!(
            "ym-x-reply-val-{}-{}",
            std::process::id(),
            Utc::now().timestamp_nanos_opt().unwrap_or(0)
        ));
        fs::create_dir_all(&base).unwrap();
        for i in 1..=5 {
            fs::write(base.join(format!("card-{i}.png")), fake_png_bytes(1080, 1920)).unwrap();
        }
        fs::write(base.join("daily-x.mp4"), b"mp4").unwrap();
        fs::write(base.join("notes.txt"), b"txt").unwrap();

        // Valid 4-segment reply-chain-only payload (today's 1-to-5 scenario: 4 segments, 1 long image each, empty/short text)
        let ok = validate_platform_payload(
            "x",
            &base,
            &json!({
                "parent_url": "https://x.com/ymtuanlive/status/2000123456789012345?s=20",
                "reply_mode": "chain",
                "reply_chain": [
                    {"segment": 2, "text": "2/5 重点汇总", "images": ["card-1.png"]},
                    {"segment": 3, "text": "", "images": ["card-2.png"]},
                    {"segment": 4, "images": ["card-3.png"]},
                    {"segment": 5, "text": "5/5 完结", "images": ["card-4.png"]}
                ]
            }),
        )
        .unwrap();
        assert_eq!(ok["mode"], "reply_chain");
        assert_eq!(ok["parent_post_id"], "2000123456789012345");
        assert_eq!(ok["parent_url"], "https://x.com/ymtuanlive/status/2000123456789012345");
        assert_eq!(ok["reply_chain"].as_array().unwrap().len(), 4);

        // Reject > 4 images in a single segment
        let too_many = validate_platform_payload(
            "x",
            &base,
            &json!({
                "parent_post_id": "2000123456789012345",
                "reply_chain": [
                    {"text": "too many", "images": ["card-1.png","card-2.png","card-3.png","card-4.png","card-5.png"]}
                ]
            }),
        );
        assert!(too_many.is_err());

        // Reject empty text + empty images
        let empty_seg = validate_platform_payload(
            "x",
            &base,
            &json!({
                "parent_post_id": "2000123456789012345",
                "reply_chain": [{"text": "   ", "images": []}]
            }),
        );
        assert!(empty_seg.is_err());

        // Reject unsupported file extension
        let bad_ext = validate_platform_payload(
            "x",
            &base,
            &json!({
                "parent_post_id": "2000123456789012345",
                "reply_chain": [{"text": "bad", "images": ["notes.txt"]}]
            }),
        );
        assert!(bad_ext.is_err());

        // Reject mismatched parent_url and parent_post_id
        let mismatch = validate_platform_payload(
            "x",
            &base,
            &json!({
                "parent_url": "https://x.com/ymtuanlive/status/2000123456789012345",
                "parent_post_id": "2000999999999999999",
                "reply_chain": [{"text": "hi"}]
            }),
        );
        assert!(mismatch.is_err());

        // Valid video_with_reply_chain
        let combo = validate_platform_payload(
            "x",
            &base,
            &json!({
                "video": "daily-x.mp4",
                "text": "主帖视频正文",
                "reply_chain": [{"text": "串2", "images": ["card-1.png"]}]
            }),
        )
        .unwrap();
        assert_eq!(combo["mode"], "video_with_reply_chain");

        let _ = fs::remove_dir_all(&base);
    }

    #[tokio::test]
    async fn x_reply_chain_lifecycle_unknown_reconcile_and_idempotent_resume() {
        let app = fixture_app("x-reply-lifecycle");
        let dir = app.assets.join("cards");
        fs::create_dir_all(&dir).unwrap();
        for i in 1..=4 {
            fs::write(dir.join(format!("c{i}.png")), fake_png_bytes(1080, 1920)).unwrap();
        }
        let h = host_headers();

        // 1. Dispatch 4-segment reply chain on existing parent video post via /api/publisher/x-reply-chain
        let Json(created) = publisher_x_reply_chain(
            State(app.clone()),
            h.clone(),
            Json(json!({
                "parent_url": "https://x.com/ymtuanlive/status/2000100000000000001",
                "reply_mode": "chain",
                "auto_submit": true,
                "delivery_dir": dir.to_string_lossy(),
                "reply_chain": [
                    {"segment": 2, "text": "2/5", "images": ["c1.png"]},
                    {"segment": 3, "text": "", "images": ["c2.png"]},
                    {"segment": 4, "text": "4/5", "images": ["c3.png"]},
                    {"segment": 5, "text": "5/5", "images": ["c4.png"]}
                ]
            })),
        )
        .await
        .unwrap();
        let job_id = created["created_id"].as_i64().unwrap();
        assert_eq!(created["job"]["reply_segments"].as_array().unwrap().len(), 4);

        // 2. Claim job
        let Json(claimed) = transport(State(app.clone()), h.clone(), Json(json!({"action": "claim"})))
            .await
            .unwrap();
        let lease = claimed["job"]["lease"].as_str().unwrap().to_string();
        assert_eq!(claimed["job"]["id"].as_i64(), Some(job_id));
        assert_eq!(claimed["job"]["reply_segments"].as_array().unwrap().len(), 4);
        let seg1_intent = claimed["job"]["reply_segments"][0]["intent_id"].as_str().unwrap().to_string();
        let seg2_intent = claimed["job"]["reply_segments"][1]["intent_id"].as_str().unwrap().to_string();

        // 3. Segment 1: record intent -> publish -> idempotent second intent returns action=skip
        let Json(i1) = transport(
            State(app.clone()),
            h.clone(),
            Json(json!({
                "action": "x_reply_intent",
                "id": job_id,
                "lease": lease,
                "segment_index": 1,
                "intent_id": seg1_intent,
                "parent_url": "https://x.com/ymtuanlive/status/2000100000000000001"
            })),
        )
        .await
        .unwrap();
        assert_eq!(i1["action"], "submit");

        // Recording intent again BEFORE result MUST fail with 409 (no duplicate submit!)
        let dup_intent = transport(
            State(app.clone()),
            h.clone(),
            Json(json!({
                "action": "x_reply_intent",
                "id": job_id,
                "lease": lease,
                "segment_index": 1,
                "intent_id": seg1_intent,
                "parent_url": "https://x.com/ymtuanlive/status/2000100000000000001"
            })),
        )
        .await;
        assert!(dup_intent.is_err());

        let Json(r1) = transport(
            State(app.clone()),
            h.clone(),
            Json(json!({
                "action": "x_reply_segment_result",
                "id": job_id,
                "lease": lease,
                "segment_index": 1,
                "state": "published",
                "published_url": "https://x.com/ymtuanlive/status/2000100000000000002",
                "receipt": {"observed_via": "toast"}
            })),
        )
        .await
        .unwrap();
        assert_eq!(r1["state"], "published");

        // Re-requesting intent for already-published segment returns action=skip (idempotent!)
        let Json(i1_skip) = transport(
            State(app.clone()),
            h.clone(),
            Json(json!({
                "action": "x_reply_intent",
                "id": job_id,
                "lease": lease,
                "segment_index": 1,
                "intent_id": seg1_intent,
                "parent_url": "https://x.com/ymtuanlive/status/2000100000000000001"
            })),
        )
        .await
        .unwrap();
        assert_eq!(i1_skip["action"], "skip");
        assert_eq!(i1_skip["published_url"], "https://x.com/ymtuanlive/status/2000100000000000002");

        // 4. Segment 2: record intent -> outcome unknown -> finish forced to awaiting_reconciliation
        let Json(i2) = transport(
            State(app.clone()),
            h.clone(),
            Json(json!({
                "action": "x_reply_intent",
                "id": job_id,
                "lease": lease,
                "segment_index": 2,
                "intent_id": seg2_intent,
                "parent_url": "https://x.com/ymtuanlive/status/2000100000000000002"
            })),
        )
        .await
        .unwrap();
        assert_eq!(i2["action"], "submit");

        let Json(r2) = transport(
            State(app.clone()),
            h.clone(),
            Json(json!({
                "action": "x_reply_segment_result",
                "id": job_id,
                "lease": lease,
                "segment_index": 2,
                "state": "unknown",
                "stop_kind": "program_defect",
                "error": "提交后未能回读新帖链接",
                "receipt": {"submitted": true}
            })),
        )
        .await
        .unwrap();
        assert_eq!(r2["state"], "unknown");
        assert_eq!(r2["stop_kind"], "program_defect");

        // Even if finish passes "failed", server invariant forces "awaiting_reconciliation"
        let Json(fin) = transport(
            State(app.clone()),
            h.clone(),
            Json(json!({
                "action": "finish",
                "id": job_id,
                "lease": lease,
                "state": "failed",
                "error": "unknown"
            })),
        )
        .await
        .unwrap();
        assert_eq!(fin["state"], "awaiting_reconciliation");

        // 5. Retry MUST be rejected with 409 while awaiting_reconciliation!
        let retry_blocked = publisher_retry_job(State(app.clone()), Path(job_id), h.clone()).await;
        assert!(retry_blocked.is_err());

        // Dispatching another reply chain for the same parent MUST also be rejected with 409!
        let dup_dispatch = publisher_x_reply_chain(
            State(app.clone()),
            h.clone(),
            Json(json!({
                "parent_post_id": "2000100000000000001",
                "delivery_dir": dir.to_string_lossy(),
                "reply_chain": [{"text": "dup", "images": ["c1.png"]}]
            })),
        )
        .await;
        assert!(dup_dispatch.is_err());

        // 6. Reconcile segment 2 as confirmed_published with original intent_id -> job becomes resumable!
        let Json(rec) = publisher_reconcile_job(
            State(app.clone()),
            Path(job_id),
            h.clone(),
            Json(json!({
                "segment_index": 2,
                "intent_id": seg2_intent,
                "resolution": "confirmed_published",
                "published_url": "https://x.com/ymtuanlive/status/2000100000000000003",
                "note": "已在原父帖下核实串3已发出"
            })),
        )
        .await
        .unwrap();
        assert_eq!(rec["job"]["reply_segments"][1]["state"], "published");
        assert_eq!(rec["job"]["state"], "failed"); // remaining seg 3 & 4 pending -> resumable

        // 7. Retry resumes the SAME job_id in-place, preserving seg 1 & 2 published state!
        let Json(resumed) = publisher_retry_job(State(app.clone()), Path(job_id), h.clone())
            .await
            .unwrap();
        assert_eq!(resumed["new_id"].as_i64(), Some(job_id));
        assert_eq!(resumed["resumed"], true);

        let Json(claimed2) = transport(State(app.clone()), h.clone(), Json(json!({"action": "claim"})))
            .await
            .unwrap();
        assert_eq!(claimed2["job"]["id"].as_i64(), Some(job_id));
        assert_eq!(claimed2["job"]["reply_segments"][0]["state"], "published");
        assert_eq!(claimed2["job"]["reply_segments"][1]["state"], "published");
        assert_eq!(claimed2["job"]["reply_segments"][2]["state"], "pending");
        assert_eq!(claimed2["job"]["reply_segments"][3]["state"], "pending");

        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn x_reply_chain_rejects_ancestor_permalink_and_allows_false_positive_reset() {
        let app = fixture_app("x-reply-chain-ancestor-and-reset");
        let dir = std::env::temp_dir().join(format!(
            "ym-dvp-x-reply-ancestor-{}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        for name in ["c1.png", "c2.png", "c3.png", "c4.png"] {
            fs::write(dir.join(name), b"\x89PNG\r\n\x1a\n").unwrap();
        }
        let h = host_headers();

        let root_id = "2137437491233984905";
        let root_url = format!("https://x.com/ymtuanlive/status/{root_id}");
        let seg2_url = "https://x.com/ymtuanlive/status/2137448425448988685";
        let seg3_url = "https://x.com/ymtuanlive/status/2137449044675056046";
        let seg4_url = "https://x.com/ymtuanlive/status/2137452057573671317";
        let seg5_url = "https://x.com/ymtuanlive/status/2137455000000000001";

        let Json(created) = publisher_x_reply_chain(
            State(app.clone()),
            h.clone(),
            Json(json!({
                "parent_url": root_url,
                "delivery_dir": dir.to_string_lossy(),
                "auto_submit": true,
                "reply_mode": "chain",
                "reply_chain": [
                    {"text": "", "images": ["c1.png"]},
                    {"text": "", "images": ["c2.png"]},
                    {"text": "", "images": ["c3.png"]},
                    {"text": "", "images": ["c4.png"]}
                ]
            })),
        )
        .await
        .unwrap();
        let job_id = created["job"]["id"].as_i64().unwrap();
        let seg4_intent = created["job"]["reply_segments"][3]["intent_id"]
            .as_str()
            .unwrap()
            .to_string();

        let Json(claimed) = transport(State(app.clone()), h.clone(), Json(json!({"action": "claim"})))
            .await
            .unwrap();
        let lease = claimed["job"]["lease"].as_str().unwrap().to_string();

        // Publish seg 1, 2, 3 cleanly in chain order.
        for (idx, p_url, pub_url) in [
            (1, root_url.as_str(), seg2_url),
            (2, seg2_url, seg3_url),
            (3, seg3_url, seg4_url),
        ] {
            let intent_id = created["job"]["reply_segments"][(idx - 1) as usize]["intent_id"]
                .as_str()
                .unwrap();
            let _ = transport(
                State(app.clone()),
                h.clone(),
                Json(json!({
                    "action": "x_reply_intent",
                    "id": job_id,
                    "lease": lease,
                    "segment_index": idx,
                    "intent_id": intent_id,
                    "parent_url": p_url
                })),
            )
            .await
            .unwrap();
            let (_, parent_pid) = (p_url, parse_x_status_id(p_url).unwrap().0);
            let _ = transport(
                State(app.clone()),
                h.clone(),
                Json(json!({
                    "action": "x_reply_segment_result",
                    "id": job_id,
                    "lease": lease,
                    "segment_index": idx,
                    "state": "published",
                    "published_url": pub_url,
                    "receipt": {"in_reply_to_status_id": parent_pid}
                })),
            )
            .await
            .unwrap();
        }

        // Segment 4 (replying to seg4_url): record intent
        let _ = transport(
            State(app.clone()),
            h.clone(),
            Json(json!({
                "action": "x_reply_intent",
                "id": job_id,
                "lease": lease,
                "segment_index": 4,
                "intent_id": seg4_intent,
                "parent_url": seg4_url
            })),
        )
        .await
        .unwrap();

        // Reject root URL, ancestor URL, parent URL, older ID, wrong author, and mismatched in_reply_to!
        for bad in [
            json!({"published_url": root_url}),
            json!({"published_url": seg3_url}),
            json!({"published_url": seg4_url}),
            json!({"published_url": "https://x.com/ymtuanlive/status/2137437491233984900"}),
            json!({"published_url": "https://x.com/other_account/status/2137455000000000009"}),
            json!({"published_url": seg5_url, "receipt": {"in_reply_to_status_id": root_id}}),
        ] {
            let mut body = json!({
                "action": "x_reply_segment_result",
                "id": job_id,
                "lease": lease,
                "segment_index": 4,
                "state": "published",
            });
            for (k, val) in bad.as_object().unwrap() {
                body[k] = val.clone();
            }
            let rejected = transport(State(app.clone()), h.clone(), Json(body)).await;
            assert!(rejected.is_err(), "must reject invalid permalink payload: {bad}");
        }

        // Valid new reply succeeds
        let Json(r4) = transport(
            State(app.clone()),
            h.clone(),
            Json(json!({
                "action": "x_reply_segment_result",
                "id": job_id,
                "lease": lease,
                "segment_index": 4,
                "state": "published",
                "published_url": seg5_url,
                "receipt": {"in_reply_to_status_id": "2137452057573671317"}
            })),
        )
        .await
        .unwrap();
        assert_eq!(r4["state"], "published");

        // Finish job as published
        let Json(fin) = transport(
            State(app.clone()),
            h.clone(),
            Json(json!({
                "action": "finish",
                "id": job_id,
                "lease": lease,
                "state": "published",
                "published_url": root_url
            })),
        )
        .await
        .unwrap();
        assert_eq!(fin["state"], "published");

        // Now reset false-positive published segment 4 via original intent_id + confirmed_not_posted!
        let Json(rec) = publisher_reconcile_job(
            State(app.clone()),
            Path(job_id),
            h.clone(),
            Json(json!({
                "segment_index": 4,
                "intent_id": seg4_intent,
                "resolution": "confirmed_not_posted",
                "note": "公共只读回读证实串5未发布，复位误判 published"
            })),
        )
        .await
        .unwrap();
        assert_eq!(rec["job"]["state"], "failed");
        assert_eq!(rec["job"]["reply_segments"][3]["state"], "pending");
        assert!(rec["job"]["reply_segments"][3]["published_url"].is_null());
        assert!(rec["job"]["reply_segments"][3]["post_id"].is_null());
        assert_eq!(rec["job"]["reply_segments"][3]["receipt"]["previous_state"], "published");
        // Segments 1-3 remain published!
        assert_eq!(rec["job"]["reply_segments"][0]["state"], "published");
        assert_eq!(rec["job"]["reply_segments"][1]["state"], "published");
        assert_eq!(rec["job"]["reply_segments"][2]["state"], "published");

        // Retry resumes the same job in-place; seg 1-3 stay published (skipped), only seg 4 is pending!
        let Json(retried) = publisher_retry_job(State(app.clone()), Path(job_id), h.clone())
            .await
            .unwrap();
        assert_eq!(retried["new_id"].as_i64(), Some(job_id));
        assert_eq!(retried["resumed"], true);

        let Json(claimed2) = transport(State(app.clone()), h.clone(), Json(json!({"action": "claim"})))
            .await
            .unwrap();
        assert_eq!(claimed2["job"]["reply_segments"][0]["state"], "published");
        assert_eq!(claimed2["job"]["reply_segments"][1]["state"], "published");
        assert_eq!(claimed2["job"]["reply_segments"][2]["state"], "published");
        assert_eq!(claimed2["job"]["reply_segments"][3]["state"], "pending");

        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn x_delete_posts_transport_lifecycle_and_idempotency() {
        let app = fixture_app("x-delete-posts-success");
        let h = host_headers();
        let body = || {
            json!({
                "confirm": true,
                "confirmation_phrase": "DELETE_OWN_X_POSTS",
                "operation": "cleanup_orphan_thread_segments",
                "context": {"source_issue": 305, "scope": "old_orphan_chain_3_to_5"},
                "preserve_post_ids": [
                    "2137437491233984905",
                    "2137940910461882419",
                    "2137943020913971540",
                    "2137943096768029084",
                    "2137943168972996769"
                ],
                "targets": [
                    {"permalink": "https://twitter.com/ymtuanlive/status/2137449044675056046?s=20", "thread_segment": 3}
                ],
                "idempotency_key": "issue-305-test-delete-success"
            })
        };

        let Json(created) = publisher_x_delete_posts(State(app.clone()), h.clone(), Json(body()))
            .await
            .unwrap();
        let job_id = created["job"]["id"].as_i64().unwrap();
        assert_eq!(created["deduplicated"], false);
        assert_eq!(created["job"]["state"], "queued");
        assert_eq!(created["job"]["payload"]["mode"], "delete_posts");
        assert_eq!(created["job"]["delete_targets"][0]["post_id"], "2137449044675056046");
        assert_eq!(
            created["job"]["delete_targets"][0]["permalink"],
            "https://x.com/ymtuanlive/status/2137449044675056046"
        );

        let Json(deduped) = publisher_x_delete_posts(State(app.clone()), h.clone(), Json(body()))
            .await
            .unwrap();
        assert_eq!(deduped["deduplicated"], true);
        assert_eq!(deduped["job"]["id"].as_i64(), Some(job_id));
        let mut changed = body();
        changed["targets"] = json!([{"permalink": "https://x.com/ymtuanlive/status/2137452057573671317", "thread_segment": 4}]);
        let err = publisher_x_delete_posts(State(app.clone()), h.clone(), Json(changed))
            .await
            .unwrap_err();
        assert_eq!(err.0, StatusCode::CONFLICT);

        let Json(claimed) = transport(State(app.clone()), h.clone(), Json(json!({"action": "claim"})))
            .await
            .unwrap();
        assert_eq!(claimed["job"]["id"].as_i64(), Some(job_id));
        assert_eq!(claimed["job"]["delete_targets"].as_array().unwrap().len(), 1);
        let lease = claimed["job"]["lease"].as_str().unwrap().to_string();
        let intent_id = claimed["job"]["delete_targets"][0]["intent_id"].as_str().unwrap().to_string();

        let Json(intent) = transport(
            State(app.clone()),
            h.clone(),
            Json(json!({
                "action": "x_delete_intent",
                "id": job_id,
                "lease": lease,
                "target_index": 1,
                "intent_id": intent_id,
            })),
        )
        .await
        .unwrap();
        assert_eq!(intent["action"], "confirm_delete");
        assert_eq!(intent["post_id"], "2137449044675056046");

        // A deleted terminal receipt without public 404 evidence is refused.
        let err = transport(
            State(app.clone()),
            h.clone(),
            Json(json!({
                "action": "x_delete_target_result",
                "id": job_id,
                "lease": lease,
                "target_index": 1,
                "state": "deleted",
                "public_readback": {"http_status": 200}
            })),
        )
        .await
        .unwrap_err();
        assert_eq!(err.0, StatusCode::UNPROCESSABLE_ENTITY);

        let Json(result) = transport(
            State(app.clone()),
            h.clone(),
            Json(json!({
                "action": "x_delete_target_result",
                "id": job_id,
                "lease": lease,
                "target_index": 1,
                "state": "deleted",
                "precheck": {"http_status": 200, "checked_at": "2026-12-28T00:00:00Z"},
                "public_readback": {"http_status": 404, "gone": true, "checked_at": "2026-12-28T00:00:05Z"},
                "receipt": {"confirmation_clicked": true, "dom_gone": true}
            })),
        )
        .await
        .unwrap();
        assert_eq!(result["state"], "deleted");

        let Json(fin) = transport(
            State(app.clone()),
            h.clone(),
            Json(json!({
                "action": "finish",
                "id": job_id,
                "lease": lease,
                "state": "completed",
                "message": "测试删除完成"
            })),
        )
        .await
        .unwrap();
        assert_eq!(fin["state"], "completed");
        let job = load_job_by_id(&crate::connection(&app.db).unwrap(), job_id).unwrap().unwrap();
        assert_eq!(job["delete_targets"][0]["state"], "deleted");
        assert_eq!(job["delete_targets"][0]["public_readback"]["http_status"], 404);
        assert!(job["delete_targets"][0]["deleted_at"].is_string());
    }

    #[tokio::test]
    async fn x_delete_posts_unknown_intent_blocks_retry_until_reconciled() {
        let app = fixture_app("x-delete-posts-reconcile");
        let h = host_headers();
        let Json(created) = publisher_x_delete_posts(
            State(app.clone()),
            h.clone(),
            Json(json!({
                "confirm": true,
                "confirmation_phrase": "DELETE_OWN_X_POSTS",
                "operation": "cleanup_orphan_thread_segments",
                "context": {"source_issue": 305},
                "targets": [
                    {"permalink": "https://x.com/ymtuanlive/status/2137449044675056046", "thread_segment": 3},
                    {"permalink": "https://x.com/ymtuanlive/status/2137452057573671317", "thread_segment": 4}
                ],
                "idempotency_key": "issue-305-test-delete-reconcile"
            })),
        )
        .await
        .unwrap();
        let job_id = created["job"]["id"].as_i64().unwrap();
        let Json(claimed) = transport(State(app.clone()), h.clone(), Json(json!({"action": "claim"})))
            .await
            .unwrap();
        let lease = claimed["job"]["lease"].as_str().unwrap().to_string();
        let intent_id = claimed["job"]["delete_targets"][0]["intent_id"].as_str().unwrap().to_string();

        let _ = transport(
            State(app.clone()),
            h.clone(),
            Json(json!({
                "action": "x_delete_intent",
                "id": job_id,
                "lease": lease,
                "target_index": 1,
                "intent_id": intent_id,
            })),
        )
        .await
        .unwrap();
        let Json(unknown) = transport(
            State(app.clone()),
            h.clone(),
            Json(json!({
                "action": "x_delete_target_result",
                "id": job_id,
                "lease": lease,
                "target_index": 1,
                "state": "unknown",
                "stop_kind": "program_defect",
                "error": "点击确认后扩展崩溃",
                "public_readback": {"http_status": 0, "error": "network timeout"}
            })),
        )
        .await
        .unwrap();
        assert_eq!(unknown["state"], "unknown");
        let Json(fin) = transport(
            State(app.clone()),
            h.clone(),
            Json(json!({
                "action": "finish",
                "id": job_id,
                "lease": lease,
                "state": "completed"
            })),
        )
        .await
        .unwrap();
        assert_eq!(fin["state"], "awaiting_reconciliation");

        let err = publisher_retry_job(State(app.clone()), Path(job_id), h.clone())
            .await
            .unwrap_err();
        assert_eq!(err.0, StatusCode::CONFLICT);

        let err = publisher_reconcile_job(
            State(app.clone()),
            Path(job_id),
            h.clone(),
            Json(json!({
                "delete_target_index": 1,
                "intent_id": intent_id,
                "resolution": "confirmed_deleted",
                "note": "缺少公开证据，应拒绝"
            })),
        )
        .await
        .unwrap_err();
        assert_eq!(err.0, StatusCode::UNPROCESSABLE_ENTITY);

        let Json(rec) = publisher_reconcile_job(
            State(app.clone()),
            Path(job_id),
            h.clone(),
            Json(json!({
                "delete_target_index": 1,
                "intent_id": intent_id,
                "resolution": "confirmed_deleted",
                "note": "人工核查 oembed 已 404",
                "public_readback": {"http_status": 404, "checked_at": "2026-12-28T00:10:00Z"}
            })),
        )
        .await
        .unwrap();
        assert_eq!(rec["job"]["delete_targets"][0]["state"], "deleted");
        assert_eq!(rec["job"]["state"], "failed"); // target 2 remains pending, retry is resumable

        let Json(retried) = publisher_retry_job(State(app.clone()), Path(job_id), h.clone())
            .await
            .unwrap();
        assert_eq!(retried["new_id"].as_i64(), Some(job_id));
        assert_eq!(retried["resumed"], true);
        let Json(claimed2) = transport(State(app.clone()), h.clone(), Json(json!({"action": "claim"})))
            .await
            .unwrap();
        assert_eq!(claimed2["job"]["id"].as_i64(), Some(job_id));
        assert_eq!(claimed2["job"]["delete_targets"][0]["state"], "deleted");
        assert_eq!(claimed2["job"]["delete_targets"][1]["state"], "pending");
    }

    #[tokio::test]
    async fn x_embedded_cleanup_dispatch_creates_delete_targets() {
        let app = fixture_app("x-delete-posts-embedded-dispatch");
        let h = host_headers();
        let dir = std::env::temp_dir().join(format!("ym-dvp-x-delete-dispatch-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        fs::write(dir.join("v.mp4"), b"video").unwrap();

        let Json(created) = publisher_dispatch(
            State(app.clone()),
            h.clone(),
            Json(json!({
                "dir": dir.to_string_lossy(),
                "platforms": ["x"],
                "payloads": {
                    "x": {
                        "video": "v.mp4",
                        "text": "主帖正文",
                        "auto_submit": false,
                        "cleanup_posts": {
                            "confirm": true,
                            "confirmation_phrase": "DELETE_OWN_X_POSTS",
                            "operation": "cleanup_orphan_thread_segments",
                            "targets": [
                                {"permalink": "https://x.com/ymtuanlive/status/2137452057573671317", "thread_segment": 4}
                            ]
                        }
                    }
                }
            })),
        )
        .await
        .unwrap();
        let job_id = created["created_ids"][0].as_i64().unwrap();
        let Json(view) = publisher_get_job(State(app), Path(job_id), h).await.unwrap();
        let target = &view["job"]["delete_targets"][0];
        assert_eq!(target["post_id"], "2137452057573671317");
        assert_eq!(target["thread_segment"].as_i64(), Some(4));
        assert_eq!(target["state"], "pending");
        assert_eq!(target["operation"], "cleanup_orphan_thread_segments");
        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn x_delete_posts_validation_and_parent_protection_are_fail_closed() {
        let app = fixture_app("x-delete-posts-validation");
        let h = host_headers();
        let err = publisher_x_delete_posts(
            State(app.clone()),
            h.clone(),
            Json(json!({
                "confirm": true,
                "targets": [{"permalink": "https://x.com/ymtuanlive/status/2137449044675056046"}]
            })),
        )
        .await
        .unwrap_err();
        assert_eq!(err.0, StatusCode::BAD_REQUEST);

        let err = publisher_x_delete_posts(
            State(app.clone()),
            h.clone(),
            Json(json!({
                "confirm": true,
                "confirmation_phrase": "DELETE_OWN_X_POSTS",
                "operation": "cleanup_orphan_thread_segments",
                "targets": [
                    {"permalink": "https://x.com/ymtuanlive/status/2137449044675056046"},
                    {"permalink": "https://twitter.com/ymtuanlive/status/2137449044675056046"}
                ]
            })),
        )
        .await
        .unwrap_err();
        assert_eq!(err.0, StatusCode::BAD_REQUEST);

        let dir = std::env::temp_dir().join(format!("ym-dvp-x-delete-protect-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        fs::write(dir.join("c1.png"), b"\x89PNG\r\n\x1a\n").unwrap();
        let err = publisher_x_reply_chain(
            State(app.clone()),
            h.clone(),
            Json(json!({
                "parent_url": "https://x.com/ymtuanlive/status/2137437491233984905",
                "delivery_dir": dir.to_string_lossy(),
                "reply_mode": "chain",
                "reply_chain": [{"text": "2/5", "images": ["c1.png"]}],
                "cleanup_posts": {
                    "confirm": true,
                    "confirmation_phrase": "DELETE_OWN_X_POSTS",
                    "operation": "cleanup_orphan_thread_segments",
                    "targets": [
                        {"permalink": "https://x.com/ymtuanlive/status/2137437491233984905"}
                    ]
                }
            })),
        )
        .await
        .unwrap_err();
        assert_eq!(err.0, StatusCode::UNPROCESSABLE_ENTITY);
        let _ = fs::remove_dir_all(&dir);
    }
}
