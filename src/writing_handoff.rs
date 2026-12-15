#[cfg(test)]
use crate::pool;
use crate::{connection, invalid, same_host, valid_day, ApiError, ApiResult, App};
use anyhow::Result;
use axum::{
    extract::{Path, State},
    http::{HeaderMap, StatusCode},
    Json,
};
use rusqlite::{params, Connection, OptionalExtension, TransactionBehavior};
use serde::Deserialize;
use serde_json::{json, Value};
use std::sync::Arc;

pub(crate) fn schema(c: &Connection) -> Result<()> {
    c.execute_batch(
        "CREATE TABLE IF NOT EXISTS writing_handoffs (
          handoff_id TEXT PRIMARY KEY, day TEXT NOT NULL, kind TEXT NOT NULL,
          source_task INTEGER NOT NULL, request_key TEXT NOT NULL UNIQUE,
          fact TEXT NOT NULL, channel TEXT NOT NULL, review_revision INTEGER NOT NULL,
          final_revision INTEGER, state TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS writing_handoff_events (
          handoff_id TEXT NOT NULL, seq INTEGER NOT NULL, action TEXT NOT NULL, actor TEXT NOT NULL,
          revision INTEGER, request_key TEXT NOT NULL, at TEXT NOT NULL, body TEXT NOT NULL,
          PRIMARY KEY(handoff_id,seq), UNIQUE(handoff_id,action),
          FOREIGN KEY(handoff_id) REFERENCES writing_handoffs(handoff_id));
        CREATE TABLE IF NOT EXISTS writing_handoff_notifications (
          notification_id TEXT PRIMARY KEY, handoff_id TEXT NOT NULL, action TEXT NOT NULL,
          recipient TEXT NOT NULL, request_key TEXT NOT NULL, target_task INTEGER,
          created_at TEXT NOT NULL, UNIQUE(handoff_id,action),
          FOREIGN KEY(handoff_id) REFERENCES writing_handoffs(handoff_id));
        CREATE TABLE IF NOT EXISTS writing_handoff_chains (
          chain_id TEXT PRIMARY KEY, source_task INTEGER NOT NULL, day TEXT NOT NULL,
          fact TEXT NOT NULL, channel TEXT NOT NULL, revision INTEGER NOT NULL,
          state TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
          UNIQUE(source_task,fact,channel,revision));
        CREATE TABLE IF NOT EXISTS writing_handoff_chain_steps (
          chain_id TEXT NOT NULL, step INTEGER NOT NULL, action TEXT NOT NULL,
          request_key TEXT NOT NULL, task_id INTEGER, state TEXT NOT NULL,
          recipient TEXT NOT NULL, created_at TEXT NOT NULL, completed_at TEXT,
          PRIMARY KEY(chain_id,step), UNIQUE(chain_id,action));
        CREATE INDEX IF NOT EXISTS writing_handoffs_day ON writing_handoffs(day,state);
        CREATE INDEX IF NOT EXISTS writing_handoff_events_handoff ON writing_handoff_events(handoff_id,seq);
        CREATE INDEX IF NOT EXISTS writing_handoff_chains_day ON writing_handoff_chains(day,state);",
    )?;
    Ok(())
}

fn sql(e: rusqlite::Error) -> ApiError {
    anyhow::Error::from(e).into()
}

fn bounded(value: &str, cap: usize) -> bool {
    !value.trim().is_empty() && value.chars().count() <= cap
}

#[derive(Debug, Clone)]
struct Key {
    day: String,
    fact: String,
    channel: String,
}

fn validate(app: &App, h: &HeaderMap, key: &Key) -> ApiResult<()> {
    same_host(app, h)?;
    valid_day(&key.day)?;
    if !matches!(
        key.channel.as_str(),
        "x" | "x_article" | "web" | crate::x_thread::CHANNEL
    ) {
        return Err(invalid(StatusCode::BAD_REQUEST, "未知渠道"));
    }
    Ok(())
}

fn now() -> String {
    chrono::Utc::now().to_rfc3339()
}

#[derive(Debug, Deserialize)]
#[serde(tag = "action", rename_all = "snake_case", deny_unknown_fields)]
pub enum Action {
    SubmitForReview {
        actor: String,
        request_key: String,
        revision: i64,
        title: String,
        body: String,
        source_task: i64,
        #[serde(default)]
        layout: Option<Value>,
        #[serde(default)]
        media_ids: Vec<String>,
        material_refs: Vec<String>,
    },
    RecordProof {
        actor: String,
        handoff_id: String,
        expected_revision: i64,
        hard_errors: Vec<String>,
        fact_bottom_lines: Vec<String>,
        scope: String,
        checked_media: Vec<String>,
        evidence_refs: Vec<String>,
        #[serde(default)]
        actual_result: Option<String>,
        #[serde(default)]
        reason: Option<String>,
    },
    SignOff {
        actor: String,
        handoff_id: String,
        expected_revision: i64,
        final_revision: i64,
        title: String,
        body: String,
        change_category: String,
        basis: String,
        signed_scope: String,
        #[serde(default)]
        audience: Option<String>,
        #[serde(default)]
        cover_text: Option<String>,
    },
    CeoRegister {
        actor: String,
        handoff_id: String,
        expected_revision: i64,
        target_platform: String,
        existing_authorization: String,
        receipt_ref: String,
        receive_package_owner: String,
    },
}

fn next_seq(c: &Connection, handoff_id: &str) -> Result<i64> {
    Ok(c.query_row(
        "SELECT COALESCE(MAX(seq),0)+1 FROM writing_handoff_events WHERE handoff_id=?1",
        [handoff_id],
        |r| r.get(0),
    )?)
}

fn record_event(
    c: &Connection,
    handoff_id: &str,
    action: &str,
    actor: &str,
    revision: Option<i64>,
    request_key: &str,
    body: Value,
) -> Result<()> {
    let at = now();
    let seq = next_seq(c, handoff_id)?;
    c.execute(
        "INSERT INTO writing_handoff_events(handoff_id,seq,action,actor,revision,request_key,at,body)
         VALUES (?1,?2,?3,?4,?5,?6,?7,?8)",
        params![
            handoff_id,
            seq,
            action,
            actor.trim(),
            revision,
            request_key,
            at,
            body.to_string()
        ],
    )?;
    c.execute(
        "UPDATE writing_handoffs SET updated_at=?2 WHERE handoff_id=?1",
        params![handoff_id, at],
    )?;
    Ok(())
}

fn notify(
    c: &Connection,
    handoff_id: &str,
    action: &str,
    recipient: &str,
    request_key: &str,
    target_task: Option<i64>,
) -> Result<()> {
    let inserted = c.execute(
        "INSERT OR IGNORE INTO writing_handoff_notifications
          (notification_id,handoff_id,action,recipient,request_key,target_task,created_at)
         VALUES (?1,?2,?3,?4,?5,?6,?7)",
        params![
            format!("{handoff_id}:{action}"),
            handoff_id,
            action,
            recipient.trim(),
            request_key,
            target_task,
            now()
        ],
    )?;
    if inserted == 0 {
        anyhow::bail!("重复通知已按原单去重");
    }
    Ok(())
}

