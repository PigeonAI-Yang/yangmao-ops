use anyhow::Result;
use axum::{
    extract::{Path, State},
    http::{HeaderMap, StatusCode},
    Json,
};
use rusqlite::{params, Connection, OptionalExtension, TransactionBehavior};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::sync::Arc;

use crate::{connection, invalid, same_host, ApiResult, App};

#[path = "short_post_budget.rs"]
pub(crate) mod short_post_budget;

pub(crate) const FORUM_W2: &str = "morning_forum_w2";
pub(crate) const W1_LOSS: &str = "morning_w1_loss";
pub(crate) const FOLLOW: &str = "relationship_follow";

fn default_request_min_interval_seconds() -> i64 { 8 }
fn default_request_jitter_max_seconds() -> i64 { 7 }
fn default_profile_min_gap_seconds() -> i64 { 6 }
fn default_hourly_x_request_budget() -> usize { 300 }
fn default_publish_hold_before_seconds() -> i64 { 300 }
fn default_publish_hold_after_seconds() -> i64 { 60 }
// 首页批次连续技术死亡（page_technical）指数退避的间隔上限（秒）。
// 软刹车：连续 N 次技术死亡后间隔按 2^(N-1) 倍拉长，到这里封顶。
// 冷却降速不硬撞——技术死亡不等于限流，但无节制 55-90 秒重试撞墙
// 不符合站长口径（CEO msg_6eac2f3289c3 拍板，2026-12-07）。
fn default_technical_retry_max_seconds() -> i64 { 1800 }

#[derive(Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Follow {
    pub daily_limit: usize,
    pub rolling_hour_limit: usize,
    pub empty_discovery_min_seconds: i64,
    pub empty_discovery_max_seconds: i64,
    #[serde(default)]
    pub action_pacing: FollowPacing,
    #[serde(default = "default_request_min_interval_seconds")]
    pub request_min_interval_seconds: i64,
    #[serde(default = "default_request_jitter_max_seconds")]
    pub request_jitter_max_seconds: i64,
    #[serde(default = "default_profile_min_gap_seconds")]
    pub profile_min_gap_seconds: i64,
    #[serde(default = "default_hourly_x_request_budget")]
    pub hourly_x_request_budget: usize,
    // 发布车道避让窗:短帖/媒体发布单在 due_at 前后这段时间内,
    // 增长车道(首页发现/采样/关注)一律不发新 offer、不放新领取,
    // 在办批次照常收尾。发布执行要求独占受管浏览器标签焦点,
    // 扫描开新标签会抢焦点杀死发布单(2026-12-06 job 93 实证)。
    #[serde(default = "default_publish_hold_before_seconds")]
    pub publish_hold_before_seconds: i64,
    #[serde(default = "default_publish_hold_after_seconds")]
    pub publish_hold_after_seconds: i64,
    #[serde(default = "default_technical_retry_max_seconds")]
    pub technical_retry_max_seconds: i64,
    // 首页批次水合重试（站长 2026-12-12 升级裁定，CEO msg_a4e56cb572bb）：
    // 渲染不出来就刷新页面重试，判死只允许出现在重试用尽之后。
    // grace=页面 load complete 后给水合的宽限；load_cap=complete 迟迟不到的
    // 加载帽（慢加载 19-20s 实证下必须覆盖）；retries=刷新重试次数。
    #[serde(default = "default_hydration_grace_seconds")]
    pub hydration_grace_seconds: i64,
    #[serde(default = "default_hydration_retries")]
    pub hydration_retries: i64,
    #[serde(default = "default_hydration_load_cap_seconds")]
    pub hydration_load_cap_seconds: i64,
    // 增长读取注入与原帖扫描的超时（Issue #192）：executeScript 在冻结页上
    // 可能永不 settle，必须按配置上限收口；thread_scan 同时是回复扫描总预算，
    // 注入预算取剩余扫描预算，不能另设互相脱节的时钟。
    #[serde(default = "default_growth_injection_timeout_seconds")]
    pub growth_injection_timeout_seconds: i64,
    #[serde(default = "default_growth_thread_scan_timeout_seconds")]
    pub growth_thread_scan_timeout_seconds: i64,
    // 人工办理车道的基础间隔（秒）：关系单每次成功确认后，下一次人工
    // 办理最少要等这么久，抽取区间含两端整秒。历史硬编码为 120/270，
    // 与现状默认值完全一致；不涉及取关车道（取关突发节奏另由车道内
    // 部按 4-6 连办后 80-180 秒停顿控制）。
    #[serde(default = "default_manual_gap_min_seconds")]
    pub manual_gap_min_seconds: i64,
    #[serde(default = "default_manual_gap_max_seconds")]
    pub manual_gap_max_seconds: i64,
}

