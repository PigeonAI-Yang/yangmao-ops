use crate::{external_task_results, morning_round, morning_w1, ApiResult, App};
use anyhow::{ensure, Context, Result};
use axum::{
    extract::{Path as Route, State},
    http::{header, HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    Json,
};
use chrono::{DateTime, Utc};
use rusqlite::{Connection, OptionalExtension};
use serde_json::{json, Map, Value};
use std::{
    collections::BTreeMap,
    fs,
    path::{Path, PathBuf},
    sync::Arc,
};

fn bj_now() -> DateTime<Utc> { Utc::now() }

fn parse_time(value: Option<&str>) -> Option<DateTime<Utc>> {
    let value = value?;
    DateTime::parse_from_rfc3339(value)
        .or_else(|_| DateTime::parse_from_str(value, "%Y-%m-%dT%H:%M:%S%z"))
        .ok()
        .map(|t| t.with_timezone(&Utc))
}

fn time_of(v: &Value, key: &str) -> Option<DateTime<Utc>> {
    parse_time(v[key].as_str())
}

fn latest_time(values: impl IntoIterator<Item = Option<DateTime<Utc>>>) -> Option<DateTime<Utc>> {
    values.into_iter().flatten().max()
}

fn opening(day: &str, hour: u32, minute: u32) -> Option<DateTime<Utc>> {
    DateTime::parse_from_rfc3339(&format!("{day}T{hour:02}:{minute:02}:00+08:00"))
        .ok()
        .map(|t| t.with_timezone(&Utc))
}

fn before_opening(day: &str, hour: u32, minute: u32) -> bool {
    opening(day, hour, minute).is_some_and(|at| bj_now() < at)
}

fn status_label(status: &str) -> &'static str {
    match status {
        "healthy" => "健康",
        "partial" => "部分",
        "running" => "进行中",
        "access_stop" => "访问停点",
        "failed" => "失败",
        "blocked" => "受阻",
        "scheduled" => "待开班",
        "not_open" => "未开班",
        "missing" => "缺回执",
        _ => "待核",
    }
}

fn finish_lane(mut lane: Map<String, Value>) -> Value {
    let status = lane.get("status").and_then(Value::as_str).unwrap_or("missing").to_owned();
    lane.insert("status_label".into(), json!(status_label(&status)));
    lane.insert("access_stop".into(), json!(status == "access_stop"));
    Value::Object(lane)
}

fn base_lane(id: &str, label: &str, group: &str, kind: &str, owner: &str, expected_url: Option<&str>) -> Map<String, Value> {
    let mut lane = Map::new();
    lane.insert("id".into(), json!(id));
    lane.insert("label".into(), json!(label));
    lane.insert("group".into(), json!(group));
    lane.insert("kind".into(), json!(kind));
    lane.insert("owner".into(), json!(owner));
    lane.insert("expected_url".into(), expected_url.map_or(Value::Null, |v| json!(v)));
    lane.insert("items".into(), Value::Null);
    lane.insert("bodies".into(), Value::Null);
    lane.insert("updated_at".into(), Value::Null);
    lane.insert("started_at".into(), Value::Null);
    lane.insert("finished_at".into(), Value::Null);
    lane.insert("reason".into(), Value::Null);
    lane.insert("detail".into(), Value::Null);
    lane.insert("receipt".into(), Value::Null);
    lane.insert("control_href".into(), Value::Null);
    lane.insert("control_label".into(), Value::Null);
    lane.insert("action_available".into(), json!(false));
    lane.insert("source".into(), json!({}));
    lane
}

fn accessish(text: &str) -> bool {
    let lower = text.to_ascii_lowercase();
    [
        "401", "403", "409", "login", "auth", "forbidden", "captcha", "rate_limit",
        "rate-limited", "cloudflare", "access_stop", "protected_stop", "account_or_page_unconfirmed",
    ]
    .iter()
    .any(|needle| lower.contains(needle))
}

fn lane_times(lane: &mut Map<String, Value>, times: impl IntoIterator<Item = Option<DateTime<Utc>>>) {
    if let Some(at) = latest_time(times) {
        lane.insert("updated_at".into(), json!(at.to_rfc3339()));
    }
}

fn artifact_href(day: &str, kind: &str) -> String {
    format!("/api/days/{day}/morning-overview-artifact/{kind}")
}

fn x_control(day: &str) -> String {
    format!("/?view=task-admin&date={day}#ta-task-x_list_intake")
}

fn merge_reason(parts: impl IntoIterator<Item = Option<String>>) -> Value {
    let parts: Vec<String> = parts.into_iter().flatten().filter(|s| !s.trim().is_empty()).collect();
    if parts.is_empty() { Value::Null } else { json!(parts.join("；")) }
}

fn x_label(id: &str) -> String {
    match id {
        "2082851520417255750" => "X · AI 前沿".into(),
        "2082167563086151821" => "X · AI 薅羊毛博主".into(),
        "2083262800521224237" => "X · AI 测评榜".into(),
        "2082177169078251627" => "X · AI 博主".into(),
        "2082167416352579643" => "X · 赚钱信息差博主".into(),
        "2102660574173606223" => "X · AI 应用".into(),
        _ => {
            let tail: String = id.chars().rev().take(6).collect::<String>().chars().rev().collect();
            format!("X 名单 …{tail}")
        }
    }
}

fn x_lanes(app: &App, day: &str) -> Result<Vec<Value>> {
    let intake = morning_round::x_lists::intake_snapshot(app, day)?;
    let handoff = morning_round::x_lists::handoff_snapshot(app, day)?;
    let handoff_rows: BTreeMap<String, Value> = handoff["lists"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|row| Some((row["list_id"].as_str()?.to_owned(), row.clone())))
        .collect();
    let lane_hold = intake["lane_hold"].clone();
    let hold_reason = lane_hold["reason"].as_str().unwrap_or("");
    let mut lanes = Vec::new();
    for row in intake["lists"].as_array().into_iter().flatten() {
        let id = row["list_id"].as_str().context("X 名单缺少 list_id")?;
        let hand = handoff_rows.get(id).cloned().unwrap_or_else(|| json!({}));
        let job = row["job"].clone();
        let receipt = job["receipt"].clone();
        let job_state = job["state"].as_str().unwrap_or("");
        let receipt_stop = [receipt["stop"].as_str(), receipt["reason"].as_str(), receipt["detail"].as_str()]
            .into_iter()
            .flatten()
            .collect::<Vec<_>>()
            .join(" ");
        let original_hold = hand["original_shift_hold"].clone();
        let access = !original_hold.is_null()
            || accessish(&receipt_stop)
            || (!job_state.is_empty() && !matches!(job_state, "received") && !hold_reason.is_empty() && accessish(hold_reason));
        let hand_state = hand["state"].as_str().unwrap_or("");
        let items = receipt["window_count"].as_u64().or_else(|| hand["window_count"].as_u64());
        let mut lane = base_lane(
            id,
            &x_label(id),
            "x",
            "x",
            row["execution_owner"].as_str().unwrap_or("legacy"),
            row["url"].as_str(),
        );
        lane.insert("items".into(), items.map_or(Value::Null, |n| json!(n)));
        lane.insert("control_href".into(), json!(x_control(day)));
        lane.insert("control_label".into(), json!("打开派单与补缺"));
        lane.insert(
            "source".into(),
            json!({
                "job_state": job_state,
                "job_id": job["id"],
                "attempt": job["attempt"],
                "handoff_state": hand_state,
                "channel_enabled": intake["channel_enabled"],
                "lane_hold": lane_hold,
                "continuation_eligible": job["continuation_eligible"],
                "continuation_kind": job["continuation_kind"],
            }),
        );
        if let Some(original) = hand["originals"].as_array().and_then(|rows| {
            rows.iter().rev().find(|original| original["receipt"].as_str().is_some())
                .or_else(|| rows.iter().rev().find(|original| original["file"].as_str().is_some()))
        }) {
            lane.insert("receipt".into(), original["receipt"].clone());
        }
        let status = if access {
            "access_stop"
        } else {
            match job_state {
                "received" if receipt["boundary_reached"] == true => "healthy",
                "received" => "partial",
                "claimed" | "capturing" => "running",
                "queued" => {
                    if time_of(&job, "due_at").is_some_and(|due| due > bj_now()) { "scheduled" } else { "running" }
                }
                "failed" | "undelivered" => "failed",
                "" => match hand_state {
                    "boundary_reached" => "healthy",
                    "partial" | "source_unconfirmed" => "partial",
                    "original_shift_held" => "access_stop",
                    _ => {
                        if row["reservation"].is_object() || before_opening(day, 3, 30) { "scheduled" } else { "missing" }
                    }
                },
                _ => "missing",
            }
        };
        lane.insert("status".into(), json!(status));
        let action = job["continuation_eligible"] == true || status == "missing" || status == "failed";
        lane.insert("action_available".into(), json!(action));
        lane.insert("reason".into(), merge_reason([
            receipt["reason"].as_str().map(str::to_owned),
            receipt["stop"].as_str().filter(|s| *s != "boundary_reached").map(str::to_owned),
            original_hold["reason"].as_str().map(str::to_owned),
            (status == "missing").then(|| "本班没有授单或已核原件".to_owned()),
            (!hold_reason.is_empty() && status != "healthy").then(|| format!("车道持有：{hold_reason}")),
        ]));
        let started = time_of(&job, "claimed_at");
        let finished = time_of(&job, "finished_at").or_else(|| time_of(&receipt, "received_at"));
        if let Some(at) = started { lane.insert("started_at".into(), json!(at.to_rfc3339())); }
        if let Some(at) = finished { lane.insert("finished_at".into(), json!(at.to_rfc3339())); }
        let original_time = hand["originals"].as_array().into_iter().flatten()
            .filter_map(|original| time_of(original, "observed_at"))
            .max();
        lane_times(&mut lane, [finished, started, original_time]);
        lanes.push(finish_lane(lane));
    }
    Ok(lanes)
}

