use crate::{connection, same_host, ApiResult, App};
use anyhow::Result;
use axum::{extract::State, http::HeaderMap, Json};
use rusqlite::{Connection, OptionalExtension};
use serde_json::{json, Value};
use std::sync::Arc;

const BASELINE_DAYS: usize = 7;
const OBSERVATION_DAYS: usize = 7;
const REFERENCE_BASELINE_END: &str = "2026-12-14";
const EFFECTIVE_DAY: Option<&str> = Some("2026-12-16");

fn median(mut values: Vec<i64>) -> Option<i64> {
    if values.is_empty() {
        return None;
    }
    values.sort_unstable();
    let mid = values.len() / 2;
    if values.len() % 2 == 0 {
        Some((values[mid - 1] + values[mid]) / 2)
    } else {
        Some(values[mid])
    }
}

fn p90(values: &[i64]) -> Option<i64> {
    if values.is_empty() {
        return None;
    }
    let rank = (values.len() * 9).div_ceil(10).max(1) - 1;
    Some(values[rank.min(values.len() - 1)])
}

fn beijing_today() -> String {
    let now = chrono::Utc::now().with_timezone(&chrono::FixedOffset::east_opt(8 * 3600).unwrap());
    now.format("%Y-%m-%d").to_string()
}

fn complete_days_before(anchor: &str, days: usize) -> Result<Vec<String>> {
    let end = chrono::NaiveDate::parse_from_str(anchor, "%Y-%m-%d")? - chrono::Duration::days(1);
    let mut out = Vec::new();
    for offset in (0..days).rev() {
        out.push((end - chrono::Duration::days(offset as i64)).format("%Y-%m-%d").to_string());
    }
    Ok(out)
}

fn complete_days_through(anchor: &str, days: usize) -> Result<Vec<String>> {
    let Some(effective_day) = EFFECTIVE_DAY else {
        return Ok(Vec::new());
    };
    let start = chrono::NaiveDate::parse_from_str(effective_day, "%Y-%m-%d")?;
    let end = chrono::NaiveDate::parse_from_str(anchor, "%Y-%m-%d")? - chrono::Duration::days(1);
    if end < start {
        return Ok(Vec::new());
    }
    let mut out = Vec::new();
    let span = (end - start).num_days() + 1;
    let lead = (span - days as i64).max(0);
    for offset in (0..days.min(span as usize)).rev() {
        out.push((end - chrono::Duration::days(offset as i64 + lead)).format("%Y-%m-%d").to_string());
    }
    Ok(out)
}

fn table_columns(c: &Connection, table: &str) -> Result<std::collections::BTreeSet<String>> {
    let mut q = c.prepare(&format!("PRAGMA table_info({table})"))?;
    let rows = q.query_map([], |r| r.get::<_, String>(1))?;
    let mut out = std::collections::BTreeSet::new();
    for row in rows { out.insert(row?); }
    Ok(out)
}

fn table_exists(c: &Connection, table: &str) -> Result<bool> {
    let found: Option<i64> = c
        .query_row(
            "SELECT 1 FROM sqlite_master WHERE type='table' AND name=?1",
            [table],
            |r| r.get(0),
        )
        .optional()?;
    Ok(found.is_some())
}

#[derive(Debug, Default)]
struct WindowMetrics {
    days: Vec<String>,
    business_units: Option<i64>,
    forced_interventions: i64,
    units_with_intervention: i64,
    traceable_handoffs: i64,
    all_handoffs: i64,
    handoff_minutes: Vec<i64>,
    on_time: i64,
    on_time_total: i64,
    messages: i64,
    hard_errors: Option<i64>,
    false_blocks: Option<i64>,
    wrong_version_sends: Option<i64>,
    duplicate_sends: Option<i64>,
    canceled_restarts: Option<i64>,
    missing: Vec<String>,
}

