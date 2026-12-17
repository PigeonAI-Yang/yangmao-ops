//! One short-lived local shell request. No executable expressions or target URLs.
use crate::{browser_routing, connection, extension_jobs, invalid, same_host, ApiResult, App};
use axum::{
    extract::State,
    http::{HeaderMap, StatusCode},
    Json,
};
use serde_json::{json, Value};
use std::{
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};

struct Run {
    key: String,
    snapshot: Value,
    intent: Option<String>,
    until: Instant,
    packet: Option<Value>,
    outcome: Option<Value>,
}
static SLOT: Mutex<Option<Run>> = Mutex::new(None);

fn conflict() -> crate::ApiError {
    invalid(
        StatusCode::CONFLICT,
        "Article request unavailable, expired or browser changed",
    )
}

impl Run {
    fn claim(&mut self) -> Option<Value> {
        self.packet
            .take()
            .map(|packet| json!({"key":self.key,"packet":packet}))
    }
    fn active(&self, key: &str) -> bool {
        self.key == key
            && self.packet.is_none()
            && self.outcome.is_none()
            && Instant::now() < self.until
    }
}

fn intent(db: &rusqlite::Connection, p: &Value) -> ApiResult<Option<String>> {
    use sha2::{Digest, Sha256};
    let day = p["day"].as_str().ok_or_else(conflict)?;
    crate::valid_day(day)?;
    let fact = p["fact"]
        .as_str()
        .filter(|f| !f.trim().is_empty())
        .ok_or_else(conflict)?;
    let task = p["task"].as_i64().filter(|n| *n > 0).ok_or_else(conflict)?;
    let digest = p["digest"]
        .as_str()
        .filter(|d| d.len() == 64 && d.bytes().all(|b| b.is_ascii_hexdigit()))
        .ok_or_else(conflict)?;
    let verify = p["verifyOnly"].as_bool().ok_or_else(conflict)?;
    let id = if let Some(q) = p.get("quote") {
        let post = q["postUrl"]
            .as_str()
            .and_then(|u| u.strip_prefix("https://x.com/ymtuanlive/status/"))
            .filter(|s| (15..=20).contains(&s.len()) && s.bytes().all(|b| b.is_ascii_digit()))
            .ok_or_else(conflict)?;
        if verify || q["text"].as_str().is_none_or(|s|s.trim().is_empty()) ||
          !db.query_row("SELECT EXISTS(SELECT 1 FROM x_local_dispatch WHERE task=?1 AND day=?2 AND fact=?3 AND digest=?4 AND post=?5 AND channel='x_article' AND account='@ymtuanlive' AND state='published')",rusqlite::params![task,day,fact,digest,post],|r|r.get::<_,bool>(0))? {return Err(conflict());}
        format!("quote:{post}")
    } else {
        if p["note"].as_str().is_none_or(|s| s.trim().is_empty()) || !p["media"].is_object() {
            return Err(conflict());
        }
        if verify {
            return Ok(None);
        }
        if db.query_row("SELECT EXISTS(SELECT 1 FROM x_local_dispatch WHERE task=?1 OR (day=?2 AND fact=?3 AND channel='x_article'))",rusqlite::params![task,day,fact],|r|r.get::<_,bool>(0))? {return Err(conflict());}
        format!("article:{day}:{fact}")
    };
    Ok(Some(format!("{:x}", Sha256::digest(id.as_bytes()))))
}

fn reserve(dir: &std::path::Path, id: &str) -> ApiResult<()> {
    std::fs::create_dir_all(dir)?;
    std::fs::File::create_new(dir.join(id))
        .map_err(|_| conflict())?
        .sync_all()?;
    Ok(())
}

