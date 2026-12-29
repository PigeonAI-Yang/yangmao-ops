use super::{conflict, intent_scope, sql, ACCOUNT};
use crate::relationship_parity::legacy_follow_attempts;
use crate::ApiResult;
use chrono::{DateTime, Duration, FixedOffset, TimeZone, Utc};
use rusqlite::{params, Connection, OpenFlags, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::path::Path;

#[derive(Deserialize, Serialize)]
struct PacingDecision {
    task: i64,
    anchor_at: DateTime<Utc>,
    interval_seconds: i64,
    next_allowed_at: DateTime<Utc>,
}

#[derive(Clone, Copy)]
pub(super) struct Lane {
    task: &'static str,
    intent: &'static str,
    scheduled_at: &'static str,
    expected_after: &'static str,
}

pub(super) fn lane(intent: &str) -> Option<Lane> {
    match intent {
        "follow_candidate" => Some(Lane {
            task: "relationship_follow",
            intent: "follow_candidate",
            scheduled_at: "09:30",
            expected_after: "following",
        }),
        "unfollow_review" => Some(Lane {
            task: "relationship_review",
            intent: "unfollow_review",
            scheduled_at: "00:00",
            expected_after: "not_following",
        }),
        _ => None,
    }
}

#[derive(Clone, Copy)]
pub(super) struct ManualGap {
    minimum_seconds: i64,
    maximum_seconds: i64,
}

// 人工车道基础间隔取的是 task_parameter_versions 里本车道任务
// （relationship_follow / relationship_review）最新版本行的
// manual_gap_min_seconds / manual_gap_max_seconds；查不到版本行、行内缺字段
// 或配置非法时沿站长原定的关注 120-270 秒、取关 20-55 秒默认值
// （与历史硬编码完全一致）。
impl Lane {
    fn default_manual_gap(self) -> ManualGap {
        match self.intent {
            "follow_candidate" => ManualGap { minimum_seconds: 120, maximum_seconds: 270 },
            _ => ManualGap { minimum_seconds: 20, maximum_seconds: 55 },
        }
    }

    pub(super) fn manual_gap(self, c: &Connection) -> rusqlite::Result<ManualGap> {
        let body: Option<String> = c
            .query_row(
                "SELECT body FROM task_parameter_versions WHERE task=?1
                 ORDER BY version DESC LIMIT 1",
                [self.task],
                |r| r.get(0),
            )
            .optional()?;
        let Some(body) = body else {
            return Ok(self.default_manual_gap());
        };
        let gap = serde_json::from_str::<serde_json::Value>(&body)
            .ok()
            .and_then(|v| {
                let min = v["manual_gap_min_seconds"].as_i64()?;
                let max = v["manual_gap_max_seconds"].as_i64()?;
                (min >= 1 && max >= min && max <= 86_400)
                    .then_some(ManualGap { minimum_seconds: min, maximum_seconds: max })
            })
            .unwrap_or_else(|| self.default_manual_gap());
        Ok(gap)
    }

    fn config(self, c: &Connection) -> rusqlite::Result<(bool, String, i64)> {
        Ok(c.query_row(
            "SELECT enabled,at,version FROM task_configs WHERE task=?1",
            [self.task],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )
        .optional()?
        .unwrap_or_else(|| (false, self.scheduled_at.into(), 0)))
    }

    pub(super) fn check_switch(self,c:&Connection)->ApiResult<()> {
        if !self.config(c).map_err(sql)?.0 {
            return Err(conflict("本车道已关闭；原意图只对账"));
        }
        Ok(())
    }

    fn unfollow_success(self,c:&Connection,day:Option<&str>)->rusqlite::Result<Option<Value>> {
        if self.intent!="unfollow_review" {return Ok(None);}
        let raw:Option<String>=c.query_row("SELECT json_extract(a.last_readback,'$.unfollow_pacing')
            FROM relationship_manual_actions a JOIN role_work w ON w.id=a.task
            WHERE a.account=?1 AND a.intent=?2 AND a.confirmed_at IS NOT NULL AND
              (?3 IS NULL OR w.day=?3) AND json_valid(a.last_readback) AND
              json_type(a.last_readback,'$.unfollow_pacing')='object'
            ORDER BY julianday(a.confirmed_at) DESC,a.task DESC LIMIT 1",
            params![ACCOUNT,self.intent,day],|r|r.get(0)).optional()?;
        Ok(raw.and_then(|r|serde_json::from_str(&r).ok()))
    }

    pub(super) fn record_unfollow_success(self,c:&Connection,day:&str,now:DateTime<Utc>)->ApiResult<Value> {
        let prior=self.unfollow_success(c,Some(day)).map_err(sql)?.unwrap_or_default();
        let draw=|lo:i64,hi:i64| c.query_row(
            "SELECT ?1 + ((random() % ?2) + ?2) % ?2",params![lo,hi-lo+1],|r|r.get::<_,i64>(0)).map_err(sql);
        let mut burst=if let Some(v)=prior["burst_size"].as_i64().filter(|v|(4..=6).contains(v)){v}else{draw(4,6)?};
        let mut count=prior["successes_in_burst"].as_i64().unwrap_or(0)+1;
        let boundary=count>=burst;
        let seconds=if boundary {
            count=0;
            burst=draw(4,6)?;
            draw(80,180)?
        }else{let gap=self.manual_gap(c).map_err(sql)?;draw(gap.minimum_seconds,gap.maximum_seconds)?};
        Ok(json!({"business_day":day,"reason":if boundary{"burst_completed"}else{"unfollow_confirmed"},
            "burst_size":burst,"successes_in_burst":count,"interval_seconds":seconds,
            "confirmed_at":now,"next_allowed_at":now+Duration::seconds(seconds)}))
    }

    fn latest_local(self, c: &Connection) -> rusqlite::Result<Option<DateTime<Utc>>> {
        let latest: Option<i64> = c.query_row(
            "SELECT max(unixepoch(max(julianday(prepared_at),coalesce(julianday(confirmed_at),julianday(prepared_at))),'subsec')*1000)
             FROM relationship_manual_actions a WHERE account=?1 AND intent=?2
             AND (?2<>'follow_candidate' OR NOT EXISTS(SELECT 1 FROM relationship_follow_group g WHERE g.task=a.task AND g.finished_at IS NOT NULL))",
            params![ACCOUNT,self.intent], |r| r.get::<_, Option<f64>>(0),
        )?.map(|ms| ms.round() as i64);
        Ok(latest.and_then(DateTime::from_timestamp_millis))
    }

    pub(super) fn pacing_policy(self, c: &Connection) -> rusqlite::Result<Value> {
        let gap = self.manual_gap(c)?;
        Ok(json!({"method":"uniform_seconds","minimum_seconds":gap.minimum_seconds,
            "maximum_seconds":gap.maximum_seconds,"anchor":"manual_intent"}))
    }

    fn last_pacing_decision(self, c: &Connection) -> rusqlite::Result<Option<PacingDecision>> {
        c.query_row(
            "SELECT CASE WHEN json_valid(decision_evidence)
                  THEN json_extract(decision_evidence,'$.handoff.config.pacing_decision') END AS pacing
             FROM relationship_manual_actions WHERE account=?1 AND intent=?2 AND pacing IS NOT NULL
             ORDER BY julianday(prepared_at) DESC,task DESC LIMIT 1",
            params![ACCOUNT,self.intent], |r| {
                serde_json::from_str(&r.get::<_,String>(0)?).map_err(|e|
                    rusqlite::Error::FromSqlConversionFailure(0,rusqlite::types::Type::Text,Box::new(e)))
            },
        ).optional()
    }

    fn next_local_permit(self, c: &Connection, saved: Option<&PacingDecision>)
        -> rusqlite::Result<Option<DateTime<Utc>>> {
        let success=self.unfollow_success(c,None)?.and_then(|v|v["next_allowed_at"].as_str()
            .and_then(|at|DateTime::parse_from_rfc3339(at).ok()).map(|at|at.with_timezone(&Utc)));
        let grouped=if self.intent=="follow_candidate" {super::follow_queue::pacing::next_at(c)?}else{None};
        let gap = self.manual_gap(c)?;
        Ok(self.latest_local(c)?.map(|at|at+Duration::seconds(gap.minimum_seconds))
            .into_iter().chain(saved.map(|decision|decision.next_allowed_at)).chain(success).chain(grouped).max())
    }

    pub(super) fn choose_pacing(self, c: &Connection, task: i64, issued_at: DateTime<Utc>) -> ApiResult<Value> {
        let gap = self.manual_gap(c).map_err(sql)?;
        let width = gap.maximum_seconds - gap.minimum_seconds + 1;
        let interval_seconds: i64 = c.query_row(
            "SELECT ?1 + ((random() % ?2) + ?2) % ?2",
            params![gap.minimum_seconds,width], |r|r.get(0),
        ).map_err(sql)?;
        Ok(json!(PacingDecision {task,anchor_at:issued_at,interval_seconds,
            next_allowed_at:issued_at+Duration::seconds(interval_seconds)}))
    }

    pub(super) fn view(self, c: &Connection) -> rusqlite::Result<Value> {
        let (enabled, at, version) = self.config(c)?;
        let saved = self.last_pacing_decision(c)?;
        let next = self.next_local_permit(c,saved.as_ref())?;
        let follow = self.intent == "follow_candidate";
        let gap = self.manual_gap(c)?;
        let mut view=json!({"lane":intent_scope(self.intent),"task":self.task,"enabled":enabled,"schedule_at":(!follow).then_some(at),
            "schedule_kind":if follow {"continuous"} else {"fixed"},
            "follow_execution":if follow {super::follow_queue::continuous_policy(c)?} else {Value::Null},
            "config_version":version,"minimum_gap_seconds":gap.minimum_seconds,
            "maximum_gap_seconds":gap.maximum_seconds,
            "pacing_policy":self.pacing_policy(c)?,"last_pacing_decision":saved,"next_local_permit_at":next,
            "local_spacing_until":next.filter(|at|*at>Utc::now()),"mode":"manual_platform_action_only"});
        if !follow {
            view["last_unfollow_pacing"]=json!(self.unfollow_success(c,None)?);
            view["browser_mode"]=json!("paired_chrome_due_queue");
        }
        Ok(view)
    }

    pub(super) fn authorize(
        self,
        c: &Connection,
        reader: &Path,
        target: &str,
        uid: &str,
        now: DateTime<Utc>,
    ) -> ApiResult<Value> {
        self.authorize_with_follow_version(c, reader, target, uid, now, None)
    }

    pub(super) fn authorize_with_follow_version(
        self,
        c: &Connection,
        reader: &Path,
        target: &str,
        uid: &str,
        now: DateTime<Utc>,
        follow_version: Option<i64>,
    ) -> ApiResult<Value> {
        let legacy = legacy_state(reader, target, uid, self, now)
            .map_err(|_| conflict("原关系底账不可核，保留本单待查"))?;
        self.authorize_with_legacy(c, &legacy, target, uid, now, follow_version)
    }

    // 调用方在只读池算出 legacy 底账后，用同一份外部证据在短写事务里复核
    // 数据库配额与开关；不再于持写连接时打开 legacy SQLite 文件。
    pub(super) fn authorize_with_legacy(
        self,
        c: &Connection,
        legacy: &LegacyState,
        target: &str,
        uid: &str,
        now: DateTime<Utc>,
        follow_version: Option<i64>,
    ) -> ApiResult<Value> {
        let (enabled, at, version) = self.config(c).map_err(sql)?;
        if !enabled {
            return Err(conflict("本车道已关闭；已登记的操作仍可回原单对账"));
        }
        let pending: bool = c
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM relationship_manual_actions
             WHERE account=?1 AND confirmed_at IS NULL AND (uid=?2 OR target=?3))",
                params![ACCOUNT, uid, target],
                |r| r.get(0),
            )
            .map_err(sql)?;
        if pending {
            return Err(conflict("同一对象已有未决动作，只能回原单对账"));
        }

        if let Some(id) = legacy.pending.as_deref() {
            return Err(conflict(&format!(
                "原关系流水 {id} 尚未对账，本对象不能再办理"
            )));
        }
        let saved = self.last_pacing_decision(c).map_err(sql)?;
        let gap = self.manual_gap(c).map_err(sql)?;
        let next = self
            .next_local_permit(c,saved.as_ref())
            .map_err(sql)?
            .into_iter()
            .chain(legacy.last.map(|last| last + Duration::seconds(gap.minimum_seconds)))
            .max();
        if let Some(next) = next.filter(|time| *time > now) {
            let local = FixedOffset::east_opt(28_800).unwrap();
            return Err(conflict(&format!(
                "本车道下次可办理时间：{}",
                next.with_timezone(&local).to_rfc3339()
            )));
        }
        let budget = if self.intent == "follow_candidate" {
            Some(check_follow_budget(c, now, &legacy.follow_attempts, follow_version)?)
        } else {
            None
        };
        let mut result=json!({"lane":intent_scope(self.intent),"task_config":self.task,
            "schedule_at":(self.intent!="follow_candidate").then_some(at),
            "schedule_version":version,"minimum_gap_seconds":gap.minimum_seconds,
            "maximum_gap_seconds":gap.maximum_seconds,
            "expected_after":self.expected_after,"pacing_policy":self.pacing_policy(c).map_err(sql)?,"budget_before_intent":budget});
        if self.intent=="follow_candidate" {
            let (parameter_version,settings)=match follow_version {
                Some(v)=>(v,crate::task_parameters::follow_at_version(c,v).map_err(sql)?),
                None=>crate::task_parameters::follow(c).map_err(sql)?,
            };
            result["request_pacing"]=json!({"parameter_version":parameter_version,
                "minimum_interval_seconds":settings.request_min_interval_seconds,
                "jitter_max_seconds":settings.request_jitter_max_seconds,
                "profile_min_gap_seconds":settings.profile_min_gap_seconds,
                "hourly_x_request_budget":settings.hourly_x_request_budget});
        }
        Ok(result)
    }
}

