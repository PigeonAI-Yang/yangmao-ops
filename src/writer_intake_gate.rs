// 写手取料硬闸：每日创作清单未落定（无非撤题选题行）时，/api/days/:date 的 candidates
// 一律返回空集合并带原因码。来源是 12-06 生产事故——清单 10:10 才落定，写手 9:30
// 抢跑写出被毙选题的稿整篇作废；站长定性为流程漏洞，要求从代码焊死不靠纪律。
// 闸只拦「取料开工」这一个入口语义：counts 保持真实计数，facts/收件箱/排期/
// 复盘等其他 day 文档部分不受影响，采集入台与清单填单本身也不经过这里。

use anyhow::Result;
use chrono::{DateTime, FixedOffset, Utc};
use rusqlite::{Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

pub(crate) const TASK: &str = "writer_intake_gate";

fn default_applies_from() -> String {
    // 清单机制上线首日；更早的历史日没有清单是常态，不能因此阻断跨日复用取料。
    "2026-12-06".to_owned()
}
fn default_min_active_items() -> i64 {
    1
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Config {
    // 闸开关，默认开。关闭只应是站长或统筹明确的临时放行，必须带操作留痕。
    #[serde(default = "yes")]
    pub enabled: bool,
    // 适用起点业务日：该日及之后的「今天/未来」才受闸约束，更早日子视为历史档案。
    #[serde(default = "default_applies_from")]
    pub applies_from: String,
    // 清单落定判据：非撤题选题行至少这么多行才算有清单。
    #[serde(default = "default_min_active_items")]
    pub min_active_items: i64,
}

fn yes() -> bool {
    true
}

impl Default for Config {
    fn default() -> Self {
        Self {
            enabled: true,
            applies_from: default_applies_from(),
            min_active_items: default_min_active_items(),
        }
    }
}

impl Config {
    pub(crate) fn valid(&self) -> bool {
        chrono::NaiveDate::parse_from_str(&self.applies_from, "%Y-%m-%d").is_ok()
            && (1..=40).contains(&self.min_active_items)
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
                "已保存的写手取料闸参数无效",
            )),
        ))
    }
}

pub(crate) fn config(c: &Connection) -> rusqlite::Result<(i64, Config)> {
    // 参数版本表缺失说明配置机制从未初始化，按默认配置处理而不是报错——
    // 闸的默认值就是「开闸生效」，退化方向与 fail-closed 一致。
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
        rusqlite::Error::FromSqlConversionFailure(
            4,
            rusqlite::types::Type::Text,
            Box::new(error),
        )
    })?;
    parsed.validate()?;
    Ok((version, parsed))
}

// 北京业务日。与 workbench 划日口径一致：UTC+8 自然日。
pub(crate) fn beijing_today(now: DateTime<Utc>) -> String {
    now.with_timezone(&FixedOffset::east_opt(8 * 3600).unwrap())
        .format("%Y-%m-%d")
        .to_string()
}

fn active_items(c: &Connection, day: &str) -> rusqlite::Result<Option<i64>> {
    // plan_items 表本身不存在意味着清单功能未初始化（等价于没有清单），不算故障。
    let exists: bool = c
        .query_row(
            "SELECT count(*) FROM sqlite_master WHERE type='table' AND name='plan_items'",
            [],
            |r| r.get::<_, i64>(0),
        )?
        > 0;
    if !exists {
        return Ok(None);
    }
    // 撤题语义在版本快照与最新事件两处：任一成立即视为撤题行，与 creative_plan::read 一致。
    c.query_row(
        "SELECT count(*) FROM plan_items p
         JOIN plan_item_versions v ON v.plan_item_id=p.plan_item_id AND v.version=p.current_version
         WHERE p.business_day=?1
           AND v.event<>'withdraw'
           AND json_extract(v.snapshot,'$.withdrawn') IS NOT TRUE",
        [day],
        |r| r.get(0),
    )
    .map(Some)
}