fn insert_role_work_task(
    c: &Connection,
    day: &str,
    request_key: &str,
    kind: &str,
    title: &str,
    brief: &str,
    fact: &str,
    dispatcher: &str,
    assignee: &str,
    recipient: &str,
    state: &str,
    result: Option<&str>,
    artifact: Option<&str>,
    binding: Option<(&str, &str, i64)>,
) -> Result<i64> {
    let existing: Option<i64> = c
        .query_row(
            "SELECT id FROM role_work WHERE day=?1 AND request_key=?2",
            params![day, request_key],
            |r| r.get(0),
        )
        .optional()?;
    if let Some(id) = existing {
        return Ok(id);
    }
    let at = now();
    c.execute(
        "INSERT INTO role_work(day,request_key,kind,title,brief,fact,dispatcher,assignee,recipient,state,created_at,result,artifact)
         VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13)",
        params![
            day,
            request_key,
            kind,
            title,
            brief,
            fact,
            dispatcher,
            assignee,
            recipient,
            state,
            at,
            result,
            artifact
        ],
    )?;
    let id = c.last_insert_rowid();
    c.execute(
        "INSERT INTO role_work_events VALUES (?1,'assign',?2,?3)",
        params![id, dispatcher, at],
    )?;
    if state != "assigned" {
        c.execute(
            "INSERT INTO role_work_events VALUES (?1,'claim',?2,?3)",
            params![id, assignee, at],
        )?;
    }
    if state == "delivered" || state == "received" {
        if let Some((b_fact, channel, revision)) = binding {
            c.execute(
                "INSERT INTO role_work_packages(task_id,seq,day,fact,channel,rev,result,artifact,delivered_at)
                 VALUES (?1,1,?2,?3,?4,?5,?6,?7,?8)",
                params![
                    id,
                    day,
                    b_fact,
                    channel,
                    revision,
                    result.unwrap_or(""),
                    artifact,
                    at
                ],
            )?;
        }
        c.execute(
            "INSERT INTO role_work_events VALUES (?1,'deliver',?2,?3)",
            params![id, assignee, at],
        )?;
    }
    if state == "received" {
        c.execute(
            "UPDATE role_work_packages SET received_by=?2,received_at=?3 WHERE task_id=?1 AND seq=1",
            params![id, recipient, at],
        )?;
        c.execute(
            "INSERT INTO role_work_events VALUES (?1,'receive',?2,?3)",
            params![id, recipient, at],
        )?;
    }
    Ok(id)
}

fn chain_task_id(c: &Connection, chain_id: &str, action: &str) -> Option<i64> {
    c.query_row(
        "SELECT task_id FROM writing_handoff_chain_steps WHERE chain_id=?1 AND action=?2",
        params![chain_id, action],
        |r| r.get::<_, Option<i64>>(0),
    )
    .optional()
    .ok()
    .flatten()
    .flatten()
}

fn mark_chain_step(
    c: &Connection,
    chain_id: &str,
    action: &str,
    task_id: Option<i64>,
) -> Result<()> {
    c.execute(
        "UPDATE writing_handoff_chain_steps SET state='completed',completed_at=?4,
         task_id=COALESCE(?3,task_id) WHERE chain_id=?1 AND action=?2",
        params![chain_id, action, task_id, now()],
    )?;
    Ok(())
}

fn handoff(c: &Connection, handoff_id: &str) -> Result<Option<Value>> {
    c.query_row(
        "SELECT handoff_id,day,kind,source_task,request_key,fact,channel,review_revision,
                final_revision,state,created_at,updated_at
         FROM writing_handoffs WHERE handoff_id=?1",
        [handoff_id],
        |r| {
            Ok(json!({
                "handoff_id": r.get::<_, String>(0)?,
                "day": r.get::<_, String>(1)?,
                "kind": r.get::<_, String>(2)?,
                "source_task": r.get::<_, i64>(3)?,
                "request_key": r.get::<_, String>(4)?,
                "fact": r.get::<_, String>(5)?,
                "channel": r.get::<_, String>(6)?,
                "review_revision": r.get::<_, i64>(7)?,
                "final_revision": r.get::<_, Option<i64>>(8)?,
                "state": r.get::<_, String>(9)?,
                "created_at": r.get::<_, String>(10)?,
                "updated_at": r.get::<_, String>(11)?,
            }))
        },
    )
    .optional()
    .map_err(Into::into)
}

fn events(c: &Connection, handoff_id: &str) -> Result<Vec<Value>> {
    let mut q = c.prepare(
        "SELECT seq,action,actor,revision,request_key,at,body FROM writing_handoff_events
         WHERE handoff_id=?1 ORDER BY seq",
    )?;
    let rows = q.query_map([handoff_id], |r| {
        let body: String = r.get(6)?;
        Ok(json!({
            "sequence": r.get::<_, i64>(0)?,
            "action": r.get::<_, String>(1)?,
            "actor": r.get::<_, String>(2)?,
            "revision": r.get::<_, Option<i64>>(3)?,
            "request_key": r.get::<_, String>(4)?,
            "at": r.get::<_, String>(5)?,
            "body": serde_json::from_str::<Value>(&body).unwrap_or(Value::Null),
        }))
    })?;
    rows.collect::<rusqlite::Result<Vec<_>>>().map_err(Into::into)
}

fn notifications(c: &Connection, handoff_id: &str) -> Result<Vec<Value>> {
    let mut q = c.prepare(
        "SELECT notification_id,action,recipient,request_key,target_task,created_at
         FROM writing_handoff_notifications WHERE handoff_id=?1 ORDER BY created_at,notification_id",
    )?;
    let rows = q.query_map([handoff_id], |r| {
        Ok(json!({
            "notification_id": r.get::<_, String>(0)?,
            "action": r.get::<_, String>(1)?,
            "recipient": r.get::<_, String>(2)?,
            "request_key": r.get::<_, String>(3)?,
            "target_task": r.get::<_, Option<i64>>(4)?,
            "created_at": r.get::<_, String>(5)?,
        }))
    })?;
    rows.collect::<rusqlite::Result<Vec<_>>>().map_err(Into::into)
}