fn collect_window(c: &Connection, days: Vec<String>) -> Result<WindowMetrics> {
    let mut out = WindowMetrics { days, ..Default::default() };
    if out.days.is_empty() {
        out.missing.push("观察窗未生效：没有完整业务日样本".into());
        return Ok(out);
    }
    if table_exists(c, "plan_items")? {
        let placeholders = vec!["?"; out.days.len()].join(",");
        let sql = format!(
            "SELECT COUNT(*) FROM plan_items WHERE business_day IN ({placeholders})
             AND NOT EXISTS (SELECT 1 FROM plan_item_versions v
               WHERE v.plan_item_id=plan_items.plan_item_id AND v.version=plan_items.current_version
                 AND json_extract(v.snapshot,'$.withdrawn') IN (1,'true',1.0))"
        );
        let mut stmt = c.prepare(&sql)?;
        let params: Vec<&str> = out.days.iter().map(String::as_str).collect();
        out.business_units = Some(stmt.query_row(rusqlite::params_from_iter(params), |r| r.get(0))?);
    } else {
        out.missing.push("plan_items：没有创作清单，业务单分母记未知".into());
    }
    if table_exists(c, "writing_handoffs")? {
        let placeholders = vec!["?"; out.days.len()].join(",");
        let sql = format!(
            "SELECT COUNT(*),
                    SUM(CASE WHEN EXISTS(SELECT 1 FROM writing_handoff_events e
                          WHERE e.handoff_id=h.handoff_id AND e.action IN ('record_proof','sign_off','ceo_register')) THEN 1 ELSE 0 END)
             FROM writing_handoffs h WHERE h.day IN ({placeholders})"
        );
        let mut stmt = c.prepare(&sql)?;
        let params: Vec<&str> = out.days.iter().map(String::as_str).collect();
        let (all, traceable): (i64, Option<i64>) = stmt.query_row(rusqlite::params_from_iter(params), |r| {
            Ok((r.get(0)?, r.get(1)?))
        })?;
        out.all_handoffs = all;
        out.traceable_handoffs = traceable.unwrap_or(0);
        let sql = format!(
            "SELECT e.action,e.actor,e.at,
                    (SELECT MIN(e2.at) FROM writing_handoff_events e2
                     WHERE e2.handoff_id=e.handoff_id AND e2.at>=e.at AND e2.action<>e.action)
             FROM writing_handoff_events e
             JOIN writing_handoffs h ON h.handoff_id=e.handoff_id
             WHERE h.day IN ({placeholders})"
        );
        let mut events = c.prepare(&sql)?;
        let params: Vec<&str> = out.days.iter().map(String::as_str).collect();
        let rows = events
            .query_map(rusqlite::params_from_iter(params), |r| {
                Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?, r.get::<_, String>(2)?, r.get::<_, Option<String>>(3)?))
            })?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        for (action, actor, at, next) in rows {
            if matches!(action.as_str(), "submit_for_review" | "record_proof" | "sign_off" | "ceo_register") {
                out.messages += 1;
            }
            if let Some(next) = next {
                let start = chrono::DateTime::parse_from_rfc3339(&at).ok();
                let end = chrono::DateTime::parse_from_rfc3339(&next).ok();
                if let (Some(start), Some(end)) = (start, end) {
                    out.handoff_minutes.push((end - start).num_seconds().max(0) / 60);
                }
            }
            if actor.contains("站长") && !matches!(action.as_str(), "sign_off" | "ceo_register") {
                out.forced_interventions += 1;
            }
        }
        out.units_with_intervention = c
            .query_row(
                "SELECT COUNT(DISTINCT h.handoff_id) FROM writing_handoffs h
                 JOIN writing_handoff_events e ON e.handoff_id=h.handoff_id
                 WHERE h.day IN (SELECT value FROM json_each(?1)) AND e.actor LIKE '%站长%'",
                [json!(out.days).to_string()],
                |r| r.get(0),
            )
            .unwrap_or(0);
        let notices: i64 = c.query_row(
            "SELECT COUNT(*) FROM writing_handoff_notifications n JOIN writing_handoffs h
             ON h.handoff_id=n.handoff_id WHERE h.day IN (SELECT value FROM json_each(?1))",
            [json!(out.days).to_string()],
            |r| r.get(0),
        )?;
        out.messages += notices;
    } else {
        out.missing.push("writing_handoffs：当前版本尚无移交记录，交接分母记未知".into());
    }
    if table_exists(c, "draft_fact_checks")? {
        let placeholders = vec!["?"; out.days.len()].join(",");
        let sql = format!(
            "SELECT COUNT(*) FROM draft_fact_checks f
             JOIN draft_versions v ON v.day=f.day AND v.fact=f.fact AND v.channel=f.channel AND v.rev=f.rev
             WHERE f.day IN ({placeholders})"
        );
        let mut stmt = c.prepare(&sql)?;
        let params: Vec<&str> = out.days.iter().map(String::as_str).collect();
        out.hard_errors = Some(stmt.query_row(rusqlite::params_from_iter(params), |r| r.get(0))?);
    } else {
        out.missing.push("draft_fact_checks：无法取得结构化硬错记录，硬错数记未知".into());
    }
    if table_exists(c, "browser_extension_jobs")? && table_columns(c, "browser_extension_jobs")?.contains("reason") {
        let placeholders = vec!["?"; out.days.len()].join(",");
        let sql = format!(
            "SELECT
               SUM(CASE WHEN reason IN ('wrong_revision','stale_revision') THEN 1 ELSE 0 END),
               SUM(CASE WHEN reason IN ('duplicate_publish','resend_confirmed') THEN 1 ELSE 0 END),
               SUM(CASE WHEN reason='restart_after_cancel' THEN 1 ELSE 0 END),
               SUM(CASE WHEN reason='false_block' THEN 1 ELSE 0 END)
             FROM browser_extension_jobs WHERE day IN ({placeholders})"
        );
        let mut stmt = c.prepare(&sql)?;
        let params: Vec<&str> = out.days.iter().map(String::as_str).collect();
        let (wrong, duplicate, restart, false_block): (Option<i64>, Option<i64>, Option<i64>, Option<i64>) =
            stmt.query_row(rusqlite::params_from_iter(params), |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)))?;
        out.wrong_version_sends = wrong;
        out.duplicate_sends = duplicate;
        out.canceled_restarts = restart;
        out.false_blocks = false_block;
    } else {
        out.missing.push("browser_extension_jobs：无法统计错版、重复外发和取消后重启".into());
    }
    if table_exists(c, "short_schedule_authorizations")? {
        let placeholders = vec!["?"; out.days.len()].join(",");
        let sql = format!(
            "SELECT SUM(CASE WHEN state IN ('confirmed','published') THEN 1 ELSE 0 END),
                    COUNT(*)
             FROM short_schedule_authorizations WHERE day IN ({placeholders})"
        );
        let mut stmt = c.prepare(&sql)?;
        let params: Vec<&str> = out.days.iter().map(String::as_str).collect();
        let (_, total): (Option<i64>, i64) = stmt.query_row(rusqlite::params_from_iter(params), |r| Ok((r.get(0)?, r.get(1)?)))?;
        out.on_time_total = total;
        out.missing.push("short_schedule_authorizations：缺逐单到期与完成时刻，按时完成数记未知".into());
    } else {
        out.missing.push("short_schedule_authorizations：缺到期与完成时刻，按时完成率记未知".into());
    }
    Ok(out)
}

