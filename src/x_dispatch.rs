use crate::{
    article_delivery, browser_routing, browser_work, connection,
    firefox_observer::{DraftCommand, Observer},
    invalid, same_host, ApiError, ApiResult, App,
};
use anyhow::{ensure, Context, Result};
use axum::{
    extract::{Path as RoutePath, State},
    http::{HeaderMap, StatusCode},
    Json,
};
use chrono::{DateTime, Duration, Utc};
use rusqlite::{params, Connection, OptionalExtension, TransactionBehavior};
use serde::Deserialize;
use serde_json::{json, Value};
use std::{
    ffi::OsStr,
    fs,
    path::{Path, PathBuf},
    process::{Command as ProcessCommand, Stdio},
    sync::Arc,
    thread,
    time::{Duration as StdDuration, Instant},
};

const ACCOUNT: &str = "@ymtuanlive";
const CHANNEL: &str = "x_article";
const SHORT: &str = "x";
const ARTICLE_BROWSER: &str = "article_workbench";
const ARTICLE_SHELLING: &str = "shell_dispatching";
// 直接排期的长文行没有旧装版草稿：薄壳链自己在受管 Chrome 里新建草稿，
// 因此 object 用这个哨兵值占位，而不是 X 编辑地址。旧链门禁与新视图都按
// 它区分「已审定直接排期」和「旧 firefox_article_work 装版后放行」。
pub(crate) const DIRECT_ARTICLE_OBJECT: &str = "direct:article-workbench";
const SHELL_RUNNER: &str = "x-article-publish-shell";
const SHELL_ORPHAN_AFTER: StdDuration = StdDuration::from_secs(35 * 60);
const QUOTE_CLOSEOUT_ORPHAN_AFTER: StdDuration = StdDuration::from_secs(12 * 60);
// 文章已在网、quote 钩帖漏发的对账补发：行先切入 quote_redelivering 执行态，
// 补发链（quote-post.mjs 自带发前只读幂等核验）闭环后落回 published 或
// awaiting_reconciliation；执行态中断由收割器按 outcome unknown 收场。
const QUOTE_REDELIVERING: &str = "quote_redelivering";
const QUOTE_REDELIVER_ORPHAN_AFTER: StdDuration = StdDuration::from_secs(20 * 60);
// 官网同步派生的 tick 兜底只回看近 30 个业务日；与人工 backfill 默认窗口一致。
const ARTICLE_SYNC_BACKSCAN_DAYS: i64 = 30;

fn lane(channel: &str) -> &str {
    if channel == SHORT {
        "x-short"
    } else {
        "x-article"
    }
}

enum Approved {
    Article(article_delivery::Pack),
    Short(Value),
}
impl Approved {
    fn version(&self) -> i64 {
        match self {
            Self::Article(p) => p.revision,
            Self::Short(p) => p["revision"].as_i64().unwrap(),
        }
    }
    fn fact(&self) -> &str {
        match self {
            Self::Article(p) => &p.fact,
            Self::Short(p) => p["fact"].as_str().unwrap(),
        }
    }
    fn digest(&self) -> &str {
        match self {
            Self::Article(p) => &p.fingerprint,
            Self::Short(p) => p["fingerprint"].as_str().unwrap(),
        }
    }
}

fn approved(
    db: &Connection,
    day: &str,
    task: i64,
    actor: &str,
    channel: &str,
) -> ApiResult<Approved> {
    match channel {
        CHANNEL => article_delivery::package(db, day, task, actor).map(Approved::Article),
        SHORT => article_delivery::short_package(db, day, task, actor).map(Approved::Short),
        _ => Err(no("未接入此发稿渠道")),
    }
}

fn work_claimed(db: &Connection, task: i64, day: &str, actor: &str) -> rusqlite::Result<bool> {
    db.query_row(
        "SELECT EXISTS(SELECT 1 FROM role_work
        WHERE id=?1 AND day=?2 AND assignee=?3 AND kind='publish' AND state='claimed')",
        params![task, day, actor],
        |r| r.get(0),
    )
}

fn external(db: &Connection, day: &str, fact: &str, channel: &str) -> rusqlite::Result<bool> {
    db.query_row(
        "SELECT EXISTS(SELECT 1 FROM manual_x_handoffs WHERE day=?1 AND fact=?2 AND channel=?3
        AND (planned_at IS NOT NULL OR post_id IS NOT NULL))
        OR (?3='x' AND EXISTS(SELECT 1 FROM short_schedule_authorizations WHERE day=?1 AND fact=?2 AND state<>'local_dispatch'))
        OR (?3='x_article' AND EXISTS(SELECT 1 FROM firefox_article_work WHERE day=?1 AND fact=?2
        AND (release_at IS NOT NULL OR public_url IS NOT NULL)))",
        params![day, fact, channel],
        |r| r.get(0),
    )
}

pub(crate) fn schema(db: &Connection) -> Result<()> {
    db.execute_batch(
        "CREATE TABLE IF NOT EXISTS x_local_dispatch(
        task INTEGER PRIMARY KEY, day TEXT NOT NULL, fact TEXT NOT NULL, channel TEXT NOT NULL,
        rev INTEGER NOT NULL, digest TEXT NOT NULL, actor TEXT NOT NULL, account TEXT NOT NULL,
        object TEXT NOT NULL, profile TEXT NOT NULL, origin TEXT NOT NULL, due TEXT NOT NULL,
        granted TEXT NOT NULL, state TEXT NOT NULL, intent TEXT, payload TEXT, post TEXT,
        outcome TEXT, updated TEXT NOT NULL, UNIQUE(day,fact,channel));
        CREATE TABLE IF NOT EXISTS x_dispatch_windows(
          task INTEGER PRIMARY KEY REFERENCES x_local_dispatch(task),
          closes TEXT NOT NULL, catchup_closes TEXT, catchup_approved_at TEXT)",
    )?;
    let has_carrier: bool = db.query_row(
        "SELECT EXISTS(SELECT 1 FROM pragma_table_info('x_local_dispatch') WHERE name='carrier')",
        [],
        |r| r.get(0),
    )?;
    if !has_carrier {
        db.execute(
            "ALTER TABLE x_local_dispatch ADD COLUMN carrier TEXT NOT NULL DEFAULT 'observer'",
            [],
        )?;
    }
    Ok(())
}

#[derive(Debug)]
struct Entry {
    task: i64,
    day: String,
    fact: String,
    channel: String,
    rev: i64,
    digest: String,
    actor: String,
    account: String,
    object: String,
    profile: String,
    origin: String,
    due: String,
    granted: String,
    state: String,
    intent: Option<String>,
    payload: Option<String>,
    post: Option<String>,
    outcome: Option<String>,
    updated: String,
    closes: Option<String>,
    catchup_closes: Option<String>,
    catchup_approved: Option<String>,
    carrier: String,
}
impl Entry {
    fn view(&self) -> Value {
        json!({"scope":if self.carrier==ARTICLE_BROWSER{"browser_handoff"}else if self.origin=="https://x.com"{"live_approved_dispatch"}else{"loopback_fixture"},"task":self.task,"day":self.day,"fact":self.fact,
            "channel":self.channel,"revision":self.rev,"fingerprint":self.digest,"actor":self.actor,
            "account":self.account,"object":self.object,"due_at":self.due,"target_at":self.due,"granted_at":self.granted,
            "deadline_at":self.closes,"catchup_until":self.catchup_closes,"catchup_approved_at":self.catchup_approved,
            "intent_at":self.intent,"state":self.state,"updated_at":self.updated,
            "public_url":self.post.as_ref().map(|post|format!("{}/ymtuanlive/status/{post}",self.origin)),
            "outcome":self.outcome.as_deref().and_then(|v|serde_json::from_str::<Value>(v).ok())})
    }
    fn deadline(&self) -> Result<DateTime<Utc>> {
        let value = self.catchup_closes.as_ref().or(self.closes.as_ref());
        Ok(if let Some(value) = value {
            DateTime::parse_from_rfc3339(value)?.with_timezone(&Utc)
        } else {
            DateTime::parse_from_rfc3339(&self.due)?.with_timezone(&Utc) + Duration::minutes(5)
        })
    }
    fn catchup(&self, at: DateTime<Utc>) -> bool {
        self.closes
            .as_deref()
            .and_then(|s| DateTime::parse_from_rfc3339(s).ok())
            .is_some_and(|limit| at >= limit)
    }
}

fn load(db: &Connection, task: i64) -> Result<Option<Entry>> {
    Ok(db
        .query_row(
            "SELECT task,day,fact,channel,rev,digest,actor,account,object,profile,origin,due,
        granted,state,intent,payload,post,outcome,updated,closes,catchup_closes,catchup_approved_at,carrier
        FROM x_local_dispatch LEFT JOIN x_dispatch_windows USING(task) WHERE task=?1",
            [task],
            |r| {
                Ok(Entry {
                    task: r.get(0)?,
                    day: r.get(1)?,
                    fact: r.get(2)?,
                    channel: r.get(3)?,
                    rev: r.get(4)?,
                    digest: r.get(5)?,
                    actor: r.get(6)?,
                    account: r.get(7)?,
                    object: r.get(8)?,
                    profile: r.get(9)?,
                    origin: r.get(10)?,
                    due: r.get(11)?,
                    granted: r.get(12)?,
                    state: r.get(13)?,
                    intent: r.get(14)?,
                    payload: r.get(15)?,
                    post: r.get(16)?,
                    outcome: r.get(17)?,
                    updated: r.get(18)?,
                    closes: r.get(19)?,
                    catchup_closes: r.get(20)?,
                    catchup_approved: r.get(21)?,
                    carrier: r.get(22)?,
                })
            },
        )
        .optional()?)
}
const ARTICLE_GUARD: &str = "SELECT CASE
    WHEN EXISTS(SELECT 1 FROM x_local_dispatch WHERE origin=?1 AND account=?2 AND task<>?3
      AND channel='x_article' AND intent IS NOT NULL AND state<>'published'
      AND NOT (state='awaiting_reconciliation' AND post IS NOT NULL AND json_valid(outcome)
        AND json_extract(outcome,'$.delivery.article')='published'
        AND json_extract(outcome,'$.delivery.complete')=0
        AND json_extract(outcome,'$.delivery.incident')='quote_hook_missing'
        AND julianday(intent)<=julianday('now','-75 minutes'))) THEN 'article_unresolved'
    WHEN ?1='https://x.com' AND EXISTS(SELECT 1 FROM firefox_article_work w
      LEFT JOIN article_workbench_receipts b USING(task)
      WHERE w.task<>?3 AND w.public_url IS NULL AND
        (b.intent_at IS NOT NULL OR (b.task IS NULL AND w.release_at IS NOT NULL))) THEN 'article_unresolved'
    WHEN EXISTS(SELECT 1 FROM x_local_dispatch WHERE origin=?1 AND account=?2 AND task<>?3
      AND channel='x_article' AND julianday(intent)>julianday('now','-1 hour')) THEN 'article_last_hour'
    WHEN ?1='https://x.com' AND EXISTS(SELECT 1 FROM firefox_article_work w
      LEFT JOIN article_workbench_receipts b USING(task)
      WHERE w.task<>?3 AND julianday(CASE WHEN b.task IS NULL THEN w.release_at ELSE b.intent_at END)
        >julianday('now','-1 hour')) THEN 'article_last_hour'
    END";
pub(crate) fn live_article_gate(
    db: &Connection,
    account: &str,
    task: i64,
) -> Result<Option<String>> {
    Ok(db.query_row(
        ARTICLE_GUARD,
        params!["https://x.com", account, task],
        |r| r.get(0),
    )?)
}
fn article_gate(db: &Connection, e: &Entry) -> Result<Option<String>> {
    if e.channel != CHANNEL {
        return Ok(None);
    }
    Ok(
        db.query_row(ARTICLE_GUARD, params![e.origin, e.account, e.task], |r| {
            r.get(0)
        })?,
    )
}
fn now() -> String {
    Utc::now().to_rfc3339()
}
fn no(msg: &str) -> ApiError {
    invalid(StatusCode::CONFLICT, msg)
}
fn sql(e: rusqlite::Error) -> ApiError {
    anyhow::Error::from(e).into()
}

pub(crate) fn saved_cover(
    db: &Connection,
    task: i64,
    fingerprint: &str,
    object: &str,
) -> Result<Option<String>> {
    Ok(db.query_row("SELECT json_extract(evidence,'$.steps.preview_readback.cover_media_id')
        FROM firefox_slot_events WHERE task=?1 AND action='article-layout-result' AND json_valid(evidence)
        AND json_extract(evidence,'$.fingerprint')=?2 AND json_extract(evidence,'$.object')=?3
        AND json_extract(evidence,'$.steps.saved_confirmed')=1 ORDER BY number DESC LIMIT 1",
        params![task,fingerprint,object],|r|r.get::<_,Option<String>>(0)).optional()?.flatten())
}

fn enabled(app: &App) -> ApiResult<&str> {
    if app.x_short_live {
        return Ok("https://x.com");
    }
    app.firefox_observer
        .as_ref()
        .and_then(|cfg| cfg.fixture_origin())
        .filter(|_| app.x_dispatch_fixture && !crate::daily_database(&app.db))
        .ok_or_else(|| no("本入口仅用于隔离站点；真实 X 仍由发布岗人工确认"))
}

pub async fn read(
    State(app): State<Arc<App>>,
    RoutePath((day, task)): RoutePath<(String, i64)>,
    h: HeaderMap,
) -> ApiResult<Json<Value>> {
    same_host(&app, &h)?;
    crate::valid_day(&day)?;
    let db = connection(&app.db)?;
    Ok(Json(dispatch_view(&db, &day, task, false)?))
}

pub(crate) fn dispatch_view(
    db: &Connection,
    day: &str,
    task: i64,
    article_only: bool,
) -> ApiResult<Value> {
    let Some(row) = load(db, task)?
        .filter(|row| row.day == day && (!article_only || row.carrier == ARTICLE_BROWSER))
    else {
        return Ok(Value::Null);
    };
    let mut out = row.view();
    if row.carrier == ARTICLE_BROWSER {
        out["effective_deadline_at"] = row.deadline()?.to_rfc3339().into();
        out["schedule_type"] = "local".into();
    }
    if matches!(row.state.as_str(), "queued" | "ready_for_browser")
        && DateTime::parse_from_rfc3339(&row.due).is_ok_and(|v| v <= Utc::now())
    {
        out["wait_reason"] = json!(if Utc::now() >= row.deadline()? {
            Some("window_elapsed_before_submit".to_owned())
        } else if !crate::task_admin::dispatch_enabled(db, &row.channel)? {
            Some("channel_disabled".to_owned())
        } else if row.carrier == ARTICLE_BROWSER
            && browser_work::held_for(db, &row.account, lane(&row.channel))?.is_some()
        {
            Some("account_stop".to_owned())
        } else {
            article_gate(db, &row)?.or_else(|| {
                (row.state == "ready_for_browser").then(|| {
                    if article_shell_consumer_ready(db) {
                        "article_shell_launch_pending".to_owned()
                    } else {
                        "article_shell_waiting_for_chrome".to_owned()
                    }
                })
            })
        });
    }
    Ok(out)
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct PublishWindow {
    due_at: String,
    deadline_at: Option<String>,
    catchup_until: Option<String>,
    #[serde(default)]
    catchup_confirmed: bool,
}

struct Window {
    due: DateTime<chrono::FixedOffset>,
    closes: Option<DateTime<chrono::FixedOffset>>,
    catchup: Option<DateTime<chrono::FixedOffset>>,
}
impl Window {
    fn parse(
        input: PublishWindow,
        channel: &str,
        default_window: Option<Duration>,
    ) -> ApiResult<Self> {
        let due = DateTime::parse_from_rfc3339(&input.due_at)
            .map_err(|_| no("请输入带时区的到期时刻"))?;
        let parse = |raw: &str| {
            DateTime::parse_from_rfc3339(raw)
                .ok()
                .filter(|v| {
                    v.offset().local_minus_utc() == 28800 && v.date_naive() == due.date_naive()
                })
                .ok_or_else(|| no("发布截止须为本业务日内的北京时间"))
        };
        let closes = match (input.deadline_at.as_deref(), default_window) {
            (Some(raw), _) => Some(parse(raw)?),
            (None, Some(span)) => Some(
                due.checked_add_signed(span)
                    .filter(|v| v.date_naive() == due.date_naive())
                    .ok_or_else(|| no("默认截止会跨日，请填写同日的明确截止时刻"))?,
            ),
            (None, None) => None,
        };
        let catchup = input.catchup_until.as_deref().map(parse).transpose()?;
        if closes.is_some_and(|v| v <= due)
            || catchup.is_some() != input.catchup_confirmed
            || catchup
                .is_some_and(|v| channel != CHANNEL || closes.is_none_or(|closes| v <= closes))
        {
            return Err(no("常规截止须晚于到期；长文补发须另行确认且晚于常规截止"));
        }
        Ok(Self {
            due,
            closes,
            catchup,
        })
    }
    fn check_due(&self, day: &str, now: DateTime<Utc>, article_booking: bool) -> ApiResult<()> {
        if self.due.offset().local_minus_utc() != 28800
            || self.due.format("%Y-%m-%d").to_string().as_str() < day
            || self.due <= now
        {
            return Err(no("排期须使用北京时间，晚于现在且不早于稿件业务日"));
        }
        if article_booking {
            let today = now.with_timezone(self.due.offset()).date_naive();
            if (self.due.date_naive() - today).num_days() > 1 {
                return Err(no("X 文章只可预约北京时间今天或明天的档期"));
            }
        } else if self.due > now + Duration::hours(4) {
            return Err(no("到期时刻须为未来四小时内的北京时间"));
        }
        Ok(())
    }
    fn unchanged(&self, row: &Entry) -> bool {
        row.due == self.due.to_rfc3339()
            && row.closes == self.closes.map(|v| v.to_rfc3339())
            && row.catchup_closes == self.catchup.map(|v| v.to_rfc3339())
    }
    fn save(&self, db: &Connection, task: i64) -> ApiResult<()> {
        if let Some(closes) = self.closes {
            db.execute("INSERT INTO x_dispatch_windows(task,closes,catchup_closes,catchup_approved_at) VALUES(?1,?2,?3,?4)",
                params![task,closes.to_rfc3339(),self.catchup.map(|v|v.to_rfc3339()),self.catchup.is_some().then(now)]).map_err(sql)?;
        }
        Ok(())
    }
    fn replace(&self, db: &Connection, task: i64) -> ApiResult<()> {
        if let Some(closes) = self.closes {
            db.execute("INSERT OR REPLACE INTO x_dispatch_windows(task,closes,catchup_closes,catchup_approved_at) VALUES(?1,?2,?3,?4)",
                params![task,closes.to_rfc3339(),self.catchup.map(|v|v.to_rfc3339()),self.catchup.is_some().then(now)]).map_err(sql)?;
        } else {
            db.execute("DELETE FROM x_dispatch_windows WHERE task=?1", [task])
                .map_err(sql)?;
        }
        Ok(())
    }
}

#[cfg(test)]
mod article_booking_tests {
    use super::*;

    #[test]
    fn inventory_can_book_tomorrow_in_beijing_but_not_the_day_after() {
        let now = DateTime::parse_from_rfc3339("2026-12-06T16:15:00Z").unwrap().to_utc();
        let check = |due: &str, article| {
            let window = Window { due: DateTime::parse_from_rfc3339(due).unwrap(), closes: None, catchup: None };
            window.check_due("2026-12-06", now, article).is_ok()
        };
        assert!(check("2026-12-07T09:00:00+08:00", true));
        assert!(check("2026-12-08T21:00:00+08:00", true));
        assert!(!check("2026-12-09T00:00:00+08:00", true));
        assert!(!check("2026-12-07T00:15:00+08:00", true));
        assert!(!check("2026-12-08T09:00:00Z", true));
        assert!(check("2026-12-07T04:15:00+08:00", false));
        assert!(!check("2026-12-07T04:15:01+08:00", false));
    }
}

pub(crate) fn grant_article_browser(
    db: &Connection,
    day: &str,
    task: i64,
    actor: &str,
    pack: &article_delivery::Pack,
    object: &str,
    input: PublishWindow,
) -> ApiResult<()> {
    let window = Window::parse(input, CHANNEL, Some(Duration::minutes(30)))?;
    if let Some(old) = load(db, task)? {
        if old.carrier == ARTICLE_BROWSER
            && old.day == day
            && old.actor == actor
            && old.fact == pack.fact
            && old.rev == pack.revision
            && old.digest == pack.fingerprint
            && old.object == object
            && window.unchanged(&old)
        {
            return Ok(());
        }
        return Err(no("原发布单已有排期，不能换稿或重复放行"));
    }
    window.check_due(day, Utc::now(), true)?;
    if pack.quote_copy().is_none() {
        return Err(no("本版缺 quote 钩帖文案；先把钩帖文案并入审定稿版再排期"));
    }
    let other:bool=db.query_row("SELECT EXISTS(SELECT 1 FROM manual_x_handoffs
        WHERE day=?1 AND fact=?2 AND channel='x_article' AND (planned_at IS NOT NULL OR post_id IS NOT NULL))",
        params![day,pack.fact],|r|r.get(0)).map_err(sql)?;
    if other {
        return Err(no("原稿已有平台排期或原帖"));
    }
    let at = now();
    let inserted = db
        .execute(
            "INSERT OR IGNORE INTO x_local_dispatch(task,day,fact,channel,rev,digest,actor,account,
        object,profile,origin,due,granted,state,updated,carrier)
        VALUES(?1,?2,?3,'x_article',?4,?5,?6,?7,?8,'','https://x.com',?9,?10,'queued',?10,?11)",
            params![
                task,
                day,
                pack.fact,
                pack.revision,
                pack.fingerprint,
                actor,
                ACCOUNT,
                object,
                window.due.to_rfc3339(),
                at,
                ARTICLE_BROWSER
            ],
        )
        .map_err(sql)?;
    if inserted != 1 {
        return Err(no("本选题已有同渠道到点记录"));
    }
    window.save(db, task)?;
    let saved = load(db, task)?.context("未读回本单排期")?;
    browser_work::event(db, task, "x-dispatch-granted", &saved.view().to_string())
}