fn default_manual_gap_min_seconds() -> i64 { 120 }
fn default_manual_gap_max_seconds() -> i64 { 270 }

fn default_hydration_grace_seconds() -> i64 { 30 }
fn default_hydration_retries() -> i64 { 3 }
fn default_hydration_load_cap_seconds() -> i64 { 45 }
fn default_growth_injection_timeout_seconds() -> i64 { 20 }
fn default_growth_thread_scan_timeout_seconds() -> i64 { 75 }

#[derive(Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct FollowPacing {
    pub group_min: i64,
    pub group_max: i64,
    pub between_actions_min_seconds: i64,
    pub between_actions_max_seconds: i64,
    pub between_groups_min_seconds: i64,
    pub between_groups_max_seconds: i64,
}

impl Default for FollowPacing {
    fn default() -> Self {
        Self {group_min:4,group_max:6,between_actions_min_seconds:18,between_actions_max_seconds:45,
            between_groups_min_seconds:90,between_groups_max_seconds:240}
    }
}

impl FollowPacing {
    fn valid(&self) -> bool {
        fn ordered(low:i64, high:i64, ceiling:i64)->bool {
            (1..=ceiling).contains(&low) && (low..=ceiling).contains(&high)
        }
        ordered(self.group_min,self.group_max,12)
            && ordered(self.between_actions_min_seconds,self.between_actions_max_seconds,Follow::MAX_WAIT_SECONDS)
            && ordered(self.between_groups_min_seconds,self.between_groups_max_seconds,Follow::MAX_WAIT_SECONDS)
    }
}

impl Default for Follow {
    fn default() -> Self {
        Self {
            daily_limit: 300,
            // 2026-12-09 修复 D（站长亲令）：12/h 意味着数学上限 288/天，
            // 结构上低于 daily_limit=300 的目标。20/h 给 300 单留出约 33%
            // 节奏余量（300 单摊 20 个活跃小时 ≈ 15/h）。上限独立常量 40
            // 不随默认值走，避免下次调默认时悄无声息收紧合法范围。
            rolling_hour_limit: 20,
            empty_discovery_min_seconds: 55,
            empty_discovery_max_seconds: 90,
            action_pacing: FollowPacing::default(),
            request_min_interval_seconds: default_request_min_interval_seconds(),
            request_jitter_max_seconds: default_request_jitter_max_seconds(),
            profile_min_gap_seconds: default_profile_min_gap_seconds(),
            hourly_x_request_budget: default_hourly_x_request_budget(),
            publish_hold_before_seconds: default_publish_hold_before_seconds(),
            publish_hold_after_seconds: default_publish_hold_after_seconds(),
            technical_retry_max_seconds: default_technical_retry_max_seconds(),
            hydration_grace_seconds: default_hydration_grace_seconds(),
            hydration_retries: default_hydration_retries(),
            hydration_load_cap_seconds: default_hydration_load_cap_seconds(),
            growth_injection_timeout_seconds: default_growth_injection_timeout_seconds(),
            growth_thread_scan_timeout_seconds: default_growth_thread_scan_timeout_seconds(),
            manual_gap_min_seconds: default_manual_gap_min_seconds(),
            manual_gap_max_seconds: default_manual_gap_max_seconds(),
        }
    }
}

impl Follow {
    const MAX_WAIT_SECONDS: i64 = 86_400;
    // 小时滚动窗口的硬上限（次/小时）：独立于默认值，调默认不改合法域。
    const MAX_ROLLING_HOUR_LIMIT: usize = 40;

