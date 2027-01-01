//! One short-lived local shell request. No executable expressions or target URLs.
use crate::{browser_routing, connection, extension_jobs, invalid, same_host, ApiResult, App};
use axum::{
    extract::State,
    http::{HeaderMap, StatusCode},
    Json,
};
use serde_json::{json, Value};
use std::{
    io::Write,
    path::Path,
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};
use sha2::{Digest, Sha256};

struct Run {
    key: String,
    snapshot: Value,
    intent: Option<String>,
    confirmed: Option<String>,
    until: Instant,
    packet: Option<Value>,
    outcome: Option<Value>,
}
static SLOT: Mutex<Option<Run>> = Mutex::new(None);
static CLEANUP_SERIAL: Mutex<()> = Mutex::new(());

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
    fn holds_intent(&self, id: &str) -> bool {
        self.intent.as_deref() == Some(id) || self.confirmed.as_deref() == Some(id)
    }
    // 本地发布进程每 1.5 秒轮询 result；这个轮询本身就是「调用方仍在等」
    // 的证据。包尚未被扩展 next 领取时续租到至少 75 秒后，扩展短暂被其它
    // 前台车道占用不会把从未离开本机的包误判成 409。领取后的 900 秒执行
    // 上限不因 result 轮询放宽；调用方消失后不再续租，原到期清扫语义不变。
    fn renew_result_wait(&mut self) {
        if self.packet.is_none() {
            return;
        }
        let renewed = Instant::now() + Duration::from_secs(75);
        if renewed > self.until {
            self.until = renewed;
        }
    }
    fn poll_result(&mut self, key: &str) -> Result<Option<Value>, ()> {
        if self.key != key {
            return Err(());
        }
        if let Some(outcome) = self.outcome.take() {
            return Ok(Some(outcome));
        }
        self.renew_result_wait();
        Ok(None)
    }
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum IntentKind {
    Quote,
    Article,
}

fn intent_hash(preimage: &str) -> String {
    format!("{:x}", Sha256::digest(preimage.as_bytes()))
}

// 形状校验与幂等键推导，不含 DB 判重：submit 的 intent() 与 cleanup 的
// packet 入口共用同一份校验，保证两边算出的 preimage/hash 永远一致。
fn intent_fields(p: &Value) -> ApiResult<Option<(IntentKind, String)>> {
    let day = p["day"].as_str().ok_or_else(conflict)?;
    crate::valid_day(day)?;
    let fact = p["fact"]
        .as_str()
        .filter(|f| !f.trim().is_empty())
        .ok_or_else(conflict)?;
    p["task"]
        .as_i64()
        .filter(|n| *n > 0)
        .ok_or_else(conflict)?;
    p["digest"]
        .as_str()
        .filter(|d| d.len() == 64 && d.bytes().all(|b| b.is_ascii_hexdigit()))
        .ok_or_else(conflict)?;
    let verify = p["verifyOnly"].as_bool().ok_or_else(conflict)?;
    if p.get("scheduledDispatch").is_some_and(|v| !v.is_boolean()) {
        return Err(conflict());
    }
    if let Some(q) = p.get("quote") {
        let post = q["postUrl"]
            .as_str()
            .and_then(|u| u.strip_prefix("https://x.com/ymtuanlive/status/"))
            .filter(|s| (15..=20).contains(&s.len()) && s.bytes().all(|b| b.is_ascii_digit()))
            .ok_or_else(conflict)?;
        if q["text"].as_str().is_none_or(|s| s.trim().is_empty()) {
            return Err(conflict());
        }
        // verifyOnly 的 quote 包是只读幂等回查：允许进入扩展扫描，
        // 但绝不推导/占用 quote intent，也不会进入 confirm 写路径。
        if verify {
            return Ok(None);
        }
        return Ok(Some((IntentKind::Quote, format!("quote:{post}"))));
    }
    if p["note"].as_str().is_none_or(|s| s.trim().is_empty()) || !p["media"].is_object() {
        return Err(conflict());
    }
    if verify {
        return Ok(None);
    }
    Ok(Some((IntentKind::Article, format!("article:{day}:{fact}"))))
}

