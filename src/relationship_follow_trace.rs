use super::super::{manual_status,sql};
use crate::ApiResult;
use chrono::{DateTime,Duration,Utc};
use rusqlite::{params,Connection,OptionalExtension};
use serde::Deserialize;
use serde_json::{json,Value};

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct ClickObservation { tab_id:i64, document_id:String, observed_at:DateTime<Utc> }

pub(super) fn schema(c:&Connection)->anyhow::Result<()> {
    c.execute_batch("CREATE TABLE IF NOT EXISTS relationship_follow_execution_trace(
        task INTEGER PRIMARY KEY REFERENCES relationship_follow_queue(task),
        clicked_at TEXT, click_received_at TEXT, finished_at TEXT, body TEXT
    );")?;
    Ok(())
}

pub(super) fn record_click(c:&Connection,task:i64,now:DateTime<Utc>,click:&ClickObservation)->ApiResult<bool>{
    let release:Option<String>=c.query_row("SELECT click_released_at FROM relationship_follow_auto WHERE task=?1",
        [task],|r|r.get::<_,Option<String>>(0)).optional().map_err(sql)?.flatten();
    let Some(release)=release.as_deref().and_then(|s|DateTime::parse_from_rfc3339(s).ok()) else{return Ok(false);};
    let browser=manual_status(c,task)?.unwrap_or_default()["before"]["browser"].clone();
    if browser["tab_id"]!=click.tab_id||browser["document_id"]!=click.document_id||
        click.observed_at+Duration::seconds(2)<release.with_timezone(&Utc)||click.observed_at>now+Duration::seconds(2)||
        now-click.observed_at>Duration::minutes(2) {
        return Ok(false);
    }
    Ok(c.execute("INSERT INTO relationship_follow_execution_trace(task,clicked_at,click_received_at)
        VALUES(?1,?2,?3) ON CONFLICT(task) DO UPDATE SET clicked_at=excluded.clicked_at,
        click_received_at=excluded.click_received_at WHERE clicked_at IS NULL",
        params![task,click.observed_at.to_rfc3339(),now.to_rfc3339()]).map_err(sql)?>0)
}

fn pick<'a>(v:&'a Value, choices:&[&str])->Option<&'a str>{
    v.as_str().filter(|s|choices.contains(s))
}

fn pacing(raw:&Value)->Option<Value>{
    let obj=raw.get("pacing")?.as_object()?;
    let cfg=obj.get("config").and_then(Value::as_object)?;
    let number=|k:&str,max:i64|cfg.get(k).and_then(Value::as_i64).filter(|v|*v>=0&&*v<=max);
    let events=obj.get("events").and_then(Value::as_array)?;
    if events.len()>64{return None;}
    let events=events.iter().filter_map(|event|{
        let e=event.as_object()?;
        let kind=e.get("kind").and_then(Value::as_str).filter(|s|matches!(*s,"growth_navigation"|"growth_profile_navigation"|"follow_profile_navigation"|"follow_click"))?;
        let at=e.get("scheduled_at").and_then(Value::as_str).filter(|s|DateTime::parse_from_rfc3339(s).is_ok())?;
        Some(json!({"kind":kind,"scheduled_at":at,"wait_ms":e.get("wait_ms").and_then(Value::as_u64).filter(|v|*v<=3_600_000),
            "profile":e.get("profile").and_then(Value::as_str).filter(|s|s.len()<=32)}))
    }).collect::<Vec<_>>();
    Some(json!({"config":{"parameter_version":cfg.get("parameter_version").and_then(Value::as_i64),
        "minimum_interval_seconds":number("minimum_interval_seconds",60),
        "jitter_max_seconds":number("jitter_max_seconds",60),
        "profile_min_gap_seconds":number("profile_min_gap_seconds",120),
        "hourly_x_request_budget":number("hourly_x_request_budget",300)},"events":events}))
}