    fn ranges() -> Value {
        let ceiling = Self::default();
        json!({"daily_limit":[1,ceiling.daily_limit],"rolling_hour_limit":[1,Self::MAX_ROLLING_HOUR_LIMIT],
            "empty_discovery_min_seconds":[1,Self::MAX_WAIT_SECONDS],"empty_discovery_max_seconds":[1,Self::MAX_WAIT_SECONDS],
            "action_pacing":{"group_min":[1,12],"group_max":[1,12],
                "between_actions_min_seconds":[1,Self::MAX_WAIT_SECONDS],"between_actions_max_seconds":[1,Self::MAX_WAIT_SECONDS],
                "between_groups_min_seconds":[1,Self::MAX_WAIT_SECONDS],"between_groups_max_seconds":[1,Self::MAX_WAIT_SECONDS]},
            "request_min_interval_seconds":[1,60],"request_jitter_max_seconds":[0,60],
            "profile_min_gap_seconds":[1,120],"hourly_x_request_budget":[1,300],
            "publish_hold_before_seconds":[0,3600],"publish_hold_after_seconds":[0,3600],
            "technical_retry_max_seconds":[60,Self::MAX_WAIT_SECONDS],
            "hydration_grace_seconds":[5,300],"hydration_retries":[0,10],
            "hydration_load_cap_seconds":[15,600],
            "growth_injection_timeout_seconds":[5,120],
            "growth_thread_scan_timeout_seconds":[30,240],
            "manual_gap_min_seconds":[1,Self::MAX_WAIT_SECONDS],
            "manual_gap_max_seconds":[1,Self::MAX_WAIT_SECONDS]})
    }

    fn valid(&self) -> bool {
        let ceiling = Self::default();
        (1..=ceiling.daily_limit).contains(&self.daily_limit)
            && (1..=Self::MAX_ROLLING_HOUR_LIMIT.min(self.daily_limit)).contains(&self.rolling_hour_limit)
            && (1..=Self::MAX_WAIT_SECONDS).contains(&self.empty_discovery_min_seconds)
            && (self.empty_discovery_min_seconds..=Self::MAX_WAIT_SECONDS).contains(&self.empty_discovery_max_seconds)
            && self.action_pacing.valid()
            && (1..=60).contains(&self.request_min_interval_seconds)
            && (0..=60).contains(&self.request_jitter_max_seconds)
            && (1..=120).contains(&self.profile_min_gap_seconds)
            && (1..=300).contains(&self.hourly_x_request_budget)
            && (0..=3600).contains(&self.publish_hold_before_seconds)
            && (0..=3600).contains(&self.publish_hold_after_seconds)
            && (60..=Self::MAX_WAIT_SECONDS).contains(&self.technical_retry_max_seconds)
            && (5..=300).contains(&self.hydration_grace_seconds)
            && (0..=10).contains(&self.hydration_retries)
            && (15..=600).contains(&self.hydration_load_cap_seconds)
            && (5..=120).contains(&self.growth_injection_timeout_seconds)
            && (30..=240).contains(&self.growth_thread_scan_timeout_seconds)
            && (1..=Self::MAX_WAIT_SECONDS).contains(&self.manual_gap_min_seconds)
            && (self.manual_gap_min_seconds..=Self::MAX_WAIT_SECONDS).contains(&self.manual_gap_max_seconds)
    }

    pub(crate) fn valid_recorded_wait(seconds: i64) -> bool {
        (1..=Self::MAX_WAIT_SECONDS).contains(&seconds)
    }
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct ForumW2 {
    pub request_interval_seconds: u64,
    pub reddit_topic_limit: u64,
    pub forum_page_limit: u64,
    pub forum_topic_limit: u64,
}

impl Default for ForumW2 {
    fn default() -> Self {
        Self {
            request_interval_seconds: 4,
            reddit_topic_limit: 3,
            forum_page_limit: 96,
            forum_topic_limit: 140,
        }
    }
}

impl ForumW2 {
    fn valid(&self) -> bool {
        (4..=60).contains(&self.request_interval_seconds)
            && (1..=3).contains(&self.reddit_topic_limit)
            && (1..=96).contains(&self.forum_page_limit)
            && (1..=140).contains(&self.forum_topic_limit)
    }
}

// W1 外部站点停点的损耗裁定与传输重试策略（#275）。
// 外部站点 403/登录墙/404/TLS/DNS 失败保持原判、不改写 outcomes；本策略只决定
// 「W1 全部组已结账、无 partial、其余非 read 组均为有证据的外部站点停点」时，
// 整班可用素材判定是否仍算完成。默认保守：读覆盖至少 95%、外部停点至多 5%；
// 传输失败最多 3 次尝试（1 次首读 + 2 次间隔重试），间隔 1500ms。
#[derive(Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct W1Loss {
    pub enabled: bool,
    pub min_read_permille: u32,
    pub max_external_stop_permille: u32,
    pub transport_max_attempts: u32,
    pub transport_retry_interval_ms: u64,
}

impl Default for W1Loss {
    fn default() -> Self {
        Self {
            enabled: true,
            min_read_permille: 950,
            max_external_stop_permille: 50,
            transport_max_attempts: 3,
            transport_retry_interval_ms: 1500,
        }
    }
}