// 直接排期的行没有旧 firefox_article_work/article_workbench_receipts 办理。
// 它不是「没有原稿回执就放行」：稿版与 quote 钩帖仍由 tick/launch 的
// approved/quote_copy/work_claimed 闸现场复核；这里只确认没有别的渠道
// （平台排期、原帖，或旧链已经开始的放行/提交）在这条稿上逃逸。
fn direct_article_row(e: &Entry) -> bool {
    e.carrier == ARTICLE_BROWSER && e.object == DIRECT_ARTICLE_OBJECT
}

fn browser_article_outside(db: &Connection, e: &Entry) -> rusqlite::Result<bool> {
    let planned: bool = db.query_row(
        "SELECT EXISTS(SELECT 1 FROM manual_x_handoffs WHERE day=?1 AND fact=?2
        AND channel='x_article' AND (planned_at IS NOT NULL OR post_id IS NOT NULL))",
        params![e.day, e.fact],
        |r| r.get(0),
    )?;
    if planned {
        return Ok(true);
    }
    if direct_article_row(e) {
        return db.query_row(
            "SELECT EXISTS(SELECT 1 FROM firefox_article_work w
              LEFT JOIN article_workbench_receipts b USING(task)
              WHERE w.task=?1 AND (w.release_at IS NOT NULL OR w.public_url IS NOT NULL
                OR b.intent_at IS NOT NULL OR b.public IS NOT NULL))",
            params![e.task],
            |r| r.get(0),
        );
    }
    db.query_row("SELECT NOT EXISTS(SELECT 1 FROM article_workbench_receipts b JOIN firefox_article_work w USING(task)
          WHERE b.task=?3 AND w.day=?1 AND w.fact=?2 AND w.rev=?4 AND w.digest=?5 AND w.object=?6
            AND b.reopened IS NOT NULL AND b.intent_at IS NULL AND w.release_at IS NOT NULL AND w.public_url IS NULL)",
        params![e.day,e.fact,e.task,e.rev,e.digest,e.object],|r|r.get(0))
}

pub(crate) fn retry_direct_article_browser(
    db: &Connection,
    day: &str,
    task: i64,
    actor: &str,
    pack: &article_delivery::Pack,
    input: PublishWindow,
) -> ApiResult<()> {
    let window = Window::parse(input, CHANNEL, Some(Duration::minutes(30)))?;
    let Some(old) = load(db, task)?.filter(|row| {
        row.carrier == ARTICLE_BROWSER
            && row.day == day
            && row.actor == actor
            && row.object == DIRECT_ARTICLE_OBJECT
    }) else {
        return Err(no("没有本单可沿原排期补发的直接排期行"));
    };
    if old.fact != pack.fact || old.rev != pack.revision || old.digest != pack.fingerprint {
        return Err(no("原排期对应的审定稿版已变化，不能沿原排期补发"));
    }
    let failure = old
        .outcome
        .as_deref()
        .and_then(|v| serde_json::from_str::<Value>(v).ok())
        .filter(|outcome| {
            if old.intent.is_some() || old.payload.is_some() || old.post.is_some() {
                return false;
            }
            let never_submitted_miss = old.state == "missed"
                && outcome["reason"] == "window_elapsed_before_submit";
            let shell_failure = outcome["runner"] == SHELL_RUNNER
                && ((old.state == "blocked"
                    && outcome["reason"] == "thin_shell_preparation_failed"
                    && matches!(
                        outcome["stage"].as_str(),
                        Some("workspace" | "materialize" | "package")
                    ))
                    || (old.state == "awaiting_reconciliation"
                        && outcome["reason"] == "thin_shell_exit_unknown"
                        && outcome["stage"] == "publish"
                        && publish_evidence_without_submit(outcome)));
            never_submitted_miss || shell_failure
        })
        .ok_or_else(|| no("只有未离开本机且尚未点发布的失败、或未提交即过窗的 missed 直接排期可沿原排期补发；结果不明先对账"))?;
    window.check_due(day, Utc::now(), true)?;
    if pack.quote_copy().is_none() {
        return Err(no("本版缺 quote 钩帖文案；先把钩帖文案并入审定稿版再补发"));
    }
    if browser_article_outside(db, &old).map_err(sql)? {
        return Err(no("原稿已有平台排期、提交意图或原帖，只能沿原记录对账"));
    }
    let at = now();
    let retry_of = json!({"reason":failure["reason"],"stage":failure["stage"],
        "updated_at":old.updated,"evidence_dir":failure["evidence_dir"]});
    let data = json!({"reason":if old.state=="missed"{"thin_shell_missed_reschedule_granted"}else{"thin_shell_materialize_retry_granted"},
        "runner":SHELL_RUNNER,"retry_of":retry_of});
    let changed = db
        .execute(
            "UPDATE x_local_dispatch SET due=?2,granted=?3,state='queued',outcome=?4,updated=?3
             WHERE task=?1 AND state=?5 AND intent IS NULL AND payload IS NULL AND post IS NULL",
            params![task, window.due.to_rfc3339(), at, data.to_string(), old.state],
        )
        .map_err(sql)?;
    if changed != 1 {
        return Err(no("原排期状态已变化，先回读原单，不能重复补发"));
    }
    window.replace(db, task)?;
    let saved = load(db, task)?.context("未读回本单补发排期")?;
    browser_work::event(
        db,
        task,
        "x-dispatch-retry-granted",
        &json!({"retry_of":retry_of,"schedule":saved.view()}).to_string(),
    )?;
    Ok(())
}

// 「文章已发、quote 钩帖漏发」的 awaiting_reconciliation 单的对账补发领取。
// 只动 quote 钩帖，绝不重发正文：行必须已完成文章落账（post/outcome.url 齐），
// 且 delivery 明确是 quote_hook_missing 事故。幂等由两层承重：这里原子切
// quote_redelivering 只领一次；补发链 quote-post.mjs 内部先做只读幂等回查/扫描
// /quotes，已有同文案钩帖直接回既有链接（dedup），不会再点提交。
// 返回补发所需的 (post_url, quote_copy)；调用方在事务提交后拉起执行线程。
pub(crate) fn claim_quote_redelivery(
    db: &Connection,
    day: &str,
    task: i64,
    actor: &str,
    pack: &article_delivery::Pack,
) -> ApiResult<(String, String)> {
    let row = load(db, task)?
        .filter(|r| r.carrier == ARTICLE_BROWSER && r.day == day && r.actor == actor && r.channel == CHANNEL)
        .ok_or_else(|| no("没有本单可补发钩帖的排期行"))?;
    if row.state != "awaiting_reconciliation" {
        return Err(no("只有文章已发但钩帖漏发的待对账单可补发钩帖"));
    }
    if row.fact != pack.fact || row.rev != pack.revision || row.digest != pack.fingerprint {
        return Err(no("原排期对应的审定稿版已变化，不能补发钩帖"));
    }
    let outcome = row
        .outcome
        .as_deref()
        .and_then(|v| serde_json::from_str::<Value>(v).ok())
        .filter(|v| v.is_object())
        .ok_or_else(|| no("原单缺发布回执，先按原单对账"))?;
    if outcome["delivery"]["incident"] != "quote_hook_missing"
        || outcome["delivery"]["article"] != "published"
        || outcome["delivery"]["complete"] != false
    {
        return Err(no("本单不是文章已发但钩帖漏发的对账事故，不能走钩帖补发"));
    }
    if outcome["quote"]["url"].is_string() || outcome["quote"]["status"] == "published" {
        return Err(no("本单钩帖已闭环，不能重复补发"));
    }
    let post_id = row
        .post
        .as_deref()
        .filter(|p| p.len() >= 15 && p.len() <= 20 && p.bytes().all(|b| b.is_ascii_digit()))
        .ok_or_else(|| no("原单缺文章 post 记录，先按原单对账"))?;
    let post_url = outcome["url"]
        .as_str()
        .filter(|u| {
            u.to_ascii_lowercase()
                == format!("https://x.com/ymtuanlive/status/{post_id}").as_str()
        })
        .ok_or_else(|| no("原单文章链接与 post 记录不一致，先按原单对账"))?
        .to_owned();
    let quote_copy = pack
        .quote_copy()
        .ok_or_else(|| no("本版缺 quote 钩帖文案；先把钩帖文案并入审定稿版再补发"))?
        .to_owned();
    let mut data = outcome;
    data["quote_redelivery"] = json!({
        "started_at": now(),
        "runner": SHELL_RUNNER,
        "post_url": post_url,
        "verification": "quote-post.mjs 发前只读扫描 /quotes+主页，命中同文案既有钩帖即幂等收口，绝不重复提交；已有 intent 时先免 intent 只读对账",
    });
    let at = now();
    let changed = db
        .execute(
            "UPDATE x_local_dispatch SET state=?2,outcome=?3,updated=?4
             WHERE task=?1 AND state='awaiting_reconciliation'",
            params![task, QUOTE_REDELIVERING, data.to_string(), at],
        )
        .map_err(sql)?;
    if changed != 1 {
        return Err(no("原排期状态已变化，先回读原单，不能重复补发"));
    }
    browser_work::event(
        db,
        task,
        "x-quote-redelivery-granted",
        &json!({"post_url":post_url,"runner":SHELL_RUNNER}).to_string(),
    )
    .map_err(|err| anyhow::anyhow!("{}", err.1))?;
    Ok((post_url, quote_copy))
}

pub(crate) fn claim_article_browser(
    db: &Connection,
    day: &str,
    task: i64,
    actor: &str,
    pack: &article_delivery::Pack,
    object: &str,
    checked_at: DateTime<chrono::FixedOffset>,
    proof: &Value,
) -> ApiResult<Value> {
    let row = load(db, task)?
        .filter(|r| r.carrier == ARTICLE_BROWSER && r.day == day && r.actor == actor)
        .ok_or_else(|| no("没有本单的长文排期放行"))?;
    let at = Utc::now();
    let due = DateTime::parse_from_rfc3339(&row.due).map_err(anyhow::Error::from)?;
    if row.intent.is_some() {
        return Err(no("本单已有提交意图，只能对账"));
    }
    if row.state != "ready_for_browser"
        || at < due
        || at >= row.deadline()?
        || !crate::task_admin::dispatch_enabled(db, CHANNEL)?
    {
        return Err(no("本机时钟还未放行到点领取、已过窗口或长文排期已关闭"));
    }
    if row.fact != pack.fact
        || row.rev != pack.revision
        || row.digest != pack.fingerprint
        || row.object != object
        || checked_at < due
        || checked_at < at - Duration::minutes(2)
        || browser_article_outside(db, &row).map_err(sql)?
        || browser_work::held_for(db, &row.account, lane(CHANNEL))?.is_some()
        || article_gate(db, &row)?.is_some()
    {
        return Err(no("本单的稿版、草稿、到点观察或账号放行条件已变化"));
    }
    let stamp = at.to_rfc3339();
    let deadline = row.deadline()?.to_rfc3339();
    let payload = json!({"task":task,"day":day,"channel":CHANNEL,"fact":pack.fact,"revision":row.rev,
        "fingerprint":row.digest,"account":row.account,"editor":object,
        "draft_id":object.strip_prefix("https://x.com/compose/articles/edit/"),"due_at":row.due,
        "intent_at":stamp,"expires_at":deadline,"window":if row.catchup(at){"catchup"}else{"regular"},
        "material":pack.browser_packet(day),"editor_readback":proof});
    let n = db
        .execute(
            "UPDATE x_local_dispatch SET state='intent',intent=?2,payload=?3,updated=?2
        WHERE task=?1 AND carrier=?4 AND state='ready_for_browser' AND intent IS NULL",
            params![task, stamp, payload.to_string(), ARTICLE_BROWSER],
        )
        .map_err(sql)?;
    if n != 1 {
        return Err(no("本单已有提交意图，只能对账"));
    }
    browser_work::event(db,task,"x-dispatch-submit-intent",&json!({"at":stamp,"due":row.due,
        "window":payload["window"],"channel":CHANNEL,"revision":row.rev,"digest":row.digest,"object":object}).to_string())?;
    Ok(payload)
}

pub(crate) fn finish_article_browser(
    db: &Connection,
    task: i64,
    post: &str,
    proof: &Value,
) -> ApiResult<()> {
    let Some(row) = load(db, task)?.filter(|r| r.carrier == ARTICLE_BROWSER) else {
        return Ok(());
    };
    if row.intent.is_none()
        || row.post.as_deref().is_some_and(|p| p != post)
        || !matches!(row.state.as_str(), "intent" | "published")
    {
        return Err(no("原长文到点意图或原帖不一致，未覆盖排期回执"));
    }
    outcome(db, &row, "published", Some(post), proof)?;
    Ok(())
}

#[derive(Deserialize)]
#[serde(tag = "action", rename_all = "snake_case", deny_unknown_fields)]
pub enum Action {
    Grant {
        actor: String,
        account: String,
        channel: String,
        revision: i64,
        due_at: String,
        confirmed: bool,
        deadline_at: Option<String>,
        catchup_until: Option<String>,
        #[serde(default)]
        catchup_confirmed: bool,
    },
    Reconcile {
        actor: String,
    },
}

pub async fn apply(
    State(app): State<Arc<App>>,
    RoutePath((day, task)): RoutePath<(String, i64)>,
    h: HeaderMap,
    Json(action): Json<Action>,
) -> ApiResult<Json<Value>> {
    same_host(&app, &h)?;
    crate::valid_day(&day)?;
    let origin = enabled(&app)?;
    let mut conn = connection(&app.db)?;
    let tx = conn
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(sql)?;
    match action {
        Action::Grant {
            actor,
            account,
            channel,
            revision,
            due_at,
            confirmed,
            deadline_at,
            catchup_until,
            catchup_confirmed,
        } => {
            if !confirmed
                || account != ACCOUNT
                || !matches!(channel.as_str(), CHANNEL | SHORT)
                || (origin == "https://x.com" && channel != SHORT)
            {
                return Err(no("需单独确认本账号、本渠道及本版到点放行"));
            }
            let window = Window::parse(
                PublishWindow {
                    due_at,
                    deadline_at,
                    catchup_until,
                    catchup_confirmed,
                },
                &channel,
                None,
            )?;
            let (due, closes, catchup) = (window.due, window.closes, window.catchup);
            if let Some(old) = load(&tx, task)? {
                if old.day == day
                    && old.actor == actor
                    && old.rev == revision
                    && old.account == account
                    && old.origin == origin
                    && old.channel == channel
                    && old.carrier == "observer"
                    && window.unchanged(&old)
                {
                    return Ok(Json(old.view()));
                }
                return Err(no("原发布单已有到点记录，不能换稿或重复放行"));
            }
            window.check_due(&day, Utc::now(), false)?;
            if !work_claimed(&tx, task, &day, &actor).map_err(sql)? {
                return Err(no("只可由本单领取的发布岗放行"));
            }
            if browser_work::held_for(&tx, &account, lane(&channel))?.is_some() {
                return Err(no("账号有访问停点"));
            }
            let pack = approved(&tx, &day, task, &actor, &channel)?;
            if pack.version() != revision {
                return Err(no("待放行版本不是本单当前审定稿"));
            }
            let slot = browser_work::slot(&tx, task)?;
            let (Some(object), Some(profile)) = (slot["object"].as_str(), slot["profile"].as_str())
            else {
                return Err(no("未绑定本单 Firefox 发稿标签"));
            };
            let cfg = app.firefox_observer.as_ref().unwrap();
            if slot["actor"] != actor
                || slot["account"] != account
                || slot["lane"] != lane(&channel)
                || slot["state"] != "attached"
                || if channel == SHORT {
                    object != cfg.short_home()
                } else {
                    object == cfg.home() || !cfg.valid_object(object)
                }
            {
                return Err(no("本单发稿标签、账号或稿件不匹配"));
            }
            cfg.check_profile(Path::new(profile), &app.db)?;
            let eligible:bool=match &pack {
                Approved::Short(p)=>tx.query_row("SELECT EXISTS(SELECT 1 FROM firefox_short_prefill
                    WHERE task=?1 AND revision=?2 AND digest=?3 AND object=?4 AND
                    (?5=0 OR media_attempted_at IS NOT NULL))",
                    params![task,revision,pack.digest(),object,p["media"].is_object()],|r|r.get(0)).map_err(sql)?,
                Approved::Article(_)=>tx.query_row("SELECT EXISTS(SELECT 1 FROM firefox_article_work
                WHERE task=?1 AND day=?2 AND fact=?3 AND rev=?4 AND digest=?5 AND object=?6
                  AND attempted_at IS NOT NULL AND release_at IS NULL AND public_url IS NULL)
                AND EXISTS(SELECT 1 FROM firefox_slot_events WHERE task=?1 AND action='article-layout-result'
                  AND json_valid(evidence) AND json_extract(evidence,'$.fingerprint')=?5
                  AND json_extract(evidence,'$.object')=?6 AND json_extract(evidence,'$.steps.saved_confirmed')=1)",
                params![task,day,pack.fact(),revision,pack.digest(),object],|r|r.get(0)).map_err(sql)?,
            };
            if origin == "https://x.com" {
                let count=tx.execute("UPDATE short_schedule_authorizations SET state='local_dispatch' WHERE day=?1 AND fact=?2 AND rev=?3
                    AND digest=?4 AND actor=?5 AND julianday(target_at)=julianday(?6) AND state='authorized' AND platform_evidence IS NULL",
                    params![day,pack.fact(),revision,pack.digest(),actor,due.to_rfc3339()],).map_err(sql)?;
                if count != 1 {
                    return Err(no("本版没有相同时刻的有效原放行，或已交平台办理"));
                }
            }
            if !eligible || external(&tx, &day, pack.fact(), &channel).map_err(sql)? {
                return Err(no(
                    "先核对原稿的准备回执；已有人工放行、排期或原帖的稿件不能重复办理",
                ));
            }
            let count = tx
                .execute(
                    "INSERT OR IGNORE INTO x_local_dispatch(task,day,fact,channel,rev,digest,actor,
                account,object,profile,origin,due,granted,state,updated)
                VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,'queued',?13)",
                    params![
                        task,
                        day,
                        pack.fact(),
                        channel,
                        revision,
                        pack.digest(),
                        actor,
                        account,
                        object,
                        profile,
                        origin,
                        due.to_rfc3339(),
                        now()
                    ],
                )
                .map_err(sql)?;
            if count != 1 {
                return Err(no("本选题已有同渠道到点记录"));
            }
            window.save(&tx, task)?;
            browser_work::event(
                &tx,
                task,
                "x-dispatch-granted",
                &json!({"channel":channel,"rev":revision,
                "due_at":due.to_rfc3339(),"deadline_at":closes.map(|v|v.to_rfc3339()),
                "catchup_until":catchup.map(|v|v.to_rfc3339()),"account":account,"actor":actor})
                .to_string(),
            )?;
        }
        Action::Reconcile { actor } => {
            let old = load(&tx, task)?
                .filter(|r| {
                    r.day == day
                        && r.actor == actor
                        && r.origin == origin
                        && r.intent.is_some()
                        && r.carrier == "observer"
                })
                .ok_or_else(|| no("没有本发布岗可对账的提交意图"))?;
            if browser_work::held_for(&tx, &old.account, lane(&old.channel))?.is_some() {
                return Err(no("账号有访问停点"));
            }
            if matches!(
                old.state.as_str(),
                "published" | "awaiting_reconciliation" | "account_stopped_after_intent"
            ) {
                tx.execute(
                    "UPDATE x_local_dispatch SET state='intent',updated=?2 WHERE task=?1",
                    params![task, now()],
                )
                .map_err(sql)?;
            }
        }
    }
    tx.commit().map_err(sql)?;
    Ok(Json(load(&conn, task)?.unwrap().view()))
}