fn rate(numerator: i64, denominator: i64) -> Option<f64> {
    if denominator <= 0 {
        None
    } else {
        Some(numerator as f64 * 100.0 / denominator as f64)
    }
}

fn to_json(m: &WindowMetrics) -> Value {
    let mut sorted_minutes = m.handoff_minutes.clone();
    sorted_minutes.sort_unstable();
    json!({
        "days": m.days,
        "day_count": m.days.len(),
        "business_unit_denominator": m.business_units,
        "forced_intervention_count": m.forced_interventions,
        "forced_intervention_rate_percent": match m.business_units {
            Some(total) if m.forced_interventions > 0 => rate(m.units_with_intervention, total),
            _ => None,
        },
        "traceable_handoffs": m.traceable_handoffs,
        "all_handoffs": m.all_handoffs,
        "traceable_handoff_rate_percent": rate(m.traceable_handoffs, m.all_handoffs),
        "delivery_minutes": {
            "median": median(m.handoff_minutes.clone()),
            "p90": p90(&sorted_minutes),
            "sample_count": m.handoff_minutes.len(),
        },
        "on_time": {
            "completed": None::<i64>,
            "total": m.on_time_total,
            "rate_percent": None::<f64>,
            "note": "仅授权状态，不作为准时完成；缺逐单到期与完成时刻时 completed 为 null",
        },
        "messages_per_unit": match m.business_units {
            Some(total) if total > 0 => Some(m.messages as f64 / total as f64),
            _ => None,
        },
        "hard_errors": m.hard_errors,
        "false_blocks": m.false_blocks,
        "wrong_version_sends": m.wrong_version_sends,
        "duplicate_sends": m.duplicate_sends,
        "canceled_restarts": m.canceled_restarts,
        "missing": m.missing,
    })
}