#[derive(Clone)]
pub(super) struct LegacyState {
    pub(super) pending: Option<String>,
    pub(super) last: Option<DateTime<Utc>>,
    pub(super) follow_attempts: Vec<(String, f64)>,
}

pub(super) fn legacy_state(
    reader: &Path,
    target: &str,
    uid: &str,
    lane: Lane,
    now: DateTime<Utc>,
) -> anyhow::Result<LegacyState> {
    let dir = reader.join(".scratch");
    let flags = OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX;
    let follow = Connection::open_with_flags(dir.join("x_executor.sqlite3"), flags)?;
    let review = Connection::open_with_flags(dir.join("firefox_nightly_review.sqlite3"), flags)?;
    let legacy_unfollow: Option<i64> = review.query_row(
        "SELECT s.target_id FROM review_submit s JOIN target t ON t.id=s.target_id
         WHERE lower(ltrim(s.account,'@'))=ltrim(?1,'@') AND s.confirmed_at IS NULL AND s.cancelled_at IS NULL
           AND (s.uid=?2 OR lower(t.handle)=?3) LIMIT 1",
        params![ACCOUNT,uid,target], |r| r.get(0)).optional()?;
    let legacy_follow: Option<i64> = follow.query_row(
        "SELECT id FROM follow_action WHERE verdict IS NULL AND (button_id=?1 OR lower(handle)=?2) LIMIT 1",
        params![format!("{uid}-follow"),target], |r| r.get(0)).optional()?;
    let has_restore: bool = follow.query_row(
        "SELECT EXISTS(SELECT 1 FROM sqlite_schema WHERE name='follow_restore' AND type='table')",
        [],
        |r| r.get(0),
    )?;
    let legacy_restore: Option<i64> = if has_restore {
        follow
            .query_row(
                "SELECT id FROM follow_restore WHERE state<>'confirmed'
            AND (uid=?1 OR lower(handle)=?2) LIMIT 1",
                params![uid, target],
                |r| r.get(0),
            )
            .optional()?
    } else {
        None
    };
    let pending = legacy_unfollow
        .map(|id| format!("夜审 #{id}"))
        .or_else(|| legacy_follow.map(|id| format!("关注 #{id}")))
        .or_else(|| legacy_restore.map(|id| format!("恢复关注 #{id}")));
    let (last, follow_attempts) = if lane.intent == "follow_candidate" {
        let attempts = legacy_follow_attempts(
            &follow,
            &dir,
            now.with_timezone(&FixedOffset::east_opt(28_800).unwrap()),
        )?;
        let latest = attempts
            .values()
            .copied()
            .reduce(f64::max)
            .and_then(|t| DateTime::from_timestamp_millis((t * 1000.).round() as i64));
        (
            latest,
            attempts
                .into_iter()
                .map(|((handle, _), at)| (handle, at))
                .collect(),
        )
    } else {
        let stamp: Option<String> = review
            .query_row(
                "SELECT coalesce(dispatched_at,intended_at) AS at FROM review_submit
             WHERE lower(ltrim(account,'@'))=ltrim(?1,'@') AND cancelled_at IS NULL
             ORDER BY julianday(at) DESC LIMIT 1",
                [ACCOUNT],
                |r| r.get(0),
            )
            .optional()?;
        let latest = stamp
            .map(|at| DateTime::parse_from_rfc3339(&at))
            .transpose()?
            .map(|at| at.with_timezone(&Utc));
        (latest, Vec::new())
    };
    Ok(LegacyState {
        pending,
        last,
        follow_attempts,
    })
}