impl W1Loss {
    fn valid(&self) -> bool {
        (900..=1000).contains(&self.min_read_permille)
            && (0..=100).contains(&self.max_external_stop_permille)
            && (1..=4).contains(&self.transport_max_attempts)
            && (0..=5000).contains(&self.transport_retry_interval_ms)
    }
}

pub(crate) fn schema(c: &Connection) -> Result<()> {
    c.execute_batch("CREATE TABLE IF NOT EXISTS task_parameter_versions(
        task TEXT NOT NULL, version INTEGER NOT NULL, saved_at TEXT NOT NULL, actor TEXT NOT NULL,
        reason TEXT NOT NULL, body TEXT NOT NULL, PRIMARY KEY(task,version));
        CREATE TABLE IF NOT EXISTS task_parameter_freezes(
        task TEXT NOT NULL, slot_day TEXT NOT NULL, version INTEGER NOT NULL, frozen_at TEXT NOT NULL,
        body TEXT NOT NULL, PRIMARY KEY(task,slot_day));")?;
    short_post_budget::schema(c)
}

type Version = (i64, String, String, String, String);

fn current(c: &Connection, task: &str) -> rusqlite::Result<Option<Version>> {
    c.query_row(
        "SELECT version,saved_at,actor,reason,body FROM task_parameter_versions
        WHERE task=?1 ORDER BY version DESC LIMIT 1",
        [task],
        |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?)),
    )
    .optional()
}

pub(crate) fn follow(c: &Connection) -> rusqlite::Result<(i64, Follow)> {
    let Some((version, _, _, _, body)) = current(c, FOLLOW)? else {
        return Ok((0, Follow::default()));
    };
    Ok((version, decode_follow(&body)?))
}

pub(crate) fn shop_price_sentinel(c: &Connection) -> rusqlite::Result<(i64, crate::shop_price_sentinel::Parameters)> {
    let Some((version, _, _, _, body)) = current(c, crate::shop_price_sentinel::TASK)? else {
        return Ok((0, crate::shop_price_sentinel::Parameters::default()));
    };
    let value: crate::shop_price_sentinel::Parameters = serde_json::from_str(&body).map_err(|error| {
        rusqlite::Error::FromSqlConversionFailure(4, rusqlite::types::Type::Text, Box::new(error))
    })?;
    if !value.valid() {
        return Err(rusqlite::Error::FromSqlConversionFailure(
            4,
            rusqlite::types::Type::Text,
            Box::new(std::io::Error::new(
                std::io::ErrorKind::InvalidData,
                "已保存的商城行情哨兵参数无效",
            )),
        ));
    }
    Ok((version, value))
}

pub(crate) fn w1_loss(c: &Connection) -> rusqlite::Result<(i64, W1Loss)> {
    let Some((version, _, _, _, body)) = current(c, W1_LOSS)? else {
        return Ok((0, W1Loss::default()));
    };
    let value: W1Loss = serde_json::from_str(&body).map_err(|error| {
        rusqlite::Error::FromSqlConversionFailure(4, rusqlite::types::Type::Text, Box::new(error))
    })?;
    if !value.valid() {
        return Err(rusqlite::Error::FromSqlConversionFailure(
            4,
            rusqlite::types::Type::Text,
            Box::new(std::io::Error::new(
                std::io::ErrorKind::InvalidData,
                "已保存的 W1 损耗裁定参数无效",
            )),
        ));
    }
    Ok((version, value))
}

pub(crate) fn follow_at_version(c: &Connection, version: i64) -> rusqlite::Result<Follow> {
    if version == 0 {
        return Ok(Follow::default());
    }
    let body: String = c.query_row(
        "SELECT body FROM task_parameter_versions WHERE task=?1 AND version=?2",
        params![FOLLOW, version], |r| r.get(0),
    )?;
    decode_follow(&body)
}

fn decode_follow(body: &str) -> rusqlite::Result<Follow> {
    let value: Follow = serde_json::from_str(body).map_err(|error|
        rusqlite::Error::FromSqlConversionFailure(4,rusqlite::types::Type::Text,Box::new(error)))?;
    if !value.valid() {
        return Err(rusqlite::Error::FromSqlConversionFailure(4,rusqlite::types::Type::Text,
            Box::new(std::io::Error::new(std::io::ErrorKind::InvalidData,"已保存的关注运行参数无效"))));
    }
    Ok(value)
}

