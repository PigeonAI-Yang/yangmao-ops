use super::{conflict, enqueue_batch, run_summary, sql, valid_actor, ACCOUNT, HANDLE};
use crate::{invalid, ApiResult, App};
use axum::{
    extract::{Query, State},
    http::{HeaderMap, StatusCode},
    Json,
};
use chrono::{Duration, Utc};
use rusqlite::{params, Connection, OptionalExtension, TransactionBehavior};
use serde::Deserialize;
use serde_json::{json, Map, Value};
use std::collections::HashMap;
use std::sync::Arc;

const GROUPS: [&str; 5] = ["institution", "marketing", "zombie", "normal", "insufficient"];
const REVIEW_STATES: [&str; 3] = ["unreviewed", "confirmed", "corrected"];
const DECISIONS: [&str; 3] = ["undecided", "approved", "excluded"];

pub(super) fn schema(c: &Connection) -> anyhow::Result<()> {
    c.execute_batch(
        "CREATE TABLE IF NOT EXISTS relationship_cleanup_marks(
          account TEXT NOT NULL,
          uid TEXT NOT NULL,
          target TEXT NOT NULL,
          entry_id INTEGER NOT NULL REFERENCES relationship_following_scan_entries(id),
          run_id INTEGER NOT NULL,
          review_state TEXT NOT NULL DEFAULT 'unreviewed',
          human_group TEXT,
          cleanup_decision TEXT NOT NULL DEFAULT 'undecided',
          whitelist INTEGER NOT NULL DEFAULT 0,
          note TEXT NOT NULL DEFAULT '',
          updated_at TEXT NOT NULL,
          updated_by TEXT NOT NULL,
          PRIMARY KEY(account,uid),
          UNIQUE(entry_id)
        );
        CREATE INDEX IF NOT EXISTS relationship_cleanup_marks_review
          ON relationship_cleanup_marks(account,review_state,cleanup_decision,whitelist);
        CREATE TABLE IF NOT EXISTS relationship_cleanup_audit(
          seq INTEGER PRIMARY KEY,
          account TEXT NOT NULL,
          entry_id INTEGER,
          run_id INTEGER,
          batch_id INTEGER,
          uid TEXT,
          target TEXT,
          action TEXT NOT NULL,
          actor TEXT NOT NULL,
          at TEXT NOT NULL,
          detail TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS relationship_cleanup_audit_recent
          ON relationship_cleanup_audit(account,seq);
        CREATE INDEX IF NOT EXISTS relationship_cleanup_audit_entry
          ON relationship_cleanup_audit(entry_id,seq);",
    )?;
    Ok(())
}

fn valid_note(note: &str) -> bool {
    note.chars().count() <= 300 && !note.chars().any(char::is_control)
}

fn bad(message: &str) -> crate::ApiError {
    invalid(StatusCode::BAD_REQUEST, message)
}

pub(super) fn audit(
    c: &Connection,
    entry_id: Option<i64>,
    run_id: Option<i64>,
    batch_id: Option<i64>,
    uid: Option<&str>,
    target: Option<&str>,
    action: &str,
    actor: &str,
    detail: Value,
) -> rusqlite::Result<()> {
    c.execute(
        "INSERT INTO relationship_cleanup_audit(account,entry_id,run_id,batch_id,uid,target,action,actor,at,detail)
         VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10)",
        params![
            ACCOUNT,
            entry_id,
            run_id,
            batch_id,
            uid,
            target,
            action,
            actor,
            Utc::now().to_rfc3339(),
            detail.to_string()
        ],
    )?;
    Ok(())
}


pub(crate) fn scan_execution_block(c: &Connection, uid: &str) -> rusqlite::Result<Option<&'static str>> {
    let mark = c
        .query_row(
            "SELECT review_state,cleanup_decision,whitelist FROM relationship_cleanup_marks
             WHERE account=?1 AND uid=?2",
            params![ACCOUNT, uid],
            |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?, r.get::<_, i64>(2)? != 0)),
        )
        .optional()?;
    let Some((review_state, cleanup_decision, whitelist)) = mark else {
        return Ok(Some("关系清理人工复核台账缺失，停止本扫描取关"));
    };
    if whitelist {
        return Ok(Some("关系清理白名单已启用，停止本扫描取关"));
    }
    if cleanup_decision == "excluded" {
        return Ok(Some("账号已排除出关系清理范围，停止本扫描取关"));
    }
    if !matches!(review_state.as_str(), "confirmed" | "corrected") {
        return Ok(Some("账号未完成人工确认或修正，停止本扫描取关"));
    }
    if cleanup_decision != "approved" {
        return Ok(Some("账号未保持人工批准清理，停止本扫描取关"));
    }
    Ok(None)
}

#[derive(Clone)]
struct EntryRow {
    id: i64,
    position: i64,
    uid: String,
    screen_name: String,
    followback: String,
    scanned_at: String,
    evidence: Value,
}

#[derive(Clone, Default)]
struct MarkRow {
    review_state: String,
    human_group: Option<String>,
    cleanup_decision: String,
    whitelist: bool,
    note: String,
    updated_at: Option<String>,
    updated_by: Option<String>,
}

impl MarkRow {
    fn unreviewed() -> Self {
        Self {
            review_state: "unreviewed".into(),
            cleanup_decision: "undecided".into(),
            ..Self::default()
        }
    }
}

fn profile_value<'a>(evidence: &'a Value, key: &str) -> Option<&'a Value> {
    evidence
        .get(key)
        .or_else(|| evidence.get("profile").and_then(|v| v.get(key)))
        .or_else(|| evidence.get("user").and_then(|v| v.get(key)))
        .or_else(|| evidence.get("legacy").and_then(|v| v.get(key)))
}

fn profile_number(evidence: &Value, key: &str) -> Option<i64> {
    profile_value(evidence, key).and_then(Value::as_i64)
}

fn profile_bool(evidence: &Value, key: &str) -> Option<bool> {
    profile_value(evidence, key).and_then(Value::as_bool)
}

fn profile_text<'a>(evidence: &'a Value, key: &str) -> Option<&'a str> {
    profile_value(evidence, key).and_then(Value::as_str)
}

