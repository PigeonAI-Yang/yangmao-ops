// 官网博客发布与同步台账：X 长文同步单、web 原创发布闭环、公开 URL 只读核验
// 与 sitemap 新鲜度观测。工作台只登记公开事实与任务闭环，不写 yangmao-web。
use crate::{connection, connection_read, invalid, same_host, valid_day, ApiError, ApiResult, App};
use anyhow::{ensure, Result};
use axum::{
    extract::{Path as Route, Query, State},
    http::{HeaderMap, StatusCode},
    Json,
};
use chrono::{DateTime, Duration, NaiveDate, Utc};
use rusqlite::{params, params_from_iter, Connection, OptionalExtension, TransactionBehavior};
use serde::Deserialize;
use serde_json::{json, Value};
use std::sync::{Arc, Mutex, OnceLock};

pub(crate) const ZH_PREFIX: &str = "https://ymtuan.live/blog/";
pub(crate) const EN_PREFIX: &str = "https://ymtuan.live/en/blog/";
const SITEMAP_URL: &str = "https://ymtuan.live/sitemap.xml";
const FRESHNESS_TTL: Duration = Duration::minutes(10);

fn now() -> String {
    Utc::now().to_rfc3339()
}

fn sql(e: rusqlite::Error) -> ApiError {
    anyhow::Error::from(e).into()
}

pub(crate) fn schema(c: &Connection) -> Result<()> {
    c.execute_batch(
        "CREATE TABLE IF NOT EXISTS website_publications(
          id INTEGER PRIMARY KEY,
          source_kind TEXT NOT NULL CHECK(source_kind IN ('x_article_sync','web_original')),
          source_day TEXT NOT NULL,
          source_fact TEXT NOT NULL,
          source_channel TEXT NOT NULL,
          title TEXT NOT NULL,
          x_post_url TEXT,
          slug TEXT,
          zh_url TEXT,
          en_url TEXT,
          zh_published_at TEXT,
          en_published_at TEXT,
          verified_at TEXT,
          verification_mode TEXT CHECK(verification_mode IN ('live_http','recorded') OR verification_mode IS NULL),
          role_work_id INTEGER REFERENCES role_work(id),
          actor TEXT,
          note TEXT,
          status TEXT NOT NULL CHECK(status IN ('pending_sync','zh_published','published')),
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
        CREATE UNIQUE INDEX IF NOT EXISTS ux_website_publications_source
          ON website_publications(source_day,source_fact,source_channel);
        CREATE UNIQUE INDEX IF NOT EXISTS ux_website_publications_x_url
          ON website_publications(source_day,source_fact,x_post_url)
          WHERE x_post_url IS NOT NULL;
        CREATE INDEX IF NOT EXISTS ix_website_publications_status
          ON website_publications(status,source_day);
        CREATE INDEX IF NOT EXISTS ix_website_publications_role
          ON website_publications(role_work_id);
        CREATE TABLE IF NOT EXISTS website_daily_video_syncs(
          id INTEGER PRIMARY KEY,
          day TEXT NOT NULL UNIQUE,
          title_zh TEXT NOT NULL,
          title_en TEXT NOT NULL DEFAULT '',
          title_zh_hant TEXT NOT NULL DEFAULT '',
          role_work_id INTEGER NOT NULL REFERENCES role_work(id),
          status TEXT NOT NULL CHECK(status IN ('pending_sync','published')),
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS ix_website_daily_video_syncs_status
          ON website_daily_video_syncs(status,day);
        CREATE TABLE IF NOT EXISTS website_daily_video_sync_platforms(
          sync_id INTEGER NOT NULL REFERENCES website_daily_video_syncs(id),
          day TEXT NOT NULL,
          platform TEXT NOT NULL,
          job_id INTEGER NOT NULL,
          published_url TEXT NOT NULL,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          PRIMARY KEY(day,platform)
        );",
    )?;
    Ok(())
}

#[derive(Clone, Debug)]
struct PublicationRow {
    id: i64,
    source_kind: String,
    source_day: String,
    source_fact: String,
    source_channel: String,
    title: String,
    x_post_url: Option<String>,
    slug: Option<String>,
    zh_url: Option<String>,
    en_url: Option<String>,
    zh_published_at: Option<String>,
    en_published_at: Option<String>,
    verified_at: Option<String>,
    verification_mode: Option<String>,
    role_work_id: Option<i64>,
    actor: Option<String>,
    note: Option<String>,
    status: String,
    created_at: String,
    updated_at: String,
}

fn publication_from_row(r: &rusqlite::Row<'_>) -> rusqlite::Result<PublicationRow> {
    Ok(PublicationRow {
        id: r.get(0)?,
        source_kind: r.get(1)?,
        source_day: r.get(2)?,
        source_fact: r.get(3)?,
        source_channel: r.get(4)?,
        title: r.get(5)?,
        x_post_url: r.get(6)?,
        slug: r.get(7)?,
        zh_url: r.get(8)?,
        en_url: r.get(9)?,
        zh_published_at: r.get(10)?,
        en_published_at: r.get(11)?,
        verified_at: r.get(12)?,
        verification_mode: r.get(13)?,
        role_work_id: r.get(14)?,
        actor: r.get(15)?,
        note: r.get(16)?,
        status: r.get(17)?,
        created_at: r.get(18)?,
        updated_at: r.get(19)?,
    })
}

const PUBLICATION_COLS: &str = "id,source_kind,source_day,source_fact,source_channel,title,x_post_url,slug,zh_url,en_url,zh_published_at,en_published_at,verified_at,verification_mode,role_work_id,actor,note,status,created_at,updated_at";

fn publication_by_id(c: &Connection, id: i64) -> rusqlite::Result<Option<PublicationRow>> {
    c.query_row(
        &format!("SELECT {PUBLICATION_COLS} FROM website_publications WHERE id=?1"),
        [id],
        publication_from_row,
    ).optional()
}

fn publication_json(row: &PublicationRow) -> Value {
    json!({
        "id": row.id,
        "source_kind": row.source_kind,
        "source_label": if row.source_kind == "x_article_sync" { "X 长文同步" } else { "站内原创" },
        "source_day": row.source_day,
        "source_fact": row.source_fact,
        "source_channel": row.source_channel,
        "title": row.title,
        "x_post_url": row.x_post_url,
        "slug": row.slug,
        "zh_url": row.zh_url,
        "en_url": row.en_url,
        "zh_published_at": row.zh_published_at,
        "en_published_at": row.en_published_at,
        "verified_at": row.verified_at,
        "verification_mode": row.verification_mode,
        "role_work_id": row.role_work_id,
        "actor": row.actor,
        "note": row.note,
        "status": row.status,
        "created_at": row.created_at,
        "updated_at": row.updated_at,
    })
}

fn insert_assigned_role_task(
    c: &Connection,
    day: &str,
    request_key: &str,
    kind: &str,
    title: &str,
    brief: &str,
    fact: &str,
    assignee: &str,
    recipient: &str,
) -> Result<i64> {
    if let Some(id) = c.query_row(
        "SELECT id FROM role_work WHERE day=?1 AND request_key=?2",
        params![day, request_key],
        |r| r.get::<_, i64>(0),
    ).optional()? {
        return Ok(id);
    }
    let at = now();
    c.execute(
        "INSERT INTO role_work(day,request_key,kind,title,brief,fact,dispatcher,assignee,recipient,state,created_at)
         VALUES (?1,?2,?3,?4,?5,?6,'CEO',?7,?8,'assigned',?9)",
        params![day, request_key, kind, title, brief, fact, assignee, recipient, at],
    )?;
    let id = c.last_insert_rowid();
    c.execute(
        "INSERT INTO role_work_events(task_id,action,actor,at) VALUES (?1,'assign','CEO',?2)",
        params![id, at],
    )?;
    Ok(id)
}

fn emit_sync_required(c: &Connection, publication_id: i64, row: &PublicationRow) -> Result<()> {
    crate::workbench_webhooks::emit_tx_keyed(
        c,
        "website.sync_required",
        &row.source_day,
        &format!("website-publication-{publication_id}"),
        &row.title,
        "web",
        "写手",
        json!({
            "publication_id": publication_id,
            "source_kind": row.source_kind,
            "source_day": row.source_day,
            "source_fact": row.source_fact,
            "x_post_url": row.x_post_url,
            "role_work_id": row.role_work_id,
            "pull_hint": "/api/website-blog",
        }),
        Some(&format!("website.sync_required:{}:{}:{}", row.source_day, row.source_fact, row.source_channel)),
    )?;
    Ok(())
}

pub(crate) fn ensure_x_article_sync_tx(
    c: &Connection,
    day: &str,
    fact: &str,
    title: &str,
    x_post_url: &str,
) -> Result<(i64, i64, bool)> {
    if let Some((id, role)) = c.query_row(
        "SELECT id,role_work_id FROM website_publications
         WHERE source_day=?1 AND source_fact=?2 AND source_channel='x_article'",
        params![day, fact],
        |r| Ok((r.get::<_, i64>(0)?, r.get::<_, Option<i64>>(1)?)),
    ).optional()? {
        return Ok((id, role.unwrap_or(0), false));
    }
    let clean_title = if title.trim().is_empty() { fact } else { title.trim() };
    let role = insert_assigned_role_task(
        c,
        day,
        &format!("website:xsync:{fact}"),
        "website_sync",
        &format!("{clean_title} · 官网双语同步单"),
        &format!("X 长文已发布，需同步到 ymtuan.live/blog 中英双语；原帖 {x_post_url}"),
        fact,
        "写手",
        "CEO",
    )?;
    let at = now();
    c.execute(
        "INSERT INTO website_publications(
          source_kind,source_day,source_fact,source_channel,title,x_post_url,role_work_id,status,created_at,updated_at
         ) VALUES ('x_article_sync',?1,?2,'x_article',?3,?4,?5,'pending_sync',?6,?6)",
        params![day, fact, clean_title, x_post_url, role, at],
    )?;
    let id = c.last_insert_rowid();
    let row = publication_by_id(c, id)?.expect("inserted website publication");
    emit_sync_required(c, id, &row)?;
    Ok((id, role, true))
}