fn article_website_sync_state(state: &str) -> bool {
    matches!(
        state,
        "published" | "awaiting_quote_closure" | "quote_redelivering" | "awaiting_reconciliation"
    )
}

fn observe_article_website_sync(
    db: &Connection,
    e: &Entry,
    state: &str,
    post: Option<&str>,
    data: &Value,
) {
    if e.channel != "x_article" || !article_website_sync_state(state) {
        return;
    }
    let outcome_url = data.get("url").and_then(Value::as_str);
    let Some(x_url) = crate::website_blog::canonical_x_status_url(post.or(e.post.as_deref()), outcome_url) else {
        return;
    };
    let title = crate::website_blog::dispatch_title(e.payload.as_deref().unwrap_or("{}"), &e.fact);
    if let Err(error) = crate::website_blog::ensure_x_article_sync_tx(db, &e.day, &e.fact, &title, &x_url) {
        let detail = json!({"state":state,"fact":e.fact,"error":error.to_string(),"x_post_url":x_url});
        let _ = browser_work::event(
            db,
            e.task,
            "website-sync-derivation-failed",
            &detail.to_string(),
        );
        eprintln!("[website-blog] X 长文同步单派生失败但不阻塞 X 发布：{error:#}");
    }
}

fn observe_wechat_mp_enqueue(db: &Connection, e: &Entry, state: &str, post: Option<&str>, data: &Value) {
    if e.channel != "x_article" || state != "published" {
        return;
    }
    let outcome_url = data.get("url").and_then(Value::as_str);
    let Some(x_url) = crate::website_blog::canonical_x_status_url(post.or(e.post.as_deref()), outcome_url) else {
        return;
    };
    if let Err(error) = crate::wechat_mp::auto_enqueue_after_x_publish(
        db,
        &e.day,
        &e.fact,
        e.task,
        e.rev,
        &e.digest,
        &x_url,
    ) {
        let detail = json!({"state":state,"fact":e.fact,"error":error.to_string(),"x_post_url":x_url});
        let _ = browser_work::event(
            db,
            e.task,
            "wechat-mp-derivation-failed",
            &detail.to_string(),
        );
        eprintln!("[wechat-mp] X 长文公众号派生失败但不阻塞 X 发布：{error:#}");
    }
}

// 薄壳 Python 台账脚本会先于 Rust 收口直写 state/post/outcome。此时不能再依赖
// outcome() 触发派生：只要行已经带有公开 post，就用行内 outcome 证据补一次同样的
// 幂等派生。派生失败仍只留事故事件，不反向阻塞 X 发布收口。
fn observe_existing_article_website_sync(db: &Connection, row: &Entry) {
    if row.post.as_deref().is_none_or(|post| post.trim().is_empty()) {
        return;
    }
    let data = row
        .outcome
        .as_deref()
        .and_then(|raw| serde_json::from_str::<Value>(raw).ok())
        .filter(|value| value.is_object())
        .unwrap_or_else(|| json!({}));
    observe_article_website_sync(db, row, &row.state, row.post.as_deref(), &data);
    observe_wechat_mp_enqueue(db, row, &row.state, row.post.as_deref(), &data);
}

fn close_article_publish_role(
    db: &Connection,
    e: &Entry,
    state: &str,
    post: Option<&str>,
    data: &Value,
) {
    if e.channel != CHANNEL {
        return;
    }
    let post = post.or(e.post.as_deref());
    let Some(url) = crate::publish_closeout::article_closeout_url(state, post, data) else {
        return;
    };
    if let Err(error) = crate::publish_closeout::close_role_work(db, e.task, &url, &now()) {
        let detail = json!({"task":e.task,"error":error.to_string(),"x_post_url":url});
        let _ = browser_work::event(
            db,
            e.task,
            "publish-role-closeout-failed",
            &detail.to_string(),
        );
        eprintln!("[publish-closeout] X 长文发布单自动收口失败但不阻塞 X 发布：{error:#}");
    }
}

fn close_existing_article_publish_role(db: &Connection, row: &Entry) {
    if row.post.as_deref().is_none_or(|post| post.trim().is_empty()) {
        return;
    }
    let data = row
        .outcome
        .as_deref()
        .and_then(|raw| serde_json::from_str::<Value>(raw).ok())
        .filter(|value| value.is_object())
        .unwrap_or_else(|| json!({}));
    close_article_publish_role(db, row, &row.state, row.post.as_deref(), &data);
}

fn outcome(
    db: &Connection,
    e: &Entry,
    state: &str,
    post: Option<&str>,
    data: &Value,
) -> Result<()> {
    db.execute("UPDATE x_local_dispatch SET state=?2,post=coalesce(?3,post),outcome=?4,updated=?5 WHERE task=?1",
        params![e.task,state,post,data.to_string(),now()])?;
    browser_work::event(
        db,
        e.task,
        "x-dispatch-result",
        &json!({"state":state,"detail":data}).to_string(),
    )
    .map_err(|e| anyhow::anyhow!("{}", e.1))?;
    observe_article_website_sync(db, e, state, post, data);
    observe_wechat_mp_enqueue(db, e, state, post, data);
    close_article_publish_role(db, e, state, post, data);
    Ok(())
}

fn record_stop(db: &Connection, e: &Entry, page: &Value) -> Result<()> {
    let Some(reason) = page["stop"].as_str() else {
        return Ok(());
    };
    browser_work::record_observed_stop(
        db,
        &e.account,
        e.task,
        reason,
        lane(&e.channel),
        "x_dispatch",
        "本单投递观察停点",
        page,
    )
}

pub(crate) fn media_check(page: &Value, pack: &Value) -> Value {
    let observed = &page["public_media"];
    if pack["dispatch_channel"] == SHORT {
        let wanted = pack["media"]["id"].as_str();
        let count = observed["short_count"].as_u64();
        let current = observed["short_id"].as_str();
        let status = match (wanted, count, current) {
            (None, Some(0), _) => "not_required",
            (Some(_), Some(0), _) => "missing",
            (Some(expected), Some(1), Some(actual)) if expected == actual => "matched",
            (Some(_), Some(1), None) | (_, None, _) => "unknown",
            _ => "mismatch",
        };
        return json!({"status":status,"observed_count":count,"observed_id":current});
    }
    let want = pack["images"].as_array().map_or(0, Vec::len);
    let needed = pack["cover"].is_object();
    if !needed && want == 0 {
        return json!({"status":"not_required"});
    }
    let Some(inline) = observed["inline"].as_array() else {
        return json!({"status":"unknown"});
    };
    let expected = pack["expected_inline"]
        .as_array()
        .filter(|rows| rows.len() == want);
    let expected_cover = pack["expected_cover_media_id"].as_str();
    let known_renderer = observed["fixture"] == true;
    let inline_state = if want == 0 && inline.is_empty() {
        "not_required"
    } else if expected.is_none() || inline.iter().any(|r| r["id"].is_null()) {
        "unknown"
    } else if inline.len() < want {
        if known_renderer {
            "missing"
        } else {
            "not_all_visible"
        }
    } else if inline.len() > want || Some(inline) != expected {
        "wrong_order_or_identity"
    } else {
        "matched"
    };
    let cover_state = if !needed {
        "not_required"
    } else if expected_cover.is_none() {
        "unknown"
    } else if observed["cover_count"] == 0 {
        if known_renderer {
            "missing"
        } else {
            "not_visible"
        }
    } else if observed["cover_id"].is_null() {
        "unknown"
    } else if observed["cover_id"].as_str() != expected_cover {
        "wrong_identity"
    } else {
        "matched"
    };
    let status = if matches!(inline_state, "matched" | "not_required")
        && matches!(cover_state, "matched" | "not_required")
    {
        "matched"
    } else if [inline_state, cover_state].contains(&"missing") {
        "missing"
    } else if inline_state == "wrong_order_or_identity" || cover_state == "wrong_identity" {
        "mismatch"
    } else {
        "unknown"
    };
    json!({"status":status,"inline":inline_state,"cover":cover_state,"expected_inline_count":want,
        "observed_inline":inline,"observed_cover_count":observed["cover_count"]})
}

fn reconcile(db_path: &Path, e: &Entry, observer: &Observer, mut pack: Value) -> Result<()> {
    pack["receipt_post"] = json!(e.post);
    let result = observer.perform(
        DraftCommand::FixtureReceipt { pack: pack.clone() },
        &e.object,
    );
    let Ok(result) = result else {
        let db = connection(db_path)?;
        return outcome(
            &db,
            e,
            "awaiting_reconciliation",
            None,
            &json!({"reason":"public_page_unconfirmed"}),
        );
    };
    let db = connection(db_path)?;
    let page = &result["page"];
    if page["stop"].is_string() {
        record_stop(&db, e, page)?;
        return outcome(
            &db,
            e,
            "account_stopped_after_intent",
            None,
            &json!({"stop":page["stop"]}),
        );
    }
    let observed_at = Utc::now();
    let post = page["post_id"]
        .as_str()
        .filter(|p| e.post.as_deref().is_none_or(|old| old == *p));
    let published = page["published_at"]
        .as_str()
        .and_then(|v| DateTime::parse_from_rfc3339(v).ok());
    let intent = DateTime::parse_from_rfc3339(e.intent.as_deref().context("缺提交意图")?)?;
    if page["type"]
        != if e.channel == SHORT {
            "public_short"
        } else {
            "public_article"
        }
        || page["author"] != "ymtuanlive"
        || page["text_matches"] != true
        || post.is_none()
        || published.is_none_or(|p| p < intent || p > observed_at)
    {
        return outcome(
            &db,
            e,
            "awaiting_reconciliation",
            None,
            &json!({"reason":"same_account_text_time_not_proven"}),
        );
    }
    outcome(
        &db,
        e,
        "published",
        post,
        &json!({"author":page["author"],"text_matched":true,"post_id":post,
            "window":if e.catchup(intent.with_timezone(&Utc)){"catchup"}else{"regular"},
        "published_at":published,"observed_at":observed_at.to_rfc3339(),"media":media_check(page,&pack)}),
    )
}

#[derive(Clone)]
struct ShellJob {
    task: i64,
    day: String,
    fact: String,
    rev: i64,
    digest: String,
    db: PathBuf,
    tools: PathBuf,
    outdir: PathBuf,
    shell_dir: PathBuf,
    api_base: String,
}

struct ProcessOutcome {
    code: Option<i32>,
    timed_out: bool,
}

struct ShellStep {
    stage: &'static str,
    code: Option<i32>,
    timed_out: bool,
    log_tail: String,
    error: Option<String>,
}

fn workbench_root(db_path: &Path) -> PathBuf {
    db_path
        .parent()
        .filter(|p| p.file_name().and_then(|v| v.to_str()) == Some("state"))
        .and_then(|p| p.parent())
        .map(Path::to_path_buf)
        .unwrap_or_else(|| PathBuf::from(env!("CARGO_MANIFEST_DIR")))
}

fn auto_article_shell_enabled(app: &App) -> bool {
    !cfg!(test)
        && app.daily
        && app.task_clock
        && crate::daily_database(&app.db)
        && browser_routing::normal_mode(app)
}

fn article_shell_consumer_ready(db: &Connection) -> bool {
    (|| -> Result<bool> {
        let snap = browser_routing::browser_snapshot(db, "x-article")?;
        if snap["engine"] != "chrome" {
            return Ok(false);
        }
        let Some(engine) = snap["engine"].as_str() else {
            return Ok(false);
        };
        let Some(live) = browser_routing::live_instance(db, engine)? else {
            return Ok(false);
        };
        Ok(live["instance_uuid"] == snap["instance_id"] && live["profile_tag"] == snap["profile_id"])
    })()
    .unwrap_or(false)
}

fn tail_log(path: &Path) -> String {
    let text = fs::read_to_string(path).unwrap_or_default();
    text.chars()
        .rev()
        .take(1600)
        .collect::<Vec<_>>()
        .into_iter()
        .rev()
        .collect()
}

fn run_process(
    program: &str,
    args: &[&OsStr],
    cwd: &Path,
    log_path: &Path,
    timeout: StdDuration,
) -> Result<ProcessOutcome> {
    let stdout = fs::File::create(log_path)?;
    let stderr = stdout.try_clone()?;
    let mut child = ProcessCommand::new(program)
        .args(args)
        .current_dir(cwd)
        .stdin(Stdio::null())
        .stdout(Stdio::from(stdout))
        .stderr(Stdio::from(stderr))
        .spawn()
        .with_context(|| format!("无法启动 {program}"))?;
    let started = Instant::now();
    loop {
        if let Some(status) = child.try_wait()? {
            return Ok(ProcessOutcome { code: status.code(), timed_out: false });
        }
        if started.elapsed() >= timeout {
            let _ = child.kill();
            let _ = child.wait();
            return Ok(ProcessOutcome { code: None, timed_out: true });
        }
        thread::sleep(StdDuration::from_millis(500));
    }
}

fn shell_step(
    stage: &'static str,
    program: &str,
    args: &[&OsStr],
    cwd: &Path,
    log_path: &Path,
    timeout: StdDuration,
) -> ShellStep {
    match run_process(program, args, cwd, log_path, timeout) {
        Ok(done) => ShellStep {
            stage,
            code: done.code,
            timed_out: done.timed_out,
            log_tail: tail_log(log_path),
            error: None,
        },
        Err(err) => ShellStep {
            stage,
            code: None,
            timed_out: false,
            log_tail: tail_log(log_path),
            error: Some(format!("{err:#}")),
        },
    }
}

fn shell_step_failed(step: &ShellStep) -> bool {
    step.error.is_some() || step.timed_out || step.code != Some(0)
}

fn run_article_shell_job(job: ShellJob) -> ShellStep {
    if let Err(err) = fs::create_dir_all(&job.outdir) {
        return ShellStep {
            stage: "workspace",
            code: None,
            timed_out: false,
            log_tail: String::new(),
            error: Some(format!("{err:#}")),
        };
    }
    let material_json = job.outdir.join("material.json");
    let material_log = job.outdir.join("materialize-db.log");
    let material_script = job.tools.join("materialize-from-db.py");
    let rev = job.rev.to_string();
    let step = shell_step(
        "materialize",
        "python",
        &[
            material_script.as_os_str(),
            job.db.as_os_str(),
            OsStr::new(&job.day),
            OsStr::new(&job.fact),
            OsStr::new(&rev),
            material_json.as_os_str(),
        ],
        &job.tools,
        &material_log,
        StdDuration::from_secs(90),
    );
    if shell_step_failed(&step) {
        return step;
    }

    let package_log = job.outdir.join("materialize-package.log");
    let package_script = job.tools.join("materialize.mjs");
    let step = shell_step(
        "package",
        "node",
        &[
            package_script.as_os_str(),
            material_json.as_os_str(),
            job.outdir.as_os_str(),
            OsStr::new("--api-base"),
            OsStr::new(&job.api_base),
        ],
        &job.tools,
        &package_log,
        StdDuration::from_secs(120),
    );
    if shell_step_failed(&step) {
        return step;
    }

    let publish_log = job.outdir.join("publish.log");
    let publish_script = job.tools.join("publish-article.mjs");
    let note = job.outdir.join("note.md");
    let task = job.task.to_string();
    shell_step(
        "publish",
        "node",
        &[
            publish_script.as_os_str(),
            note.as_os_str(),
            OsStr::new("--mode"),
            OsStr::new("production"),
            OsStr::new("--fact"),
            OsStr::new(&job.fact),
            OsStr::new("--day"),
            OsStr::new(&job.day),
            OsStr::new("--task"),
            OsStr::new(&task),
            OsStr::new("--digest"),
            OsStr::new(&job.digest),
            OsStr::new("--rev"),
            OsStr::new(&rev),
            OsStr::new("--db"),
            job.db.as_os_str(),
            OsStr::new("--shell-dir"),
            job.shell_dir.as_os_str(),
            OsStr::new("--api-base"),
            OsStr::new(&job.api_base),
            OsStr::new("--workbench-scheduled"),
        ],
        &job.tools,
        &publish_log,
        StdDuration::from_secs(30 * 60),
    )
}

fn settle_article_shell_job(db_path: &Path, task: i64, step: &ShellStep, outdir: &Path) {
    let Ok(db) = connection(db_path) else {
        return;
    };
    let Ok(Some(row)) = load(&db, task) else {
        return;
    };
    if row.state != ARTICLE_SHELLING {
        observe_existing_article_website_sync(&db, &row);
        close_existing_article_publish_role(&db, &row);
        return;
    }
    let known_no_submit = matches!(step.stage, "workspace" | "materialize" | "package");
    let (state, reason) = if known_no_submit {
        ("blocked", "thin_shell_preparation_failed")
    } else if step.timed_out {
        ("awaiting_reconciliation", "thin_shell_outcome_unknown")
    } else if step.code == Some(0) {
        ("awaiting_reconciliation", "thin_shell_success_unclosed")
    } else {
        ("awaiting_reconciliation", "thin_shell_exit_unknown")
    };
    let data = json!({"reason":reason,"runner":SHELL_RUNNER,"stage":step.stage,
        "exit":step.code,"timed_out":step.timed_out,"error":step.error,
        "log_tail":step.log_tail,"evidence_dir":outdir,"automatic_retry":false,
        "delivery_incident":(!known_no_submit).then_some("article_shell_outcome_unknown")});
    let _ = outcome(&db, &row, state, None, &data);
}

fn execute_article_shell_job(job: ShellJob) {
    let step = run_article_shell_job(job.clone());
    settle_article_shell_job(&job.db, job.task, &step, &job.outdir);
}

fn fail_article_shell_launch(db_path: &Path, task: i64, error: &str) {
    let Ok(db) = connection(db_path) else {
        return;
    };
    let Ok(Some(row)) = load(&db, task) else {
        return;
    };
    if row.state == ARTICLE_SHELLING {
        let _ = outcome(
            &db,
            &row,
            "blocked",
            None,
            &json!({"reason":"thin_shell_launch_failed","runner":SHELL_RUNNER,
                "error":error,"automatic_retry":false}),
        );
    }
}

// ── quote 钩帖对账补发执行链 ──
// 只跑 quote-post.mjs 一次（无 intent 时先发前只读扫描 /quotes；已有 quote intent
// 时先 verifyOnly 免 intent 只读回查 /quotes+主页），随后用
// update-quote-ledger.py 把结果合入同一 dispatch row outcome——与薄壳链首发
// 时的钩帖闭环完全同一本账，不另立第二套。补发绝不触碰正文：
// quote-post.mjs 只接收 post_url + 钩帖文案，没有文章发布入口。
#[derive(Clone)]
pub(crate) struct QuoteRedeliverJob {
    pub(crate) task: i64,
    pub(crate) day: String,
    pub(crate) fact: String,
    pub(crate) digest: String,
    pub(crate) db: PathBuf,
    pub(crate) tools: PathBuf,
    pub(crate) outdir: PathBuf,
    pub(crate) shell_dir: PathBuf,
    pub(crate) api_base: String,
    pub(crate) post_url: String,
    pub(crate) quote_copy: String,
}

pub(crate) fn quote_redeliver_job_for(
    app: &App,
    row_task: i64,
    rev: i64,
    digest: &str,
    post_url: String,
    quote_copy: String,
    day: &str,
    fact: &str,
) -> QuoteRedeliverJob {
    let stamp = Utc::now().format("%Y%m%d%H%M%S%3f").to_string();
    let (db, tools, _, shell_dir) = shell_job_paths(&app.db, row_task, rev, &stamp);
    let outdir = db
        .with_file_name("article-auto-dispatch")
        .join(format!("task{row_task}-r{rev}-quote-{stamp}"));
    QuoteRedeliverJob {
        task: row_task,
        day: day.to_owned(),
        fact: fact.to_owned(),
        digest: digest.to_owned(),
        db,
        tools,
        outdir,
        shell_dir,
        api_base: format!("http://127.0.0.1:{}", app.port),
        post_url,
        quote_copy,
    }
}