fn read_json_file(path: &Path, cap: u64) -> Option<Value> {
    let meta = path.metadata().ok()?;
    if !meta.is_file() || meta.len() > cap { return None; }
    serde_json::from_slice(&fs::read(path).ok()?).ok()
}

fn file_text(path: &Path, cap: u64) -> Option<String> {
    let meta = path.metadata().ok()?;
    if !meta.is_file() || meta.len() > cap { return None; }
    String::from_utf8(fs::read(path).ok()?).ok()
}

fn legacy_forum_scan(docs: &Path, day: &str, source: &str) -> Option<Value> {
    let root = docs.join("runs").join(day).join("first-pass/morning");
    if source == "linux-do-welfare" {
        return read_json_file(&root.join("linux-do-scan.json"), 4 * 1024 * 1024);
    }
    if source.starts_with("v2ex-") {
        let scan = read_json_file(&root.join("v2ex-scan.json"), 4 * 1024 * 1024)?;
        if let Some(rows) = scan["sources"].as_array() {
            return rows.iter().find(|row| row["source"] == source).cloned();
        }
        return scan["nodes"].get(source).cloned().map(|mut row| {
            row["source"] = json!(source);
            if row["observed_at"].is_null() && !scan["observed_at"].is_null() {
                row["observed_at"] = scan["observed_at"].clone();
            }
            row
        });
    }
    None
}

fn legacy_reddit_scan(docs: &Path, day: &str, source: &str) -> Option<Value> {
    let scan = read_json_file(
        &docs.join("runs").join(day).join("first-pass/morning/w2-checks.json"),
        4 * 1024 * 1024,
    )?;
    if let Some(rows) = scan["reddit"]["communities"].as_array() {
        return rows.iter().find(|row| row["community"] == source).cloned();
    }
    scan.get(&format!("reddit-{source}")).cloned()
}

fn legacy_status(scan: &Value) -> (&'static str, Option<String>) {
    let outcome = scan["outcome"].as_str().or_else(|| scan["status"].as_str()).unwrap_or("");
    let reason = scan["reason"].as_str()
        .or_else(|| scan["error"].as_str())
        .or_else(|| scan["scope"].as_str())
        .map(str::to_owned);
    let status = match outcome {
        "read" | "healthy" | "sampled" | "success" => "healthy",
        "partial" | "partial_read" => "partial",
        "blocked" | "error" | "failed" => {
            if reason.as_deref().is_some_and(accessish) { "access_stop" } else { "blocked" }
        }
        _ => "missing",
    };
    (status, reason)
}