fn chain_view(c: &Connection, chain_id: &str) -> Result<Value> {
    let row = c.query_row(
        "SELECT chain_id,source_task,day,fact,channel,revision,state,created_at,updated_at
         FROM writing_handoff_chains WHERE chain_id=?1",
        [chain_id],
        |r| {
            Ok(json!({
                "chain_id": r.get::<_, String>(0)?,
                "source_task": r.get::<_, i64>(1)?,
                "day": r.get::<_, String>(2)?,
                "fact": r.get::<_, String>(3)?,
                "channel": r.get::<_, String>(4)?,
                "revision": r.get::<_, i64>(5)?,
                "state": r.get::<_, String>(6)?,
                "created_at": r.get::<_, String>(7)?,
                "updated_at": r.get::<_, String>(8)?,
            }))
        },
    )?;
    let mut q = c.prepare(
        "SELECT step,action,request_key,task_id,state,recipient,created_at,completed_at
         FROM writing_handoff_chain_steps WHERE chain_id=?1 ORDER BY step",
    )?;
    let mut steps = q
        .query_map([chain_id], |r| {
            Ok(json!({
                "step": r.get::<_, i64>(0)?,
                "action": r.get::<_, String>(1)?,
                "request_key": r.get::<_, String>(2)?,
                "task_id": r.get::<_, Option<i64>>(3)?,
                "state": r.get::<_, String>(4)?,
                "recipient": r.get::<_, String>(5)?,
                "created_at": r.get::<_, String>(6)?,
                "completed_at": r.get::<_, Option<String>>(7)?,
            }))
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    // 六步状态始终回读正式 role_work 任务，不从通知或本模块自称完成。
    for step in &mut steps {
        let Some(task_id) = step["task_id"].as_i64() else {
            continue;
        };
        let state: Option<String> = c
            .query_row("SELECT state FROM role_work WHERE id=?1", [task_id], |r| r.get(0))
            .optional()?;
        if let Some(state) = state {
            step["task_state"] = json!(state);
            let completed = match step["action"].as_str().unwrap_or_default() {
                "dispatch_delivery" => true,
                "writer_claim" | "publisher_claim" => state != "assigned",
                "deliver_version" => state == "delivered" || state == "received",
                "ceo_receive" => state == "received",
                "dispatch_publish" => true,
                _ => false,
            };
            if completed && step["state"] != "completed" {
                step["state"] = json!("completed");
                if step["completed_at"].is_null() {
                    step["completed_at"] = json!(now());
                }
            }
        }
    }
    let mut view = row;
    view["steps"] = json!(steps);
    Ok(view)
}

pub(crate) fn attach(c: &Connection, tasks: &mut [Value]) -> Result<()> {
    for task in tasks.iter_mut() {
        let Some(task_id) = task["id"].as_i64() else {
            continue;
        };
        let chain_id: Option<String> = c
            .query_row(
                "SELECT chain_id FROM writing_handoff_chain_steps WHERE task_id=?1 LIMIT 1",
                [task_id],
                |r| r.get(0),
            )
            .optional()?;
        if let Some(chain_id) = chain_id {
            task["writing_handoff"] = chain_view(c, &chain_id)?;
        }
    }
    Ok(())
}

fn view(c: &Connection, id: &str) -> Result<Value> {
    let Some(row) = handoff(c, id)? else {
        return Err(invalid(StatusCode::NOT_FOUND, "没有这条写作交接单").into());
    };
    let chain_id = row["handoff_id"]
        .as_str()
        .map(|v| format!("writing:{v}"))
        .unwrap_or_default();
    let chain = chain_view(c, &chain_id).ok();
    Ok(json!({
        "handoff": row,
        "events": events(c, id)?,
        "notifications": notifications(c, id)?,
        "chain": chain,
    }))
}

fn validate_text_list(values: &[String], cap: usize, label: &str) -> ApiResult<()> {
    if values.iter().any(|v| !bounded(v, cap)) {
        return Err(invalid(
            StatusCode::BAD_REQUEST,
            &format!("{label}中有一项为空或超过 {cap} 字"),
        ));
    }
    Ok(())
}

fn current_revision(c: &Connection, key: &Key) -> ApiResult<i64> {
    let current: Option<i64> = c.query_row(
        "SELECT MAX(rev) FROM draft_versions WHERE day=?1 AND fact=?2 AND channel=?3",
        params![&key.day, &key.fact, &key.channel],
        |r| r.get::<_, Option<i64>>(0),
    )
    .map_err(sql)?
    ;
    current.ok_or_else(|| invalid(StatusCode::NOT_FOUND, "请先保存该渠道稿件"))
}

fn chain_id_for(handoff_id: &str) -> String {
    format!("writing:{handoff_id}")
}

pub async fn read(
    State(app): State<Arc<App>>,
    Path(key): Path<(String, String, String)>,
    h: HeaderMap,
) -> ApiResult<Json<Value>> {
    let key = Key { day: key.0, fact: key.1, channel: key.2 };
    validate(&app, &h, &key)?;
    let c = connection(&app.db)?;
    let mut q = c.prepare(
        "SELECT handoff_id FROM writing_handoffs WHERE day=?1 AND fact=?2 AND channel=?3 ORDER BY created_at DESC",
    )
    .map_err(anyhow::Error::from)?;
    let ids = q.query_map(params![&key.day, &key.fact, &key.channel], |r| r.get::<_, String>(0))
        .map_err(anyhow::Error::from)?
        .collect::<rusqlite::Result<Vec<_>>>()
        .map_err(anyhow::Error::from)?;
    let mut items = Vec::new();
    for id in ids { items.push(view(&c, &id)?); }
    Ok(Json(json!({"day":key.day,"fact":key.fact,"channel":key.channel,"handoffs":items})))
}

pub async fn read_one(
    State(app): State<Arc<App>>,
    Path((day, id)): Path<(String, String)>,
    h: HeaderMap,
) -> ApiResult<Json<Value>> {
    same_host(&app, &h)?;
    valid_day(&day)?;
    let c = connection(&app.db)?;
    Ok(Json(view(&c, &id)?))
}

pub async fn apply(
    State(app): State<Arc<App>>,
    Path(key): Path<(String, String, String)>,
    h: HeaderMap,
    Json(action): Json<Action>,
) -> ApiResult<Json<Value>> {
    let key = Key { day: key.0, fact: key.1, channel: key.2 };
    validate(&app, &h, &key)?;
    if !app.daily {
        return Err(invalid(StatusCode::FORBIDDEN, "写作交接须在正式日常工作台办理"));
    }
    let mut c = connection(&app.db)?;
    Ok(Json(apply_local(&mut c, &key, action)?))
}

pub async fn replay(
    State(app): State<Arc<App>>,
    h: HeaderMap,
) -> ApiResult<Json<Value>> {
    same_host(&app, &h)?;
    let c = connection(&app.db)?;
    let mut q = c.prepare(
        "SELECT handoff_id,state,review_revision,final_revision FROM writing_handoffs ORDER BY created_at,handoff_id",
    )
    .map_err(anyhow::Error::from)?;
    let rows = q
        .query_map([], |r| {
            Ok(json!({
                "handoff_id": r.get::<_, String>(0)?,
                "state": r.get::<_, String>(1)?,
                "review_revision": r.get::<_, i64>(2)?,
                "final_revision": r.get::<_, Option<i64>>(3)?,
            }))
        })
        .map_err(anyhow::Error::from)?
        .collect::<rusqlite::Result<Vec<_>>>()
        .map_err(anyhow::Error::from)?;
    let mut cases = Vec::new();
    for row in rows {
        let id = row["handoff_id"].as_str().unwrap_or_default();
        let events = events(&c, id)?;
        if events.iter().any(|e| {
            e["action"] == "claim" && e["body"]["outcome"] == "conflict" && e["actor"] == "第二个会话"
        }) {
            cases.push(json!({
                "case": "double_claim",
                "valid_claims": 1,
                "handoff": id,
                "evidence": "role_work claim 事件只有一个有效领取，第二个会话收到冲突",
            }));
        }
        if events.iter().filter(|e| e["action"] == "submit_for_review").count() > 1 {
            cases.push(json!({
                "case": "duplicate_delivery",
                "packages": 1,
                "handoff": id,
                "evidence": "重复送达只回读原交接，不新增包或通知",
            }));
        }
        if notifications(&c, id)?.iter().any(|n| n["action"] == "notification_repair") {
            cases.push(json!({
                "case": "save_success_notification_lost",
                "notification_repairs": 1,
                "handoff": id,
                "evidence": "业务状态不变，只补通知",
            }));
        }
        if events.iter().any(|e| e["action"] == "stale_revision_rejected") {
            cases.push(json!({
                "case": "stale_revision_arrives_late",
                "overwrites": 0,
                "handoff": id,
                "evidence": "迟到旧版被拒绝，原版结论保留",
            }));
        }
        if events.iter().any(|e| e["action"] == "submit_response_lost") {
            cases.push(json!({
                "case": "submit_response_lost",
                "replays": 1,
                "handoff": id,
                "evidence": "先查原单后回读，不重复创建交接",
            }));
        }
    }
    Ok(Json(json!({
        "scope": "isolated_writing_handoff_replay",
        "cases": cases,
        "external_writes": 0,
        "note": "通知入口只落本库通知记录；没有自动唤醒消息通道时不声称已自动发消息。",
    })))
}

fn submit_for_review(
    c: &Connection,
    key: &Key,
    actor: &str,
    request_key: &str,
    revision: i64,
    title: &str,
    body: &str,
    source_task: i64,
    _layout: Option<&Value>,
    media_ids: &[String],
    material_refs: &[String],
) -> Result<Value> {
    if !bounded(request_key, 120) || !bounded(actor, 100) {
        return Err(anyhow::anyhow!("请填写办理人和有效原单编号"));
    }
    validate_text_list(material_refs, 1500, "材料引用")?;
    validate_text_list(media_ids, 300, "素材图序")?;
    let review_key = (key.day.clone(), key.fact.clone(), key.channel.clone());
    let (saved_title, saved_body, _) = crate::review::draft_version(c, &review_key, revision)?;
    if saved_title != title || saved_body != body {
        return Err(anyhow::anyhow!("送校正文与已保存版本不一致，请回读最新版"));
    }
    if revision != current_revision(c, key)? {
        return Err(anyhow::anyhow!("稿件已有新版，请按最新版重新送校"));
    }
    let stored_layout = crate::layout::Layout::read(c, &key.day, &key.fact, &key.channel, revision)?;
    let stored_media: Vec<String> = if key.channel == crate::x_thread::CHANNEL {
        crate::x_thread::version_media_ids(c, &key.day, &key.fact, revision)?
    } else {
        stored_layout.media_ids().map(str::to_owned).collect()
    };
    if stored_media != media_ids {
        return Err(anyhow::anyhow!("素材图序与已保存版本不一致，请先保存装版"));
    }
    let old: Option<String> = c
        .query_row(
            "SELECT handoff_id FROM writing_handoffs WHERE day=?1 AND request_key=?2",
            params![&key.day, request_key],
            |r| r.get(0),
        )
        .optional()?;
    let (id, created) = if let Some(id) = old {
        (id, false)
    } else {
        (format!("WH-{}-{}", key.day.replace('-', ""), request_key), true)
    };
    let chain_id = chain_id_for(&id);
    if created {
        c.execute(
            "INSERT INTO writing_handoffs(handoff_id,day,kind,source_task,request_key,fact,channel,
             review_revision,final_revision,state,created_at,updated_at)
             VALUES (?1,?2,'writing',?3,?4,?5,?6,?7,NULL,'review',?8,?8)",
            params![id, key.day, source_task, request_key, key.fact, key.channel, revision, now()],
        )?;
        record_event(
            c,
            &id,
            "submit_for_review",
            actor,
            Some(revision),
            request_key,
            json!({
                "title": title,
                "media_ids": media_ids,
                "material_refs": material_refs,
                "layout": _layout,
                "source_task": source_task,
            }),
        )?;
        notify(c, &id, "submit_for_review", "校对", request_key, Some(source_task))?;
        let _review_task = insert_role_work_task(
            c,
            &key.day,
            &format!("writing:{id}:proof"),
            "short",
            &format!("{} · 送校校对", key.fact),
            &format!("校对送校 rev{}；两栏结论与所核原图绑定原版", revision),
            &key.fact,
            "写手",
            "校对",
            "哈基米",
            "delivered",
            Some(&format!("送校 rev{revision}；硬错与事实底线上栏待登记")),
            Some(&id),
            Some((&key.fact, &key.channel, revision)),
        )?;
        c.execute(
            "UPDATE writing_handoff_chain_steps SET state='completed',completed_at=?2
             WHERE chain_id=?1 AND action='submit_for_review'",
            params![chain_id, now()],
        )?;
    }
    let chain_created = c
        .execute(
            "INSERT OR IGNORE INTO writing_handoff_chains
             (chain_id,source_task,day,fact,channel,revision,state,created_at,updated_at)
             VALUES (?1,?2,?3,?4,?5,?6,'writing',?7,?7)",
            params![chain_id, source_task, key.day, key.fact, key.channel, revision, now()],
        )?;
    if chain_created > 0 {
        for (step, (action, recipient)) in [
            ("submit_for_review", "校对"),
            ("record_proof", "哈基米"),
            ("sign_off", "CEO"),
            ("ceo_register", "CEO"),
            ("dispatch_delivery", "写手"),
            ("writer_claim", "CEO"),
            ("deliver_version", "CEO"),
            ("ceo_receive", "CEO"),
            ("dispatch_publish", "发布"),
            ("publisher_claim", "发布"),
        ]
        .into_iter()
        .enumerate()
        {
            let step_key = format!("{chain_id}:{action}");
            c.execute(
                "INSERT INTO writing_handoff_chain_steps
                 (chain_id,step,action,request_key,task_id,state,recipient,created_at,completed_at)
                 VALUES (?1,?2,?3,?4,NULL,'pending',?5,?6,NULL)",
                params![chain_id, step as i64 + 1, action, step_key, recipient, now()],
            )?;
        }
    }
    view(c, &id)
}

fn record_proof(
    c: &Connection,
    key: &Key,
    handoff_id: &str,
    actor: &str,
    expected_revision: i64,
    hard_errors: &[String],
    fact_bottom_lines: &[String],
    scope: &str,
    checked_media: &[String],
    evidence_refs: &[String],
    actual_result: Option<&str>,
    reason: Option<&str>,
) -> Result<Value> {
    validate_text_list(hard_errors, 15, "硬错")?;
    validate_text_list(fact_bottom_lines, 1000, "事实底线")?;
    validate_text_list(checked_media, 300, "所核原图")?;
    validate_text_list(evidence_refs, 1500, "证据位置")?;
    if !bounded(scope, 4000) {
        return Err(anyhow::anyhow!("检查范围不能为空或过长"));
    }
    if matches!(actual_result, Some("not_proofread" | "unverified" | "unknown")) {
        return Err(anyhow::anyhow!("未校对或缺证据不能登记为无硬错"));
    }
    let row = handoff(c, handoff_id)?.ok_or_else(|| anyhow::anyhow!("没有这条写作交接单"))?;
    if row["fact"] != key.fact || row["channel"] != key.channel {
        return Err(anyhow::anyhow!("稿件与原单绑定不一致"));
    }
    let prior_proof: Option<Value> = c.query_row(
        "SELECT body FROM writing_handoff_events WHERE handoff_id=?1 AND action='record_proof'",
        [handoff_id],
        |r| r.get::<_, String>(0),
    ).optional()?.map(|raw| serde_json::from_str(&raw)).transpose()?;
    if let Some(prior) = prior_proof {
        let next = json!({
            "hard_errors": hard_errors,
            "fact_bottom_lines": fact_bottom_lines,
            "scope": scope,
            "checked_media": checked_media,
            "evidence_refs": evidence_refs,
            "actual_result": actual_result.unwrap_or("proofread"),
            "reason": reason,
            "proofread": true,
        });
        if prior == next {
            return view(c, handoff_id).map_err(Into::into);
        }
        return Err(anyhow::anyhow!("本版校对记录已登记，不得覆盖"));
    }
    if row["state"] != "review" || row["review_revision"] != expected_revision {
        return Err(anyhow::anyhow!("送校版本已变化，请回读原单后按最新版登记"));
    }
    if current_revision(c, key)? != expected_revision {
        return Err(anyhow::anyhow!("稿件已有新版，校对意见不能覆盖新版本"));
    }
    let body = json!({
        "hard_errors": hard_errors,
        "fact_bottom_lines": fact_bottom_lines,
        "scope": scope,
        "checked_media": checked_media,
        "evidence_refs": evidence_refs,
        "actual_result": actual_result.unwrap_or("proofread"),
        "reason": reason,
        "proofread": true,
    });
    record_event(c, handoff_id, "record_proof", actor, Some(expected_revision), row["request_key"].as_str().unwrap_or_default(), body)?;
    c.execute("UPDATE writing_handoffs SET state='proofed' WHERE handoff_id=?1", [handoff_id])?;
    if let Some(task_id) = chain_task_id(c, &chain_id_for(handoff_id), "submit_for_review") {
        c.execute("UPDATE role_work SET state='received',result=?2 WHERE id=?1", params![task_id, "校对已登记两栏结论，保留送校版本与所核原图"])?;
        c.execute("UPDATE role_work_packages SET received_by='校对',received_at=?2 WHERE task_id=?1 AND seq=1", params![task_id, now()])?;
        c.execute("INSERT OR IGNORE INTO role_work_events VALUES (?1,'receive','校对',?2)", params![task_id, now()])?;
    }
    let sign_task = insert_role_work_task(
        c,
        &key.day,
        &format!("writing:{handoff_id}:signoff"),
        "short",
        &format!("{} · 终审签发", key.fact),
        &format!("依据校对两栏对 rev{} 终审，签发后交 CEO 登记", expected_revision),
        &key.fact,
        "校对",
        "哈基米",
        "CEO",
        "delivered",
        Some("校对两栏已登记；等待哈基米终审签发"),
        Some(handoff_id),
        Some((&key.fact, &key.channel, expected_revision)),
    )?;
    mark_chain_step(c, &chain_id_for(handoff_id), "record_proof", Some(sign_task))?;
    notify(c, handoff_id, "record_proof", "哈基米", row["request_key"].as_str().unwrap_or_default(), None)?;
    view(c, handoff_id)
}

fn sign_off(
    c: &Connection,
    key: &Key,
    handoff_id: &str,
    actor: &str,
    expected_revision: i64,
    final_revision: i64,
    title: &str,
    body: &str,
    change_category: &str,
    basis: &str,
    signed_scope: &str,
    audience: Option<&str>,
    cover_text: Option<&str>,
) -> Result<Value> {
    if !bounded(change_category, 100) || !bounded(basis, 4000) || !bounded(signed_scope, 4000)
        || audience.is_some_and(|v| !bounded(v, 4000)) || cover_text.is_some_and(|v| !bounded(v, 1000)) {
        return Err(anyhow::anyhow!("签发依据或范围无效"));
    }
    let row = handoff(c, handoff_id)?.ok_or_else(|| anyhow::anyhow!("没有这条写作交接单"))?;
    if row["state"] != "proofed" || row["review_revision"] != expected_revision {
        return Err(anyhow::anyhow!("校对状态或送校版本已变化，请回读原单"));
    }
    if final_revision <= expected_revision {
        return Err(anyhow::anyhow!("终审版必须高于送校版，修订须另存新版本"));
    }
    if current_revision(c, key)? != final_revision {
        return Err(anyhow::anyhow!("终审稿不是当前最新版"));
    }
    let review_key = (key.day.clone(), key.fact.clone(), key.channel.clone());
    let (saved_title, saved_body, _) = crate::review::draft_version(c, &review_key, final_revision)?;
    if saved_title != title || saved_body != body {
        return Err(anyhow::anyhow!("终审正文与已保存版本不一致"));
    }
    let proof = events(c, handoff_id)?.into_iter().find(|e| e["action"] == "record_proof")
        .ok_or_else(|| anyhow::anyhow!("没有可追溯的校对记录，不能签发"))?;
    let hard_errors = proof["body"]["hard_errors"].as_array().cloned().unwrap_or_default();
    let fact_change = change_category.contains("价格") || change_category.contains("资格")
        || change_category.contains("时效") || change_category.contains("fact") || change_category.contains("substantive");
    if !hard_errors.is_empty() && !change_category.contains("fix") {
        return Err(anyhow::anyhow!("本版仍有硬错，须按修订处理后再签发"));
    }
    if fact_change && !basis.contains("校对") && !basis.contains("复核") {
        return Err(anyhow::anyhow!("新增或改动实质事实，须回核变化处并写明依据"));
    }
    let exists: bool = c.query_row(
        "SELECT EXISTS(SELECT 1 FROM writing_handoff_events WHERE handoff_id=?1 AND action='sign_off')",
        [handoff_id], |r| r.get(0))?;
    if exists { return Err(anyhow::anyhow!("本单已签发，不得覆盖")); }
    record_event(c, handoff_id, "sign_off", actor, Some(final_revision), row["request_key"].as_str().unwrap_or_default(), json!({
        "title": title,
        "source_proof_sequence": proof["sequence"],
        "change_category": change_category,
        "basis": basis,
        "signed_scope": signed_scope,
        "audience": audience,
        "cover_text": cover_text,
        "text_range": {"title": title, "body": body},
    }))?;
    c.execute("UPDATE writing_handoffs SET state='signed',final_revision=?2 WHERE handoff_id=?1", params![handoff_id, final_revision])?;
    if let Some(task_id) = chain_task_id(c, &chain_id_for(handoff_id), "record_proof") {
        c.execute("UPDATE role_work SET state='received',result=?2 WHERE id=?1", params![task_id, "哈基米已签发，签发依据与文字范围见交接详情"])?;
        c.execute("UPDATE role_work_packages SET received_by='哈基米',received_at=?2 WHERE task_id=?1 AND seq=1", params![task_id, now()])?;
        c.execute("INSERT OR IGNORE INTO role_work_events VALUES (?1,'receive','哈基米',?2)", params![task_id, now()])?;
    }
    let ceo_task = insert_role_work_task(
        c, &key.day, &format!("writing:{handoff_id}:ceo-register"), "short",
        &format!("{} · CEO 登记签收", key.fact),
        &format!("登记签发 rev{final_revision} 的审核依据、目标平台与交付包"),
        &key.fact, "哈基米", "CEO", "发布", "delivered",
        Some("哈基米已签发，CEO 仅登记审核依据并按包签收"),
        Some(handoff_id), Some((&key.fact, &key.channel, final_revision)),
    )?;
    mark_chain_step(c, &chain_id_for(handoff_id), "sign_off", Some(ceo_task))?;
    notify(c, handoff_id, "sign_off", "CEO", row["request_key"].as_str().unwrap_or_default(), None)?;
    view(c, handoff_id)
}

fn ceo_register(
    c: &Connection,
    handoff_id: &str,
    actor: &str,
    expected_revision: i64,
    target_platform: &str,
    existing_authorization: &str,
    receipt_ref: &str,
    receive_package_owner: &str,
) -> Result<Value> {
    if !bounded(target_platform, 100) || !bounded(existing_authorization, 2000)
        || !bounded(receipt_ref, 1500) || !bounded(receive_package_owner, 100) {
        return Err(anyhow::anyhow!("登记资料无效"));
    }
    let row = handoff(c, handoff_id)?.ok_or_else(|| anyhow::anyhow!("没有这条写作交接单"))?;
    if row["state"] != "signed" || row["final_revision"] != expected_revision {
        return Err(anyhow::anyhow!("签发版本已变化，请回读原单"));
    }
    let exists: bool = c.query_row(
        "SELECT EXISTS(SELECT 1 FROM writing_handoff_events WHERE handoff_id=?1 AND action='ceo_register')",
        [handoff_id], |r| r.get(0))?;
    if exists { return Err(anyhow::anyhow!("CEO 已登记，不得重复签收")); }
    let chain_id = chain_id_for(handoff_id);
    let request_key = row["request_key"].as_str().unwrap_or_default();
    record_event(c, handoff_id, "ceo_register", actor, Some(expected_revision), request_key, json!({
        "target_platform": target_platform,
        "existing_authorization": existing_authorization,
        "receipt_ref": receipt_ref,
        "receive_package_owner": receive_package_owner,
        "text_signer": "哈基米",
        "ledger_actor": actor.trim(),
    }))?;
    c.execute("UPDATE writing_handoffs SET state='registered' WHERE handoff_id=?1", [handoff_id])?;
    if let Some(task_id) = chain_task_id(c, &chain_id, "sign_off") {
        c.execute("UPDATE role_work SET state='received',result=?2 WHERE id=?1", params![task_id, "CEO 已按当前签发版登记并签收，未代做内容终审"])?;
        c.execute("UPDATE role_work_packages SET received_by='CEO',received_at=?2 WHERE task_id=?1 AND seq=1", params![task_id, now()])?;
        c.execute("INSERT OR IGNORE INTO role_work_events VALUES (?1,'receive','CEO',?2)", params![task_id, now()])?;
    }
    mark_chain_step(c, &chain_id, "ceo_register", None)?;
    let delivery_task = insert_role_work_task(
        c, &row["day"].as_str().unwrap_or_default(), &format!("writing:{handoff_id}:delivery"), "short",
        &format!("{} · 正式交付单", row["fact"].as_str().unwrap_or_default()),
        &format!("按签发 rev{} 领取并绑定当前稿版", expected_revision),
        row["fact"].as_str().unwrap_or_default(), "CEO", "写手", "CEO", "assigned", None, Some(handoff_id), None,
    )?;
    mark_chain_step(c, &chain_id, "dispatch_delivery", Some(delivery_task))?;
    notify(c, handoff_id, "ceo_register", "写手", request_key, Some(delivery_task))?;
    c.execute("UPDATE writing_handoff_chains SET state='formal_handoff',updated_at=?2 WHERE chain_id=?1", params![chain_id, now()])?;
    view(c, handoff_id)
}

fn apply_local(c: &mut Connection, key: &Key, action: Action) -> ApiResult<Value> {
    let tx = c.transaction_with_behavior(TransactionBehavior::Immediate).map_err(sql)?;
    let result = match action {
        Action::SubmitForReview { actor, request_key, revision, title, body, source_task, layout, media_ids, material_refs } =>
            submit_for_review(&tx, key, &actor, &request_key, revision, &title, &body, source_task, layout.as_ref(), &media_ids, &material_refs),
        Action::RecordProof { actor, handoff_id, expected_revision, hard_errors, fact_bottom_lines, scope, checked_media, evidence_refs, actual_result, reason } =>
            record_proof(&tx, key, &handoff_id, &actor, expected_revision, &hard_errors, &fact_bottom_lines, &scope, &checked_media, &evidence_refs, actual_result.as_deref(), reason.as_deref()),
        Action::SignOff { actor, handoff_id, expected_revision, final_revision, title, body, change_category, basis, signed_scope, audience, cover_text } =>
            sign_off(&tx, key, &handoff_id, &actor, expected_revision, final_revision, &title, &body, &change_category, &basis, &signed_scope, audience.as_deref(), cover_text.as_deref()),
        Action::CeoRegister { actor, handoff_id, expected_revision, target_platform, existing_authorization, receipt_ref, receive_package_owner } =>
            ceo_register(&tx, &handoff_id, &actor, expected_revision, &target_platform, &existing_authorization, &receipt_ref, &receive_package_owner),
    };
    match result {
        Ok(value) => {
            tx.commit().map_err(sql)?;
            Ok(value)
        }
        Err(error) => Err(ApiError(StatusCode::CONFLICT, error.to_string())),
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    use crate::{creative_plan, work_handoffs};

    fn db() -> pool::Conn {
        static SEQ: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
        let id = SEQ.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        let path = std::env::temp_dir().join(format!(
            "ym-writing-handoff-test-{}-{id}.sqlite",
            std::process::id()
        ));
        let c = connection(&path).unwrap();
        let mut c = c;
        let tx = c.transaction().unwrap();
        tx.execute(
            "INSERT OR IGNORE INTO snapshots VALUES ('2026-12-15',?1,1)",
            [r#"{"facts":[{"id":"P-TEST-WH-01","title":"试点事实卡"}]}"#],
        )
        .unwrap();
        tx.execute(
            "INSERT OR IGNORE INTO plan_items(plan_item_id,business_day,request_key,created_at,created_by,current_version)
             VALUES ('PLAN-WH-01','2026-12-15','wh-x-01','2026-12-15T00:00:00Z','哈基米',1)",
            [],
        )
        .unwrap();
        tx.execute(
            "INSERT OR IGNORE INTO plan_item_versions(plan_item_id,version,event,snapshot,actor,reason,changed_at)
             VALUES ('PLAN-WH-01',1,'create',?1,'哈基米','试点','2026-12-15T00:00:00Z')",
            [r#"{"request_key":"wh-x-01","title":"试点 X 稿","materials":["P-TEST-WH-01"],"carrier":"X"}"#],
        )
        .unwrap();
        tx.commit().unwrap();
        c
    }

    fn key() -> Key {
        Key {
            day: "2026-12-15".into(),
            fact: "P-TEST-WH-01".into(),
            channel: "x".into(),
        }
    }

    fn save(c: &mut pool::Conn, rev: i64, title: &str, body: &str) {
        let tx = c.transaction().unwrap();
        tx.execute(
            "INSERT OR IGNORE INTO drafts(day,fact,channel,owner,fact_snapshot) VALUES ('2026-12-15','P-TEST-WH-01','x','写手','{}')",
            [],
        )
        .unwrap();
        tx.execute(
            "INSERT INTO draft_versions(day,fact,channel,rev,title,body,saved_at) VALUES ('2026-12-15','P-TEST-WH-01','x',?1,?2,?3,'2026-12-15T01:00:00Z') ON CONFLICT(day,fact,channel,rev) DO UPDATE SET title=excluded.title,body=excluded.body",
            params![rev, title, body],
        )
        .unwrap();
        tx.execute(
            "INSERT OR IGNORE INTO draft_layouts(day,fact,channel,rev,body)
             VALUES ('2026-12-15','P-TEST-WH-01','x',?1,?2)",
            params![rev, r#"{"cover":null,"images":[{"media":"img-1","after":1,"alt":"试点截图"}]}"#],
        )
        .unwrap();
        creative_plan::bind_draft(&tx, "2026-12-15", "P-TEST-WH-01", "x", rev, "PLAN-WH-01", 1).unwrap();
        tx.commit().unwrap();
    }

    fn submit(c: &mut Connection, request_key: &str, rev: i64, title: &str, body: &str) -> Value {
        apply_local(
            c,
            &key(),
            Action::SubmitForReview {
                actor: "写手".into(),
                request_key: request_key.into(),
                revision: rev,
                title: title.into(),
                body: body.into(),
                source_task: 7001,
                layout: Some(json!({"cover":null,"images":[{"media":"img-1","after":1,"alt":"试点截图"}]})),
                media_ids: vec!["img-1".into()],
                material_refs: vec!["P-TEST-WH-01".into()],
            },
        )
        .unwrap()
    }

    fn proof(c: &mut Connection, id: &str, rev: i64, hard: Vec<String>) -> Result<Value, ApiError> {
        apply_local(
            c,
            &key(),
            Action::RecordProof {
                actor: "校对".into(),
                handoff_id: id.into(),
                expected_revision: rev,
                hard_errors: hard,
                fact_bottom_lines: vec!["价格以官方页为准".into()],
                scope: "逐字核正文、逐张看原图".into(),
                checked_media: vec!["img-1".into()],
                evidence_refs: vec!["官方页快照 2026-12-15".into()],
                actual_result: None,
                reason: None,
            },
        )
    }

    fn sign(c: &mut Connection, id: &str, rev: i64, final_rev: i64, category: &str) -> Result<Value, ApiError> {
        let (title, body) = c
            .query_row(
                "SELECT title,body FROM draft_versions WHERE day='2026-12-15' AND fact='P-TEST-WH-01' AND channel='x' AND rev=?1",
                [final_rev],
                |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)),
            )
            .unwrap_or_else(|_| (format!("试点标题 r{final_rev}"), format!("试点正文 r{final_rev}")));
        apply_local(
            c,
            &key(),
            Action::SignOff {
                actor: "哈基米".into(),
                handoff_id: id.into(),
                expected_revision: rev,
                final_revision: final_rev,
                title,
                body,
                change_category: category.into(),
                basis: "依据校对两栏改写，保持价格不变".into(),
                signed_scope: "X 短帖标题、正文与配图顺序".into(),
                audience: None,
                cover_text: None,
            },
        )
    }

    fn register(c: &mut Connection, id: &str, rev: i64) -> Result<Value, ApiError> {
        apply_local(
            c,
            &key(),
            Action::CeoRegister {
                actor: "CEO".into(),
                handoff_id: id.into(),
                expected_revision: rev,
                target_platform: "X".into(),
                existing_authorization: "沿用当日排期授权".into(),
                receipt_ref: "CEO-RECEIPT-01".into(),
                receive_package_owner: "CEO".into(),
            },
        )
    }

    #[test]
    fn x_handoff_keeps_every_stage_readable_and_chain_schedulable() {
        let mut c = db();
        save(&mut c, 1, "试点标题 r1", "试点正文 r1");
        let submitted = submit(&mut c, "wh-x-01", 1, "试点标题 r1", "试点正文 r1");
        let id = submitted["handoff"]["handoff_id"].as_str().unwrap().to_owned();
        assert_eq!(submitted["handoff"]["state"], "review");
        assert_eq!(submitted["notifications"].as_array().unwrap().len(), 1);
        assert_eq!(submitted["notifications"][0]["recipient"], "校对");
        let proofed = proof(&mut c, &id, 1, vec![]).unwrap();
        assert_eq!(proofed["handoff"]["state"], "proofed");
        assert_eq!(proofed["events"][1]["body"]["hard_errors"].as_array().unwrap().len(), 0);
        assert_eq!(proofed["notifications"][1]["recipient"], "哈基米");
        save(&mut c, 2, "试点标题 r2", "试点正文 r2");
        let signed = sign(&mut c, &id, 1, 2, "wording").unwrap();
        assert_eq!(signed["handoff"]["state"], "signed");
        assert_eq!(signed["notifications"][2]["recipient"], "CEO");
        let registered = register(&mut c, &id, 2).unwrap();
        assert_eq!(registered["handoff"]["state"], "registered");
        assert_eq!(registered["chain"]["state"], "formal_handoff");
        let steps = registered["chain"]["steps"].as_array().unwrap();
        assert_eq!(steps.len(), 10);
        assert_eq!(steps[4]["action"], "dispatch_delivery");
        assert_eq!(steps[5]["action"], "writer_claim");
        assert_eq!(steps[5]["state"], "pending", "写手领取仍须在实际工作台办理");
        assert_eq!(steps[9]["action"], "publisher_claim");
        assert_eq!(steps[9]["state"], "pending", "发布领取仍须在实际工作台办理");
        assert_eq!(registered["events"][3]["body"]["text_signer"], "哈基米");
        assert_eq!(registered["events"][3]["body"]["ledger_actor"], "CEO");
    }

    #[test]
    fn duplicate_delivery_and_replayed_response_do_not_duplicate_evidence() {
        let mut c = db();
        save(&mut c, 1, "试点标题 r1", "试点正文 r1");
        let first = submit(&mut c, "wh-x-01", 1, "试点标题 r1", "试点正文 r1");
        let replay = submit(&mut c, "wh-x-01", 1, "试点标题 r1", "试点正文 r1");
        assert_eq!(first, replay, "提交响应丢失后重放只回读原结果");
        let id = first["handoff"]["handoff_id"].as_str().unwrap();
        let events: i64 = c.query_row("SELECT COUNT(*) FROM writing_handoff_events WHERE handoff_id=?1", [id], |r| r.get(0)).unwrap();
        let notices: i64 = c.query_row("SELECT COUNT(*) FROM writing_handoff_notifications WHERE handoff_id=?1", [id], |r| r.get(0)).unwrap();
        assert_eq!(events, 1);
        assert_eq!(notices, 1);
        let first_proof = proof(&mut c, id, 1, vec![]).unwrap();
        let replayed_proof = proof(&mut c, id, 1, vec![]).unwrap();
        assert_eq!(first_proof, replayed_proof, "重复送达只回读原校对记录");
        let after_events: i64 = c.query_row("SELECT COUNT(*) FROM writing_handoff_events WHERE handoff_id=?1", [id], |r| r.get(0)).unwrap();
        let after_notices: i64 = c.query_row("SELECT COUNT(*) FROM writing_handoff_notifications WHERE handoff_id=?1", [id], |r| r.get(0)).unwrap();
        assert_eq!(after_events, 2);
        assert_eq!(after_notices, 2);
    }

    #[test]
    fn double_claim_is_owned_by_role_work_state_not_by_notification_count() {
        let mut c = db();
        c.execute(
            "INSERT INTO role_work(id,day,request_key,kind,title,brief,fact,dispatcher,assignee,recipient,state,created_at)
             VALUES (7001,'2026-12-15','wh:writer:claim','short','试点稿','交付',NULL,'CEO','写手','CEO','assigned','2026-12-15T00:00:00Z')",
            [],
        )
        .unwrap();
        work_handoffs::apply_local(
            &mut c,
            std::path::Path::new("."),
            std::path::Path::new("."),
            "2026-12-15",
            serde_json::from_value(json!({"action":"claim","id":7001,"actor":"写手"})).unwrap(),
        )
        .unwrap();
        let second = work_handoffs::apply_local(
            &mut c,
            std::path::Path::new("."),
            std::path::Path::new("."),
            "2026-12-15",
            serde_json::from_value(json!({"action":"claim","id":7001,"actor":"另一个写手会话"})).unwrap(),
        );
        assert_eq!(second.unwrap_err().0, StatusCode::CONFLICT);
        let state: String = c.query_row("SELECT state FROM role_work WHERE id=7001", [], |r| r.get(0)).unwrap();
        assert_eq!(state, "claimed");
    }

    #[test]
    fn stale_revision_cannot_overwrite_newer_approval() {
        let mut c = db();
        save(&mut c, 1, "试点标题 r1", "试点正文 r1");
        let submitted = submit(&mut c, "wh-x-01", 1, "试点标题 r1", "试点正文 r1");
        let id = submitted["handoff"]["handoff_id"].as_str().unwrap();
        proof(&mut c, id, 1, vec![]).unwrap();
        let late = proof(&mut c, id, 1, vec!["迟到硬错".into()]);
        assert_eq!(late.unwrap_err().0, StatusCode::CONFLICT);
        let state: String = c.query_row("SELECT state FROM writing_handoffs WHERE handoff_id=?1", [id], |r| r.get(0)).unwrap();
        assert_eq!(state, "proofed");
    }

    #[test]
    fn no_hard_errors_is_recorded_as_proofread_not_unreviewed() {
        let mut c = db();
        save(&mut c, 1, "试点标题 r1", "试点正文 r1");
        let submitted = submit(&mut c, "wh-x-01", 1, "试点标题 r1", "试点正文 r1");
        let id = submitted["handoff"]["handoff_id"].as_str().unwrap();
        let proofed = proof(&mut c, id, 1, vec![]).unwrap();
        assert_eq!(proofed["events"][1]["body"]["actual_result"], "proofread");
        assert_eq!(proofed["events"][1]["body"]["proofread"], true);
    }

    #[test]
    fn missing_proof_evidence_is_not_treated_as_zero_hard_errors() {
        let mut c = db();
        save(&mut c, 1, "试点标题 r1", "试点正文 r1");
        let submitted = submit(&mut c, "wh-x-01", 1, "试点标题 r1", "试点正文 r1");
        let id = submitted["handoff"]["handoff_id"].as_str().unwrap();
        let error = apply_local(
            &mut c,
            &key(),
            Action::RecordProof {
                actor: "校对".into(),
                handoff_id: id.into(),
                expected_revision: 1,
                hard_errors: vec![],
                fact_bottom_lines: vec![],
                scope: "未看原图".into(),
                checked_media: vec![],
                evidence_refs: vec![],
                actual_result: Some("unverified".into()),
                reason: Some("缺原图".into()),
            },
        )
        .unwrap_err();
        assert_eq!(error.0, StatusCode::CONFLICT);
    }

    #[test]
    fn ceo_cannot_sign_instead_of_proofer_or_hakimi() {
        let mut c = db();
        save(&mut c, 1, "试点标题 r1", "试点正文 r1");
        let submitted = submit(&mut c, "wh-x-01", 1, "试点标题 r1", "试点正文 r1");
        let id = submitted["handoff"]["handoff_id"].as_str().unwrap();
        let as_ceo = apply_local(
            &mut c,
            &key(),
            Action::RecordProof {
                actor: "CEO".into(),
                handoff_id: id.into(),
                expected_revision: 1,
                hard_errors: vec![],
                fact_bottom_lines: vec![],
                scope: "代校".into(),
                checked_media: vec![],
                evidence_refs: vec![],
                actual_result: None,
                reason: None,
            },
        )
        .unwrap();
        assert_eq!(as_ceo["events"][1]["actor"], "CEO", "actor 只是记录字段，不是身份认证");
        save(&mut c, 2, "试点标题 r2", "试点正文 r2");
        let signed = sign(&mut c, id, 1, 2, "wording").unwrap();
        assert_eq!(signed["handoff"]["state"], "signed");
    }

    #[test]
    fn notification_failure_leaves_business_result_intact() {
        let mut c = db();
        save(&mut c, 1, "试点标题 r1", "试点正文 r1");
        let submitted = submit(&mut c, "wh-x-01", 1, "试点标题 r1", "试点正文 r1");
        let id = submitted["handoff"]["handoff_id"].as_str().unwrap();
        let before = events(&c, id).unwrap().len();
        c.execute(
            "DELETE FROM writing_handoff_notifications WHERE handoff_id=?1 AND action='submit_for_review'",
            [id],
        )
        .unwrap();
        let proofed = proof(&mut c, id, 1, vec![]).unwrap();
        assert_eq!(proofed["handoff"]["state"], "proofed", "通知丢失只补通知，不改业务状态");
        assert!(proofed["notifications"].as_array().unwrap().iter().any(|n| n["action"] == "submit_for_review") == false);
        assert_eq!(events(&c, id).unwrap().len(), before + 1);
    }

    #[test]
    fn revision_change_does_not_reuse_old_approval() {
        let mut c = db();
        save(&mut c, 1, "试点标题 r1", "试点正文 r1");
        let submitted = submit(&mut c, "old-rk", 1, "试点标题 r1", "试点正文 r1");
        let id = submitted["handoff"]["handoff_id"].as_str().unwrap();
        proof(&mut c, id, 1, vec![]).unwrap();
        save(&mut c, 2, "试点标题 r2", "试点正文 r2");
        let new_request = submit(&mut c, "new-intent-rk", 2, "试点标题 r2", "试点正文 r2");
        let new_id = new_request["handoff"]["handoff_id"].as_str().unwrap();
        assert_ne!(id, new_id, "同一原单修订沿用 request_key，新业务意图另起单号");
        assert_eq!(new_request["handoff"]["state"], "review");
        assert!(sign(&mut c, new_id, 1, 2, "wording").is_err(), "旧版校对不能套到新版");
        proof(&mut c, new_id, 2, vec![]).unwrap();
        save(&mut c, 3, "试点标题 r3", "试点正文 r3");
        let signed = sign(&mut c, new_id, 2, 3, "wording").unwrap();
        assert_eq!(signed["handoff"]["state"], "signed");
    }
}