pub(crate) fn freeze_forum_w2(c: &Connection, day: &str) -> Result<()> {
    let (version, body) = match current(c, FORUM_W2)? {
        Some(v) => (v.0, v.4),
        None => (0, serde_json::to_string(&ForumW2::default())?),
    };
    c.execute(
        "INSERT OR IGNORE INTO task_parameter_freezes VALUES (?1,?2,?3,?4,?5)",
        params![
            FORUM_W2,
            day,
            version,
            chrono::Utc::now().to_rfc3339(),
            body
        ],
    )?;
    Ok(())
}

pub(crate) fn for_day(c: &Connection, day: &str) -> Result<(i64, ForumW2)> {
    let (version, body): (i64, String) = c.query_row(
        "SELECT version,body FROM task_parameter_freezes
        WHERE task=?1 AND slot_day=?2",
        params![FORUM_W2, day],
        |r| Ok((r.get(0)?, r.get(1)?)),
    )?;
    Ok((version, serde_json::from_str(&body)?))
}

fn show(c: &Connection, task: &str) -> Result<Value> {
    let (defaults, limits, takes_effect, owner) = if task == short_post_budget::TASK {
        (
            json!(short_post_budget::Limits::default()),
            short_post_budget::Limits::ranges(),
            "next_submit_intent",
            "统筹",
        )
    } else if task == crate::writer_intake_gate::TASK {
        (
            json!(crate::writer_intake_gate::Config::default()),
            json!({"min_active_items":[1,40]}),
            "immediate",
            "统筹",
        )
    } else if task == crate::intake_closeout::TASK {
        (
            json!(crate::intake_closeout::Config::default()),
            json!({"applies_from":"YYYY-MM-DD","known_channels":"通道名数组，空数组=不冻结"}),
            "immediate",
            "统筹",
        )
    } else if task == FOLLOW {
        (
            json!(Follow::default()),
            Follow::ranges(),
            "next_follow_batch",
            "采集",
        )
    } else if task == W1_LOSS {
        (
            json!(W1Loss::default()),
            json!({"enabled":"布尔值；false 时恢复 21 条车道全部 healthy 的严格判定",
                "min_read_permille":[900,1000],"max_external_stop_permille":[0,100],
                "transport_max_attempts":[1,4],"transport_retry_interval_ms":[0,5000]}),
            "immediate",
            "采集",
        )
    } else if task == crate::shop_price_sentinel::TASK {
        (
            json!(crate::shop_price_sentinel::Parameters::default()),
            crate::shop_price_sentinel::Parameters::ranges(),
            "next_scheduled_check",
            "经营",
        )
    } else {
        (
            json!(ForumW2::default()),
            json!({"request_interval_seconds":[4,60],"reddit_topic_limit":[1,3],
            "forum_page_limit":[1,96],"forum_topic_limit":[1,140]}),
            "next_unfrozen_slot",
            "采集",
        )
    };
    let parameter = |v: Version| -> Result<Value> {
        Ok(
            json!({"version":v.0,"saved_at":v.1,"actor":v.2,"reason":v.3,
            "parameters":serde_json::from_str::<Value>(&v.4)?}),
        )
    };
    let latest = current(c, task)?
        .map(parameter)
        .transpose()?
        .unwrap_or_else(|| json!({"version":0,"parameters":defaults}));
    let mut q = c.prepare(
        "SELECT version,saved_at,actor,reason,body FROM task_parameter_versions
        WHERE task=?1 ORDER BY version DESC LIMIT 30",
    )?;
    let rows = q.query_map([task], |r| {
        Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?))
    })?;
    let mut history = vec![];
    for row in rows {
        history.push(parameter(row?)?);
    }
    let mut shown = json!({"task":task,"latest":latest,"defaults":defaults,"history":history,
        "takes_effect":takes_effect,"owner":owner,"limits":limits});
    if task == short_post_budget::TASK {
        shown["budget"] = short_post_budget::overview(c, chrono::Utc::now())?;
    }
    Ok(shown)
}

#[derive(Deserialize)]
#[serde(tag = "action", rename_all = "snake_case", deny_unknown_fields)]
pub(crate) enum Action {
    Save {
        expected_version: i64,
        actor: String,
        reason: String,
        parameters: Value,
    },
    RestoreDefaults {
        expected_version: i64,
        actor: String,
        reason: String,
    },
}