fn account_controls(raw:&Value)->Option<Value>{
    let status=pick(&raw["status"],&["account_unconfirmed","wrong_account"])?;
    let count=|key:&str|raw[key].as_u64().filter(|n|*n<=32);
    Some(json!({"status":status,
        "document_visibility":pick(&raw["document_visibility"],&["visible","hidden","prerender"]),
        "switcher_dom":count("switcher_dom"),"switcher_visible":count("switcher_visible"),
        "switcher_inert":count("switcher_inert"),"profile_link_dom":count("profile_link_dom"),
        "profile_link_visible":count("profile_link_visible"),"profile_link_inert":count("profile_link_inert"),
        "switcher_text_present":raw["switcher_text_present"].as_bool(),
        "switcher_accessible_label_present":raw["switcher_accessible_label_present"].as_bool(),
        "named_avatars":count("named_avatars"),"avatar_labels":count("avatar_labels"),
        "account_markers":count("account_markers")}))
}

pub(super) fn finish(c:&Connection,task:i64,now:DateTime<Utc>,raw:&Value)->rusqlite::Result<()>{
    let stage=pick(&raw["stage"],&["claim","open_profile","read_before","record_intent","handoff","permit","dispatch_click",
        "observe_after","save_readback","confirmed"]);
    let code=pick(&raw["code"],&["not_started","profile_not_ready","original_binding_unavailable","before_not_observed",
        "already_following","write_request_limited","access_stop","intent_rejected","intent_unconfirmed","handoff_mismatch",
        "permit_rejected","permit_unconfirmed","permit_denied","permit_expired","original_document_changed",
        "original_document_unreachable","click_not_dispatched","click_receipt_missing","click_call_failed",
        "readback_window_elapsed","readback_probe_failed","workbench_readback_rejected","workbench_readback_unconfirmed",
        "workbench_not_confirmed","confirmed","handler_interrupted"]);
    let last_probe=pick(&raw["last_probe"],&["observed","loading","wrong_page","wrong_uid","wrong_account",
        "uid_unconfirmed","account_unconfirmed","profile_unconfirmed","document_unconfirmed",
        "tab_ownership_unconfirmed","confirmation_unconfirmed","reconciliation_only","no_result"]);
    let last_relation=pick(&raw["last_relation"],&["following","not_following"]);
    let stop_reason=pick(&raw["stop_reason"],&["login","challenge","forbidden","rate_limit"]);
    let error_kind=pick(&raw["error_kind"],&["javascript_error","browser_call_error","workbench_transport_error","workbench_http_error"]);
    let http=raw["workbench_http_status"].as_u64().filter(|n|(400..=599).contains(n));
    let mut info=json!({"stage":stage,"code":code,"checks":raw["checks"].as_u64().filter(|n|*n<=12),
        "last_probe":last_probe,"last_relation":last_relation,"stop_reason":stop_reason,"error_kind":error_kind,
        "workbench_http_status":http,"elapsed_ms":raw["elapsed_ms"].as_u64().filter(|n|*n<=120000)});
    if stage==Some("read_before") {
        if let Some(controls)=account_controls(&raw["account_controls"]){info["account_controls"]=controls;}
    }
    if let Some(pacing)=pacing(raw){info["pacing"]=pacing;}
    c.execute("INSERT INTO relationship_follow_execution_trace(task,finished_at,body) VALUES(?1,?2,?3)
        ON CONFLICT(task) DO UPDATE SET finished_at=excluded.finished_at,body=excluded.body WHERE finished_at IS NULL",
        params![task,now.to_rfc3339(),info.to_string()])?;
    Ok(())
}

pub(super) fn view(c:&Connection,task:i64)->rusqlite::Result<Option<Value>> {
    c.query_row("SELECT m.prepared_at,a.click_released_at,t.clicked_at,t.click_received_at,t.finished_at,t.body
      FROM relationship_follow_auto a LEFT JOIN relationship_manual_actions m ON m.task=a.task
      LEFT JOIN relationship_follow_execution_trace t ON t.task=a.task WHERE a.task=?1
        AND (m.task IS NOT NULL OR t.task IS NOT NULL)",[task],|r|{
        let body:Option<String>=r.get(5)?;
        Ok(json!({"intent_at":r.get::<_,Option<String>>(0)?,"click_allowed_at":r.get::<_,Option<String>>(1)?,
            "browser_clicked_at":r.get::<_,Option<String>>(2)?,"click_receipt_at":r.get::<_,Option<String>>(3)?,
            "finished_at":r.get::<_,Option<String>>(4)?,"result":body.and_then(|raw|serde_json::from_str::<Value>(&raw).ok())
        }))
    }).optional()
}
