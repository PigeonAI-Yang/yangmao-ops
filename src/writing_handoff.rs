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
          created_at TEXT NOT NULL,
          push_status TEXT NOT NULL DEFAULT 'pending',
          push_attempts INTEGER NOT NULL DEFAULT 0,
          push_next_attempt_at TEXT,
          push_attempted_at TEXT,
          push_error TEXT,
          UNIQUE(handoff_id,action),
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
        CREATE TABLE IF NOT EXISTS writing_handoff_claims (
          task_id INTEGER NOT NULL, session TEXT NOT NULL, actor TEXT NOT NULL, created_at TEXT NOT NULL,
          PRIMARY KEY(task_id,session));
        CREATE INDEX IF NOT EXISTS writing_handoffs_day ON writing_handoffs(day,state);
        CREATE INDEX IF NOT EXISTS writing_handoff_events_handoff ON writing_handoff_events(handoff_id,seq);
        CREATE INDEX IF NOT EXISTS writing_handoff_chains_day ON writing_handoff_chains(day,state);
        CREATE INDEX IF NOT EXISTS writing_steps_task ON writing_handoff_chain_steps(task_id,step);
        UPDATE role_work SET recipient='CEO'
          WHERE id IN (SELECT task_id FROM writing_handoff_chain_steps
                       WHERE action='ceo_register' AND recipient='CEO')
            AND kind='short' AND assignee='CEO' AND recipient='发布'
            AND request_key LIKE 'writing:%:ceo-register'
            AND state IN ('assigned','claimed','delivered');",
    )?;
    migrate_notification_push(c)?;
    migrate_x_thread_publish_dispatcher(c)?;
    Ok(())
}

fn table_exists(c: &Connection, name: &str) -> Result<bool> {
    Ok(c.query_row(
        "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name=?1)",
        [name],
        |r| r.get(0),
    )?)
}

fn migrate_x_thread_publish_dispatcher(c: &Connection) -> Result<()> {
    if !table_exists(c, "role_work")? || !table_exists(c, "x_thread_releases")? {
        return Ok(());
    }
    c.execute(
        "UPDATE role_work SET dispatcher='哈基米'
         WHERE kind='publish' AND dispatcher='CEO' AND assignee='CEO'
           AND artifact IS NOT NULL
           AND request_key='writing:'||artifact||':publish'
           AND EXISTS(SELECT 1 FROM writing_handoffs h
                      WHERE h.handoff_id=role_work.artifact AND h.channel=?1)
           AND NOT EXISTS(SELECT 1 FROM x_thread_releases r WHERE r.task=role_work.id)",
        [crate::x_thread::CHANNEL],
    )?;
    Ok(())
}

fn migrate_notification_push(c: &Connection) -> Result<()> {
    let mut existing = std::collections::BTreeSet::new();
    let mut pragma = c.prepare("PRAGMA table_info(writing_handoff_notifications)")?;
    let columns = pragma.query_map([], |r| r.get::<_, String>(1))?;
    for name in columns {
        existing.insert(name?);
    }
    drop(pragma);
    let mut migrated = false;
    for (column, ddl) in [
        (
            "push_status",
            "ALTER TABLE writing_handoff_notifications ADD COLUMN push_status TEXT NOT NULL DEFAULT 'pending'",
        ),
        (
            "push_attempts",
            "ALTER TABLE writing_handoff_notifications ADD COLUMN push_attempts INTEGER NOT NULL DEFAULT 0",
        ),
        (
            "push_next_attempt_at",
            "ALTER TABLE writing_handoff_notifications ADD COLUMN push_next_attempt_at TEXT",
        ),
        (
            "push_attempted_at",
            "ALTER TABLE writing_handoff_notifications ADD COLUMN push_attempted_at TEXT",
        ),
        (
            "push_error",
            "ALTER TABLE writing_handoff_notifications ADD COLUMN push_error TEXT",
        ),
    ] {
        if !existing.contains(column) {
            c.execute_batch(ddl)?;
            migrated = true;
        }
    }
    if migrated {
        // 部署前已经静默落库的历史通知不是新的业务唤醒意图；不因本次升级批量外推。
        c.execute(
            "UPDATE writing_handoff_notifications SET push_status='historical' WHERE push_status='pending'",
            [],
        )?;
    }
    c.execute_batch(
        "CREATE INDEX IF NOT EXISTS writing_handoff_notifications_push
         ON writing_handoff_notifications(push_status,push_next_attempt_at,created_at);",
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
        "x" | "x_article" | "web" | crate::x_thread::CHANNEL | crate::social_cards::CHANNEL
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
    SubmitSaved { actor: String, revision: i64, material_refs: Vec<String> },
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
    /// Open a new review handoff for a newer saved revision while preserving
    /// the original handoff and its proof history.
    ResubmitForReview {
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
        #[serde(default)]
        repair_notification_only: bool,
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
    c.execute(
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
    Ok(())
}

fn delivery_kind_for_channel(channel: &str) -> &'static str {
    if channel == "x_article" {
        "article"
    } else if channel == crate::x_thread::CHANNEL {
        "thread"
    } else if channel == "web" {
        "web"
    } else {
        "short"
    }
}

fn publish_dispatcher_for_channel(channel: &str) -> &'static str {
    if channel == crate::x_thread::CHANNEL { "哈基米" } else { "CEO" }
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

fn bind_chain_task(c: &Connection, chain_id: &str, action: &str, task_id: i64) -> Result<()> {
    c.execute(
        "UPDATE writing_handoff_chain_steps SET task_id=?3,state='bound',completed_at=NULL
         WHERE chain_id=?1 AND action=?2",
        params![chain_id, action, task_id],
    )?;
    Ok(())
}

fn bind_shared_tasks(c: &Connection, chain_id: &str, actions: &[&str], task_id: i64) -> Result<()> {
    for action in actions {
        bind_chain_task(c, chain_id, action, task_id)?;
    }
    Ok(())
}

fn create_chain(
    c: &Connection,
    chain_id: &str,
    source_task: i64,
    day: &str,
    fact: &str,
    channel: &str,
    revision: i64,
) -> Result<()> {
    c.execute(
        "INSERT OR IGNORE INTO writing_handoff_chains
         (chain_id,source_task,day,fact,channel,revision,state,created_at,updated_at)
         VALUES (?1,?2,?3,?4,?5,?6,'writing',?7,?7)",
        params![chain_id, source_task, day, fact, channel, revision, now()],
    )?;
    for (step, (action, recipient)) in [
        ("submit_for_review", "校对"),
        ("record_proof", "哈基米"),
        ("sign_off", "CEO"),
        ("ceo_register", "CEO"),
        ("dispatch_delivery", "CEO"),
        ("writer_claim", "写手"),
        ("deliver_version", "写手"),
        ("ceo_receive", "CEO"),
        ("dispatch_publish", "CEO"),
        ("publisher_claim", "CEO"),
        ("delivery_package", "写手→CEO"),
        ("publish_package", "CEO→采集"),
    ]
    .into_iter()
    .enumerate()
    {
        let recipient = if action == "dispatch_publish" {
            publish_dispatcher_for_channel(channel)
        } else {
            recipient
        };
        c.execute(
            "INSERT OR IGNORE INTO writing_handoff_chain_steps
             (chain_id,step,action,request_key,task_id,state,recipient,created_at,completed_at)
             VALUES (?1,?2,?3,?4,NULL,'pending',?5,?6,NULL)",
            params![chain_id, step as i64 + 1, action, format!("{chain_id}:{action}"), recipient, now()],
        )?;
    }
    Ok(())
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

fn complete_chain_action(c: &Connection, chain_id: &str, action: &str, task_id: i64) -> Result<()> {
    let at: Option<String> = c.query_row(
        "SELECT COALESCE(
           (SELECT received_at FROM role_work_packages WHERE task_id=?1 AND received_at IS NOT NULL ORDER BY seq DESC LIMIT 1),
           (SELECT at FROM role_work_events WHERE task_id=?1 AND action IN ('deliver','receive') ORDER BY at DESC LIMIT 1),
           (SELECT created_at FROM role_work WHERE id=?1))",
        [task_id], |r| r.get(0),
    ).optional()?;
    c.execute(
        "UPDATE writing_handoff_chain_steps SET task_id=?3,state='completed',completed_at=?4
         WHERE chain_id=?1 AND action=?2",
        params![chain_id, action, task_id, at],
    )?;
    Ok(())
}

fn record_chain_receive(c: &Connection, chain_id: &str, action: &str, task_id: i64) -> Result<()> {
    let at: Option<String> = c.query_row(
        "SELECT received_at FROM role_work_packages WHERE task_id=?1 AND received_at IS NOT NULL ORDER BY seq DESC LIMIT 1",
        [task_id], |r| r.get(0),
    ).optional()?;
    c.execute(
        "UPDATE writing_handoff_chain_steps SET task_id=?3,state='completed',completed_at=?4
         WHERE chain_id=?1 AND action=?2",
        params![chain_id, action, task_id, at],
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

fn draft_source(c: &Connection, day: &str, fact: &str, channel: &str) -> Result<Value> {
    let row = c
        .query_row(
            "SELECT source_day,source_key,fact_snapshot FROM drafts
             WHERE day=?1 AND fact=?2 AND channel=?3",
            params![day, fact, channel],
            |r| {
                Ok((
                    r.get::<_, Option<String>>(0)?,
                    r.get::<_, Option<String>>(1)?,
                    r.get::<_, String>(2)?,
                ))
            },
        )
        .optional()?;
    let Some((source_day, source_key, frozen)) = row else {
        return Ok(Value::Null);
    };
    let snapshot: Value = serde_json::from_str(&frozen).unwrap_or(Value::Null);
    let key = source_key.unwrap_or_else(|| fact.to_owned());
    let kind = snapshot["source_kind"].as_str().map(str::to_owned).or_else(|| {
        if key.starts_with("C-") {
            Some("candidate".to_owned())
        } else if key.starts_with("P-") {
            Some("fact".to_owned())
        } else {
            None
        }
    });
    Ok(json!({
        "source_day": source_day.unwrap_or_else(|| day.to_owned()),
        "source_key": key,
        "source_kind": kind,
        "source_ref": snapshot["source_ref"].as_str(),
        "title": snapshot["title"].as_str(),
    }))
}

fn notifications(c: &Connection, handoff_id: &str) -> Result<Vec<Value>> {
    let mut q = c.prepare(
        "SELECT notification_id,action,recipient,request_key,target_task,created_at,
                push_status,push_attempts,push_attempted_at,push_error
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
            "push_status": r.get::<_, String>(6)?,
            "push_attempts": r.get::<_, i64>(7)?,
            "push_attempted_at": r.get::<_, Option<String>>(8)?,
            "push_error": r.get::<_, Option<String>>(9)?,
        }))
    })?;
    rows.collect::<rusqlite::Result<Vec<_>>>().map_err(Into::into)
}

