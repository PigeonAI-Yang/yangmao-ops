use crate::{connection, invalid, same_host, valid_day, ApiError, ApiResult, App};
use anyhow::{ensure, Result};
use axum::{
    extract::{Path, Query, State},
    http::{header, HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    Json,
};
use base64::Engine;
use rusqlite::{params, Connection, OptionalExtension};
use serde::Deserialize;
use serde_json::{json, Value};
use sha2::Digest;
use std::{
    fs,
    path::{Path as FsPath, PathBuf},
    sync::Arc,
};

pub(crate) const CHANNEL: &str = "social_card";
pub(crate) const DEFAULT_ASSET_ROOT: &str = r"J:\PigeonYang\yangmao-assets\social-cards";
const MAX_IMAGE_BYTES: usize = 24 * 1024 * 1024;
const VALID_STATUSES: &[&str] = &["draft", "in_review", "proofed", "approved", "ready"];

pub(crate) fn schema(c: &Connection) -> Result<()> {
    c.execute_batch(
        "CREATE TABLE IF NOT EXISTS social_card_packs(
          id INTEGER PRIMARY KEY,
          day TEXT NOT NULL,
          slug TEXT NOT NULL,
          source_fact TEXT,
          title TEXT NOT NULL,
          body TEXT NOT NULL,
          tags TEXT NOT NULL,
          cards_meta TEXT NOT NULL,
          status TEXT NOT NULL CHECK(status IN ('draft','in_review','proofed','approved','ready')),
          xhs_published_at TEXT,
          xhs_note_url TEXT,
          douyin_published_at TEXT,
          douyin_note_url TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          UNIQUE(day,slug)
        );
        CREATE TABLE IF NOT EXISTS social_card_images(
          pack_id INTEGER NOT NULL REFERENCES social_card_packs(id) ON DELETE CASCADE,
          order_index INTEGER NOT NULL,
          file_path TEXT NOT NULL,
          width INTEGER NOT NULL,
          height INTEGER NOT NULL,
          mime TEXT NOT NULL,
          attached_at TEXT NOT NULL,
          PRIMARY KEY(pack_id,order_index)
        );
        CREATE INDEX IF NOT EXISTS social_card_packs_day ON social_card_packs(day,status);",
    )?;
    Ok(())
}

fn now() -> String {
    chrono::Utc::now().to_rfc3339()
}

fn sql(error: rusqlite::Error) -> ApiError {
    anyhow::Error::from(error).into()
}

fn bad(message: impl AsRef<str>) -> ApiError {
    invalid(StatusCode::BAD_REQUEST, message.as_ref())
}

fn unprocessable(message: impl AsRef<str>) -> ApiError {
    invalid(StatusCode::UNPROCESSABLE_ENTITY, message.as_ref())
}

fn conflict(message: impl AsRef<str>) -> ApiError {
    invalid(StatusCode::CONFLICT, message.as_ref())
}

fn business_today() -> String {
    (chrono::Utc::now() + chrono::Duration::hours(8))
        .format("%Y-%m-%d")
        .to_string()
}

fn clean_slug(raw: &str) -> ApiResult<String> {
    let slug = raw.trim();
    let valid = !slug.is_empty()
        && slug.chars().count() <= 80
        && slug
            .chars()
            .all(|ch| ch.is_alphanumeric() || matches!(ch, '-' | '_'));
    if !valid {
        return Err(bad("slug 只能包含字母、数字、中文、连字符或下划线，且不能超过 80 字符"));
    }
    Ok(slug.to_owned())
}

fn clean_optional_text(value: Option<&Value>, field: &str, cap: usize) -> ApiResult<Option<String>> {
    let Some(value) = value else { return Ok(None) };
    if value.is_null() {
        return Ok(None);
    }
    let Some(raw) = value.as_str() else {
        return Err(bad(format!("字段 {field} 必须是字符串")));
    };
    let text = raw.trim();
    if text.is_empty() {
        return Ok(None);
    }
    if text.chars().count() > cap || text.chars().any(char::is_control) {
        return Err(bad(format!("字段 {field} 过长或包含控制字符")));
    }
    Ok(Some(text.to_owned()))
}

fn tags_from_value(value: Option<&Value>) -> ApiResult<Vec<String>> {
    let Some(value) = value else { return Ok(Vec::new()) };
    let Some(rows) = value.as_array() else {
        return Err(bad("字段 tags 必须是字符串数组"));
    };
    if rows.len() > 16 {
        return Err(bad("字段 tags 最多 16 个"));
    }
    let mut tags = Vec::new();
    for row in rows {
        let Some(tag) = row.as_str() else {
            return Err(bad("字段 tags 必须全部是字符串"));
        };
        let tag = tag.trim();
        if tag.is_empty() || tag.chars().count() > 80 || tag.chars().any(char::is_control) {
            return Err(bad("字段 tags 含空标签、超长标签或控制字符"));
        }
        tags.push(tag.to_owned());
    }
    Ok(tags)
}

fn cards_from_value(value: Option<&Value>) -> ApiResult<Value> {
    let Some(value) = value else { return Ok(json!([])) };
    if value.is_null() {
        return Ok(json!([]));
    }
    if !value.is_array() {
        return Err(bad("字段 cards_meta 必须是 JSON 数组"));
    }
    if serde_json::to_string(value).map_err(anyhow::Error::from)?.len() > 64 * 1024 {
        return Err(bad("字段 cards_meta 过大"));
    }
    Ok(value.clone())
}

fn required_string<'a>(req: &'a Value, field: &str, cap: usize) -> ApiResult<&'a str> {
    let Some(text) = req.get(field).and_then(Value::as_str) else {
        return Err(bad(format!("缺少字段 {field}")));
    };
    if text.chars().count() > cap {
        return Err(bad(format!("字段 {field} 超长")));
    }
    Ok(text)
}

fn validate_status(status: &str) -> ApiResult<()> {
    if VALID_STATUSES.contains(&status) {
        Ok(())
    } else {
        Err(bad("status 必须是 draft、in_review、proofed、approved 或 ready"))
    }
}

fn validate_copy(title: &str, body: &str, tags: &[String], cards: &Value) -> ApiResult<()> {
    crate::content_gates::validate_social_card_copy(title, body, tags, cards)
        .map_err(unprocessable)
}

#[derive(Clone)]
struct PackInput {
    day: String,
    slug: String,
    source_fact: Option<String>,
    title: String,
    body: String,
    tags: Vec<String>,
    cards_meta: Value,
    status: String,
}

fn input_from_json(req: &Value, default_day: Option<String>) -> ApiResult<PackInput> {
    let day = req
        .get("day")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|day| !day.is_empty())
        .map(str::to_owned)
        .or(default_day)
        .ok_or_else(|| bad("缺少字段 day"))?;
    valid_day(&day)?;
    let slug = clean_slug(required_string(req, "slug", 100)?)?;
    let title = required_string(req, "title", 200)?.trim().to_owned();
    let body = required_string(req, "body", 32 * 1024)?.trim().to_owned();
    let tags = tags_from_value(req.get("tags"))?;
    let cards_meta = cards_from_value(req.get("cards_meta"))?;
    let status = req
        .get("status")
        .and_then(Value::as_str)
        .unwrap_or("draft")
        .trim()
        .to_owned();
    validate_status(&status)?;
    validate_copy(&title, &body, &tags, &cards_meta)?;
    Ok(PackInput {
        day,
        slug,
        source_fact: clean_optional_text(req.get("source_fact"), "source_fact", 200)?,
        title,
        body,
        tags,
        cards_meta,
        status,
    })
}