pub(crate) async fn apply(
    State(app): State<Arc<App>>,
    h: HeaderMap,
    Json(v): Json<Value>,
) -> ApiResult<Json<Value>> {
    if !app.daily || !crate::daily_database(&app.db) || !browser_routing::normal_mode(&app) {
        return Err(conflict());
    }
    let action = v["action"].as_str().unwrap_or_default();
    let local = matches!(action, "submit" | "result");
    if local {
        same_host(&app, &h)?;
        if h.contains_key("origin")
            || h.contains_key("sec-fetch-site")
            || h.get("x-ym-local-shell").and_then(|s| s.to_str().ok()) != Some("1")
        {
            return Err(invalid(StatusCode::FORBIDDEN, "Local CLI only"));
        }
    } else {
        extension_jobs::require_paired(&app, &h)?;
    }
    let key = v["key"].as_str().unwrap_or_default();
    let mut slot = SLOT.lock().map_err(|_| conflict())?;
    if slot.as_ref().is_some_and(|r| Instant::now() >= r.until) {
        *slot = None;
    }
    if action == "result" {
        let run = slot
            .as_mut()
            .filter(|r| r.key == key)
            .ok_or_else(conflict)?;
        if let Some(outcome) = run.outcome.take() {
            *slot = None;
            return Ok(Json(json!({"outcome":outcome})));
        }
        return Ok(Json(json!({"pending":true})));
    }
    if action == "next" && slot.as_ref().is_none_or(|r| r.packet.is_none()) {
        return Ok(Json(json!({})));
    }
    let db = connection(&app.db)?;
    let snap = browser_routing::browser_snapshot(&db, "x-article")?;
    if snap["engine"] != "chrome" {
        return Err(conflict());
    }
    browser_routing::require_selected(&db, "x-article", if local { &snap } else { &v["browser"] })?;
    if action == "submit" {
        if slot.is_some()
            || key.len() != 64
            || !key.bytes().all(|b| b.is_ascii_hexdigit())
            || !v["packet"]["verifyOnly"].is_boolean()
            || !v["packet"]["note"].is_string()
        {
            return Err(conflict());
        }
        let intent = intent(&db, &v["packet"])?;
        let dir = app.db.with_file_name("article-shell");
        if intent.as_ref().is_some_and(|id| dir.join(id).exists()) {
            return Err(conflict());
        }
        let proof = dir.join(format!("submit-{key}"));
        if std::fs::read_to_string(&proof).ok().as_deref() != Some("submit") {
            return Err(conflict());
        }
        std::fs::remove_file(proof)?;
        *slot = Some(Run {
            intent,
            key: key.into(),
            snapshot: snap,
            until: Instant::now() + Duration::from_secs(75),
            packet: Some(v["packet"].clone()),
            outcome: None,
        });
        return Ok(Json(json!({"queued":true})));
    }
    let run = slot
        .as_mut()
        .filter(|r| r.snapshot == snap)
        .ok_or_else(conflict)?;
    if action == "next" {
        run.until = Instant::now() + Duration::from_secs(900);
        return Ok(Json(run.claim().ok_or_else(conflict)?));
    }
    if !run.active(key) {
        return Err(conflict());
    }
    match action {
        "check" => {}
        "confirm" => {
            let id = run.intent.take().ok_or_else(conflict)?;
            reserve(&app.db.with_file_name("article-shell"), &id)?;
        }
        "finish" if v["outcome"].is_object() => {
            run.outcome = Some(v["outcome"].clone());
            run.until = Instant::now() + Duration::from_secs(90);
        }
        _ => return Err(conflict()),
    }
    Ok(Json(json!({"ok":true})))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn duplicate_or_unknown_is_never_a_fresh_article() {
        let c = rusqlite::Connection::open_in_memory().unwrap();
        c.execute_batch(
            "CREATE TABLE x_local_dispatch(task,day,fact,channel,digest,post,state,account)",
        )
        .unwrap();
        let mut p = json!({"task":3539,"day":"2026-12-17","fact":"a","digest":"a".repeat(64),"note":"abc","media":{},"verifyOnly":false});
        let id = intent(&c, &p).unwrap().unwrap();
        let dir = std::env::temp_dir().join(format!(
            "ym-shell-{}-{}",
            std::process::id(),
            chrono::Utc::now().timestamp_micros()
        ));
        reserve(&dir, &id).unwrap();
        assert!(reserve(&dir, &id).is_err());
        std::fs::remove_file(dir.join(id)).unwrap();
        std::fs::remove_dir(dir).unwrap();
        c.execute_batch("INSERT INTO x_local_dispatch VALUES(3539,'2026-12-17','a','x_article',NULL,NULL,'unknown','@ymtuanlive')").unwrap();
        assert!(intent(&c, &p).is_err());
        p["verifyOnly"] = json!(true);
        assert_eq!(intent(&c, &p).unwrap(), None);
        p["quote"] =
            json!({"postUrl":"https://x.com/ymtuanlive/status/1234567890123456789","text":"abc"});
        assert!(intent(&c, &p).is_err());
        p["verifyOnly"] = json!(false);
        assert!(intent(&c, &p).is_err());
        c.execute(
            "UPDATE x_local_dispatch SET digest=?1,state='published',post='1234567890123456789'",
            ["a".repeat(64)],
        )
        .unwrap();
        assert!(intent(&c, &p).unwrap().is_some());
    }
    #[test]
    fn claim_once_and_never_replay_an_uncertain_submit() {
        let mut r = Run {
            intent: None,
            key: "one".into(),
            snapshot: Value::Null,
            until: Instant::now() + Duration::from_secs(30),
            packet: Some(json!({"verifyOnly":true})),
            outcome: None,
        };
        assert!(!r.active("one"));
        assert_eq!(r.claim().unwrap()["packet"]["verifyOnly"], true);
        assert!(r.claim().is_none());
        assert!(!r.active("other"));
        assert!(r.active("one"));
        r.outcome = Some(json!({"error":"unknown"}));
        assert!(!r.active("one"));
        assert!(r.claim().is_none());
    }
}
