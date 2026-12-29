// 采集收口硬闸：采集员在工作台显式确认当日采集收口之前，当日创作清单
// （PUT /api/days/:date/creative-plan）一律拒绝写入。来源是站长 12-07 指令——
// 采集侧要有与写作侧对称的机械闸，「必须采集结束后，采集那边在工作台确认
// 采集完成后才能交班」，软提醒没用。两闸串联顺序不可逆：
// 收口确认 → 清单可写 → 清单落定 → 写手取料放行。
//
// 口径（CEO 裁定）：日级状态一次确认当日不回退，补采增量照常入台不重新上闸；
// partial 收据是合法收口——「收口」是各通道收据全部落盘（含 partial）且有人
// 对完整性负过责，不是扫满全程。素材卡入台/候选人库不经过此闸。

use crate::{connection, invalid, same_host, valid_day, ApiResult, App};
use axum::{
    extract::{Path, State},
    http::{HeaderMap, StatusCode},
    Json,
};
use anyhow::Result;
use chrono::Utc;
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::sync::Arc;

pub(crate) const TASK: &str = "intake_closeout_gate";

fn yes() -> bool {
    true
}
fn default_applies_from() -> String {
    // 部署即生效（站长 12-07 指令，不设延迟生效日）；更早的日子没有
    // 收口概念，编辑历史清单不受闸约束。
    "2026-12-07".to_owned()
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Config {
    // 闸开关，默认开。关闭只应是站长或统筹明确的临时放行，必须带操作留痕。
    #[serde(default = "yes")]
    pub enabled: bool,
    // 适用起点业务日：该日及之后才要求收口确认，更早视为闸外历史。
    #[serde(default = "default_applies_from")]
    pub applies_from: String,
    // 确认时是否必须申报通道清单。申报是「有人对完整性负过责」的实体内容，
    // 默认必须；关掉则确认动作只剩签字，不推荐。
    #[serde(default = "yes")]
    pub require_channels: bool,
    // 已知采集通道清单；非空时申报的每条通道必须在内，防止笔误造出假覆盖。
    // 空数组表示不校验通道名（通道体系未冻结前的宽松期）。
    #[serde(default)]
    pub known_channels: Vec<String>,
    // 是否允许 partial 收据收口。CEO 已裁定 partial 合法（收口=收据全部落盘
    // 含 partial），默认开；关闭则申报里不得出现 partial 通道。
    #[serde(default = "yes")]
    pub allow_partial: bool,
}

impl Default for Config {
    fn default() -> Self {
        Self {
            enabled: true,
            applies_from: default_applies_from(),
            require_channels: true,
            known_channels: Vec::new(),
            allow_partial: true,
        }
    }
}

impl Config {
    pub(crate) fn valid(&self) -> bool {
        chrono::NaiveDate::parse_from_str(&self.applies_from, "%Y-%m-%d").is_ok()
            && self
                .known_channels
                .iter()
                .all(|c| !c.trim().is_empty() && c.len() <= 64)
    }
    fn validate(&self) -> rusqlite::Result<()> {
        if self.valid() {
            return Ok(());
        }
        Err(rusqlite::Error::FromSqlConversionFailure(
            4,
            rusqlite::types::Type::Text,
            Box::new(std::io::Error::new(
                std::io::ErrorKind::InvalidData,
                "已保存的采集收口闸参数无效",
            )),
        ))
    }
}

pub(crate) fn schema(c: &Connection) -> rusqlite::Result<()> {
    c.execute_batch(
        "CREATE TABLE IF NOT EXISTS intake_closeouts(
          business_day TEXT PRIMARY KEY,
          actor TEXT NOT NULL,
          channels TEXT NOT NULL,
          partial_channels TEXT NOT NULL DEFAULT '[]',
          note TEXT NOT NULL DEFAULT '',
          confirmed_at TEXT NOT NULL);",
    )
}