fn images_for_pack(c: &Connection, pack_id: i64) -> Result<Vec<Value>> {
    let mut q = c.prepare(
        "SELECT order_index,file_path,width,height,mime,attached_at
         FROM social_card_images WHERE pack_id=?1 ORDER BY order_index",
    )?;
    let rows = q.query_map([pack_id], |r| {
        let index = r.get::<_, i64>(0)?;
        Ok(json!({
            "index": index,
            "file_path": r.get::<_, String>(1)?,
            "width": r.get::<_, i64>(2)?,
            "height": r.get::<_, i64>(3)?,
            "mime": r.get::<_, String>(4)?,
            "attached_at": r.get::<_, String>(5)?,
            "url": format!("/api/social-cards/{pack_id}/images/{index}"),
        }))
    })?;
    Ok(rows.collect::<rusqlite::Result<Vec<_>>>()?)
}

fn pack_value(c: &Connection, pack_id: i64) -> ApiResult<Value> {
    let row = c
        .query_row(
            "SELECT id,day,slug,source_fact,title,body,tags,cards_meta,status,
              xhs_published_at,xhs_note_url,douyin_published_at,douyin_note_url,created_at,updated_at
             FROM social_card_packs WHERE id=?1",
            [pack_id],
            |r| {
                Ok((
                    r.get::<_, i64>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, String>(2)?,
                    r.get::<_, Option<String>>(3)?,
                    r.get::<_, String>(4)?,
                    r.get::<_, String>(5)?,
                    r.get::<_, String>(6)?,
                    r.get::<_, String>(7)?,
                    r.get::<_, String>(8)?,
                    r.get::<_, Option<String>>(9)?,
                    r.get::<_, Option<String>>(10)?,
                    r.get::<_, Option<String>>(11)?,
                    r.get::<_, Option<String>>(12)?,
                    r.get::<_, String>(13)?,
                    r.get::<_, String>(14)?,
                ))
            },
        )
        .optional()
        .map_err(sql)?
        .ok_or_else(|| invalid(StatusCode::NOT_FOUND, "没有找到这条图文包"))?;
    let tags: Vec<String> = serde_json::from_str(&row.6).unwrap_or_default();
    let cards_meta: Value = serde_json::from_str(&row.7).unwrap_or_else(|_| json!([]));
    let images = images_for_pack(c, pack_id).map_err(anyhow::Error::from)?;
    let rendered_chars = crate::content_gates::social_card_rendered_len(&row.5, &tags);
    Ok(json!({
        "id": row.0,
        "day": row.1,
        "slug": row.2,
        "source_fact": row.3,
        "title": row.4,
        "title_chars": row.4.chars().count(),
        "body": row.5,
        "tags": tags,
        "cards_meta": cards_meta,
        "status": row.8,
        "xhs_published_at": row.9,
        "xhs_note_url": row.10,
        "douyin_published_at": row.11,
        "douyin_note_url": row.12,
        "created_at": row.13,
        "updated_at": row.14,
        "images": images,
        "image_count": images.len(),
        "rendered_chars": rendered_chars,
        "rendered_char_limit": crate::content_gates::SOCIAL_CARD_BODY_TAGS_MAX_CHARS,
        "download_url": format!("/api/social-cards/{pack_id}/download.zip"),
    }))
}

fn list_values(c: &Connection, day: &str) -> Result<Vec<i64>> {
    let mut q = c.prepare("SELECT id FROM social_card_packs WHERE day=?1 ORDER BY slug,id")?;
    let rows = q.query_map([day], |r| r.get::<_, i64>(0))?;
    Ok(rows.collect::<rusqlite::Result<Vec<_>>>()?)
}

fn insert_or_update_pack(c: &Connection, input: &PackInput, existing: Option<i64>) -> ApiResult<i64> {
    let tx = c.unchecked_transaction().map_err(anyhow::Error::from)?;
    let at = now();
    let id = if let Some(id) = existing {
        tx.execute(
            "UPDATE social_card_packs SET day=?2,slug=?3,source_fact=?4,title=?5,body=?6,tags=?7,cards_meta=?8,status=?9,updated_at=?10
             WHERE id=?1",
            params![
                id,
                input.day,
                input.slug,
                input.source_fact,
                input.title,
                input.body,
                serde_json::to_string(&input.tags).map_err(anyhow::Error::from)?,
                input.cards_meta.to_string(),
                input.status,
                at
            ],
        )
        .map_err(anyhow::Error::from)?;
        id
    } else {
        tx.execute(
            "INSERT INTO social_card_packs(day,slug,source_fact,title,body,tags,cards_meta,status,created_at,updated_at)
             VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?9)",
            params![
                input.day,
                input.slug,
                input.source_fact,
                input.title,
                input.body,
                serde_json::to_string(&input.tags).map_err(anyhow::Error::from)?,
                input.cards_meta.to_string(),
                input.status,
                at
            ],
        )
        .map_err(|e| {
            if matches!(e, rusqlite::Error::SqliteFailure(ref f, _) if f.code == rusqlite::ErrorCode::ConstraintViolation) {
                conflict("同一日期下 slug 已存在")
            } else {
                sql(e)
            }
        })?;
        tx.last_insert_rowid()
    };
    tx.commit().map_err(anyhow::Error::from)?;
    Ok(id)
}

pub(crate) fn slug_for_fact(fact: &str) -> String {
    let mut slug: String = fact
        .chars()
        .filter(|ch| ch.is_alphanumeric() || matches!(ch, '-' | '_'))
        .collect();
    if slug.is_empty() {
        slug = "card".to_owned();
    }
    if slug.chars().count() > 64 {
        let digest = format!("{:x}", sha2::Sha256::digest(fact.as_bytes()));
        slug = format!("{}-{}", slug.chars().take(55).collect::<String>(), &digest[..8]);
    }
    slug
}

fn pack_slug_for_fact(c: &Connection, day: &str, fact: &str) -> Result<Option<String>> {
    let slug = slug_for_fact(fact);
    Ok(c.query_row(
        "SELECT slug FROM social_card_packs WHERE day=?1 AND (slug=?2 OR source_fact=?3) ORDER BY slug LIMIT 1",
        params![day, slug, fact],
        |r| r.get(0),
    ).optional()?)
}

pub(crate) fn validate_gate_for_fact(c: &Connection, day: &str, fact: &str, title: &str, body: &str) -> Result<()> {
    let slug = pack_slug_for_fact(c, day, fact)?.unwrap_or_else(|| slug_for_fact(fact));
    let row: Option<(String, String, String)> = c
        .query_row(
            "SELECT body,tags,cards_meta FROM social_card_packs WHERE day=?1 AND slug=?2",
            params![day, slug],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )
        .optional()?;
    if let Some((_pack_body, tags_raw, cards_raw)) = row {
        let tags: Vec<String> = serde_json::from_str(&tags_raw).unwrap_or_default();
        let cards: Value = serde_json::from_str(&cards_raw).unwrap_or_else(|_| json!([]));
        return crate::content_gates::validate_social_card_copy(title, body, &tags, &cards)
            .map_err(|error| anyhow::anyhow!(error));
    }
    Err(anyhow::anyhow!("social_card 图文包尚未由草稿保存同步，不能送校/签发"))
}