// 从 quote-post.mjs 的输出里摘钩帖 permalink：与 publish-article.mjs 同一判据。
fn quote_url_from_log(log: &str) -> Option<String> {
    for line in log.lines() {
        for marker in ["QUOTE POSTED ", "ALREADY QUOTED "] {
            if let Some(at) = line.find(marker) {
                let url = line[at + marker.len()..]
                    .split_whitespace()
                    .next()
                    .unwrap_or_default()
                    .trim();
                if url.len() >= 15 && url.starts_with("https://x.com/") {
                    return Some(url.to_owned());
                }
            }
        }
    }
    None
}

// quote-post.mjs 在 managed outcome 后单行输出结构化 readback 证据。
// 补发链与首发链共用 update-quote-ledger.py，因此这里同一判据摘出同一可选字段。
fn quote_readback_from_log(log: &str) -> Option<Value> {
    for line in log.lines() {
        if let Some(at) = line.find("quote_readback=") {
            let raw = line[at + "quote_readback=".len()..].trim();
            if let Ok(value) = serde_json::from_str::<Value>(raw) {
                if value.is_object() {
                    return Some(value);
                }
            }
        }
    }
    None
}

fn run_quote_redeliver_job(job: &QuoteRedeliverJob) -> (ShellStep, Option<ShellStep>) {
    let failed = |stage: &'static str, err: &str| ShellStep {
        stage,
        code: None,
        timed_out: false,
        log_tail: String::new(),
        error: Some(err.to_owned()),
    };
    if let Err(err) = fs::create_dir_all(&job.outdir) {
        return (failed("workspace", &format!("{err:#}")), None);
    }
    let copy_path = job.outdir.join("quote-copy.txt");
    if let Err(err) = fs::write(&copy_path, format!("{}\n", job.quote_copy.trim())) {
        return (failed("workspace", &format!("{err:#}")), None);
    }
    let log_path = job.outdir.join("quote-redeliver.log");
    let script = job.tools.join("quote-post.mjs");
    let task = job.task.to_string();
    let step = shell_step(
        "quote",
        "node",
        &[
            script.as_os_str(),
            OsStr::new("--url"),
            OsStr::new(&job.post_url),
            OsStr::new("--text"),
            copy_path.as_os_str(),
            OsStr::new("--day"),
            OsStr::new(&job.day),
            OsStr::new("--fact"),
            OsStr::new(&job.fact),
            OsStr::new("--task"),
            OsStr::new(&task),
            OsStr::new("--digest"),
            OsStr::new(&job.digest),
            OsStr::new("--shell-dir"),
            job.shell_dir.as_os_str(),
            OsStr::new("--api-base"),
            OsStr::new(&job.api_base),
        ],
        &job.tools,
        &log_path,
        StdDuration::from_secs(10 * 60),
    );
    // 无论钩帖成败都要按既有闭环口径结账：quote-result.json 与
    // update-quote-ledger.py 是薄壳链首发时同一本账，形状保持逐字一致。
    let log_text = fs::read_to_string(&log_path).unwrap_or_default();
    let quote_url = quote_url_from_log(&log_text);
    let tail: String = log_text
        .lines()
        .rev()
        .take(6)
        .collect::<Vec<_>>()
        .into_iter()
        .rev()
        .collect::<Vec<_>>()
        .join(" | ")
        .chars()
        .take(500)
        .collect();
    let mut result = json!({
        "ran": true,
        "exit": step.code,
        "error": step.error,
        "quoteUrl": quote_url,
        "tail": tail,
        "timed_out": step.timed_out,
        "redelivery": true,
    });
    if let Some(readback) = quote_readback_from_log(&log_text) {
        result["readback"] = readback;
    }
    let result_path = job.outdir.join("quote-result.json");
    if let Err(err) = fs::write(&result_path, serde_json::to_string_pretty(&result).unwrap_or_default()) {
        return (step, Some(failed("quote_ledger", &format!("{err:#}"))));
    }
    let ledger_script = job.tools.join("update-quote-ledger.py");
    let ledger_log = job.outdir.join("quote-ledger.log");
    let closeout = shell_step(
        "quote_ledger",
        "python",
        &[
            ledger_script.as_os_str(),
            job.db.as_os_str(),
            OsStr::new("--task"),
            OsStr::new(&task),
            OsStr::new("--day"),
            OsStr::new(&job.day),
            OsStr::new("--fact"),
            OsStr::new(&job.fact),
            OsStr::new("--quote"),
            result_path.as_os_str(),
        ],
        &job.tools,
        &ledger_log,
        StdDuration::from_secs(60),
    );
    (step, Some(closeout))
}

fn settle_quote_redeliver_job(
    db_path: &Path,
    task: i64,
    step: &ShellStep,
    closeout: Option<&ShellStep>,
    outdir: &Path,
) {
    let Ok(db) = connection(db_path) else {
        return;
    };
    let Ok(Some(row)) = load(&db, task) else {
        return;
    };
    // update-quote-ledger.py 成功结账时行已落 published/awaiting_reconciliation，
    // 不再覆盖；只有行还停在执行态（closeout 未跑或失败）才按未闭环收场。
    if row.state != QUOTE_REDELIVERING {
        observe_existing_article_website_sync(&db, &row);
        close_existing_article_publish_role(&db, &row);
        return;
    }
    let mut data = row
        .outcome
        .as_deref()
        .and_then(|v| serde_json::from_str::<Value>(v).ok())
        .filter(|v| v.is_object())
        .unwrap_or_else(|| json!({}));
    data["quote_redelivery"]["finished_at"] = json!(now());
    data["quote_redelivery"]["exit"] = json!(step.code);
    data["quote_redelivery"]["timed_out"] = json!(step.timed_out);
    data["quote_redelivery"]["closeout"] = json!(closeout.map(|c| json!({
        "exit": c.code, "timed_out": c.timed_out, "error": c.error,
        "log_tail": c.log_tail,
    })));
    data["reason"] = json!("quote_redelivery_unclosed");
    data["runner"] = json!(SHELL_RUNNER);
    data["automatic_retry"] = json!(false);
    data["delivery_incident"] = json!("quote_hook_missing");
    data["detail"] = json!("quote_redelivery_closeout_missing");
    data["evidence_dir"] = json!(outdir);
    data["log_tail"] = json!(step.log_tail);
    let _ = outcome(&db, &row, "awaiting_reconciliation", None, &data);
}

fn execute_quote_redeliver_job(job: QuoteRedeliverJob) {
    let (step, closeout) = run_quote_redeliver_job(&job);
    settle_quote_redeliver_job(&job.db, job.task, &step, closeout.as_ref(), &job.outdir);
}

pub(crate) fn spawn_quote_redeliver_job(app: &App, job: QuoteRedeliverJob) {
    let db_path = app.db.clone();
    let task = job.task;
    if let Err(err) = thread::Builder::new()
        .name(format!("x-quote-redeliver-{task}"))
        .spawn(move || execute_quote_redeliver_job(job))
    {
        // 线程拉不起来时行不能死在执行态：按发射失败落回待对账。
        if let Ok(db) = connection(&db_path) {
            if let Ok(Some(row)) = load(&db, task) {
                if row.state == QUOTE_REDELIVERING {
                    let mut data = row
                        .outcome
                        .as_deref()
                        .and_then(|v| serde_json::from_str::<Value>(v).ok())
                        .filter(|v| v.is_object())
                        .unwrap_or_else(|| json!({}));
                    data["reason"] = json!("quote_redelivery_launch_failed");
                    data["automatic_retry"] = json!(false);
                    data["delivery_incident"] = json!("quote_hook_missing");
                    data["detail"] = json!(err.to_string());
                    let _ = outcome(&db, &row, "awaiting_reconciliation", None, &data);
                }
            }
        }
    }
}

#[cfg(windows)]
fn shell_compatible_db_path(path: &Path) -> PathBuf {
    use std::path::Component;

    let mut components = path.components();
    let Some(Component::Prefix(prefix)) = components.next() else {
        return path.to_path_buf();
    };
    match prefix.kind() {
        std::path::Prefix::VerbatimDisk(drive) => {
            let mut out = PathBuf::from(format!("{}:", drive as char));
            out.push(components.as_path());
            out
        }
        std::path::Prefix::VerbatimUNC(server, share) => {
            let mut out = PathBuf::from(r"\\");
            out.push(server);
            out.push(share);
            out.push(components.as_path());
            out
        }
        _ => path.to_path_buf(),
    }
}

#[cfg(not(windows))]
fn shell_compatible_db_path(path: &Path) -> PathBuf {
    path.to_path_buf()
}

// 薄壳链每个路径（db、脚本目录、输出目录、shell 目录）都要先还原成普通 Win32 路径：
// Python sqlite3 URI 不接受 `\\?\` 前缀，Node 24.13 解析 `\\?\` 脚本路径会直接崩溃。
fn shell_job_paths(db_path: &Path, task: i64, rev: i64, stamp: &str) -> (PathBuf, PathBuf, PathBuf, PathBuf) {
    let db = shell_compatible_db_path(db_path);
    let tools = workbench_root(&db).join("tools").join("x-article-publish");
    let outdir = db
        .with_file_name("article-auto-dispatch")
        .join(format!("task{task}-r{rev}-{stamp}"));
    let shell_dir = db.with_file_name("article-shell");
    (db, tools, outdir, shell_dir)
}

fn shell_job_for(app: &App, row: &Entry) -> ShellJob {
    let stamp = Utc::now().format("%Y%m%d%H%M%S%3f").to_string();
    let (db, tools, outdir, shell_dir) = shell_job_paths(&app.db, row.task, row.rev, &stamp);
    ShellJob {
        task: row.task,
        day: row.day.clone(),
        fact: row.fact.clone(),
        rev: row.rev,
        digest: row.digest.clone(),
        db,
        tools,
        outdir,
        shell_dir,
        api_base: format!("http://127.0.0.1:{}", app.port),
    }
}

// local_result...result_409 只允许一种极窄补救形状：submit 已被接受，
// 但扩展从未 next 领取包；服务端 75 秒未领取租约到期后，本地轮询 result 被 409。
// 总耗时必须落在首轮未领取租约窗口（70–120 秒）：过短可能是进程重启丢 SLOT
// 后的执行不明，过长则可能已经进入 next 领取后的 900 秒执行租约。reason 必须是
// 首轮 result 409 本身（不接受 submit 超时/回执丢失前缀），steps 必须为空；
// 其它 transport 错误仍全部按结果不明处理。
fn transport_result_conflict_before_browser_claim(doc: &Value) -> bool {
    if doc["stage"] != "transport"
        || !doc["steps"].as_array().is_some_and(|steps| steps.is_empty())
        || !doc["elapsed_ms"]
            .as_u64()
            .is_some_and(|ms| (70_000..120_000).contains(&ms))
    {
        return false;
    }
    let Some(reason) = doc["reason"].as_str() else {
        return false;
    };
    const MARK: &str = "local_result_article_shell_result_409_";
    let Some(digits_ms) = reason.strip_prefix(MARK) else {
        return false;
    };
    digits_ms
        .strip_suffix("ms")
        .is_some_and(|digits| !digits.is_empty() && digits.bytes().all(|b| b.is_ascii_digit()))
}

// 「薄壳 exit 非零 → awaiting_reconciliation」里，有一部分在点发布之前就已失败：
// publish-article.mjs 的 publish-evidence 记录 ok=false 且 stage 仍是
// create/load/client_verify/server_verify（article-shell.js 只在 stage=publish 才点发布）。
// transport 的未领取 result_409 同样发生在包离开本机前。只有证据文件明确落在
// 这些阶段、且没有 postUrl/postId 时，才允许按未提交补发。
fn publish_evidence_without_submit(outcome: &Value) -> bool {
    let Some(dir) = outcome["evidence_dir"].as_str().map(Path::new) else {
        return false;
    };
    if !dir
        .components()
        .any(|c| c.as_os_str() == "article-auto-dispatch")
    {
        return false;
    }
    let Ok(entries) = fs::read_dir(dir.join("publish-evidence")) else {
        return false;
    };
    let mut latest: Option<(std::time::SystemTime, Value)> = None;
    for entry in entries.flatten() {
        let path = entry.path();
        if path.extension().and_then(|v| v.to_str()) != Some("json") {
            continue;
        }
        let Ok(raw) = fs::read_to_string(&path) else {
            continue;
        };
        let Ok(doc) = serde_json::from_str::<Value>(&raw) else {
            continue;
        };
        let at = entry
            .metadata()
            .and_then(|m| m.modified())
            .unwrap_or(std::time::UNIX_EPOCH);
        if latest.as_ref().is_none_or(|(prev, _)| at >= *prev) {
            latest = Some((at, doc));
        }
    }
    latest.is_some_and(|(_, doc)| {
        doc["ok"] == false
            && (matches!(
                doc["stage"].as_str(),
                Some("create" | "load" | "client_verify" | "server_verify")
            ) || transport_result_conflict_before_browser_claim(&doc))
            && doc["postUrl"].is_null()
            && doc["postId"].is_null()
            && doc["reason"].as_str().is_some_and(|r| !r.is_empty())
    })
}

// 到点的 ready_for_browser 行原子切入薄壳执行态；同一行只能领取一次。
fn claim_shell_dispatch(tx: &Connection, row: &Entry) -> Result<bool> {
    let at = now();
    let data = json!({"reason":"due_for_thin_shell","runner":SHELL_RUNNER,
        "started_at":at,"due_at":row.due,
        "window":if row.catchup(Utc::now()){"catchup"}else{"regular"}});
    let claimed = tx.execute(
        "UPDATE x_local_dispatch SET state=?2,outcome=?3,updated=?4
         WHERE task=?1 AND carrier=?5 AND state='ready_for_browser' AND intent IS NULL AND post IS NULL",
        params![row.task, ARTICLE_SHELLING, data.to_string(), at, ARTICLE_BROWSER],
    )?;
    if claimed == 1 {
        browser_work::event(
            tx,
            row.task,
            "x-dispatch-result",
            &json!({"state":ARTICLE_SHELLING,"detail":data}).to_string(),
        )
        .map_err(|err| anyhow::anyhow!("{}", err.1))?;
    }
    Ok(claimed == 1)
}

