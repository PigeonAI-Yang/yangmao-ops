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
    minimum_gap_seconds: i64,
    maximum_gap_seconds: i64,
    expected_after: &'static str,
}

pub(super) fn lane(intent: &str) -> Option<Lane> {
    match intent {
        "follow_candidate" => Some(Lane {
            task: "relationship_follow",
            intent: "follow_candidate",
            scheduled_at: "09:30",
            minimum_gap_seconds: 120,
            maximum_gap_seconds: 270,
            expected_after: "following",
        }),
        "unfollow_review" => Some(Lane {
            task: "relationship_review",
            intent: "unfollow_review",
            scheduled_at: "00:00",
            minimum_gap_seconds: 20,
            maximum_gap_seconds: 55,
            expected_after: "not_following",
        }),
        _ => None,
    }
}

impl Lane {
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
        }else{draw(self.minimum_gap_seconds,self.maximum_gap_seconds)?};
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

    pub(super) fn pacing_policy(self) -> Value {
        json!({"method":"uniform_seconds","minimum_seconds":self.minimum_gap_seconds,
            "maximum_seconds":self.maximum_gap_seconds,"anchor":"manual_intent"})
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
        Ok(self.latest_local(c)?.map(|at|at+Duration::seconds(self.minimum_gap_seconds))
            .into_iter().chain(saved.map(|decision|decision.next_allowed_at)).chain(success).chain(grouped).max())
    }

    pub(super) fn choose_pacing(self, c: &Connection, task: i64, issued_at: DateTime<Utc>) -> ApiResult<Value> {
        let width = self.maximum_gap_seconds - self.minimum_gap_seconds + 1;
        let interval_seconds: i64 = c.query_row(
            "SELECT ?1 + ((random() % ?2) + ?2) % ?2",
            params![self.minimum_gap_seconds,width], |r|r.get(0),
        ).map_err(sql)?;
        Ok(json!(PacingDecision {task,anchor_at:issued_at,interval_seconds,
            next_allowed_at:issued_at+Duration::seconds(interval_seconds)}))
    }

    pub(super) fn view(self, c: &Connection) -> rusqlite::Result<Value> {
        let (enabled, at, version) = self.config(c)?;
        let saved = self.last_pacing_decision(c)?;
        let next = self.next_local_permit(c,saved.as_ref())?;
        let follow = self.intent == "follow_candidate";
        let mut view=json!({"lane":intent_scope(self.intent),"task":self.task,"enabled":enabled,"schedule_at":(!follow).then_some(at),
            "schedule_kind":if follow {"continuous"} else {"fixed"},
            "follow_execution":if follow {super::follow_queue::continuous_policy(c)?} else {Value::Null},
            "config_version":version,"minimum_gap_seconds":self.minimum_gap_seconds,
            "pacing_policy":self.pacing_policy(),"last_pacing_decision":saved,"next_local_permit_at":next,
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
        let next = self
            .next_local_permit(c,saved.as_ref())
            .map_err(sql)?
            .into_iter()
            .chain(legacy.last.map(|last| last + Duration::seconds(self.minimum_gap_seconds)))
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
            "schedule_version":version,"minimum_gap_seconds":self.minimum_gap_seconds,
            "expected_after":self.expected_after,"pacing_policy":self.pacing_policy(),"budget_before_intent":budget});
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

pub(super) fn discovery_budget(c: &Connection, reader: &Path, now: DateTime<Utc>) -> ApiResult<Value> {
    let dir=reader.join(".scratch");
    let legacy=Connection::open_with_flags(dir.join("x_executor.sqlite3"),
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX).map_err(sql)?;
    let attempts=legacy_follow_attempts(&legacy,&dir,
        now.with_timezone(&FixedOffset::east_opt(28_800).unwrap()))?;
    let attempts=attempts.into_iter().map(|((target,_),at)|(target,at)).collect::<Vec<_>>();
    check_follow_budget(c,now,&attempts,None)
}

fn check_follow_budget(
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