pub(crate) fn sync_review_state(c: &Connection, day: &str, fact: &str, status: &str) -> Result<()> {
    if let Some(slug) = pack_slug_for_fact(c, day, fact)? {
        let current: Option<String> = c.query_row(
            "SELECT status FROM social_card_packs WHERE day=?1 AND slug=?2",
            params![day, slug],
            |r| r.get(0),
        ).optional()?;
        let should_update = current
            .as_deref()
            .is_some_and(|old| old != "ready" && old != status);
        if should_update {
            c.execute(
                "UPDATE social_card_packs SET status=?3,updated_at=?4 WHERE day=?1 AND slug=?2",
                params![day, slug, status, now()],
            )?;
        }
    }
    Ok(())
}

pub(crate) fn image_count(c: &Connection, day: &str, fact: &str) -> Result<i64> {
    let Some(slug) = pack_slug_for_fact(c, day, fact)? else { return Ok(0) };
    Ok(c.query_row(
        "SELECT COUNT(*) FROM social_card_images i JOIN social_card_packs p ON p.id=i.pack_id WHERE p.day=?1 AND p.slug=?2",
        params![day, slug],
        |r| r.get(0),
    )?)
}

pub(crate) fn draft_copy_metadata_changed(
    c: &Connection,
    day: &str,
    fact: &str,
    tags_value: Option<&Value>,
    cards_value: Option<&Value>,
) -> ApiResult<bool> {
    let slug = slug_for_fact(fact);
    let existing: Option<(String, String)> = c
        .query_row(
            "SELECT tags,cards_meta FROM social_card_packs WHERE day=?1 AND slug=?2",
            params![day, slug],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()
        .map_err(sql)?;
    let Some((old_tags, old_cards)) = existing else { return Ok(false) };
    if let Some(value) = tags_value {
        let tags = tags_from_value(Some(value))?;
        if old_tags != serde_json::to_string(&tags).map_err(anyhow::Error::from)? {
            return Ok(true);
        }
    }
    if let Some(value) = cards_value {
        let cards = cards_from_value(Some(value))?;
        if old_cards != cards.to_string() {
            return Ok(true);
        }
    }
    Ok(false)
}

pub(crate) fn sync_draft_copy(
    c: &Connection,
    day: &str,
    fact: &str,
    title: &str,
    body: &str,
    tags_value: Option<&Value>,
    cards_value: Option<&Value>,
) -> ApiResult<()> {
    let slug = slug_for_fact(fact);
    let existing: Option<(String, String, String, String, String, String)> = c
        .query_row(
            "SELECT status,title,body,tags,cards_meta,COALESCE(source_fact,'') FROM social_card_packs WHERE day=?1 AND slug=?2",
            params![day, slug],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?, r.get(5)?)),
        )
        .optional()
        .map_err(sql)?;
    let tags = if let Some(value) = tags_value {
        tags_from_value(Some(value))?
    } else {
        existing
            .as_ref()
            .and_then(|(_, _, _, raw, _, _)| serde_json::from_str::<Vec<String>>(raw).ok())
            .unwrap_or_default()
    };
    let cards_meta = if let Some(value) = cards_value {
        cards_from_value(Some(value))?
    } else {
        existing
            .as_ref()
            .and_then(|(_, _, _, _, raw, _)| serde_json::from_str::<Value>(raw).ok())
            .unwrap_or_else(|| json!([]))
    };
    validate_copy(title, body, &tags, &cards_meta)?;
    let at = now();
    if let Some((status, old_title, old_body, old_tags, old_cards, _)) = existing {
        let copy_changed = old_title != title
            || old_body != body
            || old_tags != serde_json::to_string(&tags).map_err(anyhow::Error::from)?
            || old_cards != cards_meta.to_string();
        let next_status = if copy_changed { "draft" } else { status.as_str() };
        c.execute(
            "UPDATE social_card_packs SET source_fact=?3,title=?4,body=?5,tags=?6,cards_meta=?7,status=?8,updated_at=?9
             WHERE day=?1 AND slug=?2",
            params![
                day,
                slug,
                fact,
                title,
                body,
                serde_json::to_string(&tags).map_err(anyhow::Error::from)?,
                cards_meta.to_string(),
                next_status,
                at
            ],
        )
        .map_err(sql)?;
    } else {
        c.execute(
            "INSERT INTO social_card_packs(day,slug,source_fact,title,body,tags,cards_meta,status,created_at,updated_at)
             VALUES (?1,?2,?3,?4,?5,?6,?7,'draft',?8,?8)",
            params![
                day,
                slug,
                fact,
                title,
                body,
                serde_json::to_string(&tags).map_err(anyhow::Error::from)?,
                cards_meta.to_string(),
                at
            ],
        )
        .map_err(|e| {
            if matches!(e, rusqlite::Error::SqliteFailure(ref f, _) if f.code == rusqlite::ErrorCode::ConstraintViolation) {
                conflict("同一日期下 slug 已存在")
            } else {
                sql(e)
            }
        })?;
    }
    Ok(())
}

#[derive(Deserialize)]
pub(crate) struct ListQuery {
    day: Option<String>,
}

pub(crate) async fn list(
    State(app): State<Arc<App>>,
    Query(query): Query<ListQuery>,
    h: HeaderMap,
) -> ApiResult<Json<Value>> {
    same_host(&app, &h)?;
    let day = query.day.unwrap_or_else(business_today);
    valid_day(&day)?;
    let c = connection(&app.db)?;
    let ids = list_values(&c, &day).map_err(anyhow::Error::from)?;
    let mut items = Vec::new();
    for id in ids {
        items.push(pack_value(&c, id)?);
    }
    let total = items.len();
    let ready_count = items
        .iter()
        .filter(|item| item["status"] == "ready" && item["image_count"].as_i64().unwrap_or(0) > 0)
        .count();
    let xhs_published_count = items.iter().filter(|item| item["xhs_published_at"].is_string()).count();
    let douyin_published_count = items
        .iter()
        .filter(|item| item["douyin_published_at"].is_string())
        .count();
    Ok(Json(json!({
        "day": day,
        "summary": {
            "total": total,
            "ready_count": ready_count,
            "xhs_published_count": xhs_published_count,
            "douyin_published_count": douyin_published_count,
            "daily_target": 5,
        },
        "items": items,
    })))
}

pub(crate) async fn create(
    State(app): State<Arc<App>>,
    h: HeaderMap,
    Json(req): Json<Value>,
) -> ApiResult<Json<Value>> {
    same_host(&app, &h)?;
    if req.get("status").is_some() {
        return Err(bad("status 由写作交接与挂图流程流转，不能通过文案接口直接指定"));
    }
    let input = input_from_json(&req, None)?;
    let c = connection(&app.db)?;
    let exists: bool = c
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM social_card_packs WHERE day=?1 AND slug=?2)",
            params![input.day, input.slug],
            |r| r.get(0),
        )
        .map_err(sql)?;
    if exists {
        return Err(conflict("同一日期下 slug 已存在"));
    }
    let id = insert_or_update_pack(&c, &input, None)?;
    Ok(Json(pack_value(&c, id)?))
}