fn non_empty(value: Option<&str>) -> Option<String> {
    value
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
}

fn first_line(value: &str) -> Option<String> {
    value
        .lines()
        .map(str::trim)
        .find(|s| !s.is_empty())
        .map(str::to_owned)
}

fn latin_title_candidate(value: Option<String>) -> Option<String> {
    value.filter(|s| {
        let latin = s.chars().filter(|c| c.is_ascii_alphabetic()).count();
        let cjk = s
            .chars()
            .filter(|c| ('\u{4e00}'..='\u{9fff}').contains(c))
            .count();
        latin >= 4 && latin > cjk
    })
}

fn daily_video_title_parts(payload: &Value) -> (String, String, String) {
    let meta = &payload["daily_video"];
    let meta_zh = non_empty(meta["title_zh"].as_str());
    let meta_en = non_empty(meta["title_en"].as_str())
        .or_else(|| latin_title_candidate(non_empty(meta["x_first_line"].as_str())))
        .or_else(|| latin_title_candidate(payload["text"].as_str().and_then(first_line)))
        .unwrap_or_default();
    let meta_hant = non_empty(meta["title_zh_hant"].as_str());
    let payload_title = non_empty(payload["title"].as_str())
        .or_else(|| non_empty(payload["shortTitle"].as_str()))
        .or_else(|| payload["text"].as_str().and_then(first_line));
    let zh = meta_zh
        .or_else(|| payload_title.clone())
        .unwrap_or_else(|| "羊毛团日报".to_owned());
    let hant = meta_hant
        .or_else(|| non_empty(payload["title"].as_str()))
        .unwrap_or_else(|| zh.clone());
    (zh, meta_en, hant)
}

fn daily_video_platform_rows(c: &Connection, day: &str) -> rusqlite::Result<Vec<(String, String)>> {
    let mut q = c.prepare(
        "SELECT platform,published_url FROM website_daily_video_sync_platforms WHERE day=?1 ORDER BY platform",
    )?;
    let rows = q.query_map([day], |r| {
        Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))
    })?;
    rows.collect()
}

fn daily_video_brief(
    day: &str,
    title_zh: &str,
    title_en: &str,
    title_hant: &str,
    links: &[(String, String)],
) -> String {
    let mut out = format!(
        "日报视频已有平台发布成功，请更新 yangmao-web 的 src/data/published-videos.ts，让官网 /videos 出现 {day} 这期。\n\
         业务日：{day}\n中文标题：{title_zh}\n英文标题：{}\nYouTube 繁体标题：{}\n\
         要求：新增/更新 id 为 daily-{day} 的条目；publishedAt 使用业务日；标题和摘要保持双语，publish.json 未提供英文标题时请按日报内容补译；不要改动 yangmao-ops。\n\
         已确认平台链接：",
        if title_en.is_empty() { "（publish.json 未提供，需补译）" } else { title_en },
        if title_hant.is_empty() { "（未提供）" } else { title_hant },
    );
    for (platform, url) in links {
        out.push_str(&format!("\n- {platform}: {url}"));
    }
    out.push_str(
        "\n后续平台发布成功时工作台会补齐本任务与台账链接；同一 day+platform 不重复派生。",
    );
    out
}

fn daily_video_sync_json(c: &Connection, id: i64) -> rusqlite::Result<Option<Value>> {
    let row = c.query_row(
        "SELECT id,day,title_zh,title_en,title_zh_hant,role_work_id,status,created_at,updated_at
         FROM website_daily_video_syncs WHERE id=?1",
        [id],
        |r| Ok((
            r.get::<_, i64>(0)?,
            r.get::<_, String>(1)?,
            r.get::<_, String>(2)?,
            r.get::<_, String>(3)?,
            r.get::<_, String>(4)?,
            r.get::<_, i64>(5)?,
            r.get::<_, String>(6)?,
            r.get::<_, String>(7)?,
            r.get::<_, String>(8)?,
        )),
    ).optional()?;
    let Some((
        id,
        day,
        title_zh,
        title_en,
        title_hant,
        role_work_id,
        status,
        created_at,
        updated_at,
    )) = row
    else {
        return Ok(None);
    };
    let links = daily_video_platform_rows(c, &day)?
        .into_iter()
        .map(|(platform, url)| json!({"platform":platform,"published_url":url}))
        .collect::<Vec<_>>();
    let role = c
        .query_row(
            "SELECT assignee,recipient,state,brief FROM role_work WHERE id=?1",
            [role_work_id],
            |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, String>(2)?,
                    r.get::<_, String>(3)?,
                ))
            },
        )
        .optional()?;
    Ok(Some(json!({
        "id": id,
        "source_kind": "daily_video",
        "day": day,
        "title_zh": title_zh,
        "title_en": title_en,
        "title_zh_hant": title_hant,
        "role_work_id": role_work_id,
        "status": status,
        "platforms": links,
        "role_assignee": role.as_ref().map(|r| r.0.clone()),
        "role_recipient": role.as_ref().map(|r| r.1.clone()),
        "role_state": role.as_ref().map(|r| r.2.clone()),
        "role_brief": role.as_ref().map(|r| r.3.clone()),
        "created_at": created_at,
        "updated_at": updated_at,
    })))
}