fn view(c: &Connection, anchor: &str) -> Result<Value> {
    let baseline_days = match EFFECTIVE_DAY {
        Some(day) => complete_days_before(day, BASELINE_DAYS)?,
        None => complete_days_before(REFERENCE_BASELINE_END, BASELINE_DAYS)?,
    };
    let baseline = collect_window(c, baseline_days)?;
    let observation = collect_window(c, complete_days_through(anchor, OBSERVATION_DAYS)?)?;
    let baseline_rate = baseline.business_units.and_then(|total| rate(baseline.units_with_intervention, total));
    let observation_rate = observation.business_units.and_then(|total| rate(observation.units_with_intervention, total));
    let improvement = match (baseline_rate, observation_rate) {
        (Some(b), Some(o)) if b > 0.0 => Some((b - o) / b * 100.0),
        (Some(_), Some(o)) if o == 0.0 => Some(0.0),
        _ => None,
    };
    let mut notes = Vec::new();
    if baseline.days.len() < BASELINE_DAYS || observation.days.len() < OBSERVATION_DAYS {
        notes.push("完整 7 日不足：按当前已有完整业务日观察，不等待凑满天数".to_owned());
    }
    if baseline.business_units == Some(0) {
        notes.push("基线业务单分母为 0：被迫介入率不适用".to_owned());
    }
    if baseline.business_units.is_none() {
        notes.push("基线业务单分母未知：不把未启用样本写成 0".to_owned());
    }
    notes.extend(baseline.missing.clone());
    notes.extend(observation.missing.clone());
    notes.push("看不到的人工纠错不记零；仅统计已有原单与原因记录".to_owned());
    Ok(json!({
        "schema": "writing_effect_metrics_v1",
        "anchor_business_day": anchor,
        "effective_day": EFFECTIVE_DAY,
        "timezone": "Asia/Shanghai",
        "window_definition": {
            "baseline": "固定生效日之前连续 7 个完整北京日",
            "observation": "从生效日到锚点日前一天，最多连续 7 个完整北京日；未到生效日时为空",
            "incomplete_current_day_excluded": true,
            "sample_count": baseline.days.len(),
            "observation_sample_count": observation.days.len(),
        },
        "baseline": to_json(&baseline),
        "observation": to_json(&observation),
        "forced_intervention_improvement_percent": improvement,
        "target": "较基线下降一半；基线为零时保持零；分母为零时不适用",
        "notes": notes,
    }))
}

#[cfg(test)]
pub(crate) fn view_for_test(c: &Connection, anchor: &str) -> Result<Value> {
    view(c, anchor)
}