// 指定文体行的非撤题计数，供「清单行存在」类 precheck（如日报班）使用。
// 与 active_items 同口径：表不存在返回 None（视为没有该类行）。
pub(crate) fn active_items_in_format(
    c: &Connection,
    day: &str,
    format: &str,
) -> rusqlite::Result<Option<i64>> {
    let exists: bool = c
        .query_row(
            "SELECT count(*) FROM sqlite_master WHERE type='table' AND name='plan_items'",
            [],
            |r| r.get::<_, i64>(0),
        )?
        > 0;
    if !exists {
        return Ok(None);
    }
    c.query_row(
        "SELECT count(*) FROM plan_items p
         JOIN plan_item_versions v ON v.plan_item_id=p.plan_item_id AND v.version=p.current_version
         WHERE p.business_day=?1
           AND json_extract(v.snapshot,'$.format')=?2
           AND v.event<>'withdraw'
           AND json_extract(v.snapshot,'$.withdrawn') IS NOT TRUE",
        rusqlite::params![day, format],
        |r| r.get(0),
    )
    .map(Some)
}

pub(crate) struct Verdict {
    pub blocked: bool,
    pub detail: Value,
}

// 判闸。只拦当天及未来：历史日不拦（清单机制上线前的日子本来就没有清单，
// 跨日复用旧料是正常写作路径）；applies_from 之前的任何日子不拦。
pub(crate) fn evaluate(
    c: &Connection,
    day: &str,
    today: &str,
) -> Result<Verdict> {
    let (version, cfg) = config(c)?;
    let mut detail = json!({
        "gate": "writer_intake_gate",
        "gate_version": version,
        "enabled": cfg.enabled,
        "applies_from": cfg.applies_from,
        "min_active_items": cfg.min_active_items,
    });
    let open = |detail: &mut Value, scope: &str| {
        detail["blocked"] = json!(false);
        detail["scope"] = json!(scope);
    };
    if !cfg.enabled {
        open(&mut detail, "disabled");
        return Ok(Verdict { blocked: false, detail });
    }
    if day < cfg.applies_from.as_str() {
        open(&mut detail, "before_applies_from");
        return Ok(Verdict { blocked: false, detail });
    }
    if day < today {
        open(&mut detail, "historical");
        return Ok(Verdict { blocked: false, detail });
    }
    // 配置或清单读取失败时按关闸处理（fail-closed）：宁可误拦取料，不能静默放行
    // 让事故重演；失败原因如实进 detail 供诊断。
    match active_items(c, day) {
        Ok(Some(count)) => {
            detail["active_items"] = json!(count);
            if count >= cfg.min_active_items {
                open(&mut detail, "plan_settled");
                return Ok(Verdict { blocked: false, detail });
            }
            detail["blocked"] = json!(true);
            detail["reason_code"] = json!("plan_missing");
            detail["reason"] = json!("当日创作清单未落定：没有可用的非撤题选题行");
            detail["scope"] = json!("blocked");
            Ok(Verdict { blocked: true, detail })
        }
        Ok(None) => {
            detail["active_items"] = json!(0);
            detail["blocked"] = json!(true);
            detail["reason_code"] = json!("plan_missing");
            detail["reason"] = json!("当日创作清单未落定：清单功能未初始化或没有任何选题行");
            detail["scope"] = json!("blocked");
            Ok(Verdict { blocked: true, detail })
        }
        Err(error) => {
            detail["blocked"] = json!(true);
            detail["reason_code"] = json!("gate_read_failed");
            detail["reason"] = json!(format!("取料闸读取清单失败，按关闸处理：{error}"));
            detail["scope"] = json!("blocked");
            eprintln!("写手取料闸读取失败，按关闸处理：{error}");
            Ok(Verdict { blocked: true, detail })
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn fixture() -> Connection {
        let c = Connection::open_in_memory().unwrap();
        c.execute_batch(
            "CREATE TABLE task_parameter_versions(
              task TEXT NOT NULL, version INTEGER NOT NULL, saved_at TEXT NOT NULL,
              actor TEXT NOT NULL, reason TEXT NOT NULL, body TEXT NOT NULL,
              PRIMARY KEY(task,version));
            CREATE TABLE plan_items(plan_item_id TEXT PRIMARY KEY, business_day TEXT NOT NULL,
              current_version INTEGER NOT NULL, created_at TEXT NOT NULL);
            CREATE TABLE plan_item_versions(plan_item_id TEXT NOT NULL, version INTEGER NOT NULL,
              snapshot TEXT NOT NULL, actor TEXT NOT NULL, changed_at TEXT NOT NULL,
              event TEXT NOT NULL, PRIMARY KEY(plan_item_id,version));",
        )
        .unwrap();
        c
    }

    fn item(c: &Connection, day: &str, id: &str, event: &str, withdrawn: bool) {
        c.execute(
            "INSERT INTO plan_items VALUES(?1,?2,1,'2026-12-06T00:00:00Z')",
            rusqlite::params![id, day],
        )
        .unwrap();
        let snap = serde_json::json!({"topic":"x","materials":[],"withdrawn":withdrawn}).to_string();
        c.execute(
            "INSERT INTO plan_item_versions VALUES(?1,1,?2,'哈基米','2026-12-06T00:00:00Z',?3)",
            rusqlite::params![id, snap, event],
        )
        .unwrap();
    }

    #[test]
    fn blocks_today_without_plan() {
        let c = fixture();
        let v = evaluate(&c, "2026-12-07", "2026-12-07").unwrap();
        assert!(v.blocked);
        assert_eq!(v.detail["reason_code"], "plan_missing");
    }

    #[test]
    fn blocks_day_when_all_items_withdrawn() {
        let c = fixture();
        item(&c, "2026-12-07", "pi-1", "withdraw", true);
        item(&c, "2026-12-07", "pi-2", "withdraw", false);
        // pi-2 事件是 withdraw 即使快照 withdrawn=false 也算撤题（与 read 口径一致）
        let v = evaluate(&c, "2026-12-07", "2026-12-07").unwrap();
        assert!(v.blocked);
    }

    #[test]
    fn opens_today_with_active_item() {
        let c = fixture();
        item(&c, "2026-12-07", "pi-1", "create", false);
        item(&c, "2026-12-07", "pi-2", "withdraw", true);
        let v = evaluate(&c, "2026-12-07", "2026-12-07").unwrap();
        assert!(!v.blocked);
        assert_eq!(v.detail["scope"], "plan_settled");
    }

    #[test]
    fn historical_days_are_open_even_without_plan() {
        let c = fixture();
        let v = evaluate(&c, "2026-12-06", "2026-12-07").unwrap();
        assert!(!v.blocked);
        assert_eq!(v.detail["scope"], "historical");
    }

    #[test]
    fn before_applies_from_is_open() {
        let c = fixture();
        let v = evaluate(&c, "2026-12-05", "2026-12-05").unwrap();
        assert!(!v.blocked);
        assert_eq!(v.detail["scope"], "before_applies_from");
    }

    #[test]
    fn future_days_are_blocked_until_filled() {
        let c = fixture();
        let v = evaluate(&c, "2026-12-08", "2026-12-07").unwrap();
        assert!(v.blocked);
    }

    #[test]
    fn disabled_config_opens_the_gate() {
        let c = fixture();
        c.execute(
            "INSERT INTO task_parameter_versions VALUES(?1,1,'2026-12-06T00:00:00Z','CEO','临时放行',?2)",
            rusqlite::params![
                TASK,
                serde_json::json!({"enabled":false,"applies_from":"2026-12-06","min_active_items":1}).to_string()
            ],
        )
        .unwrap();
        let v = evaluate(&c, "2026-12-07", "2026-12-07").unwrap();
        assert!(!v.blocked);
        assert_eq!(v.detail["scope"], "disabled");
        assert_eq!(v.detail["gate_version"], 1);
    }

    #[test]
    fn missing_plan_items_table_counts_as_no_plan() {
        let c = Connection::open_in_memory().unwrap();
        let v = evaluate(&c, "2026-12-07", "2026-12-07").unwrap();
        assert!(v.blocked);
    }

    #[test]
    fn beijing_date_uses_plus_eight() {
        // UTC 2026-12-06 17:00 = 北京 2026-12-07 01:00
        let now = DateTime::parse_from_rfc3339("2026-12-06T17:00:00Z")
            .unwrap()
            .with_timezone(&Utc);
        assert_eq!(beijing_today(now), "2026-12-07");
        let before = DateTime::parse_from_rfc3339("2026-12-06T15:59:59Z")
            .unwrap()
            .with_timezone(&Utc);
        assert_eq!(beijing_today(before), "2026-12-06");
    }

    #[test]
    fn invalid_config_is_rejected() {
        assert!(!Config {
            enabled: true,
            applies_from: "not-a-date".into(),
            min_active_items: 1,
        }
        .valid());
        assert!(Config::default().valid());
    }

    #[test]
    fn serde_defaults_fill_missing_keys() {
        let cfg: Config = serde_json::from_str("{}").unwrap();
        assert!(cfg.enabled);
        assert_eq!(cfg.applies_from, "2026-12-06");
        assert_eq!(cfg.min_active_items, 1);
    }
}