pub(crate) fn ensure_daily_video_sync_tx(
    c: &Connection,
    day: &str,
    platform: &str,
    job_id: i64,
    published_url: &str,
    payload: &Value,
) -> Result<(i64, i64, bool)> {
    ensure!(
        !published_url.trim().is_empty(),
        "日报视频官网同步缺 published_url"
    );
    let (title_zh, title_en, title_hant) = daily_video_title_parts(payload);
    let at = now();
    let existing = c
        .query_row(
            "SELECT id,role_work_id FROM website_daily_video_syncs WHERE day=?1",
            [day],
            |r| Ok((r.get::<_, i64>(0)?, r.get::<_, i64>(1)?)),
        )
        .optional()?;
    let (sync_id, role_id, created) = if let Some((id, role)) = existing {
        (id, role, false)
    } else {
        let role = insert_assigned_role_task(
            c,
            day,
            &format!("website:video-sync:{day}"),
            "website_sync",
            &format!("{title_zh} · 官网 /videos 同步单"),
            "日报视频发布成功，官网 /videos 待更新；平台链接正在登记。",
            &format!("daily-video-{day}"),
            "写手",
            "CEO",
        )?;
        c.execute(
            "INSERT INTO website_daily_video_syncs(day,title_zh,title_en,title_zh_hant,role_work_id,status,created_at,updated_at)
             VALUES (?1,?2,?3,?4,?5,'pending_sync',?6,?6)",
            params![day, title_zh, title_en, title_hant, role, at],
        )?;
        (c.last_insert_rowid(), role, true)
    };

    c.execute(
        "INSERT INTO website_daily_video_sync_platforms(sync_id,day,platform,job_id,published_url,created_at,updated_at)
         VALUES (?1,?2,?3,?4,?5,?6,?6)
         ON CONFLICT(day,platform) DO UPDATE SET
           sync_id=excluded.sync_id,
           job_id=excluded.job_id,
           published_url=excluded.published_url,
           updated_at=excluded.updated_at",
        params![sync_id, day, platform, job_id, published_url.trim(), at],
    )?;
    c.execute(
        "UPDATE website_daily_video_syncs SET
           title_zh=CASE WHEN trim(title_zh)='' OR title_zh='羊毛团日报' THEN ?2 ELSE title_zh END,
           title_en=CASE WHEN trim(title_en)='' THEN ?3 ELSE title_en END,
           title_zh_hant=CASE WHEN trim(title_zh_hant)='' THEN ?4 ELSE title_zh_hant END,
           updated_at=?5
         WHERE id=?1",
        params![sync_id, title_zh, title_en, title_hant, at],
    )?;
    let (sync_title_zh, sync_title_en, sync_title_hant) = c.query_row(
        "SELECT title_zh,title_en,title_zh_hant FROM website_daily_video_syncs WHERE id=?1",
        [sync_id],
        |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, String>(2)?,
            ))
        },
    )?;
    let links = daily_video_platform_rows(c, day)?;
    let brief = daily_video_brief(
        day,
        &sync_title_zh,
        &sync_title_en,
        &sync_title_hant,
        &links,
    );
    c.execute(
        "UPDATE role_work SET brief=?2 WHERE id=?1",
        params![role_id, brief],
    )?;
    if created {
        crate::workbench_webhooks::emit_tx_keyed(
            c,
            "website.sync_required",
            day,
            &format!("daily-video-sync-{sync_id}"),
            &sync_title_zh,
            "web",
            "写手",
            json!({
                "daily_video_sync_id": sync_id,
                "source_kind": "daily_video",
                "source_day": day,
                "title_zh": sync_title_zh,
                "title_en": sync_title_en,
                "title_zh_hant": sync_title_hant,
                "role_work_id": role_id,
                "platforms": links.iter().map(|(platform,url)| json!({"platform":platform,"published_url":url})).collect::<Vec<_>>(),
                "pull_hint": "/api/website-blog",
            }),
            Some(&format!("website.sync_required:daily-video:{day}")),
        )?;
    }
    Ok((sync_id, role_id, created))
}

pub(crate) fn ensure_web_original_tx(
    c: &Connection,
    day: &str,
    fact: &str,
    title: &str,
    role_work_id: i64,
) -> Result<(i64, bool)> {
    if let Some(id) = c.query_row(
        "SELECT id FROM website_publications
         WHERE source_day=?1 AND source_fact=?2 AND source_channel='web'",
        params![day, fact],
        |r| r.get::<_, i64>(0),
    ).optional()? {
        return Ok((id, false));
    }
    let role_kind: String = c.query_row(
        "SELECT kind FROM role_work WHERE id=?1 AND day=?2",
        params![role_work_id, day],
        |r| r.get(0),
    )?;
    ensure!(role_kind == "website_publish", "web 原创登记必须关联 website_publish 任务");
    let clean_title = if title.trim().is_empty() { fact } else { title.trim() };
    let at = now();
    c.execute(
        "INSERT INTO website_publications(
          source_kind,source_day,source_fact,source_channel,title,role_work_id,status,created_at,updated_at
         ) VALUES ('web_original',?1,?2,'web',?3,?4,'pending_sync',?5,?5)",
        params![day, fact, clean_title, role_work_id, at],
    )?;
    let id = c.last_insert_rowid();
    let row = publication_by_id(c, id)?.expect("inserted website publication");
    emit_sync_required(c, id, &row)?;
    Ok((id, true))
}

pub(crate) fn canonical_x_status_url(post: Option<&str>, outcome: Option<&str>) -> Option<String> {
    let from_url = outcome.and_then(|url| {
        let rest = url.trim().strip_prefix("https://x.com/ymtuanlive/status/")?;
        let id = rest.split(['/', '?', '#']).next()?;
        (id.len() >= 6 && id.len() <= 25 && id.bytes().all(|b| b.is_ascii_digit())).then(|| id.to_owned())
    });
    let id = from_url.or_else(|| {
        let p = post?.trim();
        (p.len() >= 6 && p.len() <= 25 && p.bytes().all(|b| b.is_ascii_digit())).then(|| p.to_owned())
    })?;
    Some(format!("https://x.com/ymtuanlive/status/{id}"))
}

pub(crate) fn dispatch_title(payload: &str, fact: &str) -> String {
    serde_json::from_str::<Value>(payload)
        .ok()
        .and_then(|v| {
            v.pointer("/material/title")
                .or_else(|| v.pointer("/article/title"))
                .or_else(|| v.get("title"))
                .and_then(Value::as_str)
                .map(str::to_owned)
        })
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| fact.to_owned())
}

pub(crate) fn scan_published_x_articles_tx(
    c: &Connection,
    start_day: &str,
    end_day: &str,
) -> Result<Value> {
    let mut candidates: Vec<(String, String, String, String)> = Vec::new();
    {
        let mut q = c.prepare(
            "SELECT day,fact,payload,post,outcome FROM x_local_dispatch
             WHERE channel='x_article' AND day>=?1 AND day<=?2
               AND state IN ('published','awaiting_quote_closure','quote_redelivering','awaiting_reconciliation')
               AND post IS NOT NULL AND post<>''",
        )?;
        let rows = q.query_map(params![start_day, end_day], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, String>(2)?,
                r.get::<_, Option<String>>(3)?,
                r.get::<_, Option<String>>(4)?,
            ))
        })?.collect::<rusqlite::Result<Vec<_>>>()?;
        for (day, fact, payload, post, outcome) in rows {
            let outcome_url = outcome
                .as_deref()
                .and_then(|raw| serde_json::from_str::<Value>(raw).ok())
                .and_then(|v| v.get("url").and_then(Value::as_str).map(str::to_owned));
            if let Some(url) = canonical_x_status_url(post.as_deref(), outcome_url.as_deref()) {
                candidates.push((day, fact.clone(), dispatch_title(&payload, &fact), url));
            }
        }
    }
    {
        let mut q = c.prepare(
            "SELECT f.day,f.fact,f.public_url,
                    COALESCE((SELECT v.title FROM draft_versions v
                      WHERE v.day=f.day AND v.fact=f.fact AND v.channel='x_article'
                      ORDER BY v.rev DESC LIMIT 1),f.fact)
             FROM firefox_article_work f
             WHERE f.day>=?1 AND f.day<=?2 AND f.public_url IS NOT NULL AND f.public_url<>''",
        )?;
        let rows = q.query_map(params![start_day, end_day], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, String>(2)?,
                r.get::<_, String>(3)?,
            ))
        })?.collect::<rusqlite::Result<Vec<_>>>()?;
        for (day, fact, public_url, title) in rows {
            if let Some(url) = canonical_x_status_url(None, Some(&public_url)) {
                candidates.push((day, fact, title, url));
            }
        }
    }
    let mut seen = std::collections::BTreeSet::new();
    let mut scanned = 0;
    let mut created = 0;
    let mut existing = 0;
    let mut rows = Vec::new();
    for (day, fact, title, url) in candidates {
        if !seen.insert((day.clone(), fact.clone())) {
            continue;
        }
        scanned += 1;
        let (id, role, made) = ensure_x_article_sync_tx(c, &day, &fact, &title, &url)?;
        if made { created += 1; } else { existing += 1; }
        rows.push(json!({"id":id,"role_work_id":role,"day":day,"fact":fact,"x_post_url":url,"created":made}));
    }
    Ok(json!({"scanned":scanned,"created":created,"existing":existing,"rows":rows}))
}

fn validate_blog_url(raw: &str, english: bool) -> ApiResult<(String, String)> {
    let url = raw.trim();
    let prefix = if english { EN_PREFIX } else { ZH_PREFIX };
    if url.len() > 500 || url.bytes().any(|b| b <= 32) {
        return Err(invalid(StatusCode::BAD_REQUEST, "官网公开 URL 含空白或超长"));
    }
    let Some(slug) = url.strip_prefix(prefix) else {
        return Err(invalid(
            StatusCode::BAD_REQUEST,
            if english {
                "英文官网链接必须严格使用 https://ymtuan.live/en/blog/<slug>"
            } else {
                "中文官网链接必须严格使用 https://ymtuan.live/blog/<slug>"
            },
        ));
    };
    if slug.is_empty()
        || slug.len() > 200
        || slug.ends_with('/')
        || slug.contains(['/', '?', '#', '\\'])
        || slug.bytes().any(|b| b <= 32)
    {
        return Err(invalid(StatusCode::BAD_REQUEST, "官网博客 slug 必须是 canonical 单段路径"));
    }
    Ok((url.to_owned(), slug.to_owned()))
}