pub async fn read(
    State(app): State<Arc<App>>,
    h: HeaderMap,
) -> ApiResult<Json<Value>> {
    same_host(&app, &h)?;
    let c = connection(&app.db)?;
    let anchor = beijing_today();
    Ok(Json(view(&c, &anchor)?))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn metrics_expose_denominators_and_do_not_fabricate_missing_history() {
        let c = crate::connection(std::path::Path::new(":memory:")).unwrap();
        let out = view_for_test(&c, "2026-12-15").unwrap();
        assert_eq!(out["schema"], "writing_effect_metrics_v1");
        assert_eq!(out["baseline"]["day_count"], 7, "历史参考窗口按固定日期回读，但不视为正式生效");
        assert_eq!(out["observation"]["day_count"], 0, "生效日当天未完成，观察窗为空");
        assert_eq!(out["baseline"]["business_unit_denominator"], 0);
        assert!(out["baseline"]["forced_intervention_rate_percent"].is_null());
        assert!(out["notes"].as_array().unwrap().iter().any(|n| n.as_str().unwrap_or_default().contains("分母为 0")));
        assert!(out["notes"].as_array().unwrap().iter().any(|n| n.as_str().unwrap_or_default().contains("看不到的人工纠错")));
    }

    #[test]
    fn forced_intervention_rate_uses_unique_units_and_labels_missing_evidence() {
        let c = crate::connection(std::path::Path::new(":memory:")).unwrap();
        for day in ["2026-12-01", "2026-12-02", "2026-12-03", "2026-12-04"] {
            c.execute("INSERT INTO plan_items(plan_item_id,business_day,request_key,created_at,created_by,current_version) VALUES (?1,?2,?3,'2026-12-01T00:00:00Z','哈基米',1)", [format!("P-{day}"), day.to_owned(), format!("rk-{day}")]).unwrap();
        }
        c.execute_batch(
            "CREATE TABLE IF NOT EXISTS writing_handoffs(handoff_id TEXT PRIMARY KEY,day TEXT NOT NULL,kind TEXT NOT NULL,source_task INTEGER NOT NULL,request_key TEXT NOT NULL,fact TEXT NOT NULL,channel TEXT NOT NULL,review_revision INTEGER NOT NULL,final_revision INTEGER,state TEXT NOT NULL,created_at TEXT NOT NULL,updated_at TEXT NOT NULL);
             CREATE TABLE IF NOT EXISTS writing_handoff_events(handoff_id TEXT NOT NULL,seq INTEGER NOT NULL,action TEXT NOT NULL,actor TEXT NOT NULL,revision INTEGER,request_key TEXT NOT NULL,at TEXT NOT NULL,body TEXT NOT NULL,PRIMARY KEY(handoff_id,seq));
             CREATE TABLE IF NOT EXISTS writing_handoff_notifications(notification_id TEXT PRIMARY KEY,handoff_id TEXT NOT NULL,action TEXT NOT NULL,recipient TEXT NOT NULL,request_key TEXT NOT NULL,target_task INTEGER,created_at TEXT NOT NULL);
             INSERT INTO writing_handoffs VALUES ('H-1','2026-12-01','writing',1,'rk-1','P-1','x',1,NULL,'registered','2026-12-01T01:00:00Z','2026-12-01T01:00:00Z');
             INSERT INTO writing_handoff_events VALUES ('H-1',1,'submit_for_review','写手',1,'rk-1','2026-12-01T01:00:00Z','{}');
             INSERT INTO writing_handoff_events VALUES ('H-1',2,'record_proof','站长（催交）',1,'rk-1','2026-12-01T01:10:00Z','{}');
             INSERT INTO writing_handoff_events VALUES ('H-1',3,'sign_off','哈基米',1,'rk-1','2026-12-01T01:20:00Z','{}');",
        )
        .unwrap();
        let out = view_for_test(&c, "2026-12-15").unwrap();
        assert_eq!(out["baseline"]["business_unit_denominator"], 0);
        assert_eq!(out["baseline"]["forced_intervention_count"], 0);
        assert!(out["baseline"]["forced_intervention_rate_percent"].is_null());
        assert!(out["observation"]["forced_intervention_rate_percent"].is_null());
        assert!(out["forced_intervention_improvement_percent"].is_null());
        assert!(out["observation"]["on_time"]["rate_percent"].is_null());
    }
}