fn machine_group(screen_name: &str, evidence: &Value) -> (&'static str, Vec<String>) {
    let handle = screen_name.to_ascii_lowercase();
    let description = profile_text(evidence, "description")
        .unwrap_or_default()
        .to_ascii_lowercase();
    let mut reasons = Vec::new();
    let institution_terms = [
        "news", "media", "official", "gov", "government", "org", "institute", "university",
        "foundation", "association", "press", "tv", "radio", "magazine", "journal", "team",
    ];
    let marketing_terms = [
        "deal", "deals", "sale", "discount", "promo", "coupon", "shop", "store", "marketing",
        "affiliate", "sponsor", "ad", "ads", "airdrop", "crypto", "giveaway", "sales",
    ];
    let hit = |terms: &[&str]| {
        terms.iter().any(|term| {
            handle.contains(term)
                || description
                    .split(|ch: char| !(ch.is_ascii_alphanumeric() || ch == '_'))
                    .any(|word| word == *term)
        })
    };
    let verified = profile_bool(evidence, "verified").unwrap_or(false)
        || profile_bool(evidence, "is_blue_verified").unwrap_or(false);
    let followers = profile_number(evidence, "followers_count");
    if hit(&institution_terms) || (verified && followers.unwrap_or(0) >= 100_000) {
        if hit(&institution_terms) {
            reasons.push("handle_or_bio_contains_institution_term".into());
        }
        if verified && followers.unwrap_or(0) >= 100_000 {
            reasons.push("verified_high_follower_account".into());
        }
        return ("institution", reasons);
    }
    if hit(&marketing_terms) {
        reasons.push("handle_or_bio_contains_marketing_term".into());
        return ("marketing", reasons);
    }
    let digit_count = handle.bytes().filter(|b| b.is_ascii_digit()).count();
    let trailing_digits = handle
        .bytes()
        .rev()
        .take_while(|b| b.is_ascii_digit())
        .count();
    let default_avatar = profile_bool(evidence, "default_profile_image").unwrap_or(false)
        || profile_bool(evidence, "default_profile").unwrap_or(false);
    let posts = profile_number(evidence, "statuses_count");
    if trailing_digits >= 5
        || (digit_count >= 4 && handle.len() <= 12)
        || default_avatar && posts.unwrap_or(1) == 0
    {
        if trailing_digits >= 5 {
            reasons.push("handle_has_long_trailing_digit_run".into());
        }
        if digit_count >= 4 && handle.len() <= 12 {
            reasons.push("short_handle_dominated_by_digits".into());
        }
        if default_avatar && posts.unwrap_or(1) == 0 {
            reasons.push("default_avatar_and_zero_posts".into());
        }
        return ("zombie", reasons);
    }
    let has_profile_facts = followers.is_some()
        || posts.is_some()
        || profile_text(evidence, "created_at").is_some()
        || !description.is_empty();
    if has_profile_facts {
        reasons.push("profile_facts_present_without_machine_suspicion".into());
        ("normal", reasons)
    } else {
        reasons.push("scan_contract_only_proves_followback_not_identity_quality".into());
        ("insufficient", reasons)
    }
}

fn mark_json(mark: &MarkRow) -> Value {
    json!({
        "review_state": mark.review_state,
        "human_group": mark.human_group,
        "cleanup_decision": mark.cleanup_decision,
        "whitelist": mark.whitelist,
        "note": mark.note,
        "updated_at": mark.updated_at,
        "updated_by": mark.updated_by,
    })
}

fn count_add(map: &mut Map<String, Value>, key: &str) {
    let next = map.get(key).and_then(Value::as_i64).unwrap_or(0) + 1;
    map.insert(key.to_string(), json!(next));
}

fn readback_summary(raw: Option<&str>) -> Value {
    let Some(raw) = raw else { return Value::Null };
    let Ok(value) = serde_json::from_str::<Value>(raw) else { return Value::Null };
    json!({
        "viewer_relationship": value.get("viewer_relationship").cloned().unwrap_or(Value::Null),
        "observed_at": value.get("observed_at").cloned().unwrap_or(Value::Null),
        "uid_binding": value.get("uid_binding").cloned().unwrap_or(Value::Null),
        "unfollow_pacing": value.get("unfollow_pacing").cloned().unwrap_or(Value::Null),
    })
}

fn outcome_text(state: Option<&str>, reason: Option<&str>, readback: &Value) -> Value {
    let state = state.unwrap_or("not_batched");
    let text = match state {
        "confirmed" if readback["viewer_relationship"] == "not_following" => "已确认取关，readback 显示未再关注",
        "confirmed" => "服务端已确认结案；需查看 readback 细节",
        "not_submitted" => "未执行结案，不视为已取关",
        "unknown" => "结果未知，fail-closed 禁止重放",
        "queued" => "已排队，等待扩展车道办理",
        "leased" => "扩展办理中",
        "access_stop" => "命中账号访问停点/熔断",
        _ => "尚未进入取关批次",
    };
    json!({"state":state,"reason":reason,"text":text})
}