fn managed_lane(
    day: &str,
    source: (&str, &str, &str),
    stage: Option<&Value>,
    job: Option<&Value>,
    legacy: Option<Value>,
    release_state: &str,
) -> Value {
    let (id, kind, url) = source;
    let label = match id {
        "linux-do-welfare" => "Linux DO 羊毛",
        "v2ex-deals" => "V2EX 交易",
        "v2ex-coupon-hunting" => "V2EX 薅羊毛",
        "v2ex-gemini" => "V2EX Gemini",
        "v2ex-create" => "V2EX 创意",
        "LocalLLaMA" => "Reddit LocalLLaMA",
        "ClaudeAI" => "Reddit ClaudeAI",
        "cursor" => "Reddit Cursor",
        "GoogleGeminiAI" => "Reddit Gemini",
        _ => id,
    };
    let mut lane = base_lane(id, label, if kind == "reddit" { "reddit" } else { "forum" }, kind, "workbench", Some(url));
    lane.insert("control_href".into(), json!(format!("/api/days/{day}/morning-round")));
    lane.insert("control_label".into(), json!("打开整班回执"));
    let managed = stage.is_some_and(|s| s["mode"].as_str() == Some("managed_chrome")) || job.is_some();
    if managed {
        lane.insert("owner".into(), json!("workbench"));
    } else if release_state == "legacy_owner" {
        lane.insert("owner".into(), json!("legacy"));
    }
    let stage_state = stage.map(|s| s["state"].as_str().unwrap_or("")).unwrap_or("");
    let job_state = job.map(|j| j["state"].as_str().unwrap_or("")).unwrap_or("");
    let mut status = match (stage_state, job_state) {
        ("access_stop", _) => "access_stop",
        ("sampled" | "local_evidence", _) => "healthy",
        ("partial", _) => "partial",
        ("not_read" | "interrupted", _) => "failed",
        ("in_flight" | "receiving", _) => "running",
        ("not_run", "queued") => {
            if job.and_then(|j| time_of(j, "due_at")).is_some_and(|due| due > bj_now()) { "scheduled" } else { "running" }
        }
        ("not_run", "claimed" | "capturing") => "running",
        ("not_run", "failed" | "undelivered") => "failed",
        ("", "queued") => {
            if job.and_then(|j| time_of(j, "due_at")).is_some_and(|due| due > bj_now()) { "scheduled" } else { "running" }
        }
        ("", "claimed" | "capturing") => "running",
        ("", "failed" | "undelivered") => "failed",
        ("", "received") => "partial",
        _ => "",
    };
    let mut reason = stage.and_then(|s| s["reason"].as_str()).map(str::to_owned);
    if !managed && matches!(status, "" | "missing") {
        if let Some(scan) = legacy.as_ref() {
            let (legacy_state, legacy_reason) = legacy_status(scan);
            status = legacy_state;
            reason = legacy_reason.or(reason);
            lane.insert("owner".into(), json!("legacy"));
        }
    }
    if status.is_empty() {
        status = if before_opening(day, 7, 30) {
            "scheduled"
        } else if release_state == "authority_error" {
            "blocked"
        } else {
            "missing"
        };
    }
    if release_state == "authority_error" && matches!(status, "missing" | "not_open") {
        status = "blocked";
    }
    let stage_items = stage.and_then(|s| {
        s["listed"].as_u64()
            .or_else(|| s["coverage"]["listed"].as_u64())
            .or_else(|| s["window_topics"].as_u64())
            .or_else(|| s["window_stories"].as_u64())
            .or_else(|| s["coverage"]["selected"].as_u64())
            .or_else(|| s["selected"].as_u64())
    });
    let legacy_items = legacy.as_ref().and_then(|scan| {
        scan["listed"].as_u64().or_else(|| scan["topics"].as_u64()).or_else(|| scan["count"].as_u64())
    });
    let stage_bodies = stage.and_then(|s| {
        s["bodies"].as_u64()
            .or_else(|| s["topic_bodies"].as_u64())
            .or_else(|| s["coverage"]["bodies"].as_u64())
    });
    let legacy_bodies = legacy.as_ref().and_then(|scan| scan["bodies"].as_u64());
    lane.insert("items".into(), stage_items.or(if managed { None } else { legacy_items }).map_or(Value::Null, |n| json!(n)));
    lane.insert("bodies".into(), stage_bodies.or(if managed { None } else { legacy_bodies }).map_or(Value::Null, |n| json!(n)));
    let receipt = stage.and_then(|s| s["receipt"].as_str()).map(str::to_owned).or_else(|| {
        if managed || legacy.is_none() { None } else {
            Some(artifact_href(day, if kind == "reddit" { "reddit-w2" } else if id == "linux-do-welfare" { "linux-do-scan" } else { "v2ex-scan" }))
        }
    });
    lane.insert("receipt".into(), receipt.map_or(Value::Null, |v| json!(v)));
    if reason.is_none() && status != "healthy" {
        reason = stage.and_then(|s| {
            s["coverage"]["reason"].as_str()
                .or_else(|| s["detail"].as_str())
                .or_else(|| s["stop"].as_str())
        }).map(str::to_owned);
    }
    if reason.is_none() {
        reason = match status {
            "missing" => Some(if managed { "受管采集未开班或未交回".into() } else { "本班没有可核回执".into() }),
            "blocked" if release_state == "authority_error" => Some("论坛/W2 授权原件缺失或不一致".into()),
            "scheduled" => Some("未到 07:30 开班窗口".into()),
            "failed" if stage.and_then(|s| s["reason"].as_str()) == Some("managed_chrome_delivery_missing") => Some("受管 Chrome 领取后未交回".into()),
            _ => None,
        };
    }
    lane.insert("status".into(), json!(status));
    lane.insert("reason".into(), reason.map_or(Value::Null, |v| json!(v)));
    lane.insert("detail".into(), stage.and_then(|s| s["detail"].as_str()).map_or(Value::Null, |v| json!(v)));
    lane.insert("source".into(), json!({
        "stage_state": stage_state,
        "job_state": job_state,
        "job_id": job.map(|j| j["id"].clone()).unwrap_or(Value::Null),
        "managed_chrome": managed,
        "release_state": release_state,
        "legacy_outcome": legacy.as_ref().and_then(|scan| scan["outcome"].as_str().or_else(|| scan["status"].as_str())),
        "coverage_selected": stage.and_then(|s| s["coverage"]["selected"].as_u64()),
    }));
    lane.insert("action_available".into(), json!(matches!(status, "failed" | "missing" | "access_stop")));
    let started = stage.and_then(|s| time_of(s, "started_at")).or_else(|| job.and_then(|j| time_of(j, "claimed_at")));
    let finished = stage.and_then(|s| time_of(s, "finished_at")).or_else(|| job.and_then(|j| time_of(j, "finished_at")));
    if let Some(at) = started { lane.insert("started_at".into(), json!(at.to_rfc3339())); }
    if let Some(at) = finished { lane.insert("finished_at".into(), json!(at.to_rfc3339())); }
    lane_times(&mut lane, [
        finished,
        started,
        legacy.as_ref().and_then(|scan| time_of(scan, "observed_at").or_else(|| time_of(scan, "at"))),
    ]);
    finish_lane(lane)
}

fn w1_lane(c: &Connection, app: &App, day: &str) -> Result<Value> {
    let automatic = morning_w1::automatic_status(c, &app.docs, day)?;
    let auto_state = automatic["state"].as_str().unwrap_or("not_authorized");
    let mut total = 0u64;
    let mut settled = 0u64;
    let mut active = 0u64;
    let mut outcome_counts: BTreeMap<String, u64> = BTreeMap::new();
    {
        let mut stmt = c.prepare("SELECT state,result FROM w1_groups WHERE day=?1")?;
        let rows = stmt.query_map([day], |r| Ok((r.get::<_, String>(0)?, r.get::<_, Option<String>>(1)?)))?;
        for row in rows {
            let (state, result) = row?;
            total += 1;
            if state == "settled" { settled += 1; }
            if matches!(state.as_str(), "claimed" | "in_flight" | "released") { active += 1; }
            if let Some(result) = result.as_deref().and_then(|raw| serde_json::from_str::<Value>(raw).ok()) {
                if let Some(outcome) = result["outcome"].as_str() {
                    *outcome_counts.entry(outcome.to_owned()).or_default() += 1;
                }
            }
        }
    }
    let materials: u64 = c.query_row("SELECT count(*) FROM w1_materials WHERE day=?1", [day], |r| r.get::<_, i64>(0)).optional()?.unwrap_or(0).max(0) as u64;
    let read = outcome_counts.get("read").copied().unwrap_or(0);
    let partial = outcome_counts.get("partial").copied().unwrap_or(0);
    let not_read = outcome_counts.get("not_read").copied().unwrap_or(0);
    let protected_stop = outcome_counts.get("protected_stop").copied().unwrap_or(0);
    let access_stop_count = protected_stop
        + outcome_counts.get("denied").copied().unwrap_or(0)
        + outcome_counts.get("access_denied").copied().unwrap_or(0)
        + outcome_counts.get("challenge").copied().unwrap_or(0)
        + outcome_counts.get("rate_limit").copied().unwrap_or(0);
    let unread = not_read
        + outcome_counts.get("transport_failed").copied().unwrap_or(0)
        + outcome_counts.get("interrupted").copied().unwrap_or(0);
    let mut status = match auto_state {
        "scheduled" => "scheduled",
        "disabled" | "not_authorized" => "not_open",
        "missed_opening" => "failed",
        "authority_changed" | "authority_error" => "blocked",
        "accepted" => {
            if active > 0 || settled < total {
                "running"
            } else if access_stop_count > 0 {
                "access_stop"
            } else if partial > 0 || unread > 0 {
                "partial"
            } else {
                "healthy"
            }
        }
        _ => "missing",
    };
    if auto_state == "accepted" && total == 0 {
        status = if before_opening(day, 7, 30) { "scheduled" } else { "running" };
    }
    let owner = if auto_state == "not_authorized" { "legacy" } else { "workbench" };
    let mut lane = base_lane("W1", "W1 官方来源", "official", "official", owner, None);
    lane.insert("status".into(), json!(status));
    lane.insert("items".into(), json!(total));
    lane.insert("bodies".into(), json!(materials));
    lane.insert("receipt".into(), json!(format!("/api/days/{day}/morning-w1")));
    lane.insert("control_href".into(), json!("#w1-opening"));
    lane.insert("control_label".into(), json!("打开开班与补采"));
    lane.insert("action_available".into(), json!(automatic["catchup_available"] == true));
    lane.insert("reason".into(), merge_reason([
        automatic["reason"].as_str().map(str::to_owned),
        automatic["retry"]["last_error"].as_str().map(str::to_owned),
        ((partial > 0 || unread > 0)).then(|| format!("部分 {partial} 组，未读 {unread} 组")),
        (protected_stop > 0).then(|| format!("保护性停点 {protected_stop} 组")),
        ((access_stop_count - protected_stop) > 0).then(|| format!("访问或验证停点 {} 组", access_stop_count - protected_stop)),
        (auto_state == "not_authorized").then(|| "本班未授权工作台自动执行".into()),
        (auto_state == "disabled").then(|| "本班已由控制项关闭".into()),
    ]));
    lane.insert("source".into(), json!({
        "automatic_state": auto_state,
        "catchup_available": automatic["catchup_available"],
        "retry": automatic["retry"],
        "claimed_groups": automatic["claimed_groups"],
        "parked_groups": automatic["parked_groups"],
        "groups_total": total,
        "groups_settled": settled,
        "outcomes": outcome_counts,
        "materials": materials,
        "read_groups": read,
    }));
    let started = time_of(&automatic, "accepted_at");
    if let Some(at) = started { lane.insert("started_at".into(), json!(at.to_rfc3339())); }
    lane_times(&mut lane, [started, time_of(&automatic, "signed_at")]);
    Ok(finish_lane(lane))
}