fn launch_ready_article_shells(app: &App, db: &mut Connection) -> Result<()> {
    if !auto_article_shell_enabled(app) {
        return Ok(());
    }
    if db.query_row(
        "SELECT EXISTS(SELECT 1 FROM x_local_dispatch WHERE carrier=?1 AND state=?2)",
        params![ARTICLE_BROWSER, ARTICLE_SHELLING],
        |r| r.get::<_, bool>(0),
    )? {
        return Ok(());
    }
    // 浏览器/扩展活性涉及本机文件与注册表观察，绝不能放进 Immediate 写事务；
    // 在事务外读一次，本秒最多也只处理一个 due row。
    let consumer_ready = article_shell_consumer_ready(db);
    let ids = {
        let mut q = db.prepare("SELECT task FROM x_local_dispatch WHERE carrier=?1
            AND state='ready_for_browser' AND julianday(due)<=julianday('now') ORDER BY due,task LIMIT 1")?;
        let rows = q.query_map([ARTICLE_BROWSER], |r| r.get::<_, i64>(0))?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        rows
    };
    for task in ids {
        let mut job = None;
        {
            let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
            let Some(row) = load(&tx, task)?.filter(|r| {
                r.intent.is_none()
                    && r.post.is_none()
                    && r.carrier == ARTICLE_BROWSER
                    && r.state == "ready_for_browser"
            }) else {
                tx.commit()?;
                continue;
            };
            let blocked = |tx: &Connection, row: &Entry, data: Value| -> Result<()> {
                outcome(tx, row, "blocked", None, &data)
            };
            if Utc::now() >= row.deadline()? {
                outcome(
                    &tx,
                    &row,
                    "missed",
                    None,
                    &json!({"reason":"window_elapsed_before_submit","runner":SHELL_RUNNER}),
                )?;
            } else if !crate::task_admin::dispatch_enabled(&tx, CHANNEL)?
                || browser_work::held_for(&tx, &row.account, lane(CHANNEL))
                    .map_err(|err| anyhow::anyhow!("{}", err.1))?
                    .is_some()
                || article_gate(&tx, &row)?.is_some()
            {
                // 开关、停点和一小时/未决闸都是可恢复的到点条件：保持 ready_for_browser，
                // 不把一个可解除的等待改判成永久阻断；最终时限仍由 missed 结算。
            } else if !consumer_ready {
                // Chrome/扩展尚未接管时保持 ready_for_browser；最终时限由既有错过结算负责。
            } else {
                let pack = approved(&tx, &row.day, task, &row.actor, CHANNEL).ok().and_then(|p| {
                    matches!(p, Approved::Article(_))
                        .then_some(p)
                        .filter(|p| p.version() == row.rev && p.digest() == row.digest)
                });
                let Some(Approved::Article(pack)) = pack else {
                    blocked(&tx, &row, json!({"reason":"release_guard_changed","runner":SHELL_RUNNER}))?;
                    tx.commit()?;
                    continue;
                };
                if pack.quote_copy().is_none() {
                    blocked(&tx, &row, json!({"reason":"missing_quote_copy","runner":SHELL_RUNNER,
                        "delivery_incident":"quote_hook_missing","automatic_retry":false}))?;
                } else if !work_claimed(&tx, task, &row.day, &row.actor)?
                    || browser_article_outside(&tx, &row)?
                {
                    blocked(&tx, &row, json!({"reason":"release_guard_changed","runner":SHELL_RUNNER}))?;
                } else if claim_shell_dispatch(&tx, &row)? {
                    job = Some(shell_job_for(app, &row));
                }
            }
            tx.commit()?;
        }
        if let Some(job) = job {
            let db_path = app.db.clone();
            let task = job.task;
            if let Err(err) = thread::Builder::new()
                .name(format!("x-article-shell-{task}"))
                .spawn(move || execute_article_shell_job(job))
            {
                fail_article_shell_launch(&db_path, task, &err.to_string());
            }
        }
    }
    Ok(())
}

fn reap_orphaned_article_shells(db: &mut Connection) -> Result<()> {
    let cutoff = (Utc::now() - Duration::seconds(SHELL_ORPHAN_AFTER.as_secs() as i64)).to_rfc3339();
    let ids = {
        let mut q = db.prepare("SELECT task FROM x_local_dispatch WHERE carrier=?1 AND state=?2 AND updated<?3")?;
        let rows = q.query_map(params![ARTICLE_BROWSER, ARTICLE_SHELLING, cutoff], |r| r.get::<_, i64>(0))?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        rows
    };
    for task in ids {
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        if let Some(row) = load(&tx, task)?.filter(|r| r.state == ARTICLE_SHELLING) {
            outcome(
                &tx,
                &row,
                "awaiting_reconciliation",
                None,
                &json!({"reason":"thin_shell_outcome_unknown","runner":SHELL_RUNNER,
                    "automatic_retry":false,"delivery_incident":"article_shell_outcome_unknown",
                    "detail":"runner_timeout_or_workbench_restart"}),
            )?;
        }
        tx.commit()?;
    }
    Ok(())
}

fn reap_interrupted_quote_closures(db: &mut Connection) -> Result<()> {
    let cutoff = (Utc::now() - Duration::seconds(QUOTE_CLOSEOUT_ORPHAN_AFTER.as_secs() as i64)).to_rfc3339();
    let ids = {
        let mut q = db.prepare("SELECT task FROM x_local_dispatch WHERE carrier=?1 AND state='awaiting_quote_closure' AND updated<?2")?;
        let rows = q.query_map(params![ARTICLE_BROWSER, cutoff], |r| r.get::<_, i64>(0))?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        rows
    };
    for task in ids {
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        if let Some(row) = load(&tx, task)?.filter(|r| r.state == "awaiting_quote_closure") {
            let mut data = row
                .outcome
                .as_deref()
                .and_then(|v| serde_json::from_str::<Value>(v).ok())
                .filter(|v| v.is_object())
                .unwrap_or_else(|| json!({}));
            data["reason"] = json!("quote_closeout_interrupted");
            data["runner"] = json!(SHELL_RUNNER);
            data["automatic_retry"] = json!(false);
            data["delivery_incident"] = json!("quote_hook_missing");
            data["detail"] = json!("article_ledger_written_but_quote_closeout_missing");
            outcome(&tx, &row, "awaiting_reconciliation", None, &data)?;
        }
        tx.commit()?;
    }
    Ok(())
}

// quote_redelivering 超过执行上限仍未闭环（工作台重启/进程被杀）：行不能死
// 在执行态。钩帖是否发出不明，按 outcome unknown 落回待对账，事故定性不变；
// 已有 quote_redelivery 段的 outcome 证据逐字保留。
fn reap_interrupted_quote_redeliveries(db: &mut Connection) -> Result<()> {
    let cutoff = (Utc::now() - Duration::seconds(QUOTE_REDELIVER_ORPHAN_AFTER.as_secs() as i64)).to_rfc3339();
    let ids = {
        let mut q = db.prepare("SELECT task FROM x_local_dispatch WHERE carrier=?1 AND state=?2 AND updated<?3")?;
        let rows = q.query_map(params![ARTICLE_BROWSER, QUOTE_REDELIVERING, cutoff], |r| r.get::<_, i64>(0))?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        rows
    };
    for task in ids {
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        if let Some(row) = load(&tx, task)?.filter(|r| r.state == QUOTE_REDELIVERING) {
            let mut data = row
                .outcome
                .as_deref()
                .and_then(|v| serde_json::from_str::<Value>(v).ok())
                .filter(|v| v.is_object())
                .unwrap_or_else(|| json!({}));
            data["reason"] = json!("quote_redelivery_interrupted");
            data["runner"] = json!(SHELL_RUNNER);
            data["automatic_retry"] = json!(false);
            data["delivery_incident"] = json!("quote_hook_missing");
            data["detail"] = json!("quote_redelivery_outcome_unknown");
            outcome(&tx, &row, "awaiting_reconciliation", None, &data)?;
        }
        tx.commit()?;
    }
    Ok(())
}

#[cfg(test)]
mod shell_closeout_tests {
    use super::*;

    fn db() -> Connection {
        let c = Connection::open_in_memory().unwrap();
        schema(&c).unwrap();
        c.execute_batch("CREATE TABLE firefox_slot_events(task INTEGER,action TEXT,at TEXT,evidence TEXT)").unwrap();
        c
    }

    fn insert_row(c: &Connection, state: &str, updated: &str, outcome: &str) {
        c.execute(
            "INSERT INTO x_local_dispatch(task,day,fact,channel,rev,digest,actor,account,object,profile,origin,due,granted,state,intent,payload,post,outcome,updated,carrier)
             VALUES(9,'2026-12-28','F','x_article',1,'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa','CEO','@ymtuanlive','editor','','https://x.com','2026-12-28T20:00:00+08:00','2026-12-28T11:00:00Z',?1,'2026-12-28T12:00:00Z','{}','1234567890123456789',?2,?3,'article_workbench')",
            params![state, outcome, updated],
        ).unwrap();
    }

    #[test]
    fn interrupted_quote_closeout_preserves_article_evidence_as_incident() {
        let mut c = db();
        insert_row(
            &c,
            "awaiting_quote_closure",
            "2000-01-01T00:00:00Z",
            &json!({"public_media":{"cover":"live_verified"},"post_id":"1234567890123456789"}).to_string(),
        );
        reap_interrupted_quote_closures(&mut c).unwrap();
        let row = load(&c, 9).unwrap().unwrap();
        assert_eq!(row.state, "awaiting_reconciliation");
        let out: Value = serde_json::from_str(row.outcome.as_deref().unwrap()).unwrap();
        assert_eq!(out["reason"], "quote_closeout_interrupted");
        assert_eq!(out["delivery_incident"], "quote_hook_missing");
        assert_eq!(out["public_media"]["cover"], "live_verified");
        assert_eq!(out["post_id"], "1234567890123456789");
    }

    #[test]
    fn orphaned_shell_dispatch_is_never_success_or_retryable() {
        let mut c = db();
        insert_row(
            &c,
            ARTICLE_SHELLING,
            "2000-01-01T00:00:00Z",
            &json!({"reason":"due_for_thin_shell"}).to_string(),
        );
        reap_orphaned_article_shells(&mut c).unwrap();
        let row = load(&c, 9).unwrap().unwrap();
        assert_eq!(row.state, "awaiting_reconciliation");
        let out: Value = serde_json::from_str(row.outcome.as_deref().unwrap()).unwrap();
        assert_eq!(out["reason"], "thin_shell_outcome_unknown");
        assert_eq!(out["automatic_retry"], false);
    }

    #[cfg(windows)]
    #[test]
    fn shell_db_path_strips_windows_extended_length_prefixes() {
        assert_eq!(
            shell_compatible_db_path(Path::new(r"\\?\J:\PigeonYang\yangmao-ops\state\ops.sqlite3")),
            PathBuf::from(r"J:\PigeonYang\yangmao-ops\state\ops.sqlite3")
        );
        assert_eq!(
            shell_compatible_db_path(Path::new(r"\\?\UNC\server\share\state\ops.sqlite3")),
            PathBuf::from(r"\\server\share\state\ops.sqlite3")
        );
        assert_eq!(
            shell_compatible_db_path(Path::new(r"J:\PigeonYang\yangmao-ops\state\ops.sqlite3")),
            PathBuf::from(r"J:\PigeonYang\yangmao-ops\state\ops.sqlite3")
        );
    }

    #[cfg(not(windows))]
    #[test]
    fn shell_db_path_is_unchanged_off_windows() {
        let path = Path::new("/srv/yangmao/state/ops.sqlite3");
        assert_eq!(shell_compatible_db_path(path), path.to_path_buf());
    }

    #[cfg(windows)]
    #[test]
    fn shell_job_paths_strip_windows_extended_length_prefixes() {
        let (db, tools, outdir, shell_dir) = shell_job_paths(
            Path::new(r"\\?\J:\PigeonYang\yangmao-ops\state\ops.sqlite3"),
            11603,
            1,
            "20261228165950045",
        );
        assert_eq!(db, PathBuf::from(r"J:\PigeonYang\yangmao-ops\state\ops.sqlite3"));
        assert_eq!(tools, PathBuf::from(r"J:\PigeonYang\yangmao-ops\tools\x-article-publish"));
        assert_eq!(
            outdir,
            PathBuf::from(
                r"J:\PigeonYang\yangmao-ops\state\article-auto-dispatch\task11603-r1-20261228165950045"
            )
        );
        assert_eq!(shell_dir, PathBuf::from(r"J:\PigeonYang\yangmao-ops\state\article-shell"));
    }
}

// 工作台重启、人工直跑 publish-article.mjs 或薄壳直写早于收口都可能错过
// outcome() 派生。业务时钟每次 tick 只补扫近 30 个业务日内“已有 post 但还没有
// website_publications 台账”的 x_article 行；真正写入仍走同一个幂等派生函数。
fn backscan_article_website_sync(db: &mut Connection) -> Result<()> {
    let start = ((Utc::now() + Duration::hours(8)).date_naive()
        - Duration::days(ARTICLE_SYNC_BACKSCAN_DAYS))
        .format("%Y-%m-%d")
        .to_string();
    let ids = {
        let mut q = db.prepare(
            "SELECT d.task FROM x_local_dispatch d
             LEFT JOIN website_publications p
               ON p.source_day=d.day AND p.source_fact=d.fact AND p.source_channel='x_article'
             WHERE d.channel='x_article'
               AND d.state IN ('published','awaiting_quote_closure','quote_redelivering','awaiting_reconciliation')
               AND d.post IS NOT NULL AND d.post<>''
               AND d.day>=?1
               AND p.id IS NULL
             ORDER BY d.day,d.task LIMIT 100",
        )?;
        let rows = q
            .query_map([start], |r| r.get::<_, i64>(0))?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        rows
    };
    if ids.is_empty() {
        return Ok(());
    }
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    for task in ids {
        let Some(row) = load(&tx, task)?.filter(|row| {
            row.channel == CHANNEL
                && article_website_sync_state(&row.state)
                && row.post.as_deref().is_some_and(|post| !post.trim().is_empty())
        }) else {
            continue;
        };
        let publication_exists: bool = tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM website_publications
             WHERE source_day=?1 AND source_fact=?2 AND source_channel='x_article')",
            params![row.day, row.fact],
            |r| r.get(0),
        )?;
        if !publication_exists {
            observe_existing_article_website_sync(&tx, &row);
        }
    }
    tx.commit()?;
    Ok(())
}

// publish 单收口补扫只认最终 published 且交付非 incomplete 的行；
// awaiting_quote_closure/quote_redelivering/awaiting_reconciliation 留在 claimed，
// 否则后续 quote 对账与补发复查会被 work_claimed 闸门误挡。
fn backscan_article_publish_closeout(db: &mut Connection) -> Result<()> {
    if !crate::publish_closeout::article_backlog_needed(db)? {
        return Ok(());
    }
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    crate::publish_closeout::close_published_article_backlog(&tx, &now(), 200)?;
    tx.commit()?;
    Ok(())
}