#[cfg(test)]
pub(super) fn discovery_budget(c: &Connection, reader: &Path, now: DateTime<Utc>) -> ApiResult<Value> {
    let dir=reader.join(".scratch");
    let legacy=Connection::open_with_flags(dir.join("x_executor.sqlite3"),
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX).map_err(sql)?;
    let attempts=legacy_follow_attempts(&legacy,&dir,
        now.with_timezone(&FixedOffset::east_opt(28_800).unwrap()))?;
    let attempts=attempts.into_iter().map(|((target,_),at)|(target,at)).collect::<Vec<_>>();
    check_follow_budget(c,now,&attempts,None)
}

pub(super) fn is_daily_budget_conflict(reason:&str)->bool {
    reason.starts_with("关注已到原每日额度")
}

pub(super) fn check_follow_budget(
    c: &Connection,
    now: DateTime<Utc>,
    legacy: &[(String, f64)],
    frozen_version: Option<i64>,
) -> ApiResult<Value> {
    let tz = FixedOffset::east_opt(28_800).unwrap();
    let midnight = tz
        .from_local_datetime(
            &now.with_timezone(&tz)
                .date_naive()
                .and_hms_opt(0, 0, 0)
                .unwrap(),
        )
        .single()
        .unwrap()
        .timestamp() as f64;
    let hour = (now - Duration::hours(1)).timestamp_millis() as f64 / 1000.;
    let mut q = c
        .prepare(
            "SELECT target,unixepoch(prepared_at,'subsec') FROM relationship_manual_actions
         WHERE account=?1 AND intent='follow_candidate' AND unixepoch(prepared_at,'subsec')>=?2",
        )
        .map_err(sql)?;
    let local = q
        .query_map(params![ACCOUNT, hour.min(midnight)], |r| {
            Ok((r.get::<_, String>(0)?, r.get::<_, f64>(1)?))
        })
        .map_err(sql)?
        .collect::<rusqlite::Result<Vec<_>>>()
        .map_err(sql)?;
    let mut seen = std::collections::BTreeSet::new();
    let (mut in_hour, mut in_day) = (0, 0);
    for (handle, at) in legacy.iter().chain(local.iter()) {
        if seen.insert((handle.as_str(), at.trunc() as i64)) {
            in_hour += usize::from(*at > hour);
            in_day += usize::from(*at >= midnight);
        }
    }
    let (version, settings) = match frozen_version {
        Some(version) => (version, crate::task_parameters::follow_at_version(c, version).map_err(sql)?),
        None => crate::task_parameters::follow(c).map_err(sql)?,
    };
    if in_day >= settings.daily_limit {
        return Err(conflict("关注已到原每日额度（北京时间）"));
    }
    if in_hour >= settings.rolling_hour_limit {
        return Err(conflict("关注已到原滚动一小时额度"));
    }
    Ok(
        json!({"rolling_hour":in_hour,"rolling_hour_limit":settings.rolling_hour_limit,
        "beijing_day":in_day,"beijing_day_limit":settings.daily_limit,"parameter_version":version}),
    )
}