fn existing_slug(url: Option<&str>, english: bool) -> Option<String> {
    let prefix = if english { EN_PREFIX } else { ZH_PREFIX };
    url?.strip_prefix(prefix).map(str::to_owned)
}

#[derive(Clone, Debug, Default)]
pub(crate) struct RecordInput {
    pub actor: String,
    pub zh_url: Option<String>,
    pub en_url: Option<String>,
    pub verify_live: bool,
    pub note: Option<String>,
}

fn close_role_work_tx(c: &Connection, row: &PublicationRow, actor: &str, at: &str) -> rusqlite::Result<bool> {
    let Some(task) = row.role_work_id else { return Ok(false) };
    let Some((state, assignee, recipient)) = c.query_row(
        "SELECT state,assignee,recipient FROM role_work WHERE id=?1",
        [task],
        |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?, r.get::<_, String>(2)?)),
    ).optional()? else { return Ok(false) };
    if state == "received" {
        return Ok(false);
    }
    let deliver_actor = if state == "assigned" || state == "claimed" { actor } else { assignee.as_str() };
    c.execute(
        "INSERT OR IGNORE INTO role_work_events(task_id,action,actor,at) VALUES (?1,'claim',?2,?3)",
        params![task, actor, at],
    )?;
    c.execute(
        "INSERT OR IGNORE INTO role_work_events(task_id,action,actor,at) VALUES (?1,'deliver',?2,?3)",
        params![task, deliver_actor, at],
    )?;
    c.execute(
        "INSERT OR IGNORE INTO role_work_events(task_id,action,actor,at) VALUES (?1,'receive',?2,?3)",
        params![task, recipient, at],
    )?;
    c.execute(
        "UPDATE role_work SET state='received',result=?2,artifact=?3 WHERE id=?1",
        params![
            task,
            format!("官网双语公开 URL 已登记：{} / {}", row.zh_url.as_deref().unwrap_or(""), row.en_url.as_deref().unwrap_or("")),
            format!("website-publication:{}", row.id),
        ],
    )?;
    Ok(true)
}

pub(crate) fn record_with_verifier(
    c: &mut Connection,
    id: i64,
    input: &RecordInput,
    verify: &mut dyn FnMut(&str) -> Result<()>,
) -> ApiResult<Value> {
    let actor = input.actor.trim();
    if actor.is_empty() || actor.chars().count() > 100 {
        return Err(invalid(StatusCode::BAD_REQUEST, "actor 必填且不超过 100 字"));
    }
    if input.note.as_deref().is_some_and(|n| n.chars().count() > 2000) {
        return Err(invalid(StatusCode::BAD_REQUEST, "note 不超过 2000 字"));
    }
    let old = publication_by_id(c, id)
        .map_err(sql)?
        .ok_or_else(|| invalid(StatusCode::NOT_FOUND, "官网博客台账记录不存在"))?;
    if input.zh_url.is_none() && input.en_url.is_none() {
        return Err(invalid(StatusCode::BAD_REQUEST, "至少登记一个官网公开 URL"));
    }
    let mut new_zh = old.zh_url.clone();
    let mut new_en = old.en_url.clone();
    let mut zh_slug = None;
    let mut en_slug = None;
    if let Some(raw) = input.zh_url.as_deref() {
        let (url, slug) = validate_blog_url(raw, false)?;
        new_zh = Some(url);
        zh_slug = Some(slug);
    }
    if let Some(raw) = input.en_url.as_deref() {
        let (url, slug) = validate_blog_url(raw, true)?;
        new_en = Some(url);
        en_slug = Some(slug);
    }
    let final_zh_slug = zh_slug.clone().or_else(|| existing_slug(new_zh.as_deref(), false));
    let final_en_slug = en_slug.clone().or_else(|| existing_slug(new_en.as_deref(), true));
    if let (Some(zh), Some(en)) = (&final_zh_slug, &final_en_slug) {
        if zh != en {
            return Err(invalid(StatusCode::CONFLICT, "中英官网链接必须使用同一个 slug"));
        }
    }
    if input.verify_live {
        for url in [new_zh.as_deref(), new_en.as_deref()].into_iter().flatten() {
            if let Err(e) = verify(url) {
                return Err(invalid(
                    StatusCode::CONFLICT,
                    &format!("公开 URL 只读核验未通过，已停下未入账：{e}"),
                ));
            }
        }
    }

    let at = now();
    let urls_changed = new_zh != old.zh_url || new_en != old.en_url;
    let status = if new_zh.is_some() && new_en.is_some() {
        "published"
    } else if new_zh.is_some() {
        "zh_published"
    } else {
        "pending_sync"
    };
    let stamp_evidence = input.verify_live || urls_changed;
    let verification_mode = if input.verify_live {
        Some("live_http".to_owned())
    } else if urls_changed {
        Some("recorded".to_owned())
    } else {
        old.verification_mode.clone()
    };
    let verified_at = if stamp_evidence { Some(at.clone()) } else { old.verified_at.clone() };
    let zh_at = if new_zh.is_some() { old.zh_published_at.clone().or(Some(at.clone())) } else { None };
    let en_at = if new_en.is_some() { old.en_published_at.clone().or(Some(at.clone())) } else { None };
    let slug = final_zh_slug.or(final_en_slug).or(old.slug.clone());
    let note = input.note.clone().or_else(|| old.note.clone());
    let changed = urls_changed
        || status != old.status
        || note != old.note
        || verification_mode != old.verification_mode
        || verified_at != old.verified_at
        || actor != old.actor.as_deref().unwrap_or("");

    let mut next = old.clone();
    next.zh_url = new_zh;
    next.en_url = new_en;
    next.slug = slug;
    next.status = status.to_owned();
    next.zh_published_at = zh_at;
    next.en_published_at = en_at;
    next.verified_at = verified_at;
    next.verification_mode = verification_mode;
    next.actor = Some(actor.to_owned());
    next.note = note;
    next.updated_at = at.clone();

    let tx = c.transaction_with_behavior(TransactionBehavior::Immediate).map_err(sql)?;
    if changed {
        tx.execute(
            "UPDATE website_publications SET slug=?2,zh_url=?3,en_url=?4,zh_published_at=?5,en_published_at=?6,
               verified_at=?7,verification_mode=?8,actor=?9,note=?10,status=?11,updated_at=?12 WHERE id=?1",
            params![
                id, next.slug, next.zh_url, next.en_url, next.zh_published_at, next.en_published_at,
                next.verified_at, next.verification_mode, next.actor, next.note, next.status, next.updated_at,
            ],
        ).map_err(sql)?;
    }
    let mut closed = false;
    let mut emitted = false;
    if next.status == "published" && old.status != "published" {
        closed = close_role_work_tx(&tx, &next, actor, &at).map_err(sql)?;
        emitted = crate::workbench_webhooks::emit_tx_keyed(
            &tx,
            "website.published",
            &next.source_day,
            &format!("website-publication-{id}"),
            &next.title,
            "web",
            "CEO",
            json!({
                "publication_id": id,
                "source_kind": next.source_kind,
                "source_fact": next.source_fact,
                "slug": next.slug,
                "zh_url": next.zh_url,
                "en_url": next.en_url,
                "role_work_id": next.role_work_id,
                "actor": actor,
                "pull_hint": "/api/website-blog",
            }),
            Some(&format!("website.published:{id}:{}", next.slug.clone().unwrap_or_default())),
        ).map_err(anyhow::Error::from)?;
    }
    tx.commit().map_err(sql)?;
    let mut out = publication_json(&next);
    out["changed"] = json!(changed);
    out["role_work_closed"] = json!(closed);
    out["event_emitted"] = json!(emitted);
    out["next_action"] = json!(match next.status.as_str() {
        "published" => "done",
        "zh_published" => "补英文译本",
        _ => "登记中文公开链接",
    });
    Ok(out)
}

fn tag_value<'a>(block: &'a str, tag: &str) -> Option<&'a str> {
    let open = format!("<{tag}>");
    let close = format!("</{tag}>");
    let start = block.find(&open)? + open.len();
    let end = block[start..].find(&close)? + start;
    Some(block[start..end].trim())
}

#[derive(Default)]
struct SitemapShape {
    zh_slugs: std::collections::BTreeSet<String>,
    en_slugs: std::collections::BTreeSet<String>,
    latest_zh: Option<NaiveDate>,
}