fn unfollow_for_entry(c: &Connection, entry_id: i64) -> rusqlite::Result<(Option<i64>, Option<Value>)> {
    let row = c
        .query_row(
            "SELECT b.batch_id,q.task,q.state,q.reason,q.finished_at,coalesce(q.origin_kind,'manual_follow'),
                q.request_evidence,a.last_readback,a.confirmed_at
             FROM relationship_following_scan_batch_items b
             LEFT JOIN relationship_unfollow_queue q ON q.task=b.task
             LEFT JOIN relationship_manual_actions a ON a.task=q.task
             WHERE b.entry_id=?1",
            [entry_id],
            |r| {
                Ok((
                    r.get::<_, i64>(0)?,
                    r.get::<_, Option<i64>>(1)?,
                    r.get::<_, Option<String>>(2)?,
                    r.get::<_, Option<String>>(3)?,
                    r.get::<_, Option<String>>(4)?,
                    r.get::<_, Option<String>>(5)?,
                    r.get::<_, Option<String>>(6)?,
                    r.get::<_, Option<String>>(7)?,
                    r.get::<_, Option<String>>(8)?,
                ))
            },
        )
        .optional()?;
    let Some((batch_id, task, state, reason, finished_at, origin, request_evidence, readback, confirmed_at)) = row else {
        return Ok((None, None));
    };
    let summary = readback_summary(readback.as_deref());
    let evidence_count = request_evidence
        .as_deref()
        .and_then(|v| serde_json::from_str::<Vec<Value>>(v).ok())
        .map(|v| v.len())
        .unwrap_or(0);
    Ok((
        Some(batch_id),
        task.map(|task| {
            json!({
                "task":task,"state":state,"reason":reason,"finished_at":finished_at,
                "origin_kind":origin,"confirmed_at":confirmed_at,
                "outcome":outcome_text(state.as_deref(),reason.as_deref(),&summary),
                "readback":summary,
                "request_evidence_count":evidence_count,
            })
        }),
    ))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct ReadQuery {
    #[serde(default)]
    run_id: Option<i64>,
    #[serde(default = "all_text")]
    followback: String,
    #[serde(default = "all_text")]
    machine_group: String,
    #[serde(default = "all_text")]
    review_state: String,
    #[serde(default = "all_text")]
    cleanup_decision: String,
    #[serde(default = "all_text")]
    whitelist: String,
    #[serde(default = "all_text")]
    batch: String,
    #[serde(default)]
    q: Option<String>,
    #[serde(default)]
    offset: Option<i64>,
    #[serde(default)]
    limit: Option<i64>,
}

fn all_text() -> String {
    "all".into()
}

fn valid_filter(value: &str, allowed: &[&str]) -> bool {
    value == "all" || allowed.contains(&value)
}

fn latest_run_id(c: &Connection) -> rusqlite::Result<Option<i64>> {
    c.query_row(
        "SELECT id FROM relationship_following_scan_runs WHERE account=?1 ORDER BY id DESC LIMIT 1",
        [ACCOUNT],
        |r| r.get(0),
    )
    .optional()
}

fn load_marks(c: &Connection) -> rusqlite::Result<HashMap<String, MarkRow>> {
    let mut q = c.prepare(
        "SELECT uid,review_state,human_group,cleanup_decision,whitelist,note,updated_at,updated_by
         FROM relationship_cleanup_marks WHERE account=?1",
    )?;
    let rows = q
        .query_map([ACCOUNT], |r| {
            Ok((
                r.get::<_, String>(0)?,
                MarkRow {
                    review_state: r.get(1)?,
                    human_group: r.get(2)?,
                    cleanup_decision: r.get(3)?,
                    whitelist: r.get::<_, i64>(4)? != 0,
                    note: r.get(5)?,
                    updated_at: r.get(6)?,
                    updated_by: r.get(7)?,
                },
            ))
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    Ok(rows.into_iter().collect())
}

fn load_entries(c: &Connection, run_id: i64) -> rusqlite::Result<Vec<EntryRow>> {
    let mut q = c.prepare(
        "SELECT id,position,uid,screen_name,followback,scanned_at,evidence
         FROM relationship_following_scan_entries WHERE run_id=?1 ORDER BY position",
    )?;
    let rows = q.query_map([run_id], |r| {
        let evidence: String = r.get(6)?;
        Ok(EntryRow {
            id: r.get(0)?,
            position: r.get(1)?,
            uid: r.get(2)?,
            screen_name: r.get(3)?,
            followback: r.get(4)?,
            scanned_at: r.get(5)?,
            evidence: serde_json::from_str(&evidence).unwrap_or(Value::Null),
        })
    })?
    .collect();
    rows
}

fn batches_json(c: &Connection, run_id: i64) -> rusqlite::Result<Vec<Value>> {
    let mut q = c.prepare(
        "SELECT id,actor,created_at,requested_limit,status,verified_at,verified_by,verification_note
         FROM relationship_following_scan_batches WHERE run_id=?1 ORDER BY id DESC",
    )?;
    let rows = q
        .query_map([run_id], |r| {
            Ok(json!({"id":r.get::<_,i64>(0)?,"actor":r.get::<_,String>(1)?,
                "created_at":r.get::<_,String>(2)?,"requested_limit":r.get::<_,i64>(3)?,
                "status":r.get::<_,String>(4)?,"verified_at":r.get::<_,Option<String>>(5)?,
                "verified_by":r.get::<_,Option<String>>(6)?,"verification_note":r.get::<_,Option<String>>(7)?}))
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    rows.into_iter()
        .map(|mut batch| {
            if let Some(id) = batch["id"].as_i64() {
                batch["queue_states"] = super::batch_stats(c, id).unwrap_or(Value::Null);
                batch["items"] = batch_items_json(c, id).unwrap_or(Value::Null);
            }
            Ok(batch)
        })
        .collect()
}

fn batch_items_json(c: &Connection, batch_id: i64) -> rusqlite::Result<Value> {
    let mut q = c.prepare(
        "SELECT b.entry_id,b.task,b.uid,b.target,q.state,q.reason,q.finished_at
         FROM relationship_following_scan_batch_items b
         LEFT JOIN relationship_unfollow_queue q ON q.task=b.task
         WHERE b.batch_id=?1 ORDER BY b.entry_id",
    )?;
    let rows = q
        .query_map([batch_id], |r| {
            Ok(json!({"entry_id":r.get::<_,i64>(0)?,"task":r.get::<_,Option<i64>>(1)?,
                "uid":r.get::<_,String>(2)?,"target":r.get::<_,String>(3)?,
                "state":r.get::<_,Option<String>>(4)?,"reason":r.get::<_,Option<String>>(5)?,
                "finished_at":r.get::<_,Option<String>>(6)?}))
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    Ok(json!(rows))
}

fn recent_audit(c: &Connection, limit: i64) -> rusqlite::Result<Vec<Value>> {
    let mut q = c.prepare(
        "SELECT seq,entry_id,run_id,batch_id,uid,target,action,actor,at,detail
         FROM relationship_cleanup_audit WHERE account=?1 ORDER BY seq DESC LIMIT ?2",
    )?;
    let rows = q.query_map(params![ACCOUNT, limit], |r| {
        let detail: String = r.get(9)?;
        Ok(json!({"seq":r.get::<_,i64>(0)?,"entry_id":r.get::<_,Option<i64>>(1)?,
            "run_id":r.get::<_,Option<i64>>(2)?,"batch_id":r.get::<_,Option<i64>>(3)?,
            "uid":r.get::<_,Option<String>>(4)?,"target":r.get::<_,Option<String>>(5)?,
            "action":r.get::<_,String>(6)?,"actor":r.get::<_,String>(7)?,"at":r.get::<_,String>(8)?,
            "detail":serde_json::from_str::<Value>(&detail).unwrap_or(Value::Null)}))
    })?
    .collect();
    rows
}

fn queue_controls(c: &Connection) -> rusqlite::Result<Value> {
    let mut states = Map::new();
    let mut q = c.prepare(
        "SELECT state,count(*) FROM relationship_unfollow_queue
         WHERE origin_kind='following_scan' GROUP BY state",
    )?;
    for row in q.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?)))? {
        let (state, count) = row?;
        states.insert(state, json!(count));
    }
    let now = Utc::now();
    let day_ago = (now - Duration::hours(24)).to_rfc3339();
    let confirmed_24h: i64 = c.query_row(
        "SELECT count(*) FROM relationship_unfollow_queue
         WHERE origin_kind='following_scan' AND state='confirmed' AND julianday(finished_at)>=julianday(?1)",
        [day_ago],
        |r| r.get(0),
    )?;
    let due_now: i64 = c.query_row(
        "SELECT count(*) FROM relationship_unfollow_queue
         WHERE origin_kind='following_scan' AND state='queued' AND julianday(due_at)<=julianday(?1)",
        [now.to_rfc3339()],
        |r| r.get(0),
    )?;
    Ok(json!({
        "states":states,
        "due_now":due_now,
        "confirmed_24h":confirmed_24h,
        "unknown_fail_closed_count":states.get("unknown").cloned().unwrap_or(json!(0)),
    }))
}

fn reverse_followers(c: &Connection, run_id: i64) -> rusqlite::Result<Value> {
    let mut q = c.prepare(
        "SELECT e.id,e.uid,e.screen_name,e.scanned_at,q.task,q.state,q.reason,q.finished_at,a.last_readback
         FROM relationship_following_scan_entries e
         JOIN relationship_unfollow_queue q ON q.uid=e.uid AND q.task=(
            SELECT max(x.task) FROM relationship_unfollow_queue x WHERE x.uid=e.uid)
         LEFT JOIN relationship_manual_actions a ON a.task=q.task
         WHERE e.run_id=?1 AND e.followback='yes' AND q.state='confirmed'
         ORDER BY q.finished_at DESC LIMIT 100",
    )?;
    let rows = q
        .query_map([run_id], |r| {
            let readback: Option<String> = r.get(8)?;
            Ok(json!({"entry_id":r.get::<_,i64>(0)?,"uid":r.get::<_,String>(1)?,
                "target":r.get::<_,String>(2)?,"they_followed_back_at_scan":r.get::<_,String>(3)?,
                "unfollow_task":r.get::<_,Option<i64>>(4)?,"unfollow_state":r.get::<_,Option<String>>(5)?,
                "unfollow_reason":r.get::<_,Option<String>>(6)?,"we_unfollowed_at":r.get::<_,Option<String>>(7)?,
                "readback":readback_summary(readback.as_deref()),
                "observation":"they_follow_us_we_do_not_follow_back_if_no_refollow"}))
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    Ok(json!({
        "rows":rows,
        "observational_only":true,
        "coverage":"derived_only_from_accounts_seen_in_following_scan_plus_confirmed_unfollow_readbacks; full independent follower scan is not part of this slice",
        "actions_enabled":false,
    }))
}

pub(crate) async fn read(
    State(app): State<Arc<App>>,
    headers: HeaderMap,
    Query(query): Query<ReadQuery>,
) -> ApiResult<Json<Value>> {
    crate::same_host(&app, &headers)?;
    if !valid_filter(&query.followback, &["yes", "no", "unknown"])
        || !valid_filter(&query.machine_group, &GROUPS)
        || !valid_filter(&query.review_state, &REVIEW_STATES)
        || !valid_filter(&query.cleanup_decision, &DECISIONS)
        || !valid_filter(&query.whitelist, &["yes", "no"])
        || !valid_filter(&query.batch, &["batched", "unbatched"])
    {
        return Err(bad("筛选参数不受支持"));
    }
    let c = crate::connection_read(&app.db)?;
    let Some(run_id) = query.run_id.or(latest_run_id(&c).map_err(sql)?) else {
        return Ok(Json(json!({"account":ACCOUNT,"handle":HANDLE,"latest_run":null,"runs":[],"entries":[],
            "counts":{},"batches":[],"audit":[],"followers":{"rows":[],"observational_only":true,"actions_enabled":false},
            "controls":{},"pagination":{"total":0,"offset":0,"limit":0}})));
    };
    let run = run_summary(&c, run_id).map_err(sql)?;
    let runs = {
        let mut q = c.prepare(
            "SELECT id FROM relationship_following_scan_runs WHERE account=?1 ORDER BY id DESC LIMIT 10",
        ).map_err(sql)?;
        let ids = q.query_map([ACCOUNT], |r| r.get::<_, i64>(0))
            .map_err(sql)?
            .collect::<rusqlite::Result<Vec<_>>>()
            .map_err(sql)?;
        ids.into_iter()
            .map(|id| run_summary(&c, id))
            .collect::<rusqlite::Result<Vec<_>>>()
            .map_err(sql)?
    };
    let marks = load_marks(&c).map_err(sql)?;
    let protections = crate::relationship_parity::current_unfollow_protections(&app.reader, Utc::now()).ok();
    let raw_entries = load_entries(&c, run_id).map_err(sql)?;
    let mut followback_counts = Map::new();
    let mut machine_counts = Map::new();
    let mut review_counts = Map::new();
    let mut decision_counts = Map::new();
    let mut whitelist_counts = Map::new();
    for key in ["yes", "no", "unknown"] {
        followback_counts.insert(key.into(), json!(0));
    }
    for key in GROUPS {
        machine_counts.insert(key.into(), json!(0));
    }
    for key in REVIEW_STATES {
        review_counts.insert(key.into(), json!(0));
    }
    for key in DECISIONS {
        decision_counts.insert(key.into(), json!(0));
    }
    whitelist_counts.insert("yes".into(), json!(0));
    whitelist_counts.insert("no".into(), json!(0));

    let mut decorated = Vec::with_capacity(raw_entries.len());
    for entry in raw_entries {
        let mark = marks.get(&entry.uid).cloned().unwrap_or_else(MarkRow::unreviewed);
        let (machine_group, machine_reasons) = machine_group(&entry.screen_name, &entry.evidence);
        count_add(&mut followback_counts, &entry.followback);
        count_add(&mut machine_counts, machine_group);
        count_add(&mut review_counts, &mark.review_state);
        count_add(&mut decision_counts, &mark.cleanup_decision);
        count_add(&mut whitelist_counts, if mark.whitelist { "yes" } else { "no" });
        decorated.push((entry, mark, machine_group, machine_reasons));
    }

    let needle = query.q.as_deref().unwrap_or_default().trim().to_ascii_lowercase();
    let mut filtered = Vec::new();
    for item in decorated {
        let (entry, mark, machine_group, _) = &item;
        if query.followback != "all" && entry.followback != query.followback { continue; }
        if query.machine_group != "all" && machine_group != &query.machine_group { continue; }
        if query.review_state != "all" && mark.review_state != query.review_state { continue; }
        if query.cleanup_decision != "all" && mark.cleanup_decision != query.cleanup_decision { continue; }
        if query.whitelist != "all" && (mark.whitelist == (query.whitelist != "yes")) { continue; }
        if !needle.is_empty()
            && !entry.screen_name.to_ascii_lowercase().contains(&needle)
            && !entry.uid.contains(&needle)
            && !mark.note.to_ascii_lowercase().contains(&needle)
        { continue; }
        filtered.push(item);
    }

    let mut after_batch_filter = Vec::new();
    for item in filtered {
        let entry = &item.0;
        let batched: bool = c.query_row(
            "SELECT EXISTS(SELECT 1 FROM relationship_following_scan_batch_items WHERE entry_id=?1)",
            [entry.id], |r| r.get(0),
        ).map_err(sql)?;
        if query.batch == "batched" && !batched { continue; }
        if query.batch == "unbatched" && batched { continue; }
        after_batch_filter.push(item);
    }

    let total = after_batch_filter.len() as i64;
    let limit = query.limit.unwrap_or(80).clamp(1, 200);
    let offset = query.offset.unwrap_or(0).max(0);
    let page = after_batch_filter
        .into_iter()
        .skip(offset as usize)
        .take(limit as usize)
        .collect::<Vec<_>>();
    let mut entries = Vec::new();
    for (entry, mark, machine_group, machine_reasons) in page {
        let (batch_id, unfollow) = unfollow_for_entry(&c, entry.id).map_err(sql)?;
        let target = entry.screen_name.as_str();
        let protection = crate::relationship_parity::permanent_unfollow_protection(target).or_else(|| {
            protections.as_ref().and_then(|protections| protections.get(target).copied())
        });
        let protection_json = protection.map(|p| {
            json!({"code":p.code(),"explanation":p.explanation(),"until":p.until().map(|v|v.to_rfc3339())})
        }).unwrap_or(Value::Null);
        let human_reviewed = matches!(mark.review_state.as_str(), "confirmed" | "corrected");
        let eligible = entry.followback == "no"
            && protections.is_some()
            && protection_json.is_null()
            && !mark.whitelist
            && human_reviewed
            && mark.cleanup_decision == "approved"
            && batch_id.is_none()
            && unfollow.is_none()
            && run["state"] == "complete"
            && run["count_match"] == true;
        entries.push(json!({
            "id":entry.id,"position":entry.position,"uid":entry.uid,"screen_name":entry.screen_name,
            "followback":entry.followback,"scanned_at":entry.scanned_at,"evidence":entry.evidence,
            "machine_group":machine_group,"machine_reasons":machine_reasons,
            "review":mark_json(&mark),"protection":protection_json,
            "batch_id":batch_id,"unfollow":unfollow,
            "eligible":eligible,"selectable":eligible,
        }));
    }

    let lane = crate::relationship::execution_lane(&c, "unfollow_review").map_err(sql)?;
    let active_stop = crate::browser_work::held_for(&c, ACCOUNT, "x-unfollow")?;
    let mut stops = c.prepare(
        "SELECT scope,reason,at,task,not_before,cleared_at,number FROM firefox_effective_stops
         WHERE account=?1 AND (scope='x-unfollow' OR scope='account') ORDER BY at DESC LIMIT 5",
    ).map_err(sql)?;
    let recent_stops = stops.query_map([ACCOUNT], |r| {
        Ok(json!({"scope":r.get::<_,String>(0)?,"reason":r.get::<_,String>(1)?,
            "at":r.get::<_,String>(2)?,"task":r.get::<_,Option<i64>>(3)?,
            "not_before":r.get::<_,Option<String>>(4)?,"cleared_at":r.get::<_,Option<String>>(5)?,
            "number":r.get::<_,i64>(6)?}))
    }).map_err(sql)?.collect::<rusqlite::Result<Vec<_>>>().map_err(sql)?;
    let controls = json!({
        "lane":lane,
        "queue":queue_controls(&c).map_err(sql)?,
        "active_stop":active_stop,
        "recent_stops":recent_stops,
        "limits":{
            "first_batch_hard_cap":20,
            "later_batch_hard_cap":100,
            "hourly_limit":Value::Null,
            "daily_limit":Value::Null,
            "hourly_limit_source":"no_independent_unfollow_hourly_cap_in_current_execution_contract",
            "daily_limit_source":"no_independent_unfollow_daily_cap_in_current_execution_contract",
            "effective_constraint":"manual gap pacing, burst cooldown, access stops, lease deadline and first-batch human verification"
        },
        "verify_batch":"manual_only",
    });

    Ok(Json(json!({
        "account":ACCOUNT,"handle":HANDLE,"latest_run":run,"runs":runs,"entries":entries,
        "counts":{
            "followback":followback_counts,"machine_group":machine_counts,
            "review_state":review_counts,"cleanup_decision":decision_counts,"whitelist":whitelist_counts,
        },
        "batches":batches_json(&c, run_id).map_err(sql)?,
        "audit":recent_audit(&c, 80).map_err(sql)?,
        "followers":reverse_followers(&c, run_id).map_err(sql)?,
        "controls":controls,
        "protection_check":if protections.is_some(){"available"}else{"unavailable_fail_closed"},
        "pagination":{"total":total,"offset":offset,"limit":limit,
            "filters":{"followback":query.followback,"machine_group":query.machine_group,
                "review_state":query.review_state,"cleanup_decision":query.cleanup_decision,
                "whitelist":query.whitelist,"batch":query.batch,"q":query.q}}
    })))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct ReviewCommand {
    actor: String,
    entry_id: i64,
    #[serde(default)]
    review_state: Option<String>,
    #[serde(default)]
    human_group: Option<String>,
    #[serde(default)]
    cleanup_decision: Option<String>,
    #[serde(default)]
    whitelist: Option<bool>,
    #[serde(default)]
    note: Option<String>,
}

fn valid_choice(value: &str, choices: &[&str]) -> bool {
    choices.contains(&value)
}

pub(crate) async fn review(
    State(app): State<Arc<App>>,
    headers: HeaderMap,
    Json(command): Json<ReviewCommand>,
) -> ApiResult<Json<Value>> {
    crate::same_host(&app, &headers)?;
    if !app.daily {
        return Err(invalid(StatusCode::FORBIDDEN, "关系清理仅在原日常工作台办理"));
    }
    let value = crate::pool::spawn_blocking(move || {
        let _write_role = crate::pool::enter_http_write_role("POST /api/relationship-cleanup/review");
        let mut c = crate::connection(&app.db)?;
        review_inner(&mut c, command)
    })
    .await
    .map_err(anyhow::Error::from)??;
    Ok(Json(value))
}

fn review_inner(c: &mut Connection, command: ReviewCommand) -> ApiResult<Value> {
    if !valid_actor(&command.actor) {
        return Err(conflict("缺有效操作者"));
    }
    if command.review_state.is_none()
        && command.human_group.is_none()
        && command.cleanup_decision.is_none()
        && command.whitelist.is_none()
        && command.note.is_none()
    {
        return Err(bad("至少给一个复核字段"));
    }
    if let Some(value) = command.review_state.as_deref() {
        if !valid_choice(value, &REVIEW_STATES) { return Err(bad("人工复核状态不受支持")); }
    }
    if let Some(value) = command.human_group.as_deref() {
        if !valid_choice(value, &GROUPS) { return Err(bad("人工分组不受支持")); }
    }
    if let Some(value) = command.cleanup_decision.as_deref() {
        if !valid_choice(value, &DECISIONS) { return Err(bad("清理决定不受支持")); }
    }
    if let Some(note) = command.note.as_deref() {
        if !valid_note(note) { return Err(bad("备注格式不受支持")); }
    }
    let tx = c.transaction_with_behavior(TransactionBehavior::Immediate).map_err(sql)?;
    let entry = tx.query_row(
        "SELECT e.id,e.run_id,e.uid,e.screen_name,e.evidence
         FROM relationship_following_scan_entries e
         JOIN relationship_following_scan_runs r ON r.id=e.run_id
         WHERE e.id=?1 AND r.account=?2",
        params![command.entry_id, ACCOUNT],
        |r| Ok((r.get::<_,i64>(0)?,r.get::<_,i64>(1)?,r.get::<_,String>(2)?,
            r.get::<_,String>(3)?,r.get::<_,String>(4)?)),
    ).optional().map_err(sql)?;
    let Some((entry_id, run_id, uid, target, evidence)) = entry else {
        return Err(conflict("扫描条目不存在"));
    };
    let entry_conflict: bool = tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM relationship_cleanup_marks WHERE entry_id=?1 AND uid<>?2)",
        params![entry_id, uid], |r| r.get(0),
    ).map_err(sql)?;
    if entry_conflict {
        return Err(conflict("扫描条目已被其他 UID 标记，拒绝覆盖"));
    }
    let existing = tx.query_row(
        "SELECT review_state,human_group,cleanup_decision,whitelist,note,updated_at,updated_by
         FROM relationship_cleanup_marks WHERE account=?1 AND uid=?2",
        params![ACCOUNT, uid],
        |r| Ok(MarkRow{
            review_state:r.get(0)?,human_group:r.get(1)?,cleanup_decision:r.get(2)?,
            whitelist:r.get::<_,i64>(3)?!=0,note:r.get(4)?,updated_at:r.get(5)?,updated_by:r.get(6)?,
        }),
    ).optional().map_err(sql)?.unwrap_or_else(MarkRow::unreviewed);
    let final_mark = MarkRow {
        review_state: command.review_state.clone().unwrap_or_else(|| existing.review_state.clone()),
        human_group: command.human_group.clone().or(existing.human_group.clone()),
        cleanup_decision: command.cleanup_decision.clone().unwrap_or_else(|| existing.cleanup_decision.clone()),
        whitelist: command.whitelist.unwrap_or(existing.whitelist),
        note: command.note.clone().unwrap_or_else(|| existing.note.clone()),
        updated_at: Some(Utc::now().to_rfc3339()),
        updated_by: Some(command.actor.clone()),
    };
    if final_mark.cleanup_decision == "approved"
        && !matches!(final_mark.review_state.as_str(), "confirmed" | "corrected")
    {
        return Err(conflict("批准清理前必须先人工确认或修正机器分组"));
    }
    if final_mark.whitelist && final_mark.cleanup_decision == "approved" {
        return Err(conflict("白名单账号不能同时批准清理"));
    }
    let now = Utc::now().to_rfc3339();
    tx.execute(
        "INSERT INTO relationship_cleanup_marks(account,uid,target,entry_id,run_id,review_state,human_group,
            cleanup_decision,whitelist,note,updated_at,updated_by)
         VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12)
         ON CONFLICT(account,uid) DO UPDATE SET target=excluded.target,entry_id=excluded.entry_id,
            run_id=excluded.run_id,review_state=excluded.review_state,human_group=excluded.human_group,
            cleanup_decision=excluded.cleanup_decision,whitelist=excluded.whitelist,note=excluded.note,
            updated_at=excluded.updated_at,updated_by=excluded.updated_by",
        params![ACCOUNT,uid,target,entry_id,run_id,final_mark.review_state,final_mark.human_group,
            final_mark.cleanup_decision,if final_mark.whitelist{1}else{0},final_mark.note,now,command.actor],
    ).map_err(sql)?;
    let evidence_json = serde_json::from_str::<Value>(&evidence).unwrap_or(Value::Null);
    let (machine_group, machine_reasons) = machine_group(&target, &evidence_json);
    let detail = json!({"before":mark_json(&existing),"after":mark_json(&final_mark),
        "machine_group":machine_group,"machine_reasons":machine_reasons});
    audit(&tx, Some(entry_id), Some(run_id), None, Some(&uid), Some(&target), "review_mark", &command.actor, detail)
        .map_err(sql)?;
    tx.commit().map_err(sql)?;
    Ok(json!({"status":"marked","entry_id":entry_id,"run_id":run_id,"uid":uid,"target":target,
        "machine_group":machine_group,"review":mark_json(&final_mark)}))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct BatchCommand {
    actor: String,
    #[serde(default)]
    run_id: Option<i64>,
    entry_ids: Vec<i64>,
}

pub(crate) async fn create_batch(
    State(app): State<Arc<App>>,
    headers: HeaderMap,
    Json(command): Json<BatchCommand>,
) -> ApiResult<Json<Value>> {
    crate::same_host(&app, &headers)?;
    if !app.daily {
        return Err(invalid(StatusCode::FORBIDDEN, "关系清理仅在原日常工作台办理"));
    }
    let value = crate::pool::spawn_blocking(move || {
        let _write_role = crate::pool::enter_http_write_role("POST /api/relationship-cleanup/batches");
        let mut c = crate::connection(&app.db)?;
        if !valid_actor(&command.actor) {
            return Err(conflict("缺有效操作者"));
        }
        if command.entry_ids.is_empty() || command.entry_ids.len() > 100 {
            return Err(bad("批次必须选择 1-100 个扫描条目"));
        }
        let mut ids = command.entry_ids.clone();
        ids.sort_unstable();
        ids.dedup();
        if ids.len() != command.entry_ids.len() || ids.iter().any(|id| *id <= 0) {
            return Err(bad("批次条目不能重复或非法"));
        }
        let run_id = match command.run_id {
            Some(id) => id,
            None => latest_run_id(&c).map_err(sql)?.ok_or_else(|| conflict("还没有扫描台账"))?,
        };
        enqueue_batch(&mut c, &app.reader, run_id, &command.actor, None, Some(ids))
    })
    .await
    .map_err(anyhow::Error::from)??;
    Ok(Json(value))
}

fn unfollow_detail_json(r: &rusqlite::Row<'_>, linkage: &str) -> rusqlite::Result<Value> {
    let request: Option<String> = r.get(10)?;
    let before: Option<String> = r.get(11)?;
    let readback: Option<String> = r.get(12)?;
    Ok(json!({
        "batch_id":r.get::<_,Option<i64>>(0)?,
        "task":r.get::<_,Option<i64>>(1)?,
        "state":r.get::<_,Option<String>>(2)?,
        "reason":r.get::<_,Option<String>>(3)?,
        "detail":r.get::<_,Option<String>>(4)?,
        "due_at":r.get::<_,Option<String>>(5)?,
        "deadline":r.get::<_,Option<String>>(6)?,
        "claimed_at":r.get::<_,Option<String>>(7)?,
        "finished_at":r.get::<_,Option<String>>(8)?,
        "retry_count":r.get::<_,Option<i64>>(9)?,
        "request_evidence":request.and_then(|v|serde_json::from_str::<Value>(&v).ok()),
        "before_state":before.and_then(|v|serde_json::from_str::<Value>(&v).ok()),
        "last_readback":readback.and_then(|v|serde_json::from_str::<Value>(&v).ok()),
        "confirmed_at":r.get::<_,Option<String>>(13)?,
        "linkage":linkage,
    }))
}

fn unfollow_evidence_for_entry(
    c: &Connection,
    entry_id: i64,
    uid: &str,
    target: &str,
) -> rusqlite::Result<Option<Value>> {
    let batched = c.query_row(
        "SELECT b.batch_id,q.task,q.state,q.reason,q.detail,q.due_at,q.deadline,q.claimed_at,q.finished_at,
            q.retry_count,q.request_evidence,a.before_state,a.last_readback,a.confirmed_at
         FROM relationship_following_scan_batch_items b
         LEFT JOIN relationship_unfollow_queue q ON q.task=b.task
         LEFT JOIN relationship_manual_actions a ON a.task=q.task
         WHERE b.entry_id=?1",
        [entry_id],
        |r| unfollow_detail_json(r, "scan_batch"),
    ).optional()?;
    if batched.is_some() {
        return Ok(batched);
    }
    const HISTORY_COLUMNS: &str = "SELECT NULL,q.task,q.state,q.reason,q.detail,q.due_at,q.deadline,q.claimed_at,q.finished_at,
        q.retry_count,q.request_evidence,a.before_state,a.last_readback,a.confirmed_at
        FROM relationship_unfollow_queue q
        LEFT JOIN relationship_manual_actions a ON a.task=q.task";
    let by_uid = c.query_row(
        &format!("{HISTORY_COLUMNS} WHERE q.uid=?1 ORDER BY q.task DESC LIMIT 1"),
        [uid],
        |r| unfollow_detail_json(r, "uid_history"),
    ).optional()?;
    if by_uid.is_some() {
        return Ok(by_uid);
    }
    c.query_row(
        &format!("{HISTORY_COLUMNS} WHERE q.target=?1 ORDER BY q.task DESC LIMIT 1"),
        [target],
        |r| unfollow_detail_json(r, "target_history"),
    ).optional()
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct EvidenceQuery {
    entry_id: i64,
}

pub(crate) async fn evidence(
    State(app): State<Arc<App>>,
    headers: HeaderMap,
    Query(query): Query<EvidenceQuery>,
) -> ApiResult<Json<Value>> {
    crate::same_host(&app, &headers)?;
    let c = crate::connection_read(&app.db)?;
    let row = c.query_row(
        "SELECT e.id,e.run_id,e.uid,e.screen_name,e.followback,e.scanned_at,e.evidence,m.review_state,
            m.human_group,m.cleanup_decision,m.whitelist,m.note,m.updated_at,m.updated_by
         FROM relationship_following_scan_entries e
         LEFT JOIN relationship_cleanup_marks m ON m.account=?2 AND m.uid=e.uid
         WHERE e.id=?1",
        params![query.entry_id, ACCOUNT],
        |r| Ok((
            r.get::<_,i64>(0)?,r.get::<_,i64>(1)?,r.get::<_,String>(2)?,r.get::<_,String>(3)?,
            r.get::<_,String>(4)?,r.get::<_,String>(5)?,r.get::<_,String>(6)?,
            r.get::<_,Option<String>>(7)?,r.get::<_,Option<String>>(8)?,r.get::<_,Option<String>>(9)?,
            r.get::<_,Option<i64>>(10)?,r.get::<_,Option<String>>(11)?,r.get::<_,Option<String>>(12)?,
            r.get::<_,Option<String>>(13)?,
        )),
    ).optional().map_err(sql)?;
    let Some((entry_id,run_id,uid,target,followback,scanned_at,scan_evidence,
        review_state,human_group,decision,whitelist,note,updated_at,updated_by)) = row else {
        return Err(conflict("扫描条目不存在"));
    };
    let scan_evidence = serde_json::from_str::<Value>(&scan_evidence).unwrap_or(Value::Null);
    let queue = unfollow_evidence_for_entry(&c, entry_id, &uid, &target).map_err(sql)?;
    let mut audit_q = c.prepare(
        "SELECT seq,batch_id,action,actor,at,detail FROM relationship_cleanup_audit
         WHERE entry_id=?1 ORDER BY seq DESC LIMIT 50",
    ).map_err(sql)?;
    let audit_rows = audit_q.query_map([entry_id], |r| {
        let detail: String = r.get(5)?;
        Ok(json!({"seq":r.get::<_,i64>(0)?,"batch_id":r.get::<_,Option<i64>>(1)?,
            "action":r.get::<_,String>(2)?,"actor":r.get::<_,String>(3)?,"at":r.get::<_,String>(4)?,
            "detail":serde_json::from_str::<Value>(&detail).unwrap_or(Value::Null)}))
    }).map_err(sql)?.collect::<rusqlite::Result<Vec<_>>>().map_err(sql)?;
    Ok(Json(json!({
        "entry":{"id":entry_id,"run_id":run_id,"uid":uid,"screen_name":target,"followback":followback,
            "scanned_at":scanned_at,"scan_evidence":scan_evidence,
            "review":{"review_state":review_state.unwrap_or_else(||"unreviewed".into()),
                "human_group":human_group,"cleanup_decision":decision.unwrap_or_else(||"undecided".into()),
                "whitelist":whitelist.unwrap_or(0)!=0,"note":note.unwrap_or_default(),
                "updated_at":updated_at,"updated_by":updated_by}},
        "unfollow":queue,
        "audit":audit_rows,
    })))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn evidence_history_db() -> Connection {
        let c = Connection::open_in_memory().unwrap();
        c.execute_batch("CREATE TABLE role_work(id INTEGER PRIMARY KEY)").unwrap();
        crate::relationship::schema(&c).unwrap();
        c
    }

    #[test]
    fn evidence_falls_back_to_uid_target_unfollow_history() {
        let c = evidence_history_db();
        c.execute_batch(
            r#"INSERT INTO relationship_following_scan_runs(id,account,handle,state,created_at,updated_at,
                expected_count,unique_count,scanned_count,malformed_count,finished_at)
             VALUES(9,'@ymtuanlive','ymtuanlive','complete','2026-12-27T20:00:00+00:00',
                '2026-12-27T20:00:00+00:00',1,1,1,0,'2026-12-27T20:00:00+00:00');
             INSERT INTO relationship_following_scan_entries(id,run_id,position,uid,screen_name,followback,scanned_at,page_index,evidence)
             VALUES(91,9,1,'9988776655','histcase','yes','2026-12-27T20:00:01+00:00',1,'{}');
             INSERT INTO role_work(id) VALUES(81063);
             INSERT INTO relationship_cases(task,account,target,intent,source,rationale)
             VALUES(81063,'@ymtuanlive','histcase','unfollow_review','https://x.com/histcase','history');
             INSERT INTO relationship_manual_actions(task,account,target,intent,actor,uid,prepared_at,before_state,last_readback,confirmed_at)
             VALUES(81063,'@ymtuanlive','histcase','unfollow_review','采集','9988776655',
                '2026-12-27T20:38:53+00:00','{"viewer_relationship":"following"}',
                '{"viewer_relationship":"not_following","observed_at":"2026-12-27T20:38:54Z"}',
                '2026-12-27T20:38:54Z');
             INSERT INTO relationship_unfollow_queue(task,original_task,original_observation,uid,target,
                due_at,deadline,created_at,state,finished_at,reason,request_evidence,origin_kind)
             VALUES(81063,81000,81001,'9988776655','histcase',
                '2026-12-27T20:38:53+00:00','2026-12-28T20:38:53+00:00','2026-12-27T20:38:53+00:00',
                'confirmed','2026-12-27T20:38:54+00:00','relationship_readback_confirmed',
                '[{"stage":"prepare"}]','manual_follow');"#,
        ).unwrap();

        let got = unfollow_evidence_for_entry(&c, 91, "9988776655", "histcase")
            .unwrap()
            .expect("历史 confirmed unfollow 应按 uid/target 聚合到证据端点");
        assert_eq!(got["batch_id"], Value::Null);
        assert_eq!(got["linkage"], "uid_history");
        assert_eq!(got["task"], 81063);
        assert_eq!(got["state"], "confirmed");
        assert_eq!(got["reason"], "relationship_readback_confirmed");
        assert_eq!(got["confirmed_at"], "2026-12-27T20:38:54Z");
        assert_eq!(got["last_readback"]["viewer_relationship"], "not_following");
        assert_eq!(got["request_evidence"][0]["stage"], "prepare");
        let by_target = unfollow_evidence_for_entry(&c, 92, "different-uid", "histcase")
            .unwrap()
            .expect("uid 不匹配但 target 匹配时仍应回查历史 unfollow");
        assert_eq!(by_target["linkage"], "target_history");
        assert_eq!(by_target["task"], 81063);
        assert!(unfollow_evidence_for_entry(&c, 92, "no-such-uid", "nobody").unwrap().is_none());

        c.execute_batch(
            "INSERT INTO relationship_following_scan_batches(id,run_id,actor,created_at,requested_limit,status)
             VALUES(7,9,'CEO','2026-12-27T20:39:00+00:00',20,'open');
             INSERT INTO relationship_following_scan_batch_items(batch_id,run_id,entry_id,task,uid,target,created_at)
             VALUES(7,9,91,81063,'9988776655','histcase','2026-12-27T20:39:00+00:00');",
        ).unwrap();
        let batched = unfollow_evidence_for_entry(&c, 91, "9988776655", "histcase")
            .unwrap()
            .expect("scan batch item 必须保持精确链路");
        assert_eq!(batched["linkage"], "scan_batch");
        assert_eq!(batched["batch_id"], 7);
    }

    #[test]
    fn machine_groups_are_conservative_and_explainable() {
        let empty = json!({"source":"following_graphql"});
        assert_eq!(machine_group("govnews", &empty).0, "institution");
        assert_eq!(machine_group("bestdeals", &empty).0, "marketing");
        assert_eq!(machine_group("abc123456", &empty).0, "zombie");
        assert_eq!(machine_group("alice", &empty).0, "insufficient");
        let profile = json!({"profile":{"followers_count":20,"statuses_count":9,"description":"coffee and books"}});
        assert_eq!(machine_group("alice", &profile).0, "normal");
    }
}