#[cfg(test)]
mod manual_gap_tests {
    use super::*;

    fn db() -> Connection {
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch("CREATE TABLE task_parameter_versions(
            task TEXT NOT NULL, version INTEGER NOT NULL, saved_at TEXT NOT NULL,
            actor TEXT NOT NULL, reason TEXT NOT NULL, body TEXT NOT NULL,
            PRIMARY KEY(task,version));").unwrap();
        db
    }

    // 验收规格：无版本行（现状生产库）时，两条车道沿历史硬编码默认值——
    // 关注 120-270、取关 20-55，行为不得因本次改造改变。
    #[test]
    fn defaults_match_legacy_hardcoded_when_no_version_rows() {
        let c = db();
        let follow = lane("follow_candidate").unwrap().manual_gap(&c).unwrap();
        assert_eq!((follow.minimum_seconds, follow.maximum_seconds), (120, 270));
        let unfollow = lane("unfollow_review").unwrap().manual_gap(&c).unwrap();
        assert_eq!((unfollow.minimum_seconds, unfollow.maximum_seconds), (20, 55));
    }

    // 验收规格：旧版本行没有 manual_gap 字段时同样沿默认（向后兼容）。
    #[test]
    fn legacy_version_row_without_manual_gap_fields_falls_back() {
        let c = db();
        c.execute("INSERT INTO task_parameter_versions VALUES
            ('relationship_follow',1,'2026-01-01T00:00:00Z','CEO','init',
             '{\"daily_limit\":300,\"rolling_hour_limit\":20}')", []).unwrap();
        let gap = lane("follow_candidate").unwrap().manual_gap(&c).unwrap();
        assert_eq!((gap.minimum_seconds, gap.maximum_seconds), (120, 270));
    }

    // 验收规格：站长经运行参数页保存后，车道必须读到配置值而不是硬编码。
    #[test]
    fn configured_gap_is_read_from_parameter_versions() {
        let c = db();
        c.execute("INSERT INTO task_parameter_versions VALUES
            ('relationship_follow',1,'2026-01-01T00:00:00Z','CEO','拉宽间隔防限流',
             '{\"manual_gap_min_seconds\":90,\"manual_gap_max_seconds\":400}')", []).unwrap();
        let gap = lane("follow_candidate").unwrap().manual_gap(&c).unwrap();
        assert_eq!((gap.minimum_seconds, gap.maximum_seconds), (90, 400));
        // 最新版本优先：v2 覆盖 v1。
        c.execute("INSERT INTO task_parameter_versions VALUES
            ('relationship_follow',2,'2026-01-02T00:00:00Z','CEO','回调',
             '{\"manual_gap_min_seconds\":150,\"manual_gap_max_seconds\":300}')", []).unwrap();
        let gap = lane("follow_candidate").unwrap().manual_gap(&c).unwrap();
        assert_eq!((gap.minimum_seconds, gap.maximum_seconds), (150, 300));
    }

    // 验收规格：写入非法配置（倒序/越界）不许让车道崩掉或采纳，沿默认保底。
    #[test]
    fn invalid_configured_gap_falls_back_to_defaults() {
        let c = db();
        c.execute("INSERT INTO task_parameter_versions VALUES
            ('relationship_follow',1,'2026-01-01T00:00:00Z','CEO','坏行',
             '{\"manual_gap_min_seconds\":500,\"manual_gap_max_seconds\":100}')", []).unwrap();
        let gap = lane("follow_candidate").unwrap().manual_gap(&c).unwrap();
        assert_eq!((gap.minimum_seconds, gap.maximum_seconds), (120, 270));
        c.execute("INSERT INTO task_parameter_versions VALUES
            ('relationship_follow',2,'2026-01-02T00:00:00Z','CEO','乱码',
             'not-json-at-all')", []).unwrap();
        let gap = lane("follow_candidate").unwrap().manual_gap(&c).unwrap();
        assert_eq!((gap.minimum_seconds, gap.maximum_seconds), (120, 270));
    }

    // 验收规格：节奏策略面向前端/扩展公示的区间必须与配置值一致。
    #[test]
    fn pacing_policy_reflects_configured_gap() {
        let c = db();
        c.execute("INSERT INTO task_parameter_versions VALUES
            ('relationship_follow',1,'2026-01-01T00:00:00Z','CEO','测试',
             '{\"manual_gap_min_seconds\":100,\"manual_gap_max_seconds\":200}')", []).unwrap();
        let policy = lane("follow_candidate").unwrap().pacing_policy(&c).unwrap();
        assert_eq!(policy["minimum_seconds"], json!(100));
        assert_eq!(policy["maximum_seconds"], json!(200));
        assert_eq!(policy["method"], json!("uniform_seconds"));
    }
}