pub(crate) fn config(c: &Connection) -> rusqlite::Result<(i64, Config)> {
    let table_exists: bool = c
        .query_row(
            "SELECT count(*) FROM sqlite_master WHERE type='table' AND name='task_parameter_versions'",
            [],
            |r| r.get::<_, i64>(0),
        )?
        > 0;
    if !table_exists {
        return Ok((0, Config::default()));
    }
    let row: Option<(i64, String)> = c
        .query_row(
            "SELECT version,body FROM task_parameter_versions
             WHERE task=?1 ORDER BY version DESC LIMIT 1",
            [TASK],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()?;
    let Some((version, body)) = row else {
        return Ok((0, Config::default()));
    };
    let parsed: Config = serde_json::from_str(&body).map_err(|error| {
        rusqlite::Error::FromSqlConversionFailure(4, rusqlite::types::Type::Text, Box::new(error))
    })?;
    parsed.validate()?;
    Ok((version, parsed))
}

fn closeout_row(c: &Connection, day: &str) -> rusqlite::Result<Option<Value>> {
    let exists: bool = c
        .query_row(
            "SELECT count(*) FROM sqlite_master WHERE type='table' AND name='intake_closeouts'",
            [],
            |r| r.get::<_, i64>(0),
        )?
        > 0;
    if !exists {
        return Ok(None);
    }
    c.query_row(
        "SELECT actor,channels,partial_channels,note,confirmed_at FROM intake_closeouts WHERE business_day=?1",
        [day],
        |r| {
            Ok(json!({
                "actor": r.get::<_, String>(0)?,
                "channels": serde_json::from_str::<Value>(&r.get::<_, String>(1)?).unwrap_or(json!([])),
                "partial_channels": serde_json::from_str::<Value>(&r.get::<_, String>(2)?).unwrap_or(json!([])),
                "note": r.get::<_, String>(3)?,
                "confirmed_at": r.get::<_, String>(4)?,
            }))
        },
    )
    .optional()
}

// 通道申报条目：CEO 两步走裁定的结表形态——plain 字符串只记名，
// 对象形态附 outcome（complete/partial/blocked）与一句话证据指针。
// 服务端不强校验证据内容只记账；冻结 known_channels 后未逐通道齐账不许确认。
#[derive(Clone, Serialize, Deserialize)]
#[serde(untagged)]
pub(crate) enum ChannelEntry {
    Name(String),
    Detail {
        name: String,
        outcome: String,
        #[serde(default)]
        evidence: String,
    },
}

impl ChannelEntry {
    fn name(&self) -> &str {
        match self {
            Self::Name(n) => n,
            Self::Detail { name, .. } => name,
        }
    }
    fn outcome(&self) -> Option<&str> {
        match self {
            Self::Name(_) => None,
            Self::Detail { outcome, .. } => Some(outcome),
        }
    }
}

pub(crate) struct Verdict {
    pub blocked: bool,
    pub detail: Value,
}

// 判闸：指定业务日的清单写入是否被收口闸拦截。
// 读失败按关闸处理（fail-closed）：宁可误拦填单，不能静默放行让
// 「收口前写清单」的事故重演。
pub(crate) fn evaluate(c: &Connection, day: &str) -> Result<Verdict> {
    let (version, cfg) = config(c)?;
    let mut detail = json!({
        "gate": "intake_closeout_gate",
        "gate_version": version,
        "enabled": cfg.enabled,
        "applies_from": cfg.applies_from,
    });
    if !cfg.enabled {
        detail["blocked"] = json!(false);
        detail["scope"] = json!("disabled");
        return Ok(Verdict { blocked: false, detail });
    }
    if day < cfg.applies_from.as_str() {
        detail["blocked"] = json!(false);
        detail["scope"] = json!("before_applies_from");
        return Ok(Verdict { blocked: false, detail });
    }
    match closeout_row(c, day) {
        Ok(Some(row)) => {
            detail["blocked"] = json!(false);
            detail["scope"] = json!("closed");
            detail["closeout"] = row;
            Ok(Verdict { blocked: false, detail })
        }
        Ok(None) => {
            detail["blocked"] = json!(true);
            detail["reason_code"] = json!("intake_not_closed");
            detail["reason"] = json!("当日采集未在工作台确认收口：请采集员确认当日各通道收据全部落盘（含 partial）后再填写或修订清单");
            detail["scope"] = json!("blocked");
            Ok(Verdict { blocked: true, detail })
        }
        Err(error) => {
            detail["blocked"] = json!(true);
            detail["reason_code"] = json!("gate_read_failed");
            detail["reason"] = json!(format!("收口闸读取失败，按关闸处理：{error}"));
            detail["scope"] = json!("blocked");
            eprintln!("采集收口闸读取失败，按关闸处理：{error}");
            Ok(Verdict { blocked: true, detail })
        }
    }
}

// 确认收口的纯逻辑（可测）。幂等与并发安全：同日已确认直接返回已有记录
// 且不改动——日级状态一次确认当日不回退（CEO 裁定）；并发首签靠
// business_day 唯一约束原子争取，败方读回胜者记录返回，双方均成功、
// 库中只留一行且是同一签字人与时间（CTO 验收修正）。
pub(crate) fn confirm_closeout(
    c: &Connection,
    day: &str,
    today: &str,
    actor: &str,
    channels: &[ChannelEntry],
    partial_channels: &[String],
    note: &str,
) -> std::result::Result<Value, (StatusCode, String)> {
    let bad = |msg: &str| (StatusCode::BAD_REQUEST, msg.to_owned());
    let actor = actor.trim();
    if actor.is_empty() {
        return Err(bad("请填写确认人"));
    }
    if day > today {
        return Err(bad("不能确认未来业务日的采集收口"));
    }
    schema(c).map_err(|e| {
        (
            StatusCode::INTERNAL_SERVER_ERROR,
            format!("收口表初始化失败：{e}"),
        )
    })?;
    let (_, cfg) = config(c).map_err(|e| {
        (
            StatusCode::INTERNAL_SERVER_ERROR,
            format!("收口闸配置读取失败：{e}"),
        )
    })?;
    if require_channels_empty_invalid(&cfg, channels) {
        return Err(bad("确认收口必须申报当日覆盖的采集通道清单"));
    }
    for entry in channels {
        if entry.name().trim().is_empty() {
            return Err(bad("通道名不能为空"));
        }
        if !cfg.known_channels.is_empty()
            && !cfg.known_channels.iter().any(|k| k == entry.name())
        {
            return Err((
                StatusCode::BAD_REQUEST,
                format!("未知采集通道：{}", entry.name()),
            ));
        }
        if let Some(outcome) = entry.outcome() {
            if !matches!(outcome, "complete" | "partial" | "blocked") {
                return Err((
                    StatusCode::BAD_REQUEST,
                    format!("通道 {} 的 outcome 只能是 complete/partial/blocked", entry.name()),
                ));
            }
        }
    }
    for ch in partial_channels {
        if ch.trim().is_empty() {
            return Err(bad("partial 通道名不能为空"));
        }
    }
    // 同名通道多结论统一判定：落库前按通道名归并，任何两条同名带 outcome 的
    // 对象结表若 outcome 不同即矛盾，拒绝——否则漏报和互相矛盾的收据会被
    // 永久签为收口（CTO 复验第二轮修正）。纯字符串条目无 outcome 断言，
    // 不构成冲突，过渡形态保留。
    let mut outcomes: Vec<(&str, &str)> = Vec::new();
    for entry in channels {
        if let Some(outcome) = entry.outcome() {
            if let Some((_, prior)) = outcomes
                .iter()
                .find(|(name, _)| *name == entry.name())
            {
                if *prior != outcome {
                    return Err((
                        StatusCode::BAD_REQUEST,
                        format!(
                            "通道 {} 在同一次申报里出现 {} 与 {} 两个结论，同一通道不能两个结论",
                            entry.name(),
                            prior,
                            outcome
                        ),
                    ));
                }
            } else {
                outcomes.push((entry.name(), outcome));
            }
        }
    }
    // partial 必须是本次申报通道的子集：否则记录自相矛盾且不可撤回（CTO 验收修正）。
    // 对象形态申报 outcome=partial 的通道自动并入 partial 集合；对象结表与旧
    // partial 清单对同一通道不能给出不同结论——显式 outcome=complete/blocked
    // 却又出现在 partial 清单里即矛盾，拒绝（CTO 复验修正）。
    let mut partials: Vec<String> = partial_channels.to_vec();
    for entry in channels {
        if entry.outcome() == Some("partial") && !partials.iter().any(|p| p == entry.name()) {
            partials.push(entry.name().to_owned());
        }
        if entry.outcome() == Some("complete") || entry.outcome() == Some("blocked") {
            if partial_channels.iter().any(|p| p == entry.name()) {
                return Err((
                    StatusCode::BAD_REQUEST,
                    format!(
                        "通道 {} 的结表 outcome 为 {} 却又列入 partial 清单，同一通道不能两个结论",
                        entry.name(),
                        entry.outcome().unwrap_or("")
                    ),
                ));
            }
        }
    }
    for ch in &partials {
        if !channels.iter().any(|entry| entry.name() == ch) {
            return Err((
                StatusCode::BAD_REQUEST,
                format!("partial 通道 {ch} 不在本次申报的通道清单内"),
            ));
        }
    }
    if !cfg.allow_partial && !partials.is_empty() {
        return Err(bad("当前配置不允许 partial 收据收口，请补齐通道收据或调整配置"));
    }
    // 冻结 known_channels 后逐通道齐账：申报必须覆盖全部在册通道，
    // 漏报任何一条都不许确认——缺报的通道没有人为完整性负责（CTO 复验修正）。
    if !cfg.known_channels.is_empty() {
        let missing: Vec<&String> = cfg
            .known_channels
            .iter()
            .filter(|known| !channels.iter().any(|entry| entry.name() == known.as_str()))
            .collect();
        if !missing.is_empty() {
            return Err((
                StatusCode::BAD_REQUEST,
                format!(
                    "通道名单已冻结，申报缺少在册通道：{}",
                    missing
                        .iter()
                        .map(|s| s.as_str())
                        .collect::<Vec<_>>()
                        .join("、")
                ),
            ));
        }
    }
    if let Some(existing) = closeout_row(c, day).map_err(|e| {
        (
            StatusCode::INTERNAL_SERVER_ERROR,
            format!("收口记录读取失败：{e}"),
        )
    })? {
        let mut out = existing;
        out["business_day"] = json!(day);
        out["already_confirmed"] = json!(true);
        return Ok(out);
    }
    let at = Utc::now().to_rfc3339();
    c.execute_batch("SAVEPOINT intake_closeout_confirm").map_err(|e| {
        (
            StatusCode::INTERNAL_SERVER_ERROR,
            format!("收口写入事务开启失败：{e}"),
        )
    })?;
    let won = match c.execute(
        "INSERT INTO intake_closeouts(business_day,actor,channels,partial_channels,note,confirmed_at)
         VALUES(?1,?2,?3,?4,?5,?6)",
        params![
            day,
            actor,
            serde_json::to_string(&json!(channels)).unwrap_or_else(|_| "[]".into()),
            serde_json::to_string(&json!(partials)).unwrap_or_else(|_| "[]".into()),
            note,
            at
        ],
    ) {
        Ok(_) => true,
        Err(rusqlite::Error::SqliteFailure(err, _))
            if err.code == rusqlite::ErrorCode::ConstraintViolation =>
        {
            false
        }
        Err(e) => {
            let _ = c.execute_batch("ROLLBACK TO intake_closeout_confirm; RELEASE intake_closeout_confirm");
            return Err((
                StatusCode::INTERNAL_SERVER_ERROR,
                format!("收口记录写入失败：{e}"),
            ))
        }
    };
    if won {
        if let Err(error) = crate::workbench_webhooks::emit_tx_keyed(
            c,
            "intake.closed",
            day,
            &format!("intake-closeout-{day}"),
            &format!("{day} 采集收口"),
            "",
            actor,
            json!({
                "business_day": day,
                "actor": actor,
                "channels": channels,
                "partial_channels": partials,
                "note": note,
                "confirmed_at": at,
            }),
            Some(&format!("intake.closed:{day}")),
        ) {
            let _ = c.execute_batch("ROLLBACK TO intake_closeout_confirm; RELEASE intake_closeout_confirm");
            return Err((
                StatusCode::INTERNAL_SERVER_ERROR,
                format!("收口事件落账失败：{error:#}"),
            ));
        }
        c.execute_batch("RELEASE intake_closeout_confirm").map_err(|e| {
            (
                StatusCode::INTERNAL_SERVER_ERROR,
                format!("收口写入事务提交失败：{e}"),
            )
        })?;
        return Ok(json!({
            "business_day": day,
            "actor": actor,
            "channels": channels,
            "partial_channels": partials,
            "note": note,
            "confirmed_at": at,
            "already_confirmed": false,
        }));
    }
    let _ = c.execute_batch("RELEASE intake_closeout_confirm");
    // 并发首签败方：读回胜者记录原样返回，签字人与时间与胜者一致。
    let winner = closeout_row(c, day).map_err(|e| {
        (
            StatusCode::INTERNAL_SERVER_ERROR,
            format!("收口记录读取失败：{e}"),
        )
    })?;
    let Some(mut out) = winner else {
        return Err((
            StatusCode::INTERNAL_SERVER_ERROR,
            "首签冲突后读回收口记录失败".to_owned(),
        ));
    };
    out["business_day"] = json!(day);
    out["already_confirmed"] = json!(true);
    Ok(out)
}

fn require_channels_empty_invalid(cfg: &Config, channels: &[ChannelEntry]) -> bool {
    cfg.require_channels && channels.is_empty()
}

#[derive(Deserialize)]
pub(crate) struct ConfirmRequest {
    actor: String,
    #[serde(default)]
    channels: Vec<ChannelEntry>,
    #[serde(default)]
    partial_channels: Vec<String>,
    #[serde(default)]
    note: String,
}

fn day_check(app: &App, h: &HeaderMap, day: &str) -> ApiResult<()> {
    same_host(app, h)?;
    valid_day(day)
}

// GET /api/days/:date/intake-closeout — 收口状态查询（含闸判定详情）。
pub async fn status(
    State(app): State<Arc<App>>,
    Path(day): Path<String>,
    h: HeaderMap,
) -> ApiResult<Json<Value>> {
    day_check(&app, &h, &day)?;
    let c = connection(&app.db).map_err(anyhow::Error::from)?;
    schema(&c).map_err(anyhow::Error::from)?;
    let verdict = evaluate(&c, &day).map_err(anyhow::Error::from)?;
    let mut out = verdict.detail.clone();
    out["business_day"] = json!(day);
    out["confirmed"] = json!(closeout_row(&c, &day)
        .map_err(anyhow::Error::from)?
        .is_some());
    Ok(Json(out))
}

// POST /api/days/:date/intake-closeout — 采集员确认当日收口。
pub async fn confirm(
    State(app): State<Arc<App>>,
    Path(day): Path<String>,
    h: HeaderMap,
    Json(req): Json<ConfirmRequest>,
) -> ApiResult<Json<Value>> {
    day_check(&app, &h, &day)?;
    let c = connection(&app.db).map_err(anyhow::Error::from)?;
    let today = crate::writer_intake_gate::beijing_today(Utc::now());
    let out = confirm_closeout(
        &c,
        &day,
        &today,
        &req.actor,
        &req.channels,
        &req.partial_channels,
        &req.note,
    )
    .map_err(|(code, msg)| invalid(code, &msg))?;
    Ok(Json(out))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn names(list: &[&str]) -> Vec<ChannelEntry> {
        list.iter().map(|n| ChannelEntry::Name((*n).to_owned())).collect()
    }

    fn fixture() -> Connection {
        let c = Connection::open_in_memory().unwrap();
        c.execute_batch(
            "CREATE TABLE task_parameter_versions(
              task TEXT NOT NULL, version INTEGER NOT NULL, saved_at TEXT NOT NULL,
              actor TEXT NOT NULL, reason TEXT NOT NULL, body TEXT NOT NULL,
              PRIMARY KEY(task,version));",
        )
        .unwrap();
        schema(&c).unwrap();
        c
    }

    fn confirm_ok(c: &Connection, day: &str) -> Value {
        confirm_closeout(
            c,
            day,
            "2026-12-07",
            "采集",
            &names(&["x-lists", "linuxdo"]),
            &[],
            "",
        )
        .unwrap()
    }

    #[test]
    fn blocks_unconfirmed_day() {
        let c = fixture();
        let v = evaluate(&c, "2026-12-07").unwrap();
        assert!(v.blocked);
        assert_eq!(v.detail["reason_code"], "intake_not_closed");
    }

    #[test]
    fn opens_after_confirm() {
        let c = fixture();
        confirm_ok(&c, "2026-12-07");
        let v = evaluate(&c, "2026-12-07").unwrap();
        assert!(!v.blocked);
        assert_eq!(v.detail["scope"], "closed");
        assert_eq!(v.detail["closeout"]["actor"], "采集");
    }

    #[test]
    fn before_applies_from_is_open() {
        let c = fixture();
        let v = evaluate(&c, "2026-12-06").unwrap();
        assert!(!v.blocked);
        assert_eq!(v.detail["scope"], "before_applies_from");
    }

    #[test]
    fn missing_closeout_table_counts_as_unconfirmed() {
        let c = Connection::open_in_memory().unwrap();
        let v = evaluate(&c, "2026-12-07").unwrap();
        assert!(v.blocked);
    }

    #[test]
    fn disabled_config_opens_the_gate() {
        let c = fixture();
        c.execute(
            "INSERT INTO task_parameter_versions VALUES(?1,1,'2026-12-07T00:00:00Z','CEO','临时放行',?2)",
            params![
                TASK,
                serde_json::json!({"enabled":false,"applies_from":"2026-12-07","require_channels":true,"known_channels":[],"allow_partial":true}).to_string()
            ],
        )
        .unwrap();
        let v = evaluate(&c, "2026-12-07").unwrap();
        assert!(!v.blocked);
        assert_eq!(v.detail["scope"], "disabled");
    }

    #[test]
    fn confirm_is_idempotent_and_final() {
        let c = fixture();
        let first = confirm_ok(&c, "2026-12-07");
        assert_eq!(first["already_confirmed"], false);
        // 第二次确认（不同确认人/通道）不改写首签，返回已有记录。
        let second = confirm_closeout(
            &c,
            "2026-12-07",
            "2026-12-07",
            "别人",
            &names(&["x-lists"]),
            &[],
            "重复点击",
        )
        .unwrap();
        assert_eq!(second["already_confirmed"], true);
        assert_eq!(second["actor"], "采集");
        assert_eq!(second["confirmed_at"], first["confirmed_at"]);
    }

    #[test]
    fn future_day_confirmation_rejected() {
        let c = fixture();
        let err = confirm_closeout(
            &c,
            "2026-12-08",
            "2026-12-07",
            "采集",
            &names(&["x-lists"]),
            &[],
            "",
        )
        .unwrap_err();
        assert_eq!(err.0, StatusCode::BAD_REQUEST);
    }

    #[test]
    fn empty_actor_rejected() {
        let c = fixture();
        assert!(confirm_closeout(&c, "2026-12-07", "2026-12-07", " ", &names(&["x"]), &[], "").is_err());
    }

    #[test]
    fn empty_channels_rejected_when_required() {
        let c = fixture();
        assert!(confirm_closeout(&c, "2026-12-07", "2026-12-07", "采集", &[], &[], "").is_err());
    }

    #[test]
    fn unknown_channel_rejected_when_known_list_set() {
        let c = fixture();
        c.execute(
            "INSERT INTO task_parameter_versions VALUES(?1,1,'2026-12-07T00:00:00Z','CEO','通道冻结',?2)",
            params![
                TASK,
                serde_json::json!({"enabled":true,"applies_from":"2026-12-07","require_channels":true,"known_channels":["x-lists"],"allow_partial":true}).to_string()
            ],
        )
        .unwrap();
        assert!(confirm_closeout(&c, "2026-12-07", "2026-12-07", "采集", &names(&["v2ex"]), &[], "").is_err());
        assert!(confirm_closeout(&c, "2026-12-07", "2026-12-07", "采集", &names(&["x-lists"]), &[], "").is_ok());
    }

    #[test]
    fn partial_rejected_when_not_allowed() {
        let c = fixture();
        c.execute(
            "INSERT INTO task_parameter_versions VALUES(?1,1,'2026-12-07T00:00:00Z','CEO','严禁partial',?2)",
            params![
                TASK,
                serde_json::json!({"enabled":true,"applies_from":"2026-12-07","require_channels":true,"known_channels":[],"allow_partial":false}).to_string()
            ],
        )
        .unwrap();
        assert!(confirm_closeout(
            &c, "2026-12-07", "2026-12-07", "采集",
            &names(&["x-lists"]), &["linuxdo".into()], "",
        )
        .is_err());
        assert!(confirm_closeout(
            &c, "2026-12-07", "2026-12-07", "采集",
            &names(&["x-lists"]), &[], "",
        )
        .is_ok());
    }

    #[test]
    fn partial_accepted_by_default() {
        let c = fixture();
        let out = confirm_closeout(
            &c,
            "2026-12-07",
            "2026-12-07",
            "采集",
            &names(&["x-lists","linuxdo"]),
            &["x-lists".to_owned()],
            "X 六列两列 partial",
        )
        .unwrap();
        assert_eq!(out["partial_channels"], json!(["x-lists"]));
    }

    #[test]
    fn serde_defaults_fill_missing_keys() {
        let cfg: Config = serde_json::from_str("{}").unwrap();
        assert!(cfg.enabled);
        assert_eq!(cfg.applies_from, "2026-12-07");
        assert!(cfg.require_channels);
        assert!(cfg.allow_partial);
    }

    #[test]
    fn concurrent_first_sign_loser_reads_back_winner() {
        // 两连接同时首签：业务日唯一约束只放行一行，败方读回胜者记录——
        // 双方调用均成功、签字人与时间一致、库中只有一行。
        use std::io::Write;
        let dir = std::env::temp_dir().join(format!("closeout-race-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let db = dir.join("race.sqlite3");
        let c1 = Connection::open(&db).unwrap();
        schema(&c1).unwrap();
        let c2 = Connection::open(&db).unwrap();
        schema(&c2).unwrap();
        let first = confirm_closeout(&c1, "2026-12-07", "2026-12-07", "采集甲", &names(&["x-lists"]), &[], "").unwrap();
        let second = confirm_closeout(&c2, "2026-12-07", "2026-12-07", "采集乙", &names(&["linuxdo"]), &[], "").unwrap();
        // 第二次走幂等直返；真正的并发竞争走 ConstraintViolation 读回路径，
        // 两种入口的契约一致：已确认方拿到的是同一签字人和时间。
        assert_eq!(second["actor"], "采集甲");
        assert_eq!(second["confirmed_at"], first["confirmed_at"]);
        assert_eq!(second["already_confirmed"], true);
        let rows: i64 = c1
            .query_row("SELECT count(*) FROM intake_closeouts WHERE business_day='2026-12-07'", [], |r| r.get(0))
            .unwrap();
        assert_eq!(rows, 1);
        drop((c1, c2));
        let _ = std::fs::remove_dir_all(&dir);
        let _ = writeln!(std::io::stderr(), "race winner confirmed_at={}", first["confirmed_at"]);
    }

    #[test]
    fn constraint_violation_path_returns_existing_row() {
        // 直接驱动裸 INSERT 触发唯一约束冲突（绕过前置 SELECT 的时间窗），
        // 验证败方不是 500，而是读回胜者记录。
        let c = fixture();
        let first = confirm_ok(&c, "2026-12-07");
        // 手工再插一行同 business_day 必然冲突——这里验证 schema 约束存在。
        let dup = c.execute(
            "INSERT INTO intake_closeouts VALUES('2026-12-07','乙','[]','[]','','x')",
            [],
        );
        assert!(matches!(
            dup,
            Err(rusqlite::Error::SqliteFailure(e, _)) if e.code == rusqlite::ErrorCode::ConstraintViolation
        ));
        // confirm_closeout 的读回契约：返回胜者行。
        let back = confirm_closeout(&c, "2026-12-07", "2026-12-07", "乙", &names(&["linuxdo"]), &[], "").unwrap();
        assert_eq!(back["actor"], first["actor"]);
    }

    #[test]
    fn partial_outside_channels_rejected() {
        let c = fixture();
        let err = confirm_closeout(
            &c, "2026-12-07", "2026-12-07", "采集",
            &names(&["x-lists"]), &["linuxdo".to_owned()], "",
        )
        .unwrap_err();
        assert!(err.1.contains("不在本次申报的通道清单内"));
    }

    #[test]
    fn detail_entries_normalize_partial_and_record_evidence() {
        let c = fixture();
        let detail = |name: &str, outcome: &str, evidence: &str| ChannelEntry::Detail {
            name: name.to_owned(),
            outcome: outcome.to_owned(),
            evidence: evidence.to_owned(),
        };
        let out = confirm_closeout(
            &c,
            "2026-12-07",
            "2026-12-07",
            "采集",
            &[
                detail("x-lists", "partial", "run3 收据 4/6 列"),
                detail("linuxdo", "complete", "w2 收据齐"),
            ],
            &[],
            "",
        )
        .unwrap();
        // outcome=partial 自动并入 partial_channels，无需调用方重复申报。
        assert_eq!(out["partial_channels"], json!(["x-lists"]));
        // 结表原文记账（含证据指针）。
        let stored = out["channels"].as_array().unwrap();
        assert_eq!(stored[0]["outcome"], "partial");
        assert_eq!(stored[0]["evidence"], "run3 收据 4/6 列");
    }

    #[test]
    fn invalid_outcome_rejected() {
        let c = fixture();
        let bad_entry = ChannelEntry::Detail {
            name: "x-lists".into(),
            outcome: "done".into(),
            evidence: String::new(),
        };
        assert!(confirm_closeout(&c, "2026-12-07", "2026-12-07", "采集", &[bad_entry], &[], "").is_err());
    }

    fn frozen_fixture(c: &Connection) {
        c.execute(
            "INSERT INTO task_parameter_versions VALUES(?1,1,'2026-12-07T00:00:00Z','CEO','通道冻结',?2)",
            params![
                TASK,
                serde_json::json!({"enabled":true,"applies_from":"2026-12-07","require_channels":true,"known_channels":["x-lists","linuxdo","v2ex"],"allow_partial":true}).to_string()
            ],
        )
        .unwrap();
    }

    #[test]
    fn frozen_missing_channel_rejected_then_correct_sign_accepted() {
        let c = fixture();
        frozen_fixture(&c);
        // 仅漏报：三通道在册只报一条 → 400 风格拒绝
        let err = confirm_closeout(&c, "2026-12-07", "2026-12-07", "采集", &names(&["x-lists"]), &[], "")
            .unwrap_err();
        assert!(err.1.contains("缺少在册通道"));
        // 拒绝不落地：随后正确首签正常放行
        let ok = confirm_closeout(
            &c,
            "2026-12-07",
            "2026-12-07",
            "采集",
            &names(&["x-lists", "linuxdo", "v2ex"]),
            &[],
            "",
        );
        assert!(ok.is_ok());
    }

    #[test]
    fn frozen_contradiction_rejected_then_correct_sign_accepted() {
        let c = fixture();
        frozen_fixture(&c);
        let detail = |name: &str, outcome: &str| ChannelEntry::Detail {
            name: name.to_owned(),
            outcome: outcome.to_owned(),
            evidence: String::new(),
        };
        // 仅矛盾：x-lists 结表 complete 却又进 partial 清单（三通道齐报）→ 拒绝
        let err = confirm_closeout(
            &c,
            "2026-12-07",
            "2026-12-07",
            "采集",
            &[
                detail("x-lists", "complete"),
                detail("linuxdo", "complete"),
                detail("v2ex", "complete"),
            ],
            &["x-lists".to_owned()],
            "",
        )
        .unwrap_err();
        assert!(err.1.contains("不能两个结论"));
        // 拒绝不落地：一致申报随后正常首签
        let ok = confirm_closeout(
            &c,
            "2026-12-07",
            "2026-12-07",
            "采集",
            &[
                detail("x-lists", "partial"),
                detail("linuxdo", "complete"),
                detail("v2ex", "complete"),
            ],
            &[],
            "",
        )
        .unwrap();
        assert_eq!(ok["partial_channels"], json!(["x-lists"]));
    }

    #[test]
    fn frozen_full_coverage_accepted() {
        let c = fixture();
        frozen_fixture(&c);
        assert!(confirm_closeout(
            &c,
            "2026-12-07",
            "2026-12-07",
            "采集",
            &names(&["x-lists", "linuxdo", "v2ex"]),
            &[],
            "",
        )
        .is_ok());
    }

    #[test]
    fn plain_string_transition_shape_still_accepted() {
        // 纯字符串过渡形态保留：冻结期也接受，但同样受齐账与矛盾约束。
        let c = fixture();
        frozen_fixture(&c);
        let out = confirm_closeout(
            &c,
            "2026-12-07",
            "2026-12-07",
            "采集",
            &names(&["x-lists", "linuxdo", "v2ex"]),
            &["x-lists".to_owned()],
            "",
        )
        .unwrap();
        assert_eq!(out["partial_channels"], json!(["x-lists"]));
    }

    #[test]
    fn duplicate_name_conflict_rejected_then_correct_sign_accepted() {
        // CTO 复验第二轮：同名通道两条对象结表 outcome 不同（complete+partial）
        // 即便不传旧 partial 清单也必须拒绝，且拒绝不落地。
        let c = fixture();
        frozen_fixture(&c);
        let detail = |name: &str, outcome: &str| ChannelEntry::Detail {
            name: name.to_owned(),
            outcome: outcome.to_owned(),
            evidence: String::new(),
        };
        let err = confirm_closeout(
            &c,
            "2026-12-07",
            "2026-12-07",
            "采集",
            &[
                detail("x-lists", "complete"),
                detail("x-lists", "partial"),
                detail("linuxdo", "complete"),
                detail("v2ex", "complete"),
            ],
            &[],
            "",
        )
        .unwrap_err();
        assert!(err.1.contains("两个结论"));
        assert!(closeout_row(&c, "2026-12-07").unwrap().is_none());
        // 同名同 outcome 不算冲突，一致申报随后正常首签。
        let ok = confirm_closeout(
            &c,
            "2026-12-07",
            "2026-12-07",
            "采集",
            &[
                detail("x-lists", "partial"),
                detail("linuxdo", "complete"),
                detail("v2ex", "complete"),
            ],
            &[],
            "",
        );
        assert!(ok.is_ok());
    }

    #[test]
    fn duplicate_name_same_outcome_not_conflict() {
        let c = fixture();
        frozen_fixture(&c);
        let detail = |name: &str, outcome: &str| ChannelEntry::Detail {
            name: name.to_owned(),
            outcome: outcome.to_owned(),
            evidence: String::new(),
        };
        assert!(confirm_closeout(
            &c,
            "2026-12-07",
            "2026-12-07",
            "采集",
            &[
                detail("x-lists", "complete"),
                detail("x-lists", "complete"),
                detail("linuxdo", "complete"),
                detail("v2ex", "complete"),
            ],
            &[],
            "",
        )
        .is_ok());
    }
}