fn scan_count(value: &Value) -> u64 {
    value.as_u64()
        .or_else(|| value.as_array().map(|rows| rows.len() as u64))
        .unwrap_or(0)
}

fn scan_failures(scan: &Value) -> u64 {
    scan["errors"].as_array().map_or(0, Vec::len) as u64
        + scan["failures"].as_array().map_or(0, Vec::len) as u64
}

fn hn_lane(docs: &Path, day: &str) -> Value {
    let scan = read_json_file(&docs.join("runs").join(day).join("first-pass/morning/hn-scan.json"), 4 * 1024 * 1024);
    let mut lane = base_lane("HN", "Hacker News 新帖", "other", "hn", "legacy", Some("https://news.ycombinator.com/newest"));
    lane.insert("control_href".into(), json!(format!("/api/task-admin/morning-original/{day}/report")));
    lane.insert("control_label".into(), json!("打开晨采总回执"));
    if let Some(scan) = scan {
        lane.insert("receipt".into(), json!(artifact_href(day, "hn-scan")));
        let front = scan_count(&scan["pages"]["front"]["rows"]);
        let show = scan_count(&scan["pages"]["show"]["rows"]);
        let errors = scan_failures(&scan);
        let status = if errors > 0 { "partial" } else if front + show > 0 { "healthy" } else { "partial" };
        lane.insert("status".into(), json!(status));
        lane.insert("items".into(), json!(front + show));
        lane.insert("bodies".into(), json!(0));
        lane.insert("reason".into(), if errors > 0 { json!(format!("{errors} 个页面读取异常")) } else { Value::Null });
        lane.insert("source".into(), json!({"legacy_outcome":"file_scan","errors":errors,"front_rows":front,"show_rows":show}));
        lane_times(&mut lane, [time_of(&scan, "observed_at")]);
    } else {
        lane.insert("status".into(), json!(if before_opening(day, 7, 30) { "scheduled" } else { "missing" }));
        lane.insert("reason".into(), json!("本班没有 HN 扫描原件"));
    }
    finish_lane(lane)
}

fn nodeseek_lane(docs: &Path, day: &str) -> Value {
    let root = docs.join("runs").join(day).join("first-pass/morning");
    let info = read_json_file(&root.join("nodeseek-info-scan.json"), 2 * 1024 * 1024);
    let carpool = read_json_file(&root.join("nodeseek-carpool-scan.json"), 2 * 1024 * 1024);
    let mut lane = base_lane("nodeseek", "NodeSeek 情报/拼车", "other", "nodeseek", "legacy", Some("https://www.nodeseek.com/"));
    let board_rows = |scan: Option<&Value>| scan.map_or(0, |v| {
        v["in_window_count"].as_u64()
            .or_else(|| v["in_window"].as_array().map(|rows| rows.len() as u64))
            .unwrap_or_else(|| scan_count(&v["rows"]))
    });
    let info_rows = board_rows(info.as_ref());
    let carpool_rows = board_rows(carpool.as_ref());
    let errors = info.as_ref().map_or(0, scan_failures) + carpool.as_ref().map_or(0, scan_failures);
    let present = info.is_some() as usize + carpool.is_some() as usize;
    let status = if present == 0 {
        if before_opening(day, 7, 30) { "scheduled" } else { "missing" }
    } else if present < 2 || errors > 0 {
        "partial"
    } else {
        "healthy"
    };
    lane.insert("status".into(), json!(status));
    lane.insert("items".into(), json!(info_rows + carpool_rows));
    lane.insert("bodies".into(), json!(0));
    let mut receipts=Vec::new();
    if info.is_some(){receipts.push(json!({"label":"情报原件","href":artifact_href(day,"nodeseek-info-scan")}));}
    if carpool.is_some(){receipts.push(json!({"label":"拼车原件","href":artifact_href(day,"nodeseek-carpool-scan")}));}
    lane.insert("receipt".into(), receipts.first().map(|row|row["href"].clone()).unwrap_or(Value::Null));
    lane.insert("extra_receipts".into(), json!(receipts));
    lane.insert("reason".into(), match status {
        "missing" => json!("本班没有 NodeSeek 扫描原件"),
        "partial" if present < 2 => json!("情报或拼车扫描缺一份"),
        "partial" => json!(format!("{errors} 个 NodeSeek 页面读取异常")),
        _ => Value::Null,
    });
    lane.insert("source".into(), json!({"info_rows":info_rows,"carpool_rows":carpool_rows,"files_present":present,"errors":errors}));
    lane_times(&mut lane, [
        info.as_ref().and_then(|v| time_of(v, "observed_at")),
        carpool.as_ref().and_then(|v| time_of(v, "observed_at")),
    ]);
    finish_lane(lane)
}

fn telegram_lane(docs: &Path, day: &str) -> Value {
    let path = docs.join("runs").join(day).join("tg-signals-morning.md");
    let text = file_text(&path, 1024 * 1024);
    let mut lane = base_lane("telegram", "TG 情报频道", "other", "telegram", "legacy", None);
    if let Some(text) = text {
        lane.insert("receipt".into(), json!(artifact_href(day, "telegram")));
        let items = text.lines().filter(|line| line.starts_with("- 20")).count() as u64;
        let observed = text.lines().find_map(|line| {
            line.strip_prefix("- 观测时刻：").and_then(|rest| rest.split('（').next()).and_then(|s| parse_time(Some(s.trim())))
        });
        lane.insert("status".into(), json!(if items > 0 { "healthy" } else { "partial" }));
        lane.insert("items".into(), json!(items));
        lane.insert("bodies".into(), json!(items));
        lane.insert("source".into(), json!({"legacy_outcome":"markdown_scan"}));
        if let Some(at) = observed { lane.insert("updated_at".into(), json!(at.to_rfc3339())); }
    } else {
        lane.insert("status".into(), json!(if before_opening(day, 7, 30) { "scheduled" } else { "missing" }));
        lane.insert("reason".into(), json!("本班没有 TG 情报扫描记录"));
    }
    finish_lane(lane)
}