fn tick_article_browser(app: &App, db: &mut Connection) -> Result<()> {
    let ids = {
        let mut q=db.prepare("SELECT task FROM x_local_dispatch WHERE carrier=?1
            AND state IN ('queued','ready_for_browser') AND julianday(due)<=julianday('now') ORDER BY due,task")?;
        let rows = q
            .query_map([ARTICLE_BROWSER], |r| r.get::<_, i64>(0))?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        rows
    };
    for task in ids {
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let Some(e) = load(&tx, task)?.filter(|r| {
            r.intent.is_none()
                && r.carrier == ARTICLE_BROWSER
                && matches!(r.state.as_str(), "queued" | "ready_for_browser")
        }) else {
            continue;
        };
        let enabled = crate::task_admin::dispatch_enabled(&tx, CHANNEL)?;
        if Utc::now() >= e.deadline()? {
            outcome(
                &tx,
                &e,
                "missed",
                None,
                &json!({"reason":"window_elapsed_before_submit","channel_enabled":enabled}),
            )?;
        } else if enabled
            && e.state == "queued"
            && browser_work::held_for(&tx, &e.account, lane(CHANNEL))
                .map_err(|err| anyhow::anyhow!("{}", err.1))?
                .is_none()
            && article_gate(&tx, &e)?.is_none()
        {
            let current = work_claimed(&tx, task, &e.day, &e.actor)?
                && approved(&tx, &e.day, task, &e.actor, CHANNEL)
                    .is_ok_and(|p| p.version() == e.rev && p.digest() == e.digest)
                && !browser_article_outside(&tx, &e)?;
            if current {
                outcome(
                    &tx,
                    &e,
                    "ready_for_browser",
                    None,
                    &json!({"reason":"due_for_browser_handoff","due_at":e.due,
                    "window":if e.catchup(Utc::now()){"catchup"}else{"regular"}}),
                )?;
            } else {
                outcome(
                    &tx,
                    &e,
                    "blocked",
                    None,
                    &json!({"reason":"release_guard_changed"}),
                )?;
            }
        }
        tx.commit()?;
    }
    reap_orphaned_article_shells(db)?;
    reap_interrupted_quote_closures(db)?;
    reap_interrupted_quote_redeliveries(db)?;
    if let Err(err) = backscan_article_website_sync(db) {
        eprintln!("X 长文官网同步补扫失败但不阻塞发布 tick：{err:#}");
    }
    if let Err(err) = backscan_article_publish_closeout(db) {
        eprintln!("X 长文 publish 单收口补扫失败但不阻塞发布 tick：{err:#}");
    }
    launch_ready_article_shells(app, db)?;
    Ok(())
}

pub(crate) fn tick(app: &App) -> Result<()> {
    let mut db = connection(&app.db)?;
    if let Err(err) = tick_article_browser(app, &mut db) {
        eprintln!("X 长文本机排期：{err:#}");
    }
    let Ok(origin) = enabled(app) else {
        return Ok(());
    };
    let ids = {
        let mut q = db.prepare(
            "SELECT task FROM x_local_dispatch WHERE origin=?1 AND carrier='observer' AND
            (state='intent' OR (state='queued' AND julianday(due)<=julianday('now')))
            ORDER BY (state='intent') DESC,due,task",
        )?;
        let rows = q
            .query_map([origin], |r| r.get::<_, i64>(0))?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        rows
    };
    let mut next = None;
    for task in ids {
        let row = load(&db, task)?.context("未找到原放行记录")?;
        if row.state == "queued" && Utc::now() >= row.deadline()? {
            outcome(
                &db,
                &row,
                "missed",
                None,
                &json!({"reason":"window_elapsed_before_submit",
                    "channel_enabled":crate::task_admin::dispatch_enabled(&db, &row.channel)?}),
            )?;
            continue;
        }
        if row.state == "intent"
            || (crate::task_admin::dispatch_enabled(&db, &row.channel)?
                && article_gate(&db, &row)?.is_none())
        {
            next = Some(row);
            break;
        }
    }
    let Some(e) = next else { return Ok(()) };
    let task = e.task;
    let cfg = app.firefox_observer.as_ref().unwrap();
    let slot = browser_work::slot(&db, task).map_err(|e| anyhow::anyhow!("{}", e.1))?;
    let hold = |c: &Connection| {
        browser_work::held_for(c, &e.account, lane(&e.channel))
            .map_err(|e| anyhow::anyhow!("{}", e.1))
    };
    if hold(&db)?.is_some() {
        return outcome(
            &db,
            &e,
            if e.intent.is_some() {
                "account_stopped_after_intent"
            } else {
                "blocked"
            },
            None,
            &json!({"reason":"account_stop","stop":hold(&db)?}),
        );
    }
    let matching_slot = slot["object"] == e.object
        && slot["profile"] == e.profile
        && slot["actor"] == e.actor
        && slot["account"] == e.account
        && slot["lane"] == lane(&e.channel);
    let observers = app
        .observed_firefox
        .lock()
        .map_err(|_| anyhow::anyhow!("Firefox 管理器不可用"))?;
    let owner = observers.get(&task).filter(|o| {
        slot["pid"] == o.pid && slot["birth"] == o.birth && slot["window"] == o.hwnd.to_string()
    });
    if let Some(payload) = &e.payload {
        let pack = serde_json::from_str(payload)?;
        if let Some(observer) = owner.filter(|_| matching_slot) {
            drop(db);
            return reconcile(&app.db, &e, observer, pack);
        }
        let still_running = slot["pid"]
            .as_u64()
            .map(|pid| crate::process::inspect(pid as u32))
            .transpose()?
            .is_some_and(|p| !p.is_null() && p["born"] == slot["birth"]);
        if !matching_slot || still_running {
            return outcome(
                &db,
                &e,
                "awaiting_reconciliation",
                None,
                &json!({"reason":"original_window_not_released"}),
            );
        }
        cfg.check_profile(Path::new(&e.profile), &app.db)?;
        let observer = match Observer::start(cfg.clone(), e.profile.clone().into()) {
            Ok(observer) => observer,
            Err(_) => {
                return outcome(
                    &db,
                    &e,
                    "awaiting_reconciliation",
                    None,
                    &json!({"reason":"fixture_window_unavailable"}),
                )
            }
        };
        drop(db);
        return reconcile(&app.db, &e, &observer, pack);
    }
    ensure!(
        e.intent.is_none() && e.state == "queued",
        "未决意图缺快照，不可提交"
    );
    let due = DateTime::parse_from_rfc3339(&e.due)?;
    if Utc::now() < due {
        return Ok(());
    }
    if Utc::now() >= e.deadline()? {
        return outcome(
            &db,
            &e,
            "missed",
            None,
            &json!({"reason":"window_elapsed_before_submit"}),
        );
    }
    let pack = match approved(&db, &e.day, task, &e.actor, &e.channel) {
        Ok(pack) if pack.version() == e.rev && pack.digest() == e.digest => pack,
        _ => {
            return outcome(
                &db,
                &e,
                "blocked",
                None,
                &json!({"reason":"approved_revision_changed"}),
            )
        }
    };
    let Some(observer) = owner.filter(|_| {
        matching_slot && slot["state"] == "attached" && browser_work::window_identity(&slot).is_ok()
    }) else {
        return outcome(
            &db,
            &e,
            "blocked",
            None,
            &json!({"reason":"original_editor_unavailable"}),
        );
    };
    let mut input = match pack {
        Approved::Article(pack) => {
            let mut input = pack.input(false);
            let mut inline = vec![];
            let mut q = db.prepare(
                "SELECT ordinal,media,after_block,platform_id FROM firefox_article_inline_attempt
            WHERE task=?1 ORDER BY ordinal",
            )?;
            let rows = q.query_map([task], |r| {
                Ok((
                    r.get::<_, usize>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, usize>(2)?,
                    r.get::<_, Option<String>>(3)?,
                ))
            })?;
            for row in rows {
                let (i, media, after, id) = row?;
                if i != inline.len()
                    || pack
                        .images
                        .get(i)
                        .is_none_or(|expected| expected.id != media || expected.after != after)
                    || id.is_none()
                {
                    return outcome(
                        &db,
                        &e,
                        "blocked",
                        None,
                        &json!({"reason":"inline_media_unconfirmed"}),
                    );
                }
                inline.push(json!({"id":id,"after":after}));
            }
            if inline.len() != pack.images.len() {
                return outcome(
                    &db,
                    &e,
                    "blocked",
                    None,
                    &json!({"reason":"inline_media_unconfirmed"}),
                );
            }
            input["expected_inline"] = json!(inline);
            input
        }
        Approved::Short(mut p) => {
            if let Some(media) = p["media"].as_object_mut() {
                media.remove("data");
            }
            p["fixture_receipt_key"] = format!("short:{task}").into();
            p
        }
    };
    input["dispatch_channel"] = e.channel.clone().into();
    let preflight = if e.channel == SHORT {
        DraftCommand::FixtureSubmit {
            pack: input.clone(),
            dispatch: false,
        }
    } else {
        DraftCommand::CheckLayout {
            pack: input.clone(),
        }
    };
    // Do not hold the single writer-pool connection while the browser performs
    // the preflight.  This call can wait on page navigation for tens of
    // seconds; keeping `db` checked out here blocks every other write endpoint
    // and turns a slow page into a database-lock storm.
    drop(db);
    let check_result = observer.perform(preflight, &e.object);
    db = connection(&app.db)?;
    let check = match check_result {
        Ok(v) => v,
        Err(_) => {
            return outcome(
                &db,
                &e,
                "blocked",
                None,
                &json!({"reason":"editor_readback_failed"}),
            )
        }
    };
    if check["page"]["stop"].is_string() {
        record_stop(&db, &e, &check["page"])?;
        return outcome(
            &db,
            &e,
            "blocked",
            None,
            &json!({"reason":"account_stop","stop":check["page"]["stop"]}),
        );
    }
    if if e.channel == SHORT {
        check["page"]["fixture_submit"] != "ready"
    } else {
        check["layout"] != "page_matches" || check["page"]["platform_account"] != ACCOUNT
    } {
        return outcome(
            &db,
            &e,
            "blocked",
            None,
            &json!({"reason":"editor_differs_from_approved"}),
        );
    }
    if e.channel == CHANNEL {
        input["expected_cover_media_id"] = json!(saved_cover(&db, task, &e.digest, &e.object)?);
    }
    if e.channel == CHANNEL
        && input["cover"].is_object()
        && (input["expected_cover_media_id"].is_null()
            || check["page"]["cover_media_id"] != input["expected_cover_media_id"])
    {
        return outcome(
            &db,
            &e,
            "blocked",
            None,
            &json!({"reason":"cover_differs_from_saved_preview"}),
        );
    }
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    if !crate::task_admin::dispatch_enabled(&tx, &e.channel)? {
        tx.commit()?;
        return Ok(());
    }
    let fresh = approved(&tx, &e.day, task, &e.actor, &e.channel).ok();
    if fresh.as_ref().is_none_or(|p| p.digest() != e.digest)
        || hold(&tx)?.is_some()
        || !work_claimed(&tx, task, &e.day, &e.actor)?
        || external(&tx, &e.day, &e.fact, &e.channel)?
        || browser_work::slot(&tx, task).map_err(|err| anyhow::anyhow!("{}", err.1))? != slot
        || Utc::now() >= e.deadline()?
        || article_gate(&tx, &e)?.is_some()
    {
        outcome(
            &tx,
            &e,
            "blocked",
            None,
            &json!({"reason":"release_guard_changed"}),
        )?;
        tx.commit()?;
        return Ok(());
    }
    let timestamp = now();
    ensure!(
        tx.execute(
            "UPDATE x_local_dispatch SET state='intent',intent=?2,payload=?3,updated=?2
        WHERE task=?1 AND state='queued' AND intent IS NULL",
            params![task, timestamp, input.to_string()]
        )? == 1,
        "本稿已有提交意图"
    );
    browser_work::event(
        &tx,
        task,
        "x-dispatch-submit-intent",
        &json!({"at":timestamp,"due":e.due,"window":if e.catchup(DateTime::parse_from_rfc3339(&timestamp)?.with_timezone(&Utc)){"catchup"}else{"regular"},
        "revision":e.rev,"digest":e.digest,"object":e.object})
        .to_string(),
    )
    .map_err(|e| anyhow::anyhow!("{}", e.1))?;
    tx.commit()?;
    let fresh = load(&db, task)?.context("提交意图未读回")?;
    let dispatch_guard = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    if hold(&dispatch_guard)?.is_some() {
        return outcome(
            &dispatch_guard,
            &fresh,
            "account_stopped_after_intent",
            None,
            &json!({"reason":"account_stop"}),
        )
        .and_then(|_| dispatch_guard.commit().map_err(Into::into));
    }
    if !crate::task_admin::dispatch_enabled(&dispatch_guard, &e.channel)? {
        dispatch_guard.commit()?;
        drop(db);
        return reconcile(&app.db, &fresh, observer, input);
    }
    if approved(&dispatch_guard, &e.day, task, &e.actor, &e.channel)
        .ok()
        .is_none_or(|p| p.digest() != e.digest)
        || Utc::now() >= e.deadline()?
    {
        outcome(
            &dispatch_guard,
            &fresh,
            "awaiting_reconciliation",
            None,
            &json!({"reason":"final_guard_before_click"}),
        )?;
        dispatch_guard.commit()?;
        return Ok(());
    }
    // The submit itself is another browser operation.  Commit the final guard
    // before clicking, then release the pool connection and reacquire it only
    // for the outcome/reconciliation write.
    dispatch_guard.commit()?;
    drop(db);
    let result = observer.perform(
        DraftCommand::FixtureSubmit {
            pack: input.clone(),
            dispatch: true,
        },
        &e.object,
    );
    db = connection(&app.db)?;
    match result {
        Ok(result) if result["page"]["stop"].is_string() => {
            record_stop(&db, &fresh, &result["page"])?;
            outcome(
                &db,
                &fresh,
                "account_stopped_after_intent",
                None,
                &json!({"stop":result["page"]["stop"]}),
            )
        }
        Ok(result) if result["page"]["fixture_submit"] == "not_dispatched" => outcome(
            &db,
            &fresh,
            "awaiting_reconciliation",
            None,
            &json!({"reason":"submit_control_not_dispatched"}),
        ),
        _ => reconcile(&app.db, &fresh, observer, input),
    }
}

#[cfg(test)]
mod direct_article_schedule_tests {
    use super::*;
    use crate::browser_work::article_workbench;
    use sha2::{Digest, Sha256};

    const FACT: &str = "F-direct-1";
    const ACTOR: &str = "CEO";
    const TASK: i64 = 4242;
    const AUTHOR: i64 = 4200;
    const QUOTE: &str = "这期长文的钩帖文案 https://x.com/ymtuanlive/status/1234567890123456789";

    fn beijing() -> chrono::FixedOffset {
        chrono::FixedOffset::east_opt(28_800).unwrap()
    }

    fn today() -> String {
        Utc::now()
            .with_timezone(&beijing())
            .date_naive()
            .format("%Y-%m-%d")
            .to_string()
    }

    fn store() -> (Arc<App>, PathBuf) {
        static SEQ: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
        let mut app = (*crate::finish_entry_tests::test_app()).clone();
        let nonce = Utc::now().timestamp_nanos_opt().unwrap_or_default();
        // Windows 时钟粒度会撞同一纳秒；测试并发时再加一道进程内序号。
        let seq = SEQ.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        app.db = std::env::temp_dir().join(format!(
            "ym-direct-article-{}-{nonce}-{seq}.sqlite3",
            std::process::id()
        ));
        let path = app.db.clone();
        (Arc::new(app), path)
    }

    // 已审定 x_article：draft + approved + approve_layout + 封面 + quote 钩帖，
    // 发布岗已签收并 claimed。没有任何旧 firefox_article_work/receipts 记录。
    fn seed(c: &Connection, day: &str) -> String {
        let cover = b"\x89PNG\r\n\x1a\ndirect-article-cover".to_vec();
        let cover_id = format!("{:x}", Sha256::digest(&cover));
        c.execute(
            "INSERT INTO local_media(day,fact,id,mime,bytes) VALUES(?1,?2,?3,'image/png',?4)",
            params![day, FACT, cover_id, cover],
        )
        .unwrap();
        c.execute(
            "INSERT INTO drafts(day,fact,channel,owner,fact_snapshot)
             VALUES(?1,?2,'x_article','X 长文编辑','{}')",
            params![day, FACT],
        )
        .unwrap();
        c.execute(
            "INSERT INTO draft_versions(day,fact,channel,rev,title,body,saved_at)
             VALUES(?1,?2,'x_article',1,'直接排期的长文','第一段正文。\n\n第二段正文。',?3)",
            params![day, FACT, now()],
        )
        .unwrap();
        c.execute(
            "INSERT INTO draft_reviews(day,fact,channel,rev,decision,note,reviewed_at)
             VALUES(?1,?2,'x_article',1,'approved','无硬错',?3)",
            params![day, FACT, now()],
        )
        .unwrap();
        c.execute(
            "INSERT INTO layout_reviews(day,fact,channel,rev,reviewed_at)
             VALUES(?1,?2,'x_article',1,?3)",
            params![day, FACT, now()],
        )
        .unwrap();
        layout(c, day, &cover_id, Some(QUOTE));
        c.execute(
            "INSERT INTO role_work(id,day,request_key,kind,title,brief,fact,dispatcher,assignee,recipient,state,created_at)
             VALUES(?1,?2,?3,'article','长文','交付',?4,'写手','写手','CEO','received',?5)",
            params![AUTHOR, day, format!("article:{FACT}"), FACT, now()],
        )
        .unwrap();
        c.execute(
            "INSERT INTO role_work(id,day,request_key,kind,title,brief,fact,dispatcher,assignee,recipient,state,created_at)
             VALUES(?1,?2,?3,'publish','长文发布','交付',?4,'CEO','CEO','CEO','claimed',?5)",
            params![TASK, day, format!("publish:{FACT}"), FACT, now()],
        )
        .unwrap();
        c.execute(
            "INSERT INTO role_work_packages(task_id,seq,day,fact,channel,rev,result,artifact,delivered_at,received_by,received_at)
             VALUES(?1,1,?2,?3,'x_article',1,'正文','稿',?4,?5,?4)",
            params![AUTHOR, day, FACT, now(), ACTOR],
        )
        .unwrap();
        c.execute(
            "INSERT INTO task_configs(task,enabled,at,weekday,version,effective_at)
             VALUES('x_article_local_dispatch',1,'09:00',NULL,1,?1)",
            [now()],
        )
        .unwrap();
        cover_id
    }

    fn layout(c: &Connection, day: &str, cover_id: &str, quote: Option<&str>) {
        let mut body = json!({"cover":cover_id,"images":[]});
        if let Some(quote) = quote {
            body["quote_copy"] = json!(quote);
        }
        c.execute(
            "INSERT OR REPLACE INTO draft_layouts(day,fact,channel,rev,body)
             VALUES(?1,?2,'x_article',1,?3)",
            params![day, FACT, body.to_string()],
        )
        .unwrap();
    }

    // 到期时刻按北京时间给出；窗口仍走生产同一套 parse/check_due。
    fn stamps(offset_seconds: i64) -> (String, String, DateTime<Utc>) {
        let due = Utc::now() + Duration::seconds(offset_seconds);
        let at = |v: DateTime<Utc>| v.with_timezone(&beijing()).to_rfc3339();
        (at(due), at(due + Duration::seconds(30)), due)
    }

    fn publish_window(due_at: &str, closes_at: &str) -> crate::x_dispatch::PublishWindow {
        crate::x_dispatch::PublishWindow {
            due_at: due_at.to_owned(),
            deadline_at: Some(closes_at.to_owned()),
            catchup_until: None,
            catchup_confirmed: false,
        }
    }

    #[test]
    fn approved_article_reaches_thin_shell_without_legacy_workbench() {
        let (app, path) = store();
        let db = connection(&path).unwrap();
        let day = today();
        seed(&db, &day);
        let pack = article_delivery::package(&db, &day, TASK, ACTOR).unwrap();
        assert!(pack.quote_copy().is_some());
        assert_eq!(
            article_workbench::view(&db, &day, TASK, ACTOR, true, false).unwrap()["phase"],
            "awaiting_original_draft"
        );

        let (due_at, closes_at, due) = stamps(1);
        // 线上 JSON 形状：step 名与字段必须能按合同反序列化。
        let command: crate::browser_work::article_workbench::Command =
            serde_json::from_value(json!({
                "step": "schedule_direct", "confirmed": true,
                "window": {"due_at": due_at, "deadline_at": closes_at,
                    "catchup_until": null, "catchup_confirmed": false}}))
            .unwrap();
        assert!(matches!(
            command,
            crate::browser_work::article_workbench::Command::ScheduleDirect { .. }
        ));
        article_workbench::schedule_direct(
            &db,
            &day,
            TASK,
            ACTOR,
            true,
            publish_window(&due_at, &closes_at),
        )
        .unwrap();
        let row = load(&db, TASK).unwrap().unwrap();
        assert_eq!(row.state, "queued");
        assert_eq!(row.carrier, ARTICLE_BROWSER);
        assert_eq!(row.object, DIRECT_ARTICLE_OBJECT);
        assert_eq!(row.rev, pack.revision);
        assert_eq!(row.digest, pack.fingerprint);
        assert_eq!(row.actor, ACTOR);
        assert_eq!(row.account, ACCOUNT);
        assert_eq!(row.origin, "https://x.com");
        assert!(row.closes.is_some(), "常规截止须写入排期窗口");
        assert!(direct_article_row(&row));
        assert!(!browser_article_outside(&db, &row).unwrap());
        let legacy: bool = db
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM firefox_article_work)
                    OR EXISTS(SELECT 1 FROM article_workbench_receipts)",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert!(!legacy, "直接排期不写旧装版账或回执");
        // 同参数重排幂等：不新增行、不改原行。
        article_workbench::schedule_direct(
            &db,
            &day,
            TASK,
            ACTOR,
            true,
            publish_window(&due_at, &closes_at),
        )
        .unwrap();
        assert_eq!(
            db.query_row("SELECT COUNT(*) FROM x_local_dispatch", [], |r| r.get::<_, i64>(0))
                .unwrap(),
            1
        );
        let view = article_workbench::view(&db, &day, TASK, ACTOR, true, false).unwrap();
        assert_eq!(view["phase"], "scheduled");
        assert_eq!(view["schedule"]["object"], DIRECT_ARTICLE_OBJECT);
        assert_eq!(view["schedule"]["schedule_type"], "local");
        assert!(view["run"].is_null());

        let mut tick_db = connection(&path).unwrap();
        for _ in 0..60 {
            if Utc::now() > due {
                tick_article_browser(&app, &mut tick_db).unwrap();
            }
            if load(&tick_db, TASK).unwrap().unwrap().state == "ready_for_browser" {
                break;
            }
            thread::sleep(StdDuration::from_millis(100));
        }
        let row = load(&tick_db, TASK).unwrap().unwrap();
        assert_eq!(row.state, "ready_for_browser", "到点须推进到薄壳可领取态");
        assert!(!browser_article_outside(&tick_db, &row).unwrap());
        assert_eq!(
            article_workbench::view(&tick_db, &day, TASK, ACTOR, true, false).unwrap()["phase"],
            "ready_for_browser"
        );

        let tx = tick_db
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .unwrap();
        assert!(claim_shell_dispatch(&tx, &row).unwrap());
        assert!(!claim_shell_dispatch(&tx, &row).unwrap(), "同一行只能领取一次");
        tx.commit().unwrap();
        let row = load(&tick_db, TASK).unwrap().unwrap();
        assert_eq!(row.state, ARTICLE_SHELLING);
        assert!(row.intent.is_none() && row.post.is_none());

        // 既有 /api/article-shell 必须接受这张排期行（publish-article.mjs --workbench-scheduled）。
        let packet = json!({"task":TASK,"day":day,"fact":FACT,"digest":pack.fingerprint,
            "note":"正文","media":{},"verifyOnly":false,"scheduledDispatch":true});
        assert!(crate::article_shell::intent(&tick_db, &packet).unwrap().is_some());
        let mut unmarked = packet.clone();
        unmarked.as_object_mut().unwrap().remove("scheduledDispatch");
        assert!(
            crate::article_shell::intent(&tick_db, &unmarked).is_err(),
            "已有排期行的稿件不能借手工薄壳入口绕过"
        );
    }

    #[test]
    fn legacy_rows_still_need_receipts_and_configured_handoffs_still_block() {
        let (app, path) = store();
        drop(app);
        let db = connection(&path).unwrap();
        let day = today();
        seed(&db, &day);
        let digest = "a".repeat(64);
        // 旧链排期行（object 是 X 编辑地址）没有回执/装版，仍按旧门禁判 outside。
        db.execute(
            "INSERT INTO x_local_dispatch(task,day,fact,channel,rev,digest,actor,account,object,profile,origin,due,granted,state,updated,carrier)
             VALUES(?1,?2,?3,'x_article',1,?4,?5,'@ymtuanlive','https://x.com/compose/articles/edit/123456789012345','','https://x.com',?6,?6,'ready_for_browser',?6,'article_workbench')",
            params![TASK, day, FACT, digest, ACTOR, now()],
        )
        .unwrap();
        let legacy = load(&db, TASK).unwrap().unwrap();
        assert!(!direct_article_row(&legacy));
        assert!(browser_article_outside(&db, &legacy).unwrap());
        // 换成直接排期行后放行，但平台排期一出现就重新判 outside。
        db.execute(
            "UPDATE x_local_dispatch SET object=?2 WHERE task=?1",
            params![TASK, DIRECT_ARTICLE_OBJECT],
        )
        .unwrap();
        let direct = load(&db, TASK).unwrap().unwrap();
        assert!(!browser_article_outside(&db, &direct).unwrap());
        db.execute(
            "INSERT INTO manual_x_handoffs(day,fact,channel,rev,digest,prepared_at,planned_at)
             VALUES(?1,?2,'x_article',1,?3,?4,?4)",
            params![day, FACT, digest, now()],
        )
        .unwrap();
        assert!(browser_article_outside(&db, &direct).unwrap());
    }

    #[test]
    fn direct_schedule_refuses_missing_quote_hook_and_legacy_operation() {
        let (app, path) = store();
        drop(app);
        let db = connection(&path).unwrap();
        let day = today();
        let cover_id = seed(&db, &day);
        // 缺 quote 钩帖文案的版本不能排期。
        layout(&db, &day, &cover_id, None);
        let (due_at, closes_at, _) = stamps(60);
        let error = article_workbench::schedule_direct(
            &db,
            &day,
            TASK,
            ACTOR,
            true,
            publish_window(&due_at, &closes_at),
        )
        .unwrap_err();
        assert!(error.1.contains("quote 钩帖文案"), "{}", error.1);
        assert_eq!(
            db.query_row("SELECT COUNT(*) FROM x_local_dispatch", [], |r| r.get::<_, i64>(0))
                .unwrap(),
            0
        );
        // 未明确确认同样拒绝。
        layout(&db, &day, &cover_id, Some(QUOTE));
        let (due_at, closes_at, _) = stamps(60);
        let error = article_workbench::schedule_direct(
            &db,
            &day,
            TASK,
            ACTOR,
            false,
            publish_window(&due_at, &closes_at),
        )
        .unwrap_err();
        assert!(error.1.contains("确认"), "{}", error.1);
        // 旧链一旦开始装版/放行，只能沿原操作核对，不能改走直接排期。
        db.execute(
            "INSERT INTO firefox_article_work(task,day,fact,rev,digest,object)
             VALUES(?1,?2,?3,1,?4,'https://x.com/compose/articles/edit/123456789012345')",
            params![TASK, day, FACT, "b".repeat(64)],
        )
        .unwrap();
        db.execute(
            "INSERT INTO article_workbench_receipts(task,operation,expected,started_at)
             VALUES(?1,'legacy-op-1','{}',?2)",
            params![TASK, now()],
        )
        .unwrap();
        let (due_at, closes_at, _) = stamps(60);
        let error = article_workbench::schedule_direct(
            &db,
            &day,
            TASK,
            ACTOR,
            true,
            publish_window(&due_at, &closes_at),
        )
        .unwrap_err();
        assert!(error.1.contains("沿原操作核对"), "{}", error.1);
        assert_eq!(
            db.query_row("SELECT COUNT(*) FROM x_local_dispatch", [], |r| r.get::<_, i64>(0))
                .unwrap(),
            0
        );
    }

    #[test]
    fn materialize_failure_retries_along_the_same_dispatch_row() {
        let (app, path) = store();
        drop(app);
        let db = connection(&path).unwrap();
        let day = today();
        seed(&db, &day);
        let (first_due, first_close, _) = stamps(90);
        article_workbench::schedule_direct(
            &db,
            &day,
            TASK,
            ACTOR,
            true,
            publish_window(&first_due, &first_close),
        )
        .unwrap();
        let row = load(&db, TASK).unwrap().unwrap();
        outcome(
            &db,
            &row,
            "blocked",
            None,
            &json!({"reason":"thin_shell_preparation_failed","stage":"materialize",
                "runner":SHELL_RUNNER,"evidence_dir":"os-temp-evidence","automatic_retry":false}),
        )
        .unwrap();

        let (due_at, closes_at, _) = stamps(120);
        let error = article_workbench::retry_direct(
            &db,
            &day,
            TASK,
            ACTOR,
            false,
            publish_window(&due_at, &closes_at),
        )
        .unwrap_err();
        assert!(error.1.contains("确认"), "{}", error.1);
        article_workbench::retry_direct(
            &db,
            &day,
            TASK,
            ACTOR,
            true,
            publish_window(&due_at, &closes_at),
        )
        .unwrap();

        let row = load(&db, TASK).unwrap().unwrap();
        assert_eq!(row.state, "queued");
        assert!(row.intent.is_none() && row.payload.is_none() && row.post.is_none());
        let data: Value = serde_json::from_str(row.outcome.as_deref().unwrap()).unwrap();
        assert_eq!(data["reason"], "thin_shell_materialize_retry_granted");
        assert_eq!(data["retry_of"]["reason"], "thin_shell_preparation_failed");
        assert_eq!(data["retry_of"]["stage"], "materialize");
        assert_eq!(
            DateTime::parse_from_rfc3339(&row.due).unwrap().to_utc(),
            DateTime::parse_from_rfc3339(&due_at).unwrap().to_utc()
        );
        let closes: String = db
            .query_row("SELECT closes FROM x_dispatch_windows WHERE task=?1", [TASK], |r| r.get(0))
            .unwrap();
        assert_eq!(
            DateTime::parse_from_rfc3339(&closes).unwrap().to_utc(),
            DateTime::parse_from_rfc3339(&closes_at).unwrap().to_utc()
        );
        assert_eq!(
            db.query_row("SELECT COUNT(*) FROM x_local_dispatch", [], |r| r.get::<_, i64>(0))
                .unwrap(),
            1,
            "补发必须沿原 dispatch row，不新增第二发布链"
        );

        let error = article_workbench::retry_direct(
            &db,
            &day,
            TASK,
            ACTOR,
            true,
            publish_window(&due_at, &closes_at),
        )
        .unwrap_err();
        assert!(error.1.contains("尚未点发布的失败"), "{}", error.1);
    }

    #[test]
    fn package_failure_retries_along_the_same_dispatch_row() {
        let (app, path) = store();
        drop(app);
        let db = connection(&path).unwrap();
        let day = today();
        seed(&db, &day);
        let (first_due, first_close, _) = stamps(90);
        article_workbench::schedule_direct(
            &db,
            &day,
            TASK,
            ACTOR,
            true,
            publish_window(&first_due, &first_close),
        )
        .unwrap();
        let row = load(&db, TASK).unwrap().unwrap();
        outcome(
            &db,
            &row,
            "blocked",
            None,
            &json!({"reason":"thin_shell_preparation_failed","stage":"package",
                "runner":SHELL_RUNNER,"evidence_dir":"os-temp-evidence","automatic_retry":false}),
        )
        .unwrap();

        let (due_at, closes_at, _) = stamps(120);
        article_workbench::retry_direct(
            &db,
            &day,
            TASK,
            ACTOR,
            true,
            publish_window(&due_at, &closes_at),
        )
        .unwrap();

        let row = load(&db, TASK).unwrap().unwrap();
        assert_eq!(row.state, "queued");
        assert!(row.intent.is_none() && row.payload.is_none() && row.post.is_none());
        let data: Value = serde_json::from_str(row.outcome.as_deref().unwrap()).unwrap();
        assert_eq!(data["reason"], "thin_shell_materialize_retry_granted");
        assert_eq!(data["retry_of"]["stage"], "package");
        assert_eq!(
            db.query_row("SELECT COUNT(*) FROM x_local_dispatch", [], |r| r.get::<_, i64>(0))
                .unwrap(),
            1,
            "补发必须沿原 dispatch row，不新增第二发布链"
        );
    }

    fn insert_prior_quote_only_reconciliation(
        c: &Connection,
        day: &str,
        task: i64,
        intent: DateTime<Utc>,
    ) {
        let stamp = intent.to_rfc3339();
        let outcome = json!({
            "url": format!("https://x.com/ymtuanlive/status/{POST_ID}"),
            "reason": "thin_shell_delivered",
            "runner": SHELL_RUNNER,
            "delivery": {"article": "published", "quote_hook": "unconfirmed",
                "complete": false, "incident": "quote_hook_missing"},
        });
        c.execute(
            "INSERT INTO x_local_dispatch(task,day,fact,channel,rev,digest,actor,account,object,profile,origin,due,granted,state,intent,payload,post,outcome,updated,carrier)
             VALUES(?1,?2,?3,'x_article',1,?4,?5,'@ymtuanlive',?6,'','https://x.com',?7,?7,'awaiting_reconciliation',?7,'{}',?8,?9,?7,'article_workbench')",
            params![
                task,
                day,
                format!("F-prior-{task}"),
                "c".repeat(64),
                ACTOR,
                DIRECT_ARTICLE_OBJECT,
                stamp,
                POST_ID,
                outcome.to_string(),
            ],
        )
        .unwrap();
    }

    fn tick_once(app: &Arc<App>, path: &Path) {
        let mut tick_db = connection(path).unwrap();
        tick_article_browser(app, &mut tick_db).unwrap();
    }

    #[test]
    fn article_publication_outcome_derives_website_sync_once() {
        let (app, path) = store();
        drop(app);
        let db = connection(&path).unwrap();
        let day = today();
        seed(&db, &day);
        insert_prior_quote_only_reconciliation(&db, &day, TASK, Utc::now());
        let row = load(&db, TASK).unwrap().unwrap();
        let data = json!({
            "url": format!("https://x.com/ymtuanlive/status/{POST_ID}"),
            "delivery": {"article": "published", "complete": true},
        });
        outcome(&db, &row, "published", Some(POST_ID), &data).unwrap();
        let (status, role): (String, i64) = db.query_row(
            "SELECT status,role_work_id FROM website_publications WHERE source_day=?1 AND source_fact=?2 AND source_channel='x_article'",
            params![day, format!("F-prior-{}", TASK)],
            |r| Ok((r.get(0)?, r.get(1)?)),
        ).unwrap();
        assert_eq!(status, "pending_sync");
        let (kind, assignee, state): (String, String, String) = db.query_row(
            "SELECT kind,assignee,state FROM role_work WHERE id=?1",
            [role], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        ).unwrap();
        assert_eq!((kind.as_str(), assignee.as_str(), state.as_str()), ("website_sync", "写手", "assigned"));
        let events: i64 = db.query_row(
            "SELECT COUNT(*) FROM workbench_events WHERE event_type='website.sync_required'",
            [], |r| r.get(0),
        ).unwrap();
        assert_eq!(events, 1);

        let row = load(&db, TASK).unwrap().unwrap();
        outcome(&db, &row, "published", Some(POST_ID), &data).unwrap();
        let count: i64 = db.query_row("SELECT COUNT(*) FROM website_publications", [], |r| r.get(0)).unwrap();
        let events_after: i64 = db.query_row(
            "SELECT COUNT(*) FROM workbench_events WHERE event_type='website.sync_required'",
            [], |r| r.get(0),
        ).unwrap();
        assert_eq!((count, events_after), (1, 1), "重复发布确认必须复用同一同步单与同一门铃");
    }

    #[test]
    fn aged_quote_only_reconciliation_does_not_block_the_next_article() {
        let (app, path) = store();
        let db = connection(&path).unwrap();
        let day = today();
        seed(&db, &day);
        insert_prior_quote_only_reconciliation(
            &db,
            &day,
            TASK + 1,
            Utc::now() - Duration::minutes(76),
        );
        let (due_at, closes_at, due) = stamps(1);
        article_workbench::schedule_direct(
            &db,
            &day,
            TASK,
            ACTOR,
            true,
            publish_window(&due_at, &closes_at),
        )
        .unwrap();

        let mut ready = false;
        for _ in 0..60 {
            if Utc::now() > due {
                tick_once(&app, &path);
            }
            if load(&db, TASK).unwrap().unwrap().state == "ready_for_browser" {
                ready = true;
                break;
            }
            thread::sleep(StdDuration::from_millis(100));
        }
        assert!(ready, "已 published 仅 quote 待对账超过 75 分钟后不得继续拦截后续文章");
        let row = load(&db, TASK).unwrap().unwrap();
        assert_eq!(article_gate(&db, &row).unwrap(), None);
    }

    #[test]
    fn fresh_quote_only_reconciliation_can_miss_but_the_same_row_reschedules() {
        let (app, path) = store();
        let db = connection(&path).unwrap();
        let day = today();
        seed(&db, &day);
        insert_prior_quote_only_reconciliation(&db, &day, TASK + 1, Utc::now());
        let (first_due, first_close, _) = stamps(90);
        article_workbench::schedule_direct(
            &db,
            &day,
            TASK,
            ACTOR,
            true,
            publish_window(&first_due, &first_close),
        )
        .unwrap();

        // 复现 11580：到点未过窗时，前篇 quote-only 未闭环仍让本单保持 queued。
        db.execute(
            "UPDATE x_local_dispatch SET due=?2 WHERE task=?1",
            params![TASK, (Utc::now() - Duration::seconds(1)).to_rfc3339()],
        )
        .unwrap();
        tick_once(&app, &path);
        let row = load(&db, TASK).unwrap().unwrap();
        assert_eq!(row.state, "queued");
        assert_eq!(
            article_gate(&db, &row).unwrap().as_deref(),
            Some("article_unresolved")
        );

        // 过最终时限后仍按未提交错过结算；随后同一原行可显式重排，不新增第二发布链。
        db.execute(
            "UPDATE x_dispatch_windows SET closes=?2 WHERE task=?1",
            params![TASK, (Utc::now() - Duration::seconds(1)).to_rfc3339()],
        )
        .unwrap();
        tick_once(&app, &path);
        let row = load(&db, TASK).unwrap().unwrap();
        assert_eq!(row.state, "missed");
        let missed: Value = serde_json::from_str(row.outcome.as_deref().unwrap()).unwrap();
        assert_eq!(missed["reason"], "window_elapsed_before_submit");

        let (due_at, closes_at, _) = stamps(120);
        article_workbench::retry_direct(
            &db,
            &day,
            TASK,
            ACTOR,
            true,
            publish_window(&due_at, &closes_at),
        )
        .unwrap();
        let row = load(&db, TASK).unwrap().unwrap();
        assert_eq!(row.state, "queued");
        assert!(row.intent.is_none() && row.payload.is_none() && row.post.is_none());
        let data: Value = serde_json::from_str(row.outcome.as_deref().unwrap()).unwrap();
        assert_eq!(data["reason"], "thin_shell_missed_reschedule_granted");
        assert_eq!(data["retry_of"]["reason"], "window_elapsed_before_submit");
        assert_eq!(
            DateTime::parse_from_rfc3339(&row.due).unwrap().to_utc(),
            DateTime::parse_from_rfc3339(&due_at).unwrap().to_utc()
        );
        let closes: String = db
            .query_row("SELECT closes FROM x_dispatch_windows WHERE task=?1", [TASK], |r| r.get(0))
            .unwrap();
        assert_eq!(
            DateTime::parse_from_rfc3339(&closes).unwrap().to_utc(),
            DateTime::parse_from_rfc3339(&closes_at).unwrap().to_utc()
        );
        assert_eq!(
            db.query_row(
                "SELECT COUNT(*) FROM x_local_dispatch WHERE task=?1",
                [TASK],
                |r| r.get::<_, i64>(0),
            )
            .unwrap(),
            1
        );

        let error = article_workbench::retry_direct(
            &db,
            &day,
            TASK,
            ACTOR,
            true,
            publish_window(&due_at, &closes_at),
        )
        .unwrap_err();
        assert!(error.1.contains("尚未点发布的失败"), "{}", error.1);
    }

    fn approve_revision_two(c: &Connection, day: &str, cover_id: &str) {
        c.execute(
            "INSERT INTO draft_versions(day,fact,channel,rev,title,body,saved_at)
             VALUES(?1,?2,'x_article',2,'直接排期的长文','第一段正文。\n\n第二段正文有改动。',?3)",
            params![day, FACT, now()],
        )
        .unwrap();
        c.execute(
            "INSERT INTO draft_reviews(day,fact,channel,rev,decision,note,reviewed_at)
             VALUES(?1,?2,'x_article',2,'approved','无硬错',?3)",
            params![day, FACT, now()],
        )
        .unwrap();
        c.execute(
            "INSERT INTO layout_reviews(day,fact,channel,rev,reviewed_at)
             VALUES(?1,?2,'x_article',2,?3)",
            params![day, FACT, now()],
        )
        .unwrap();
        c.execute(
            "INSERT INTO draft_layouts(day,fact,channel,rev,body)
             VALUES(?1,?2,'x_article',2,?3)",
            params![day, FACT, json!({"cover":cover_id,"images":[],"quote_copy":QUOTE}).to_string()],
        )
        .unwrap();
        c.execute(
            "UPDATE role_work_packages SET rev=2 WHERE task_id=?1 AND day=?2 AND fact=?3 AND channel='x_article'",
            params![AUTHOR, day, FACT],
        )
        .unwrap();
    }

    #[test]
    fn missed_retry_refuses_edited_revision_or_submission_marks() {
        for marker in ["revision", "intent", "payload", "post"] {
            let (app, path) = store();
            drop(app);
            let db = connection(&path).unwrap();
            let day = today();
            let cover_id = seed(&db, &day);
            let (first_due, first_close, _) = stamps(90);
            article_workbench::schedule_direct(
                &db,
                &day,
                TASK,
                ACTOR,
                true,
                publish_window(&first_due, &first_close),
            )
            .unwrap();
            let row = load(&db, TASK).unwrap().unwrap();
            outcome(
                &db,
                &row,
                "missed",
                None,
                &json!({"reason":"window_elapsed_before_submit","channel_enabled":true}),
            )
            .unwrap();
            match marker {
                "revision" => approve_revision_two(&db, &day, &cover_id),
                "intent" => {
                    db.execute(
                        "UPDATE x_local_dispatch SET intent=?2 WHERE task=?1",
                        params![TASK, now()],
                    )
                    .unwrap();
                }
                "payload" => {
                    db.execute(
                        "UPDATE x_local_dispatch SET payload='{}' WHERE task=?1",
                        [TASK],
                    )
                    .unwrap();
                }
                "post" => {
                    db.execute(
                        "UPDATE x_local_dispatch SET post=?2 WHERE task=?1",
                        params![TASK, POST_ID],
                    )
                    .unwrap();
                }
                _ => unreachable!(),
            }

            let (due_at, closes_at, _) = stamps(120);
            let error = article_workbench::retry_direct(
                &db,
                &day,
                TASK,
                ACTOR,
                true,
                publish_window(&due_at, &closes_at),
            )
            .unwrap_err();
            if marker == "revision" {
                assert!(error.1.contains("审定稿版已变化"), "{}", error.1);
            } else {
                assert!(error.1.contains("尚未点发布的失败"), "{}: {}", marker, error.1);
            }
            let row = load(&db, TASK).unwrap().unwrap();
            assert_eq!(row.state, "missed");
        }
    }

    #[test]
    fn retry_refuses_unknown_or_off_machine_shell_outcomes() {
        let (app, path) = store();
        drop(app);
        let db = connection(&path).unwrap();
        let day = today();
        seed(&db, &day);
        let (first_due, first_close, _) = stamps(90);
        article_workbench::schedule_direct(
            &db,
            &day,
            TASK,
            ACTOR,
            true,
            publish_window(&first_due, &first_close),
        )
        .unwrap();
        let row = load(&db, TASK).unwrap().unwrap();
        outcome(
            &db,
            &row,
            "awaiting_reconciliation",
            None,
            &json!({"reason":"thin_shell_outcome_unknown","runner":SHELL_RUNNER,
                "automatic_retry":false,"delivery_incident":"article_shell_outcome_unknown"}),
        )
        .unwrap();
        let (due_at, closes_at, _) = stamps(120);
        let error = article_workbench::retry_direct(
            &db,
            &day,
            TASK,
            ACTOR,
            true,
            publish_window(&due_at, &closes_at),
        )
        .unwrap_err();
        assert!(error.1.contains("结果不明先对账"), "{}", error.1);
        let row = load(&db, TASK).unwrap().unwrap();
        assert_eq!(row.state, "awaiting_reconciliation");
    }

    fn evidence_dir(tag: &str, doc: Value) -> PathBuf {
        let base = std::env::temp_dir().join(format!(
            "ym-retry-evidence-{}-{}-{tag}",
            std::process::id(),
            Utc::now().timestamp_nanos_opt().unwrap_or_default()
        ));
        let dir = base.join("article-auto-dispatch").join("task4242-r1-test");
        let ev = dir.join("publish-evidence");
        std::fs::create_dir_all(&ev).unwrap();
        std::fs::write(ev.join("note.md-1.json"), doc.to_string()).unwrap();
        dir
    }

    #[test]
    fn pre_submit_publish_evidence_allows_retry_along_the_same_row() {
        let (app, path) = store();
        drop(app);
        let db = connection(&path).unwrap();
        let day = today();
        seed(&db, &day);
        let (first_due, first_close, _) = stamps(90);
        article_workbench::schedule_direct(
            &db,
            &day,
            TASK,
            ACTOR,
            true,
            publish_window(&first_due, &first_close),
        )
        .unwrap();
        let row = load(&db, TASK).unwrap().unwrap();
        let dir = evidence_dir("pre-submit", json!({"ok":false,"stage":"create","reason":"No tab with id: 1."}));
        outcome(
            &db,
            &row,
            "awaiting_reconciliation",
            None,
            &json!({"reason":"thin_shell_exit_unknown","runner":SHELL_RUNNER,"stage":"publish",
                "exit":1,"timed_out":false,"automatic_retry":false,
                "delivery_incident":"article_shell_outcome_unknown","evidence_dir":dir.to_string_lossy()}),
        )
        .unwrap();

        let (due_at, closes_at, _) = stamps(120);
        article_workbench::retry_direct(
            &db,
            &day,
            TASK,
            ACTOR,
            true,
            publish_window(&due_at, &closes_at),
        )
        .unwrap();

        let row = load(&db, TASK).unwrap().unwrap();
        assert_eq!(row.state, "queued");
        assert!(row.intent.is_none() && row.payload.is_none() && row.post.is_none());
        let data: Value = serde_json::from_str(row.outcome.as_deref().unwrap()).unwrap();
        assert_eq!(data["reason"], "thin_shell_materialize_retry_granted");
        assert_eq!(data["retry_of"]["reason"], "thin_shell_exit_unknown");
        assert_eq!(data["retry_of"]["stage"], "publish");
        assert_eq!(
            db.query_row("SELECT COUNT(*) FROM x_local_dispatch", [], |r| r.get::<_, i64>(0))
                .unwrap(),
            1,
            "补发必须沿原 dispatch row，不新增第二发布链"
        );
        let _ = std::fs::remove_dir_all(dir.parent().unwrap().parent().unwrap());
    }

    #[test]
    fn transport_result_conflict_before_browser_claim_allows_retry_along_the_same_row() {
        let (app, path) = store();
        drop(app);
        let db = connection(&path).unwrap();
        let day = today();
        seed(&db, &day);
        let (first_due, first_close, _) = stamps(90);
        article_workbench::schedule_direct(
            &db,
            &day,
            TASK,
            ACTOR,
            true,
            publish_window(&first_due, &first_close),
        )
        .unwrap();
        let row = load(&db, TASK).unwrap().unwrap();
        let dir = evidence_dir(
            "transport-unclaimed",
            json!({"ok":false,"stage":"transport",
                "reason":"local_result_article_shell_result_409_1ms",
                "steps":[],"elapsed_ms":75497,"automatic_retry":false}),
        );
        outcome(
            &db,
            &row,
            "awaiting_reconciliation",
            None,
            &json!({"reason":"thin_shell_exit_unknown","runner":SHELL_RUNNER,"stage":"publish",
                "exit":1,"timed_out":false,"automatic_retry":false,
                "delivery_incident":"article_shell_outcome_unknown","evidence_dir":dir.to_string_lossy()}),
        )
        .unwrap();

        let (due_at, closes_at, _) = stamps(120);
        article_workbench::retry_direct(
            &db,
            &day,
            TASK,
            ACTOR,
            true,
            publish_window(&due_at, &closes_at),
        )
        .unwrap();

        let row = load(&db, TASK).unwrap().unwrap();
        assert_eq!(row.state, "queued");
        assert!(row.intent.is_none() && row.payload.is_none() && row.post.is_none());
        let data: Value = serde_json::from_str(row.outcome.as_deref().unwrap()).unwrap();
        assert_eq!(data["reason"], "thin_shell_materialize_retry_granted");
        assert_eq!(data["retry_of"]["reason"], "thin_shell_exit_unknown");
        assert_eq!(data["retry_of"]["stage"], "publish");
        assert_eq!(
            db.query_row("SELECT COUNT(*) FROM x_local_dispatch", [], |r| r.get::<_, i64>(0))
                .unwrap(),
            1,
            "transport 结果回报冲突的未领取补救仍必须沿原 dispatch row"
        );
        let _ = std::fs::remove_dir_all(dir.parent().unwrap().parent().unwrap());
    }

    #[test]
    fn publish_evidence_at_or_after_publish_click_refuses_retry() {
        for doc in [
            json!({"ok":false,"stage":"publish","reason":"confirm_failed"}),
            json!({"ok":false,"stage":"create","postUrl":"https://x.com/ymtuanlive/status/1","postId":"1","reason":"x"}),
            json!({"ok":false,"stage":"ledger","postUrl":"https://x.com/ymtuanlive/status/1","reason":"x"}),
            json!({"ok":false,"stage":"transport","reason":"local_result_article_shell_result_409_1ms",
                "steps":[{"name":"managed"}],"elapsed_ms":75497}),
            json!({"ok":false,"stage":"transport","reason":"local_result_article_shell_result_409_1ms",
                "steps":[],"elapsed_ms":900000}),
            json!({"ok":false,"stage":"transport","reason":"article_shell_result_timeout_outcome_unknown",
                "steps":[],"elapsed_ms":75497}),
            json!({"ok":false,"stage":"transport","reason":"local_result_article_shell_result_409_1ms",
                "steps":[],"elapsed_ms":30000}),
            json!({"ok":false,"stage":"transport","reason":"submit_timeout_then_local_result_article_shell_result_409_1ms",
                "steps":[],"elapsed_ms":75497}),
        ] {
            let (app, path) = store();
            drop(app);
            let db = connection(&path).unwrap();
            let day = today();
            seed(&db, &day);
            let (first_due, first_close, _) = stamps(90);
            article_workbench::schedule_direct(
                &db,
                &day,
                TASK,
                ACTOR,
                true,
                publish_window(&first_due, &first_close),
            )
            .unwrap();
            let row = load(&db, TASK).unwrap().unwrap();
            let dir = evidence_dir("post-submit", doc.clone());
            outcome(
                &db,
                &row,
                "awaiting_reconciliation",
                None,
                &json!({"reason":"thin_shell_exit_unknown","runner":SHELL_RUNNER,"stage":"publish",
                    "exit":1,"timed_out":false,"automatic_retry":false,
                    "delivery_incident":"article_shell_outcome_unknown","evidence_dir":dir.to_string_lossy()}),
            )
            .unwrap();
            let (due_at, closes_at, _) = stamps(120);
            let error = article_workbench::retry_direct(
                &db,
                &day,
                TASK,
                ACTOR,
                true,
                publish_window(&due_at, &closes_at),
            )
            .unwrap_err();
            assert!(error.1.contains("尚未点发布"), "{}", error.1);
            let row = load(&db, TASK).unwrap().unwrap();
            assert_eq!(row.state, "awaiting_reconciliation");
            let _ = std::fs::remove_dir_all(dir.parent().unwrap().parent().unwrap());
        }
    }

    fn python_direct_write_article_closeout(db: &Connection, state: &str) {
        let at = now();
        let payload = json!({"material":{"title":"直接排期的长文"},"execution":"workbench_article_shell_auto"}).to_string();
        let outcome = json!({
            "url": post_url(),
            "post_id": POST_ID,
            "source": "x-article-publish-shell",
            "state": "public_oembed_rich",
            "quote": {"status": if state == "published" { "published" } else { "unconfirmed" }, "url": null},
            "delivery": {"article": "published", "quote_hook": if state == "published" { "published" } else { "unconfirmed" },
                "complete": state == "published", "incident": if state == "published" { Value::Null } else { json!("quote_hook_missing") }},
        })
        .to_string();
        db.execute(
            "UPDATE x_local_dispatch SET state=?2,intent=?3,payload=?4,post=?5,outcome=?6,updated=?3 WHERE task=?1",
            params![TASK, state, at, payload, POST_ID, outcome],
        )
        .unwrap();
    }

    fn schedule_then_enter_thin_shell(db: &Connection, day: &str) {
        seed(db, day);
        let (due_at, closes_at, _) = stamps(90);
        article_workbench::schedule_direct(
            db,
            day,
            TASK,
            ACTOR,
            true,
            publish_window(&due_at, &closes_at),
        )
        .unwrap();
        db.execute(
            "UPDATE x_local_dispatch SET state=?2,outcome=?3,updated=?4 WHERE task=?1",
            params![TASK, ARTICLE_SHELLING, json!({"reason":"due_for_thin_shell","runner":SHELL_RUNNER}).to_string(), now()],
        )
        .unwrap();
    }

    fn publish_role(db: &Connection) -> (String, String, String) {
        db.query_row(
            "SELECT state,result,artifact FROM role_work WHERE id=?1",
            [TASK],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )
        .unwrap()
    }

    fn publish_receive_events(db: &Connection) -> i64 {
        db.query_row(
            "SELECT COUNT(*) FROM role_work_events WHERE task_id=?1 AND action='receive' AND actor='workbench'",
            [TASK],
            |r| r.get(0),
        )
        .unwrap()
    }

    fn assert_publish_role_closed_once(db: &Connection) {
        assert_eq!(
            publish_role(db),
            ("received".to_owned(), "已发布".to_owned(), post_url())
        );
        assert_eq!(publish_receive_events(db), 1);
    }

    fn assert_single_website_sync_derivation(db: &Connection, day: &str) {
        let (status, xurl, role): (String, String, i64) = db
            .query_row(
                "SELECT status,x_post_url,role_work_id FROM website_publications
                 WHERE source_day=?1 AND source_fact=?2 AND source_channel='x_article'",
                params![day, FACT],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .unwrap();
        assert_eq!(status, "pending_sync");
        assert_eq!(xurl, post_url());
        let (kind, request_key, assignee, state): (String, String, String, String) = db
            .query_row(
                "SELECT kind,request_key,assignee,state FROM role_work WHERE id=?1",
                [role],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
            )
            .unwrap();
        assert_eq!(kind, "website_sync");
        assert_eq!(request_key, format!("website:xsync:{FACT}"));
        assert_eq!((assignee.as_str(), state.as_str()), ("写手", "assigned"));
        let publications: i64 = db
            .query_row("SELECT COUNT(*) FROM website_publications", [], |r| r.get(0))
            .unwrap();
        let tasks: i64 = db
            .query_row("SELECT COUNT(*) FROM role_work WHERE kind='website_sync'", [], |r| r.get(0))
            .unwrap();
        let events: i64 = db
            .query_row(
                "SELECT COUNT(*) FROM workbench_events WHERE event_type='website.sync_required'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!((publications, tasks, events), (1, 1, 1));
    }

    #[test]
    fn python_written_article_closeout_derives_website_sync_at_shell_settle_once() {
        for state in [
            "published",
            "awaiting_quote_closure",
            "quote_redelivering",
            "awaiting_reconciliation",
        ] {
            let (app, path) = store();
            drop(app);
            let db = connection(&path).unwrap();
            let day = today();
            schedule_then_enter_thin_shell(&db, &day);
            // 复现生产旁路：Python 薄壳台账脚本直写 SQLite，不经过 Rust outcome()。
            python_direct_write_article_closeout(&db, state);
            let step = ShellStep {
                stage: "publish",
                code: Some(0),
                timed_out: false,
                log_tail: String::new(),
                error: None,
            };
            let outdir = std::env::temp_dir().join("ym-issue-390-settle-evidence");
            settle_article_shell_job(&path, TASK, &step, &outdir);
            assert_eq!(load(&db, TASK).unwrap().unwrap().state, state);
            assert_single_website_sync_derivation(&db, &day);

            settle_article_shell_job(&path, TASK, &step, &outdir);
            assert_single_website_sync_derivation(&db, &day);
            if state == "published" {
                assert_publish_role_closed_once(&db);
            } else {
                let publish_state: String = db
                    .query_row("SELECT state FROM role_work WHERE id=?1", [TASK], |r| r.get(0))
                    .unwrap();
                assert_eq!(publish_state, "claimed");
                assert_eq!(publish_receive_events(&db), 0);
            }
        }
    }

    #[test]
    fn outcome_published_closes_publish_role_work_once() {
        let (app, path) = store();
        drop(app);
        let db = connection(&path).unwrap();
        let day = today();
        seed(&db, &day);
        let (due_at, closes_at, _) = stamps(90);
        article_workbench::schedule_direct(
            &db,
            &day,
            TASK,
            ACTOR,
            true,
            publish_window(&due_at, &closes_at),
        )
        .unwrap();
        let row = load(&db, TASK).unwrap().unwrap();
        let complete = json!({
            "url": post_url(),
            "post_id": POST_ID,
            "delivery": {"article": "published", "quote_hook": "published", "complete": true},
        });
        outcome(&db, &row, "published", Some(POST_ID), &complete).unwrap();
        assert_publish_role_closed_once(&db);

        outcome(&db, &row, "published", Some(POST_ID), &complete).unwrap();
        assert_publish_role_closed_once(&db);
    }

    #[test]
    fn unfinished_article_closeout_states_keep_publish_role_claimed() {
        for state in [
            "awaiting_quote_closure",
            "quote_redelivering",
            "awaiting_reconciliation",
        ] {
            let (app, path) = store();
            drop(app);
            let db = connection(&path).unwrap();
            let day = today();
            seed(&db, &day);
            let (due_at, closes_at, _) = stamps(90);
            article_workbench::schedule_direct(
                &db,
                &day,
                TASK,
                ACTOR,
                true,
                publish_window(&due_at, &closes_at),
            )
            .unwrap();
            let row = load(&db, TASK).unwrap().unwrap();
            outcome(
                &db,
                &row,
                state,
                Some(POST_ID),
                &json!({
                    "url": post_url(),
                    "post_id": POST_ID,
                    "delivery": {"article": "published", "quote_hook": "unconfirmed", "complete": false},
                }),
            )
            .unwrap();
            let publish_state: String = db
                .query_row("SELECT state FROM role_work WHERE id=?1", [TASK], |r| r.get(0))
                .unwrap();
            assert_eq!(publish_state, "claimed");
            assert_eq!(publish_receive_events(&db), 0);
        }
    }

    #[test]
    fn python_written_quote_closeout_derives_website_sync_at_redeliver_settle_once() {
        let (app, path) = store();
        drop(app);
        let db = connection(&path).unwrap();
        let day = today();
        schedule_then_enter_thin_shell(&db, &day);
        let started = now();
        let incident = json!({
            "url": post_url(),
            "post_id": POST_ID,
            "quote_redelivery": {"post_url": post_url(), "started_at": started},
            "delivery": {"article": "published", "quote_hook": "unconfirmed", "complete": false, "incident": "quote_hook_missing"},
        })
        .to_string();
        db.execute(
            "UPDATE x_local_dispatch SET state=?2,intent=?3,payload=?4,post=?5,outcome=?6,updated=?3 WHERE task=?1",
            params![
                TASK,
                QUOTE_REDELIVERING,
                started,
                json!({"material":{"title":"直接排期的长文"}}).to_string(),
                POST_ID,
                incident,
            ],
        )
        .unwrap();
        // quote-post.mjs 后 update-quote-ledger.py 直写终态；Rust 只负责收口，不能因此漏派官网同步。
        python_direct_write_article_closeout(&db, "published");
        let step = ShellStep {
            stage: "quote",
            code: Some(0),
            timed_out: false,
            log_tail: String::new(),
            error: None,
        };
        let closeout = ShellStep {
            stage: "quote_ledger",
            code: Some(0),
            timed_out: false,
            log_tail: String::new(),
            error: None,
        };
        let outdir = std::env::temp_dir().join("ym-issue-390-quote-settle-evidence");
        settle_quote_redeliver_job(&path, TASK, &step, Some(&closeout), &outdir);
        assert_eq!(load(&db, TASK).unwrap().unwrap().state, "published");
        assert_single_website_sync_derivation(&db, &day);
        assert_publish_role_closed_once(&db);

        settle_quote_redeliver_job(&path, TASK, &step, Some(&closeout), &outdir);
        assert_single_website_sync_derivation(&db, &day);
        assert_publish_role_closed_once(&db);
    }

    #[test]
    fn tick_backscans_python_written_article_without_publication_once() {
        let (app, path) = store();
        let db = connection(&path).unwrap();
        let day = today();
        schedule_then_enter_thin_shell(&db, &day);
        python_direct_write_article_closeout(&db, "published");

        let mut tick_db = connection(&path).unwrap();
        tick_article_browser(&app, &mut tick_db).unwrap();
        assert_single_website_sync_derivation(&db, &day);
        assert_publish_role_closed_once(&db);

        tick_article_browser(&app, &mut tick_db).unwrap();
        assert_single_website_sync_derivation(&db, &day);
        assert_publish_role_closed_once(&db);
    }

    // ── quote 钩帖对账补发 ──
    const POST_ID: &str = "2004567890123456789";
    fn post_url() -> String {
        format!("https://x.com/ymtuanlive/status/{POST_ID}")
    }

    // 按生产 11589 的事故形状落一行 awaiting_reconciliation：文章已发、钩帖漏发。
    fn seed_quote_missing_row(db: &Connection, day: &str) {
        let (first_due, first_close, _) = stamps(90);
        article_workbench::schedule_direct(
            db,
            day,
            TASK,
            ACTOR,
            true,
            publish_window(&first_due, &first_close),
        )
        .unwrap();
        let row = load(db, TASK).unwrap().unwrap();
        outcome(
            db,
            &row,
            "awaiting_reconciliation",
            Some(POST_ID),
            &json!({
                "url": post_url(),
                "reason": "thin_shell_delivered",
                "runner": SHELL_RUNNER,
                "automatic_retry": false,
                "delivery_incident": "quote_hook_missing",
                "public_media": {"cover": "live_verified"},
                "quote": {"status": "unconfirmed", "url": null, "ran": true, "exit": 1,
                    "error": "quote_submit_unknown", "tail": "quote-submit: quote_submit_unknown"},
                "delivery": {"article": "published", "quote_hook": "unconfirmed",
                    "complete": false, "incident": "quote_hook_missing"},
            }),
        )
        .unwrap();
    }

    #[test]
    fn quote_log_preserves_structured_readback_evidence() {
        let log = concat!(
            "12:00:00 step=managed {\"ok\":false}\n",
            "12:00:01 quote_readback={\"deadline_ms\":300000,\"api_attempts\":8,\"rate_limited\":1,\"attempts\":[{\"round\":1,\"status\":\"api_timeout\"}]}\n",
            "12:00:02 UNCERTAIN stage=managed reason=quote_readback_unknown\n"
        );
        let readback = quote_readback_from_log(log).unwrap();
        assert_eq!(readback["deadline_ms"], 300000);
        assert_eq!(readback["api_attempts"], 8);
        assert_eq!(readback["rate_limited"], 1);
        assert_eq!(readback["attempts"][0]["status"], "api_timeout");
        assert!(quote_readback_from_log("12:00:00 no structured evidence").is_none());
    }

    #[test]
    fn quote_redelivery_claims_once_and_preserves_outcome_evidence() {
        let (app, path) = store();
        drop(app);
        let db = connection(&path).unwrap();
        let day = today();
        seed(&db, &day);
        seed_quote_missing_row(&db, &day);
        let pack = article_delivery::package(&db, &day, TASK, ACTOR).unwrap();

        // 线上 JSON 形状：step 名与字段必须能按合同反序列化。
        let command: crate::browser_work::article_workbench::Command =
            serde_json::from_value(json!({"step": "quote_redeliver", "confirmed": true})).unwrap();
        assert!(matches!(
            command,
            crate::browser_work::article_workbench::Command::QuoteRedeliver { confirmed: true }
        ));

        // 未确认不能直接补发。
        let error = article_workbench::quote_redeliver(&db, &day, TASK, ACTOR, false, &pack).unwrap_err();
        assert!(error.1.contains("请确认"), "{}", error.1);

        let (url, copy) =
            article_workbench::quote_redeliver(&db, &day, TASK, ACTOR, true, &pack).unwrap();
        assert_eq!(url, post_url());
        assert_eq!(copy, QUOTE);
        let row = load(&db, TASK).unwrap().unwrap();
        assert_eq!(row.state, QUOTE_REDELIVERING);
        let data: Value = serde_json::from_str(row.outcome.as_deref().unwrap()).unwrap();
        // 原事故证据逐字保留，补发只加 quote_redelivery 段。
        assert_eq!(data["delivery"]["incident"], "quote_hook_missing");
        assert_eq!(data["quote"]["error"], "quote_submit_unknown");
        assert_eq!(data["quote_redelivery"]["post_url"], post_url());
        assert_eq!(data["quote_redelivery"]["runner"], SHELL_RUNNER);
        assert!(data["quote_redelivery"]["started_at"].is_string());
        assert_eq!(
            db.query_row(
                "SELECT COUNT(*) FROM firefox_slot_events WHERE task=?1 AND action='x-quote-redelivery-granted'",
                [TASK],
                |r| r.get::<_, i64>(0),
            )
            .unwrap(),
            1,
            "补发领取必须留事件痕迹"
        );

        // 执行态不能再领第二次——任何重复申请都被原子闸挡下。
        let error = article_workbench::quote_redeliver(&db, &day, TASK, ACTOR, true, &pack).unwrap_err();
        assert!(error.1.contains("待对账"), "{}", error.1);
    }

    #[test]
    fn quote_redelivery_refuses_rows_outside_the_incident_shape() {
        let cases: Vec<(Value, Option<String>, &str)> = vec![
            // 钩帖已在网（哪怕 delivery 段尚未对齐）的行不能重复补发。
            (
                json!({"url": post_url(), "quote": {"status": "published", "url": "https://x.com/ymtuanlive/status/1111111111111111111"},
                    "delivery": {"article": "published", "complete": false, "incident": "quote_hook_missing"}}),
                Some(POST_ID.to_owned()),
                "不能重复补发",
            ),
            // 交付已完整的行根本不在钩帖事故形状内。
            (
                json!({"url": post_url(), "quote": {"status": "published", "url": "https://x.com/ymtuanlive/status/1111111111111111111"},
                    "delivery": {"article": "published", "complete": true, "incident": null}}),
                Some(POST_ID.to_owned()),
                "不是文章已发但钩帖漏发",
            ),
            // 封面缺陷事故不是钩帖补发范围——补发不会修封面。
            (
                json!({"url": post_url(), "quote": {"status": "held_for_cover_defect", "url": null},
                    "delivery": {"article": "published", "complete": false, "incident": "article_cover_live_unverified"}}),
                Some(POST_ID.to_owned()),
                "不是文章已发但钩帖漏发",
            ),
            // 文章是否发出不明 → 严禁补发钩帖（会给不存在的正文引流）。
            (
                json!({"url": post_url(), "quote": {"status": "unconfirmed", "url": null},
                    "delivery": {"article": "unconfirmed", "complete": false, "incident": "quote_hook_missing"}}),
                Some(POST_ID.to_owned()),
                "不是文章已发但钩帖漏发",
            ),
            // outcome.url 与 post 记录不一致 → 先人工对账。
            (
                json!({"url": "https://x.com/ymtuanlive/status/9999999999999999999",
                    "quote": {"status": "unconfirmed", "url": null},
                    "delivery": {"article": "published", "complete": false, "incident": "quote_hook_missing"}}),
                Some(POST_ID.to_owned()),
                "不一致",
            ),
            // 缺 post 记录 → 先人工对账。
            (
                json!({"url": post_url(), "quote": {"status": "unconfirmed", "url": null},
                    "delivery": {"article": "published", "complete": false, "incident": "quote_hook_missing"}}),
                None,
                "缺文章 post 记录",
            ),
        ];
        for (data, post, expect) in cases {
            let (app, path) = store();
            drop(app);
            let db = connection(&path).unwrap();
            let day = today();
            seed(&db, &day);
            let (first_due, first_close, _) = stamps(90);
            article_workbench::schedule_direct(
                &db,
                &day,
                TASK,
                ACTOR,
                true,
                publish_window(&first_due, &first_close),
            )
            .unwrap();
            let row = load(&db, TASK).unwrap().unwrap();
            outcome(
                &db,
                &row,
                "awaiting_reconciliation",
                post.as_deref(),
                &data,
            )
            .unwrap();
            let pack = article_delivery::package(&db, &day, TASK, ACTOR).unwrap();
            let error =
                article_workbench::quote_redeliver(&db, &day, TASK, ACTOR, true, &pack).unwrap_err();
            assert!(error.1.contains(expect), "期望「{expect}」，实得 {}", error.1);
            let row = load(&db, TASK).unwrap().unwrap();
            assert_eq!(row.state, "awaiting_reconciliation");
        }
    }

    #[test]
    fn quote_redelivery_refuses_edited_revision() {
        let (app, path) = store();
        drop(app);
        let db = connection(&path).unwrap();
        let day = today();
        seed(&db, &day);
        seed_quote_missing_row(&db, &day);
        // 排期行对应的审定稿版与当前版不一致：严禁照旧文案补发。
        db.execute("UPDATE x_local_dispatch SET rev=99 WHERE task=?1", [TASK])
            .unwrap();
        let pack = article_delivery::package(&db, &day, TASK, ACTOR).unwrap();
        let error =
            article_workbench::quote_redeliver(&db, &day, TASK, ACTOR, true, &pack).unwrap_err();
        assert!(error.1.contains("版已变化"), "{}", error.1);
        let row = load(&db, TASK).unwrap().unwrap();
        assert_eq!(row.state, "awaiting_reconciliation");
    }

    #[test]
    fn interrupted_quote_redelivery_reaps_back_to_reconciliation() {
        let (app, path) = store();
        drop(app);
        let mut db = connection(&path).unwrap();
        let day = today();
        seed(&db, &day);
        seed_quote_missing_row(&db, &day);
        let pack = article_delivery::package(&db, &day, TASK, ACTOR).unwrap();
        article_workbench::quote_redeliver(&db, &day, TASK, ACTOR, true, &pack).unwrap();
        // 补发还在执行上限内：收割器绝不动它。
        reap_interrupted_quote_redeliveries(&mut db).unwrap();
        assert_eq!(load(&db, TASK).unwrap().unwrap().state, QUOTE_REDELIVERING);
        // 超过执行上限（工作台重启/进程被杀）：落回待对账，事故定性不变。
        let stale = (Utc::now() - Duration::seconds(QUOTE_REDELIVER_ORPHAN_AFTER.as_secs() as i64 + 60))
            .to_rfc3339();
        db.execute(
            "UPDATE x_local_dispatch SET updated=?2 WHERE task=?1",
            params![TASK, stale],
        )
        .unwrap();
        reap_interrupted_quote_redeliveries(&mut db).unwrap();
        let row = load(&db, TASK).unwrap().unwrap();
        assert_eq!(row.state, "awaiting_reconciliation");
        let data: Value = serde_json::from_str(row.outcome.as_deref().unwrap()).unwrap();
        assert_eq!(data["reason"], "quote_redelivery_interrupted");
        assert_eq!(data["delivery_incident"], "quote_hook_missing");
        assert_eq!(data["detail"], "quote_redelivery_outcome_unknown");
        assert_eq!(data["automatic_retry"], false);
        // 原补发段证据不被收割器抹掉。
        assert_eq!(data["quote_redelivery"]["post_url"], post_url());
        // 落回待对账后仍可再次领取补发（幂等闭环）。
        article_workbench::quote_redeliver(&db, &day, TASK, ACTOR, true, &pack).unwrap();
        assert_eq!(load(&db, TASK).unwrap().unwrap().state, QUOTE_REDELIVERING);
    }
}