fn chain_view(c: &Connection, chain_id: &str) -> Result<Value> {
    let handoff_id = chain_id.strip_prefix("writing:").unwrap_or(chain_id);
    let row = c.query_row(
        "SELECT chain_id,source_task,day,fact,channel,revision,state,created_at,updated_at,
            (SELECT final_revision FROM writing_handoffs WHERE handoff_id=?2)
         FROM writing_handoff_chains WHERE chain_id=?1",
        [chain_id, handoff_id],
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
                "final_revision": r.get::<_, Option<i64>>(9)?,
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
    // 前四步时间取本原单的业务事件；后六步状态与事件时间回读正式 role_work 任务。
    for step in &mut steps {
        let action = step["action"].as_str().unwrap_or_default().to_owned();
        if matches!(action.as_str(), "submit_for_review" | "record_proof" | "sign_off" | "ceo_register") {
            let observed: Option<(String, String)> = c.query_row(
                "SELECT at,actor FROM writing_handoff_events WHERE handoff_id=?1 AND action=?2",
                params![handoff_id, action], |r| Ok((r.get(0)?, r.get(1)?)),
            ).optional()?;
            step["business_event"] = json!(action);
            step["event_at"] = json!(observed.as_ref().map(|v| v.0.clone()));
            step["event_actor"] = json!(observed.as_ref().map(|v| v.1.clone()));
            if let Some((at, actor)) = observed {
                step["state"] = json!("completed");
                step["completed_at"] = json!(at);
                step["event_actor"] = json!(actor);
            }
            continue;
        }
        let Some(task_id) = step["task_id"].as_i64() else { continue };
        let state: Option<String> = c
            .query_row("SELECT state FROM role_work WHERE id=?1", [task_id], |r| r.get(0))
            .optional()?;
        if let Some(state) = state {
            step["task_state"] = json!(state);
            let required_event = match action.as_str() {
                "dispatch_delivery" | "dispatch_publish" => Some("assign"),
                "writer_claim" | "publisher_claim" => Some("claim"),
                "deliver_version" => Some("deliver"),
                "ceo_receive" => Some("receive"),
                _ => None,
            };
            if let Some(event) = required_event {
                let observed: Option<(String, String)> = c.query_row(
                    "SELECT at,actor FROM role_work_events WHERE task_id=?1 AND action=?2 ORDER BY at DESC LIMIT 1",
                    params![task_id, event], |r| Ok((r.get(0)?, r.get(1)?)),
                ).optional()?;
                step["event"] = json!(event);
                step["event_at"] = json!(observed.as_ref().map(|v| v.0.clone()));
                step["event_actor"] = json!(observed.as_ref().map(|v| v.1.clone()));
                if observed.is_some() {
                    step["state"] = json!("completed");
                    step["completed_at"] = json!(observed.map(|v| v.0));
                }
            }
        }
    }
    let mut view = row;
    view["source"] = draft_source(
        c,
        view["day"].as_str().unwrap_or_default(),
        view["fact"].as_str().unwrap_or_default(),
        view["channel"].as_str().unwrap_or_default(),
    )?;
    view["steps"] = json!(steps);
    Ok(view)
}

pub(crate) fn attach(c: &Connection, tasks: &mut [Value]) -> Result<()> {
    let mut chains = std::collections::HashMap::<String, Value>::new();
    let mut find = c.prepare("SELECT chain_id FROM writing_handoff_chain_steps WHERE task_id=?1 LIMIT 1")?;
    for task in tasks.iter_mut() {
        let Some(task_id) = task["id"].as_i64() else {
            continue;
        };
        let chain_id: Option<String> = find.query_row([task_id], |r| r.get(0)).optional()?;
        if let Some(chain_id) = chain_id {
            task["writing_handoff"] = match chains.entry(chain_id) {
                std::collections::hash_map::Entry::Occupied(e) => e.get().clone(),
                std::collections::hash_map::Entry::Vacant(e) => {
                    let view = chain_view(c, e.key())?;
                    e.insert(view).clone()
                }
            };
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
    let source = draft_source(
        c,
        row["day"].as_str().unwrap_or_default(),
        row["fact"].as_str().unwrap_or_default(),
        row["channel"].as_str().unwrap_or_default(),
    )?;
    Ok(json!({
        "handoff": row,
        "source": source,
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

fn day_handoffs(c: &Connection, day: &str) -> Result<Value> {
    let mut q = c.prepare(
        "SELECT handoff_id FROM writing_handoffs WHERE day=?1 ORDER BY created_at DESC, handoff_id",
    )?;
    let ids = q.query_map([day], |r| r.get::<_, String>(0))?;
    let mut items = Vec::new();
    for id in ids { items.push(view(c, &id?)?); }
    Ok(json!({"day":day,"handoffs":items}))
}

pub async fn read_day(
    State(app): State<Arc<App>>,
    Path(day): Path<String>,
    h: HeaderMap,
) -> ApiResult<Json<Value>> {
    same_host(&app, &h)?;
    valid_day(&day)?;
    let c = connection(&app.db)?;
    Ok(Json(day_handoffs(&c, &day)?))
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
    if !app.daily {
        return Ok(Json(json!({
            "scope": "isolated_writing_handoff_replay",
            "status": "not_available_in_replay_service",
            "reason": "回放服务只播放数据集，不运行写作交接写入；请用正式日常工作台 127.0.0.1:8791 执行。",
        })));
    }
    Ok(Json(json!({
        "scope": "isolated_writing_handoff_replay",
        "status": "not_available_via_http",
        "reason": "五例回放由隔离脚本通过真实 HTTP 入口执行，结果写入随附报告；不返回常量成功数。",
        "report_hint": "docs/operations/item309/c-phone-e01-isolated-report.md",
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
    if key.channel == "x_article" {
        crate::content_gates::validate_x_article_title(title).map_err(|msg| anyhow::anyhow!(msg))?;
    }
    crate::content_gates::validate_no_verification_tags(title, body, None)
        .map_err(|msg| anyhow::anyhow!(msg))?;
    if key.channel == crate::social_cards::CHANNEL {
        crate::social_cards::validate_gate_for_fact(c, &key.day, &key.fact, title, body)?;
    }
    if key.channel == "x" {
        crate::manual_x::ensure_min_images("x", stored_layout.post_relation(), &stored_layout)
            .map_err(|e| anyhow::anyhow!("{}", e.1))?;
    }
    let old: Option<(String, i64, i64)> = c
        .query_row(
            "SELECT handoff_id,review_revision,source_task FROM writing_handoffs WHERE day=?1 AND request_key=?2",
            params![&key.day, request_key],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )
        .optional()?;
    if let Some((existing_id, existing_revision, existing_source)) = &old {
        let prior: Value = c.query_row(
            "SELECT body FROM writing_handoff_events WHERE handoff_id=?1 AND action='submit_for_review'",
            [existing_id], |r| r.get::<_, String>(0),
        )?.parse()?;
        let same = *existing_revision == revision && *existing_source == source_task
            && prior["title"] == title && prior["media_ids"] == json!(media_ids)
            && prior["material_refs"] == json!(material_refs);
        if same {
            return view(c, existing_id).map_err(Into::into);
        }
        return Err(anyhow::anyhow!("同一原单编号已用于另一版本的送校；新业务意图请另用 request_key"));
    }
    let id = format!("WH-{}-{}", key.day.replace('-', ""), request_key);
    let created = true;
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
        create_chain(c, &chain_id, source_task, &key.day, &key.fact, &key.channel, revision)?;
        let proof_task = insert_role_work_task(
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
            "assigned",
            None,
            Some(&id),
            None,
        )?;
        bind_shared_tasks(c, &chain_id, &["submit_for_review", "record_proof"], proof_task)?;
        notify(c, &id, "submit_for_review", "校对", request_key, Some(proof_task))?;
        crate::workbench_webhooks::emit_tx(
            c,
            "writing.submitted_for_review",
            &key.day,
            &id,
            title,
            &key.channel,
            "校对",
            json!({"handoff_id":id,"fact":key.fact,"revision":revision,"request_key":request_key,"task_id":proof_task}),
        )?;
        if key.channel == crate::social_cards::CHANNEL {
            crate::social_cards::sync_review_state(c, &key.day, &key.fact, "in_review")?;
        }
    }
    let chain_created = c
        .execute(
            "INSERT OR IGNORE INTO writing_handoff_chains
             (chain_id,source_task,day,fact,channel,revision,state,created_at,updated_at)
             VALUES (?1,?2,?3,?4,?5,?6,'writing',?7,?7)",
            params![chain_id, source_task, key.day, key.fact, key.channel, revision, now()],
        )?;
    let _ = chain_created;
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
    repair_notification_only: bool,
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
        if prior == next || repair_notification_only {
            if repair_notification_only {
                let chain_id = chain_id_for(handoff_id);
                let sign_task = chain_task_id(c, &chain_id, "sign_off")
                    .ok_or_else(|| anyhow::anyhow!("终审任务尚未绑定原单"))?;
                notify(c, handoff_id, "record_proof", "哈基米", row["request_key"].as_str().unwrap_or_default(), Some(sign_task))?;
                return Ok(json!({
                    "handoff": row,
                    "events": events(c, handoff_id)?,
                    "notifications": notifications(c, handoff_id)?,
                    "chain": chain_view(c, &chain_id).ok(),
                    "notification_repaired": true,
                }));
            }
            return view(c, handoff_id).map_err(Into::into);
        }
        return Err(anyhow::anyhow!("本版校对记录已登记，不得覆盖"));
    }
    if row["state"] != "review" || row["review_revision"] != expected_revision {
        return Err(anyhow::anyhow!("送校版本已变化，请回读原单后按最新版登记"));
    }
    // Proof records the delivered review version; sign_off checks the latest version.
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
    let chain_id = chain_id_for(handoff_id);
    let proof_task = chain_task_id(c, &chain_id, "submit_for_review")
        .ok_or_else(|| anyhow::anyhow!("送校任务尚未绑定原单"))?;
    ensure_task_delivered_with_package(
        c,
        proof_task,
        actor,
        key,
        expected_revision,
        "校对一步直交",
        handoff_id,
    )?;
    let state: String = c.query_row("SELECT state FROM role_work WHERE id=?1", [proof_task], |r| r.get(0))?;
    if !matches!(state.as_str(), "delivered" | "received") {
        return Err(anyhow::anyhow!("请先用校对角色在正式工作台领取并交付送校单"));
    }
    let binding: Option<(String, String, i64)> = c.query_row(
        "SELECT fact,channel,rev FROM role_work_packages WHERE task_id=?1 ORDER BY seq DESC LIMIT 1",
        [proof_task], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
    ).optional()?;
    let (_, _, delivered_revision) = binding
        .filter(|(f, ch, rev)| f == &key.fact && ch == &key.channel && *rev >= expected_revision)
        .ok_or_else(|| anyhow::anyhow!("交付包未绑定送校版本"))?;
    if delivered_revision != expected_revision {
        crate::review::draft_version(c, &(key.day.clone(), key.fact.clone(), key.channel.clone()), delivered_revision)?;
    }
    record_event(c, handoff_id, "record_proof", actor, Some(delivered_revision), row["request_key"].as_str().unwrap_or_default(), body)?;
    record_chain_receive(c, &chain_id, "submit_for_review", proof_task)?;
    complete_chain_action(c, &chain_id, "record_proof", proof_task)?;
    c.execute("UPDATE writing_handoffs SET state='proofed' WHERE handoff_id=?1", [handoff_id])?;
    let sign_task = insert_role_work_task(
        c,
        &key.day,
        &format!("writing:{handoff_id}:signoff"),
        "short",
        &format!("{} · 终审签发", key.fact),
        &format!("依据校对两栏对 rev{} 终审，签发后自动闭环入排期", delivered_revision),
        &key.fact,
        "校对",
        "哈基米",
        "CEO",
        "assigned",
        Some("校对两栏已登记；等待哈基米终审签发"),
        Some(handoff_id),
        None,
    )?;
    bind_chain_task(c, &chain_id, "sign_off", sign_task)?;
    notify(c, handoff_id, "record_proof", "哈基米", row["request_key"].as_str().unwrap_or_default(), Some(sign_task))?;
    crate::workbench_webhooks::emit_tx(
        c,
        "writing.proofed",
        &key.day,
        handoff_id,
        &format!("{} · 校对完成", key.fact),
        &key.channel,
        "哈基米",
        json!({"handoff_id":handoff_id,"fact":key.fact,"revision":delivered_revision,"request_key":row["request_key"],"task_id":sign_task}),
    )?;
    if key.channel == crate::social_cards::CHANNEL {
        crate::social_cards::sync_review_state(c, &key.day, &key.fact, "proofed")?;
    }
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
    let review_key = (key.day.clone(), key.fact.clone(), key.channel.clone());
    crate::review::enforce_x_short_approve_gate(c, &review_key, final_revision)
        .map_err(|e| anyhow::anyhow!("{}", e.1))?;
    if row["state"] != "proofed" || row["review_revision"] != expected_revision {
        return Err(anyhow::anyhow!("校对状态或送校版本已变化，请回读原单"));
    }
    if final_revision < expected_revision {
        return Err(anyhow::anyhow!("终审版不得早于送校版"));
    }
    if current_revision(c, key)? != final_revision {
        return Err(anyhow::anyhow!("终审稿不是当前最新版"));
    }
    let (saved_title, saved_body, _) = crate::review::draft_version(c, &review_key, final_revision)?;
    if saved_title != title || saved_body != body {
        return Err(anyhow::anyhow!("终审正文与已保存版本不一致"));
    }
    if key.channel=="x" {
        let layout=crate::layout::Layout::read(c,&key.day,&key.fact,&key.channel,final_revision)?;
        crate::manual_x::ensure_min_images("x", layout.post_relation(), &layout)
            .map_err(|e| anyhow::anyhow!("{}", e.1))?;
        let current=layout.media_ids().map(str::to_owned).collect::<Vec<_>>();
        let prior=events(c,handoff_id)?.into_iter().find(|e|e["action"]=="submit_for_review")
            .ok_or_else(||anyhow::anyhow!("缺送校图序"))?;
        anyhow::ensure!(prior["body"]["media_ids"]==json!(current),"配图或顺序已变化，请重新送校");
    }
    if key.channel == "x_article" {
        crate::content_gates::validate_x_article_title(title).map_err(|msg| anyhow::anyhow!(msg))?;
    }
    crate::content_gates::validate_no_verification_tags(title, body, cover_text)
        .map_err(|msg| anyhow::anyhow!(msg))?;
    if key.channel == crate::social_cards::CHANNEL {
        crate::social_cards::validate_gate_for_fact(c, &key.day, &key.fact, title, body)?;
        crate::review::perform_approve_tx(
            c,
            &review_key,
            final_revision,
            "签发即审定：图文终审签发覆盖审定实质",
            actor,
        )
        .map_err(|error| anyhow::anyhow!("图文签发审定失败：{}", error.1))?;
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
    let chain_id = chain_id_for(handoff_id);
    let sign_task = chain_task_id(c, &chain_id, "sign_off")
        .ok_or_else(|| anyhow::anyhow!("终审任务尚未绑定原单"))?;
    ensure_task_delivered_with_package(
        c,
        sign_task,
        actor,
        key,
        final_revision,
        "终审签发一步直交",
        handoff_id,
    )?;
    let state: String = c.query_row("SELECT state FROM role_work WHERE id=?1", [sign_task], |r| r.get(0))?;
    if !matches!(state.as_str(), "delivered" | "received") {
        return Err(anyhow::anyhow!("请先用哈基米角色在正式工作台领取并交付终审单"));
    }
    let binding: Option<(String, String, i64)> = c.query_row(
        "SELECT fact,channel,rev FROM role_work_packages WHERE task_id=?1 ORDER BY seq DESC LIMIT 1",
        [sign_task], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
    ).optional()?;
    if binding.as_ref().is_none_or(|(f, ch, rev)| f != &key.fact || ch != &key.channel || *rev != final_revision) {
        return Err(anyhow::anyhow!("终审交付包未绑定签发版本"));
    }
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
    let design_task = if key.channel == crate::social_cards::CHANNEL {
        Some(insert_role_work_task(
            c,
            &key.day,
            &format!("writing:{handoff_id}:social-card-design"),
            "image",
            &format!("{} · 图文卡片设计", key.fact),
            &format!("按签发 rev{final_revision} 的 cards_meta 制作 3:4 竖图并用 attach-images 挂回图文包"),
            &key.fact,
            "哈基米",
            "平面设计师",
            "CEO",
            "assigned",
            Some("文案已签发，等待设计师挂图"),
            Some(handoff_id),
            None,
        )?)
    } else {
        None
    };
    crate::workbench_webhooks::emit_tx_keyed(
        c,
        "writing.approved",
        &key.day,
        handoff_id,
        title,
        &key.channel,
        if key.channel == crate::social_cards::CHANNEL { "平面设计师" } else { "CEO" },
        json!({"handoff_id":handoff_id,"fact":key.fact,"revision":final_revision,"request_key":row["request_key"],"task_id":design_task.unwrap_or(sign_task)}),
        Some(&format!("writing.approved:{}:{handoff_id}:r{final_revision}", key.day)),
    )?;
    if key.channel == crate::social_cards::CHANNEL {
        crate::social_cards::sync_review_state(c, &key.day, &key.fact, "approved")?;
    }
    complete_chain_action(c, &chain_id, "sign_off", sign_task)?;
    // 方案 B(签发即自动交接):x 渠道短帖在签发落账的同一事务内自动完成
    // ceo_register 登记、交付单闭环与发布单领取,把链直接推进到
    // 「publish 单 claimed + 包已签收」状态。失败时回退到原人工通道
    // (建 assigned 态 ceo_register 单并通知 CEO),签发本身不被下游卡死。
    // 其他渠道(长文/串帖/web)仍走原人工登记流程。
    // savepoint 隔离:自动交接中途失败时回滚本段、不留半截入库,
    // 再回退人工通道——否则已落账的 approve/ceo_register 事件会与
    // 人工补办的 assigned 登记单互相打架。签发落账本身在 savepoint 之外,
    // 不受自动交接成败影响。
    if key.channel != crate::social_cards::CHANNEL {
        let auto = {
            c.execute_batch("SAVEPOINT signoff_auto_handoff")?;
            let outcome = auto_formal_handoff(c, key, handoff_id, final_revision);
            match outcome {
                Ok(()) => {
                    c.execute_batch("RELEASE signoff_auto_handoff")?;
                    true
                }
                Err(_) => {
                    let _ = c.execute_batch("ROLLBACK TO signoff_auto_handoff");
                    let _ = c.execute_batch("RELEASE signoff_auto_handoff");
                    false
                }
            }
        };
        if !auto {
            let ceo_task = insert_role_work_task(
                c, &key.day, &format!("writing:{handoff_id}:ceo-register"), "short",
                &format!("{} · CEO 登记签收", key.fact),
                &format!("登记签发 rev{final_revision} 的审核依据、目标平台与交付包"),
                &key.fact, "哈基米", "CEO", "CEO", "assigned",
                Some("哈基米已签发，CEO 仅登记审核依据并按包签收"),
                Some(handoff_id), None,
            )?;
            bind_chain_task(c, &chain_id, "ceo_register", ceo_task)?;
            notify(c, handoff_id, "sign_off", "CEO", row["request_key"].as_str().unwrap_or_default(), Some(ceo_task))?;
        }
    }
    view(c, handoff_id)
}

/// 方案 B1+B2a:签发成功后,在同一事务内自动完成 T1-T5 的人肉倒手。
///
/// 步骤(全部复用现有积木,request_key 与人工通道逐字一致):
///   B2a. 若签发稿版尚无 approved 决定,自动 approve(签发即审定);
///   1.  自动登记 ceo_register 事件(固定模板值),handoff 置 registered,
///       并以代码闭环 ceo_register role_work 单(保持台账完整、审计可见);
///   2.  自动建 delivery 单并直建 received 态(绑定签发稿版交付包);
///   3.  自动建 publish 单并以 CEO 名义 claim(authorize 的硬前置);
///   4.  bind_shared_tasks + complete_chain_action 把链步 5-11 标记完成。
///
/// 关键约束:delivery/publish 的 request_key 必须精确为
/// `writing:{handoff_id}:delivery` / `:publish`,否则 authorize 的唯一性
/// 检查与 signed_assignment 的排除逻辑取不到这条单。返回 Err 时调用方
/// 回退到人工 ceo_register 通道,不写任何自动交接痕迹。
fn ensure_task_delivered_with_package(
    c: &Connection,
    task_id: i64,
    actor: &str,
    key: &Key,
    revision: i64,
    summary: &str,
    artifact: &str,
) -> Result<()> {
    let state: String = c.query_row("SELECT state FROM role_work WHERE id=?1", [task_id], |r| r.get(0))?;
    if matches!(state.as_str(), "delivered" | "received") {
        return Ok(());
    }
    if !matches!(state.as_str(), "assigned" | "claimed") {
        return Err(anyhow::anyhow!("关联任务状态异常（{state}），请回读原单"));
    }
    let at = now();
    if state == "assigned" {
        c.execute(
            "INSERT INTO role_work_events VALUES (?1,'claim',?2,?3)",
            params![task_id, actor, at],
        )?;
    }
    let next_seq: i64 = c.query_row(
        "SELECT COALESCE(MAX(seq),0)+1 FROM role_work_packages WHERE task_id=?1",
        [task_id],
        |r| r.get(0),
    )?;
    c.execute(
        "INSERT INTO role_work_packages(task_id,seq,day,fact,channel,rev,result,artifact,delivered_at)
         VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9)",
        params![task_id, next_seq, key.day, key.fact, key.channel, revision, summary, artifact, at],
    )?;
    c.execute(
        "INSERT INTO role_work_events VALUES (?1,'deliver',?2,?3)",
        params![task_id, actor, at],
    )?;
    c.execute(
        "UPDATE role_work SET state='delivered',result=?2,artifact=?3 WHERE id=?1",
        params![task_id, summary, artifact],
    )?;
    Ok(())
}

fn target_platform_for_channel(channel: &str) -> &str {
    match channel {
        "x" | "x_article" | "x_thread" => "X",
        "web" | "website" | "blog" => "Website",
        "daily" => "Daily",
        other => other,
    }
}

fn handoff_request_key(c: &Connection, handoff_id: &str) -> Result<String> {
    c.query_row(
        "SELECT request_key FROM writing_handoffs WHERE handoff_id=?1",
        [handoff_id],
        |r| r.get(0),
    )
    .map_err(Into::into)
}

fn auto_formal_handoff(
    c: &Connection,
    key: &Key,
    handoff_id: &str,
    final_revision: i64,
) -> Result<()> {
    let chain_id = chain_id_for(handoff_id);
    let review_key = (key.day.clone(), key.fact.clone(), key.channel.clone());

    // B2a 签发即审定:尚无 approved 决定时自动 approve。一版一票已决不改——
    // 已 approved 视为幂等成功;已 changes_requested 则由 perform 原样报错,
    // 整个自动交接失败并回退人工通道。
    crate::review::perform_approve_tx(c, &review_key, final_revision, "签发即审定:终审签发覆盖审定实质", "CEO")
        .map_err(|e| anyhow::anyhow!("自动审定失败:{}", e.1))?;

    // 第 1 步:自动登记 ceo_register 事件(固定模板值)并闭环登记单。
    let ceo_task = insert_role_work_task(
        c,
        &key.day,
        &format!("writing:{handoff_id}:ceo-register"),
        "short",
        &format!("{} · CEO 登记签收", key.fact),
        &format!("登记签发 rev{final_revision} 的审核依据、目标平台与交付包"),
        &key.fact,
        "哈基米",
        "CEO",
        "CEO",
        "received",
        Some("签发自动登记:审核依据、目标平台与交付包一并落账"),
        Some(handoff_id),
        Some((key.fact.as_str(), key.channel.as_str(), final_revision)),
    )?;
    bind_chain_task(c, &chain_id, "ceo_register", ceo_task)?;
    record_event(
        c,
        handoff_id,
        "ceo_register",
        "CEO",
        Some(final_revision),
        &handoff_request_key(c, handoff_id)?,
        json!({
            "target_platform": target_platform_for_channel(&key.channel),
            "existing_authorization": "签发自动登记",
            "receipt_ref": handoff_id,
            "receive_package_owner": "CEO",
            "text_signer": "哈基米",
            "ledger_actor": "CEO",
            "auto_handoff": true,
        }),
    )?;
    c.execute("UPDATE writing_handoffs SET state='registered' WHERE handoff_id=?1", [handoff_id])?;
    complete_chain_action(c, &chain_id, "ceo_register", ceo_task)?;

    // 第 2 步:自动建 delivery 单并直建 received 态。insert_role_work_task
    // 在 received 态自动补齐 assign/claim/deliver/receive 事件与已签收交付包。
    let delivery_task = insert_role_work_task(
        c,
        &key.day,
        &format!("writing:{handoff_id}:delivery"),
        delivery_kind_for_channel(&key.channel),
        &format!("{} · 正式交付单", key.fact),
        &format!("按签发 rev{final_revision} 自动交付并签收当前稿版"),
        &key.fact,
        "CEO",
        "写手",
        "CEO",
        "received",
        Some("签发自动交付:签发稿版连写带配图一次交接"),
        Some(handoff_id),
        Some((key.fact.as_str(), key.channel.as_str(), final_revision)),
    )?;
    bind_shared_tasks(
        c,
        &chain_id,
        &[
            "dispatch_delivery",
            "writer_claim",
            "deliver_version",
            "ceo_receive",
            "delivery_package",
        ],
        delivery_task,
    )?;
    for action in ["dispatch_delivery", "writer_claim", "deliver_version", "delivery_package"] {
        complete_chain_action(c, &chain_id, action, delivery_task)?;
    }
    record_chain_receive(c, &chain_id, "ceo_receive", delivery_task)?;

    // 第 3 步:自动建 publish 单并以 CEO 名义 claim。ensure_publish_task_for_delivery
    // 以 assigned 态建单,随后立即补 claim 事件并置 claimed——这正是 authorize 的
    // 「publish 单被签收负责人本人 claim」硬条件。
    let publish_task = ensure_publish_task_for_delivery(c, &key.day, delivery_task, handoff_id)?;
    if key.channel == "web" {
        // web 没有浏览器扩展发帖链；website_publish 单必须保持 assigned 给写手领取，
        // 不能像 X 一样由 CEO 立即占位 claim，否则官网台账永远不会露出真正待办。
        complete_chain_action(c, &chain_id, "dispatch_publish", publish_task)?;
    } else {
        let at = now();
        c.execute(
            "INSERT INTO role_work_events VALUES (?1,'claim','CEO',?2)",
            params![publish_task, at],
        )?;
        c.execute(
            "UPDATE role_work SET state='claimed' WHERE id=?1 AND state='assigned'",
            [publish_task],
        )?;
        for action in ["dispatch_publish", "publisher_claim", "publish_package"] {
            complete_chain_action(c, &chain_id, action, publish_task)?;
        }
    }

    c.execute("UPDATE writing_handoff_chains SET state='formal_handoff',updated_at=?2 WHERE chain_id=?1", params![chain_id, now()])?;
    Ok(())
}

/// 签发双入口合一（item 620）：当调用方直接通过 `draft_reviews` 入口（界面按钮或
/// `POST /api/days/{day}/drafts/{fact}/{channel}/review` `action=approve`）批准终稿，
/// 而未走 `writing_handoff` `sign_off` 通道时，在同一事务内自动补齐交接单并触发
/// `auto_formal_handoff`，把草稿直接推进到「registered + delivery(received) +
/// publish(claimed by CEO)」就绪态，彻底消灭「已 approve 却未进发射队列」断链。
pub(crate) fn auto_bridge_on_approve(
    c: &Connection,
    day: &str,
    fact: &str,
    channel: &str,
    rev: i64,
    actor: &str,
    note: &str,
) -> Result<bool> {
    if channel == crate::social_cards::CHANNEL {
        return Ok(false);
    }
    let required_tables: i64 = c.query_row(
        "SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name IN          ('writing_handoffs','writing_handoff_chains','writing_handoff_events','role_work','role_work_packages','role_work_events')",
        [],
        |r| r.get(0),
    )?;
    if required_tables < 6 {
        return Ok(false);
    }
    let already_registered: bool = c.query_row(
        "SELECT EXISTS(SELECT 1 FROM writing_handoffs          WHERE day=?1 AND fact=?2 AND channel=?3 AND final_revision=?4 AND state='registered')",
        params![day, fact, channel, rev],
        |r| r.get(0),
    )?;
    if already_registered {
        return Ok(true);
    }

    let key = Key {
        day: day.to_owned(),
        fact: fact.to_owned(),
        channel: channel.to_owned(),
    };
    let signer = if actor.trim().is_empty() { "哈基米" } else { actor.trim() };

    c.execute_batch("SAVEPOINT approve_bridge_handoff")?;
    let outcome: Result<()> = (|| {
        let existing: Option<(String, String)> = c
            .query_row(
                "SELECT handoff_id, request_key FROM writing_handoffs                  WHERE day=?1 AND fact=?2 AND channel=?3 AND state != 'registered'                  ORDER BY rowid DESC LIMIT 1",
                params![day, fact, channel],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()?;

        let handoff_id = if let Some((id, req_key)) = existing {
            c.execute(
                "UPDATE writing_handoffs SET state='signed',final_revision=?2,updated_at=?3 WHERE handoff_id=?1",
                params![&id, rev, now()],
            )?;
            let has_signoff: bool = c.query_row(
                "SELECT EXISTS(SELECT 1 FROM writing_handoff_events WHERE handoff_id=?1 AND action='sign_off')",
                [&id],
                |r| r.get(0),
            )?;
            if !has_signoff {
                record_event(
                    c,
                    &id,
                    "sign_off",
                    signer,
                    Some(rev),
                    &req_key,
                    json!({
                        "auto_bridged_from_approve": true,
                        "note": note,
                    }),
                )?;
                crate::workbench_webhooks::emit_tx_keyed(
                    c,
                    "writing.approved",
                    day,
                    &id,
                    fact,
                    channel,
                    "CEO",
                    json!({"handoff_id":id,"fact":fact,"revision":rev,"auto_bridged_from_approve":true}),
                    Some(&format!("writing.approved:{day}:{id}:r{rev}")),
                )?;
            }
            id
        } else {
            let req_key = format!("approve-bridge-{fact}-{channel}-r{rev}");
            let id = format!("WH-{}-{}", day.replace('-', ""), req_key);
            let chain_id = chain_id_for(&id);
            let source_task = insert_role_work_task(
                c,
                day,
                &format!("writing:{id}:source"),
                "short",
                &format!("{fact} · 终审签发自动桥接原单"),
                &format!("通过 draft_reviews 批准 rev{rev} 时自动补齐交接原单"),
                fact,
                "CEO",
                "写手",
                "CEO",
                "received",
                Some("approve_auto_bridge"),
                Some(&id),
                Some((fact, channel, rev)),
            )?;
            let at = now();
            c.execute(
                "INSERT INTO writing_handoffs(handoff_id,day,kind,source_task,request_key,fact,channel,                 review_revision,final_revision,state,created_at,updated_at)                  VALUES (?1,?2,'writing',?3,?4,?5,?6,?7,?7,'signed',?8,?8)",
                params![&id, day, source_task, &req_key, fact, channel, rev, &at],
            )?;
            create_chain(c, &chain_id, source_task, day, fact, channel, rev)?;
            record_event(
                c,
                &id,
                "submit_for_review",
                "写手",
                Some(rev),
                &req_key,
                json!({
                    "auto_bridged_from_approve": true,
                    "source_task": source_task,
                }),
            )?;
            record_event(
                c,
                &id,
                "sign_off",
                signer,
                Some(rev),
                &req_key,
                json!({
                    "auto_bridged_from_approve": true,
                    "note": note,
                }),
            )?;
            crate::workbench_webhooks::emit_tx_keyed(
                c,
                "writing.approved",
                day,
                &id,
                fact,
                channel,
                "CEO",
                json!({"handoff_id":id,"fact":fact,"revision":rev,"auto_bridged_from_approve":true}),
                Some(&format!("writing.approved:{day}:{id}:r{rev}")),
            )?;
            id
        };

        auto_formal_handoff(c, &key, &handoff_id, rev)
    })();

    match outcome {
        Ok(()) => {
            c.execute_batch("RELEASE approve_bridge_handoff")?;
            Ok(true)
        }
        Err(_) => {
            let _ = c.execute_batch("ROLLBACK TO approve_bridge_handoff");
            let _ = c.execute_batch("RELEASE approve_bridge_handoff");
            Ok(false)
        }
    }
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
    let key=Key{day:row["day"].as_str().unwrap_or_default().into(),fact:row["fact"].as_str().unwrap_or_default().into(),channel:row["channel"].as_str().unwrap_or_default().into()};
    anyhow::ensure!(current_revision(c,&key)?==expected_revision,"签发版本已过时");
    crate::review::approved_fingerprint(c,&(key.day,key.fact,key.channel),expected_revision)?;
    let ceo_task = chain_task_id(c, &chain_id, "ceo_register")
        .ok_or_else(|| anyhow::anyhow!("CEO 登记任务尚未绑定原单"))?;
    let package: Option<(String, String, i64, Option<String>)> = c.query_row(
        "SELECT fact,channel,rev,received_at FROM role_work_packages WHERE task_id=?1 ORDER BY seq DESC LIMIT 1",
        [ceo_task], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
    ).optional()?;
    if package.as_ref().is_none_or(|(_, _, _, received_at)| received_at.is_none()) {
        return Err(anyhow::anyhow!("请先由指定接收人在正式工作台按实际包签收登记单"));
    }
    let binding = package.map(|(fact, channel, rev, _)| (fact, channel, rev));
    if binding.as_ref().is_none_or(|(f, ch, rev)| f != &row["fact"].as_str().unwrap_or_default() || ch != &row["channel"].as_str().unwrap_or_default() || *rev != expected_revision) {
        return Err(anyhow::anyhow!("CEO 登记交付包未绑定签发版本"));
    }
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
    complete_chain_action(c, &chain_id, "ceo_register", ceo_task)?;
    let delivery_task = insert_role_work_task(
        c, &row["day"].as_str().unwrap_or_default(), &format!("writing:{handoff_id}:delivery"), delivery_kind_for_channel(row["channel"].as_str().unwrap_or_default()),
        &format!("{} · 正式交付单", row["fact"].as_str().unwrap_or_default()),
        &format!("按签发 rev{} 领取并绑定当前稿版", expected_revision),
        row["fact"].as_str().unwrap_or_default(), "CEO", "写手", "CEO", "assigned", None, Some(handoff_id), None,
    )?;
    bind_shared_tasks(
        c,
        &chain_id,
        &[
            "dispatch_delivery",
            "writer_claim",
            "deliver_version",
            "ceo_receive",
            "delivery_package",
        ],
        delivery_task,
    )?;
    notify(c, handoff_id, "ceo_register", "写手", request_key, Some(delivery_task))?;
    c.execute("UPDATE writing_handoff_chains SET state='formal_handoff',updated_at=?2 WHERE chain_id=?1", params![chain_id, now()])?;
    view(c, handoff_id)
}

fn apply_local(c: &mut Connection, key: &Key, action: Action) -> ApiResult<Value> {
    let tx = c.transaction_with_behavior(TransactionBehavior::Immediate).map_err(sql)?;
    let (actor,role,prior)=match &action{
        Action::SubmitSaved{actor,..}|Action::SubmitForReview{actor,..}|Action::ResubmitForReview{actor,..}=>(actor,"写手",None),
        Action::RecordProof{actor,handoff_id,..}=>(actor,"校对",Some(handoff_id)),
        Action::SignOff{actor,handoff_id,..}=>(actor,"哈基米",Some(handoff_id)),
        Action::CeoRegister{actor,handoff_id,..}=>(actor,"CEO",Some(handoff_id)),
    };
    if actor!=role{return Err(invalid(StatusCode::CONFLICT,"经办角色与当前步骤不符"))}
    if let Some(id)=prior{
        let matches:bool=tx.query_row("SELECT EXISTS(SELECT 1 FROM writing_handoffs
            WHERE handoff_id=?1 AND day=?2 AND fact=?3 AND channel=?4)",
            params![id,key.day,key.fact,key.channel],|r|r.get(0)).map_err(sql)?;
        if !matches{return Err(invalid(StatusCode::CONFLICT,"交接单与业务日、稿号或渠道不符"))}
    }
    let result = match action {
        Action::SubmitSaved{actor,revision,material_refs}=>{
            if key.channel!="x"||key.day.as_str()<"2026-12-16"||material_refs.is_empty(){
                return Err(invalid(StatusCode::CONFLICT,"仅限试点新短帖，需附材料引用"))
            }
            let (source,plan,ver):(i64,String,i64)=tx.query_row(
                "SELECT p.rowid,p.plan_item_id,p.current_version FROM plan_items p
                 JOIN plan_item_links l ON l.plan_item_id=p.plan_item_id AND l.plan_item_version=p.current_version
                 JOIN plan_item_versions v ON v.plan_item_id=p.plan_item_id AND v.version=p.current_version
                 WHERE l.business_day=?1 AND l.fact=?2 AND l.channel='x' AND l.revision=?3 AND v.event<>'withdraw'",
                params![key.day,key.fact,revision],|r|Ok((r.get(0)?,r.get(1)?,r.get(2)?))).optional().map_err(sql)?
                .ok_or_else(||invalid(StatusCode::CONFLICT,"未找到同版本有效清单"))?;
            let rk=format!("x-{}-{source}-{}-r{revision}",key.day,key.fact);
            let exists:bool=tx.query_row("SELECT EXISTS(SELECT 1 FROM role_work WHERE day=?1 AND fact=?2 AND kind IN ('short','publish'))
                AND NOT EXISTS(SELECT 1 FROM writing_handoffs WHERE request_key=?3)",params![key.day,key.fact,rk],|r|r.get(0)).map_err(sql)?;
            if exists{return Err(invalid(StatusCode::CONFLICT,"已有在办交接或发布单，请回读原单，不重复派发"))}
            let k=(key.day.clone(),key.fact.clone(),key.channel.clone());
            let (title,body,_)=crate::review::draft_version(&tx,&k,revision)?;
            let layout=crate::layout::Layout::read(&tx,&key.day,&key.fact,&key.channel,revision)?;
            let media=layout.media_ids().map(str::to_owned).collect::<Vec<_>>();
            let binding=json!({"plan_item_id":plan,"plan_item_version":ver});
            submit_for_review(&tx,key,&actor,&rk,revision,&title,&body,source,Some(&binding),&media,&material_refs)
        }
        Action::SubmitForReview { actor, request_key, revision, title, body, source_task, layout, media_ids, material_refs } =>
            submit_for_review(&tx, key, &actor, &request_key, revision, &title, &body, source_task, layout.as_ref(), &media_ids, &material_refs),
        Action::ResubmitForReview { actor, request_key, revision, title, body, source_task, layout, media_ids, material_refs } => {
            if revision <= 0 || request_key.trim().is_empty() {
                return Err(invalid(StatusCode::BAD_REQUEST, "更正送校必须带新版和新交接编号"));
            }
            submit_for_review(&tx, key, &actor, &request_key, revision, &title, &body, source_task, layout.as_ref(), &media_ids, &material_refs)
        }
        Action::RecordProof { actor, handoff_id, expected_revision, hard_errors, fact_bottom_lines, scope, checked_media, evidence_refs, actual_result, reason, repair_notification_only } =>
            record_proof(&tx, key, &handoff_id, &actor, expected_revision, &hard_errors, &fact_bottom_lines, &scope, &checked_media, &evidence_refs, actual_result.as_deref(), reason.as_deref(), repair_notification_only),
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

pub(crate) fn advance_for_role_work(
    c: &mut Connection,
    day: &str,
    task_id: i64,
    req: &Value,
) -> ApiResult<Value> {
    // A claim and its session, or a receipt and the resulting publish task,
    // must either both survive an interruption or both roll back.
    let tx = c.transaction_with_behavior(TransactionBehavior::Immediate).map_err(sql)?;
    let result = advance_in_tx(&tx, day, task_id, req)?;
    tx.commit().map_err(sql)?;
    Ok(result)
}

fn advance_in_tx(c: &Connection, day: &str, task_id: i64, req: &Value) -> ApiResult<Value> {
    let action = req.get("action").and_then(Value::as_str).unwrap_or_default();
    let actor = req.get("actor").and_then(Value::as_str).unwrap_or_default().trim();
    let session = req.get("session").and_then(Value::as_str).unwrap_or_default().trim();
    let stages: Vec<String> = c.prepare(
        "SELECT action FROM writing_handoff_chain_steps WHERE task_id=?1 ORDER BY step",
    ).map_err(sql)?
        .query_map([task_id], |r| r.get(0)).map_err(sql)?
        .collect::<rusqlite::Result<_>>().map_err(sql)?;
    let stage = stages.first().cloned()
        .ok_or_else(|| invalid(StatusCode::NOT_FOUND, "这张任务不是写作交接正式任务"))?;
    let (task_day, expected_actor, _expected_fact): (String, String, String) = c.query_row(
        "SELECT day,assignee,COALESCE(fact,'') FROM role_work WHERE id=?1",
        [task_id], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
    ).map_err(sql)?;
    if task_day != day {
        return Err(invalid(StatusCode::BAD_REQUEST, "任务业务日与接口业务日不一致"));
    }
    if canonical_action(action) == "receive" {
        let recipient: String = c.query_row("SELECT recipient FROM role_work WHERE id=?1", [task_id], |r| r.get(0)).map_err(sql)?;
        if actor != recipient {
            return Err(invalid(StatusCode::CONFLICT, "该动作由任务上指定的角色处理"));
        }
    } else if matches!(canonical_action(action), "claim" | "deliver") && actor != expected_actor {
        return Err(invalid(StatusCode::CONFLICT, "该动作由任务上指定的角色处理"));
    }
    if stage == "publish_package" {
        if canonical_action(action) == "claim" {
            return Ok(json!({"advanced": false, "stage": stage, "note": "发布领取保持正式发布岗操作，不自动发帖"}));
        }
        return Err(invalid(StatusCode::CONFLICT, "发布单领取后才能继续办理"));
    }
    let canonical = match canonical_action(action) {
        "claim" => "claim",
        "deliver" => "deliver",
        "receive" => "receive",
        _ => return Err(invalid(StatusCode::BAD_REQUEST, "只支持领取、交付和签收")),
    };
    if canonical == "claim" {
        if session.is_empty() {
            return Err(invalid(StatusCode::BAD_REQUEST, "领取必须带会话编号"));
        }
        let owner: Option<String> = c.query_row(
            "SELECT session FROM writing_handoff_claims WHERE task_id=?1 ORDER BY created_at LIMIT 1",
            [task_id], |r| r.get(0),
        ).optional().map_err(sql)?;
        if owner.as_deref().is_some_and(|s| s != session) {
            return Err(invalid(StatusCode::CONFLICT, "该任务已被另一会话领取；落败会话不能继续办理"));
        }
        c.execute(
            "INSERT OR IGNORE INTO writing_handoff_claims(task_id,session,actor,created_at) VALUES (?1,?2,?3,?4)",
            params![task_id, session, actor, now()],
        ).map_err(sql)?;
    } else if canonical == "deliver" {
        let owner: Option<String> = c.query_row(
            "SELECT session FROM writing_handoff_claims WHERE task_id=?1 ORDER BY created_at LIMIT 1",
            [task_id], |r| r.get(0),
        ).optional().map_err(sql)?;
        if owner.is_none() || owner.as_deref().is_some_and(|s| s != session) {
            return Err(invalid(StatusCode::CONFLICT, "只有有效领取会话才能继续交付"));
        }
    }
    let mut payload = json!({"action": canonical, "id": task_id, "actor": actor});
    if canonical == "deliver" {
        payload["result"] = req.get("result").cloned().unwrap_or_else(|| json!(format!("{stage} 正式办理")));
        payload["artifact"] = req.get("artifact").cloned().unwrap_or(Value::Null);
        payload["binding"] = req.get("binding").cloned().unwrap_or(Value::Null);
    } else if canonical == "receive" {
        let package_req = req.get("package").and_then(Value::as_i64)
            .ok_or_else(|| invalid(StatusCode::BAD_REQUEST, "签收必须指定交付包序号"))?;
        payload["package"] = json!(package_req);
    }
    crate::work_handoffs::apply_local_in_tx(
        c,
        std::path::Path::new("."),
        std::path::Path::new("."),
        day,
        serde_json::from_value(payload).map_err(|e| invalid(StatusCode::BAD_REQUEST, &format!("动作格式无效：{e}")))?,
    )?;
    if stages.iter().any(|s| s == "deliver_version" || s == "ceo_receive") && canonical == "receive" {
        let handoff_id: String = c.query_row(
            "SELECT artifact FROM role_work WHERE id=?1", [task_id], |r| r.get(0),
        ).map_err(sql)?;
        ensure_publish_task_for_delivery(c, day, task_id, &handoff_id)
            .map_err(|e| invalid(StatusCode::INTERNAL_SERVER_ERROR, &e.to_string()))?;
    }
    let task = crate::work_handoffs::one_task(c, day, task_id, crate::publish_work::Observation::live())?;
    Ok(json!({"advanced": true, "stage": stage, "role_work": task}))
}

fn canonical_action(action: &str) -> &str {
    match action {
        "claim" => "claim",
        "deliver" => "deliver",
        "receive" => "receive",
        _ => "",
    }
}

/// Rebuild the publish task when CEO receipt already committed but the
/// compensation step was lost by an older timeout/rollback path.  This is
/// deliberately idempotent and only accepts a received delivery task.
fn ensure_publish_task_for_delivery(
    c: &Connection,
    day: &str,
    delivery_task: i64,
    handoff_id: &str,
) -> Result<i64> {
    let chain_id = chain_id_for(handoff_id);
    let existing: Option<i64> = c
        .query_row(
            "SELECT task_id FROM writing_handoff_chain_steps
             WHERE chain_id=?1 AND action='publish_package' AND task_id IS NOT NULL",
            [&chain_id],
            |r| r.get(0),
        )
        .optional()?;
    if let Some(id) = existing {
        return Ok(id);
    }
    let state: String = c.query_row(
        "SELECT state FROM role_work WHERE id=?1 AND day=?2",
        params![delivery_task, day],
        |r| r.get(0),
    )?;
    if state != "received" {
        return Err(anyhow::anyhow!("CEO 交付单尚未完成签收"));
    }
    let (fact, channel, revision): (String, String, i64) = c.query_row(
        "SELECT fact,channel,rev FROM role_work_packages
         WHERE task_id=?1 ORDER BY seq DESC LIMIT 1",
        [delivery_task],
        |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
    )?;
    c.execute(
        "UPDATE writing_handoff_chain_steps SET task_id=NULL,state='pending',completed_at=NULL
         WHERE chain_id=?1 AND action='publish_package'",
        [&chain_id],
    )?;
    let website = channel == "web";
    let kind = if website { "website_publish" } else { "publish" };
    let title = if website {
        format!("{fact} · 官网发布单")
    } else {
        format!("{fact} · 正式发布单")
    };
    let brief = if website {
        format!("按签发 rev{revision} 已交付包派官网发布单；登记中英公开 URL 前不得结案")
    } else {
        format!("按签发 rev{revision} 已交付包派发布单，发布岗领取后不自动发帖")
    };
    let assignee = if website { "写手" } else { "CEO" };
    let recipient = if website { "CEO" } else { "采集" };
    let publish_task = insert_role_work_task(
        c,
        day,
        &format!("writing:{handoff_id}:publish"),
        kind,
        &title,
        &brief,
        &fact,
        publish_dispatcher_for_channel(&channel),
        assignee,
        recipient,
        "assigned",
        None,
        Some(handoff_id),
        None,
    )?;
    bind_shared_tasks(
        c,
        &chain_id,
        &["dispatch_publish", "publisher_claim", "publish_package"],
        publish_task,
    )?;
    if website {
        let draft_title: String = c.query_row(
            "SELECT title FROM draft_versions WHERE day=?1 AND fact=?2 AND channel='web' AND rev=?3",
            params![day, fact, revision],
            |r| r.get(0),
        )?;
        crate::website_blog::ensure_web_original_tx(c, day, &fact, &draft_title, publish_task)?;
    }
    Ok(publish_task)
}
#[cfg(test)]
mod tests {
    use super::*;
    use crate::{article_delivery::signed_assignment, creative_plan, work_handoffs};
    use sha2::Digest;
    use chrono::TimeZone;

    fn db() -> pool::Conn {
        static SEQ: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
        let id = SEQ.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        let path = std::env::temp_dir().join(format!("ym-writing-handoff-test-{}-{id}.sqlite", std::process::id()));
        let mut c = connection(&path).unwrap();
        let tx = c.transaction().unwrap();
        tx.execute("INSERT OR IGNORE INTO snapshots VALUES ('2026-12-15',?1,1)", [r#"{"facts":[{"id":"P-TEST-WH-01","title":"试点事实卡"}]}"#]).unwrap();
        tx.execute("INSERT OR IGNORE INTO plan_items(plan_item_id,business_day,request_key,created_at,created_by,current_version) VALUES ('PLAN-WH-01','2026-12-15','wh-x-01','2026-12-15T00:00:00Z','哈基米',1)", []).unwrap();
        tx.execute("INSERT OR IGNORE INTO plan_item_versions(plan_item_id,version,event,snapshot,actor,reason,changed_at) VALUES ('PLAN-WH-01',1,'create',?1,'哈基米','试点','2026-12-15T00:00:00Z')", [r#"{"request_key":"wh-x-01","title":"试点 X 稿","materials":["P-TEST-WH-01"],"carrier":"X"}"#]).unwrap();
        tx.commit().unwrap();
        c
    }
    fn key() -> Key { Key { day: "2026-12-15".into(), fact: "P-TEST-WH-01".into(), channel: "x".into() } }
    fn save(c: &mut pool::Conn, rev: i64, title: &str, body: &str) {
        let tx = c.transaction().unwrap();
        tx.execute("INSERT OR IGNORE INTO drafts(day,fact,channel,owner,fact_snapshot) VALUES ('2026-12-15','P-TEST-WH-01','x','写手','{}')", []).unwrap();
        tx.execute("INSERT INTO draft_versions(day,fact,channel,rev,title,body,saved_at) VALUES ('2026-12-15','P-TEST-WH-01','x',?1,?2,?3,'2026-12-15T01:00:00Z') ON CONFLICT(day,fact,channel,rev) DO UPDATE SET title=excluded.title,body=excluded.body", params![rev,title,body]).unwrap();
        tx.execute("INSERT OR IGNORE INTO draft_layouts(day,fact,channel,rev,body) VALUES ('2026-12-15','P-TEST-WH-01','x',?1,?2)", params![rev,r#"{"cover":null,"images":[{"media":"img-1","after":1,"alt":"试点截图"}]}"#]).unwrap();
        creative_plan::bind_draft(&tx,"2026-12-15","P-TEST-WH-01","x",rev,"PLAN-WH-01",1).unwrap();
        tx.commit().unwrap();
    }
    fn submit(c: &mut Connection, rk: &str, rev: i64, title: &str, body: &str) -> Value {
        apply_local(c,&key(),Action::SubmitForReview{actor:"写手".into(),request_key:rk.into(),revision:rev,title:title.into(),body:body.into(),source_task:7001,layout:Some(json!({"cover":null,"images":[{"media":"img-1","after":1,"alt":"试点截图"}]})),media_ids:vec!["img-1".into()],material_refs:vec!["P-TEST-WH-01".into()]}).unwrap()
    }
    fn task_id(c: &Connection, id: &str, action: &str) -> i64 { chain_task_id(c,&chain_id_for(id),action).unwrap() }
    fn role_act(c: &mut Connection, id: i64, action: &str, actor: &str, rev: i64) {
        let session = format!("test-{}-{}", id, actor);
        let req = json!({"action":action,"actor":actor,"session":session,"result":format!("{action} by {actor}"),"artifact":"HANDOFF-STEP","binding":{"fact":"P-TEST-WH-01","channel":"x","revision":rev}});
        advance_for_role_work(c,"2026-12-15",id,&req).unwrap();
    }
    fn role_act_receive(c: &mut Connection, id: i64, actor: &str, package: i64) {
        let req = json!({"action":"receive","actor":actor,"session":format!("test-{}-{}", id, actor),"package":package});
        advance_for_role_work(c,"2026-12-15",id,&req).unwrap();
    }
    fn proof(c: &mut Connection, id: &str, rev: i64, hard: Vec<String>) -> Result<Value,ApiError> {
        let t=task_id(c,id,"submit_for_review");
        let state: String=c.query_row("SELECT state FROM role_work WHERE id=?1",[t],|r|r.get(0)).unwrap();
        if state == "assigned" { role_act(c,t,"claim","校对",rev); }
        let state: String=c.query_row("SELECT state FROM role_work WHERE id=?1",[t],|r|r.get(0)).unwrap();
        if state == "claimed" { role_act(c,t,"deliver","校对",rev); }
        apply_local(c,&key(),Action::RecordProof{actor:"校对".into(),handoff_id:id.into(),expected_revision:rev,hard_errors:hard,fact_bottom_lines:vec!["价格以官方页为准".into()],scope:"逐字核正文、逐张看原图".into(),checked_media:vec!["img-1".into()],evidence_refs:vec!["官方页快照 2026-12-15".into()],actual_result:None,reason:None,repair_notification_only:false})
    }
    fn approve(c: &mut Connection, rev: i64) {
        let k=(key().day,key().fact,key().channel);
        let mut tx=c.transaction().unwrap();
        crate::review::perform_for_test(&mut tx,&k,rev,"approved","正式审核通过","CEO").unwrap();
        tx.commit().unwrap();
    }
    fn sign(c: &mut Connection, id: &str, rev: i64, final_rev: i64, category: &str) -> Result<Value,ApiError> {
        let t=task_id(c,id,"sign_off");
        let state: String=c.query_row("SELECT state FROM role_work WHERE id=?1",[t],|r|r.get(0)).unwrap();
        if state == "assigned" { role_act(c,t,"claim","哈基米",final_rev); }
        let state: String=c.query_row("SELECT state FROM role_work WHERE id=?1",[t],|r|r.get(0)).unwrap();
        if state == "claimed" { role_act(c,t,"deliver","哈基米",final_rev); }
        approve(c,final_rev);
        let (title,body)=c.query_row("SELECT title,body FROM draft_versions WHERE day='2026-12-15' AND fact='P-TEST-WH-01' AND channel='x' AND rev=?1",[final_rev],|r|Ok((r.get::<_,String>(0)?,r.get::<_,String>(1)?))).unwrap();
        apply_local(c,&key(),Action::SignOff{actor:"哈基米".into(),handoff_id:id.into(),expected_revision:rev,final_revision:final_rev,title,body,change_category:category.into(),basis:"依据校对两栏改写，保持价格不变".into(),signed_scope:"X 短帖标题、正文与配图顺序".into(),audience:None,cover_text:None})
    }

    // 自动排期回归夹具使用真实当前北京业务日:生产 sweep 只处理当天签发,
    // 固定历史日期会让测试永远落在「不补排历史」分支。
    fn auto_schedule_db(day:&str)->(pool::Conn,std::path::PathBuf){
        static SEQ: std::sync::atomic::AtomicU64=std::sync::atomic::AtomicU64::new(0);
        let id=SEQ.fetch_add(1,std::sync::atomic::Ordering::Relaxed);
        let path=std::env::temp_dir().join(format!("ym-writing-auto-schedule-test-{}-{id}.sqlite",std::process::id()));
        let _=std::fs::remove_file(&path);
        let mut c=connection(&path).unwrap();
        let tx=c.transaction().unwrap();
        let snapshot=json!({"facts":[
            {"id":"P-AUTO-SHORT-01","title":"自动排期事实一"},
            {"id":"P-AUTO-SHORT-02","title":"自动排期事实二"}
        ]}).to_string();
        tx.execute("INSERT INTO snapshots VALUES (?1,?2,1)",params![day,snapshot]).unwrap();
        tx.execute("INSERT INTO plan_items(plan_item_id,business_day,request_key,created_at,created_by,current_version) VALUES ('PLAN-AUTO-SHORT',?1,'auto-wh-plan',?2,'哈基米',1)",params![day,format!("{day}T00:00:00Z")]).unwrap();
        tx.execute("INSERT INTO plan_item_versions(plan_item_id,version,event,snapshot,actor,reason,changed_at) VALUES ('PLAN-AUTO-SHORT',1,'create',?1,'哈基米','自动排期试点',?2)",
            params![r#"{"request_key":"auto-wh-plan","title":"自动排期 X 稿","materials":["P-AUTO-SHORT-01","P-AUTO-SHORT-02"],"carrier":"X"}"#,format!("{day}T00:00:00Z")]).unwrap();
        let at=chrono::Utc::now().to_rfc3339();
        let exe=crate::browser_routing::find_engine("chrome").unwrap().to_string_lossy().into_owned();
        tx.execute("INSERT INTO desktop_browser_preferences VALUES('global','chrome',?1)",[&at]).unwrap();
        tx.execute("INSERT INTO desktop_browser_identities VALUES('global','inst-auto-short','prof-auto-short',?1,'yangmao-ops',?2)",params![exe,at]).unwrap();
        tx.execute("INSERT INTO desktop_browser_config_versions(scope,engine,instance_id,profile_id,updated_at) VALUES('global','chrome','inst-auto-short','prof-auto-short',?1)",[&at]).unwrap();
        tx.commit().unwrap();
        (c,path)
    }
    fn auto_key(day:&str,fact:&str)->Key{Key{day:day.into(),fact:fact.into(),channel:"x".into()}}
    fn save_auto_short(c:&mut Connection,day:&str,fact:&str,rev:i64,title:&str,body:&str)->String{
        let media=format!("{:x}",sha2::Sha256::digest(b"writing-auto-short-image"));
        let layout=json!({"cover":null,"images":[{"media":media,"after":1,"alt":"自动排期截图"}]});
        let tx=c.transaction().unwrap();
        tx.execute("INSERT OR IGNORE INTO drafts(day,fact,channel,owner,fact_snapshot) VALUES (?1,?2,'x','写手','{}')",params![day,fact]).unwrap();
        tx.execute("INSERT INTO draft_versions(day,fact,channel,rev,title,body,saved_at) VALUES (?1,?2,'x',?3,?4,?5,?6) ON CONFLICT(day,fact,channel,rev) DO UPDATE SET title=excluded.title,body=excluded.body",
            params![day,fact,rev,title,body,format!("{day}T01:00:00Z")]).unwrap();
        tx.execute("INSERT OR IGNORE INTO local_media(day,fact,id,mime,bytes) VALUES (?1,?2,?3,'image/png',?4)",params![day,fact,media,b"writing-auto-short-image".as_slice()]).unwrap();
        tx.execute("INSERT OR REPLACE INTO draft_layouts(day,fact,channel,rev,body) VALUES (?1,?2,'x',?3,?4)",params![day,fact,rev,layout.to_string()]).unwrap();
        creative_plan::bind_draft(&tx,day,fact,"x",rev,"PLAN-AUTO-SHORT",1).unwrap();
        tx.commit().unwrap();
        media
    }
    fn auto_role_act(c:&mut Connection,day:&str,fact:&str,id:i64,action:&str,actor:&str,rev:i64){
        let req=json!({"action":action,"actor":actor,"session":format!("auto-{id}-{actor}"),"result":format!("{action} by {actor}"),"artifact":"HANDOFF-STEP","binding":{"fact":fact,"channel":"x","revision":rev}});
        advance_for_role_work(c,day,id,&req).unwrap();
    }
    fn signoff_auto_short_chain(c:&mut Connection,day:&str,fact:&str,seq:i64)->(String,i64){
        let key=auto_key(day,fact);
        let media=save_auto_short(c,day,fact,1,&format!("{fact} r1"),"自动排期正文 r1");
        let layout=json!({"cover":null,"images":[{"media":media,"after":1,"alt":"自动排期截图"}]});
        let submitted=apply_local(c,&key,Action::SubmitForReview{
            actor:"写手".into(),request_key:format!("auto-wh-{seq}"),revision:1,title:format!("{fact} r1"),body:"自动排期正文 r1".into(),source_task:7100+seq,
            layout:Some(layout),media_ids:vec![media.clone()],material_refs:vec![fact.into()],
        }).unwrap();
        let id=submitted["handoff"]["handoff_id"].as_str().unwrap().to_owned();
        let proof_task=chain_task_id(c,&chain_id_for(&id),"submit_for_review").unwrap();
        auto_role_act(c,day,fact,proof_task,"claim","校对",1);
        auto_role_act(c,day,fact,proof_task,"deliver","校对",1);
        apply_local(c,&key,Action::RecordProof{
            actor:"校对".into(),handoff_id:id.clone(),expected_revision:1,hard_errors:vec![],fact_bottom_lines:vec!["价格以官方页为准".into()],scope:"逐字核正文、逐张看原图".into(),
            checked_media:vec![media],evidence_refs:vec!["官方页快照".into()],actual_result:None,reason:None,repair_notification_only:false,
        }).unwrap();
        save_auto_short(c,day,fact,2,&format!("{fact} r2"),"自动排期正文 r2");
        let sign_task=chain_task_id(c,&chain_id_for(&id),"sign_off").unwrap();
        auto_role_act(c,day,fact,sign_task,"claim","哈基米",2);
        auto_role_act(c,day,fact,sign_task,"deliver","哈基米",2);
        {
            let k=(day.to_owned(),fact.to_owned(),"x".to_owned());
            let mut tx=c.transaction().unwrap();
            crate::review::perform_for_test(&mut tx,&k,2,"approved","正式审核通过","CEO").unwrap();
            tx.commit().unwrap();
        }
        let signed=apply_local(c,&key,Action::SignOff{
            actor:"哈基米".into(),handoff_id:id.clone(),expected_revision:1,final_revision:2,title:format!("{fact} r2"),body:"自动排期正文 r2".into(),change_category:"wording".into(),
            basis:"依据校对两栏终审签发".into(),signed_scope:"X 短帖".into(),audience:None,cover_text:None,
        }).unwrap();
        assert_eq!(signed["handoff"]["state"],"registered");
        (id,2)
    }
    fn resubmit_signoff_auto_short_chain(c:&mut Connection,day:&str,fact:&str,seq:i64,review_rev:i64,final_rev:i64)->(String,i64){
        let key=auto_key(day,fact);
        let media=save_auto_short(c,day,fact,review_rev,&format!("{fact} r{review_rev}"),&format!("自动排期正文 r{review_rev}"));
        let layout=json!({"cover":null,"images":[{"media":media,"after":1,"alt":"自动排期截图"}]});
        let submitted=apply_local(c,&key,Action::ResubmitForReview{
            actor:"写手".into(),request_key:format!("auto-wh-{seq}-r{review_rev}-correction"),revision:review_rev,
            title:format!("{fact} r{review_rev}"),body:format!("自动排期正文 r{review_rev}"),source_task:7300+seq,
            layout:Some(layout),media_ids:vec![media.clone()],material_refs:vec![fact.into()],
        }).unwrap();
        let id=submitted["handoff"]["handoff_id"].as_str().unwrap().to_owned();
        let proof_task=chain_task_id(c,&chain_id_for(&id),"submit_for_review").unwrap();
        auto_role_act(c,day,fact,proof_task,"claim","校对",review_rev);
        auto_role_act(c,day,fact,proof_task,"deliver","校对",review_rev);
        apply_local(c,&key,Action::RecordProof{
            actor:"校对".into(),handoff_id:id.clone(),expected_revision:review_rev,hard_errors:vec![],fact_bottom_lines:vec!["价格以官方页为准".into()],scope:"逐字核正文、逐张看原图".into(),
            checked_media:vec![media],evidence_refs:vec!["官方页快照".into()],actual_result:None,reason:None,repair_notification_only:false,
        }).unwrap();
        save_auto_short(c,day,fact,final_rev,&format!("{fact} r{final_rev}"),&format!("自动排期正文 r{final_rev}"));
        let sign_task=chain_task_id(c,&chain_id_for(&id),"sign_off").unwrap();
        auto_role_act(c,day,fact,sign_task,"claim","哈基米",final_rev);
        auto_role_act(c,day,fact,sign_task,"deliver","哈基米",final_rev);
        let signed=apply_local(c,&key,Action::SignOff{
            actor:"哈基米".into(),handoff_id:id.clone(),expected_revision:review_rev,final_revision:final_rev,
            title:format!("{fact} r{final_rev}"),body:format!("自动排期正文 r{final_rev}"),change_category:"wording".into(),
            basis:"依据校对两栏终审签发".into(),signed_scope:"X 短帖".into(),audience:None,cover_text:None,
        }).unwrap();
        assert_eq!(signed["handoff"]["state"],"registered");
        (id,final_rev)
    }
    fn enable_auto_short_claim(c:&Connection){
        let at=chrono::Utc::now().to_rfc3339();
        c.execute("INSERT INTO browser_extension_pairing(id,token,paired_at) VALUES(1,'test-pairing-token',?1)",[&at]).unwrap();
        c.execute("INSERT INTO task_configs(task,enabled,at,weekday,version,effective_at) VALUES('x_short_local_dispatch',1,'00:00',NULL,1,?1)",[&at]).unwrap();
    }
    fn auto_claim_payload(job_id:i64)->Value{
        json!({
            "action":"claim","id":job_id,"engine":"chrome","protocol":"account-home-v6","ordered_media":true,
            "browser":{"engine":"chrome","instance_id":"inst-auto-short","profile_id":"prof-auto-short"},
            "runtime":{"build_id":"managed-auto-short-test","booted_at":"2026-12-31T00:00:00Z","manifest_version":"test",
                "extension_url":"chrome-extension://test","instance_uuid":"inst-auto-short","engine":"chrome","profile_tag":"prof-auto-short"}
        })
    }
    fn auto_schedule_app(path:&std::path::Path)->Arc<App>{
        let mut fixture=(*crate::finish_entry_tests::test_app()).clone();
        fixture.db=path.to_path_buf();
        Arc::new(fixture)
    }
    fn auto_schedule_counts(c:&Connection)->(i64,i64){
        c.query_row("SELECT (SELECT COUNT(*) FROM short_schedule_authorizations),(SELECT COUNT(*) FROM browser_extension_jobs WHERE purpose='publish')",[],|r|Ok((r.get(0)?,r.get(1)?))).unwrap()
    }

    fn auto_hour_utc(day:&str,beijing:chrono::FixedOffset,hour:u32)->chrono::DateTime<chrono::Utc>{
        let local=chrono::NaiveDate::parse_from_str(day,"%Y-%m-%d").unwrap().and_hms_opt(hour,0,0).unwrap();
        beijing.from_local_datetime(&local).unwrap().with_timezone(&chrono::Utc)
    }
    fn auto_noon_utc(day:&str,beijing:chrono::FixedOffset)->chrono::DateTime<chrono::Utc>{
        auto_hour_utc(day,beijing,12)
    }

    #[test]
    fn signoff_closed_x_shorts_are_auto_scheduled_in_order_and_idempotently(){
        let beijing=chrono::FixedOffset::east_opt(8*3600).unwrap();
        let day=chrono::Utc::now().with_timezone(&beijing).date_naive().format("%Y-%m-%d").to_string();
        let (mut c,path)=auto_schedule_db(&day);
        let (_first,_)=signoff_auto_short_chain(&mut c,&day,"P-AUTO-SHORT-01",1);
        let (_second,_)=signoff_auto_short_chain(&mut c,&day,"P-AUTO-SHORT-02",2);
        let app=auto_schedule_app(&path);
        let fake_now=auto_noon_utc(&day,beijing);
        crate::manual_x::auto_schedule_tick_at(&app,fake_now).unwrap();
        let mut q=c.prepare("SELECT fact,target_at,state FROM short_schedule_authorizations ORDER BY target_at").unwrap();
        let rows=q.query_map([],|r|Ok((r.get::<_,String>(0)?,r.get::<_,String>(1)?,r.get::<_,String>(2)?))).unwrap()
            .collect::<rusqlite::Result<Vec<_>>>().unwrap();
        assert_eq!(rows.len(),2,"签发闭环后应自动落两条排期授权，实际 {rows:?}");
        assert_eq!(rows[0].0,"P-AUTO-SHORT-01");
        assert_eq!(rows[1].0,"P-AUTO-SHORT-02");
        assert!(rows.iter().all(|(_,_,state)|state=="extension_dispatch"));
        assert!(rows[0].1.starts_with(&format!("{day}T12:10:00")),"第一条应落到最近十分钟槽，实际 {}",rows[0].1);
        assert!(rows[1].1.starts_with(&format!("{day}T12:20:00")),"第二条应顺错一个十分钟槽，实际 {}",rows[1].1);
        let queued:i64=c.query_row("SELECT COUNT(*) FROM browser_extension_jobs WHERE purpose='publish' AND state='queued' AND due_at IS NOT NULL",[],|r|r.get(0)).unwrap();
        assert_eq!(queued,2,"每条授权都必须原子入扩展队列");
        crate::manual_x::auto_schedule_tick_at(&app,fake_now).unwrap();
        assert_eq!(auto_schedule_counts(&c),(2,2),"重复 sweep 不得重复授权或重复入队");
    }

    #[test]
    fn unsigned_or_unclosed_x_shorts_are_not_auto_scheduled(){
        let beijing=chrono::FixedOffset::east_opt(8*3600).unwrap();
        let day=chrono::Utc::now().with_timezone(&beijing).date_naive().format("%Y-%m-%d").to_string();
        let (mut c,path)=auto_schedule_db(&day);
        let media=save_auto_short(&mut c,&day,"P-AUTO-SHORT-01",1,"未送审","未送审正文");
        let key=auto_key(&day,"P-AUTO-SHORT-01");
        apply_local(&mut c,&key,Action::SubmitForReview{
            actor:"写手".into(),request_key:"auto-wh-unclosed".into(),revision:1,title:"未送审".into(),body:"未送审正文".into(),source_task:7190,
            layout:Some(json!({"cover":null,"images":[{"media":media.clone(),"after":1,"alt":"自动排期截图"}]})),media_ids:vec![media],material_refs:vec!["P-AUTO-SHORT-01".into()],
        }).unwrap();
        let app=auto_schedule_app(&path);
        crate::manual_x::auto_schedule_tick_at(&app,chrono::Utc::now()).unwrap();
        assert_eq!(auto_schedule_counts(&c),(0,0),"未签发闭环的稿不得自动排期");
    }

    #[test]
    fn auto_schedule_fail_closed_records_pending_incident_once(){
        let beijing=chrono::FixedOffset::east_opt(8*3600).unwrap();
        let day=chrono::Utc::now().with_timezone(&beijing).date_naive().format("%Y-%m-%d").to_string();
        let (mut c,path)=auto_schedule_db(&day);
        let (handoff,_)=signoff_auto_short_chain(&mut c,&day,"P-AUTO-SHORT-01",1);
        let publish=task_id(&c,&handoff,"publisher_claim");
        c.execute("UPDATE role_work SET state='assigned' WHERE id=?1",[publish]).unwrap();
        let app=auto_schedule_app(&path);
        let fake_now=auto_noon_utc(&day,beijing);
        crate::manual_x::auto_schedule_tick_at(&app,fake_now).unwrap();
        assert_eq!(auto_schedule_counts(&c),(0,0),"前置不满足时不得落授权或入队");
        let incidents:i64=c.query_row("SELECT COUNT(*) FROM workbench_events WHERE event_type='ops.incident' AND json_extract(body,'$.kind')='x_short_schedule_pending'",[],|r|r.get(0)).unwrap();
        assert_eq!(incidents,1,"fail-closed 必须留下待排事件");
        crate::manual_x::auto_schedule_tick_at(&app,fake_now).unwrap();
        let incidents:i64=c.query_row("SELECT COUNT(*) FROM workbench_events WHERE event_type='ops.incident' AND json_extract(body,'$.kind')='x_short_schedule_pending'",[],|r|r.get(0)).unwrap();
        assert_eq!(incidents,1,"同一签发版本的待排事件必须幂等");
    }

    #[tokio::test]
    async fn manual_authorize_still_works_and_withdrawn_auto_shape_is_not_rescheduled(){
        let beijing=chrono::FixedOffset::east_opt(8*3600).unwrap();
        let day=chrono::Utc::now().with_timezone(&beijing).date_naive().format("%Y-%m-%d").to_string();
        let (mut c,path)=auto_schedule_db(&day);
        let (_handoff,rev)=signoff_auto_short_chain(&mut c,&day,"P-AUTO-SHORT-01",1);
        let app=auto_schedule_app(&path);
        let target=(chrono::Utc::now()+chrono::Duration::minutes(20)).to_rfc3339();
        let authorize=crate::manual_x::Action::AuthorizeSchedule{
            at:target.clone(),actor:"CEO".into(),evidence:"人工放行回归：签发闭环后人工入口仍可用".into(),
        };
        let released=crate::manual_x::apply(
            axum::extract::State(app.clone()),
            axum::extract::Path((day.clone(),"P-AUTO-SHORT-01".into(),"x".into(),rev)),
            crate::finish_entry_tests::host_headers(),
            axum::Json(authorize),
        ).await.unwrap().0;
        assert_eq!(released["receipt"]["schedule_authorization"]["state"],"extension_dispatch");
        let (state,target_at,authorized_at):(String,String,String)=c.query_row(
            "SELECT state,target_at,authorized_at FROM short_schedule_authorizations WHERE day=?1 AND fact='P-AUTO-SHORT-01' AND rev=?2",
            params![day,rev],|r|Ok((r.get(0)?,r.get(1)?,r.get(2)?)) ).unwrap();
        assert_eq!(state,"extension_dispatch");
        let job_id:i64=c.query_row("SELECT id FROM browser_extension_jobs WHERE purpose='publish' AND state='queued'",[],|r|r.get(0)).unwrap();
        let withdrawn=crate::manual_x::apply(
            axum::extract::State(app.clone()),
            axum::extract::Path((day.clone(),"P-AUTO-SHORT-01".into(),"x".into(),rev)),
            crate::finish_entry_tests::host_headers(),
            axum::Json(crate::manual_x::Action::WithdrawSchedule{job_id,previous_at:target_at,authorized_at,actor:"CEO".into()}),
        ).await.unwrap().0;
        assert_eq!(withdrawn["receipt"]["schedule_authorization"]["state"],"withdrawn");
        let state:String=c.query_row("SELECT state FROM short_schedule_authorizations WHERE day=?1 AND fact='P-AUTO-SHORT-01' AND rev=?2",params![day,rev],|r|r.get(0)).unwrap();
        assert_eq!(state,"withdrawn");
        let fake_now=auto_noon_utc(&day,beijing);
        crate::manual_x::auto_schedule_tick_at(&app,fake_now).unwrap();
        assert_eq!(auto_schedule_counts(&c),(1,1),"已撤回的授权不得被 sweep 当成未排重发");
        let queued:i64=c.query_row("SELECT COUNT(*) FROM browser_extension_jobs WHERE purpose='publish' AND state='queued'",[],|r|r.get(0)).unwrap();
        assert_eq!(queued,0,"撤回后不得重新入队");
    }

    #[test]
    fn previous_business_day_signoff_is_never_backfilled(){
        let beijing=chrono::FixedOffset::east_opt(8*3600).unwrap();
        let today=chrono::Utc::now().with_timezone(&beijing).date_naive();
        let day=(today-chrono::Duration::days(1)).format("%Y-%m-%d").to_string();
        let (mut c,path)=auto_schedule_db(&day);
        let (_handoff,_)=signoff_auto_short_chain(&mut c,&day,"P-AUTO-SHORT-01",1);
        let app=auto_schedule_app(&path);
        crate::manual_x::auto_schedule_tick_at(&app,chrono::Utc::now()).unwrap();
        assert_eq!(auto_schedule_counts(&c),(0,0),"过去业务日不得回填自动排期");
    }

    #[tokio::test]
    async fn unsigned_revision_kills_due_old_slot_once_and_signed_replacement_auto_schedules(){
        let beijing=chrono::FixedOffset::east_opt(8*3600).unwrap();
        let day=chrono::Utc::now().with_timezone(&beijing).date_naive().format("%Y-%m-%d").to_string();
        let (mut c,path)=auto_schedule_db(&day);
        let fact="P-AUTO-SHORT-01";
        let (_first,old_rev)=signoff_auto_short_chain(&mut c,&day,fact,1);
        let app=auto_schedule_app(&path);
        let fake_now=auto_noon_utc(&day,beijing);
        crate::manual_x::auto_schedule_tick_at(&app,fake_now).unwrap();
        assert_eq!(auto_schedule_counts(&c),(1,1));
        enable_auto_short_claim(&c);
        let old_job:i64=c.query_row("SELECT id FROM browser_extension_jobs WHERE rev=?1 AND purpose='publish'",[old_rev],|r|r.get(0)).unwrap();
        let due=(chrono::Utc::now()-chrono::Duration::minutes(1)).to_rfc3339();
        let deadline=(chrono::Utc::now()+chrono::Duration::hours(1)).to_rfc3339();
        c.execute("UPDATE browser_extension_jobs SET due_at=?2,deadline=?3 WHERE id=?1",params![old_job,due,deadline]).unwrap();
        save_auto_short(&mut c,&day,fact,3,&format!("{fact} r3"),"自动排期正文 r3");
        let claimed=crate::extension_jobs::apply(
            axum::extract::State(app.clone()),crate::finish_entry_tests::host_headers(),axum::Json(auto_claim_payload(old_job)),
        ).await.unwrap().0;
        assert_eq!(claimed["job"],Value::Null,"签发后改版未签发时旧冻结包不得投递");
        let (old_state,old_intent,old_receipt):(String,Option<String>,String)=c.query_row(
            "SELECT state,intent_at,receipt FROM browser_extension_jobs WHERE id=?1",[old_job],|r|Ok((r.get(0)?,r.get(1)?,r.get(2)?)) ).unwrap();
        assert_eq!(old_state,"not_submitted");
        assert_eq!(old_intent,None,"旧版不得留下提交意图；否则只能对账绝不能重排");
        let old_receipt_json:Value=serde_json::from_str(&old_receipt).unwrap();
        assert_eq!(old_receipt_json["reason"],"superseded_by_draft_revision","旧槽死亡必须明确是稿版前进，实际 {old_receipt}");
        assert_eq!(old_receipt_json["superseded_by_draft_revision"],json!(3));
        let superseded_incidents:i64=c.query_row("SELECT COUNT(*) FROM workbench_events WHERE event_type='ops.incident' AND body LIKE '%x_short_superseded_unapproved%'",[],|r|r.get(0)).unwrap();
        assert_eq!(superseded_incidents,1,"旧槽到点死亡必须留可行动 incident，不得只在队列里静默");
        let returned:String=c.query_row("SELECT state FROM short_schedule_authorizations WHERE fact=?1 AND rev=?2",params![fact,old_rev],|r|r.get(0)).unwrap();
        assert_eq!(returned,"authorized");
        let (_correction,new_rev)=resubmit_signoff_auto_short_chain(&mut c,&day,fact,1,3,4);
        crate::manual_x::auto_schedule_tick_at(&app,fake_now).unwrap();
        let rows={
            let mut q=c.prepare("SELECT rev,state,intent_at FROM browser_extension_jobs WHERE purpose='publish' ORDER BY rev").unwrap();
            q.query_map([],|r|Ok((r.get::<_,i64>(0)?,r.get::<_,String>(1)?,r.get::<_,Option<String>>(2)?))).unwrap()
                .collect::<rusqlite::Result<Vec<_>>>().unwrap()
        };
        assert_eq!(rows,vec![
            (old_rev,"not_submitted".to_owned(),None),
            (new_rev,"queued".to_owned(),None),
        ],"旧版只能死一次，新版签发后必须自动补位且不得产生第二个提交意图");
        let new_auth:String=c.query_row("SELECT state FROM short_schedule_authorizations WHERE fact=?1 AND rev=?2",params![fact,new_rev],|r|r.get(0)).unwrap();
        assert_eq!(new_auth,"extension_dispatch");
        let incidents:i64=c.query_row("SELECT COUNT(*) FROM workbench_events WHERE event_type='ops.incident' AND json_extract(body,'$.kind')='x_short_schedule_pending'",[],|r|r.get(0)).unwrap();
        let pending_reasons:String=c.query_row("SELECT coalesce(group_concat(body,'|'),'') FROM workbench_events WHERE event_type='ops.incident' AND json_extract(body,'$.kind')='x_short_schedule_pending'",[],|r|r.get(0)).unwrap();
        assert_eq!(incidents,0,"可安全自动补位时不得制造待排事故: {pending_reasons}");
    }

    #[test]
    fn signed_replacement_supersedes_unclaimed_prior_slot_and_auto_schedules_once(){
        let beijing=chrono::FixedOffset::east_opt(8*3600).unwrap();
        let day=chrono::Utc::now().with_timezone(&beijing).date_naive().format("%Y-%m-%d").to_string();
        let (mut c,path)=auto_schedule_db(&day);
        let fact="P-AUTO-SHORT-01";
        let (_first,old_rev)=signoff_auto_short_chain(&mut c,&day,fact,1);
        let app=auto_schedule_app(&path);
        let fake_now=auto_noon_utc(&day,beijing);
        crate::manual_x::auto_schedule_tick_at(&app,fake_now).unwrap();
        assert_eq!(auto_schedule_counts(&c),(1,1));
        let old_target:String=c.query_row("SELECT target_at FROM short_schedule_authorizations WHERE fact=?1 AND rev=?2",params![fact,old_rev],|r|r.get(0)).unwrap();
        let (_correction,new_rev)=resubmit_signoff_auto_short_chain(&mut c,&day,fact,1,3,4);
        crate::manual_x::auto_schedule_tick_at(&app,fake_now).unwrap();
        crate::manual_x::auto_schedule_tick_at(&app,fake_now).unwrap();
        let rows={
            let mut q=c.prepare("SELECT rev,state,intent_at,coalesce(receipt,'') FROM browser_extension_jobs WHERE purpose='publish' ORDER BY rev").unwrap();
            q.query_map([],|r|Ok((r.get::<_,i64>(0)?,r.get::<_,String>(1)?,r.get::<_,Option<String>>(2)?,r.get::<_,String>(3)?))).unwrap()
                .collect::<rusqlite::Result<Vec<_>>>().unwrap()
        };
        assert_eq!(rows.len(),2);
        assert_eq!(rows[0].0,old_rev);
        assert_eq!(rows[0].1,"not_submitted","旧版未出手槽位必须由服务端原子作废，不能继续排队到点");
        assert_eq!(rows[0].2,None);
        let superseded_receipt:Value=serde_json::from_str(&rows[0].3).unwrap();
        assert_eq!(superseded_receipt["reason"],"superseded_by_signed_revision","旧版作废原因必须可读，实际 {}",rows[0].3);
        assert_eq!(superseded_receipt["superseded_by_revision"],json!(new_rev));
        assert_eq!(rows[1],(new_rev,"queued".to_owned(),None,"".to_owned()));
        let states={
            let mut q=c.prepare("SELECT rev,state FROM short_schedule_authorizations WHERE fact=?1 ORDER BY rev").unwrap();
            q.query_map([fact],|r|Ok((r.get::<_,i64>(0)?,r.get::<_,String>(1)?))).unwrap()
                .collect::<rusqlite::Result<Vec<_>>>().unwrap()
        };
        assert_eq!(states,vec![(old_rev,"authorized".to_owned()),(new_rev,"extension_dispatch".to_owned())]);
        let new_target:String=c.query_row("SELECT target_at FROM short_schedule_authorizations WHERE fact=?1 AND rev=?2",params![fact,new_rev],|r|r.get(0)).unwrap();
        assert_eq!(new_target,old_target,"新版必须接替旧版未出手的原槽位，不能把可用槽位空丢");
        let incidents:i64=c.query_row("SELECT COUNT(*) FROM workbench_events WHERE event_type='ops.incident' AND json_extract(body,'$.kind')='x_short_schedule_pending'",[],|r|r.get(0)).unwrap();
        assert_eq!(incidents,0,"安全替代不是待排失败；重复 sweep 也必须幂等");
    }

    #[test]
    fn older_revision_manual_planned_row_fail_closed_records_pending_incident(){
        let beijing=chrono::FixedOffset::east_opt(8*3600).unwrap();
        let day=chrono::Utc::now().with_timezone(&beijing).date_naive().format("%Y-%m-%d").to_string();
        let (mut c,path)=auto_schedule_db(&day);
        let fact="P-AUTO-SHORT-01";
        let (_handoff,_rev)=signoff_auto_short_chain(&mut c,&day,fact,1);
        c.execute("INSERT INTO manual_x_handoffs(day,fact,channel,rev,digest,prepared_at,planned_at)
            VALUES(?1,?2,'x',1,'older-manual-plan',?3,?4)",
            params![day,fact,format!("{day}T10:00:00+08:00"),format!("{day}T11:00:00+08:00")]).unwrap();
        let app=auto_schedule_app(&path);
        crate::manual_x::auto_schedule_tick_at(&app,auto_noon_utc(&day,beijing)).unwrap();
        assert_eq!(auto_schedule_counts(&c),(0,0),"旧版人工 planned_at 是平台排期证据，必须继续硬挡新版");
        let incidents:i64=c.query_row("SELECT COUNT(*) FROM workbench_events WHERE event_type='ops.incident' AND json_extract(body,'$.kind')='x_short_schedule_pending'",[],|r|r.get(0)).unwrap();
        assert_eq!(incidents,1,"硬挡不得藏在候选过滤里静默跳过，必须留下待排事件");
    }

    #[test]
    fn prior_revision_platform_evidence_still_fail_closed_records_pending_incident(){
        let beijing=chrono::FixedOffset::east_opt(8*3600).unwrap();
        let day=chrono::Utc::now().with_timezone(&beijing).date_naive().format("%Y-%m-%d").to_string();
        let (mut c,path)=auto_schedule_db(&day);
        let fact="P-AUTO-SHORT-01";
        let (handoff,_)=signoff_auto_short_chain(&mut c,&day,fact,1);
        let role_task=task_id(&c,&handoff,"publisher_claim");
        c.execute("INSERT INTO short_schedule_authorizations VALUES(?1,?2,1,'older-revision',?3,?4,'CEO',?5,'旧版平台排期','confirmed','platform-evidence')",
            params![day,fact,role_task,format!("{day}T12:30:00+08:00"),format!("{day}T11:00:00+08:00")]).unwrap();
        let app=auto_schedule_app(&path);
        crate::manual_x::auto_schedule_tick_at(&app,auto_noon_utc(&day,beijing)).unwrap();
        assert_eq!(auto_schedule_counts(&c),(1,0),"已有平台证据的旧版必须继续硬挡新版，不能自动双发");
        let incidents:i64=c.query_row("SELECT COUNT(*) FROM workbench_events WHERE event_type='ops.incident' AND json_extract(body,'$.kind')='x_short_schedule_pending'",[],|r|r.get(0)).unwrap();
        assert_eq!(incidents,1,"硬挡不得静默跳过，必须留下待排事件");
    }

    fn seed_queued_occupancy(c:&Connection,day:&str,beijing:chrono::FixedOffset,hour:u32,minute_offsets:&[i64]){
        let date=chrono::NaiveDate::parse_from_str(day,"%Y-%m-%d").unwrap();
        for (i,offset) in minute_offsets.iter().enumerate(){
            let local=date.and_hms_opt(hour,0,0).unwrap()+chrono::Duration::minutes(*offset);
            let due=beijing.from_local_datetime(&local).unwrap().with_timezone(&chrono::Utc);
            let package=json!({"fact":format!("P-OCCUPANCY-{i}"),"revision":1,"fingerprint":"occupied","source_task":9000+i}).to_string();
            c.execute("INSERT INTO browser_extension_jobs(day,task,actor,rev,purpose,engine,package,state,granted_at,deadline,due_at)
                VALUES(?1,?2,'CEO',1,'publish','chrome',?3,'queued',?4,?5,?4)",
                params![day,9000_i64+i as i64,package,due.to_rfc3339(),(due+chrono::Duration::hours(1)).to_rfc3339()]).unwrap();
        }
    }

    fn seed_confirmed_intent_occupancy(c:&Connection,day:&str,beijing:chrono::FixedOffset,hour:u32,minute_offsets:&[i64]){
        let date=chrono::NaiveDate::parse_from_str(day,"%Y-%m-%d").unwrap();
        for (i,offset) in minute_offsets.iter().enumerate(){
            let local=date.and_hms_opt(hour,0,0).unwrap()+chrono::Duration::minutes(*offset);
            let at=beijing.from_local_datetime(&local).unwrap().with_timezone(&chrono::Utc);
            let package=json!({"fact":format!("P-INTENT-{i}"),"revision":1,"fingerprint":"confirmed","source_task":9100+i}).to_string();
            c.execute("INSERT INTO browser_extension_jobs(day,task,actor,rev,purpose,engine,package,state,granted_at,deadline,due_at,intent_at)
                VALUES(?1,?2,'CEO',1,'publish','chrome',?3,'confirmed',?4,?5,?4,?4)",
                params![day,9100_i64+i as i64,package,at.to_rfc3339(),(at+chrono::Duration::hours(1)).to_rfc3339()]).unwrap();
        }
    }

    #[test]
    fn auto_schedule_counts_one_logical_post_once_in_rolling_budget(){
        let beijing=chrono::FixedOffset::east_opt(8*3600).unwrap();
        let day=chrono::Utc::now().with_timezone(&beijing).date_naive().format("%Y-%m-%d").to_string();
        let (mut c,path)=auto_schedule_db(&day);
        let offsets=(1..20).collect::<Vec<_>>();
        seed_confirmed_intent_occupancy(&c,&day,beijing,11,&offsets);
        let (_handoff,_)=signoff_auto_short_chain(&mut c,&day,"P-AUTO-SHORT-01",1);
        let app=auto_schedule_app(&path);
        crate::manual_x::auto_schedule_tick_at(&app,auto_noon_utc(&day,beijing)).unwrap();
        let target:String=c.query_row("SELECT target_at FROM short_schedule_authorizations WHERE fact='P-AUTO-SHORT-01'",[],|r|r.get(0)).unwrap();
        assert!(target.starts_with(&format!("{day}T12:10:00")),"已出手帖不得因授权/队列台账被重复计预算，实际 {target}");
    }

    #[test]
    fn auto_schedule_respects_one_hour_budget_when_spacing_future_posts(){
        let beijing=chrono::FixedOffset::east_opt(8*3600).unwrap();
        let day=chrono::Utc::now().with_timezone(&beijing).date_naive().format("%Y-%m-%d").to_string();
        let (mut c,path)=auto_schedule_db(&day);
        let offsets=(0..20).collect::<Vec<_>>();
        seed_queued_occupancy(&c,&day,beijing,12,&offsets);
        let (_handoff,_)=signoff_auto_short_chain(&mut c,&day,"P-AUTO-SHORT-01",1);
        let app=auto_schedule_app(&path);
        crate::manual_x::auto_schedule_tick_at(&app,auto_noon_utc(&day,beijing)).unwrap();
        let target:String=c.query_row("SELECT target_at FROM short_schedule_authorizations WHERE fact='P-AUTO-SHORT-01'",[],|r|r.get(0)).unwrap();
        assert!(target.starts_with(&format!("{day}T13:00:00")),"滚动一小时 20 条预算必须把下一帖推出该小时，实际 {target}");
    }

    #[test]
    fn auto_schedule_compresses_to_five_minutes_only_when_ten_minute_slots_are_full(){
        let beijing=chrono::FixedOffset::east_opt(8*3600).unwrap();
        let day=chrono::Utc::now().with_timezone(&beijing).date_naive().format("%Y-%m-%d").to_string();
        let (mut c,path)=auto_schedule_db(&day);
        let offsets=(1..12).map(|i|i*10).collect::<Vec<_>>();
        seed_queued_occupancy(&c,&day,beijing,22,&offsets);
        let (_handoff,_)=signoff_auto_short_chain(&mut c,&day,"P-AUTO-SHORT-01",1);
        let app=auto_schedule_app(&path);
        crate::manual_x::auto_schedule_tick_at(&app,auto_hour_utc(&day,beijing,22)).unwrap();
        let target:String=c.query_row("SELECT target_at FROM short_schedule_authorizations WHERE fact='P-AUTO-SHORT-01'",[],|r|r.get(0)).unwrap();
        assert!(target.starts_with(&format!("{day}T23:55:00")),"十分钟槽占满时才允许压缩到五分钟，实际 {target}");
    }

    #[test]
    fn auto_schedule_never_schedules_after_last_beijing_slot(){
        let beijing=chrono::FixedOffset::east_opt(8*3600).unwrap();
        let day=chrono::Utc::now().with_timezone(&beijing).date_naive().format("%Y-%m-%d").to_string();
        let (mut c,path)=auto_schedule_db(&day);
        seed_queued_occupancy(&c,&day,beijing,23,&[55]);
        let (_handoff,_)=signoff_auto_short_chain(&mut c,&day,"P-AUTO-SHORT-01",1);
        let app=auto_schedule_app(&path);
        crate::manual_x::auto_schedule_tick_at(&app,auto_noon_utc(&day,beijing)).unwrap();
        let auth:i64=c.query_row("SELECT COUNT(*) FROM short_schedule_authorizations WHERE fact='P-AUTO-SHORT-01'",[],|r|r.get(0)).unwrap();
        assert_eq!(auth,0,"23:55 已占时不得跨日或午夜后排");
        let incident:i64=c.query_row("SELECT COUNT(*) FROM workbench_events WHERE event_type='ops.incident' AND body LIKE '%槽位%'",[],|r|r.get(0)).unwrap();
        assert_eq!(incident,1,"无剩余槽位必须留下待排事件");
    }

    fn article_db() -> (pool::Conn,std::path::PathBuf) {
        static SEQ: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
        let id=SEQ.fetch_add(1,std::sync::atomic::Ordering::Relaxed);
        let path=std::env::temp_dir().join(format!("ym-writing-article-test-{}-{id}.sqlite",std::process::id()));
        let _=std::fs::remove_file(&path);
        let mut c=connection(&path).unwrap();
        let tx=c.transaction().unwrap();
        tx.execute("INSERT INTO snapshots VALUES ('2026-12-15',?1,1)",[r#"{"facts":[{"id":"P-TEST-WH-01","title":"试点事实卡"}]}"#]).unwrap();
        tx.execute("INSERT INTO plan_items(plan_item_id,business_day,request_key,created_at,created_by,current_version) VALUES ('PLAN-WH-01','2026-12-15','wh-x-article-01','2026-12-15T00:00:00Z','哈基米',1)",[]).unwrap();
        tx.execute("INSERT INTO plan_item_versions(plan_item_id,version,event,snapshot,actor,reason,changed_at) VALUES ('PLAN-WH-01',1,'create',?1,'哈基米','试点','2026-12-15T00:00:00Z')",[r#"{"request_key":"wh-x-article-01","title":"试点 X 长文","materials":["P-TEST-WH-01"],"carrier":"X"}"#]).unwrap();
        tx.commit().unwrap();
        (c,path)
    }
    fn article_key() -> Key { Key{day:"2026-12-15".into(),fact:"P-TEST-WH-01".into(),channel:"x_article".into()} }
    fn save_article(c:&mut Connection,rev:i64,title:&str,body:&str) -> String {
        let cover_id=format!("{:x}",sha2::Sha256::digest(b"writing-handoff-cover"));
        let layout=json!({"cover":cover_id,"images":[],"quote_copy":"试点长文金句"});
        let tx=c.transaction().unwrap();
        tx.execute("INSERT OR IGNORE INTO drafts(day,fact,channel,owner,fact_snapshot) VALUES ('2026-12-15','P-TEST-WH-01','x_article','写手','{}')",[]).unwrap();
        tx.execute("INSERT INTO draft_versions(day,fact,channel,rev,title,body,saved_at) VALUES ('2026-12-15','P-TEST-WH-01','x_article',?1,?2,?3,'2026-12-15T01:00:00Z') ON CONFLICT(day,fact,channel,rev) DO UPDATE SET title=excluded.title,body=excluded.body",params![rev,title,body]).unwrap();
        tx.execute("INSERT OR IGNORE INTO local_media(day,fact,id,mime,bytes) VALUES ('2026-12-15','P-TEST-WH-01',?1,'image/png',?2)",params![cover_id,b"writing-handoff-cover".as_slice()]).unwrap();
        tx.execute("INSERT OR REPLACE INTO draft_layouts(day,fact,channel,rev,body) VALUES ('2026-12-15','P-TEST-WH-01','x_article',?1,?2)",params![rev,layout.to_string()]).unwrap();
        creative_plan::bind_draft(&tx,"2026-12-15","P-TEST-WH-01","x_article",rev,"PLAN-WH-01",1).unwrap();
        tx.commit().unwrap();
        cover_id
    }
    fn submit_article(c:&mut Connection,cover:&str) -> Value {
        apply_local(c,&article_key(),Action::SubmitForReview{actor:"写手".into(),request_key:"wh-x-article-01".into(),revision:1,title:"试点长文 r1".into(),body:"第一段。\n\n第二段。".into(),source_task:7001,layout:Some(json!({"cover":cover,"images":[],"quote_copy":"试点长文金句"})),media_ids:vec![cover.into()],material_refs:vec!["P-TEST-WH-01".into()]}).unwrap()
    }
    fn role_act_article(c:&mut Connection,id:i64,action:&str,actor:&str,rev:i64) {
        let req=json!({"action":action,"actor":actor,"session":format!("article-{id}-{actor}"),"result":format!("{action} by {actor}"),"artifact":"HANDOFF-STEP","binding":{"fact":"P-TEST-WH-01","channel":"x_article","revision":rev}});
        advance_for_role_work(c,"2026-12-15",id,&req).unwrap();
    }
    fn proof_article(c:&mut Connection,id:&str,cover:&str) {
        let t=task_id(c,id,"submit_for_review");
        role_act_article(c,t,"claim","校对",1);
        apply_local(c,&article_key(),Action::RecordProof{actor:"校对".into(),handoff_id:id.into(),expected_revision:1,hard_errors:vec![],fact_bottom_lines:vec!["价格以官方页为准".into()],scope:"逐字核正文、逐张看原图".into(),checked_media:vec![cover.into()],evidence_refs:vec!["官方页快照 2026-12-15".into()],actual_result:None,reason:None,repair_notification_only:false}).unwrap();
    }
    fn sign_article(c:&mut Connection,id:&str) -> Value {
        let t=task_id(c,id,"sign_off");
        role_act_article(c,t,"claim","哈基米",2);
        let (title,body)=c.query_row("SELECT title,body FROM draft_versions WHERE day='2026-12-15' AND fact='P-TEST-WH-01' AND channel='x_article' AND rev=2",[],|r|Ok((r.get::<_,String>(0)?,r.get::<_,String>(1)?))).unwrap();
        apply_local(c,&article_key(),Action::SignOff{actor:"哈基米".into(),handoff_id:id.into(),expected_revision:1,final_revision:2,title,body,change_category:"事实修订".into(),basis:"依据校对两栏终审签发".into(),signed_scope:"X 长文标题、正文、封面与配图顺序".into(),audience:None,cover_text:None}).unwrap()
    }
    fn article_signoff_chain(c:&mut Connection) -> (String,i64,i64) {
        let cover=save_article(c,1,"试点长文 r1","第一段。\n\n第二段。");
        let submitted=submit_article(c,&cover);
        let id=submitted["handoff"]["handoff_id"].as_str().unwrap().to_owned();
        proof_article(c,&id,&cover);
        save_article(c,2,"试点长文 r2","第一段。\n\n第二段。");
        let signed=sign_article(c,&id);
        assert_eq!(signed["handoff"]["state"],"registered");
        let delivery=c.query_row("SELECT id FROM role_work WHERE request_key=?1", [format!("writing:{id}:delivery")], |r| r.get(0)).unwrap();
        let publish=task_id(c,&id,"publisher_claim");
        (id,delivery,publish)
    }
    async fn prepare_x_article(app:Arc<App>) -> Value {
        let result=crate::manual_x::apply(
            State(app),
            Path(("2026-12-15".to_owned(),"P-TEST-WH-01".to_owned(),"x_article".to_owned(),2)),
            crate::finish_entry_tests::host_headers(),
            Json(crate::manual_x::Action::Prepare),
        ).await;
        match result { Ok(Json(v))=>v, Err(e)=>panic!("x-handoff prepare failed: {}",e.1) }
    }
    fn schedule_x_article_direct(app:&App,publish:i64) {
        let beijing=chrono::FixedOffset::east_opt(8*3600).unwrap();
        let mut due=(chrono::Utc::now()+chrono::Duration::minutes(65)).with_timezone(&beijing);
        let mut deadline=due+chrono::Duration::minutes(10);
        if deadline.date_naive()!=due.date_naive() {
            due=due+chrono::Duration::minutes(20);
            deadline=due+chrono::Duration::minutes(10);
        }
        let command:crate::browser_work::article_workbench::Command=serde_json::from_value(json!({
            "step":"schedule_direct",
            "confirmed":true,
            "window":{"due_at":due.to_rfc3339(),"deadline_at":deadline.to_rfc3339()}
        })).unwrap();
        crate::browser_work::article_workbench::apply(app,"2026-12-15",publish,"CEO",command).unwrap();
    }
    async fn run_x_article_schedule_regression(legacy_delivery_kind:bool) {
        let (mut c,path)=article_db();
        let (_handoff,delivery,publish)=article_signoff_chain(&mut c);
        let generated_kind:String=c.query_row("SELECT kind FROM role_work WHERE id=?1",[delivery],|r|r.get(0)).unwrap();
        assert_eq!(generated_kind,"article");
        if legacy_delivery_kind {
            c.execute("UPDATE role_work SET kind='short' WHERE id=?1",[delivery]).unwrap();
        }
        assert!(c.query_row("SELECT EXISTS(SELECT 1 FROM role_work_events WHERE task_id=?1 AND action='receive')",[delivery],|r|r.get::<_,bool>(0)).unwrap());
        assert!(c.query_row("SELECT EXISTS(SELECT 1 FROM role_work_events WHERE task_id=?1 AND action='claim')",[publish],|r|r.get::<_,bool>(0)).unwrap());
        let key=("2026-12-15".to_owned(),"P-TEST-WH-01".to_owned(),"x_article".to_owned());
        crate::review::perform_approve_layout_for_test(&c,&key,2).unwrap();
        let assigned=signed_assignment(&c,"2026-12-15",publish,"CEO","x_article","article").unwrap().unwrap();
        assert_eq!(assigned.0,delivery);
        let mut fixture=(*crate::finish_entry_tests::test_app()).clone();
        fixture.db=path.clone();
        let app=Arc::new(fixture);
        let prepared=prepare_x_article(app.clone()).await;
        assert_eq!(prepared["receipt"]["state"],"prepared");
        schedule_x_article_direct(&app,publish);
        let (state,object,channel,rev):(String,String,String,i64)=c.query_row(
            "SELECT state,object,channel,rev FROM x_local_dispatch WHERE task=?1 AND carrier='article_workbench'",
            [publish],|r|Ok((r.get(0)?,r.get(1)?,r.get(2)?,r.get(3)?)) ).unwrap();
        assert_eq!(state,"queued");
        assert_eq!(object,crate::x_dispatch::DIRECT_ARTICLE_OBJECT);
        assert_eq!((channel.as_str(),rev),("x_article",2));
    }

    #[tokio::test]
    async fn x_article_signoff_generated_delivery_schedules_direct_end_to_end() {
        run_x_article_schedule_regression(false).await;
    }

    #[tokio::test]
    async fn legacy_short_x_article_delivery_remains_schedulable_end_to_end() {
        run_x_article_schedule_regression(true).await;
    }

    fn thread_signoff_chain(c: &mut Connection, request_key: &str) -> (String, i64, i64, String) {
        let thread_body = json!({"segments":[
            {"body":"第一段正文","media_ids":[]},
            {"body":"第二段正文","media_ids":[]}
        ]}).to_string();
        seed_channel_rev1(c, crate::x_thread::CHANNEL, "串帖标题", &thread_body);
        let thread_key = Key { day: "2026-12-15".into(), fact: "P-TEST-WH-01".into(), channel: crate::x_thread::CHANNEL.into() };
        let submitted = apply_local(&mut *c, &thread_key, Action::SubmitForReview {
            actor: "写手".into(), request_key: request_key.into(), revision: 1,
            title: "串帖标题".into(), body: thread_body.clone(), source_task: 7003,
            layout: None, media_ids: vec![], material_refs: vec!["P-TEST-WH-01".into()],
        }).unwrap();
        let id = submitted["handoff"]["handoff_id"].as_str().unwrap().to_owned();
        apply_local(&mut *c, &thread_key, Action::RecordProof {
            actor: "校对".into(), handoff_id: id.clone(), expected_revision: 1,
            hard_errors: vec![], fact_bottom_lines: vec!["事实已核".into()], scope: "全文".into(),
            checked_media: vec![], evidence_refs: vec!["官方页".into()], actual_result: None,
            reason: None, repair_notification_only: false,
        }).unwrap();
        let signed = apply_local(&mut *c, &thread_key, Action::SignOff {
            actor: "哈基米".into(), handoff_id: id.clone(), expected_revision: 1, final_revision: 1,
            title: "串帖标题".into(), body: thread_body.clone(), change_category: "wording".into(),
            basis: "依据校对记录终审签发".into(), signed_scope: "X 串帖".into(),
            audience: None, cover_text: None,
        }).unwrap();
        assert_eq!(signed["handoff"]["state"], "registered");
        assert_eq!(signed["chain"]["state"], "formal_handoff");
        let delivery = task_id(c, &id, "delivery_package");
        let publish = task_id(c, &id, "publisher_claim");
        (id, delivery, publish, thread_body)
    }

    fn thread_release_action(actor: &str, revision: i64) -> crate::x_thread::Action {
        let now = chrono::Utc::now();
        crate::x_thread::Action::Release {
            actor: actor.into(),
            revision,
            confirmed: true,
            opens_at: (now - chrono::Duration::minutes(1)).to_rfc3339(),
            expires_at: (now + chrono::Duration::hours(2)).to_rfc3339(),
            note: "测试放行：签发链与稿图包已核".into(),
        }
    }

    #[test]
    fn x_thread_signoff_generated_thread_delivery_releases_and_starts_end_to_end() {
        let mut c = db();
        let (id, delivery, publish, _body) = thread_signoff_chain(&mut c, "wh-thread-canonical-01");
        let generated_kind: String = c.query_row("SELECT kind FROM role_work WHERE id=?1", [delivery], |r| r.get(0)).unwrap();
        assert_eq!(generated_kind, "thread");
        let (dispatcher, publisher, state): (String, String, String) = c.query_row(
            "SELECT dispatcher,assignee,state FROM role_work WHERE id=?1", [publish],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        ).unwrap();
        assert_eq!((dispatcher.as_str(), publisher.as_str(), state.as_str()), ("哈基米", "CEO", "claimed"));
        let chain_dispatcher: String = c.query_row(
            "SELECT recipient FROM writing_handoff_chain_steps WHERE chain_id=?1 AND action='dispatch_publish'",
            [chain_id_for(&id)], |r| r.get(0),
        ).unwrap();
        assert_eq!(chain_dispatcher, "哈基米");
        let assigned = signed_assignment(&c, "2026-12-15", publish, "CEO", crate::x_thread::CHANNEL, "thread").unwrap().unwrap();
        assert_eq!(assigned.0, delivery);

        let denied = crate::x_thread::apply_core(&mut c, "2026-12-15", publish, thread_release_action("CEO", 1), true).unwrap_err();
        assert_eq!(denied.0, StatusCode::CONFLICT);
        let released = crate::x_thread::apply_core(&mut c, "2026-12-15", publish, thread_release_action("哈基米", 1), true).unwrap().0;
        let release = &released["releases"][0];
        let release_id = release["id"].as_i64().unwrap();
        assert_eq!(release["publisher"], "CEO");
        assert_eq!(release["released_by"], "哈基米");
        assert_eq!(release["revision"], 1);

        let prepared = crate::x_thread::apply_core(
            &mut c, "2026-12-15", publish,
            crate::x_thread::Action::PrepareRoot { actor: "CEO".into(), release_id }, true,
        ).unwrap().0;
        assert_eq!(prepared["preparation"]["execution"], "prepare_thread_root");
        assert_eq!(prepared["preparation"]["index"], 1);

        let fingerprint = crate::review::approved_fingerprint(
            &c, &("2026-12-15".to_owned(), "P-TEST-WH-01".to_owned(), crate::x_thread::CHANNEL.to_owned()), 1,
        ).unwrap();
        let begin_action: crate::x_thread::Action = serde_json::from_value(json!({
            "action":"begin_root","actor":"CEO","release_id":release_id,"revision":1,"fingerprint":fingerprint,
            "observed":{
                "account":"@ymtuanlive","url":"https://x.com/compose/post","body":"第一段正文","form":"thread_root",
                "observed_at":chrono::Utc::now().to_rfc3339(),"tab_id":7,
                "document_id":"0123456789abcdef0123456789abcdef","media_ids":[],
                "image_count":0,"loaded_image_count":0,"upload_error":false
            }
        })).unwrap();
        let begun = crate::x_thread::apply_core(&mut c, "2026-12-15", publish, begin_action, true).unwrap().0;
        assert_eq!(begun["submission"]["state"], "intent_recorded");
        assert_eq!(begun["dispatch"]["execution"], "submit_thread_root_once");
        assert_eq!(begun["dispatch"]["index"], 1);
        let attempt_id = begun["dispatch"]["attempt_id"].as_str().unwrap().to_owned();
        let intent_at = begun["dispatch"]["intent_at"].as_str().unwrap().to_owned();

        let permalink = "https://x.com/ymtuanlive/status/123456789012345678";
        let reconcile_action: crate::x_thread::Action = serde_json::from_value(json!({
            "action":"reconcile_segment","actor":"CEO","release_id":release_id,"index":1,"attempt_id":attempt_id,
            "observation":{
                "account":"@ymtuanlive","body":"第一段正文","permalink":permalink,"final_url":permalink,
                "parent_url":null,"published_at":intent_at,"observed_at":intent_at,
                "image_count":0,"loaded_image_count":0
            }
        })).unwrap();
        let _ = crate::x_thread::apply_core(&mut c, "2026-12-15", publish, reconcile_action, true).unwrap();
        let next_action: crate::x_thread::Action = serde_json::from_value(json!({
            "action":"begin_segment","actor":"CEO","release_id":release_id,"index":2
        })).unwrap();
        let second = crate::x_thread::apply_core(&mut c, "2026-12-15", publish, next_action, true).unwrap().0;
        assert_eq!(second["dispatch"]["index"], 2);
        assert_eq!(second["dispatch"]["parent_url"], permalink);
        let intents: i64 = c.query_row("SELECT COUNT(*) FROM x_thread_segments WHERE release_id=?1", [release_id], |r| r.get(0)).unwrap();
        assert_eq!(intents, 2);
    }

    #[test]
    fn legacy_short_x_thread_delivery_and_collapsed_dispatcher_are_repaired_end_to_end() {
        let mut c = db();
        let (_id, delivery, publish, _body) = thread_signoff_chain(&mut c, "wh-thread-legacy-01");
        c.execute("UPDATE role_work SET kind='short' WHERE id=?1", [delivery]).unwrap();
        c.execute("UPDATE role_work SET dispatcher='CEO' WHERE id=?1", [publish]).unwrap();
        schema(&c).unwrap();
        let dispatcher: String = c.query_row("SELECT dispatcher FROM role_work WHERE id=?1", [publish], |r| r.get(0)).unwrap();
        assert_eq!(dispatcher, "哈基米");
        let assigned = signed_assignment(&c, "2026-12-15", publish, "CEO", crate::x_thread::CHANNEL, "thread").unwrap().unwrap();
        assert_eq!(assigned.0, delivery);
        let released = crate::x_thread::apply_core(&mut c, "2026-12-15", publish, thread_release_action("哈基米", 1), true).unwrap().0;
        assert_eq!(released["releases"][0]["publisher"], "CEO");
        assert_eq!(released["releases"][0]["released_by"], "哈基米");
    }

    #[test]
    fn legacy_notifications_are_marked_historical_by_push_migration() {
        let c = Connection::open_in_memory().unwrap();
        c.execute_batch(
            "CREATE TABLE role_work(id INTEGER PRIMARY KEY,kind TEXT,assignee TEXT,recipient TEXT,request_key TEXT,state TEXT);
             CREATE TABLE writing_handoffs(handoff_id TEXT PRIMARY KEY,day TEXT NOT NULL,kind TEXT NOT NULL,source_task INTEGER NOT NULL,request_key TEXT NOT NULL UNIQUE,fact TEXT NOT NULL,channel TEXT NOT NULL,review_revision INTEGER NOT NULL,final_revision INTEGER,state TEXT NOT NULL,created_at TEXT NOT NULL,updated_at TEXT NOT NULL);
             CREATE TABLE writing_handoff_notifications(notification_id TEXT PRIMARY KEY,handoff_id TEXT NOT NULL,action TEXT NOT NULL,recipient TEXT NOT NULL,request_key TEXT NOT NULL,target_task INTEGER,created_at TEXT NOT NULL,UNIQUE(handoff_id,action));
             INSERT INTO writing_handoffs VALUES('WH-OLD','2026-12-20','writing',1,'rk','P-OLD','x',1,NULL,'review','2026-12-20T01:00:00Z','2026-12-20T01:00:00Z');
             INSERT INTO writing_handoff_notifications VALUES('WH-OLD:submit_for_review','WH-OLD','submit_for_review','校对','rk',1,'2026-12-20T01:00:01Z');",
        )
        .unwrap();
        schema(&c).unwrap();
        let status: String = c
            .query_row(
                "SELECT push_status FROM writing_handoff_notifications WHERE notification_id='WH-OLD:submit_for_review'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(status, "historical");
    }

    #[test]
    fn day_read_filters_other_dates_and_preserves_detail() {
        let mut c = db();
        save(&mut c,1,"试点标题 r1","试点正文 r1");
        let submitted = submit(&mut c,"wh-x-01",1,"试点标题 r1","试点正文 r1");
        let result = day_handoffs(&c,"2026-12-15").unwrap();
        assert_eq!(result["handoffs"][0]["handoff"], submitted["handoff"]);
        assert_eq!(result["handoffs"][0]["notifications"], submitted["notifications"]);
        assert_eq!(day_handoffs(&c,"2026-12-16").unwrap()["handoffs"], json!([]));
    }

    #[test]
    fn resubmit_for_review_opens_new_chain_for_new_revision() {
        let mut c = db();
        save(&mut c, 1, "试点标题 r1", "试点正文 r1");
        let first = submit(&mut c, "wh-x-01", 1, "试点标题 r1", "试点正文 r1");
        let old_id = first["handoff"]["handoff_id"].as_str().unwrap().to_owned();
        proof(&mut c, &old_id, 1, vec![]).unwrap();
        save(&mut c, 2, "试点标题 r2", "试点正文 r2");
        let newer = apply_local(&mut c, &key(), Action::ResubmitForReview {
            actor: "写手".into(), request_key: "wh-x-01-r2-correction".into(),
            revision: 2, title: "试点标题 r2".into(), body: "试点正文 r2".into(),
            source_task: 7001,
            layout: Some(json!({"cover":null,"images":[{"media":"img-1","after":1,"alt":"试点截图"}]})),
            media_ids: vec!["img-1".into()], material_refs: vec!["P-TEST-WH-01".into()],
        }).unwrap();
        assert_eq!(newer["handoff"]["review_revision"], 2);
        assert_eq!(newer["handoff"]["state"], "review");
        assert_eq!(old_id, "WH-20261215-wh-x-01");
        assert_eq!(c.query_row("SELECT COUNT(*) FROM writing_handoffs", [], |r| r.get::<_, i64>(0)).unwrap(), 2);
    }

    #[test]
    fn handoff_view_carries_external_source_metadata() {
        let mut c = db();
        let fact = "D-20261215-0007";
        let source_key = "E-20261215-134fe269b233ae2b";
        let source_ref = "https://news.ycombinator.com/item?id=123";
        let frozen = json!({
            "id":source_key,
            "day":"2026-12-15",
            "title":"无卡直出选题",
            "body":"按 HN 原帖写短帖\n\n原始来源：https://news.ycombinator.com/item?id=123",
            "source_kind":"hn",
            "source_ref":source_ref,
            "external":true,
            "writable":true,
            "evidence":Value::Null,
            "links":[{"label":"原始来源","url":source_ref}],
            "asset_links":[],
        });
        {
            let tx = c.transaction().unwrap();
            tx.execute(
                "INSERT INTO drafts(day,fact,channel,owner,fact_snapshot,source_day,source_key)
                 VALUES ('2026-12-15',?1,'x','写手',?2,'2026-12-15',?3)",
                params![fact, frozen.to_string(), source_key],
            ).unwrap();
            tx.execute(
                "INSERT INTO draft_versions(day,fact,channel,rev,title,body,saved_at)
                 VALUES ('2026-12-15',?1,'x',1,'直出标题','直出正文','2026-12-15T01:00:00Z')",
                [fact],
            ).unwrap();
            tx.execute(
                "INSERT INTO draft_layouts(day,fact,channel,rev,body)
                 VALUES ('2026-12-15',?1,'x',1,?2)",
                params![fact, r#"{"cover":null,"images":[{"media":"img-1","after":1,"alt":"试点截图"}]}"#],
            ).unwrap();
            creative_plan::bind_draft(&tx, "2026-12-15", fact, "x", 1, "PLAN-WH-01", 1).unwrap();
            tx.commit().unwrap();
        }
        let key = Key { day: "2026-12-15".into(), fact: fact.into(), channel: "x".into() };
        let submitted = apply_local(&mut c, &key, Action::SubmitForReview {
            actor: "写手".into(),
            request_key: "wh-x-external".into(),
            revision: 1,
            title: "直出标题".into(),
            body: "直出正文".into(),
            source_task: 7001,
            layout: Some(json!({"cover":null,"images":[{"media":"img-1","after":1,"alt":"试点截图"}]})),
            media_ids: vec!["img-1".into()],
            material_refs: vec![source_ref.into()],
        }).unwrap();
        assert_eq!(submitted["source"]["source_kind"], json!("hn"));
        assert_eq!(submitted["source"]["source_ref"], json!(source_ref));
        assert_eq!(submitted["chain"]["source"]["source_key"], json!(source_key));
        assert_eq!(submitted["chain"]["source"]["source_ref"], json!(source_ref));
    }

    #[test]
    fn x_handoff_keeps_every_stage_readable_and_chain_schedulable() {
        let mut c=db(); save(&mut c,1,"试点标题 r1","试点正文 r1");
        let submitted=submit(&mut c,"wh-x-01",1,"试点标题 r1","试点正文 r1");
        let id=submitted["handoff"]["handoff_id"].as_str().unwrap().to_owned();
        assert_eq!(submitted["handoff"]["state"],"review");
        assert!(submitted["chain"]["steps"][0]["task_id"].as_i64().is_some());
        assert_eq!(submitted["notifications"][0]["recipient"],"校对");
        assert_eq!(submitted["notifications"][0]["push_status"],"pending");
        assert_eq!(submitted["notifications"][0]["push_attempts"],0);
        proof(&mut c,&id,1,vec![]).unwrap();
        save(&mut c,2,"试点标题 r2","试点正文 r2");
        // 方案 B 验收线:签发落地同事务自动完成交接——不再需要任何
        // ceo_register/交付/领取的人肉倒手,链直接走到可放行状态。
        let signed=sign(&mut c,&id,1,2,"wording").unwrap();
        assert_eq!(signed["handoff"]["state"],"registered");
        assert_eq!(signed["chain"]["state"],"formal_handoff");
        let steps=signed["chain"]["steps"].as_array().unwrap();
        assert_eq!(steps.len(),12);
        let mut ids_by_action: std::collections::BTreeMap<String, Vec<i64>> = std::collections::BTreeMap::new();
        for s in steps {
            if let (Some(action), Some(tid)) = (s["action"].as_str(), s["task_id"].as_i64()) {
                let ids = ids_by_action.entry(action.to_owned()).or_default();
                if !ids.contains(&tid) { ids.push(tid); }
            }
        }
        assert!(ids_by_action.values().all(|ids| ids.len() == 1));

        let delivery_request = format!("writing:{}:delivery", id);
        let delivery_task: i64 = c.query_row("SELECT id FROM role_work WHERE day='2026-12-15' AND request_key=?1", [&delivery_request], |r| r.get(0)).unwrap();
        let delivery_actions: i64 = c.query_row(
            "SELECT COUNT(*) FROM writing_handoff_chain_steps WHERE task_id=?1 AND action IN ('dispatch_delivery','writer_claim','deliver_version','ceo_receive','delivery_package')",
            [delivery_task], |r| r.get(0),
        ).unwrap();
        assert_eq!(delivery_actions, 5);
        assert_eq!(steps[3]["state"],"completed");
        assert!(steps[3]["completed_at"].as_str().is_some());
        // 签发即交接:publish 单在签发落地时已自动建好并被 CEO 领取,
        // signed_assignment 立即可取——这是 authorize 直接放行的硬前提。
        let publication=task_id(&c,&id,"publisher_claim");
        assert!(publication > 0);
        let pub_state: String = c.query_row("SELECT state FROM role_work WHERE id=?1",[publication],|r|r.get(0)).unwrap();
        assert_eq!(pub_state,"claimed");
        let open=work_handoffs::tasks_with_obs_for_test(&c,"2026-12-15",None,crate::publish_work::Observation::live()).unwrap();
        for step in steps { if let Some(tid)=step["task_id"].as_i64() { assert!(open.iter().any(|t|t["id"]==tid)); } }
        // 交付单已闭环(收到态),publish 单已领取,无需任何人肉动作。
        let del_state: String = c.query_row("SELECT state FROM role_work WHERE id=?1",[delivery_task],|r|r.get(0)).unwrap();
        assert_eq!(del_state,"received");
        let binding=crate::article_delivery::signed_assignment(&c,"2026-12-15",publication,"CEO","x","short").unwrap().unwrap();
        assert_eq!(binding.0,delivery_task);
        // 签发即审定:签发稿版应已落 approved 决定,审定指纹可算。
        let approved: bool = c.query_row("SELECT EXISTS(SELECT 1 FROM draft_reviews WHERE day='2026-12-15' AND fact='P-TEST-WH-01' AND channel='x' AND rev=2 AND decision='approved')",[],|r|r.get(0)).unwrap();
        assert!(approved,"签发即审定:签发稿版必须落 approved 决定");
    }

    #[test]
    fn signed_assignment_ignores_register_and_signoff_packages_but_requires_delivery() {
        let mut c = db();
        save(&mut c, 1, "试点标题 r1", "试点正文 r1");
        let submitted = submit(&mut c, "wh-x-01", 1, "试点标题 r1", "试点正文 r1");
        let id = submitted["handoff"]["handoff_id"].as_str().unwrap().to_owned();
        proof(&mut c, &id, 1, vec![]).unwrap();
        save(&mut c, 2, "试点标题 r2", "试点正文 r2");
        sign(&mut c, &id, 1, 2, "wording").unwrap();

        // 方案 B 下,签发自动交接已把 ceo_register 登记单与交付单都闭环成
        // received 包。register/signoff 是记账性包,绝不能与真正的交付包竞争。
        // 这里额外把 signoff 单也补成已签收,凑齐两类记账包同时在场的最强形态。
        let sign_task = task_id(&c, &id, "sign_off");
        c.execute(
            "UPDATE role_work_packages SET received_by='CEO',received_at='2026-12-15T02:00:00Z' WHERE task_id=?1",
            [sign_task],
        )
        .unwrap();

        let delivery_request = format!("writing:{id}:delivery");
        let delivery_task: i64 = c
            .query_row(
                "SELECT id FROM role_work WHERE day='2026-12-15' AND request_key=?1",
                [&delivery_request],
                |r| r.get(0),
            )
            .unwrap();
        let publication = task_id(&c, &id, "publisher_claim");
        let binding = signed_assignment(&c, "2026-12-15", publication, "CEO", "x", "short")
            .unwrap()
            .expect("delivery package remains the sole publish source");
        assert_eq!(binding.0, delivery_task);

        // If the real delivery package is absent, excluded bookkeeping
        // packages must not make the publish task appear schedulable.
        c.execute("DELETE FROM role_work_packages WHERE task_id=?1", [delivery_task])
            .unwrap();
        assert!(signed_assignment(&c, "2026-12-15", publication, "CEO", "x", "short")
            .unwrap()
            .is_none());
    }

    // 方案 B 验收线(端到端):签发出炉后,AuthorizeSchedule 的全部前置在
    // 同一事务落地后即刻满足——CEO 在写稿页只做一次「放行并加入队列」。
    // 本测试逐字复核 manual_x AuthorizeSchedule 的四道承重墙:
    //   1. 审定指纹可算(签发即审定,approved+最新版);
    //   2. 唯一已签收交付单(排除 register/signoff 记账包后恰好一条);
    //   3. 唯一已领取 publish 单(signed_assignment 指向当前 rev);
    //   4. signed_assignment 立即可取且 rev=签发版。
    #[test]
    fn sign_off_makes_authorize_preconditions_all_true() {
        let mut c = db();
        save(&mut c, 1, "试点标题 r1", "试点正文 r1");
        let submitted = submit(&mut c, "wh-x-01", 1, "试点标题 r1", "试点正文 r1");
        let id = submitted["handoff"]["handoff_id"].as_str().unwrap().to_owned();
        proof(&mut c, &id, 1, vec![]).unwrap();
        save(&mut c, 2, "试点标题 r2", "试点正文 r2");
        sign(&mut c, &id, 1, 2, "wording").unwrap();

        // 1. 审定指纹可算(approved_fingerprint 是 authorize 的第一道硬校验)。
        let key3 = ("2026-12-15".to_owned(), "P-TEST-WH-01".to_owned(), "x".to_owned());
        let hash = crate::review::approved_fingerprint(&c, &key3, 2)
            .expect("签发即审定:审定指纹必须可算");
        assert!(!hash.is_empty());

        // 2. authorize 的唯一交付单查询(与 manual_x.rs 逐字一致)必须恰好一条。
        let mut q = c.prepare("SELECT p.task_id FROM role_work_packages p JOIN role_work w ON p.task_id=w.id
            WHERE w.day=?1 AND w.kind='short' AND w.state='received' AND p.day=?1 AND p.fact=?2
            AND w.request_key NOT LIKE 'writing:%:ceo-register' AND w.request_key NOT LIKE 'writing:%:signoff'
            AND p.channel='x' AND p.rev=?3 AND p.received_at IS NOT NULL AND p.received_by=?4 AND w.recipient=?4").unwrap();
        let rows = q.query_map(rusqlite::params!["2026-12-15", "P-TEST-WH-01", 2, "CEO"], |r| r.get::<_, i64>(0))
            .unwrap()
            .collect::<rusqlite::Result<Vec<_>>>()
            .unwrap();
        assert_eq!(rows.len(), 1, "authorize 要求唯一已签收交付单,实际 {rows:?}");
        drop(q);

        // 3+4. 唯一 claimed publish 单且 signed_assignment 指向当前 rev。
        let publication = task_id(&c, &id, "publisher_claim");
        let binding = signed_assignment(&c, "2026-12-15", publication, "CEO", "x", "short")
            .unwrap()
            .expect("signed_assignment 必须在签发后立即可取");
        assert_eq!(binding.0, rows[0], "signed_assignment 必须指向唯一交付单");
        assert_eq!(binding.3, 2, "signed_assignment 必须指向签发版 rev");

        // 发布单必须处于 claimed(authorize 的 claimed_publish_tasks 硬条件)。
        let pub_state: String = c.query_row("SELECT state FROM role_work WHERE id=?1", [publication], |r| r.get(0)).unwrap();
        assert_eq!(pub_state, "claimed");
        let pub_artifact: Option<String> = c.query_row("SELECT artifact FROM role_work WHERE id=?1", [publication], |r| r.get(0)).unwrap();
        assert_eq!(pub_artifact.as_deref(), Some(id.as_str()), "publish 单 artifact 必须指向交接单(claimed_publish_tasks 过滤 artifact IS NOT NULL)");
    }

    // B2a 正向路径:签发稿版无任何审定决定时,签发即审定必须自动补落
    // approved(而非依赖事先人工 approve)。这是「一次终审」的核心——
    // 签发的硬校验(无硬错/正文一致/配图序一致/事实变更有依据)已覆盖审定实质。
    #[test]
    fn sign_off_auto_approves_when_no_prior_decision() {
        let mut c = db();
        save(&mut c, 1, "试点标题 r1", "试点正文 r1");
        let submitted = submit(&mut c, "wh-x-01", 1, "试点标题 r1", "试点正文 r1");
        let id = submitted["handoff"]["handoff_id"].as_str().unwrap().to_owned();
        proof(&mut c, &id, 1, vec![]).unwrap();
        save(&mut c, 2, "试点标题 r2", "试点正文 r2");
        // 不做任何事先 approve,直接走签发。
        let t = task_id(&c, &id, "sign_off");
        role_act(&mut c, t, "claim", "哈基米", 2);
        role_act(&mut c, t, "deliver", "哈基米", 2);
        let (title, body) = c.query_row("SELECT title,body FROM draft_versions WHERE day='2026-12-15' AND fact='P-TEST-WH-01' AND channel='x' AND rev=2", [], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))).unwrap();
        let signed = apply_local(&mut c, &key(), Action::SignOff {
            actor: "哈基米".into(), handoff_id: id.clone(), expected_revision: 1, final_revision: 2,
            title, body, change_category: "wording".into(), basis: "依据校对两栏改写".into(),
            signed_scope: "X 短帖".into(), audience: None, cover_text: None,
        }).expect("无事先 approve 时签发即审定应自动补落并完成交接");
        assert_eq!(signed["handoff"]["state"], "registered");
        let approved: bool = c.query_row("SELECT EXISTS(SELECT 1 FROM draft_reviews WHERE day='2026-12-15' AND fact='P-TEST-WH-01' AND channel='x' AND rev=2 AND decision='approved')", [], |r| r.get(0)).unwrap();
        assert!(approved, "签发即审定:无事先决定时必须自动补落 approved");
        // 审定指纹随之可算,authorize 第一道题硬校验通过。
        let key3 = ("2026-12-15".to_owned(), "P-TEST-WH-01".to_owned(), "x".to_owned());
        assert!(crate::review::approved_fingerprint(&c, &key3, 2).is_ok());
    }

    // 回退通道:自动交接失败(本版已有 changes_requested 决定,签发即审定
    // 撞上一版一票已决不改)时签发本身仍落账,并回退到原人工 ceo_register
    // 通道——建 assigned 登记单、handoff 停在 signed、不留自动交接的半截数据。
    #[test]
    fn sign_off_falls_back_to_manual_channel_when_auto_handoff_cannot_approve() {
        let mut c = db();
        save(&mut c, 1, "试点标题 r1", "试点正文 r1");
        let submitted = submit(&mut c, "wh-x-01", 1, "试点标题 r1", "试点正文 r1");
        let id = submitted["handoff"]["handoff_id"].as_str().unwrap().to_owned();
        proof(&mut c, &id, 1, vec![]).unwrap();
        save(&mut c, 2, "试点标题 r2", "试点正文 r2");
        // 先在签发版上落 changes_requested:自动 approve 必然冲突,自动交接失败。
        {
            let k = (key().day, key().fact, key().channel);
            let mut tx = c.transaction().unwrap();
            crate::review::perform_for_test(&mut tx, &k, 2, "changes_requested", "退回改图", "CEO").unwrap();
            tx.commit().unwrap();
        }
        // sign 帮助函数里的 approve 会因已决不改而失败,所以这里手工走签发
        // (不再预 approve),直接调 SignOff。
        let t = task_id(&c, &id, "sign_off");
        role_act(&mut c, t, "claim", "哈基米", 2);
        role_act(&mut c, t, "deliver", "哈基米", 2);
        let (title, body) = c.query_row("SELECT title,body FROM draft_versions WHERE day='2026-12-15' AND fact='P-TEST-WH-01' AND channel='x' AND rev=2", [], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))).unwrap();
        let signed = apply_local(&mut c, &key(), Action::SignOff {
            actor: "哈基米".into(), handoff_id: id.clone(), expected_revision: 1, final_revision: 2,
            title, body, change_category: "wording".into(), basis: "依据校对两栏改写".into(),
            signed_scope: "X 短帖".into(), audience: None, cover_text: None,
        }).expect("自动交接失败不得阻断签发落账");
        // 回退到人工通道:handoff 停在 signed,登记单为 assigned 态等待 CEO。
        assert_eq!(signed["handoff"]["state"], "signed", "回退时不得进入 registered");
        let ceo_task = task_id(&c, &id, "ceo_register");
        let ceo_state: String = c.query_row("SELECT state FROM role_work WHERE id=?1", [ceo_task], |r| r.get(0)).unwrap();
        assert_eq!(ceo_state, "assigned", "回退必须重建 assigned 态登记单供人工办理");
        // 不留自动交接半截数据:不得有 ceo_register 事件、不得有交付单/发布单。
        let auto_event: bool = c.query_row("SELECT EXISTS(SELECT 1 FROM writing_handoff_events WHERE handoff_id=?1 AND action='ceo_register')", [&id], |r| r.get(0)).unwrap();
        assert!(!auto_event, "回退时不得残留自动 ceo_register 事件");
        let delivery_exists: bool = c.query_row("SELECT EXISTS(SELECT 1 FROM role_work WHERE request_key=?1)", [format!("writing:{id}:delivery")], |r| r.get(0)).unwrap();
        assert!(!delivery_exists, "回退时不得残留自动交付单");
    }

    #[test]
    fn failed_claim_does_not_reserve_the_task_for_a_dead_session() {
        let mut c = db();
        save(&mut c, 1, "试点标题", "试点正文");
        let first = submit(&mut c, "atomic-claim", 1, "试点标题", "试点正文");
        let task = task_id(&c, first["handoff"]["handoff_id"].as_str().unwrap(), "submit_for_review");
        c.execute_batch("CREATE TEMP TRIGGER interrupt_claim BEFORE UPDATE OF state ON role_work
            BEGIN SELECT RAISE(ABORT, 'interrupted'); END;").unwrap();
        let claim = |session: &str| json!({"actor":"校对","action":"claim","session":session});
        assert!(advance_for_role_work(&mut c, "2026-12-15", task, &claim("first")).is_err());
        c.execute_batch("DROP TRIGGER interrupt_claim;").unwrap();
        let retry = advance_for_role_work(&mut c, "2026-12-15", task, &claim("second")).unwrap();
        assert_eq!(retry["role_work"]["state"], "claimed");
        assert_eq!(retry["role_work"]["id"], task);
    }

    #[test]
    fn duplicate_delivery_and_replayed_response_do_not_duplicate_evidence() {
        let mut c=db(); save(&mut c,1,"试点标题 r1","试点正文 r1");
        let first=submit(&mut c,"wh-x-01",1,"试点标题 r1","试点正文 r1");
        let replay=submit(&mut c,"wh-x-01",1,"试点标题 r1","试点正文 r1");
        assert_eq!(first,replay);
        let id=first["handoff"]["handoff_id"].as_str().unwrap();
        let events: i64=c.query_row("SELECT COUNT(*) FROM writing_handoff_events WHERE handoff_id=?1",[id],|r|r.get(0)).unwrap();
        assert_eq!(events,1);
        let notices: i64=c.query_row("SELECT COUNT(*) FROM writing_handoff_notifications WHERE handoff_id=?1 AND action='submit_for_review'",[id],|r|r.get(0)).unwrap();
        assert_eq!(notices,1);
        let p1=proof(&mut c,id,1,vec![]).unwrap();
        let p2=proof(&mut c,id,1,vec![]).unwrap();
        assert_eq!(p1,p2);
    }

    #[test]
    fn double_claim_is_owned_by_role_work_state_not_by_notification_count() {
        let mut c=db(); save(&mut c,1,"试点标题 r1","试点正文 r1");
        let submitted=submit(&mut c,"wh-x-01",1,"试点标题 r1","试点正文 r1");
        let id=submitted["handoff"]["handoff_id"].as_str().unwrap().to_owned();
        let task=task_id(&c,&id,"submit_for_review");
        let first=json!({"action":"claim","actor":"校对","session":"A"});
        advance_for_role_work(&mut c,"2026-12-15",task,&first).unwrap();
        let second=json!({"action":"claim","actor":"校对","session":"B"});
        assert_eq!(advance_for_role_work(&mut c,"2026-12-15",task,&second).unwrap_err().0,StatusCode::CONFLICT);
        let loser=json!({"action":"deliver","actor":"校对","session":"B","result":"落败会话交付","binding":{"fact":"P-TEST-WH-01","channel":"x","revision":1}});
        assert_eq!(advance_for_role_work(&mut c,"2026-12-15",task,&loser).unwrap_err().0,StatusCode::CONFLICT);
    }

    #[test]
    fn proof_can_arrive_after_the_final_edit() {
        let mut c=db(); save(&mut c,1,"试点标题 r1","试点正文 r1");
        let submitted=submit(&mut c,"wh-x-01",1,"试点标题 r1","试点正文 r1");
        let id=submitted["handoff"]["handoff_id"].as_str().unwrap();
        save(&mut c,2,"试点标题 r2","试点正文 r2");
        let row=proof(&mut c,id,1,vec![]).unwrap();
        assert_eq!(row["handoff"]["review_revision"],1);
        // 方案 B:签发即自动交接登记,final_revision 随签发落账,
        // 不再需要 CEO 人工 register 动作。
        let signed=sign(&mut c,id,1,2,"wording").unwrap();
        assert_eq!(signed["handoff"]["final_revision"],2);
        assert_eq!(signed["handoff"]["state"],"registered");
    }

    #[test]
    fn proof_keeps_the_actual_package_revision() {
        let mut c=db(); save(&mut c,1,"试点标题 r1","试点正文 r1");
        let submitted=submit(&mut c,"wh-x-01",1,"试点标题 r1","试点正文 r1");
        let id=submitted["handoff"]["handoff_id"].as_str().unwrap();
        save(&mut c,2,"试点标题 r2","试点正文 r2");
        let task=task_id(&c,id,"submit_for_review");
        role_act(&mut c,task,"claim","校对",1);
        role_act(&mut c,task,"deliver","校对",2);
        let row=proof(&mut c,id,1,vec![]).unwrap();
        assert_eq!(row["handoff"]["review_revision"],1);
        assert_eq!(row["events"][1]["revision"],2);
        proof(&mut c,id,1,vec![]).unwrap();
        let signed=sign(&mut c,id,1,2,"wording").unwrap();
        assert_eq!(signed["handoff"]["final_revision"],2);
        assert_eq!(signed["handoff"]["state"],"registered");
    }

    #[test]
    fn stale_revision_cannot_overwrite_newer_approval() {
        let mut c=db(); save(&mut c,1,"试点标题 r1","试点正文 r1");
        let submitted=submit(&mut c,"wh-x-01",1,"试点标题 r1","试点正文 r1");
        let id=submitted["handoff"]["handoff_id"].as_str().unwrap();
        proof(&mut c,id,1,vec![]).unwrap();
        let late=apply_local(&mut c,&key(),Action::RecordProof{actor:"校对".into(),handoff_id:id.into(),expected_revision:1,hard_errors:vec!["迟到硬错".into()],fact_bottom_lines:vec![],scope:"迟到".into(),checked_media:vec![],evidence_refs:vec![],actual_result:None,reason:None,repair_notification_only:false});
        assert_eq!(late.unwrap_err().0,StatusCode::CONFLICT);
    }

    #[test]
    fn no_hard_errors_is_recorded_as_proofread_not_unreviewed() {
        let mut c=db(); save(&mut c,1,"试点标题 r1","试点正文 r1");
        let submitted=submit(&mut c,"wh-x-01",1,"试点标题 r1","试点正文 r1");
        let id=submitted["handoff"]["handoff_id"].as_str().unwrap();
        let proofed=proof(&mut c,id,1,vec![]).unwrap();
        assert_eq!(proofed["events"][1]["body"]["actual_result"],"proofread");
        assert_eq!(proofed["events"][1]["body"]["proofread"],true);
    }

    #[test]
    fn missing_proof_evidence_is_not_treated_as_zero_hard_errors() {
        let mut c=db(); save(&mut c,1,"试点标题 r1","试点正文 r1");
        let submitted=submit(&mut c,"wh-x-01",1,"试点标题 r1","试点正文 r1");
        let id=submitted["handoff"]["handoff_id"].as_str().unwrap();
        let t=task_id(&c,id,"submit_for_review"); role_act(&mut c,t,"claim","校对",1); role_act(&mut c,t,"deliver","校对",1);
        let error=apply_local(&mut c,&key(),Action::RecordProof{actor:"校对".into(),handoff_id:id.into(),expected_revision:1,hard_errors:vec![],fact_bottom_lines:vec![],scope:"未看原图".into(),checked_media:vec![],evidence_refs:vec![],actual_result:Some("unverified".into()),reason:Some("缺原图".into()),repair_notification_only:false}).unwrap_err();
        assert_eq!(error.0,StatusCode::CONFLICT);
    }

    #[test]
    fn ceo_cannot_sign_instead_of_proofer_or_hakimi() {
        let mut c=db(); save(&mut c,1,"试点标题 r1","试点正文 r1");
        let submitted=submit(&mut c,"wh-x-01",1,"试点标题 r1","试点正文 r1");
        let id=submitted["handoff"]["handoff_id"].as_str().unwrap();
        let proofed=proof(&mut c,id,1,vec![]).unwrap();
        assert_eq!(proofed["events"][1]["actor"],"校对");
        save(&mut c,2,"试点标题 r2","试点正文 r2");
        let signed=sign(&mut c,id,1,2,"wording").unwrap();
        assert_eq!(signed["events"][2]["actor"],"哈基米");
    }

    #[test]
    fn notification_failure_leaves_business_result_intact() {
        let mut c=db(); save(&mut c,1,"试点标题 r1","试点正文 r1");
        let submitted=submit(&mut c,"wh-x-01",1,"试点标题 r1","试点正文 r1");
        let id=submitted["handoff"]["handoff_id"].as_str().unwrap();
        c.execute("DELETE FROM writing_handoff_notifications WHERE handoff_id=?1 AND action='submit_for_review'",[id]).unwrap();
        let proofed=proof(&mut c,id,1,vec![]).unwrap();
        assert_eq!(proofed["handoff"]["state"],"proofed");
    }

    #[test]
    fn revision_change_does_not_reuse_old_approval() {
        let mut c=db(); save(&mut c,1,"试点标题 r1","试点正文 r1");
        let submitted=submit(&mut c,"old-rk",1,"试点标题 r1","试点正文 r1");
        let id=submitted["handoff"]["handoff_id"].as_str().unwrap();
        proof(&mut c,id,1,vec![]).unwrap();
        save(&mut c,2,"试点标题 r2","试点正文 r2");
        let new_request=submit(&mut c,"new-intent-rk",2,"试点标题 r2","试点正文 r2");
        let new_id=new_request["handoff"]["handoff_id"].as_str().unwrap();
        assert_ne!(id,new_id);
        proof(&mut c,new_id,2,vec![]).unwrap();
        save(&mut c,3,"试点标题 r3","试点正文 r3");
        let signed=sign(&mut c,new_id,2,3,"wording").unwrap();
        // 方案 B:签发即审定+自动交接,签发后直接进入 registered。
        assert_eq!(signed["handoff"]["state"],"registered");
    }

    #[test]
    fn submit_for_review_rejects_text_only_short_post_and_allows_relation() {
        let mut c = db();
        {
            let tx = c.transaction().unwrap();
            tx.execute("INSERT OR IGNORE INTO drafts(day,fact,channel,owner,fact_snapshot) VALUES ('2026-12-15','P-TEST-WH-01','x','写手','{}')", []).unwrap();
            tx.execute("INSERT INTO draft_versions(day,fact,channel,rev,title,body,saved_at) VALUES ('2026-12-15','P-TEST-WH-01','x',1,'无图短帖','只有纯文本没有配图','2026-12-15T01:00:00Z')", []).unwrap();
            tx.execute("INSERT OR IGNORE INTO draft_layouts(day,fact,channel,rev,body) VALUES ('2026-12-15','P-TEST-WH-01','x',1,?1)", [r#"{"cover":null,"images":[]}"#]).unwrap();
            creative_plan::bind_draft(&tx,"2026-12-15","P-TEST-WH-01","x",1,"PLAN-WH-01",1).unwrap();
            tx.commit().unwrap();
        }
        let err = apply_local(&mut c, &key(), Action::SubmitForReview {
            actor: "写手".into(), request_key: "wh-no-img".into(), revision: 1,
            title: "无图短帖".into(), body: "只有纯文本没有配图".into(), source_task: 7001,
            layout: Some(json!({"cover":null,"images":[]})), media_ids: vec![], material_refs: vec!["P-TEST-WH-01".into()],
        }).unwrap_err();
        assert!(err.1.contains("配图"), "expected image floor error, got: {}", err.1);

        // Explicit post_relation (quote) pure-text short post must remain allowed
        {
            let tx = c.transaction().unwrap();
            tx.execute("INSERT INTO draft_versions(day,fact,channel,rev,title,body,saved_at) VALUES ('2026-12-15','P-TEST-WH-01','x',2,'引用短帖','引用原帖补充说明','2026-12-15T01:05:00Z')", []).unwrap();
            tx.execute("INSERT OR REPLACE INTO draft_layouts(day,fact,channel,rev,body) VALUES ('2026-12-15','P-TEST-WH-01','x',2,?1)", [r#"{"cover":null,"images":[],"post_relation":{"kind":"quote","target_url":"https://x.com/a/status/1234567890"}}"#]).unwrap();
            creative_plan::bind_draft(&tx,"2026-12-15","P-TEST-WH-01","x",2,"PLAN-WH-01",1).unwrap();
            tx.commit().unwrap();
        }
        let ok = apply_local(&mut c, &key(), Action::SubmitForReview {
            actor: "写手".into(), request_key: "wh-quote-ok".into(), revision: 2,
            title: "引用短帖".into(), body: "引用原帖补充说明".into(), source_task: 7001,
            layout: None, media_ids: vec![], material_refs: vec!["P-TEST-WH-01".into()],
        }).unwrap();
        assert_eq!(ok["handoff"]["state"], "review");
    }

    #[test]
    fn submit_and_sign_off_reject_internal_verification_tags() {
        let mut c = db();
        save(&mut c, 1, "实测报告", "该额度目前未实测，数据为官方自报。");
        let err = apply_local(&mut c, &key(), Action::SubmitForReview {
            actor: "写手".into(), request_key: "wh-tag-block".into(), revision: 1,
            title: "实测报告".into(), body: "该额度目前未实测，数据为官方自报。".into(), source_task: 7001,
            layout: Some(json!({"cover":null,"images":[{"media":"img-1","after":1,"alt":"图"}]})),
            media_ids: vec!["img-1".into()], material_refs: vec!["P-TEST-WH-01".into()],
        }).unwrap_err();
        assert!(err.1.contains("未实测") && err.1.contains("verification-notes.md"), "unexpected err: {}", err.1);

        // Clean revision passes submit, but dirty cover_text at sign_off is blocked
        save(&mut c, 2, "实测报告", "官方公布了每日免费额度与使用方式。");
        let submitted = submit(&mut c, "wh-clean-ok", 2, "实测报告", "官方公布了每日免费额度与使用方式。");
        let id = submitted["handoff"]["handoff_id"].as_str().unwrap();
        proof(&mut c, id, 2, vec![]).unwrap();
        save(&mut c, 3, "实测报告", "官方公布了每日免费额度与使用方式，终审已按证据重写。");
        let t = task_id(&c, id, "sign_off");
        role_act(&mut c, t, "claim", "哈基米", 3);
        role_act(&mut c, t, "deliver", "哈基米", 3);
        let sign_err = apply_local(&mut c, &key(), Action::SignOff {
            actor: "哈基米".into(), handoff_id: id.into(), expected_revision: 2, final_revision: 3,
            title: "实测报告".into(), body: "官方公布了每日免费额度与使用方式，终审已按证据重写。".into(),
            change_category: "wording".into(), basis: "润色".into(), signed_scope: "X 短帖".into(),
            audience: None, cover_text: Some("仅社区口径参考".into()),
        }).unwrap_err();
        assert!(sign_err.1.contains("仅社区口径"), "unexpected sign_off err: {}", sign_err.1);
    }

    #[test]
    fn one_call_proof_and_sign_off_skips_boilerplate_claim_deliver() {
        let mut c = db();
        save(&mut c, 1, "一步直交测试 r1", "正文内容清晰完整。");
        let submitted = submit(&mut c, "wh-onecall-01", 1, "一步直交测试 r1", "正文内容清晰完整。");
        let id = submitted["handoff"]["handoff_id"].as_str().unwrap().to_owned();

        let proofed = apply_local(&mut c, &key(), Action::RecordProof {
            actor: "校对".into(),
            handoff_id: id.clone(),
            expected_revision: 1,
            hard_errors: vec![],
            fact_bottom_lines: vec!["事实已核实".into()],
            scope: "全文+配图".into(),
            checked_media: vec!["img-1".into()],
            evidence_refs: vec!["官方页 2026-12-26".into()],
            actual_result: None,
            reason: None,
            repair_notification_only: false,
        }).unwrap();
        assert_eq!(proofed["handoff"]["state"], "proofed");

        save(&mut c, 2, "一步直交测试 r2", "哈基米终审润色后的清晰正文。");
        let signed = apply_local(&mut c, &key(), Action::SignOff {
            actor: "哈基米".into(),
            handoff_id: id.clone(),
            expected_revision: 1,
            final_revision: 2,
            title: "一步直交测试 r2".into(),
            body: "哈基米终审润色后的清晰正文。".into(),
            change_category: "wording".into(),
            basis: "依据校对两栏润色定稿".into(),
            signed_scope: "X 短帖".into(),
            audience: None,
            cover_text: None,
        }).unwrap();
        assert_eq!(signed["handoff"]["state"], "registered");
        assert_eq!(signed["chain"]["state"], "formal_handoff");
        let pub_task = task_id(&c, &id, "publisher_claim");
        let pub_state: String = c.query_row("SELECT state FROM role_work WHERE id=?1", [pub_task], |r| r.get(0)).unwrap();
        assert_eq!(pub_state, "claimed");
    }

    #[test]
    fn x_short_rev1_workflow_approve_is_blocked_without_side_effects() {
        let mut c = db();
        save(&mut c, 1, "硬闸标题 r1", "写手初稿正文。");
        let submitted = submit(&mut c, "wh-gate-r1-approve", 1, "硬闸标题 r1", "写手初稿正文。");
        let id = submitted["handoff"]["handoff_id"].as_str().unwrap().to_owned();
        let review_key = ("2026-12-15".to_owned(), "P-TEST-WH-01".to_owned(), "x".to_owned());

        let err = crate::review::perform_approve_http_for_test(&c, &review_key, 1, "直接通过", "哈基米").unwrap_err();
        assert_eq!(err.0, StatusCode::CONFLICT);
        assert!(err.1.contains("x_short_rev1_approve_forbidden"), "unexpected err: {}", err.1);
        assert!(err.1.contains("请先终审改稿保存新版 rev2"), "unexpected err: {}", err.1);
        let reviews: i64 = c.query_row(
            "SELECT COUNT(*) FROM draft_reviews WHERE day='2026-12-15' AND fact='P-TEST-WH-01' AND channel='x'",
            [], |r| r.get(0),
        ).unwrap();
        assert_eq!(reviews, 0, "409 不得新增审定记录");
        let (state, final_rev): (String, Option<i64>) = c.query_row(
            "SELECT state,final_revision FROM writing_handoffs WHERE handoff_id=?1",
            [&id], |r| Ok((r.get(0)?, r.get(1)?)),
        ).unwrap();
        assert_eq!(state, "review");
        assert_eq!(final_rev, None);
        let events: i64 = c.query_row(
            "SELECT COUNT(*) FROM writing_handoff_events WHERE handoff_id=?1",
            [&id], |r| r.get(0),
        ).unwrap();
        assert_eq!(events, 1, "409 不得补写签发或交接事件");
    }

    #[test]
    fn x_short_rev1_sign_off_is_blocked_before_delivery_or_publish_tasks() {
        let mut c = db();
        save(&mut c, 1, "硬闸签发标题", "写手初稿正文。");
        let submitted = submit(&mut c, "wh-gate-r1-signoff", 1, "硬闸签发标题", "写手初稿正文。");
        let id = submitted["handoff"]["handoff_id"].as_str().unwrap().to_owned();
        proof(&mut c, &id, 1, vec![]).unwrap();

        let err = apply_local(&mut c, &key(), Action::SignOff {
            actor: "哈基米".into(), handoff_id: id.clone(), expected_revision: 1, final_revision: 1,
            title: "硬闸签发标题".into(), body: "写手初稿正文。".into(),
            change_category: "wording".into(), basis: "试图原样签发".into(), signed_scope: "X 短帖".into(),
            audience: None, cover_text: None,
        }).unwrap_err();
        assert_eq!(err.0, StatusCode::CONFLICT);
        assert!(err.1.contains("x_short_rev1_approve_forbidden"), "unexpected err: {}", err.1);
        let state: String = c.query_row(
            "SELECT state FROM writing_handoffs WHERE handoff_id=?1",
            [&id], |r| r.get(0),
        ).unwrap();
        assert_eq!(state, "proofed", "前置拦截不得推进交接状态");
        let signed_event: bool = c.query_row(
            "SELECT EXISTS(SELECT 1 FROM writing_handoff_events WHERE handoff_id=?1 AND action='sign_off')",
            [&id], |r| r.get(0),
        ).unwrap();
        assert!(!signed_event, "前置拦截不得落 sign_off 事件");
        let downstream: i64 = c.query_row(
            "SELECT COUNT(*) FROM role_work WHERE request_key IN (?1,?2)",
            [format!("writing:{id}:delivery"), format!("writing:{id}:publish")], |r| r.get(0),
        ).unwrap();
        assert_eq!(downstream, 0, "前置拦截不得建交付或发布单");
    }

    #[test]
    fn x_short_sent_revision_without_coo_rewrite_is_blocked_in_both_entries() {
        let mut c = db();
        save(&mut c, 1, "送校标题 r1", "写手初稿正文。");
        save(&mut c, 2, "送校标题 r2", "写手自行修改后的送校正文。");
        let submitted = submit(&mut c, "wh-gate-sent-r2", 2, "送校标题 r2", "写手自行修改后的送校正文。");
        let id = submitted["handoff"]["handoff_id"].as_str().unwrap().to_owned();
        proof(&mut c, &id, 2, vec![]).unwrap();
        let review_key = ("2026-12-15".to_owned(), "P-TEST-WH-01".to_owned(), "x".to_owned());

        let approve_err = crate::review::perform_approve_http_for_test(&c, &review_key, 2, "直接通过送校版", "哈基米").unwrap_err();
        assert_eq!(approve_err.0, StatusCode::CONFLICT);
        assert!(approve_err.1.contains("x_short_coo_rewrite_required"), "unexpected err: {}", approve_err.1);
        assert!(approve_err.1.contains("当前 rev2"), "unexpected err: {}", approve_err.1);

        let sign_err = apply_local(&mut c, &key(), Action::SignOff {
            actor: "哈基米".into(), handoff_id: id.clone(), expected_revision: 2, final_revision: 2,
            title: "送校标题 r2".into(), body: "写手自行修改后的送校正文。".into(),
            change_category: "wording".into(), basis: "试图原样签发".into(), signed_scope: "X 短帖".into(),
            audience: None, cover_text: None,
        }).unwrap_err();
        assert_eq!(sign_err.0, StatusCode::CONFLICT);
        assert!(sign_err.1.contains("x_short_coo_rewrite_required"), "unexpected err: {}", sign_err.1);
        let reviews: i64 = c.query_row(
            "SELECT COUNT(*) FROM draft_reviews WHERE day='2026-12-15' AND fact='P-TEST-WH-01' AND channel='x'",
            [], |r| r.get(0),
        ).unwrap();
        assert_eq!(reviews, 0, "两个入口都不得写入审定");
        let state: String = c.query_row(
            "SELECT state FROM writing_handoffs WHERE handoff_id=?1",
            [&id], |r| r.get(0),
        ).unwrap();
        assert_eq!(state, "proofed");
    }

    #[test]
    fn x_short_historical_approved_rev1_replay_remains_idempotent() {
        let mut c = db();
        save(&mut c, 1, "历史已审标题", "历史已审正文。");
        {
            let tx = c.transaction().unwrap();
            tx.execute(
                "INSERT INTO draft_reviews VALUES ('2026-12-15','P-TEST-WH-01','x',1,'approved','历史批准','2026-12-15T01:30:00Z')",
                [],
            ).unwrap();
            tx.commit().unwrap();
        }
        let review_key = ("2026-12-15".to_owned(), "P-TEST-WH-01".to_owned(), "x".to_owned());
        crate::review::perform_approve_http_for_test(&c, &review_key, 1, "历史重放", "哈基米")
            .expect("已 approved 的历史 rev1 重放必须幂等成功");
        let reviews: i64 = c.query_row(
            "SELECT COUNT(*) FROM draft_reviews WHERE day='2026-12-15' AND fact='P-TEST-WH-01' AND channel='x' AND rev=1",
            [], |r| r.get(0),
        ).unwrap();
        assert_eq!(reviews, 1, "幂等重放不得新增第二行");
    }

    #[test]
    fn x_short_rev1_request_changes_and_fact_check_are_not_blocked() {
        let mut c = db();
        save(&mut c, 1, "非签发动作标题", "需要退回并补事实校对。");
        let review_key = ("2026-12-15".to_owned(), "P-TEST-WH-01".to_owned(), "x".to_owned());
        {
            let tx = c.transaction().unwrap();
            crate::review::perform_for_test(&tx, &review_key, 1, "changes_requested", "请补证据", "哈基米")
                .expect("rev1 退回修改不得受签发硬闸影响");
            crate::review::perform_fact_check_for_test(&tx, &review_key, 1, "价格已与官方页一致", "校对")
                .expect("rev1 事实校对登记不得受签发硬闸影响");
            tx.commit().unwrap();
        }
        let decision: String = c.query_row(
            "SELECT decision FROM draft_reviews WHERE day='2026-12-15' AND fact='P-TEST-WH-01' AND channel='x' AND rev=1",
            [], |r| r.get(0),
        ).unwrap();
        assert_eq!(decision, "changes_requested");
        let fact_checks: i64 = c.query_row(
            "SELECT COUNT(*) FROM draft_fact_checks WHERE day='2026-12-15' AND fact='P-TEST-WH-01' AND channel='x' AND rev=1",
            [], |r| r.get(0),
        ).unwrap();
        assert_eq!(fact_checks, 1);
    }

    fn seed_channel_rev1(c: &mut Connection, channel: &str, title: &str, body: &str) {
        let tx = c.transaction().unwrap();
        tx.execute(
            "INSERT OR IGNORE INTO drafts(day,fact,channel,owner,fact_snapshot) VALUES ('2026-12-15','P-TEST-WH-01',?1,'写手','{}')",
            [channel],
        ).unwrap();
        tx.execute(
            "INSERT INTO draft_versions(day,fact,channel,rev,title,body,saved_at) VALUES ('2026-12-15','P-TEST-WH-01',?1,1,?2,?3,'2026-12-15T01:00:00Z')",
            params![channel, title, body],
        ).unwrap();
        tx.execute(
            "INSERT OR IGNORE INTO plan_item_links(plan_item_id,plan_item_version,business_day,fact,channel,revision,linked_at)
             VALUES ('PLAN-WH-01',1,'2026-12-15','P-TEST-WH-01',?1,1,'2026-12-15T01:00:00Z')",
            [channel],
        ).unwrap();
        tx.commit().unwrap();
    }

    #[test]
    fn non_x_channel_rev1_approve_and_sign_off_remain_allowed() {
        let thread_body = json!({"segments":[
            {"body":"第一段正文","media_ids":[]},
            {"body":"第二段正文","media_ids":[]}
        ]}).to_string();
        for (channel, title, body) in [
            ("x_article", "长文实测标题", "长文正文内容详细完整。".to_owned()),
            ("web", "网站稿标题", "网站稿正文内容。".to_owned()),
            (crate::x_thread::CHANNEL, "串帖标题", thread_body),
        ] {
            let mut c = db();
            seed_channel_rev1(&mut c, channel, title, &body);
            let review_key = ("2026-12-15".to_owned(), "P-TEST-WH-01".to_owned(), channel.to_owned());
            crate::review::perform_approve_http_for_test(&c, &review_key, 1, "渠道原规则通过", "哈基米")
                .unwrap_or_else(|err| panic!("{channel} rev1 approve 不得被 X 短帖硬闸拦截: {}", err.1));

            let channel_key = Key { day: "2026-12-15".into(), fact: "P-TEST-WH-01".into(), channel: channel.into() };
            let submitted = apply_local(&mut c, &channel_key, Action::SubmitForReview {
                actor: "写手".into(), request_key: format!("wh-{channel}-rev1"), revision: 1,
                title: title.into(), body: body.clone(), source_task: 7001,
                layout: None, media_ids: vec![], material_refs: vec!["P-TEST-WH-01".into()],
            }).unwrap_or_else(|err| panic!("{channel} submit 不得被拦截: {}", err.1));
            let id = submitted["handoff"]["handoff_id"].as_str().unwrap().to_owned();
            apply_local(&mut c, &channel_key, Action::RecordProof {
                actor: "校对".into(), handoff_id: id.clone(), expected_revision: 1,
                hard_errors: vec![], fact_bottom_lines: vec!["事实已核".into()], scope: "全文".into(),
                checked_media: vec![], evidence_refs: vec!["官方页".into()], actual_result: None,
                reason: None, repair_notification_only: false,
            }).unwrap_or_else(|err| panic!("{channel} proof 不得被拦截: {}", err.1));
            let signed = apply_local(&mut c, &channel_key, Action::SignOff {
                actor: "哈基米".into(), handoff_id: id, expected_revision: 1, final_revision: 1,
                title: title.into(), body, change_category: "wording".into(),
                basis: "依据校对记录终审签发".into(), signed_scope: channel.into(),
                audience: None, cover_text: None,
            }).unwrap_or_else(|err| panic!("{channel} rev1 sign_off 不得被 X 短帖硬闸拦截: {}", err.1));
            assert_eq!(signed["handoff"]["state"], "registered");
            if channel == "web" {
                let delivery_kind: String = c.query_row(
                    "SELECT kind FROM role_work WHERE request_key LIKE 'writing:%:delivery' AND fact='P-TEST-WH-01'",
                    [], |r| r.get(0),
                ).unwrap();
                assert_eq!(delivery_kind, "web", "web 渠道不得再退化成 short");
                let (publish_kind, publish_assignee, publish_recipient, publish_state): (String, String, String, String) = c.query_row(
                    "SELECT kind,assignee,recipient,state FROM role_work WHERE request_key LIKE 'writing:%:publish' AND fact='P-TEST-WH-01'",
                    [], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
                ).unwrap();
                assert_eq!((publish_kind.as_str(), publish_assignee.as_str(), publish_recipient.as_str(), publish_state.as_str()),
                    ("website_publish", "写手", "CEO", "assigned"), "web 发布后必须给写手留可办理的官网发布单");
                let publish_id: i64 = c.query_row(
                    "SELECT id FROM role_work WHERE request_key LIKE 'writing:%:publish' AND fact='P-TEST-WH-01'",
                    [], |r| r.get(0),
                ).unwrap();
                let (source, status, linked): (String, String, Option<i64>) = c.query_row(
                    "SELECT source_kind,status,role_work_id FROM website_publications WHERE source_fact='P-TEST-WH-01' AND source_channel='web'",
                    [], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
                ).unwrap();
                assert_eq!((source.as_str(), status.as_str(), linked), ("web_original", "pending_sync", Some(publish_id)));
                let sync_events: i64 = c.query_row(
                    "SELECT COUNT(*) FROM workbench_events WHERE event_type='website.sync_required'",
                    [], |r| r.get(0),
                ).unwrap();
                assert_eq!(sync_events, 1);
            }
        }
    }

    #[test]
    fn x_article_sign_off_auto_completes_post_signoff_handoff() {
        let mut c = db();
        let art_key = Key { day: "2026-12-15".into(), fact: "P-TEST-WH-01".into(), channel: "x_article".into() };
        {
            let tx = c.transaction().unwrap();
            tx.execute("INSERT OR IGNORE INTO drafts(day,fact,channel,owner,fact_snapshot) VALUES ('2026-12-15','P-TEST-WH-01','x_article','写手','{}')", []).unwrap();
            tx.execute("INSERT INTO draft_versions(day,fact,channel,rev,title,body,saved_at) VALUES ('2026-12-15','P-TEST-WH-01','x_article',1,'长文实测标题','长文正文内容详细完整。','2026-12-15T01:00:00Z')", []).unwrap();
            creative_plan::bind_draft(&tx, "2026-12-15", "P-TEST-WH-01", "x_article", 1, "PLAN-WH-01", 1).unwrap();
            tx.commit().unwrap();
        }
        let submitted = apply_local(&mut c, &art_key, Action::SubmitForReview {
            actor: "写手".into(),
            request_key: "wh-art-01".into(),
            revision: 1,
            title: "长文实测标题".into(),
            body: "长文正文内容详细完整。".into(),
            source_task: 7002,
            layout: None,
            media_ids: vec![],
            material_refs: vec!["P-TEST-WH-01".into()],
        }).unwrap();
        let id = submitted["handoff"]["handoff_id"].as_str().unwrap().to_owned();
        apply_local(&mut c, &art_key, Action::RecordProof {
            actor: "校对".into(),
            handoff_id: id.clone(),
            expected_revision: 1,
            hard_errors: vec![],
            fact_bottom_lines: vec!["事实已核".into()],
            scope: "全文".into(),
            checked_media: vec![],
            evidence_refs: vec!["官方页".into()],
            actual_result: None,
            reason: None,
            repair_notification_only: false,
        }).unwrap();
        let signed = apply_local(&mut c, &art_key, Action::SignOff {
            actor: "哈基米".into(),
            handoff_id: id.clone(),
            expected_revision: 1,
            final_revision: 1,
            title: "长文实测标题".into(),
            body: "长文正文内容详细完整。".into(),
            change_category: "wording".into(),
            basis: "依据校对记录终审签发".into(),
            signed_scope: "X 长文".into(),
            audience: None,
            cover_text: None,
        }).unwrap();
        assert_eq!(signed["handoff"]["state"], "registered");
        assert_eq!(signed["chain"]["state"], "formal_handoff");
        let reg_body: String = c.query_row(
            "SELECT body FROM writing_handoff_events WHERE handoff_id=?1 AND action='ceo_register'",
            [&id],
            |r| r.get(0),
        ).unwrap();
        let parsed: Value = serde_json::from_str(&reg_body).unwrap();
        assert_eq!(parsed["target_platform"], "X");
        assert_eq!(parsed["auto_handoff"], true);
    }

    #[test]
    fn direct_draft_review_approve_auto_bridges_formal_handoff() {
        let mut c = db();
        save(&mut c, 1, "直接批准测试标题", "直接批准测试正文内容。");
        save(&mut c, 2, "直接批准测试标题", "终审重写后的直接批准正文。");
        let review_key = ("2026-12-15".to_owned(), "P-TEST-WH-01".to_owned(), "x".to_owned());
        crate::review::perform_approve_http_for_test(&c, &review_key, 2, "哈基米直接批准", "哈基米").unwrap();

        let (handoff_id, state, final_rev): (String, String, i64) = c
            .query_row(
                "SELECT handoff_id, state, final_revision FROM writing_handoffs                  WHERE day='2026-12-15' AND fact='P-TEST-WH-01' AND channel='x'",
                [],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .unwrap();
        assert_eq!(state, "registered");
        assert_eq!(final_rev, 2);

        let chain_state: String = c
            .query_row(
                "SELECT state FROM writing_handoff_chains WHERE chain_id=?1",
                [chain_id_for(&handoff_id)],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(chain_state, "formal_handoff");

        let pub_task = task_id(&c, &handoff_id, "publisher_claim");
        let (pub_assignee, pub_state): (String, String) = c
            .query_row(
                "SELECT assignee, state FROM role_work WHERE id=?1",
                [pub_task],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .unwrap();
        assert_eq!(pub_assignee, "CEO");
        assert_eq!(pub_state, "claimed");

        // Re-approving same revision is strictly idempotent (no duplicate handoffs)
        crate::review::perform_approve_http_for_test(&c, &review_key, 2, "哈基米重复点通过", "哈基米").unwrap();
        let count: i64 = c
            .query_row(
                "SELECT COUNT(*) FROM writing_handoffs WHERE day='2026-12-15' AND fact='P-TEST-WH-01' AND channel='x'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(count, 1);
    }

    #[test]
    fn direct_draft_review_approve_advances_existing_submitted_handoff() {
        let mut c = db();
        save(&mut c, 1, "测试标题", "测试正文内容。");
        let submitted = submit(&mut c, "wh-bridge-existing-01", 1, "测试标题", "测试正文内容。");
        let id = submitted["handoff"]["handoff_id"].as_str().unwrap().to_owned();
        save(&mut c, 2, "测试标题", "终审重写后的已送校正正文。");

        let review_key = ("2026-12-15".to_owned(), "P-TEST-WH-01".to_owned(), "x".to_owned());
        crate::review::perform_approve_http_for_test(&c, &review_key, 2, "直接批准已送校稿", "哈基米").unwrap();

        let (state, final_rev): (String, i64) = c
            .query_row(
                "SELECT state, final_revision FROM writing_handoffs WHERE handoff_id=?1",
                [&id],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .unwrap();
        assert_eq!(state, "registered");
        assert_eq!(final_rev, 2);
        let pub_task = task_id(&c, &id, "publisher_claim");
        let pub_state: String = c
            .query_row("SELECT state FROM role_work WHERE id=?1", [pub_task], |r| r.get(0))
            .unwrap();
        assert_eq!(pub_state, "claimed");
    }

    #[test]
    fn social_card_chain_signoff_approves_copy_and_dispatches_designer_without_publish() {
        let mut c = db();
        {
            let tx = c.transaction().unwrap();
            tx.execute("INSERT OR IGNORE INTO plan_items(plan_item_id,business_day,request_key,created_at,created_by,current_version) VALUES ('PLAN-SOCIAL-01','2026-12-15','social-wh-01','2026-12-15T00:00:00Z','哈基米',1)", []).unwrap();
            tx.execute("INSERT OR IGNORE INTO plan_item_versions(plan_item_id,version,event,snapshot,actor,reason,changed_at) VALUES ('PLAN-SOCIAL-01',1,'create',?1,'哈基米','图文试点','2026-12-15T00:00:00Z')", [r#"{"request_key":"social-wh-01","title":"小红书图文试点","materials":["P-TEST-WH-01"],"carrier":"小红书图文"}"#]).unwrap();
            tx.commit().unwrap();
        }
        let key = Key { day: "2026-12-15".into(), fact: "P-TEST-WH-01".into(), channel: crate::social_cards::CHANNEL.into() };
        let save_social = |c: &mut Connection, rev: i64, title: &str, body: &str| {
            let tx = c.transaction().unwrap();
            tx.execute("INSERT OR IGNORE INTO drafts(day,fact,channel,owner,fact_snapshot) VALUES ('2026-12-15','P-TEST-WH-01','social_card','图文写手','{}')", []).unwrap();
            tx.execute("INSERT INTO draft_versions(day,fact,channel,rev,title,body,saved_at) VALUES ('2026-12-15','P-TEST-WH-01','social_card',?1,?2,?3,'2026-12-15T01:00:00Z') ON CONFLICT(day,fact,channel,rev) DO UPDATE SET title=excluded.title,body=excluded.body", params![rev,title,body]).unwrap();
            creative_plan::bind_draft(&tx,"2026-12-15","P-TEST-WH-01","social_card",rev,"PLAN-SOCIAL-01",1).unwrap();
            crate::social_cards::sync_draft_copy(
                &tx,
                "2026-12-15",
                "P-TEST-WH-01",
                title,
                body,
                Some(&json!(["#AI工具"])),
                Some(&json!([{"page":1,"heading":"SOUL.md 实测"}])),
            ).unwrap();
            tx.commit().unwrap();
        };
        save_social(&mut c, 1, "开源工具省下月费", "SOUL.md 与 Qwen-Image-3.5 实测，单张 $0.012。");
        let submitted = apply_local(&mut c, &key, Action::SubmitForReview {
            actor: "写手".into(),
            request_key: "social-wh-submit-01".into(),
            revision: 1,
            title: "开源工具省下月费".into(),
            body: "SOUL.md 与 Qwen-Image-3.5 实测，单张 $0.012。".into(),
            source_task: 7601,
            layout: None,
            media_ids: vec![],
            material_refs: vec!["P-TEST-WH-01".into()],
        }).unwrap();
        let id = submitted["handoff"]["handoff_id"].as_str().unwrap().to_owned();
        let status: String = c.query_row("SELECT status FROM social_card_packs WHERE day='2026-12-15' AND source_fact='P-TEST-WH-01'", [], |r| r.get(0)).unwrap();
        assert_eq!(status, "in_review");
        apply_local(&mut c, &key, Action::RecordProof {
            actor: "校对".into(),
            handoff_id: id.clone(),
            expected_revision: 1,
            hard_errors: vec![],
            fact_bottom_lines: vec!["价格以官方页为准".into()],
            scope: "标题、正文、标签与卡片文案".into(),
            checked_media: vec![],
            evidence_refs: vec!["官方仓库快照".into()],
            actual_result: None,
            reason: None,
            repair_notification_only: false,
        }).unwrap();
        let status: String = c.query_row("SELECT status FROM social_card_packs WHERE day='2026-12-15' AND source_fact='P-TEST-WH-01'", [], |r| r.get(0)).unwrap();
        assert_eq!(status, "proofed");
        save_social(&mut c, 2, "开源工具省下月费", "SOUL.md、MEMORY.md 与 FLUX 3 实测，仓库 1.55 万星。");
        let signed = apply_local(&mut c, &key, Action::SignOff {
            actor: "哈基米".into(),
            handoff_id: id.clone(),
            expected_revision: 1,
            final_revision: 2,
            title: "开源工具省下月费".into(),
            body: "SOUL.md、MEMORY.md 与 FLUX 3 实测，仓库 1.55 万星。".into(),
            change_category: "wording".into(),
            basis: "依据校对两栏终审签发".into(),
            signed_scope: "图文标题、正文、标签与卡片文案".into(),
            audience: None,
            cover_text: None,
        }).unwrap();
        assert_eq!(signed["handoff"]["state"], "signed");
        let approved: bool = c.query_row(
            "SELECT EXISTS(SELECT 1 FROM draft_reviews WHERE day='2026-12-15' AND fact='P-TEST-WH-01' AND channel='social_card' AND rev=2 AND decision='approved')",
            [], |r| r.get(0),
        ).unwrap();
        assert!(approved);
        let design: (i64, String, String, String) = c.query_row(
            "SELECT id,kind,assignee,state FROM role_work WHERE request_key=?1",
            [format!("writing:{id}:social-card-design")],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
        ).unwrap();
        assert_eq!(design.1, "image");
        assert_eq!(design.2, "平面设计师");
        assert_eq!(design.3, "assigned");
        let publish_tasks: i64 = c.query_row(
            "SELECT COUNT(*) FROM role_work WHERE day='2026-12-15' AND fact='P-TEST-WH-01' AND kind='publish'",
            [], |r| r.get(0),
        ).unwrap();
        assert_eq!(publish_tasks, 0);
        let status: String = c.query_row("SELECT status FROM social_card_packs WHERE day='2026-12-15' AND source_fact='P-TEST-WH-01'", [], |r| r.get(0)).unwrap();
        assert_eq!(status, "approved");
        let (recipient, body): (String, String) = c.query_row(
            "SELECT recipient,body FROM workbench_events WHERE event_type='writing.approved' AND entity_id=?1",
            [&id], |r| Ok((r.get(0)?, r.get(1)?)),
        ).unwrap();
        assert_eq!(recipient, "平面设计师");
        let event_body: Value = serde_json::from_str(&body).unwrap();
        assert_eq!(event_body["task_id"].as_i64(), Some(design.0));
    }
}