pub(crate) fn intent(db: &rusqlite::Connection, p: &Value) -> ApiResult<Option<String>> {
    let Some((kind, preimage)) = intent_fields(p)? else {
        // verifyOnly quote 不占 intent，但仍必须绑定同一 canonical dispatch row；
        // 否则任何本地调用都能借只读扫描占用薄壳 SLOT。shape 已由 intent_fields
        // 校验，此处只补与写路径同一 DB 事实闸。
        if p["verifyOnly"].as_bool() == Some(true) && p.get("quote").is_some() {
            let post = p["quote"]["postUrl"]
                .as_str()
                .and_then(|u| u.strip_prefix("https://x.com/ymtuanlive/status/"))
                .ok_or_else(conflict)?;
            let task = p["task"].as_i64().unwrap_or_default();
            let day = p["day"].as_str().unwrap_or_default();
            let fact = p["fact"].as_str().unwrap_or_default();
            let digest = p["digest"].as_str().unwrap_or_default();
            if !db.query_row("SELECT EXISTS(SELECT 1 FROM x_local_dispatch WHERE task=?1 AND day=?2 AND fact=?3 AND digest=?4 AND post=?5 AND channel='x_article' AND account='@ymtuanlive' AND state IN ('published','awaiting_quote_closure','quote_redelivering'))",rusqlite::params![task,day,fact,digest,post],|r|r.get::<_,bool>(0))? {
                return Err(conflict());
            }
        }
        return Ok(None);
    };
    // intent_fields 已完成全部形状校验；此处只补 DB 判重。参数值从 packet
    // 重读，形态已由上面的校验保证。
    let task = p["task"].as_i64().unwrap_or_default();
    let day = p["day"].as_str().unwrap_or_default();
    let fact = p["fact"].as_str().unwrap_or_default();
    match kind {
        IntentKind::Quote => {
            let post = preimage.strip_prefix("quote:").unwrap_or(&preimage);
            let digest = p["digest"].as_str().unwrap_or_default();
            if !db.query_row("SELECT EXISTS(SELECT 1 FROM x_local_dispatch WHERE task=?1 AND day=?2 AND fact=?3 AND digest=?4 AND post=?5 AND channel='x_article' AND account='@ymtuanlive' AND state IN ('published','awaiting_quote_closure','quote_redelivering'))",rusqlite::params![task,day,fact,digest,post],|r|r.get::<_,bool>(0))? {return Err(conflict());}
        }
        IntentKind::Article => {
            let mut q = db.prepare("SELECT task,day,fact,channel,digest,state,carrier,post,intent,account,origin
                FROM x_local_dispatch WHERE task=?1 OR (day=?2 AND fact=?3 AND channel='x_article')")?;
            let rows = q.query_map(rusqlite::params![task,day,fact], |r| {
                Ok((
                    r.get::<_, i64>(0)?, r.get::<_, String>(1)?, r.get::<_, String>(2)?,
                    r.get::<_, String>(3)?, r.get::<_, Option<String>>(4)?, r.get::<_, String>(5)?,
                    r.get::<_, String>(6)?, r.get::<_, Option<String>>(7)?, r.get::<_, Option<String>>(8)?,
                    r.get::<_, String>(9)?, r.get::<_, String>(10)?,
                ))
            })?.collect::<rusqlite::Result<Vec<_>>>()?;
            let digest = p["digest"].as_str().unwrap_or_default();
            let scheduled_row = rows.len() == 1 && rows.iter().all(|row| {
                row.0 == task && row.1 == day && row.2 == fact && row.3 == "x_article"
                    && row.4.as_deref() == Some(digest)
                    && row.5 == "shell_dispatching"
                    && row.6 == "article_workbench" && row.7.is_none() && row.8.is_none()
                    && row.9 == "@ymtuanlive" && row.10 == "https://x.com"
            });
            // 空 row 是既有手工薄壳链兼容入口：发布后由 record-ledger 补账。
            // 一旦同 task/day/fact 已有工作台排期 row，则必须沿该 row 的
            // scheduledDispatch 运输证明进入，不能借手工入口绕过排期幂等闸。
            if !rows.is_empty() && !(scheduled_row && p["scheduledDispatch"].as_bool() == Some(true)) {
                return Err(conflict());
            }
            if rows.is_empty() && p.get("scheduledDispatch").is_some() {
                return Err(conflict());
            }
        }
    }
    Ok(Some(intent_hash(&preimage)))
}

fn reserve(dir: &Path, id: &str) -> ApiResult<()> {
    std::fs::create_dir_all(dir)?;
    std::fs::File::create_new(dir.join(id))
        .map_err(|_| conflict())?
        .sync_all()?;
    Ok(())
}

// finish 回执落盘：intent 文件只在 confirm 时建立，outcome 原本只在内存
// SLOT 里等 result 领取，进程重启即失。cleanup 判定需要 durable 证据——
// 「已发布/已确认失败/结果未知」三类必须可区分，receipt 是唯一可靠来源。
fn write_receipt(dir: &Path, intent: &str, key: &str, outcome: &Value) {
    let dir = dir.join("receipts");
    let record = json!({
        "intent": intent,
        "key": key,
        "finished_at": chrono::Utc::now().to_rfc3339(),
        "outcome": outcome,
    });
    let result = std::fs::create_dir_all(&dir).and_then(|_| {
        let mut f = std::fs::File::create(dir.join(format!("{intent}.json")))?;
        f.write_all(record.to_string().as_bytes())?;
        f.sync_all()
    });
    if let Err(e) = result {
        eprintln!("article-shell receipt 写入失败 intent={intent}: {e}");
    }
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
    let local = matches!(action, "submit" | "result" | "cleanup");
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
        let run = slot.as_mut().ok_or_else(conflict)?;
        let polled = run.poll_result(key).map_err(|_| conflict())?;
        if let Some(outcome) = polled {
            *slot = None;
            return Ok(Json(json!({"outcome":outcome})));
        }
        return Ok(Json(json!({"pending":true})));
    }
    if action == "cleanup" {
        let params = cleanup_target(&v)?;
        let busy = slot.as_ref().is_some_and(|r| r.holds_intent(&params.intent_id));
        // 判定与文件操作不占 SLOT：临界区只取一次快照，释放互斥由
        // CLEANUP_SERIAL 串行化。最坏交错是新 submit 在删除后抢到同一
        // intent——那正是释放的目的；判定期间的在途 run 已由 busy 拦截。
        drop(slot);
        let _serial = CLEANUP_SERIAL.lock().map_err(|_| conflict())?;
        let db = connection(&app.db)?;
        let verdict = cleanup_attempt(
            &app.db.with_file_name("article-shell"),
            Some(&*db),
            busy,
            &params,
        );
        return cleanup_response(verdict, &params);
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
            confirmed: None,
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
            run.confirmed = Some(id);
        }
        "finish" if v["outcome"].is_object() => {
            let outcome = v["outcome"].clone();
            if let Some(id) = run.confirmed.clone() {
                write_receipt(&app.db.with_file_name("article-shell"), &id, &run.key, &outcome);
            }
            run.outcome = Some(outcome);
            run.until = Instant::now() + Duration::from_secs(90);
        }
        _ => return Err(conflict()),
    }
    Ok(Json(json!({"ok":true})))
}

// ── expired intent cleanup ─────────────────────────────────────────────
// confirm 时建立的 intent 文件是永久幂等闸：submit 撞文件即拒。同一
// quote/article 的一次确认失败（扩展在点击发布前后崩溃、result 丢失、
// 进程重启）会把文件留成孤儿，同目标永久无法再发。本模块提供受管维护
// 入口：只释放「确认失败且过期、无活跃 SLOT、无成功回执」的 intent。
// 未知提交默认保留；维护员显式 allowUncertain 且提供人工核实依据时，
// 可作为审计化重发通道释放，判定全程写 audit.jsonl。

const CLEANUP_MIN_AGE_SECS: i64 = 86_400;
const CLEANUP_MIN_AGE_FLOOR_SECS: i64 = 3_600;
const CLEANUP_MAX_AGE_SECS: i64 = 2_592_000;