fn known(task: &str) -> ApiResult<()> {
    if !matches!(
        task,
        FORUM_W2 | W1_LOSS | short_post_budget::TASK | FOLLOW | crate::writer_intake_gate::TASK | crate::intake_closeout::TASK | crate::shop_price_sentinel::TASK
    ) {
        return Err(invalid(StatusCode::NOT_FOUND, "该任务尚未接入运行参数"));
    }
    Ok(())
}

pub(crate) async fn get(
    State(app): State<Arc<App>>,
    Path(task): Path<String>,
    headers: HeaderMap,
) -> ApiResult<Json<Value>> {
    same_host(&app, &headers)?;
    known(&task)?;
    Ok(Json(show(&*(connection(&app.db)?), &task)?))
}

pub(crate) async fn put(
    State(app): State<Arc<App>>,
    Path(task): Path<String>,
    headers: HeaderMap,
    Json(action): Json<Action>,
) -> ApiResult<Json<Value>> {
    same_host(&app, &headers)?;
    known(&task)?;
    let (version, actor, reason, input) = match action {
        Action::Save {
            expected_version,
            actor,
            reason,
            parameters,
        } => (expected_version, actor, reason, Some(parameters)),
        Action::RestoreDefaults {
            expected_version,
            actor,
            reason,
        } => (expected_version, actor, reason, None),
    };
    let bad = || {
        invalid(
            StatusCode::BAD_REQUEST,
            "填写实际办理人、变更原因与范围内的参数",
        )
    };
    let actor = actor.trim();
    let reason = reason.trim();
    if actor.is_empty()
        || actor.chars().count() > 80
        || reason.is_empty()
        || reason.chars().count() > 400
        || actor.contains(['\n', '\r'])
    {
        return Err(bad());
    }
    let mut c = connection(&app.db)?;
    let body = if task == short_post_budget::TASK {
        let value: short_post_budget::Limits = input
            .map(serde_json::from_value)
            .transpose()
            .map_err(|_| bad())?
            .unwrap_or_default();
        if !value.valid() {
            return Err(bad());
        }
        serde_json::to_string(&value)
    } else if task == crate::writer_intake_gate::TASK {
        let value: crate::writer_intake_gate::Config = input
            .map(serde_json::from_value)
            .transpose()
            .map_err(|_| bad())?
            .unwrap_or_default();
        if !value.valid() {
            return Err(invalid(
                StatusCode::BAD_REQUEST,
                "适用起点须为 YYYY-MM-DD，最少有效选题行数须在 1–40",
            ));
        }
        serde_json::to_string(&value)
    } else if task == crate::intake_closeout::TASK {
        let value: crate::intake_closeout::Config = input
            .map(serde_json::from_value)
            .transpose()
            .map_err(|_| bad())?
            .unwrap_or_default();
        if !value.valid() {
            return Err(invalid(
                StatusCode::BAD_REQUEST,
                "适用起点须为 YYYY-MM-DD，通道名非空且不超过 64 字",
            ));
        }
        serde_json::to_string(&value)
    } else if task == FOLLOW {
        let keep_pacing=input.as_ref().is_some_and(|raw|raw.get("action_pacing").is_none());
        let mut value: Follow = input
            .map(serde_json::from_value)
            .transpose()
            .map_err(|_| bad())?
            .unwrap_or_default();
        if keep_pacing {
            value.action_pacing=follow(&c).map_err(anyhow::Error::from)?.1.action_pacing;
        }
        if !value.valid() {
            return Err(invalid(StatusCode::BAD_REQUEST,
                "关注日额度须在 1–300，小时额度须在 1–12 且不超过日额度；分组人数须在 1–12，等待须在 1–86400 秒，所有范围上下限须有序"));
        }
        serde_json::to_string(&value)
    } else if task == W1_LOSS {
        let value: W1Loss = input
            .map(serde_json::from_value)
            .transpose()
            .map_err(|_| bad())?
            .unwrap_or_default();
        if !value.valid() {
            return Err(invalid(
                StatusCode::BAD_REQUEST,
                "W1 损耗裁定参数无效：min_read_permille 900–1000，max_external_stop_permille 0–100，transport_max_attempts 1–4，transport_retry_interval_ms 0–5000",
            ));
        }
        serde_json::to_string(&value)
    } else if task == crate::shop_price_sentinel::TASK {
        let value: crate::shop_price_sentinel::Parameters = input
            .map(serde_json::from_value)
            .transpose()
            .map_err(|_| bad())?
            .unwrap_or_default();
        if !value.valid() {
            return Err(invalid(
                StatusCode::BAD_REQUEST,
                "商城行情哨兵参数无效：base_url 须为 HTTPS 域名或测试回环，interval_minutes 15–1440，min_delta_cents 1–100000，主力关键词 1–10 个且非空唯一",
            ));
        }
        serde_json::to_string(&value)
    } else {
        let value: ForumW2 = input
            .map(serde_json::from_value)
            .transpose()
            .map_err(|_| bad())?
            .unwrap_or_default();
        if !value.valid() {
            return Err(bad());
        }
        serde_json::to_string(&value)
    }
    .map_err(anyhow::Error::from)?;

    let tx = c
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(anyhow::Error::from)?;
    let prev = current(&tx, &task).map_err(anyhow::Error::from)?.map(|v| v.0).unwrap_or(0);
    if version != prev {
        return Err(invalid(
            StatusCode::CONFLICT,
            "运行参数已更新，请刷新后再保存",
        ));
    }
    tx.execute(
        "INSERT INTO task_parameter_versions VALUES (?1,?2,?3,?4,?5,?6)",
        params![
            task,
            prev + 1,
            chrono::Utc::now().to_rfc3339(),
            actor,
            reason,
            body
        ],
    )
    .map_err(anyhow::Error::from)?;
    tx.commit().map_err(anyhow::Error::from)?;
    Ok(Json(show(&c, &task)?))
}