fn parse_sitemap(xml: &str) -> SitemapShape {
    let mut out = SitemapShape::default();
    for block in xml.split("<url>").skip(1) {
        let block = block.split("</url>").next().unwrap_or(block);
        let Some(loc) = tag_value(block, "loc") else { continue };
        let lastmod = tag_value(block, "lastmod")
            .and_then(|v| NaiveDate::parse_from_str(v.get(..10).unwrap_or(v), "%Y-%m-%d").ok());
        let (slug, english) = if let Some(slug) = loc.strip_prefix(ZH_PREFIX) {
            (slug, false)
        } else if let Some(slug) = loc.strip_prefix(EN_PREFIX) {
            (slug, true)
        } else {
            continue;
        };
        if slug.is_empty() || slug.ends_with('/') || slug.contains(['/', '?', '#']) {
            continue;
        }
        if english {
            out.en_slugs.insert(slug.to_owned());
        } else {
            out.zh_slugs.insert(slug.to_owned());
            if let Some(date) = lastmod {
                if out.latest_zh.is_none_or(|old| date > old) {
                    out.latest_zh = Some(date);
                }
            }
        }
    }
    out
}

pub(crate) fn freshness_payload(
    c: &Connection,
    xml: Result<String>,
    now: DateTime<Utc>,
) -> Result<Value> {
    let pending_sync_count: i64 = c.query_row(
        "SELECT COUNT(*) FROM website_publications WHERE status='pending_sync'",
        [], |r| r.get(0),
    )?;
    let zh_only_count: i64 = c.query_row(
        "SELECT COUNT(*) FROM website_publications WHERE status='zh_published'",
        [], |r| r.get(0),
    )?;
    let published_count: i64 = c.query_row(
        "SELECT COUNT(*) FROM website_publications WHERE status='published'",
        [], |r| r.get(0),
    )?;
    let mut out = json!({
        "source": SITEMAP_URL,
        "fetched_at": now.to_rfc3339(),
        "pending_sync_count": pending_sync_count,
        "zh_only_count": zh_only_count,
        "published_count": published_count,
    });
    match xml {
        Err(e) => {
            out["reachable"] = json!(false);
            out["error"] = json!(e.to_string());
        }
        Ok(body) => {
            let shape = parse_sitemap(&body);
            let gap: Vec<String> = shape.zh_slugs.difference(&shape.en_slugs).cloned().collect();
            let bj_today = (now + Duration::hours(8)).date_naive();
            let stale = shape.latest_zh.map(|d| (bj_today - d).num_days().max(0));
            out["reachable"] = json!(true);
            out["latest_blog_date"] = shape.latest_zh.map(|d| d.to_string()).into();
            out["blog_stale_days"] = stale.into();
            out["zh_blog_count"] = json!(shape.zh_slugs.len());
            out["en_blog_count"] = json!(shape.en_slugs.len());
            out["en_gap_count"] = json!(gap.len());
            out["en_gap_slugs"] = json!(gap.into_iter().take(20).collect::<Vec<_>>());
        }
    }
    Ok(out)
}

#[derive(Default)]
pub(crate) struct FreshnessCache {
    cached: Option<(DateTime<Utc>, Value)>,
}

impl FreshnessCache {
    pub(crate) fn get_or_refresh(
        &mut self,
        c: &Connection,
        refresh: bool,
        now: DateTime<Utc>,
        fetcher: &mut dyn FnMut() -> Result<String>,
    ) -> Result<Value> {
        if !refresh {
            if let Some((at, body)) = &self.cached {
                if now.signed_duration_since(*at) < FRESHNESS_TTL {
                    let mut hit = body.clone();
                    hit["cache_hit"] = json!(true);
                    return Ok(hit);
                }
            }
        }
        let fetched = fetcher();
        match freshness_payload(c, fetched, now) {
            Ok(mut body) => {
                let failed = body["reachable"] == false;
                body["cache_hit"] = json!(false);
                if !failed {
                    self.cached = Some((now, body.clone()));
                } else if let Some((_, prior)) = &self.cached {
                    let mut stale = prior.clone();
                    stale["reachable"] = json!(false);
                    stale["cache_hit"] = json!(true);
                    stale["stale_cache"] = json!(true);
                    stale["error"] = body["error"].clone();
                    return Ok(stale);
                }
                Ok(body)
            }
            Err(e) => Err(e),
        }
    }
}

#[derive(Debug, Deserialize, Default)]
pub(crate) struct ListQuery {
    day: Option<String>,
    status: Option<String>,
    limit: Option<i64>,
}

fn list_payload(c: &Connection, q: &ListQuery) -> rusqlite::Result<Value> {
    let mut summary = json!({"pending_sync":0,"zh_published":0,"published":0,"total":0,"daily_video_total":0,"daily_video_pending_sync":0});
    let total: i64 = c.query_row("SELECT COUNT(*) FROM website_publications", [], |r| r.get(0))?;
    summary["total"] = json!(total);
    let mut counts = c.prepare("SELECT status,COUNT(*) FROM website_publications GROUP BY status")?;
    let count_rows = counts.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?)))?;
    for row in count_rows {
        let (status, count) = row?;
        if summary.get(&status).is_some() {
            summary[&status] = json!(count);
        }
    }

    let mut day_counts: std::collections::BTreeMap<String, [i64; 4]> = std::collections::BTreeMap::new();
    let mut day_stmt = c.prepare("SELECT source_day,status,COUNT(*) FROM website_publications GROUP BY source_day,status")?;
    let day_rows = day_stmt.query_map([], |r| {
        Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?, r.get::<_, i64>(2)?))
    })?;
    for row in day_rows {
        let (day, status, count) = row?;
        let entry = day_counts.entry(day).or_insert([0, 0, 0, 0]);
        entry[0] += count;
        match status.as_str() {
            "pending_sync" => entry[1] += count,
            "zh_published" => entry[2] += count,
            "published" => entry[3] += count,
            _ => {}
        }
    }
    let by_day: Vec<Value> = day_counts
        .into_iter()
        .rev()
        .map(|(day, counts)| json!({
            "day": day,
            "total": counts[0],
            "pending_sync": counts[1],
            "zh_published": counts[2],
            "published": counts[3],
        }))
        .collect();

    let mut clauses = Vec::new();
    let mut values = Vec::new();
    if let Some(day) = q.day.as_deref() {
        clauses.push("source_day=?");
        values.push(day.to_owned());
    }
    if let Some(status) = q.status.as_deref().filter(|s| *s != "all") {
        clauses.push("status=?");
        values.push(status.to_owned());
    }
    let where_sql = if clauses.is_empty() { String::new() } else { format!(" WHERE {}", clauses.join(" AND ")) };
    let total_matching: i64 = c.query_row(
        &format!("SELECT COUNT(*) FROM website_publications{where_sql}"),
        params_from_iter(values.iter()),
        |r| r.get(0),
    )?;
    let mut stmt = c.prepare(&format!(
        "SELECT {PUBLICATION_COLS} FROM website_publications{where_sql} ORDER BY source_day DESC,id DESC"
    ))?;
    let rows = stmt.query_map(params_from_iter(values.iter()), publication_from_row)?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    let limit = q.limit.unwrap_or(200).clamp(1, 500) as usize;
    let items = rows
        .iter()
        .take(limit)
        .map(|row| {
            let mut item = publication_json(row);
            if let Some(role) = row.role_work_id {
                let work = c.query_row(
                    "SELECT assignee,recipient,state FROM role_work WHERE id=?1",
                    [role],
                    |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?, r.get::<_, String>(2)?)),
                ).optional()?;
                if let Some((assignee, recipient, state)) = work {
                    item["role_assignee"] = json!(assignee);
                    item["role_recipient"] = json!(recipient);
                    item["role_state"] = json!(state);
                }
            }
            Ok(item)
        })
        .collect::<rusqlite::Result<Vec<Value>>>()?;

    let video_total: i64 = c.query_row("SELECT COUNT(*) FROM website_daily_video_syncs", [], |r| r.get(0))?;
    let video_pending: i64 = c.query_row(
        "SELECT COUNT(*) FROM website_daily_video_syncs WHERE status='pending_sync'",
        [],
        |r| r.get(0),
    )?;
    summary["daily_video_total"] = json!(video_total);
    summary["daily_video_pending_sync"] = json!(video_pending);
    let video_ids: Vec<i64> = if let Some(day) = q.day.as_deref() {
        let mut video_stmt = c.prepare(
            "SELECT id FROM website_daily_video_syncs WHERE day=?1 ORDER BY day DESC,id DESC",
        )?;
        let ids = video_stmt
            .query_map([day], |r| r.get::<_, i64>(0))?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        ids
    } else {
        let mut video_stmt = c.prepare(
            "SELECT id FROM website_daily_video_syncs ORDER BY day DESC,id DESC LIMIT ?1",
        )?;
        let ids = video_stmt
            .query_map([limit as i64], |r| r.get::<_, i64>(0))?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        ids
    };
    let mut daily_video_syncs = Vec::new();
    for id in video_ids {
        if let Some(row) = daily_video_sync_json(c, id)? {
            daily_video_syncs.push(row);
        }
    }
    Ok(json!({"summary":summary,"by_day":by_day,"total_matching":total_matching,"limit":limit,"items":items,"daily_video_syncs":daily_video_syncs}))
}