fn github_lane(docs: &Path, day: &str, task: &str, label: &str) -> Value {
    let mut lane = base_lane(task, label, "github", "github", "legacy", Some("https://github.com/"));
    lane.insert("control_href".into(), json!(format!("/?view=task-admin#ta-task-{task}")));
    lane.insert("control_label".into(), json!("打开任务管理"));
    lane.insert("receipt".into(), json!(format!("/api/task-admin/{task}/external-result")));
    let result = external_task_results::read(task, docs);
    let Some(result) = result else {
        lane.insert("status".into(), json!(if before_opening(day, 9, 0) { "scheduled" } else { "missing" }));
        lane.insert("reason".into(), json!("未读到可归属本班的 GitHub 产物"));
        return finish_lane(lane);
    };
    let artifact_day = result["artifact_date"].as_str()
        .or_else(|| result["latest_completed"]["artifact_date"].as_str())
        .or_else(|| result["current_run"]["business_date"].as_str());
    if artifact_day != Some(day) {
        lane.insert("status".into(), json!(if before_opening(day, 9, 0) { "scheduled" } else { "missing" }));
        lane.insert("reason".into(), json!("最近 GitHub 产物不属于本业务日"));
        return finish_lane(lane);
    }
    let current = result["current_run"]["status"].as_str().unwrap_or("unknown");
    let status = match current {
        "completed" => "healthy",
        "running" | "queued" => "running",
        "failed" => "failed",
        "settlement_unconfirmed" => "partial",
        "disabled" => "not_open",
        _ => match result["status"].as_str().unwrap_or("") {
            "success" => "healthy",
            "failed" => "failed",
            "partial" | "reported" => "partial",
            _ => "missing",
        },
    };
    let items = result["latest_completed"]["updated_rows"].as_u64()
        .or_else(|| result["latest_completed"]["new_candidates"].as_u64())
        .or_else(|| result["updated_rows"].as_u64())
        .or_else(|| result["new_candidates"].as_u64());
    lane.insert("status".into(), json!(status));
    lane.insert("items".into(), items.map_or(Value::Null, |n| json!(n)));
    lane.insert("bodies".into(), items.map_or(Value::Null, |n| json!(n)));
    lane.insert("reason".into(), if status == "healthy" { Value::Null } else { result["current_run"]["summary"].as_str().map_or(Value::Null, |v| json!(v)) });
    lane.insert("source".into(), json!({"external_status":result["status"],"current_run":result["current_run"],"controlled_by_workbench":result["controlled_by_workbench"]}));
    lane_times(&mut lane, [
        time_of(&result, "artifact_at"),
        time_of(&result["latest_completed"], "artifact_at"),
        time_of(&result["current_run"], "started_at"),
    ]);
    finish_lane(lane)
}

fn group_summary(lanes: &[Value]) -> Value {
    let mut counts = Map::new();
    for lane in lanes {
        let status = lane["status"].as_str().unwrap_or("missing");
        let key = format!("{status}_lanes");
        let next = counts.get(&key).and_then(Value::as_u64).unwrap_or(0) + 1;
        counts.insert(key, json!(next));
    }
    counts.insert("total_lanes".into(), json!(lanes.len() as u64));
    let attention = lanes.iter().filter(|lane| matches!(lane["status"].as_str(), Some("partial" | "access_stop" | "failed" | "blocked" | "missing"))).count() as u64;
    counts.insert("attention_lanes".into(), json!(attention));
    Value::Object(counts)
}