#[cfg(test)]
mod manual_gap_tests {
    use super::*;

    // 验收规格：新增 manual_gap_min/max_seconds 走 task_parameter_versions
    // 版本行；旧版本行（无这两个字段）必须能读出且与历史硬编码同值。
    #[test]
    fn legacy_version_rows_without_manual_gap_still_decode() {
        let body = serde_json::to_string(&json!({
            "daily_limit":300,"rolling_hour_limit":20,
            "empty_discovery_min_seconds":55,"empty_discovery_max_seconds":90,
        }))
        .unwrap();
        let follow: Follow = serde_json::from_str(&body).unwrap();
        assert_eq!(follow.manual_gap_min_seconds, 120, "缺省必须与历史硬编码一致");
        assert_eq!(follow.manual_gap_max_seconds, 270, "缺省必须与历史硬编码一致");
        assert!(follow.valid());
    }

    #[test]
    fn defaults_match_legacy_hardcoded_gap() {
        let follow = Follow::default();
        assert_eq!(follow.manual_gap_min_seconds, 120);
        assert_eq!(follow.manual_gap_max_seconds, 270);
        assert!(follow.valid());
    }

    #[test]
    fn configured_gap_roundtrips_and_validates() {
        let mut follow = Follow::default();
        follow.manual_gap_min_seconds = 90;
        follow.manual_gap_max_seconds = 300;
        assert!(follow.valid());
        let body = serde_json::to_string(&follow).unwrap();
        let back: Follow = serde_json::from_str(&body).unwrap();
        assert_eq!(back.manual_gap_min_seconds, 90);
        assert_eq!(back.manual_gap_max_seconds, 300);
    }

    #[test]
    fn inverted_or_zero_gap_rejected() {
        let mut follow = Follow::default();
        follow.manual_gap_min_seconds = 300;
        follow.manual_gap_max_seconds = 100;
        assert!(!follow.valid(), "下限大于上限必须拒绝");
        let mut zero = Follow::default();
        zero.manual_gap_min_seconds = 0;
        assert!(!zero.valid(), "零下限必须拒绝");
    }

    #[test]
    fn ranges_advertise_manual_gap() {
        let ranges = Follow::ranges();
        assert_eq!(ranges["manual_gap_min_seconds"], json!([1, 86_400]));
        assert_eq!(ranges["manual_gap_max_seconds"], json!([1, 86_400]));
    }

    // Issue #192：新增增长注入/原帖扫描超时必须是可配置参数；旧版本行
    // 缺字段时回落与修复基线一致的默认值，非法值不得进入版本行。
    #[test]
    fn growth_timeout_defaults_decode_for_legacy_rows_and_validate() {
        let body = serde_json::to_string(&json!({
            "daily_limit":300,"rolling_hour_limit":20,
            "empty_discovery_min_seconds":55,"empty_discovery_max_seconds":90,
        }))
        .unwrap();
        let follow: Follow = serde_json::from_str(&body).unwrap();
        assert_eq!(follow.growth_injection_timeout_seconds, 20);
        assert_eq!(follow.growth_thread_scan_timeout_seconds, 75);
        assert!(follow.valid());

        let mut configured = Follow::default();
        configured.growth_injection_timeout_seconds = 12;
        configured.growth_thread_scan_timeout_seconds = 100;
        assert!(configured.valid());

        let mut bad = Follow::default();
        bad.growth_injection_timeout_seconds = 4;
        assert!(!bad.valid());
        bad = Follow::default();
        bad.growth_thread_scan_timeout_seconds = 241;
        assert!(!bad.valid());

        let ranges = Follow::ranges();
        assert_eq!(ranges["growth_injection_timeout_seconds"], json!([5, 120]));
        assert_eq!(ranges["growth_thread_scan_timeout_seconds"], json!([30, 240]));
    }
}