pub(crate) async fn read(
    State(app): State<Arc<App>>,
    h: HeaderMap,
    Query(q): Query<ListQuery>,
) -> ApiResult<Json<Value>> {
    same_host(&app, &h)?;
    if let Some(day) = q.day.as_deref() {
        valid_day(day)?;
    }
    if let Some(status) = q.status.as_deref() {
        if !matches!(status, "pending_sync" | "zh_published" | "published" | "all") {
            return Err(invalid(StatusCode::BAD_REQUEST, "status 只能是 pending_sync/zh_published/published/all"));
        }
    }
    let c = connection_read(&app.db).map_err(anyhow::Error::from)?;
    Ok(Json(list_payload(&c, &q).map_err(sql)?))
}

fn sitemap_body(page: crate::public_read::PublicTextPage) -> Result<String> {
    ensure!(page.status == 200, "sitemap HTTP 状态 {}，不是可解析的 200 页面", page.status);
    Ok(page.body)
}

pub(crate) async fn freshness(
    State(app): State<Arc<App>>,
    h: HeaderMap,
    Query(q): Query<std::collections::BTreeMap<String, String>>,
) -> ApiResult<Json<Value>> {
    same_host(&app, &h)?;
    let c = connection_read(&app.db).map_err(anyhow::Error::from)?;
    let refresh = matches!(q.get("refresh").map(String::as_str), Some("1" | "true" | "yes"));
    static CACHE: OnceLock<Mutex<FreshnessCache>> = OnceLock::new();
    let cache = CACHE.get_or_init(|| Mutex::new(FreshnessCache::default()));
    let now = Utc::now();
    let mut fetcher = || {
        crate::public_read::get_https_text(SITEMAP_URL).and_then(sitemap_body)
    };
    let body = cache.lock().unwrap().get_or_refresh(&c, refresh, now, &mut fetcher)
        .map_err(anyhow::Error::from)?;
    Ok(Json(body))
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct BackfillRequest {
    start_day: Option<String>,
    end_day: Option<String>,
}

pub(crate) async fn backfill(
    State(app): State<Arc<App>>,
    h: HeaderMap,
    Json(input): Json<Value>,
) -> ApiResult<Json<Value>> {
    same_host(&app, &h)?;
    let req: BackfillRequest = if input.is_null() {
        BackfillRequest { start_day: None, end_day: None }
    } else {
        serde_json::from_value(input).map_err(|e| invalid(StatusCode::BAD_REQUEST, &format!("回填请求格式无效：{e}")))?
    };
    let end = req.end_day.unwrap_or_else(|| (Utc::now() + Duration::hours(8)).format("%Y-%m-%d").to_string());
    let start = req.start_day.unwrap_or_else(|| {
        let end_date = NaiveDate::parse_from_str(&end, "%Y-%m-%d").unwrap_or_else(|_| (Utc::now() + Duration::hours(8)).date_naive());
        (end_date - Duration::days(30)).format("%Y-%m-%d").to_string()
    });
    valid_day(&start)?;
    valid_day(&end)?;
    if start > end {
        return Err(invalid(StatusCode::BAD_REQUEST, "start_day 不能晚于 end_day"));
    }
    let mut c = connection(&app.db).map_err(anyhow::Error::from)?;
    let tx = c.transaction_with_behavior(TransactionBehavior::Immediate).map_err(sql)?;
    let out = scan_published_x_articles_tx(&tx, &start, &end).map_err(anyhow::Error::from)?;
    tx.commit().map_err(sql)?;
    Ok(Json(json!({"start_day":start,"end_day":end,"result":out})))
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct RecordRequest {
    actor: String,
    zh_url: Option<String>,
    en_url: Option<String>,
    verify_live: Option<bool>,
    note: Option<String>,
}

fn parse_record(input: Value) -> ApiResult<RecordInput> {
    let req: RecordRequest = serde_json::from_value(input)
        .map_err(|e| invalid(StatusCode::BAD_REQUEST, &format!("登记请求格式无效：{e}")))?;
    Ok(RecordInput {
        actor: req.actor,
        zh_url: req.zh_url,
        en_url: req.en_url,
        verify_live: req.verify_live.unwrap_or(true),
        note: req.note,
    })
}

fn verify_live_public_url(url: &str) -> Result<()> {
    let page = crate::public_read::get_https_text(url)?;
    ensure!(page.status == 200, "HTTP 状态 {}，不是可公开核验的 200 页面", page.status);
    let probe = page.body.chars().take(4096).collect::<String>().to_ascii_lowercase();
    ensure!(
        !probe.contains("cf-chl") && !probe.contains("attention required") && !probe.contains("access denied")
            && !probe.contains("<title>404") && !probe.contains("page not found"),
        "页面像 Cloudflare 挑战、拒绝访问或错误页"
    );
    Ok(())
}

pub(crate) async fn record(
    State(app): State<Arc<App>>,
    Route(id): Route<i64>,
    h: HeaderMap,
    Json(input): Json<Value>,
) -> ApiResult<Json<Value>> {
    same_host(&app, &h)?;
    let input = parse_record(input)?;
    let mut c = connection(&app.db).map_err(anyhow::Error::from)?;
    let mut verifier = verify_live_public_url;
    let out = record_with_verifier(&mut c, id, &input, &mut verifier)?;
    Ok(Json(out))
}

pub(crate) async fn record_for_task(
    State(app): State<Arc<App>>,
    Route((day, task)): Route<(String, i64)>,
    h: HeaderMap,
    Json(input): Json<Value>,
) -> ApiResult<Json<Value>> {
    same_host(&app, &h)?;
    valid_day(&day)?;
    let input = parse_record(input)?;
    let mut c = connection(&app.db).map_err(anyhow::Error::from)?;
    let id: i64 = c.query_row(
        "SELECT id FROM website_publications WHERE role_work_id=?1 AND source_day=?2",
        params![task, day],
        |r| r.get(0),
    ).optional().map_err(sql)?
        .ok_or_else(|| invalid(StatusCode::NOT_FOUND, "这张任务没有关联网站博客台账"))?;
    let mut verifier = verify_live_public_url;
    let out = record_with_verifier(&mut c, id, &input, &mut verifier)?;
    Ok(Json(out))
}


#[cfg(test)]
mod tests {
    use super::*;
    use crate::connection;
    use rusqlite::params;
    use std::path::Path;

    fn db() -> crate::pool::Conn {
        connection(Path::new(":memory:")).unwrap()
    }

    fn seed_dispatch(c: &Connection, task: i64, day: &str, fact: &str, state: &str, post: &str, title: &str) {
        let payload = json!({"material":{"title":title,"blocks":[]}}).to_string();
        let outcome = json!({"url":format!("https://x.com/ymtuanlive/status/{post}")}).to_string();
        c.execute(
            "INSERT INTO x_local_dispatch(task,day,fact,channel,rev,digest,actor,account,object,profile,origin,due,granted,state,intent,payload,post,outcome,updated)
             VALUES (?1,?2,?3,'x_article',1,'digest','CEO','@ymtuanlive','direct:article-workbench','','https://x.com',?4,?4,?5,?4,?6,?7,?8,?4)",
            params![task, day, fact, format!("{day}T10:00:00+08:00"), state, payload, post, outcome],
        ).unwrap();
    }

    #[test]
    fn daily_video_title_parts_uses_x_first_line_as_english_only_when_latin() {
        let payload = json!({
            "daily_video": {
                "title_zh": "中文标题",
                "title_zh_hant": "繁體標題",
                "x_first_line": "OpenAI resets free credits again"
            }
        });
        let (_, title_en, _) = daily_video_title_parts(&payload);
        assert_eq!(title_en, "OpenAI resets free credits again");

        let explicit = json!({
            "daily_video": {
                "title_zh": "中文标题",
                "title_en": "Explicit English title",
                "x_first_line": "Other English first line"
            }
        });
        assert_eq!(daily_video_title_parts(&explicit).1, "Explicit English title");

        let chinese_first_line = json!({
            "daily_video": {
                "title_zh": "中文标题",
                "x_first_line": "OpenAI 连着 4 天重置额度，今天还有哪些 AI 羊毛"
            }
        });
        assert_eq!(daily_video_title_parts(&chinese_first_line).1, "");
    }

    #[test]
    fn x_article_confirmation_derives_website_sync_idempotently() {
        let c = db();
        seed_dispatch(&c, 41, "2026-12-20", "P-XSYNC-01", "published", "1234567890123456789", "已发长文标题");
        assert_eq!(
            canonical_x_status_url(None, Some("https://x.com/ymtuanlive/status/1234567890123456789?s=20")).as_deref(),
            Some("https://x.com/ymtuanlive/status/1234567890123456789"),
        );
        assert!(canonical_x_status_url(None, Some("https://x.com/not-ymtuan/status/1234567890123456789")).is_none());
        let first = scan_published_x_articles_tx(&c, "2026-12-01", "2026-12-31").unwrap();
        assert_eq!(first["created"], 1);
        let (status, source, xurl, role): (String, String, String, i64) = c.query_row(
            "SELECT status,source_kind,x_post_url,role_work_id FROM website_publications WHERE source_fact='P-XSYNC-01'",
            [], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
        ).unwrap();
        assert_eq!(status, "pending_sync");
        assert_eq!(source, "x_article_sync");
        assert_eq!(xurl, "https://x.com/ymtuanlive/status/1234567890123456789");
        let (kind, assignee, recipient, state): (String, String, String, String) = c.query_row(
            "SELECT kind,assignee,recipient,state FROM role_work WHERE id=?1",
            [role], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
        ).unwrap();
        assert_eq!((kind.as_str(), assignee.as_str(), recipient.as_str(), state.as_str()), ("website_sync", "写手", "CEO", "assigned"));
        let events: i64 = c.query_row(
            "SELECT COUNT(*) FROM workbench_events WHERE event_type='website.sync_required'",
            [], |r| r.get(0),
        ).unwrap();
        assert_eq!(events, 1);

        let second = scan_published_x_articles_tx(&c, "2026-12-01", "2026-12-31").unwrap();
        assert_eq!(second["created"], 0);
        let publications: i64 = c.query_row("SELECT COUNT(*) FROM website_publications", [], |r| r.get(0)).unwrap();
        let tasks: i64 = c.query_row("SELECT COUNT(*) FROM role_work WHERE kind='website_sync'", [], |r| r.get(0)).unwrap();
        let events_after: i64 = c.query_row(
            "SELECT COUNT(*) FROM workbench_events WHERE event_type='website.sync_required'",
            [], |r| r.get(0),
        ).unwrap();
        assert_eq!((publications, tasks, events_after), (1, 1, 1));
    }

    fn accept_any(_: &str) -> Result<()> { Ok(()) }

    fn insert_role(c: &Connection, id: i64, kind: &str) {
        c.execute(
            "INSERT INTO role_work(id,day,request_key,kind,title,brief,fact,dispatcher,assignee,recipient,state,created_at)
             VALUES (?1,'2026-12-20',?2,?3,'标题','摘要','P-WEB-01','CEO','写手','CEO','assigned','2026-12-20T01:00:00Z')",
            params![id, format!("test-{kind}-{id}"), kind],
        ).unwrap();
    }

    fn record_input(zh: Option<&str>, en: Option<&str>, verify: bool) -> RecordInput {
        RecordInput {
            actor: "写手".into(),
            zh_url: zh.map(str::to_owned),
            en_url: en.map(str::to_owned),
            verify_live: verify,
            note: None,
        }
    }

    #[test]
    fn record_urls_validate_hard_and_progress_open_to_closed() {
        let mut c = db();
        insert_role(&c, 91, "website_publish");
        let (id, created) = ensure_web_original_tx(&c, "2026-12-20", "P-WEB-01", "网站原创标题", 91).unwrap();
        assert!(created);
        let mut accept = accept_any;
        for bad in [
            "https://example.com/blog/a",
            "http://ymtuan.live/blog/a",
            "https://x.com/ymtuanlive/status/1234567890123456789",
            "https://ymtuan.live/admin/blog/a",
            "https://ymtuan.live/en/blog/a",
        ] {
            let err = record_with_verifier(&mut c, id, &record_input(Some(bad), None, false), &mut accept).unwrap_err();
            assert_eq!(err.0, StatusCode::BAD_REQUEST, "{bad}");
        }

        let zh = record_with_verifier(
            &mut c,
            id,
            &record_input(Some("https://ymtuan.live/blog/site-original"), None, false),
            &mut accept,
        ).unwrap();
        assert_eq!(zh["status"], "zh_published");
        let state: String = c.query_row("SELECT state FROM role_work WHERE id=91", [], |r| r.get(0)).unwrap();
        assert_eq!(state, "assigned", "只登记中文时必须保持 open");

        let repeat = record_with_verifier(
            &mut c,
            id,
            &record_input(Some("https://ymtuan.live/blog/site-original"), None, false),
            &mut accept,
        ).unwrap();
        assert_eq!(repeat["changed"], false);
        let published_events_before: i64 = c.query_row(
            "SELECT COUNT(*) FROM workbench_events WHERE event_type='website.published'",
            [], |r| r.get(0),
        ).unwrap();
        assert_eq!(published_events_before, 0);

        let both = record_with_verifier(
            &mut c,
            id,
            &record_input(None, Some("https://ymtuan.live/en/blog/site-original"), false),
            &mut accept,
        ).unwrap();
        assert_eq!(both["status"], "published");
        let state: String = c.query_row("SELECT state FROM role_work WHERE id=91", [], |r| r.get(0)).unwrap();
        assert_eq!(state, "received");
        let events: i64 = c.query_row(
            "SELECT COUNT(*) FROM workbench_events WHERE event_type='website.published'",
            [], |r| r.get(0),
        ).unwrap();
        assert_eq!(events, 1);
    }

    #[test]
    fn resubmitted_existing_zh_keeps_original_receipt_and_conflicting_rewrite_is_rejected() {
        let mut c = db();
        insert_role(&c, 96, "website_publish");
        let (id, _) = ensure_web_original_tx(&c, "2026-12-20", "P-WEB-01", "网站原创标题", 96).unwrap();
        let mut accept = accept_any;
        let zh = "https://ymtuan.live/blog/site-original";
        let en = "https://ymtuan.live/en/blog/site-original";
        record_with_verifier(&mut c, id, &record_input(Some(zh), None, false), &mut accept).unwrap();
        c.execute("UPDATE website_publications SET zh_published_at='2026-12-20T02:03:04Z' WHERE id=?1", [id]).unwrap();

        let both = record_with_verifier(&mut c, id, &record_input(Some(zh), Some(en), false), &mut accept).unwrap();
        assert_eq!(both["status"], "published");
        let kept: String = c.query_row("SELECT zh_published_at FROM website_publications WHERE id=?1", [id], |r| r.get(0)).unwrap();
        assert_eq!(kept, "2026-12-20T02:03:04Z", "重复提交已有中文链接不得刷新原中文回执时间");

        let err = record_with_verifier(
            &mut c,
            id,
            &record_input(Some("https://ymtuan.live/blog/renamed"), None, false),
            &mut accept,
        ).unwrap_err();
        assert_eq!(err.0, StatusCode::CONFLICT);
        let stored: String = c.query_row("SELECT zh_url FROM website_publications WHERE id=?1", [id], |r| r.get(0)).unwrap();
        assert_eq!(stored, zh, "冲突改写不得覆盖已经核验的公开 URL");
    }

    #[test]
    fn bilingual_slug_mismatch_is_conflict() {
        let mut c = db();
        insert_role(&c, 92, "website_publish");
        let (id, _) = ensure_web_original_tx(&c, "2026-12-20", "P-WEB-01", "网站原创标题", 92).unwrap();
        let mut accept = accept_any;
        let err = record_with_verifier(
            &mut c,
            id,
            &record_input(Some("https://ymtuan.live/blog/one"), Some("https://ymtuan.live/en/blog/two"), false),
            &mut accept,
        ).unwrap_err();
        assert_eq!(err.0, StatusCode::CONFLICT);
    }

    #[test]
    fn backfill_imports_dispatch_and_legacy_firefox_without_duplicates() {
        let c = db();
        seed_dispatch(&c, 42, "2026-12-19", "P-XSYNC-02", "awaiting_quote_closure", "2234567890123456789", "自动链长文");
        insert_role(&c, 88, "article");
        c.execute(
            "INSERT INTO firefox_article_work(task,day,fact,rev,digest,object,public_url)
             VALUES (88,'2026-12-18','P-XSYNC-LEGACY',1,'digest','https://x.com/compose/articles/edit/1','https://x.com/ymtuanlive/status/3234567890123456789')",
            [],
        ).unwrap();
        c.execute(
            "INSERT INTO drafts(day,fact,channel,owner,fact_snapshot) VALUES ('2026-12-18','P-XSYNC-LEGACY','x_article','写手','{}')",
            [],
        ).unwrap();
        c.execute(
            "INSERT INTO draft_versions(day,fact,channel,rev,title,body,saved_at) VALUES ('2026-12-18','P-XSYNC-LEGACY','x_article',1,'历史长文标题','正文','2026-12-18T01:00:00Z')",
            [],
        ).unwrap();
        let out = scan_published_x_articles_tx(&c, "2026-12-01", "2026-12-31").unwrap();
        assert_eq!(out["created"], 2);
        assert_eq!(out["scanned"], 2);
        let again = scan_published_x_articles_tx(&c, "2026-12-01", "2026-12-31").unwrap();
        assert_eq!(again["created"], 0);
        let count: i64 = c.query_row("SELECT COUNT(*) FROM website_publications", [], |r| r.get(0)).unwrap();
        assert_eq!(count, 2);
    }

    #[test]
    fn list_summary_counts_full_ledger_not_page_window() {
        let mut c = db();
        {
            let tx = c.transaction_with_behavior(TransactionBehavior::Immediate).unwrap();
            for i in 0..2001 {
                tx.execute(
                    "INSERT INTO website_publications(source_kind,source_day,source_fact,source_channel,title,status,created_at,updated_at)
                     VALUES ('x_article_sync','2026-12-20',?1,'x_article','题','pending_sync','2026-12-20T01:00:00Z','2026-12-20T01:00:00Z')",
                    [format!("P-PENDING-{i}")],
                ).unwrap();
            }
            for i in 0..4 {
                tx.execute(
                    "INSERT INTO website_publications(source_kind,source_day,source_fact,source_channel,title,status,created_at,updated_at)
                     VALUES ('x_article_sync','2026-12-20',?1,'x_article','题','published','2026-12-20T01:00:00Z','2026-12-20T01:00:00Z')",
                    [format!("P-DONE-{i}")],
                ).unwrap();
            }
            tx.execute(
                "INSERT INTO role_work(id,day,request_key,kind,title,brief,fact,dispatcher,assignee,recipient,state,created_at)
                 VALUES (991,'2026-12-20','website:xsync:P-DONE-3','website_sync','官网同步','同步中英双语','P-DONE-3','CEO','写手','CEO','assigned','2026-12-20T01:00:00Z')",
                [],
            ).unwrap();
            tx.execute("UPDATE website_publications SET role_work_id=991 WHERE source_fact='P-DONE-3'", []).unwrap();
            tx.commit().unwrap();
        }
        let out = list_payload(&c, &ListQuery { day: None, status: Some("all".into()), limit: Some(10) }).unwrap();
        assert_eq!(out["summary"]["total"], 2005);
        assert_eq!(out["summary"]["pending_sync"], 2001);
        assert_eq!(out["summary"]["published"], 4);
        assert_eq!(out["by_day"][0]["day"], "2026-12-20");
        assert_eq!(out["by_day"][0]["total"], 2005);
        assert_eq!(out["by_day"][0]["pending_sync"], 2001);
        assert_eq!(out["by_day"][0]["published"], 4);
        assert_eq!(out["total_matching"], 2005);
        assert_eq!(out["items"].as_array().unwrap().len(), 10, "summary 不得被分页窗口截断");
        assert_eq!(out["items"][0]["source_fact"], "P-DONE-3");
        assert_eq!(out["items"][0]["role_assignee"], "写手");
        assert_eq!(out["items"][0]["role_state"], "assigned");
        let filtered = list_payload(&c, &ListQuery { day: None, status: Some("pending_sync".into()), limit: Some(500) }).unwrap();
        assert_eq!(filtered["total_matching"], 2001);
    }

    const SITEMAP_SAMPLE: &str = r#"<?xml version="1.0"?><urlset>
      <url><loc>https://ymtuan.live/blog/new-post</loc><lastmod>2026-12-30</lastmod></url>
      <url><loc>https://ymtuan.live/en/blog/new-post</loc><lastmod>2026-12-30</lastmod></url>
      <url><loc>https://ymtuan.live/blog/zh-only</loc><lastmod>2026-12-20</lastmod></url>
      <url><loc>https://ymtuan.live/blog/tag/AI</loc><lastmod>2026-12-31</lastmod></url>
      <url><loc>https://ymtuan.live/en/blog/tag/AI</loc><lastmod>2026-12-31</lastmod></url>
    </urlset>"#;

    #[test]
    fn sitemap_freshness_parses_counts_gap_and_stale_days() {
        let c = db();
        let now = DateTime::parse_from_rfc3339("2027-01-01T00:00:00Z").unwrap().with_timezone(&Utc);
        let out = freshness_payload(&c, Ok(SITEMAP_SAMPLE.to_owned()), now).unwrap();
        assert_eq!(out["reachable"], true);
        assert_eq!(out["latest_blog_date"], "2026-12-30");
        assert_eq!(out["blog_stale_days"], 2);
        assert_eq!(out["zh_blog_count"], 2);
        assert_eq!(out["en_blog_count"], 1);
        assert_eq!(out["en_gap_count"], 1);
        assert_eq!(out["en_gap_slugs"], json!(["zh-only"]));
    }

    #[test]
    fn sitemap_network_failure_is_fail_open() {
        let c = db();
        let now = Utc::now();
        let out = freshness_payload(&c, Err(anyhow::anyhow!("simulated network down")), now).unwrap();
        assert_eq!(out["reachable"], false);
        assert!(out["error"].as_str().unwrap().contains("simulated network down"));
        assert!(out.get("pending_sync_count").is_some());
    }

    #[test]
    fn sitemap_http_error_is_fail_open() {
        let c = db();
        let err = sitemap_body(crate::public_read::PublicTextPage {
            status: 403,
            body: String::new(),
            final_url: None,
        }).unwrap_err();
        assert!(err.to_string().contains("403"));
        let out = freshness_payload(&c, Err(err), Utc::now()).unwrap();
        assert_eq!(out["reachable"], false);
        assert!(out["error"].as_str().unwrap().contains("403"));
    }

    #[test]
    fn freshness_cache_failure_after_success_is_stale_and_explicitly_unreachable() {
        let c = db();
        let now = DateTime::parse_from_rfc3339("2027-01-01T00:00:00Z").unwrap().with_timezone(&Utc);
        let mut cache = FreshnessCache::default();
        let first = cache.get_or_refresh(&c, false, now, &mut || Ok(SITEMAP_SAMPLE.to_owned())).unwrap();
        assert_eq!(first["reachable"], true);
        let failed = cache.get_or_refresh(&c, true, now + Duration::minutes(1), &mut || {
            Err(anyhow::anyhow!("simulated refresh failure"))
        }).unwrap();
        assert_eq!(failed["stale_cache"], true);
        assert_eq!(failed["cache_hit"], true);
        assert_eq!(failed["reachable"], false, "旧缓存可 fail-open 展示，但必须如实标记本次未核验成功");
        assert_eq!(failed["latest_blog_date"], "2026-12-30");
        assert!(failed["error"].as_str().unwrap().contains("simulated refresh failure"));
    }

    #[test]
    fn freshness_cache_reuses_inside_ttl_and_refreshes_explicitly() {
        let c = db();
        let now = DateTime::parse_from_rfc3339("2027-01-01T00:00:00Z").unwrap().with_timezone(&Utc);
        let mut cache = FreshnessCache::default();
        let mut calls = 0;
        let first = cache.get_or_refresh(&c, false, now, &mut || {
            calls += 1;
            Ok(SITEMAP_SAMPLE.to_owned())
        }).unwrap();
        assert_eq!(first["cache_hit"], false);
        let second = cache.get_or_refresh(&c, false, now + Duration::minutes(5), &mut || {
            calls += 1;
            Ok(SITEMAP_SAMPLE.to_owned())
        }).unwrap();
        assert_eq!(second["cache_hit"], true);
        assert_eq!(calls, 1);
        let _third = cache.get_or_refresh(&c, true, now + Duration::minutes(6), &mut || {
            calls += 1;
            Ok(SITEMAP_SAMPLE.to_owned())
        }).unwrap();
        assert_eq!(calls, 2);
    }
}