struct CleanupParams {
    kind: IntentKind,
    intent_key: String,
    intent_id: String,
    day: String,
    fact: String,
    dry_run: bool,
    attest: Option<String>,
    min_age_secs: i64,
    allow_uncertain: bool,
    caller: String,
}

#[derive(Debug)]
enum CleanupVerdict {
    Released,
    AlreadyReleased,
    NotFound,
    DryRun {
        eligible: bool,
        blocked: Option<&'static str>,
        basis: Vec<String>,
    },
    Rejected {
        reason: &'static str,
    },
}

enum CleanupDecision {
    Eligible,
    Blocked(&'static str),
    AlreadyReleased,
    NotFound,
}

enum ReceiptRead {
    Missing,
    Invalid,
    Ok(Value),
}

enum ReceiptCertainty {
    PreClick,
    Uncertain,
    Inconsistent,
}

fn cleanup_key_target(k: &str) -> ApiResult<(IntentKind, String, String, String)> {
    if let Some(post) = k.strip_prefix("quote:") {
        if (15..=20).contains(&post.len()) && post.bytes().all(|b| b.is_ascii_digit()) {
            return Ok((IntentKind::Quote, k.to_owned(), String::new(), String::new()));
        }
    } else if let Some(rest) = k.strip_prefix("article:") {
        if let Some((day, fact)) = rest.split_once(':') {
            if day.len() == 10
                && chrono::NaiveDate::parse_from_str(day, "%Y-%m-%d").is_ok()
                && !fact.trim().is_empty()
            {
                return Ok((
                    IntentKind::Article,
                    k.to_owned(),
                    day.to_owned(),
                    fact.to_owned(),
                ));
            }
        }
    }
    Err(invalid(StatusCode::BAD_REQUEST, "invalid intentKey"))
}

fn cleanup_target(v: &Value) -> ApiResult<CleanupParams> {
    let dry_run = v["dryRun"].as_bool().unwrap_or(false);
    let attest = v["attest"].as_str().map(str::to_owned);
    let caller = v["caller"]
        .as_str()
        .filter(|s| !s.trim().is_empty())
        .unwrap_or("local-maintenance")
        .to_owned();
    let min_age_secs = match v.get("minAgeSec") {
        None => CLEANUP_MIN_AGE_SECS,
        Some(n) => n
            .as_i64()
            .filter(|s| (CLEANUP_MIN_AGE_FLOOR_SECS..=CLEANUP_MAX_AGE_SECS).contains(s))
            .ok_or_else(|| invalid(StatusCode::BAD_REQUEST, "minAgeSec out of range"))?,
    };
    let allow_uncertain = match v.get("allowUncertain") {
        None => false,
        Some(v) => v
            .as_bool()
            .ok_or_else(|| invalid(StatusCode::BAD_REQUEST, "allowUncertain must be boolean"))?,
    };
    let (kind, intent_key, day, fact) = if v.get("packet").is_some_and(|p| p.is_object()) {
        let p = &v["packet"];
        let Some((kind, preimage)) = intent_fields(p)? else {
            return Err(invalid(
                StatusCode::BAD_REQUEST,
                "verifyOnly packet reserves no intent",
            ));
        };
        let (day, fact) = match kind {
            IntentKind::Article => (
                p["day"].as_str().unwrap_or_default().to_owned(),
                p["fact"].as_str().unwrap_or_default().to_owned(),
            ),
            IntentKind::Quote => (String::new(), String::new()),
        };
        (kind, preimage, day, fact)
    } else if let Some(k) = v["intentKey"].as_str() {
        cleanup_key_target(k)?
    } else {
        return Err(invalid(
            StatusCode::BAD_REQUEST,
            "cleanup requires intentKey or packet",
        ));
    };
    let intent_id = intent_hash(&intent_key);
    Ok(CleanupParams {
        kind,
        intent_key,
        intent_id,
        day,
        fact,
        dry_run,
        attest,
        min_age_secs,
        allow_uncertain,
        caller,
    })
}

fn read_receipt(dir: &Path, intent: &str) -> ReceiptRead {
    let path = dir.join("receipts").join(format!("{intent}.json"));
    match std::fs::read_to_string(&path) {
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => ReceiptRead::Missing,
        Err(_) => ReceiptRead::Invalid,
        Ok(text) => match serde_json::from_str::<Value>(&text) {
            Ok(v) => ReceiptRead::Ok(v),
            Err(_) => ReceiptRead::Invalid,
        },
    }
}

fn has_rest_id(v: &Value) -> bool {
    match v {
        Value::Object(m) => m
            .iter()
            .any(|(k, x)| (k == "tweet_rest_id" && !x.is_null()) || has_rest_id(x)),
        Value::Array(a) => a.iter().any(has_rest_id),
        _ => false,
    }
}

fn receipt_has_success(rec: &Value) -> bool {
    let o = &rec["outcome"];
    o["ok"].as_bool() == Some(true)
        || o["postUrl"].as_str().is_some_and(|s| !s.is_empty())
        || o["quoteUrl"].as_str().is_some_and(|s| !s.is_empty())
        || o["dedup"].as_bool() == Some(true)
        || has_rest_id(o)
}

fn confirm_preclick_error(outcome: &Value) -> bool {
    let detail = outcome["confirmPageError"].as_str().or_else(|| {
        outcome["error"]
            .as_str()
            .and_then(|e| e.strip_prefix("confirm_page_error:"))
    });
    let Some(detail) = detail else {
        return false;
    };
    let token = detail
        .strip_prefix("Error:")
        .unwrap_or(detail)
        .trim_start()
        .split_whitespace()
        .next()
        .unwrap_or_default();
    matches!(
        token,
        "account_unconfirmed"
            | "account_uncertain"
            | "wrong_account"
            | "page_changed"
            | "unexpected_dialog"
            | "publish_control_not_unique"
    )
}

// receipt 只能证明「失败发生在发布点击之前」时才允许自动判定可释放；
// 点击之后的任何失败都可能已发出，归 uncertain 硬拒。
fn receipt_certainty(kind: IntentKind, rec: &Value) -> ReceiptCertainty {
    let outcome = &rec["outcome"];
    if outcome["ok"].as_bool() != Some(false) {
        return ReceiptCertainty::Uncertain;
    }
    match kind {
        IntentKind::Article => match outcome["stage"].as_str() {
            // stage 停在 publish = 失败发生在 check("confirm") 调用及之前：
            // intent 文件可能已建，但最终发布点击（stage=unknown 之后的
            // act("confirm")）绝不可能已发生。
            Some("publish") => ReceiptCertainty::PreClick,
            // confirm 页内闸的全部白名单异常都发生在 click() 之前；扩展把
            // 异常名写入 confirmPageError / confirm_page_error，与导航丢结果的
            // confirmResultLost 分开。其余 stage=unknown 仍是点击后不确定区。
            Some("unknown") if confirm_preclick_error(outcome) => ReceiptCertainty::PreClick,
            Some("unknown") | Some("published") => ReceiptCertainty::Uncertain,
            // 更早的 stage 与「intent 文件存在」自相矛盾，交人工判读。
            _ => ReceiptCertainty::Inconsistent,
        },
        IntentKind::Quote => {
            // quote 全程只有 stage="quote"；区分点在 error。check 与
            // check("confirm") 是 execute 内仅有的两次服务端调用，失败以
            // article_shell_ 前缀返回，必然发生在 act("submit") 点击之前。
            // 扩展 quote 点击链在发送任何鼠标输入之前抛出的错误（窗口未聚焦、
            // 瞄准点不稳定）证明点击绝未发生；点击之后的失败仍归不确定区。
            match outcome["error"].as_str() {
                Some(e) if e.starts_with("article_shell_") => ReceiptCertainty::PreClick,
                Some("quote_window_unfocused") | Some("quote_target_unstable") => {
                    ReceiptCertainty::PreClick
                }
                _ => ReceiptCertainty::Uncertain,
            }
        }
    }
}

fn audit_append(dir: &Path, record: &Value) -> std::io::Result<()> {
    std::fs::create_dir_all(dir)?;
    let mut f = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(dir.join("audit.jsonl"))?;
    f.write_all(record.to_string().as_bytes())?;
    f.write_all(b"\n")?;
    f.sync_all()
}

fn audit_released(dir: &Path, intent: &str) -> bool {
    let Ok(text) = std::fs::read_to_string(dir.join("audit.jsonl")) else {
        return false;
    };
    text.lines().any(|line| {
        serde_json::from_str::<Value>(line).is_ok_and(|rec| {
            rec["phase"] == "result" && rec["result"] == "released" && rec["intent"] == intent
        })
    })
}

fn cleanup_decide(
    dir: &Path,
    db: Option<&rusqlite::Connection>,
    slot_busy: bool,
    p: &CleanupParams,
    basis: &mut Vec<String>,
) -> CleanupDecision {
    let file = dir.join(&p.intent_id);
    if !file.is_file() {
        basis.push("intent_file_absent".to_owned());
        return if audit_released(dir, &p.intent_id) {
            CleanupDecision::AlreadyReleased
        } else {
            CleanupDecision::NotFound
        };
    }
    basis.push("intent_file_present".to_owned());
    if slot_busy {
        basis.push("slot_busy".to_owned());
        return CleanupDecision::Blocked("in_flight");
    }
    basis.push("slot_idle".to_owned());
    let age_ok = match std::fs::metadata(&file).and_then(|m| m.modified()) {
        Ok(mtime) => match mtime.elapsed() {
            Ok(age) if age.as_secs() >= p.min_age_secs.max(0) as u64 => {
                basis.push(format!("age_secs={}", age.as_secs()));
                true
            }
            Ok(age) => {
                basis.push(format!(
                    "age_secs={} below_min_age_secs={}",
                    age.as_secs(),
                    p.min_age_secs
                ));
                false
            }
            Err(_) => {
                basis.push("mtime_in_future".to_owned());
                false
            }
        },
        Err(e) => {
            basis.push(format!("metadata_error:{e}"));
            false
        }
    };
    if !age_ok {
        return CleanupDecision::Blocked("too_recent");
    }
    if p.kind == IntentKind::Article {
        // 长文 intent 的成功回执在 x_local_dispatch：同 day+fact 已有
        // x_article 派发记录即存在成功/在途证据，必须交人工判读。
        // task 级判重在重新 submit 时由 intent() 原样把关，这里不重复。
        match db {
            Some(c) => match c.query_row(
                "SELECT EXISTS(SELECT 1 FROM x_local_dispatch WHERE day=?1 AND fact=?2 AND channel='x_article')",
                rusqlite::params![p.day, p.fact],
                |r| r.get::<_, bool>(0),
            ) {
                Ok(true) => {
                    basis.push("dispatch_recorded".to_owned());
                    return CleanupDecision::Blocked("dispatch_recorded");
                }
                Ok(false) => basis.push("no_dispatch_record".to_owned()),
                Err(e) => {
                    basis.push(format!("dispatch_check_error:{e}"));
                    return CleanupDecision::Blocked("db_error");
                }
            },
            None => {
                basis.push("db_unavailable".to_owned());
                return CleanupDecision::Blocked("db_error");
            }
        }
    }
    match read_receipt(dir, &p.intent_id) {
        ReceiptRead::Missing => basis.push("no_receipt".to_owned()),
        ReceiptRead::Invalid => {
            basis.push("receipt_invalid".to_owned());
            return CleanupDecision::Blocked("receipt_invalid");
        }
        ReceiptRead::Ok(rec) => {
            if receipt_has_success(&rec) {
                basis.push("success_receipt".to_owned());
                return CleanupDecision::Blocked("success_receipt");
            }
            match receipt_certainty(p.kind, &rec) {
                ReceiptCertainty::PreClick => basis.push("receipt_pre_click_failure".to_owned()),
                ReceiptCertainty::Uncertain => {
                    if p.allow_uncertain {
                        basis.push("uncertain_operator_override".to_owned());
                    } else {
                        basis.push("receipt_uncertain".to_owned());
                        return CleanupDecision::Blocked("uncertain_submit");
                    }
                }
                ReceiptCertainty::Inconsistent => {
                    basis.push("receipt_inconsistent".to_owned());
                    return CleanupDecision::Blocked("inconsistent_receipt");
                }
            }
        }
    }
    if p.attest.as_deref().is_none_or(|s| s.trim().is_empty()) {
        basis.push("attest_missing".to_owned());
        return CleanupDecision::Blocked("attest_required");
    }
    basis.push("attest_present".to_owned());
    CleanupDecision::Eligible
}

fn cleanup_attempt(
    dir: &Path,
    db: Option<&rusqlite::Connection>,
    slot_busy: bool,
    p: &CleanupParams,
) -> CleanupVerdict {
    let mut basis: Vec<String> = Vec::new();
    let decision = cleanup_decide(dir, db, slot_busy, p, &mut basis);
    let decision_name = match &decision {
        CleanupDecision::Eligible => "release",
        CleanupDecision::Blocked(r) => r,
        CleanupDecision::AlreadyReleased => "already_released",
        CleanupDecision::NotFound => "not_found",
    };
    // 审计先行：判定与依据落盘后才允许动文件；审计写不进 = 不释放。
    let attempt = json!({
        "event": "article_intent_cleanup",
        "phase": "attempt",
        "ts": chrono::Utc::now().to_rfc3339(),
        "intent": p.intent_id,
        "intent_key": p.intent_key,
        "kind": match p.kind { IntentKind::Quote => "quote", IntentKind::Article => "article" },
        "caller": p.caller,
        "dry_run": p.dry_run,
        "attest": p.attest,
        "allow_uncertain": p.allow_uncertain,
        "decision": decision_name,
        "basis": basis,
    });
    if let Err(e) = audit_append(dir, &attempt) {
        eprintln!("article-shell cleanup 审计写入失败：{e}");
        return CleanupVerdict::Rejected {
            reason: "audit_unavailable",
        };
    }
    match decision {
        CleanupDecision::AlreadyReleased => CleanupVerdict::AlreadyReleased,
        CleanupDecision::NotFound => CleanupVerdict::NotFound,
        CleanupDecision::Blocked(reason) => {
            if p.dry_run {
                CleanupVerdict::DryRun {
                    eligible: false,
                    blocked: Some(reason),
                    basis,
                }
            } else {
                CleanupVerdict::Rejected { reason }
            }
        }
        CleanupDecision::Eligible => {
            if p.dry_run {
                return CleanupVerdict::DryRun {
                    eligible: true,
                    blocked: None,
                    basis,
                };
            }
            match std::fs::remove_file(dir.join(&p.intent_id)) {
                Ok(()) => {
                    let result = json!({
                        "event": "article_intent_cleanup",
                        "phase": "result",
                        "ts": chrono::Utc::now().to_rfc3339(),
                        "intent": p.intent_id,
                        "intent_key": p.intent_key,
                        "caller": p.caller,
                        "result": "released",
                    });
                    if let Err(e) = audit_append(dir, &result) {
                        eprintln!("article-shell cleanup 结果审计写入失败：{e}");
                    }
                    CleanupVerdict::Released
                }
                Err(e) => {
                    let result = json!({
                        "event": "article_intent_cleanup",
                        "phase": "result",
                        "ts": chrono::Utc::now().to_rfc3339(),
                        "intent": p.intent_id,
                        "intent_key": p.intent_key,
                        "caller": p.caller,
                        "result": format!("remove_failed:{e}"),
                    });
                    let _ = audit_append(dir, &result);
                    CleanupVerdict::Rejected { reason: "io_error" }
                }
            }
        }
    }
}

fn cleanup_response(verdict: CleanupVerdict, p: &CleanupParams) -> ApiResult<Json<Value>> {
    let mut body = json!({
        "ok": true,
        "released": false,
        "intent": p.intent_id,
        "intentKey": p.intent_key,
        "kind": match p.kind { IntentKind::Quote => "quote", IntentKind::Article => "article" },
        "dryRun": p.dry_run,
    });
    match verdict {
        CleanupVerdict::Released => {
            body["released"] = json!(true);
            body["reason"] = json!("released");
        }
        CleanupVerdict::AlreadyReleased => body["reason"] = json!("already_released"),
        CleanupVerdict::NotFound => body["reason"] = json!("not_found"),
        CleanupVerdict::DryRun {
            eligible,
            blocked,
            basis,
        } => {
            body["reason"] = json!("dry_run");
            body["would_release"] = json!(eligible);
            if let Some(b) = blocked {
                body["block_reason"] = json!(b);
            }
            body["basis"] = json!(basis);
        }
        CleanupVerdict::Rejected { reason } => {
            return Err(invalid(
                StatusCode::CONFLICT,
                &format!("article_intent_cleanup_{reason}"),
            ));
        }
    }
    Ok(Json(body))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn duplicate_or_unknown_is_never_a_fresh_article() {
        let c = rusqlite::Connection::open_in_memory().unwrap();
        c.execute_batch(
            "CREATE TABLE x_local_dispatch(task,day,fact,channel,digest,post,state,account,carrier,intent,origin)",
        )
        .unwrap();
        let mut p = json!({"task":3539,"day":"2026-12-17","fact":"a","digest":"a".repeat(64),"note":"abc","media":{},"verifyOnly":false});
        assert!(intent(&c, &p).unwrap().is_some());
        p["scheduledDispatch"] = json!(true);
        assert!(intent(&c, &p).is_err());
        c.execute(
            "INSERT INTO x_local_dispatch VALUES(3539,'2026-12-17','a','x_article',?1,NULL,'shell_dispatching','@ymtuanlive','article_workbench',NULL,'https://x.com')",
            ["a".repeat(64)],
        ).unwrap();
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
        c.execute_batch("INSERT INTO x_local_dispatch VALUES(3539,'2026-12-17','a','x_article',NULL,NULL,'unknown','@ymtuanlive','x-article-publish-shell',NULL,'https://x.com')").unwrap();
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
        c.execute("UPDATE x_local_dispatch SET state='awaiting_quote_closure'", []).unwrap();
        assert!(intent(&c, &p).unwrap().is_some());
        // quote_redelivering 只会从「文章已发」核验后进入，钩帖补发必须过 intent 闸。
        c.execute("UPDATE x_local_dispatch SET state='quote_redelivering'", []).unwrap();
        assert!(intent(&c, &p).unwrap().is_some());
        c.execute("UPDATE x_local_dispatch SET state='awaiting_reconciliation'", []).unwrap();
        assert!(intent(&c, &p).is_err());
    }
    #[test]
    fn readonly_quote_scan_reserves_no_intent() {
        let c = rusqlite::Connection::open_in_memory().unwrap();
        c.execute_batch(
            "CREATE TABLE x_local_dispatch(task,day,fact,channel,digest,post,state,account,carrier,intent,origin)",
        )
        .unwrap();
        c.execute(
            "INSERT INTO x_local_dispatch VALUES(13069,'2026-12-30','fact-q','x_article',?1,'2138622763204243933','quote_redelivering','@ymtuanlive','article_workbench',NULL,'https://x.com')",
            ["b".repeat(64)],
        )
        .unwrap();
        let mut p = json!({"task":13069,"day":"2026-12-30","fact":"fact-q","digest":"b".repeat(64),
            "note":"","media":{},"verifyOnly":false,
            "quote":{"postUrl":"https://x.com/ymtuanlive/status/2138622763204243933","text":"quote"}});
        assert!(intent(&c, &p).unwrap().is_some());
        p["verifyOnly"] = json!(true);
        assert_eq!(intent(&c, &p).unwrap(), None);
        c.execute("UPDATE x_local_dispatch SET state='awaiting_reconciliation'", [])
            .unwrap();
        assert!(intent(&c, &p).is_err());
    }

    #[test]
    fn claim_once_and_never_replay_an_uncertain_submit() {
        let mut r = Run {
            intent: None,
            confirmed: None,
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

    #[test]
    fn result_poll_renews_only_unclaimed_wait() {
        let started = Instant::now();
        let mut r = Run {
            intent: None,
            confirmed: None,
            key: "one".into(),
            snapshot: Value::Null,
            until: started + Duration::from_secs(1),
            packet: Some(json!({"verifyOnly":true})),
            outcome: None,
        };
        assert!(r.poll_result("other").is_err());
        assert_eq!(r.poll_result("one"), Ok(None));
        assert!(
            r.until >= started + Duration::from_secs(74),
            "活跃 result 轮询必须把未领取包续出 75 秒前台车道等待窗口"
        );
        r.packet = None;
        let claimed_until = started + Duration::from_secs(10);
        r.until = claimed_until;
        assert_eq!(r.poll_result("one"), Ok(None));
        assert_eq!(r.until, claimed_until, "result 轮询不得放宽 next 领取后的执行租约");
        r.outcome = Some(json!({"ok":false}));
        assert_eq!(r.poll_result("one"), Ok(Some(json!({"ok":false}))));
        assert_eq!(r.poll_result("one"), Ok(None));
    }

    fn tmp_dir(tag: &str) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "ym-cleanup-{}-{}-{}",
            std::process::id(),
            tag,
            chrono::Utc::now().timestamp_micros()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn params_for(key: &str, attest: Option<&str>, min_age_secs: i64) -> CleanupParams {
        let (kind, intent_key, day, fact) = cleanup_key_target(key).unwrap();
        CleanupParams {
            kind,
            intent_id: intent_hash(&intent_key),
            intent_key,
            day,
            fact,
            dry_run: false,
            attest: attest.map(str::to_owned),
            min_age_secs,
            allow_uncertain: false,
            caller: "test".into(),
        }
    }

    fn mem_db() -> rusqlite::Connection {
        let c = rusqlite::Connection::open_in_memory().unwrap();
        c.execute_batch("CREATE TABLE x_local_dispatch(day,fact,channel)")
            .unwrap();
        c
    }

    #[test]
    fn expired_orphan_releases_and_rereserves() {
        let dir = tmp_dir("orphan");
        let key = "quote:1234567890123456789";
        let p = params_for(key, Some("verified_no_post"), 0);
        reserve(&dir, &p.intent_id).unwrap();
        let db = mem_db();
        match cleanup_attempt(&dir, Some(&db), false, &p) {
            CleanupVerdict::Released => {}
            other => panic!("expected released, got {other:?}"),
        }
        assert!(!dir.join(&p.intent_id).exists());
        // 审计两段：attempt（判定+依据）与 result（释放结果）
        let audit = std::fs::read_to_string(dir.join("audit.jsonl")).unwrap();
        let lines: Vec<Value> = audit
            .lines()
            .map(|l| serde_json::from_str(l).unwrap())
            .collect();
        assert_eq!(lines.len(), 2);
        assert_eq!(lines[0]["phase"], "attempt");
        assert_eq!(lines[0]["decision"], "release");
        assert_eq!(lines[0]["intent"].as_str().unwrap(), p.intent_id);
        assert_eq!(lines[0]["intent_key"], key);
        assert_eq!(lines[0]["caller"], "test");
        assert!(lines[0]["basis"].as_array().unwrap().len() >= 5);
        assert_eq!(lines[1]["phase"], "result");
        assert_eq!(lines[1]["result"], "released");
        // 释放后同一 intent 可再次 reserve
        reserve(&dir, &p.intent_id).unwrap();
        std::fs::remove_file(dir.join(&p.intent_id)).unwrap();
        // 重复 cleanup 幂等：already_released，不误报 released
        let p2 = params_for(key, Some("verified_no_post"), 0);
        match cleanup_attempt(&dir, Some(&db), false, &p2) {
            CleanupVerdict::AlreadyReleased => {}
            other => panic!("expected already_released, got {other:?}"),
        }
        // 从未存在过的 intent：not_found，同样幂等
        let p3 = params_for("quote:9876543210987654321", Some("x"), 0);
        match cleanup_attempt(&dir, Some(&db), false, &p3) {
            CleanupVerdict::NotFound => {}
            other => panic!("expected not_found, got {other:?}"),
        }
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn active_slot_rejects_release() {
        let dir = tmp_dir("slot");
        let p = params_for("quote:1234567890123456789", Some("x"), 0);
        reserve(&dir, &p.intent_id).unwrap();
        let db = mem_db();
        match cleanup_attempt(&dir, Some(&db), true, &p) {
            CleanupVerdict::Rejected { reason } => assert_eq!(reason, "in_flight"),
            other => panic!("expected in_flight reject, got {other:?}"),
        }
        assert!(dir.join(&p.intent_id).exists());
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn unconfirmed_needs_attest_and_uncertain_never_releases() {
        let dir = tmp_dir("uncertain");
        let db = mem_db();
        // 无 receipt 且无 attest：未知提交/超时形态，拒绝
        let p = params_for("quote:1234567890123456789", None, 0);
        reserve(&dir, &p.intent_id).unwrap();
        match cleanup_attempt(&dir, Some(&db), false, &p) {
            CleanupVerdict::Rejected { reason } => assert_eq!(reason, "attest_required"),
            other => panic!("expected attest_required, got {other:?}"),
        }
        assert!(dir.join(&p.intent_id).exists());
        // quote 点击后读回失败：receipt 证明不确定，attest 也不能放行
        write_receipt(
            &dir,
            &p.intent_id,
            "k",
            &json!({"ok":false,"stage":"quote","error":"quote_readback_unknown"}),
        );
        let p2 = params_for("quote:1234567890123456789", Some("verified"), 0);
        match cleanup_attempt(&dir, Some(&db), false, &p2) {
            CleanupVerdict::Rejected { reason } => assert_eq!(reason, "uncertain_submit"),
            other => panic!("expected uncertain_submit, got {other:?}"),
        }
        assert!(dir.join(&p.intent_id).exists());
        // 本地维护员显式确认无在网帖后，可经审计通道释放历史不确定键；
        // 默认路径仍 fail-closed，成功回执/派发记录/in-flight 不受影响。
        let mut p2_override = params_for("quote:1234567890123456789", Some("verified_no_live_post"), 0);
        p2_override.allow_uncertain = true;
        match cleanup_attempt(&dir, Some(&db), false, &p2_override) {
            CleanupVerdict::Released => {}
            other => panic!("expected operator override release, got {other:?}"),
        }
        assert!(!dir.join(&p2.intent_id).exists());
        let audit = std::fs::read_to_string(dir.join("audit.jsonl")).unwrap();
        assert!(audit.contains("uncertain_operator_override"));
        // article stage=unknown 同样是点击后不确定区
        let akey = "article:2026-12-17:fact-x";
        let pa = params_for(akey, Some("verified"), 0);
        reserve(&dir, &pa.intent_id).unwrap();
        write_receipt(
            &dir,
            &pa.intent_id,
            "k",
            &json!({"ok":false,"stage":"unknown","error":"post_unknown"}),
        );
        match cleanup_attempt(&dir, Some(&db), false, &pa) {
            CleanupVerdict::Rejected { reason } => assert_eq!(reason, "uncertain_submit"),
            other => panic!("expected uncertain_submit, got {other:?}"),
        }
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn success_receipt_rejects() {
        let dir = tmp_dir("success");
        let db = mem_db();
        for (key, outcome) in [
            ("quote:1234567890123456789", json!({"ok":true,"quoteUrl":"https://x.com/ymtuanlive/status/1"})),
            ("quote:2234567890123456789", json!({"ok":false,"stage":"quote","quoteUrl":"https://x.com/ymtuanlive/status/2"})),
            ("article:2026-12-17:fact-y", json!({"ok":true,"stage":"published","postUrl":"https://x.com/ymtuanlive/status/3"})),
            ("article:2026-12-17:fact-z", json!({"ok":false,"stage":"unknown","mutation_evidence":{"mutations":[{"derived":{"tweet_rest_id":"2130000000000000001"}}]}})),
        ] {
            let mut p = params_for(key, Some("verified"), 0);
            p.allow_uncertain = true;
            reserve(&dir, &p.intent_id).unwrap();
            write_receipt(&dir, &p.intent_id, "k", &outcome);
            match cleanup_attempt(&dir, Some(&db), false, &p) {
                CleanupVerdict::Rejected { reason } => assert_eq!(reason, "success_receipt", "{key}"),
                other => panic!("expected success_receipt for {key}, got {other:?}"),
            }
            assert!(dir.join(&p.intent_id).exists(), "{key}");
        }
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn dispatch_recorded_rejects_article() {
        let dir = tmp_dir("dispatch");
        let db = mem_db();
        db.execute(
            "INSERT INTO x_local_dispatch VALUES('2026-12-17','fact-d','x_article')",
            [],
        )
        .unwrap();
        let p = params_for("article:2026-12-17:fact-d", Some("verified"), 0);
        reserve(&dir, &p.intent_id).unwrap();
        match cleanup_attempt(&dir, Some(&db), false, &p) {
            CleanupVerdict::Rejected { reason } => assert_eq!(reason, "dispatch_recorded"),
            other => panic!("expected dispatch_recorded, got {other:?}"),
        }
        assert!(dir.join(&p.intent_id).exists());
        // 同 day 不同 fact 不受影响
        let p2 = params_for("article:2026-12-17:fact-other", Some("verified"), 0);
        reserve(&dir, &p2.intent_id).unwrap();
        match cleanup_attempt(&dir, Some(&db), false, &p2) {
            CleanupVerdict::Released => {}
            other => panic!("expected released, got {other:?}"),
        }
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn pre_click_failure_receipt_releases() {
        let dir = tmp_dir("preclick");
        let db = mem_db();
        // article：stage 停在 publish = check("confirm") 调用及之前失败，
        // 最终发布点击不可能已发生
        let pa = params_for("article:2026-12-17:fact-p", Some("verified"), 0);
        reserve(&dir, &pa.intent_id).unwrap();
        write_receipt(
            &dir,
            &pa.intent_id,
            "k",
            &json!({"ok":false,"stage":"publish","error":"editor_mismatch"}),
        );
        match cleanup_attempt(&dir, Some(&db), false, &pa) {
            CleanupVerdict::Released => {}
            other => panic!("expected released, got {other:?}"),
        }
        // confirm 页内身份/控件闸在点击前抛出：stage 已进入 unknown，但
        // confirm_page_error 白名单证明最终点击不可能已发生。
        let pk = params_for("article:2026-12-17:fact-k", Some("verified"), 0);
        reserve(&dir, &pk.intent_id).unwrap();
        write_receipt(
            &dir,
            &pk.intent_id,
            "k",
            &json!({"ok":false,"stage":"unknown","error":"confirm_page_error:account_unconfirmed"}),
        );
        match cleanup_attempt(&dir, Some(&db), false, &pk) {
            CleanupVerdict::Released => {}
            other => panic!("expected released, got {other:?}"),
        }
        // quote：服务端调用被拒（article_shell_ 前缀）= 点击前失败
        let pq = params_for("quote:1234567890123456789", Some("verified"), 0);
        reserve(&dir, &pq.intent_id).unwrap();
        write_receipt(
            &dir,
            &pq.intent_id,
            "k",
            &json!({"ok":false,"stage":"quote","error":"article_shell_409"}),
        );
        match cleanup_attempt(&dir, Some(&db), false, &pq) {
            CleanupVerdict::Released => {}
            other => panic!("expected released, got {other:?}"),
        }
        // 扩展在任何鼠标输入之前抛出的错误同样是可证点击前失败。
        for err in ["quote_window_unfocused", "quote_target_unstable"] {
            let dir2 = tmp_dir(err);
            let pq2 = params_for("quote:1234567890123456789", Some("verified"), 0);
            reserve(&dir2, &pq2.intent_id).unwrap();
            write_receipt(
                &dir2,
                &pq2.intent_id,
                "k",
                &json!({"ok":false,"stage":"quote","error":err}),
            );
            match cleanup_attempt(&dir2, Some(&db), false, &pq2) {
                CleanupVerdict::Released => {}
                other => panic!("expected released for {err}, got {other:?}"),
            }
            std::fs::remove_dir_all(&dir2).ok();
        }
        // 点击已派发或读回不明的错误仍是不确定区，attest 也不能自动放行。
        for err in ["quote_submit_click_failed", "quote_close_timeout", "quote_submit_unknown"] {
            let dir3 = tmp_dir(&format!("uncertain-{err}"));
            let pq3 = params_for("quote:1234567890123456789", Some("verified"), 0);
            reserve(&dir3, &pq3.intent_id).unwrap();
            write_receipt(
                &dir3,
                &pq3.intent_id,
                "k",
                &json!({"ok":false,"stage":"quote","error":err}),
            );
            match cleanup_attempt(&dir3, Some(&db), false, &pq3) {
                CleanupVerdict::Rejected { reason } => assert_eq!(reason, "uncertain_submit", "{err}"),
                other => panic!("expected uncertain_submit for {err}, got {other:?}"),
            }
            std::fs::remove_dir_all(&dir3).ok();
        }
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn dry_run_reports_without_removing() {
        let dir = tmp_dir("dryrun");
        let db = mem_db();
        let mut p = params_for("quote:1234567890123456789", None, 0);
        p.dry_run = true;
        reserve(&dir, &p.intent_id).unwrap();
        match cleanup_attempt(&dir, Some(&db), false, &p) {
            CleanupVerdict::DryRun { eligible, blocked, basis } => {
                assert!(!eligible);
                assert_eq!(blocked, Some("attest_required"));
                assert!(basis.iter().any(|b| b == "no_receipt"));
            }
            other => panic!("expected dry_run, got {other:?}"),
        }
        assert!(dir.join(&p.intent_id).exists());
        // attest 补上后 dry_run 判 eligible，但仍不删文件
        p.attest = Some("verified".into());
        match cleanup_attempt(&dir, Some(&db), false, &p) {
            CleanupVerdict::DryRun { eligible, blocked, .. } => {
                assert!(eligible);
                assert!(blocked.is_none());
            }
            other => panic!("expected dry_run, got {other:?}"),
        }
        assert!(dir.join(&p.intent_id).exists());
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn too_recent_rejects() {
        let dir = tmp_dir("recent");
        let p = params_for("quote:1234567890123456789", Some("verified"), i64::MAX);
        reserve(&dir, &p.intent_id).unwrap();
        let db = mem_db();
        match cleanup_attempt(&dir, Some(&db), false, &p) {
            CleanupVerdict::Rejected { reason } => assert_eq!(reason, "too_recent"),
            other => panic!("expected too_recent, got {other:?}"),
        }
        assert!(dir.join(&p.intent_id).exists());
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn cleanup_target_parsing_and_slot_ownership() {
        // intentKey 直给：quote 数字 15-20 位、article day+fact
        let (kind, key, day, fact) = cleanup_key_target("quote:1234567890123456789").unwrap();
        assert_eq!(kind, IntentKind::Quote);
        assert_eq!(key, "quote:1234567890123456789");
        assert!(day.is_empty() && fact.is_empty());
        let (kind, key, day, fact) = cleanup_key_target("article:2026-12-17:fact:with:colon").unwrap();
        assert_eq!(kind, IntentKind::Article);
        assert_eq!(day, "2026-12-17");
        assert_eq!(fact, "fact:with:colon");
        assert_eq!(key, "article:2026-12-17:fact:with:colon");
        for bad in [
            "quote:123",
            "quote:12345678901234567890a",
            "article:2026-1-7:x",
            "article:2026-12-17:",
            "article:noday:x",
            "bogus",
            "",
        ] {
            assert!(cleanup_key_target(bad).is_err(), "{bad}");
        }
        let allow = cleanup_target(&json!({
            "intentKey":"article:2026-12-17:fact-x",
            "allowUncertain":true
        }))
        .unwrap();
        assert!(allow.allow_uncertain);
        assert!(cleanup_target(&json!({
            "intentKey":"article:2026-12-17:fact-x",
            "allowUncertain":1
        }))
        .is_err());
        // holds_intent 覆盖 confirm 前（intent）与 confirm 后（confirmed）
        let id = intent_hash("quote:1234567890123456789");
        let mut r = Run {
            intent: Some(id.clone()),
            confirmed: None,
            key: "k".into(),
            snapshot: Value::Null,
            until: Instant::now() + Duration::from_secs(30),
            packet: None,
            outcome: None,
        };
        assert!(r.holds_intent(&id));
        r.intent = None;
        r.confirmed = Some(id.clone());
        assert!(r.holds_intent(&id));
        assert!(!r.holds_intent(&intent_hash("quote:9876543210987654321")));
    }
}