#[cfg(test)]
mod w1_loss_tests {
    use super::*;

    #[test]
    fn w1_loss_defaults_are_conservative_and_loadable_without_saved_versions() {
        let c = Connection::open_in_memory().unwrap();
        schema(&c).unwrap();
        let (version, policy) = w1_loss(&c).unwrap();
        assert_eq!(version, 0);
        assert!(policy.enabled, "默认开启：12-28 类 6/171 外部停点不该长期钉死整班完成判定");
        assert_eq!(policy.min_read_permille, 950);
        assert_eq!(policy.max_external_stop_permille, 50);
        assert_eq!(policy.transport_max_attempts, 3);
        assert_eq!(policy.transport_retry_interval_ms, 1500);
        assert!(policy.valid());
        assert!(known(W1_LOSS).is_ok());
        let shown = show(&c, W1_LOSS).unwrap();
        assert_eq!(shown["task"], json!(W1_LOSS));
        assert_eq!(shown["latest"]["parameters"]["min_read_permille"], json!(950));
    }

    #[test]
    fn w1_loss_rejects_out_of_range_or_unknown_values() {
        let mut bad = W1Loss::default();
        bad.min_read_permille = 899;
        assert!(!bad.valid(), "读覆盖下限不得低于 90%");
        bad = W1Loss::default();
        bad.min_read_permille = 1001;
        assert!(!bad.valid());
        bad = W1Loss::default();
        bad.max_external_stop_permille = 101;
        assert!(!bad.valid());
        bad = W1Loss::default();
        bad.transport_max_attempts = 0;
        assert!(!bad.valid(), "至少尝试一次");
        bad = W1Loss::default();
        bad.transport_max_attempts = 5;
        assert!(!bad.valid(), "传输重试最多 4 次尝试");
        bad = W1Loss::default();
        bad.transport_retry_interval_ms = 5001;
        assert!(!bad.valid(), "重试间隔上限 5 秒");
        assert!(serde_json::from_value::<W1Loss>(json!({
            "enabled":true,"min_read_permille":950,"max_external_stop_permille":50,
            "transport_max_attempts":3,"transport_retry_interval_ms":1500,"extra":1
        })).is_err(), "未知字段必须拒绝");
    }

    #[test]
    fn w1_loss_saved_version_roundtrips_and_rejects_corrupt_rows() {
        let c = Connection::open_in_memory().unwrap();
        schema(&c).unwrap();
        let custom = W1Loss { enabled: false, min_read_permille: 980, max_external_stop_permille: 20,
            transport_max_attempts: 2, transport_retry_interval_ms: 250 };
        c.execute("INSERT INTO task_parameter_versions VALUES(?1,1,?2,?3,?4,?5)",
            params![W1_LOSS, "2026-12-29T00:00:00+08:00", "测试", "测试参数保存", serde_json::to_string(&custom).unwrap()]).unwrap();
        let (version, loaded) = w1_loss(&c).unwrap();
        assert_eq!(version, 1);
        assert!(!loaded.enabled);
        assert_eq!(loaded.min_read_permille, 980);
        assert_eq!(loaded.max_external_stop_permille, 20);
        assert_eq!(loaded.transport_max_attempts, 2);
        assert_eq!(loaded.transport_retry_interval_ms, 250);
        c.execute("INSERT INTO task_parameter_versions VALUES(?1,2,?2,?3,?4,?5)",
            params![W1_LOSS, "2026-12-29T00:01:00+08:00", "测试", "坏参数", json!({"enabled":true,"min_read_permille":100,"max_external_stop_permille":50,"transport_max_attempts":3,"transport_retry_interval_ms":1500}).to_string()]).unwrap();
        assert!(w1_loss(&c).is_err(), "已保存的越界参数必须报错，不得静默放宽");
    }
}