pub(crate) async fn update(
    State(app): State<Arc<App>>,
    Path(id): Path<i64>,
    h: HeaderMap,
    Json(req): Json<Value>,
) -> ApiResult<Json<Value>> {
    same_host(&app, &h)?;
    if req.get("status").is_some() {
        return Err(bad("status 由写作交接与挂图流程流转，不能通过文案接口直接指定"));
    }
    let c = connection(&app.db)?;
    let current = pack_value(&c, id)?;
    if current["status"] != "draft" {
        return Err(conflict("图文包已进入审稿/取件流程，请通过 social_card 草稿新版重新送校；不要用文案接口直改"));
    }
    let mut merged = req;
    for key in ["day", "slug", "source_fact", "title", "body", "tags", "cards_meta", "status"] {
        if merged.get(key).is_none() {
            merged[key] = current[key].clone();
        }
    }
    let input = input_from_json(&merged, Some(current["day"].as_str().unwrap_or_default().to_owned()))?;
    let collision: Option<i64> = c
        .query_row(
            "SELECT id FROM social_card_packs WHERE day=?1 AND slug=?2 AND id<>?3",
            params![input.day, input.slug, id],
            |r| r.get(0),
        )
        .optional()
        .map_err(sql)?;
    if collision.is_some() {
        return Err(conflict("同一日期下 slug 已存在"));
    }
    insert_or_update_pack(&c, &input, Some(id))?;
    Ok(Json(pack_value(&c, id)?))
}

#[derive(Clone, Debug)]
struct PreparedImage {
    path: PathBuf,
    width: u32,
    height: u32,
    mime: String,
    bytes: Option<Vec<u8>>,
    upload_name: Option<String>,
}

fn png_dimensions(bytes: &[u8]) -> Option<(u32, u32)> {
    if bytes.len() >= 24 && bytes[..8] == [137, 80, 78, 71, 13, 10, 26, 10] && &bytes[12..16] == b"IHDR" {
        return Some((
            u32::from_be_bytes([bytes[16], bytes[17], bytes[18], bytes[19]]),
            u32::from_be_bytes([bytes[20], bytes[21], bytes[22], bytes[23]]),
        ));
    }
    None
}

fn jpeg_dimensions(bytes: &[u8]) -> Option<(u32, u32)> {
    if bytes.len() < 4 || bytes[0] != 0xff || bytes[1] != 0xd8 {
        return None;
    }
    let mut pos = 2;
    while pos + 9 < bytes.len() {
        if bytes[pos] != 0xff {
            pos += 1;
            continue;
        }
        let marker = bytes[pos + 1];
        pos += 2;
        if matches!(marker, 0xd8 | 0x01) {
            continue;
        }
        if pos + 2 > bytes.len() {
            return None;
        }
        let len = u16::from_be_bytes([bytes[pos], bytes[pos + 1]]) as usize;
        if len < 2 || pos + len > bytes.len() {
            return None;
        }
        if matches!(marker, 0xc0..=0xc3 | 0xc5..=0xc7 | 0xc9..=0xcb | 0xcd..=0xcf) && len >= 7 {
            return Some((
                u16::from_be_bytes([bytes[pos + 5], bytes[pos + 6]]) as u32,
                u16::from_be_bytes([bytes[pos + 3], bytes[pos + 4]]) as u32,
            ));
        }
        pos += len;
    }
    None
}

fn webp_dimensions(bytes: &[u8]) -> Option<(u32, u32)> {
    if bytes.len() < 30 || &bytes[..4] != b"RIFF" || &bytes[8..12] != b"WEBP" {
        return None;
    }
    let payload = 20;
    match &bytes[12..16] {
        b"VP8X" if bytes.len() >= payload + 10 => {
            let width = 1 + u32::from_le_bytes([bytes[payload + 4], bytes[payload + 5], bytes[payload + 6], 0]);
            let height = 1 + u32::from_le_bytes([bytes[payload + 7], bytes[payload + 8], bytes[payload + 9], 0]);
            Some((width, height))
        }
        b"VP8 " if bytes.len() >= payload + 10 && bytes[payload + 3..payload + 6] == [0x9d, 0x01, 0x2a] => {
            Some((
                (u16::from_le_bytes([bytes[payload + 6], bytes[payload + 7]]) & 0x3fff) as u32,
                (u16::from_le_bytes([bytes[payload + 8], bytes[payload + 9]]) & 0x3fff) as u32,
            ))
        }
        b"VP8L" if bytes.len() >= payload + 5 && bytes[payload] == 0x2f => {
            let bits = u32::from_le_bytes([bytes[payload + 1], bytes[payload + 2], bytes[payload + 3], bytes[payload + 4]]);
            Some((1 + (bits & 0x3fff), 1 + ((bits >> 14) & 0x3fff)))
        }
        _ => None,
    }
}

fn detect_image(bytes: &[u8]) -> Option<(&'static str, u32, u32)> {
    if let Some((width, height)) = png_dimensions(bytes) {
        return Some(("image/png", width, height));
    }
    if let Some((width, height)) = jpeg_dimensions(bytes) {
        return Some(("image/jpeg", width, height));
    }
    if let Some((width, height)) = webp_dimensions(bytes) {
        return Some(("image/webp", width, height));
    }
    None
}

fn validate_image_bytes(bytes: &[u8], label: &str) -> ApiResult<(String, u32, u32)> {
    if bytes.is_empty() {
        return Err(unprocessable(format!("图片 {label} 是空文件")));
    }
    if bytes.len() > MAX_IMAGE_BYTES {
        return Err(unprocessable(format!("图片 {label} 超过 24MB 上限")));
    }
    let Some((mime, width, height)) = detect_image(bytes) else {
        return Err(unprocessable(format!("图片 {label} 不是可识别的 PNG/JPEG/WebP 文件")));
    };
    let ratio = width as f64 / height as f64;
    if !(0.71..=0.79).contains(&ratio) {
        return Err(unprocessable(format!(
            "图片 {label} 比例不合格：当前 {width}×{height}（{ratio:.3}），图文卡必须是 3:4 竖图（0.75 ± 0.04）"
        )));
    }
    Ok((mime.to_owned(), width, height))
}

fn image_extension(mime: &str) -> &'static str {
    match mime {
        "image/png" => "png",
        "image/jpeg" => "jpg",
        "image/webp" => "webp",
        _ => "bin",
    }
}

fn sanitize_upload_name(name: &str) -> String {
    let stem: String = name
        .chars()
        .map(|ch| if ch.is_ascii_alphanumeric() || matches!(ch, '-' | '_' | '.') { ch } else { '-' })
        .collect();
    let trimmed = stem.trim_matches('.').trim_matches('-');
    if trimmed.is_empty() { "image".to_owned() } else { trimmed.chars().take(60).collect() }
}

fn prepare_path_image(raw: &str) -> ApiResult<PreparedImage> {
    if raw.trim().is_empty() || raw.contains('\0') {
        return Err(bad("图片路径不能为空"));
    }
    let path = PathBuf::from(raw.trim());
    let meta = fs::metadata(&path)
        .map_err(|_| unprocessable(format!("图片文件不存在或不可读：{}", path.display())))?;
    if !meta.is_file() || meta.len() == 0 {
        return Err(unprocessable(format!("图片文件不存在或为空：{}", path.display())));
    }
    if meta.len() as usize > MAX_IMAGE_BYTES {
        return Err(unprocessable(format!("图片超过 24MB 上限：{}", path.display())));
    }
    let bytes = fs::read(&path).map_err(|_| unprocessable(format!("图片读取失败：{}", path.display())))?;
    let (mime, width, height) = validate_image_bytes(&bytes, &path.display().to_string())?;
    let canonical = path.canonicalize().unwrap_or(path);
    Ok(PreparedImage { path: canonical, width, height, mime, bytes: None, upload_name: None })
}