fn overview(app: &App, day: &str) -> Result<Value> {
    let c = crate::connection_read(&app.db)?;
    let round = morning_round::view(&c, day)?;
    let stage_rows: BTreeMap<String, Value> = round["stages"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|row| Some((row["source"].as_str()?.to_owned(), row.clone())))
        .collect();
    let mut job_rows = BTreeMap::new();
    {
        let mut stmt = c.prepare("SELECT id,source,kind,state,due_at,claimed_at,finished_at,receipt
            FROM forum_reddit_intake_jobs WHERE day=?1 ORDER BY id")?;
        let rows = stmt.query_map([day], |r| Ok(json!({
            "id":r.get::<_,i64>(0)?,"source":r.get::<_,String>(1)?,"kind":r.get::<_,String>(2)?,
            "state":r.get::<_,String>(3)?,"due_at":r.get::<_,String>(4)?,
            "claimed_at":r.get::<_,Option<String>>(5)?,"finished_at":r.get::<_,Option<String>>(6)?,
            "receipt":r.get::<_,Option<String>>(7)?.and_then(|raw|serde_json::from_str::<Value>(&raw).ok()),
        })))?;
        for row in rows {
            let row = row?;
            job_rows.insert(row["source"].as_str().unwrap_or_default().to_owned(), row);
        }
    }
    let release = morning_round::native::release_status(&c, app, day)?;
    let release_state = release["state"].as_str().unwrap_or("authority_error").to_owned();
    let mut lanes = x_lanes(app, day)?;
    for source in morning_round::queue_sources().into_iter().filter(|(_, kind, _)| matches!(*kind, "forum" | "reddit")) {
        let id = source.0;
        let legacy = if source.1 == "reddit" {
            legacy_reddit_scan(&app.docs, day, id)
        } else {
            legacy_forum_scan(&app.docs, day, id)
        };
        lanes.push(managed_lane(
            day,
            source,
            stage_rows.get(id),
            job_rows.get(id),
            legacy,
            &release_state,
        ));
    }
    lanes.push(w1_lane(&c, app, day)?);
    lanes.push(hn_lane(&app.docs, day));
    lanes.push(nodeseek_lane(&app.docs, day));
    lanes.push(telegram_lane(&app.docs, day));
    lanes.push(github_lane(&app.docs, day, "github_stars", "GitHub 星标观察"));
    lanes.push(github_lane(&app.docs, day, "github_candidates", "GitHub 新工具候选"));
    let imported: bool = c.query_row("SELECT EXISTS(SELECT 1 FROM snapshots WHERE day=?1)", [day], |r| r.get(0))?;
    let groups = ["x", "forum", "official", "reddit", "github", "other"]
        .into_iter()
        .map(|group| {
            let rows: Vec<Value> = lanes.iter().filter(|lane| lane["group"].as_str() == Some(group)).cloned().collect();
            let label = match group {
                "x" => "X 六名单",
                "forum" => "论坛 / Linux DO / V2EX",
                "official" => "W1 官方来源",
                "reddit" => "Reddit",
                "github" => "GitHub",
                _ => "其他晨采来源",
            };
            json!({"id":group,"label":label,"summary":group_summary(&rows),"lanes":rows})
        })
        .collect::<Vec<_>>();
    let summary = group_summary(&lanes);
    Ok(json!({
        "date":day,
        "generated_at":bj_now().to_rfc3339(),
        "day_imported":imported,
        "engine_enabled":app.forum_w2_native,
        "release_state":release,
        "summary":summary,
        "groups":groups,
        "lanes":lanes,
    }))
}


fn completeness_from_lanes(lanes:&[Value], w1_report:Option<&Value>)->Value {
    let mut incomplete:Vec<Value>=lanes.iter().filter(|lane|lane["status"].as_str()!=Some("healthy")).map(|lane|json!({
        "id":lane["id"],"status":lane["status"],"reason":lane["reason"]
    })).collect();
    let mut report=w1_report.cloned();
    let mut adjudicated:Vec<Value>=Vec::new();
    let mut complete=lanes.len()>=21 && incomplete.is_empty();
    let mut basis="all 21 morning-overview lanes healthy";
    // 外部站点静态停点（W1）与执行体/车道故障解耦：仅当除 W1 外其余车道全部健康、
    // W1 损耗报告判定 eligible 时放行；原始 outcome、车道 status/reason 与停点组清单不变。
    if !complete
        && lanes.len()>=21
        && incomplete.len()==1
        && incomplete[0]["id"]=="W1"
        && report.as_ref().is_some_and(|value|value["eligible"]==true)
    {
        let value=report.as_mut().expect("checked above");
        value["applied"]=json!(true);
        adjudicated.push(json!({
            "id":"W1",
            "status":incomplete[0]["status"],
            "reason":incomplete[0]["reason"],
            "external_stop_count":value["external_stop_count"],
            "external_stop_kinds":value["external_stop_kinds"],
            "external_stop_groups":value["external_stop_groups"],
            "outcomes":value["outcomes"],
            "policy":value["policy"],
        }));
        incomplete.clear();
        complete=true;
        basis="20 morning-overview lanes healthy + W1 external-site stops adjudicated within morning_w1_loss policy";
    }
    json!({"complete":complete,"selection_allowed":complete,"incomplete_lanes":incomplete,
        "adjudicated_lanes":adjudicated,"basis":basis,
        "w1_attrition_adjudication":report.unwrap_or(Value::Null)})
}

pub(crate) fn production_completeness(app:&App,day:&str)->Result<Value> {
    let body=overview(app,day)?;
    let lanes=body["lanes"].as_array().context("晨采总览缺车道")?;
    let report={
        let reader=crate::connection_read(&app.db)?;
        let (version,policy)=crate::task_parameters::w1_loss(&reader)?;
        lanes.iter().find(|lane|lane["id"]=="W1" && lane["status"]!= "healthy")
            .map(|lane|crate::morning_w1::attrition_report(&reader,day,lane,&policy,version))
            .transpose()?
    };
    Ok(completeness_from_lanes(lanes,report.as_ref()))
}

pub(crate) async fn read(State(app): State<Arc<App>>, Route(day): Route<String>, h: HeaderMap) -> ApiResult<Json<Value>> {
    crate::same_host(&app, &h)?;
    crate::valid_day(&day)?;
    let body = crate::pool::spawn_blocking(move || overview(&app, &day))
        .await
        .map_err(anyhow::Error::from)??;
    Ok(Json(body))
}

fn artifact_file(docs: &Path, day: &str, kind: &str) -> Result<(PathBuf, &'static str)> {
    let root = docs.canonicalize()?.join("runs").join(day);
    let rel = match kind {
        "hn-scan" => "first-pass/morning/hn-scan.json",
        "nodeseek-info-scan" => "first-pass/morning/nodeseek-info-scan.json",
        "nodeseek-carpool-scan" => "first-pass/morning/nodeseek-carpool-scan.json",
        "v2ex-scan" => "first-pass/morning/v2ex-scan.json",
        "linux-do-scan" => "first-pass/morning/linux-do-scan.json",
        "reddit-w2" => "first-pass/morning/w2-checks.json",
        "telegram" => "tg-signals-morning.md",
        _ => anyhow::bail!("未知晨采原件类型"),
    };
    let base = root.canonicalize().with_context(|| format!("{day} 晨采目录不存在"))?;
    let path = base.join(rel);
    let canonical = path.canonicalize().with_context(|| format!("{kind} 原件不存在"))?;
    ensure!(canonical.starts_with(&base), "晨采原件路径越界");
    let meta = canonical.metadata()?;
    ensure!(meta.is_file() && meta.len() <= 8 * 1024 * 1024, "晨采原件超过限制或不是文件");
    let content_type = if canonical.extension().and_then(|s| s.to_str()) == Some("json") {
        "application/json; charset=utf-8"
    } else {
        "text/plain; charset=utf-8"
    };
    Ok((canonical, content_type))
}

pub(crate) async fn artifact(
    State(app): State<Arc<App>>,
    Route((day, kind)): Route<(String, String)>,
    h: HeaderMap,
) -> ApiResult<Response> {
    crate::same_host(&app, &h)?;
    crate::valid_day(&day)?;
    let (path, content_type) = crate::pool::spawn_blocking(move || artifact_file(&app.docs, &day, &kind))
        .await
        .map_err(anyhow::Error::from)?
        .map_err(|error| {
            eprintln!("{error:#}");
            crate::invalid(StatusCode::NOT_FOUND, "该晨采原件不存在或不可读")
        })?;
    let bytes = crate::pool::spawn_blocking(move || fs::read(path))
        .await
        .map_err(anyhow::Error::from)??;
    Ok((
        [
            (header::CONTENT_TYPE, content_type),
            (header::CACHE_CONTROL, "no-store"),
            (header::X_CONTENT_TYPE_OPTIONS, "nosniff"),
        ],
        bytes,
    ).into_response())
}

#[cfg(test)]
mod tests {
    use super::*;
    use rusqlite::params;

    fn fixture_app(name: &str) -> Arc<App> {
        let root = std::env::temp_dir().join(format!("ym-morning-overview-{}-{}", std::process::id(), name));
        let _ = fs::remove_dir_all(&root);
        fs::create_dir_all(root.join("state")).unwrap();
        fs::create_dir_all(root.join("docs/operations/runs")).unwrap();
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
            host_control: None,
            task_clock: false,
            video_clock: false,
            video_bili_chrome: false,
            video_x_live: false,
            video_creator_live: false,
            growth_observer: false,
            relationship_legacy_baseline: false,
            x_dispatch_fixture: false,
            x_short_live: false,
            w1: morning_w1::Execution::Native,
            w1_busy: Arc::default(),
            forum_w2_native: true,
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

    fn lane<'a>(view: &'a Value, id: &str) -> &'a Value {
        view["lanes"].as_array().unwrap().iter().find(|row| row["id"] == id).unwrap()
    }

    fn insert_stage(c: &Connection, day: &str, ordinal: i64, source: (&str, &str, &str), state: &str, body: &Value) {
        c.execute("INSERT INTO native_round_stages(day,ordinal,source,state,body) VALUES(?1,?2,?3,?4,?5)",
            params![day, ordinal, source.0, state, body.to_string()]).unwrap();
    }

    #[test]
    fn healthy_managed_forum_lane_has_counts_and_receipt() {
        let app = fixture_app("healthy");
        let c = crate::connection(&app.db).unwrap();
        let day = "2026-12-27";
        let source = morning_round::queue_sources().into_iter().find(|row| row.0 == "linux-do-welfare").unwrap();
        insert_stage(&c, day, 6, source, "sampled",
            &json!({"state":"sampled","mode":"managed_chrome","listed":12,"bodies":8,
                "selected":9,"receipt":format!("/api/days/{day}/native-material/raw-linux"),
                "finished_at":"2026-12-27T08:00:00+08:00"}));
        let view = overview(&app, day).unwrap();
        let row = lane(&view, "linux-do-welfare");
        assert_eq!(row["status"], "healthy");
        assert_eq!(row["items"], 12);
        assert_eq!(row["bodies"], 8);
        assert_eq!(row["receipt"], format!("/api/days/{day}/native-material/raw-linux"));
        assert_eq!(x_label("2082851520417255750"), "X · AI 前沿");
    }

    #[test]
    fn partial_failure_and_access_stop_are_distinct() {
        let app = fixture_app("failure-stop");
        let c = crate::connection(&app.db).unwrap();
        let day = "2026-12-27";
        let sources = morning_round::queue_sources();
        let deals = sources.iter().copied().find(|row| row.0 == "v2ex-deals").unwrap();
        let reddit = sources.iter().copied().find(|row| row.0 == "ClaudeAI").unwrap();
        insert_stage(&c, day, 7, deals, "partial",
            &json!({"state":"partial","mode":"managed_chrome","listed":5,"bodies":1,"reason":"topic_body_incomplete","finished_at":"2026-12-27T08:00:00+08:00"}));
        insert_stage(&c, day, 13, reddit, "access_stop",
            &json!({"state":"access_stop","mode":"managed_chrome","reason":"managed_chrome_platform_hold","detail":"HTTP 403","finished_at":"2026-12-27T08:00:00+08:00"}));
        let view = overview(&app, day).unwrap();
        assert_eq!(lane(&view, "v2ex-deals")["status"], "partial");
        let stop = lane(&view, "ClaudeAI");
        assert_eq!(stop["status"], "access_stop");
        assert_eq!(stop["access_stop"], true);
        assert!(stop["reason"].as_str().unwrap().contains("managed_chrome_platform_hold"));
    }

    #[test]
    fn scheduled_w1_before_opening_is_visible_without_material_pool() {
        let app = fixture_app("scheduled");
        let c = crate::connection(&app.db).unwrap();
        let day = "2099-01-01";
        c.execute("INSERT INTO task_config_events VALUES(?1,?2,?3,?4)", params![
            "morning_w1", 1, "2026-01-01T00:00:00+08:00",
            json!({"w1":{"owner":"workbench","enabled":true,"version":1,"effective_day":day,
                "actor":"测试","reason":"排班","saved_at":"2026-01-01T00:00:00+08:00","confirmed_handoff":true}}).to_string(),
        ]).unwrap();
        let view = overview(&app, day).unwrap();
        let row = lane(&view, "W1");
        assert_eq!(row["status"], "scheduled");
        assert_eq!(row["status_label"], "待开班");
        assert_eq!(view["day_imported"], false);
    }

    #[test]
    fn legacy_v2ex_and_reddit_fallback_shapes_are_visible() {
        let app = fixture_app("legacy-forum-reddit-shapes");
        let day = "2026-12-27";
        let morning = app.docs.join("runs").join(day).join("first-pass/morning");
        fs::create_dir_all(&morning).unwrap();
        fs::write(morning.join("v2ex-scan.json"), json!({
            "observed_at":"2026-12-27T03:32:52+0800",
            "nodes":{"v2ex-deals":{"outcome":"read","count":10,"latest":"12-22 11:56","node":"deals"}}
        }).to_string()).unwrap();
        fs::write(morning.join("w2-checks.json"), json!({
            "reddit-ClaudeAI":{"outcome":"blocked","scope":"no lane: managed lane unresolved","observed_at":"2026-12-27T04:14:07+08:00"}
        }).to_string()).unwrap();
        drop(crate::connection(&app.db).unwrap());
        let view = overview(&app, day).unwrap();
        let deals = lane(&view, "v2ex-deals");
        assert_eq!(deals["status"], "healthy");
        assert_eq!(deals["items"], 10);
        assert!(deals["updated_at"].as_str().is_some());
        let reddit = lane(&view, "ClaudeAI");
        assert_eq!(reddit["status"], "blocked");
        assert!(reddit["reason"].as_str().unwrap().contains("no lane"));
    }

    #[test]
    fn legacy_hn_and_nodeseek_counts_match_scan_shapes() {
        let app = fixture_app("legacy-scan-shapes");
        let day = "2026-12-27";
        let morning = app.docs.join("runs").join(day).join("first-pass/morning");
        fs::create_dir_all(&morning).unwrap();
        fs::write(morning.join("hn-scan.json"), json!({
            "observed_at":"2026-12-27T03:32:49+08:00",
            "pages":{"front":{"rows":30},"show":{"rows":12}},
            "failures":[]
        }).to_string()).unwrap();
        fs::write(morning.join("nodeseek-info-scan.json"), json!({
            "observed_at":"2026-12-27T03:32:41+08:00","in_window_count":7,"errors":[]
        }).to_string()).unwrap();
        fs::write(morning.join("nodeseek-carpool-scan.json"), json!({
            "observed_at":"2026-12-27T03:32:49+08:00","in_window_count":8,"errors":[]
        }).to_string()).unwrap();
        drop(crate::connection(&app.db).unwrap());
        let view = overview(&app, day).unwrap();
        let hn = lane(&view, "HN");
        assert_eq!(hn["status"], "healthy");
        assert_eq!(hn["items"], 42);
        let nodeseek = lane(&view, "nodeseek");
        assert_eq!(nodeseek["status"], "healthy");
        assert_eq!(nodeseek["items"], 15);
    }

    #[test]
    fn production_completeness_is_true_only_when_all_twenty_one_lanes_are_healthy() {
        let healthy=(0..21).map(|i|json!({"id":format!("lane-{i}"),"status":"healthy","reason":null})).collect::<Vec<_>>();
        assert_eq!(completeness_from_lanes(&healthy,None)["complete"],true);
        let mut one_gap=healthy.clone();
        one_gap[3]["status"]="partial".into();
        one_gap[3]["reason"]="gap".into();
        let report=completeness_from_lanes(&one_gap,None);
        assert_eq!(report["complete"],false);
        assert_eq!(report["selection_allowed"],false);
        assert_eq!(report["incomplete_lanes"].as_array().unwrap().len(),1);
        assert_eq!(report["adjudicated_lanes"].as_array().unwrap().len(),0);
        assert_eq!(completeness_from_lanes(&healthy[..20],None)["complete"],false);
    }

    fn seed_w1_171(c: &Connection, day: &str, partial: bool) {
        let stops = [
            json!({"outcome":"protected_stop","recipient":"采集","request_sent":false,
                "prior_hold":{"reason":"protected_stop","observed_hold":{"http_status":403,"mode":"native",
                    "outcome":"denied","reader_state":"denied","reason":"HTTP 403，已停止同域后续读取"}}}),
            json!({"outcome":"challenge","reader_state":"challenge","http_status":200,"request_sent":true,
                "reason":"正文像登录或验证页面，已停止同域后续读取","final_url":"https://accounts.google.com/v3/signin/identifier"}),
            json!({"outcome":"not_read","reader_state":"http_not_read","http_status":404,"request_sent":true,
                "reason":"未重试或跟随跳转","final_url":"https://developer.qiniu.com/activity/15017"}),
            json!({"outcome":"transport_failed","reader_state":"transport_failed","http_status":null,"request_sent":null,
                "reason":"OS Error 12029","failure_class":"external_site_unreachable","failure_scope":"external_site",
                "transport_retry":{"policy_version":0,"attempts":3,"max_attempts":3,"interval_ms":1500,"exhausted":true,"recovered":false,
                    "errors":[{"attempt":1,"reason":"OS Error 12029"},{"attempt":2,"reason":"OS Error 12029"},{"attempt":3,"reason":"OS Error 12029"}]}}),
            json!({"outcome":"transport_failed","reader_state":"transport_failed","http_status":null,"request_sent":null,
                "reason":"OS Error 12029","failure_class":"external_site_unreachable","failure_scope":"external_site",
                "transport_retry":{"policy_version":0,"attempts":3,"max_attempts":3,"interval_ms":1500,"exhausted":true,"recovered":false,"errors":[]}}),
            json!({"outcome":"transport_failed","reader_state":"transport_failed","http_status":null,"request_sent":null,
                "reason":"OS Error 12029","failure_class":"external_site_unreachable","failure_scope":"external_site",
                "transport_retry":{"policy_version":0,"attempts":3,"max_attempts":3,"interval_ms":1500,"exhausted":true,"recovered":false,"errors":[]}}),
        ];
        let names = ["adobe","gemini","qiniu","docs.xiaohuanxiong.com","loomy.xfyun.cn","platform.longcat.cn"];
        for i in 0..165 {
            let id = format!("read-group-{i:03}");
            let url = format!("https://read.example.com/{i}");
            let result = if partial && i == 164 {
                json!({"outcome":"partial","reader_state":"partial","http_status":200,"reason":"标记缺失"})
            } else {
                json!({"outcome":"read","reader_state":"captured","http_status":200,"request_sent":true})
            };
            c.execute("INSERT INTO w1_groups(day,id,url,origin,queued_ids,archive_ids,eligible,state,result)
                VALUES(?1,?2,?3,?3,'[]','[]',1,'settled',?4)",
                params![day, id, url, result.to_string()]).unwrap();
        }
        for (i, result) in stops.into_iter().enumerate() {
            let id = format!("stop-{i}-{}", names[i]);
            let url = format!("https://{}.example.com/", names[i]);
            c.execute("INSERT INTO w1_groups(day,id,url,origin,queued_ids,archive_ids,eligible,state,result)
                VALUES(?1,?2,?3,?3,'[]','[]',1,'settled',?4)",
                params![day, id, url, result.to_string()]).unwrap();
        }
    }

    fn w1_access_stop_lane() -> Value {
        json!({"id":"W1","status":"access_stop",
            "reason":"部分 0 组，未读 4 组；保护性停点 1 组；访问或验证停点 1 组",
            "source":{"automatic_state":"accepted","groups_total":171,"groups_settled":171,"read_groups":165}})
    }

    fn healthy_other_lanes(count: usize) -> Vec<Value> {
        (0..count).map(|i| json!({"id":format!("lane-{i}"),"status":"healthy","reason":null})).collect()
    }

    #[test]
    fn w1_external_stop_adjudication_unblocks_six_of_171_with_details_preserved() {
        let app = fixture_app("w1-adjudication-eligible");
        let day = "2026-12-29";
        let c = crate::connection(&app.db).unwrap();
        seed_w1_171(&c, day, false);
        let w1 = w1_access_stop_lane();
        let report = morning_w1::attrition_report(&c, day, &w1, &crate::task_parameters::W1Loss::default(), 2).unwrap();
        assert_eq!(report["eligible"], true, "blocked: {}", report["blocked_conditions"]);
        let mut lanes = healthy_other_lanes(20);
        lanes.push(w1.clone());
        let out = completeness_from_lanes(&lanes, Some(&report));
        assert_eq!(out["complete"], true, "out: {out}");
        assert_eq!(out["selection_allowed"], true);
        assert_eq!(out["incomplete_lanes"], json!([]));
        assert_eq!(report["applied"], false, "completeness must not mutate the input report");
        assert_eq!(out["w1_attrition_adjudication"]["applied"], true);
        let adjudicated = out["adjudicated_lanes"].as_array().unwrap();
        assert_eq!(adjudicated.len(), 1);
        assert_eq!(adjudicated[0]["id"], "W1");
        assert_eq!(adjudicated[0]["status"], "access_stop");
        assert!(adjudicated[0]["reason"].as_str().unwrap().contains("停点"));
        assert_eq!(adjudicated[0]["external_stop_count"], 6);
        assert_eq!(adjudicated[0]["external_stop_kinds"]["protected_stop"], 1);
        assert_eq!(adjudicated[0]["external_stop_kinds"]["challenge"], 1);
        assert_eq!(adjudicated[0]["external_stop_kinds"]["dead_link_http_gone"], 1);
        assert_eq!(adjudicated[0]["external_stop_kinds"]["transport_unreachable"], 3);
        assert_eq!(adjudicated[0]["external_stop_groups"].as_array().unwrap().len(), 6);
        assert_eq!(adjudicated[0]["outcomes"]["read"], 165);
        assert_eq!(adjudicated[0]["outcomes"]["transport_failed"], 3);
        assert_eq!(adjudicated[0]["policy"]["version"], 2);
        assert!(out["basis"].as_str().unwrap().contains("morning_w1_loss"));
        // 原始 W1 车道实况不变：status 仍是 access_stop
        assert_eq!(w1["status"], "access_stop");
    }

    #[test]
    fn w1_adjudication_fails_closed_when_conditions_unmet() {
        let app = fixture_app("w1-adjudication-closed");
        let day = "2026-12-29";
        let c = crate::connection(&app.db).unwrap();
        let w1 = w1_access_stop_lane();
        // 1) 有 partial：即使 6 个外部停点齐全也不放行
        seed_w1_171(&c, day, true);
        let report = morning_w1::attrition_report(&c, day, &w1, &crate::task_parameters::W1Loss::default(), 0).unwrap();
        assert_eq!(report["eligible"], false);
        assert!(report["blocked_conditions"].as_array().unwrap().contains(&json!("partial_groups_present")));
        let mut lanes = healthy_other_lanes(20);
        lanes.push(w1.clone());
        let out = completeness_from_lanes(&lanes, Some(&report));
        assert_eq!(out["complete"], false);
        assert_eq!(out["selection_allowed"], false);
        assert_eq!(out["incomplete_lanes"].as_array().unwrap().len(), 1);
        assert_eq!(out["incomplete_lanes"][0]["id"], "W1");
        assert_eq!(out["adjudicated_lanes"], json!([]));
        assert_eq!(out["w1_attrition_adjudication"]["applied"], false);
        assert_eq!(out["w1_attrition_adjudication"]["eligible"], false);
        assert_eq!(out["w1_attrition_adjudication"]["external_stop_groups"].as_array().unwrap().len(), 6);
    }

    #[test]
    fn w1_adjudication_fails_closed_on_thresholds_other_lanes_and_lane_count() {
        let app = fixture_app("w1-adjudication-boundaries");
        let day = "2026-12-29";
        let c = crate::connection(&app.db).unwrap();
        seed_w1_171(&c, day, false);
        let w1 = w1_access_stop_lane();
        let eligible = morning_w1::attrition_report(&c, day, &w1, &crate::task_parameters::W1Loss::default(), 0).unwrap();
        assert_eq!(eligible["eligible"], true);

        // 1) 读覆盖阈值 965‰（165/171=964‰）拦截；停点占比阈值 35‰（6/171=35‰）拦截
        let strict_read = crate::task_parameters::W1Loss { min_read_permille: 965, ..Default::default() };
        let report = morning_w1::attrition_report(&c, day, &w1, &strict_read, 0).unwrap();
        assert_eq!(report["eligible"], false);
        assert_eq!(report["blocked_conditions"], json!(["read_coverage_below_threshold"]));
        let mut lanes = healthy_other_lanes(20);
        lanes.push(w1.clone());
        assert_eq!(completeness_from_lanes(&lanes, Some(&report))["complete"], false);

        let strict_stops = crate::task_parameters::W1Loss { max_external_stop_permille: 35, ..Default::default() };
        let report = morning_w1::attrition_report(&c, day, &w1, &strict_stops, 0).unwrap();
        assert_eq!(report["eligible"], false);
        assert_eq!(report["blocked_conditions"], json!(["external_stop_ratio_above_threshold"]));
        assert_eq!(completeness_from_lanes(&lanes, Some(&report))["complete"], false);

        let disabled = crate::task_parameters::W1Loss { enabled: false, ..Default::default() };
        let report = morning_w1::attrition_report(&c, day, &w1, &disabled, 0).unwrap();
        assert_eq!(report["eligible"], false);
        assert_eq!(report["blocked_conditions"], json!(["loss_adjudication_disabled"]));
        assert_eq!(completeness_from_lanes(&lanes, Some(&report))["complete"], false);

        // 2) 另有其他车道未健康：即使 W1 报告 eligible 也不放行
        let mut with_other_gap = healthy_other_lanes(19);
        with_other_gap.push(json!({"id":"HN","status":"partial","reason":"3 个页面读取异常"}));
        with_other_gap.push(w1.clone());
        let out = completeness_from_lanes(&with_other_gap, Some(&eligible));
        assert_eq!(out["complete"], false);
        assert_eq!(out["selection_allowed"], false);
        assert_eq!(out["incomplete_lanes"].as_array().unwrap().len(), 2);
        assert_eq!(out["adjudicated_lanes"], json!([]));
        assert_eq!(out["w1_attrition_adjudication"]["applied"], false);
        assert_eq!(out["w1_attrition_adjudication"]["eligible"], true);

        // 3) 仅 20 条车道（缺一条）：不放行
        let short = healthy_other_lanes(19).into_iter().chain(std::iter::once(w1.clone())).collect::<Vec<_>>();
        let out = completeness_from_lanes(&short, Some(&eligible));
        assert_eq!(out["complete"], false);
        assert_eq!(out["adjudicated_lanes"], json!([]));

        // 4) 唯一未健康车道不是 W1：不拿 W1 报告放行
        let mut other_only = healthy_other_lanes(20);
        other_only.push(json!({"id":"HN","status":"partial","reason":"gap"}));
        let out = completeness_from_lanes(&other_only, Some(&eligible));
        assert_eq!(out["complete"], false);
        assert_eq!(out["w1_attrition_adjudication"]["applied"], false);
    }

    #[test]
    fn production_completeness_reads_w1_loss_policy_from_database() {
        let app = fixture_app("w1-production-completeness-wiring");
        drop(crate::connection(&app.db).unwrap());
        let out = production_completeness(&app, "2026-12-27").unwrap();
        assert_eq!(out["complete"], false);
        assert_eq!(out["selection_allowed"], false);
        let report = &out["w1_attrition_adjudication"];
        assert_eq!(report["task"], crate::task_parameters::W1_LOSS);
        assert_eq!(report["eligible"], false);
        assert_eq!(report["applied"], false);
        assert_eq!(report["policy"]["version"], 0);
        assert_eq!(report["policy"]["min_read_permille"], 950);
        assert_eq!(report["policy"]["max_external_stop_permille"], 50);
        assert_eq!(report["policy"]["transport_max_attempts"], 3);
        assert_eq!(report["policy"]["transport_retry_interval_ms"], 1500);
        assert!(report["blocked_conditions"].as_array().unwrap().contains(&json!("no_w1_groups")));
    }
}