fn prepare_images(req: &Value) -> ApiResult<Vec<PreparedImage>> {
    let mut out = Vec::new();
    if let Some(paths) = req.get("paths") {
        let Some(rows) = paths.as_array() else { return Err(bad("字段 paths 必须是数组")) };
        for row in rows {
            let Some(path) = row.as_str() else { return Err(bad("字段 paths 必须全部是字符串")) };
            out.push(prepare_path_image(path)?);
        }
    }
    if let Some(images) = req.get("images") {
        let Some(rows) = images.as_array() else { return Err(bad("字段 images 必须是数组")) };
        for row in rows {
            if let Some(path) = row.as_str() {
                out.push(prepare_path_image(path)?);
            } else if let Some(path) = row.get("path").and_then(Value::as_str) {
                out.push(prepare_path_image(path)?);
            } else {
                return Err(bad("images 数组项必须提供 path"));
            }
        }
    }
    if let Some(files) = req.get("files") {
        let Some(rows) = files.as_array() else { return Err(bad("字段 files 必须是数组")) };
        for row in rows {
            let name = row.get("name").and_then(Value::as_str).unwrap_or("image.png");
            let encoded = row
                .get("data_base64")
                .and_then(Value::as_str)
                .ok_or_else(|| bad("files 数组项缺少 data_base64"))?;
            let encoded = encoded.split_once(',').map(|(_, tail)| tail).unwrap_or(encoded);
            let bytes = base64::engine::general_purpose::STANDARD
                .decode(encoded)
                .map_err(|_| bad("图片 data_base64 解码失败"))?;
            let (mime, width, height) = validate_image_bytes(&bytes, name)?;
            out.push(PreparedImage {
                path: PathBuf::new(),
                width,
                height,
                mime,
                bytes: Some(bytes),
                upload_name: Some(sanitize_upload_name(name)),
            });
        }
    }
    if out.is_empty() {
        return Err(bad("请至少提供一张图片路径或上传文件"));
    }
    if out.len() > 12 {
        return Err(bad("单篇图文最多绑定 12 张卡片"));
    }
    Ok(out)
}

fn replace_images(c: &Connection, pack_id: i64, images: &[PreparedImage]) -> ApiResult<()> {
    let tx = c.unchecked_transaction().map_err(anyhow::Error::from)?;
    tx.execute("DELETE FROM social_card_images WHERE pack_id=?1", [pack_id])
        .map_err(anyhow::Error::from)?;
    let at = now();
    for (index, image) in images.iter().enumerate() {
        tx.execute(
            "INSERT INTO social_card_images(pack_id,order_index,file_path,width,height,mime,attached_at)
             VALUES (?1,?2,?3,?4,?5,?6,?7)",
            params![
                pack_id,
                index as i64 + 1,
                image.path.to_string_lossy().as_ref(),
                image.width,
                image.height,
                image.mime,
                at
            ],
        )
        .map_err(anyhow::Error::from)?;
    }
    tx.execute(
        "UPDATE social_card_packs SET status=CASE WHEN status='approved' THEN 'ready' ELSE status END,updated_at=?2 WHERE id=?1",
        params![pack_id, at],
    )
    .map_err(anyhow::Error::from)?;
    tx.commit().map_err(anyhow::Error::from)?;
    Ok(())
}

pub(crate) async fn attach_images(
    State(app): State<Arc<App>>,
    Path(id): Path<i64>,
    h: HeaderMap,
    Json(req): Json<Value>,
) -> ApiResult<Json<Value>> {
    same_host(&app, &h)?;
    let c = connection(&app.db)?;
    let pack = pack_value(&c, id)?;
    let mut images = prepare_images(&req)?;
    let upload_count = images.iter().filter(|image| image.bytes.is_some()).count();
    if upload_count > 0 {
        let root = app
            .db
            .parent()
            .unwrap_or_else(|| FsPath::new("."))
            .join("social-card-images")
            .join(pack["day"].as_str().unwrap_or_default())
            .join(pack["slug"].as_str().unwrap_or_default());
        fs::create_dir_all(&root).map_err(anyhow::Error::from)?;
        for (index, image) in images.iter_mut().enumerate() {
            let Some(bytes) = image.bytes.clone() else { continue };
            let name = image.upload_name.clone().unwrap_or_else(|| "image".to_owned());
            let path = root.join(format!("{:02}-{}.{}", index + 1, name, image_extension(&image.mime)));
            fs::write(&path, bytes).map_err(anyhow::Error::from)?;
            image.path = path;
        }
    }
    replace_images(&c, id, &images)?;
    Ok(Json(pack_value(&c, id)?))
}

fn strip_markdown(text: &str) -> String {
    text.replace("**", "").replace('`', "").trim().to_owned()
}

fn section_after<'a>(text: &'a str, marker: &str) -> Option<&'a str> {
    let start = text.find(marker)? + marker.len();
    Some(&text[start..])
}

fn parse_copy_md(raw: &str) -> ApiResult<(String, String, Vec<String>)> {
    let text = raw.replace("\r\n", "\n");
    let title_tail = section_after(&text, "**标题**：")
        .or_else(|| section_after(&text, "**标题**:"))
        .ok_or_else(|| bad("copy.md 缺少 **标题**"))?;
    let title = title_tail.lines().map(str::trim).find(|line| !line.is_empty()).unwrap_or_default();
    let body_start = text
        .find("**正文**：")
        .or_else(|| text.find("**正文**:"))
        .ok_or_else(|| bad("copy.md 缺少 **正文**"))?;
    let body_tail = &text[body_start..];
    let body_after = section_after(body_tail, "**正文**：")
        .or_else(|| section_after(body_tail, "**正文**:"))
        .unwrap_or_default();
    let body_part = body_after
        .split("**标签**")
        .next()
        .unwrap_or_default()
        .trim();
    let tags_part = text
        .split("**标签**")
        .nth(1)
        .map(|tail| tail.split_once('：').map(|(_, rest)| rest).or_else(|| tail.split_once(':').map(|(_, rest)| rest)).unwrap_or(tail))
        .unwrap_or_default();
    let tags = tags_part
        .split_whitespace()
        .map(|tag| strip_markdown(tag))
        .filter(|tag| tag.starts_with('#'))
        .collect::<Vec<_>>();
    if title.trim().is_empty() || body_part.trim().is_empty() {
        return Err(bad("copy.md 标题或正文为空"));
    }
    Ok((strip_markdown(title), strip_markdown(body_part), tags))
}

fn image_sort_key(path: &FsPath) -> Option<(u64, String)> {
    let stem = path.file_stem()?.to_str()?;
    let number = stem.strip_prefix('p')?.parse::<u64>().ok()?;
    Some((number, stem.to_owned()))
}

fn scan_import_dir(root: &FsPath, day: &str) -> Result<(Vec<(PackInput, Vec<PreparedImage>)>, Vec<Value>)> {
    let day_root = root.join(day);
    let mut imported = Vec::new();
    let mut errors = Vec::new();
    if !day_root.is_dir() {
        return Ok((imported, vec![json!({"dir":day_root.to_string_lossy(),"error":"当日图文资产目录不存在"})]));
    }
    let mut dirs = fs::read_dir(&day_root)?.collect::<std::io::Result<Vec<_>>>()?;
    dirs.sort_by_key(|entry| entry.file_name());
    for entry in dirs {
        let path = entry.path();
        if !path.is_dir() {
            continue;
        }
        let slug = entry.file_name().to_string_lossy().to_string();
        let outcome = (|| -> ApiResult<(PackInput, Vec<PreparedImage>)> {
            let copy_path = path.join("copy.md");
            let copy = fs::read_to_string(&copy_path)
                .map_err(|_| unprocessable(format!("{} 缺少可读 copy.md", slug)))?;
            let (title, body, tags) = parse_copy_md(&copy)?;
            let mut image_paths = Vec::new();
            for file in fs::read_dir(&path).map_err(anyhow::Error::from)? {
                let file = file.map_err(anyhow::Error::from)?.path();
                if file.is_file() && image_sort_key(&file).is_some() && matches!(file.extension().and_then(|x| x.to_str()).map(|x| x.to_lowercase()).as_deref(), Some("png" | "jpg" | "jpeg" | "webp")) {
                    image_paths.push(file);
                }
            }
            image_paths.sort_by_key(|path| image_sort_key(path));
            if image_paths.is_empty() {
                return Err(unprocessable(format!("{slug} 没有 p1.png 起的有序卡片图")));
            }
            let mut images = Vec::new();
            for image in &image_paths {
                images.push(prepare_path_image(&image.to_string_lossy())?);
            }
            let cards_meta = json!([]);
            validate_copy(&title, &body, &tags, &cards_meta)?;
            Ok((
                PackInput {
                    day: day.to_owned(),
                    slug: clean_slug(&slug)?,
                    source_fact: None,
                    title,
                    body,
                    tags,
                    cards_meta,
                    status: "ready".into(),
                },
                images,
            ))
        })();
        match outcome {
            Ok(row) => imported.push(row),
            Err(error) => errors.push(json!({"slug":slug,"error":error.1})),
        }
    }
    Ok((imported, errors))
}

fn upsert_imported(c: &Connection, input: &PackInput, images: &[PreparedImage]) -> ApiResult<i64> {
    let tx = c.unchecked_transaction().map_err(anyhow::Error::from)?;
    let at = now();
    tx.execute(
        "INSERT INTO social_card_packs(day,slug,source_fact,title,body,tags,cards_meta,status,created_at,updated_at)
         VALUES (?1,?2,?3,?4,?5,?6,?7,'ready',?8,?8)
         ON CONFLICT(day,slug) DO UPDATE SET source_fact=excluded.source_fact,title=excluded.title,body=excluded.body,
           tags=excluded.tags,cards_meta=excluded.cards_meta,status='ready',updated_at=excluded.updated_at",
        params![
            input.day,
            input.slug,
            input.source_fact,
            input.title,
            input.body,
            serde_json::to_string(&input.tags).map_err(anyhow::Error::from)?,
            input.cards_meta.to_string(),
            at
        ],
    )
    .map_err(anyhow::Error::from)?;
    let id: i64 = tx
        .query_row(
            "SELECT id FROM social_card_packs WHERE day=?1 AND slug=?2",
            params![input.day, input.slug],
            |r| r.get(0),
        )
        .map_err(anyhow::Error::from)?;
    tx.execute("DELETE FROM social_card_images WHERE pack_id=?1", [id])
        .map_err(anyhow::Error::from)?;
    for (index, image) in images.iter().enumerate() {
        tx.execute(
            "INSERT INTO social_card_images(pack_id,order_index,file_path,width,height,mime,attached_at)
             VALUES (?1,?2,?3,?4,?5,?6,?7)",
            params![id, index as i64 + 1, image.path.to_string_lossy().as_ref(), image.width, image.height, image.mime, at],
        )
        .map_err(anyhow::Error::from)?;
    }
    tx.commit().map_err(anyhow::Error::from)?;
    Ok(id)
}

pub(crate) async fn import_dir(
    State(app): State<Arc<App>>,
    h: HeaderMap,
    Json(req): Json<Value>,
) -> ApiResult<Json<Value>> {
    same_host(&app, &h)?;
    let day = req
        .get("day")
        .and_then(Value::as_str)
        .map(str::to_owned)
        .unwrap_or_else(business_today);
    valid_day(&day)?;
    let root = req
        .get("root")
        .and_then(Value::as_str)
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from(DEFAULT_ASSET_ROOT));
    let (imported, mut errors) = scan_import_dir(&root, &day).map_err(anyhow::Error::from)?;
    let c = connection(&app.db)?;
    let mut ids = Vec::new();
    for (input, images) in &imported {
        match upsert_imported(&c, input, images) {
            Ok(id) => ids.push(id),
            Err(error) => errors.push(json!({"slug":input.slug,"error":error.1})),
        }
    }
    Ok(Json(json!({
        "day": day,
        "root": root,
        "scanned_dirs": imported.len() + errors.len(),
        "imported": ids.len(),
        "ids": ids,
        "errors": errors,
    })))
}

fn image_row(c: &Connection, pack_id: i64, index: i64) -> ApiResult<(String, String)> {
    c.query_row(
        "SELECT file_path,mime FROM social_card_images WHERE pack_id=?1 AND order_index=?2",
        params![pack_id, index],
        |r| Ok((r.get(0)?, r.get(1)?)),
    )
    .optional()
    .map_err(sql)?
    .ok_or_else(|| invalid(StatusCode::NOT_FOUND, "没有找到这张卡片图"))
}

pub(crate) async fn image(
    State(app): State<Arc<App>>,
    Path((id, index)): Path<(i64, i64)>,
    h: HeaderMap,
) -> ApiResult<Response> {
    same_host(&app, &h)?;
    let c = connection(&app.db)?;
    let (path, mime) = image_row(&c, id, index)?;
    let path = PathBuf::from(path);
    let bytes = fs::read(&path).map_err(|_| invalid(StatusCode::NOT_FOUND, "卡片原图文件不存在或已被移走"))?;
    if bytes.is_empty() {
        return Err(invalid(StatusCode::NOT_FOUND, "卡片原图是空文件"));
    }
    Ok((
        [
            (header::CONTENT_TYPE, mime.as_str()),
            (header::X_CONTENT_TYPE_OPTIONS, "nosniff"),
            (header::CACHE_CONTROL, "private, max-age=3600"),
        ],
        bytes,
    )
        .into_response())
}

fn crc32(bytes: &[u8]) -> u32 {
    let mut crc = 0xffff_ffffu32;
    for byte in bytes {
        crc ^= u32::from(*byte);
        for _ in 0..8 {
            crc = if crc & 1 == 1 { (crc >> 1) ^ 0xedb8_8320 } else { crc >> 1 };
        }
    }
    !crc
}

fn push_u16(out: &mut Vec<u8>, value: u16) {
    out.extend_from_slice(&value.to_le_bytes());
}

fn push_u32(out: &mut Vec<u8>, value: u32) {
    out.extend_from_slice(&value.to_le_bytes());
}

fn build_zip(entries: &[(String, Vec<u8>)]) -> Result<Vec<u8>> {
    let mut out = Vec::new();
    let mut central = Vec::new();
    for (name, bytes) in entries {
        ensure!(name.is_ascii() && !name.contains(['/', '\\']) && !name.is_empty(), "ZIP 文件名无效");
        ensure!(bytes.len() <= u32::MAX as usize, "ZIP 单文件过大");
        let offset = out.len() as u32;
        let crc = crc32(bytes);
        let size = bytes.len() as u32;
        push_u32(&mut out, 0x0403_4b50);
        push_u16(&mut out, 20);
        push_u16(&mut out, 0x0800);
        push_u16(&mut out, 0);
        push_u16(&mut out, 0);
        push_u16(&mut out, 0x21);
        push_u32(&mut out, crc);
        push_u32(&mut out, size);
        push_u32(&mut out, size);
        push_u16(&mut out, name.len() as u16);
        push_u16(&mut out, 0);
        out.extend_from_slice(name.as_bytes());
        out.extend_from_slice(bytes);

        push_u32(&mut central, 0x0201_4b50);
        push_u16(&mut central, 20);
        push_u16(&mut central, 20);
        push_u16(&mut central, 0x0800);
        push_u16(&mut central, 0);
        push_u16(&mut central, 0);
        push_u16(&mut central, 0x21);
        push_u32(&mut central, crc);
        push_u32(&mut central, size);
        push_u32(&mut central, size);
        push_u16(&mut central, name.len() as u16);
        push_u16(&mut central, 0);
        push_u16(&mut central, 0);
        push_u16(&mut central, 0);
        push_u16(&mut central, 0);
        push_u32(&mut central, 0);
        push_u32(&mut central, offset);
        central.extend_from_slice(name.as_bytes());
    }
    let central_offset = out.len() as u32;
    out.extend_from_slice(&central);
    push_u32(&mut out, 0x0605_4b50);
    push_u16(&mut out, 0);
    push_u16(&mut out, 0);
    push_u16(&mut out, entries.len() as u16);
    push_u16(&mut out, entries.len() as u16);
    push_u32(&mut out, central.len() as u32);
    push_u32(&mut out, central_offset);
    push_u16(&mut out, 0);
    Ok(out)
}

fn copy_text(title: &str, body: &str, tags: &[String]) -> String {
    let tags = tags.join(" ");
    format!("{}\n\n{}\n\n{}\n", title.trim(), body.trim(), tags.trim())
}

pub(crate) async fn download_zip(
    State(app): State<Arc<App>>,
    Path(id): Path<i64>,
    h: HeaderMap,
) -> ApiResult<Response> {
    same_host(&app, &h)?;
    let c = connection(&app.db)?;
    let pack = pack_value(&c, id)?;
    let images = pack["images"].as_array().cloned().unwrap_or_default();
    if images.is_empty() {
        return Err(conflict("这条图文包尚未挂图，不能打包下载"));
    }
    let mut entries = Vec::new();
    for (position, image) in images.iter().enumerate() {
        let path = image["file_path"].as_str().unwrap_or_default();
        let bytes = fs::read(path)
            .map_err(|_| conflict(&format!("第 {} 张卡片原图不存在或已被移走", position + 1)))?;
        if bytes.is_empty() {
            return Err(conflict(&format!("第 {} 张卡片原图是空文件", position + 1)));
        }
        let ext = image_extension(image["mime"].as_str().unwrap_or_default());
        entries.push((format!("{:02}-p{}.{}", position + 1, position + 1, ext), bytes));
    }
    let tags = pack["tags"]
        .as_array()
        .cloned()
        .unwrap_or_default()
        .into_iter()
        .filter_map(|tag| tag.as_str().map(str::to_owned))
        .collect::<Vec<_>>();
    entries.push((
        "copy.txt".to_owned(),
        copy_text(pack["title"].as_str().unwrap_or_default(), pack["body"].as_str().unwrap_or_default(), &tags).into_bytes(),
    ));
    let zip = build_zip(&entries).map_err(anyhow::Error::from)?;
    let disposition = format!("attachment; filename=\"social-card-{id}.zip\"");
    Ok((
        [
            (header::CONTENT_TYPE, "application/zip"),
            (header::CONTENT_DISPOSITION, disposition.as_str()),
            (header::X_CONTENT_TYPE_OPTIONS, "nosniff"),
        ],
        zip,
    )
        .into_response())
}

pub(crate) async fn manual_status(
    State(app): State<Arc<App>>,
    Path(id): Path<i64>,
    h: HeaderMap,
    Json(req): Json<Value>,
) -> ApiResult<Json<Value>> {
    same_host(&app, &h)?;
    let platform = req.get("platform").and_then(Value::as_str).unwrap_or_default();
    if !matches!(platform, "xhs" | "douyin") {
        return Err(bad("platform 必须是 xhs 或 douyin"));
    }
    let published = req
        .get("published")
        .and_then(Value::as_bool)
        .ok_or_else(|| bad("缺少布尔字段 published"))?;
    let url = clean_optional_text(req.get("url"), "url", 500)?;
    let c = connection(&app.db)?;
    pack_value(&c, id)?;
    let at = published.then(now);
    let changed = if platform == "xhs" {
        c.execute(
            "UPDATE social_card_packs SET xhs_published_at=?2,xhs_note_url=?3,updated_at=?4 WHERE id=?1",
            params![id, at, url, now()],
        )
    } else {
        c.execute(
            "UPDATE social_card_packs SET douyin_published_at=?2,douyin_note_url=?3,updated_at=?4 WHERE id=?1",
            params![id, at, url, now()],
        )
    }
    .map_err(sql)?;
    if changed != 1 {
        return Err(invalid(StatusCode::NOT_FOUND, "没有找到这条图文包"));
    }
    Ok(Json(pack_value(&c, id)?))
}

pub(crate) async fn read_one(
    State(app): State<Arc<App>>,
    Path(id): Path<i64>,
    h: HeaderMap,
) -> ApiResult<Json<Value>> {
    same_host(&app, &h)?;
    let c = connection(&app.db)?;
    Ok(Json(pack_value(&c, id)?))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn test_png(width: u32, height: u32) -> Vec<u8> {
        let mut out = vec![137, 80, 78, 71, 13, 10, 26, 10];
        out.extend_from_slice(&13u32.to_be_bytes());
        out.extend_from_slice(b"IHDR");
        out.extend_from_slice(&width.to_be_bytes());
        out.extend_from_slice(&height.to_be_bytes());
        out.extend_from_slice(&[8, 6, 0, 0, 0]);
        out.extend_from_slice(&[1, 2, 3, 4]);
        out
    }

    fn db() -> crate::pool::Conn {
        static SEQ: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
        let id = SEQ.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        let path = std::env::temp_dir().join(format!("ym-social-cards-test-{}-{id}.sqlite", std::process::id()));
        connection(&path).unwrap()
    }

    fn input(day: &str, slug: &str) -> PackInput {
        PackInput {
            day: day.into(),
            slug: slug.into(),
            source_fact: None,
            title: "改图不再糊字".into(),
            body: "SOUL.md 与 Qwen-Image-3.5 实测，单张 $0.012，仓库 1.55 万星。".into(),
            tags: vec!["#AI工具".into()],
            cards_meta: json!([]),
            status: "approved".into(),
        }
    }

    #[test]
    fn non_34_image_is_rejected_and_valid_image_accepted() {
        let good = test_png(1080, 1440);
        let (_, width, height) = validate_image_bytes(&good, "good.png").unwrap();
        assert_eq!((width, height), (1080, 1440));
        let bad = test_png(1440, 1440);
        let err = validate_image_bytes(&bad, "bad.png").unwrap_err();
        assert!(err.1.contains("3:4"), "unexpected error: {}", err.1);
        assert!(err.1.contains("1440×1440"), "unexpected error: {}", err.1);
        let err = validate_image_bytes(&[], "empty.png").unwrap_err();
        assert!(err.1.contains("空文件"), "unexpected error: {}", err.1);
    }

    #[test]
    fn manual_status_platforms_are_independent_and_toggle_persistent() {
        let c = db();
        let id = insert_or_update_pack(&c, &input("2027-01-02", "status-test"), None).unwrap();
        let at = || chrono::Utc::now().to_rfc3339();
        c.execute(
            "UPDATE social_card_packs SET xhs_published_at=?2,xhs_note_url='https://example.test/note' WHERE id=?1",
            params![id, at()],
        )
        .unwrap();
        let xhs = pack_value(&c, id).unwrap();
        assert!(xhs["xhs_published_at"].is_string());
        assert!(xhs["douyin_published_at"].is_null());
        c.execute(
            "UPDATE social_card_packs SET douyin_published_at=?2,douyin_note_url=NULL WHERE id=?1",
            params![id, at()],
        )
        .unwrap();
        let both = pack_value(&c, id).unwrap();
        assert!(both["xhs_published_at"].is_string());
        assert!(both["douyin_published_at"].is_string());
        c.execute("UPDATE social_card_packs SET xhs_published_at=NULL,xhs_note_url=NULL WHERE id=?1", [id])
            .unwrap();
        let douyin_only = pack_value(&c, id).unwrap();
        assert!(douyin_only["xhs_published_at"].is_null());
        assert!(douyin_only["douyin_published_at"].is_string());
    }

    #[test]
    fn zip_names_are_ordered_copy_exists_and_bytes_match() {
        let entries = vec![
            ("01-p1.png".to_owned(), test_png(1080, 1440)),
            ("02-p2.png".to_owned(), test_png(1080, 1440)),
            ("copy.txt".to_owned(), copy_text("标题", "正文", &["#标签".into()]).into_bytes()),
        ];
        let zip = build_zip(&entries).unwrap();
        let mut offset = 0usize;
        let mut decoded = Vec::new();
        while offset + 30 <= zip.len() && zip[offset..offset + 4] == [0x50, 0x4b, 0x03, 0x04] {
            let compressed_size = u32::from_le_bytes(zip[offset + 18..offset + 22].try_into().unwrap()) as usize;
            let name_len = u16::from_le_bytes(zip[offset + 26..offset + 28].try_into().unwrap()) as usize;
            let extra_len = u16::from_le_bytes(zip[offset + 28..offset + 30].try_into().unwrap()) as usize;
            let name_start = offset + 30;
            let name = String::from_utf8(zip[name_start..name_start + name_len].to_vec()).unwrap();
            let data_start = name_start + name_len + extra_len;
            let data = zip[data_start..data_start + compressed_size].to_vec();
            decoded.push((name, data));
            offset = data_start + compressed_size;
        }
        assert_eq!(decoded.len(), entries.len());
        assert_eq!(
            decoded.iter().map(|(name, _)| name.as_str()).collect::<Vec<_>>(),
            vec!["01-p1.png", "02-p2.png", "copy.txt"]
        );
        for ((name, actual), (expected_name, expected)) in decoded.iter().zip(entries.iter()) {
            assert_eq!(name, expected_name);
            assert_eq!(actual, expected);
        }
        assert!(zip[offset..offset + 4] == [0x50, 0x4b, 0x01, 0x02], "central directory must follow file data");
    }

    #[test]
    fn copy_md_parser_reads_first_batch_shape() {
        let raw = "（复制发布用）\n\n**标题**：测试标题\n\n**正文**：\n\n第一行 **重点** `SOUL.md`。\n\n**标签**：\n\n`#AI工具 #开源项目`\n";
        let (title, body, tags) = parse_copy_md(raw).unwrap();
        assert_eq!(title, "测试标题");
        assert!(body.contains("第一行 重点 SOUL.md。"), "unexpected body: {body}");
        assert_eq!(tags, vec!["#AI工具", "#开源项目"]);
    }

    #[test]
    fn import_dir_scans_copy_and_orders_34_images() {
        let root = std::env::temp_dir().join(format!("ym-social-import-test-{}-{}", std::process::id(), chrono::Utc::now().timestamp_nanos_opt().unwrap_or_default()));
        let day = "2027-01-02";
        let pack = root.join(day).join("01-test-pack");
        fs::create_dir_all(&pack).unwrap();
        fs::write(pack.join("copy.md"), "（复制发布用）\n\n**标题**：导入标题\n\n**正文**：\n\n导入正文，SOUL.md 可正常出现。\n\n**标签**：\n\n`#AI工具 #开源项目`\n").unwrap();
        fs::write(pack.join("p2.png"), test_png(1080, 1440)).unwrap();
        fs::write(pack.join("p1.png"), test_png(1080, 1440)).unwrap();
        let (rows, errors) = scan_import_dir(&root, day).unwrap();
        assert!(errors.is_empty(), "unexpected errors: {errors:?}");
        assert_eq!(rows.len(), 1);
        let (input, images) = &rows[0];
        assert_eq!(input.slug, "01-test-pack");
        assert_eq!(input.title, "导入标题");
        assert_eq!(input.tags, vec!["#AI工具", "#开源项目"]);
        assert!(input.body.contains("SOUL.md"), "unexpected body: {}", input.body);
        assert_eq!(images.len(), 2);
        assert!(images[0].path.ends_with("p1.png"), "first image out of order: {:?}", images[0].path);
        assert!(images[1].path.ends_with("p2.png"), "second image out of order: {:?}", images[1].path);
        assert_eq!((images[0].width, images[0].height), (1080, 1440));

        let c = db();
        let id = upsert_imported(&c, input, images).unwrap();
        let stored = images_for_pack(&c, id).unwrap();
        assert_eq!(stored.len(), 2);
        assert!(stored[0]["file_path"].as_str().unwrap().ends_with("p1.png"));
        assert!(stored[1]["file_path"].as_str().unwrap().ends_with("p2.png"));
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn handoff_gate_validates_supplied_revision_body_not_stale_clean_pack_body() {
        let c = db();
        let input = input("2027-01-02", "gate-live-body");
        insert_or_update_pack(&c, &input, None).unwrap();
        let err = validate_gate_for_fact(
            &c,
            "2027-01-02",
            "gate-live-body",
            "改图不再糊字",
            "正文临时改成 https://example.com 外链",
        ).unwrap_err();
        assert!(err.to_string().contains("https://"), "unexpected error: {err}");
    }

    #[test]
    fn draft_copy_change_resets_signed_pack_to_draft_for_rereview() {
        let c = db();
        let id = insert_or_update_pack(&c, &input("2027-01-02", "edit-test"), None).unwrap();
        sync_draft_copy(
            &c,
            "2027-01-02",
            "edit-test",
            "改图不再糊字",
            "FLUX 3 新正文，仓库 1.55 万星。",
            Some(&json!(["#AI工具"])),
            Some(&json!([])),
        ).unwrap();
        let pack = pack_value(&c, id).unwrap();
        assert_eq!(pack["status"], "draft");
        assert!(pack["body"].as_str().unwrap().contains("FLUX 3"));
    }

    #[test]
    fn review_state_sync_never_regresses_ready_pack() {
        let c = db();
        let id = insert_or_update_pack(&c, &input("2027-01-02", "state-test"), None).unwrap();
        c.execute("UPDATE social_card_packs SET status='ready' WHERE id=?1", [id]).unwrap();
        sync_review_state(&c, "2027-01-02", "state-test", "approved").unwrap();
        let status: String = c.query_row("SELECT status FROM social_card_packs WHERE id=?1", [id], |r| r.get(0)).unwrap();
        assert_eq!(status, "ready");
    }

    #[test]
    fn review_state_sync_can_return_unfinished_pack_to_draft() {
        let c = db();
        let id = insert_or_update_pack(&c, &input("2027-01-02", "reject-test"), None).unwrap();
        sync_review_state(&c, "2027-01-02", "reject-test", "draft").unwrap();
        let status: String = c.query_row("SELECT status FROM social_card_packs WHERE id=?1", [id], |r| r.get(0)).unwrap();
        assert_eq!(status, "draft");
    }
}
