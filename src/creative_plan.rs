// 每日创作清单：哈基米按模板填单、产线自动闭环的编排台账。
// 清单只负责选题与编排历史——已填单、已成稿、已签发、已排期、已发布
// 和效果状态全部由底层业务对象（drafts/审核/交接/排期/回踩）实时推导，
// 本模块不保存任何执行状态，也不接受客户端写状态。
use crate::{connection, invalid, same_host, valid_day, ApiResult, App};
use axum::{
    extract::{Path, Query, State},
    http::{HeaderMap, StatusCode},
    Json,
};
use chrono::Utc;
use rusqlite::{params, OptionalExtension, Transaction, TransactionBehavior};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::sync::Arc;

pub fn schema(c: &rusqlite::Connection) -> anyhow::Result<()> {
    c.execute_batch(
        "CREATE TABLE IF NOT EXISTS plan_items(
          plan_item_id TEXT PRIMARY KEY,business_day TEXT NOT NULL,request_key TEXT NOT NULL,
          created_at TEXT NOT NULL,created_by TEXT NOT NULL,current_version INTEGER NOT NULL DEFAULT 1,
          UNIQUE(business_day,request_key));
        CREATE TABLE IF NOT EXISTS plan_item_versions(
          plan_item_id TEXT NOT NULL,version INTEGER NOT NULL,event TEXT NOT NULL,snapshot TEXT NOT NULL,
          actor TEXT NOT NULL,reason TEXT NOT NULL,changed_at TEXT NOT NULL,
          PRIMARY KEY(plan_item_id,version),
          FOREIGN KEY(plan_item_id) REFERENCES plan_items(plan_item_id));
        CREATE TABLE IF NOT EXISTS plan_item_links(
          plan_item_id TEXT NOT NULL,plan_item_version INTEGER NOT NULL,business_day TEXT NOT NULL,
          fact TEXT NOT NULL,channel TEXT NOT NULL,revision INTEGER NOT NULL DEFAULT 0,
          linked_at TEXT NOT NULL,
          PRIMARY KEY(plan_item_id,plan_item_version,fact,channel,revision),
          FOREIGN KEY(plan_item_id,plan_item_version) REFERENCES plan_item_versions(plan_item_id,version));
        CREATE TABLE IF NOT EXISTS plan_day_quotas(
          business_day TEXT PRIMARY KEY,quotas TEXT NOT NULL,actor TEXT NOT NULL,updated_at TEXT NOT NULL);
        CREATE INDEX IF NOT EXISTS plan_items_day ON plan_items(business_day);
        CREATE INDEX IF NOT EXISTS plan_links_draft ON plan_item_links(business_day,fact,channel,revision);",
    )?;
    Ok(())
}

fn check(app: &App, h: &HeaderMap, day: &str) -> ApiResult<()> {
    same_host(app, h)?;
    valid_day(day)
}
fn conflict(msg: &str) -> crate::ApiError {
    invalid(StatusCode::CONFLICT, msg)
}

// 载体（发布平台）与稿件渠道的对应。载体是自由文本，只有能明确识别
// 出平台时才校验——识别不出的不拦，避免把合法写法挡在流程外；识别出
// 平台而渠道不匹配则一定是错绑，必须拦。
fn carrier_matches(carrier: &str, channel: &str) -> bool {
    let c = carrier.trim();
    if c.is_empty() {
        return true;
    }
    let xish = c.contains('X') || c.contains('x') || c.contains("推特");
    let social_cardish = c.contains("小红书") || c.contains("抖音") || c.eq_ignore_ascii_case("social_card");
    let webish = c.contains("网站") || c.contains("公众号") || c.contains("web");
    if social_cardish {
        channel == crate::social_cards::CHANNEL
    } else if xish {
        matches!(channel, "x" | "x_article" | crate::x_thread::CHANNEL)
    } else if webish {
        channel == "web"
    } else {
        true
    }
}

#[derive(Debug, Deserialize, Serialize, Clone)]
pub struct Item {
    pub request_key: String,
    #[serde(default)]
    pub priority: String,
    #[serde(default)]
    pub format: String,
    #[serde(default)]
    pub section: String,
    pub title: String,
    #[serde(default)]
    pub direction: String,
    #[serde(default)]
    pub materials: Vec<String>,
    #[serde(default)]
    pub carrier: String,
    pub gate: Option<String>,
    #[serde(default)]
    pub withdrawn: bool,
    #[serde(default)]
    pub superseded_by: Option<String>,
}

#[derive(Deserialize)]
pub struct Request {
    actor: String,
    base_versions: Option<Value>,
    #[serde(default)]
    quotas: Value,
    items: Vec<Item>,
    reason: Option<String>,
}

fn item_ok(x: &Item) -> ApiResult<()> {
    // 结构性校验只保留 request_key——长度上限等字段级约束全部由
    // validate_contract 按冻结 schema 执行（与返回给前端的元数据同一常量），
    // 不再维护第二套会漂移的数字。
    if x.request_key.trim().is_empty()
        || x.request_key.len() > 120
        || !x.request_key
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
    {
        return Err(invalid(StatusCode::BAD_REQUEST, "清单行 request_key 无效"));
    }
    Ok(())
}

// —— 字段类型契约（field_schema） ——
// 与前端工作台清单页共享同一份形状（CTO 12-07 冻结，UI 侧 FALLBACK_SCHEMA
// 逐字同值）：GET 顶层携带 field_schema，前端拿到后停用本地回退表。
// version 用于将来 schema 演进的双写/迁移协调；version 1 枚举集合即冻结表。
// 枚举值是数据模型，不做运行时任务参数——改枚举等于改数据契约，必须走
// 代码评审（与 UI 侧冻结裁决一致），因此集中在此常量而不进 ops 参数表。
const SCHEMA_VERSION: i64 = 1;
const PRIORITY_VALUES: [&str; 4] = ["P0", "P1", "P2", "-"];
const FORMAT_VALUES: [&str; 3] = ["短帖", "日报", "长文"];
const SECTION_VALUES: [&str; 3] = ["X", "日报", "网站"];
// 冻结契约的长度/条数上限。元数据与写入校验共用同一组常量，
// 改数字只改这里（CTO 12-07 裁定：direction 元数据与校验必须同源）。
const TITLE_MAX_LEN: usize = 200;
const DIRECTION_MAX_LEN: usize = 2000;
const MATERIALS_MAX_ITEMS: usize = 20;
const GATE_MAX_LEN: usize = 500;

fn enum_options(values: &[&str]) -> Value {
    Value::Array(
        values
            .iter()
            .map(|v| json!({"value": v, "label": v}))
            .collect(),
    )
}

// 服务端返回的 field_schema。布局键的 width_weight/min_width_px/mobile_span
// 与前端 LAYOUT_DEFAULTS 同名同值回填（前端注释写明服务端落地后同名回填）。
pub(crate) fn field_schema() -> Value {
    let layout = |ww: f64, mw: i64, ms: i64| json!({"width_weight": ww, "min_width_px": mw, "mobile_span": ms});
    json!({
        "version": SCHEMA_VERSION,
        "fields": [
            {"key":"priority","type":"enum","editable":true,"required":true,
             "options":enum_options(&PRIORITY_VALUES),"layout":layout(4.2,34,1)},
            {"key":"format","type":"enum","editable":true,"required":true,
             "options":enum_options(&FORMAT_VALUES),"layout":layout(4.8,40,1)},
            {"key":"section","type":"enum","editable":true,"required":true,
             "options":enum_options(&SECTION_VALUES),"layout":layout(3.2,28,1)},
            {"key":"carrier","type":"enum","editable":true,"required":true,
             "options":enum_options(&SECTION_VALUES),"layout":layout(3.2,28,1)},
            {"key":"title","type":"text","editable":true,"required":true,
             "max_length":TITLE_MAX_LEN,"layout":layout(17.0,110,2)},
            {"key":"direction","type":"text","editable":true,"required":false,
             "max_length":DIRECTION_MAX_LEN,"layout":layout(16.0,110,2)},
            {"key":"materials","type":"materials","editable":true,"required":false,
             "max_items":MATERIALS_MAX_ITEMS,"pattern":"^[CP]-\\d{8}-\\d{2,3}$","layout":layout(3.5,56,2)},
            {"key":"gate","type":"text","editable":true,"required":false,
             "max_length":GATE_MAX_LEN,"layout":layout(1.0,76,2)},
        ]
    })
}

// 枚举写入校验（站长口径的对偶：闸门拦流程，契约拦脏值）。
// 规则（CTO 验收口径"旧值兼容"）：
//  - 新值在枚举集合内：放行；
//  - 新值不在集合内、但与该行当前版本的存量值逐字相同：放行——存量历史
//    值（如实测 format=日报口播、carrier=视频 各一行）不因此锁死，其他
//    字段仍可编辑保存，UI 侧按 invalid 原样展示；
//  - 其余一律 400 拒绝：新行不得写入非法枚举，编辑也不得把合法值改成
//    非法值或引入新的非法值。
fn enum_check(field: &str, new: &str, legacy: Option<&str>) -> ApiResult<()> {
    let allowed: &[&str] = match field {
        "priority" => &PRIORITY_VALUES,
        "format" => &FORMAT_VALUES,
        "section" | "carrier" => &SECTION_VALUES,
        _ => return Ok(()),
    };
    if allowed.iter().any(|v| *v == new) {
        return Ok(());
    }
    if legacy == Some(new) {
        return Ok(());
    }
    Err(invalid(
        StatusCode::BAD_REQUEST,
        &format!(
            "enum_invalid:{}不在枚举集合内（{}={}）",
            field, field, new
        ),
    ))
}

// ASCII 卡号形状 ^[CP]-\d{8}-\d{2,3}$ 的手写等价校验（不引 regex 依赖）：
// C/P 开头 + 连字符 + 8 位数字 + 连字符 + 2~3 位数字，总长 13~14。
fn card_key_shape(s: &str) -> bool {
    let b = s.as_bytes();
    if b.len() != 13 && b.len() != 14 {
        return false;
    }
    if !(b[0] == b'C' || b[0] == b'P') || b[1] != b'-' || b[10] != b'-' {
        return false;
    }
    b[2..10].iter().all(|c| c.is_ascii_digit()) && b[11..].iter().all(|c| c.is_ascii_digit())
}

// 冻结契约写入校验（CTO 12-07 裁定：写入校验与公布元数据同一份）。
// 祖父豁免通则：存量行某字段当前版本的值与提交值逐字相同（materials 为
// 数组逐项相同）时，该字段不做契约校验——存量历史值不重写、不锁死其他
// 字段的编辑；一旦该字段被改动（含新行），新值必须满足全部契约。
fn validate_enums(x: &Item, legacy_snap: Option<&Value>) -> ApiResult<()> {
    for field in ["priority", "format", "section", "carrier"] {
        let new = match field {
            "priority" => x.priority.as_str(),
            "format" => x.format.as_str(),
            "section" => x.section.as_str(),
            _ => x.carrier.as_str(),
        };
        let legacy = legacy_snap.and_then(|s| s[field].as_str());
        enum_check(field, new, legacy)?;
    }
    // title：required + max 200。空标题只在存量同值时豁免。
    let legacy_title = legacy_snap.and_then(|s| s["title"].as_str());
    if legacy_title != Some(x.title.as_str()) {
        if x.title.trim().is_empty() {
            return Err(invalid(StatusCode::BAD_REQUEST, "title_required:标题不能为空"));
        }
        if x.title.chars().count() > TITLE_MAX_LEN {
            return Err(invalid(
                StatusCode::BAD_REQUEST,
                &format!("title_too_long:标题超过{}字", TITLE_MAX_LEN),
            ));
        }
    }
    // direction：max 2000（与元数据同一常量）。
    let legacy_direction = legacy_snap.and_then(|s| s["direction"].as_str());
    if legacy_direction != Some(x.direction.as_str())
        && x.direction.chars().count() > DIRECTION_MAX_LEN
    {
        return Err(invalid(
            StatusCode::BAD_REQUEST,
            &format!("direction_too_long:内容方向超过{}字", DIRECTION_MAX_LEN),
        ));
    }
    // materials：最多 20 项，逐项满足卡号形状。数组与存量逐项相同时豁免。
    let legacy_materials: Option<Vec<String>> = legacy_snap.and_then(|s| {
        s["materials"].as_array().map(|arr| {
            arr.iter()
                .filter_map(|v| v.as_str().map(str::to_owned))
                .collect()
        })
    });
    let materials_unchanged = legacy_materials.as_deref() == Some(x.materials.as_slice());
    if !materials_unchanged {
        if x.materials.len() > MATERIALS_MAX_ITEMS {
            return Err(invalid(
                StatusCode::BAD_REQUEST,
                &format!("materials_too_many:素材卡超过{}项", MATERIALS_MAX_ITEMS),
            ));
        }
        if let Some(bad) = x.materials.iter().find(|m| !card_key_shape(m)) {
            return Err(invalid(
                StatusCode::BAD_REQUEST,
                &format!("material_shape:素材卡编号不符合形状（{}）", bad),
            ));
        }
    }
    // gate：max 500。
    let gate = x.gate.as_deref().unwrap_or("");
    let legacy_gate = legacy_snap.and_then(|s| s["gate"].as_str()).unwrap_or("");
    if legacy_gate != gate && gate.chars().count() > GATE_MAX_LEN {
        return Err(invalid(
            StatusCode::BAD_REQUEST,
            &format!("gate_too_long:核验门禁超过{}字", GATE_MAX_LEN),
        ));
    }
    Ok(())
}

fn snapshot(x: &Item) -> Value {
    json!({
        "request_key": x.request_key, "priority": x.priority, "format": x.format,
        "section": x.section, "title": x.title, "direction": x.direction,
        "materials": x.materials, "carrier": x.carrier, "gate": x.gate,
        "withdrawn": x.withdrawn, "superseded_by": x.superseded_by,
    })
}

fn new_id(tx: &Transaction<'_>) -> anyhow::Result<String> {
    Ok(tx.query_row("SELECT lower(hex(randomblob(16)))", [], |r| r.get(0))?)
}

// 稿件与清单行的绑定校验，save_draft/mint 在写入的事务里调用。
// 规则：清单行必须存在于同一业务日、未撤题；客户端给出的版本必须是
// 清单行的当前版本（版本过期即 409，写手须重读清单）；载体能识别平台时
// 渠道必须匹配。首次绑定后，这张稿（day,fact,channel 三元组）终身只认
// 第一次的清单行——改绑不是普通保存能做的事，语义变成另一篇须用
// supersede 开新行。
pub(crate) fn checked_plan_snapshot(
    tx: &Transaction<'_>,
    day: &str,
    plan_id: &str,
    plan_ver: i64,
    channel: &str,
) -> ApiResult<Value> {
    let row: Option<(i64, bool, String)> = tx
        .query_row(
            "SELECT p.current_version,(SELECT v.event='withdraw' FROM plan_item_versions v
               WHERE v.plan_item_id=p.plan_item_id AND v.version=p.current_version),
               (SELECT v.snapshot FROM plan_item_versions v
               WHERE v.plan_item_id=p.plan_item_id AND v.version=p.current_version)
             FROM plan_items p WHERE p.plan_item_id=?1 AND p.business_day=?2",
            params![plan_id, day],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )
        .optional()
        .map_err(anyhow::Error::from)?;
    let Some((current, withdrawn, snapshot)) = row else {
        return Err(invalid(StatusCode::NOT_FOUND, "清单行不存在"));
    };
    if withdrawn {
        return Err(conflict("清单行已撤题，不能绑定"));
    }
    if plan_ver != current {
        return Err(conflict("清单行版本已更新，请重新读取清单后再保存"));
    }
    let snapshot: Value = serde_json::from_str(&snapshot).map_err(anyhow::Error::from)?;
    let carrier = snapshot["carrier"].as_str().unwrap_or_default();
    if !carrier_matches(carrier, channel) {
        return Err(conflict("清单行的载体与稿件渠道不匹配，不能绑定"));
    }
    Ok(snapshot)
}

pub(crate) fn bind_draft(
    tx: &Transaction<'_>,
    day: &str,
    fact: &str,
    channel: &str,
    rev: i64,
    plan_id: &str,
    plan_ver: i64,
) -> ApiResult<()> {
    checked_plan_snapshot(tx, day, plan_id, plan_ver, channel)?;
    let existing: Option<String> = tx
        .query_row(
            "SELECT plan_item_id FROM plan_item_links
             WHERE business_day=?1 AND fact=?2 AND channel=?3 ORDER BY linked_at LIMIT 1",
            params![day, fact, channel],
            |r| r.get(0),
        )
        .optional()
        .map_err(anyhow::Error::from)?;
    if let Some(bound) = existing {
        if bound != plan_id {
            return Err(conflict(
                "该稿已绑定另一条清单选题；换题须由填单人撤题或另开新行，不能保存改绑",
            ));
        }
    }
    tx.execute(
        "INSERT OR IGNORE INTO plan_item_links(plan_item_id,plan_item_version,business_day,fact,channel,revision,linked_at)
         VALUES(?1,?2,?3,?4,?5,?6,?7)",
        params![plan_id, plan_ver, day, fact, channel, rev, Utc::now().to_rfc3339()],
    )
    .map_err(anyhow::Error::from)?;
    Ok(())
}

// 下游环节（审核、交接、排期）的绑定闸门：稿件必须有清单绑定记录，
// 否则按 CTO 方案「新的保存、审核、交付和排期一律拒绝」处理。
// 只判断有没有绑定——绑定关系本身在写入时已被 bind_draft 校验过。
//
// 推断联接兜底（2026-12-06 CEO 修单 msg_d9d572ca2940 落地）：闸门上线
// 前出生的历史稿永远没有 plan_item_links 行，但它们对应的清单行快照里
// materials 数组精确列着 fact 卡号——这层关联与状态推导层的推断联接
// 同源同语义。闸门只认两种证据：显式绑定行，或某条非撤题清单行的
// materials 精确含该 fact 且该业务日内确有该 fact 的稿件。撤题行不产生
// 豁免——撤题是业务状态，不能靠历史卡号复活排期资格。
pub(crate) fn require_binding(
    c: &rusqlite::Connection,
    day: &str,
    fact: &str,
    channel: &str,
) -> ApiResult<String> {
    let bound: Option<String> = c
        .query_row(
            "SELECT plan_item_id FROM plan_item_links
             WHERE business_day=?1 AND fact=?2 AND channel=?3 ORDER BY linked_at LIMIT 1",
            params![day, fact, channel],
            |r| r.get(0),
        )
        .optional()
        .map_err(anyhow::Error::from)?;
    if let Some(bound) = bound {
        return Ok(bound);
    }
    let inferred: Option<String> = c
        .query_row(
            "SELECT v.plan_item_id FROM plan_item_versions v
             JOIN plan_items i ON i.plan_item_id=v.plan_item_id AND i.current_version=v.version
             WHERE i.business_day=?1
               AND json_extract(v.snapshot,'$.withdrawn') IN (0,'false',0.0)
               AND EXISTS(SELECT 1 FROM json_each(json_extract(v.snapshot,'$.materials')) WHERE value=?2)
               AND EXISTS(SELECT 1 FROM draft_versions d WHERE d.day=?1 AND d.fact=?2 AND d.channel=?3)
             ORDER BY v.plan_item_id LIMIT 1",
            params![day, fact, channel],
            |r| r.get(0),
        )
        .optional()
        .map_err(anyhow::Error::from)?;
    inferred.ok_or_else(|| {
        conflict("plan_item_required：该稿未绑定每日清单选题，须先由写手按清单行保存稿件")
    })
}

// —— 写路径：哈基米填单/改单 ——

pub async fn save(
    State(app): State<Arc<App>>,
    Path(day): Path<String>,
    h: HeaderMap,
    Json(req): Json<Request>,
) -> ApiResult<Json<Value>> {
    check(&app, &h, &day)?;
    if req.actor.trim().is_empty() {
        return Err(invalid(StatusCode::BAD_REQUEST, "请填写填单人"));
    }
    for x in &req.items {
        item_ok(x)?;
    }
    let mut c = connection(&app.db).map_err(anyhow::Error::from)?;
    // 采集收口硬闸（站长 12-07 指令）：当日采集未在工作台确认收口前，
    // 清单一律写不进。fail-closed：闸门读失败同样按拦截处理。
    // 历史日（applies_from 之前）不受约束，收口确认后闸自动解除。
    let verdict = crate::intake_closeout::evaluate(&c, &day).map_err(anyhow::Error::from)?;
    if verdict.blocked {
        let reason = verdict.detail["reason"]
            .as_str()
            .unwrap_or("当日采集未确认收口，清单写入被拦截");
        let code = verdict.detail["reason_code"].as_str().unwrap_or("intake_not_closed");
        return Err(invalid(
            StatusCode::CONFLICT,
            &format!("{code}：{reason}"),
        ));
    }
    let tx = c
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(anyhow::Error::from)?;
    let at = Utc::now().to_rfc3339();
    let mut result = Vec::new();
    for x in &req.items {
        let existing: Option<(String, i64)> = tx
            .query_row(
                "SELECT plan_item_id,current_version FROM plan_items WHERE business_day=?1 AND request_key=?2",
                params![day, x.request_key],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()
            .map_err(anyhow::Error::from)?;
        let (pid, ver, event) = if let Some((pid, current)) = existing {
            // 幂等重试：内容快照与当前版本完全一致的重复提交（例如网络
            // 重试或重复点击创建）直接返回同一行同一版本，不再追加历史——
            // 这是 request_key 的唯一职责。内容不同才按编辑处理并要求基线版本。
            let snap = snapshot(x);
            let current_snap: Option<String> = tx
                .query_row(
                    "SELECT snapshot FROM plan_item_versions WHERE plan_item_id=?1 AND version=?2",
                    params![pid, current],
                    |r| r.get(0),
                )
                .optional()
                .map_err(anyhow::Error::from)?;
            if current_snap.as_deref() == Some(snap.to_string().as_str()) {
                result.push(json!({"plan_item_id":pid,"plan_item_version":current,"request_key":x.request_key,"event":"idempotent_replay"}));
                continue;
            }
            let legacy_snap = current_snap
                .as_deref()
                .and_then(|s| serde_json::from_str::<Value>(s).ok());
            validate_enums(x, legacy_snap.as_ref())?;
            // 编辑必须带基线版本：不知道服务端当前版本的写入一律按
            // 陈旧处理，避免两个填单人互相覆盖编排。
            let base = req
                .base_versions
                .as_ref()
                .and_then(|v| v.get(&x.request_key))
                .and_then(Value::as_i64);
            if base != Some(current) {
                return Err(conflict("清单行版本已更新，请先读取最新版本"));
            }
            let event = if x.withdrawn {
                "withdraw"
            } else if x.superseded_by.is_some() {
                "supersede"
            } else {
                "edit"
            };
            (pid, current + 1, event)
        } else {
            validate_enums(x, None)?;
            let event = if x.withdrawn { "withdraw" } else { "create" };
            (new_id(&tx)?, 1, event)
        };
        let snap = snapshot(x);
        if ver == 1 {
            tx.execute(
                "INSERT INTO plan_items(plan_item_id,business_day,request_key,created_at,created_by,current_version)
                 VALUES(?1,?2,?3,?4,?5,?6)",
                params![pid, day, x.request_key, at, req.actor.trim(), ver],
            )
            .map_err(anyhow::Error::from)?;
        } else {
            tx.execute(
                "UPDATE plan_items SET current_version=?2 WHERE plan_item_id=?1",
                params![pid, ver],
            )
            .map_err(anyhow::Error::from)?;
        }
        tx.execute(
            "INSERT INTO plan_item_versions(plan_item_id,version,event,snapshot,actor,reason,changed_at)
             VALUES(?1,?2,?3,?4,?5,?6,?7)",
            params![
                pid,
                ver,
                event,
                snap.to_string(),
                req.actor.trim(),
                req.reason.clone().unwrap_or_default(),
                at
            ],
        )
        .map_err(anyhow::Error::from)?;
        crate::workbench_webhooks::emit_tx(
            &tx,
            "plan.updated",
            &day,
            &pid,
            &x.title,
            "",
            "哈基米",
            json!({"plan_item_id":pid,"plan_item_version":ver,"request_key":x.request_key,"event":event,"title":x.title}),
        ).map_err(anyhow::Error::from)?;
        result.push(json!({"plan_item_id":pid,"plan_item_version":ver,"request_key":x.request_key,"event":event}));
    }
    if req.quotas.is_object() && !req.quotas.as_object().map(|o| o.is_empty()).unwrap_or(true) {
        tx.execute(
            "INSERT INTO plan_day_quotas(business_day,quotas,actor,updated_at) VALUES(?1,?2,?3,?4)
             ON CONFLICT(business_day) DO UPDATE SET quotas=excluded.quotas,actor=excluded.actor,updated_at=excluded.updated_at",
            params![day, req.quotas.to_string(), req.actor.trim(), at],
        )
        .map_err(anyhow::Error::from)?;
    }
    tx.commit().map_err(anyhow::Error::from)?;
    Ok(Json(json!({"day":day,"items":result})))
}

// —— 只读聚合：状态全部由底层对象实时推导 ——

fn website_publication_summary(
    c: &rusqlite::Connection,
    day: &str,
    fact: &str,
    channel: &str,
) -> anyhow::Result<Option<Value>> {
    let row: Option<(i64, String, String, Option<String>, Option<String>, Option<String>, Option<i64>)> = c
        .query_row(
            "SELECT id,source_kind,status,slug,zh_url,en_url,role_work_id FROM website_publications
             WHERE source_day=?1 AND source_fact=?2 AND source_channel=?3",
            params![day, fact, channel],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?, r.get(5)?, r.get(6)?)),
        )
        .optional()?;
    Ok(row.map(|(id, source_kind, status, slug, zh_url, en_url, role_work_id)| {
        json!({
            "id": id,
            "source_kind": source_kind,
            "status": status,
            "label": match status.as_str() {
                "published" => "官网已双语上线",
                "zh_published" => "待补英文",
                _ => "待同步官网",
            },
            "slug": slug,
            "zh_url": zh_url,
            "en_url": en_url,
            "role_work_id": role_work_id,
        })
    }))
}

fn evidence(object: &str, detail: Value) -> Value {
    json!({"object":object,"detail":detail})
}

// 单条清单行的状态推导。只有稿件/审核/交接/排期/回踩对象的精确联接
// 能推进状态；联不上的一律 unknown 待对账，绝不按标题或时间猜。
fn derive(
    c: &rusqlite::Connection,
    day: &str,
    pid: &str,
    withdrawn: bool,
    materials: &[String],
) -> anyhow::Result<Value> {
    if withdrawn {
        return Ok(json!({"derived_state":"withdrawn","next_role":null,"evidence":[],"schedule":null,"effect":null,"unknown_reason":null}));
    }
    let link: Option<(String, String)> = c
        .query_row(
            "SELECT fact,channel FROM plan_item_links
             WHERE plan_item_id=?1 ORDER BY linked_at DESC LIMIT 1",
            [pid],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()?;
    // 推断联接（2026-12-06 站长修单，CEO 批准 msg_f65564f97730）：
    // 显式绑定缺失时，把快照 materials 数组里的素材卡号当作 fact 候选，
    // 在业务日内精确匹配 draft_versions。命中即视为该选题对应的事实卡，
    // 之后的状态链与显式绑定完全一致。用途有二：一次性覆盖绑定闸门上线
    // 之前出生的历史稿（它们永远没有 plan_item_links），以及此后永久自动
    // 回填，全程只读零写入，天然幂等。已知边界（CEO 明确接受、不扩 scope）：
    // 同一 fact 多个 rev 时一律取最新 rev——若最新 rev 是废稿而旧 rev 才
    // 是真正发出的那条，推导会跟着最新 rev 走而可能错配；错配行可通过
    // evidence 里的 linkage=inferred 标注识别对账。显式绑定永远优先于推断。
    let inferred = if link.is_some() {
        None
    } else {
        let mut hit: Option<(String, String)> = None;
        for material in materials {
            let found: Option<(String,)> = c
                .query_row(
                    "SELECT channel FROM draft_versions
                     WHERE day=?1 AND fact=?2 ORDER BY rev DESC LIMIT 1",
                    params![day, material],
                    |r| Ok((r.get(0)?,)),
                )
                .optional()?;
            if let Some((ch,)) = found {
                hit = Some((material.clone(), ch));
                break;
            }
        }
        hit
    };
    let linkage = if link.is_some() {
        "bound"
    } else if inferred.is_some() {
        "inferred"
    } else {
        "none"
    };
    let link = link.or(inferred);
    let Some((fact, channel)) = link else {
        return Ok(json!({"derived_state":"planned","next_role":"写手","evidence":[],"schedule":null,"effect":null,"unknown_reason":null}));
    };
    // 证据对象名如实区分：显式绑定记 plan_item_links（库里确有该行），
    // 推断联接记 materials_inference（库里没有绑定行，是从快照卡号推的）。
    let mut evidence_list = vec![if linkage == "bound" {
        evidence("plan_item_links", json!({"fact":fact,"channel":channel,"linkage":linkage}))
    } else {
        evidence("materials_inference", json!({"fact":fact,"channel":channel,"linkage":linkage}))
    }];
    let draft: Option<(i64, Option<String>, String)> = c
        .query_row(
            "SELECT v.rev,(SELECT r.decision FROM draft_reviews r WHERE r.day=v.day AND r.fact=v.fact AND r.channel=v.channel AND r.rev=v.rev),v.saved_at
             FROM draft_versions v WHERE v.day=?1 AND v.fact=?2 AND v.channel=?3 ORDER BY v.rev DESC LIMIT 1",
            params![day, fact, channel],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )
        .optional()?;
    let draft_ref = json!({"fact":fact,"channel":channel,"revision":0});
    let Some((rev, decision, saved_at)) = draft else {
        return Ok(json!({"derived_state":"planned","next_role":"写手","evidence":evidence_list,"draft":draft_ref,"schedule":null,"effect":null,"unknown_reason":null}));
    };
    evidence_list.push(evidence(
        "draft_versions",
        json!({"revision":rev,"saved_at":saved_at,"decision":decision}),
    ));
    let mut draft_ref = json!({"fact":fact,"channel":channel,"revision":rev});
    if channel == "x" {
        let layout = crate::layout::Layout::read(c, day, &fact, &channel, rev)?;
        let minimum = crate::manual_x::effective_min_images("x", layout.post_relation(), &layout);
        let count = layout.media_ids().count() as u64;
        draft_ref["image_count"] = count.into();
        draft_ref["media_gap"] = minimum.saturating_sub(count).into();
    }
    let website_sync = if channel == "x_article" {
        website_publication_summary(c, day, &fact, "x_article")?
    } else {
        None
    };
    let base = |state: &str, role: Value, ev: Vec<Value>| {
        let mut row = json!({"derived_state":state,"next_role":role,"evidence":ev,
            "draft":draft_ref,"schedule":null,"effect":null,"unknown_reason":null});
        if let Some(ws) = &website_sync {
            row["website_sync"] = ws.clone();
        }
        row
    };
    if decision.as_deref() == Some("changes_requested") {
        return Ok(base("needs_changes", json!("写手"), evidence_list));
    }
    if decision.as_deref() != Some("approved") {
        return Ok(base("drafting", json!("校对"), evidence_list));
    }
    // 交接：交付包精确到 day/fact/channel/rev，最新一条决定进度。
    let handoff: Option<(String, Option<String>, Option<String>, Option<i64>, Option<String>)> = c
        .query_row(
            "SELECT w.state,p.received_at,p.received_by,pub.id,pub.state FROM role_work_packages p
             JOIN role_work w ON w.id=p.task_id
             LEFT JOIN role_work pub ON pub.day=w.day AND pub.kind IN ('publish','website_publish') AND pub.fact=p.fact
               AND pub.request_key=('writing:' || w.artifact || ':publish')
             WHERE p.day=?1 AND p.fact=?2 AND p.channel=?3 AND p.rev=?4 AND w.kind IN ('short','article','thread','image','web')
               AND (?3<>'x' OR (w.kind='short' AND
                 (w.request_key NOT LIKE 'writing:%' OR w.request_key LIKE 'writing:%:delivery')))
             ORDER BY p.delivered_at DESC LIMIT 1",
            params![day, fact, channel, rev],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?)),
        )
        .optional()?;
    let Some((wstate, received_at, recipient, publish_task, publish_state)) = handoff else {
        return Ok(base("approved", json!("CEO"), evidence_list));
    };
    evidence_list.push(evidence(
        "role_work_packages",
        json!({"state":wstate,"revision":rev,"received_at":received_at}),
    ));
    if received_at.is_none() {
        return Ok(base("in_delivery", json!("CEO"), evidence_list));
    }
    if channel == "web" {
        if let Some(ws) = website_publication_summary(c, day, &fact, "web")? {
            evidence_list.push(evidence(
                "website_publications",
                json!({"id":ws["id"],"status":ws["status"],"zh_url":ws["zh_url"],"en_url":ws["en_url"]}),
            ));
            let status = ws["status"].as_str().unwrap_or("pending_sync");
            let mut row = base(
                match status {
                    "published" => "published",
                    "zh_published" => "zh_published",
                    _ => "delivered",
                },
                if status == "published" { Value::Null } else { json!("写手") },
                evidence_list,
            );
            row["website"] = ws.clone();
            if let Some(url) = ws["zh_url"].as_str() {
                row["permalink"] = json!(url);
            }
            if status == "zh_published" {
                row["unknown_reason"] = json!("中文官网已上线，待补英文译本");
            }
            return Ok(row);
        }
    }
    // 排期与发布：只认 browser_extension_jobs 冻结包里的精确联接。
    let job: Option<(i64, String, Option<String>, Option<String>, Option<String>)> = {
        let mut jq = c.prepare(
            "SELECT id,state,due_at,intent_at,receipt FROM browser_extension_jobs
             WHERE day=?1 AND purpose='publish'
               AND json_extract(package,'$.fact')=?2 AND json_extract(package,'$.revision')=?3
             ORDER BY id DESC LIMIT 1",
        )?;
        let r = jq
            .query_map(params![day, fact, rev], |r| {
                Ok((
                    r.get(0)?,
                    r.get(1)?,
                    r.get::<_, Option<String>>(2)?,
                    r.get::<_, Option<String>>(3)?,
                    r.get::<_, Option<String>>(4)?,
                ))
            })?
            .next()
            .transpose()?;
        r
    };
    let Some((job_id, jstate, due_at, intent_at, receipt)) = job else {
        let mut row = base("delivered", json!("CEO"), evidence_list);
        if channel == "x" {
            row["draft"]["received_by"] = json!(recipient);
            row["draft"]["publish_task"] = json!(publish_task);
            row["draft"]["publish_state"] = json!(publish_state);
        }
        return Ok(row);
    };
    let receipt_v: Value = receipt
        .as_deref()
        .and_then(|s| serde_json::from_str(s).ok())
        .unwrap_or(Value::Null);
    evidence_list.push(evidence(
        "browser_extension_jobs",
        json!({"job_id":job_id,"state":jstate,"due_at":due_at,"intent_at":intent_at}),
    ));
    let schedule = json!({"job_id":job_id,"due_at":due_at,"state":jstate});
    let mut row = base("delivered", json!("CEO"), evidence_list);
    row["schedule"] = schedule;
    // 有提交意图后，状态必须优先按「未确认」推导，不能继续显示已排期——
    // 生产实测存在 worker 卡死后队列单停在 queued 但 intent_at 已写入
    // 的形态（2026-12-05 job 88），此时显示 scheduled 会误导下一步操作。
    if intent_at.is_some() && jstate != "confirmed" {
        row["derived_state"] = json!("publish_unknown");
        row["unknown_reason"] = json!("已有提交意图但结果未确认，待对账");
        return Ok(row);
    }
    if matches!(jstate.as_str(), "queued" | "preparing") {
        row["derived_state"] = json!("scheduled");
        return Ok(row);
    }
    if jstate == "confirmed" {
        let permalink = receipt_v["permalink"].as_str().unwrap_or("");
        if permalink.is_empty() {
            row["derived_state"] = json!("publish_unknown");
            row["unknown_reason"] = json!("回执缺少原帖链接，待对账");
            return Ok(row);
        }
        // 回踩：x_post_metrics_jobs 精确指向已确认的 publish job。
        let metrics: Option<(String, Option<String>)> = c
            .query_row(
                "SELECT state,receipt FROM x_post_metrics_jobs WHERE post_job=?1 ORDER BY id DESC LIMIT 1",
                [job_id],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()?;
        row["derived_state"] = json!("published");
        row["next_role"] = json!("数据");
        row["permalink"] = json!(permalink);
        row["effect"] = match metrics {
            Some((mstate, mreceipt)) if mstate == "received" || mstate == "finished" => {
                let rv: Value = mreceipt
                    .as_deref()
                    .and_then(|s| serde_json::from_str(s).ok())
                    .unwrap_or(Value::Null);
                json!({"state":"followup_received","metrics":rv})
            }
            Some((mstate, _)) if mstate == "failed" => json!({"state":"followup_failed"}),
            _ => json!({"state":"followup_pending"}),
        };
        // 回采补强证据（2026-12-06 修单）：outcome=reconciled 的每日回采
        // 回执是独立于发布回执的第二次眼见为实（正文回读+互动数字），
        // 附加进 evidence 供人工对账入口。按 CEO 裁定只作补强证据，
        // 不作主证、不升格任何状态——发布事实认定只认 publish job 的
        // confirmed+permalink。
        let mut reconciled_stmt = c.prepare(
            "SELECT id,receipt FROM x_post_metrics_jobs
             WHERE post_job=?1 AND receipt IS NOT NULL ORDER BY id DESC LIMIT 4",
        )?;
        let reconciled: Vec<(i64, String)> = reconciled_stmt
            .query_map([job_id], |r| Ok((r.get(0)?, r.get::<_, Option<String>>(1)?.unwrap_or_default())))?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        for (mid, mreceipt) in reconciled {
            let outcome = serde_json::from_str::<Value>(&mreceipt)
                .ok()
                .and_then(|v| v["outcome"].as_str().map(str::to_owned))
                .unwrap_or_default();
            if outcome == "reconciled" {
                row["evidence"].as_array_mut().map(|arr| {
                    arr.push(evidence(
                        "x_post_metrics_jobs",
                        json!({"job_id":mid,"outcome":"reconciled","role":"corroborating"}),
                    ))
                });
                break;
            }
        }
        return Ok(row);
    }

    if matches!(jstate.as_str(), "not_submitted" | "cancelled" | "withdrawn") {
        row["schedule"]["note"] = json!(format!("入队未投出（{jstate}），可在排期页重排"));
        return Ok(row);
    }
    row["derived_state"] = json!("publish_unknown");
    row["unknown_reason"] = json!(format!("队列单状态 {jstate} 未识别，待对账"));
    Ok(row)
}

#[derive(Deserialize)]
pub struct DraftQuery {
    channel: String,
    fact: Option<String>,
}

// Only return the choices a writer can use. Deriving publication and metrics
// for the entire plan is unnecessary on each editor open.
pub async fn draft_choices(
    State(app): State<Arc<App>>,
    Path(day): Path<String>,
    h: HeaderMap,
    Query(q): Query<DraftQuery>,
) -> ApiResult<Json<Value>> {
    check(&app, &h, &day)?;
    if crate::channel_owner(&q.channel).is_none() {
        return Err(invalid(StatusCode::BAD_REQUEST, "未知渠道"));
    }
    let c = crate::connection_read(&app.db)?;
    let bound: Option<(String, i64)> = c.query_row(
        "SELECT plan_item_id, plan_item_version FROM plan_item_links
         WHERE business_day=?1 AND fact=?2 AND channel=?3
         ORDER BY revision DESC, plan_item_version DESC LIMIT 1",
        params![day, q.fact, q.channel], |r| Ok((r.get(0)?, r.get(1)?)),
    ).optional().map_err(anyhow::Error::from)?;
    let mut stmt = c.prepare(
        "SELECT p.plan_item_id,p.current_version,json_extract(v.snapshot,'$.title'),
             COALESCE(json_extract(v.snapshot,'$.carrier'),''),v.snapshot
         FROM plan_items p JOIN plan_item_versions v
           ON v.plan_item_id=p.plan_item_id AND v.version=p.current_version
         WHERE p.business_day=?1 AND (?2 IS NULL OR p.plan_item_id=?2)
           AND v.event<>'withdraw' AND NOT COALESCE(json_extract(v.snapshot,'$.withdrawn'),0)
         ORDER BY p.created_at,p.rowid",
    ).map_err(anyhow::Error::from)?;
    let mut rows = stmt.query(params![day, bound.as_ref().map(|b| &b.0)])
        .map_err(anyhow::Error::from)?;
    let mut items = Vec::new();
    while let Some(row) = rows.next().map_err(anyhow::Error::from)? {
        let carrier: String = row.get(3).map_err(anyhow::Error::from)?;
        if carrier_matches(&carrier, &q.channel) {
            let snapshot_text: String = row.get(4).map_err(anyhow::Error::from)?;
            let snapshot: Value = serde_json::from_str(&snapshot_text).map_err(anyhow::Error::from)?;
            items.push(json!({
                "plan_item_id":row.get::<_,String>(0).map_err(anyhow::Error::from)?,
                "plan_item_version":row.get::<_,i64>(1).map_err(anyhow::Error::from)?,
                "title":row.get::<_,String>(2).map_err(anyhow::Error::from)?,
                "carrier":carrier,
                "direction":snapshot["direction"].as_str().unwrap_or_default(),
                "materials":snapshot["materials"].clone(),
            }));
        }
    }
    Ok(Json(json!({"items":items,"bound_version":bound.map(|b| b.1)})))
}

#[derive(Deserialize, Default)]
pub struct ReadQuery {
    offset: Option<i64>,
    limit: Option<i64>,
    next_role: Option<String>,
    section: Option<String>,
    channel: Option<String>,
}

pub async fn read(
    State(app): State<Arc<App>>,
    Path(day): Path<String>,
    h: HeaderMap,
    Query(q): Query<ReadQuery>,
) -> ApiResult<Json<Value>> {
    check(&app, &h, &day)?;
    let c = connection(&app.db)?;
    let quotas: Value = c
        .query_row(
            "SELECT quotas FROM plan_day_quotas WHERE business_day=?1",
            [day.as_str()],
            |r| r.get::<_, String>(0),
        )
        .optional()
        .map_err(anyhow::Error::from)?
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or_else(|| json!({}));
    let rows_raw: Vec<(String, i64, String, String, String, String)> = {
        let mut stmt = c
            .prepare(
                "SELECT p.plan_item_id,p.current_version,v.snapshot,v.actor,v.changed_at,v.event
                 FROM plan_items p JOIN plan_item_versions v
                   ON v.plan_item_id=p.plan_item_id AND v.version=p.current_version
                 WHERE p.business_day=?1 ORDER BY p.created_at",
            )
            .map_err(anyhow::Error::from)?;
        let rows = stmt
            .query_map([day.as_str()], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, i64>(1)?,
                    r.get::<_, String>(2)?,
                    r.get::<_, String>(3)?,
                    r.get::<_, String>(4)?,
                    r.get::<_, String>(5)?,
                ))
            })
            .map_err(anyhow::Error::from)?
            .collect::<rusqlite::Result<Vec<_>>>()
            .map_err(anyhow::Error::from)?;
        rows
    };
    let mut rows: Vec<Value> = Vec::new();
    for (pid, ver, snap, actor, at, event) in rows_raw {
        let mut row: Value = serde_json::from_str(&snap).map_err(anyhow::Error::from)?;
        row["plan_item_id"] = pid.clone().into();
        row["plan_item_version"] = ver.into();
        row["entered_by"] = actor.into();
        row["entered_at"] = at.into();
        let withdrawn = row["withdrawn"].as_bool() == Some(true) || event == "withdraw";
        row["last_event"] = event.into();
        let materials: Vec<String> = row["materials"]
            .as_array()
            .map(|arr| {
                arr.iter()
                    .filter_map(|v| v.as_str().map(str::to_owned))
                    .collect()
            })
            .unwrap_or_default();
        let derived = derive(&c, &day, &pid, withdrawn, &materials).map_err(anyhow::Error::from)?;
        if let Some(obj) = derived.as_object() {
            for (k, v) in obj {
                row[k.clone()] = v.clone();
            }
        }
        rows.push(row);
    }
    // 服务端过滤在推导结果与联接键上做。
    if let Some(role) = q.next_role.as_deref().filter(|s| !s.trim().is_empty()) {
        rows.retain(|r| r["next_role"].as_str() == Some(role));
    }
    if let Some(section) = q.section.as_deref().filter(|s| !s.trim().is_empty()) {
        rows.retain(|r| r["section"].as_str() == Some(section) || r["format"].as_str() == Some(section));
    }
    if let Some(ch) = q.channel.as_deref().filter(|s| !s.trim().is_empty()) {
        rows.retain(|r| {
            r["draft"]["channel"].as_str() == Some(ch)
                || (r["draft"].is_null() && r["carrier"].as_str().is_some_and(|c| carrier_matches(c, ch)))
        });
    }
    let total = rows.len() as i64;
    let offset = q.offset.unwrap_or(0).max(0);
    let limit = q.limit.unwrap_or(50).clamp(1, 500);
    let page_rows: Vec<Value> = rows
        .into_iter()
        .skip(offset as usize)
        .take(limit as usize)
        .collect();
    Ok(Json(json!({
        "day": day, "items": page_rows, "quotas": quotas,
        "page": {"offset": offset, "limit": limit, "total": total},
        "field_schema": field_schema(),
        "read_only": true,
    })))
}

pub async fn history(
    State(app): State<Arc<App>>,
    Path((day, pid)): Path<(String, String)>,
    h: HeaderMap,
) -> ApiResult<Json<Value>> {
    check(&app, &h, &day)?;
    let c = connection(&app.db).map_err(anyhow::Error::from)?;
    let mut rows = Vec::new();
    {
        let mut q = c
            .prepare(
                "SELECT plan_item_id,version,event,snapshot,actor,reason,changed_at FROM plan_item_versions
                 WHERE plan_item_id=?1 ORDER BY version",
            )
            .map_err(anyhow::Error::from)?;
        for r in q
            .query_map([pid.as_str()], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, i64>(1)?,
                    r.get::<_, String>(2)?,
                    r.get::<_, String>(3)?,
                    r.get::<_, String>(4)?,
                    r.get::<_, String>(5)?,
                    r.get::<_, String>(6)?,
                ))
            })
            .map_err(anyhow::Error::from)?
        {
            let (id, v, event, snap, actor, reason, at) = r.map_err(anyhow::Error::from)?;
            rows.push(json!({"plan_item_id":id,"version":v,"event":event,
                "item":serde_json::from_str::<Value>(&snap).map_err(anyhow::Error::from)?,
                "actor":actor,"reason":reason,"changed_at":at}));
        }
    }
    if rows.is_empty() {
        return Err(invalid(StatusCode::NOT_FOUND, "清单行不存在"));
    }
    Ok(Json(json!({"day":day,"history":rows})))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn fixture_item(priority: &str, format: &str) -> Item {
        Item {
            request_key: "rk-1".to_owned(),
            priority: priority.to_owned(),
            format: format.to_owned(),
            section: "X".to_owned(),
            title: "t".to_owned(),
            direction: String::new(),
            materials: vec![],
            carrier: "X".to_owned(),
            gate: None,
            withdrawn: false,
            superseded_by: None,
        }
    }

    #[test]
    fn schema_shape_matches_frozen_contract() {
        let s = field_schema();
        assert_eq!(s["version"], 1);
        let fields = s["fields"].as_array().unwrap();
        assert_eq!(fields.len(), 8);
        let keys: Vec<&str> = fields.iter().map(|f| f["key"].as_str().unwrap()).collect();
        assert_eq!(
            keys,
            ["priority", "format", "section", "carrier", "title", "direction", "materials", "gate"]
        );
        let prio = &fields[0];
        let values: Vec<&str> = prio["options"]
            .as_array()
            .unwrap()
            .iter()
            .map(|o| o["value"].as_str().unwrap())
            .collect();
        assert_eq!(values, ["P0", "P1", "P2", "-"]);
        let mats = fields.iter().find(|f| f["key"] == "materials").unwrap();
        assert_eq!(mats["pattern"], "^[CP]-\\d{8}-\\d{2,3}$");
        assert_eq!(mats["max_items"], 20);
        let dir = fields.iter().find(|f| f["key"] == "direction").unwrap();
        assert_eq!(dir["max_length"], 2000);
        // 布局键同名同值回填（前端 LAYOUT_DEFAULTS）
        assert_eq!(prio["layout"]["width_weight"], 4.2);
        assert_eq!(prio["layout"]["mobile_span"], 1);
        let title = fields.iter().find(|f| f["key"] == "title").unwrap();
        assert_eq!(title["layout"]["mobile_span"], 2);
    }

    #[test]
    fn enum_values_accepted() {
        let x = fixture_item("P1", "短帖");
        assert!(validate_enums(&x, None).is_ok());
    }

    #[test]
    fn enum_invalid_rejected_for_new_row() {
        let x = fixture_item("P9", "短帖");
        assert!(validate_enums(&x, None).is_err());
        let y = fixture_item("P0", "日报口播");
        assert!(validate_enums(&y, None).is_err());
    }

    #[test]
    fn legacy_value_grandfathered_when_unchanged() {
        let x = fixture_item("P0", "日报口播");
        let legacy = serde_json::json!({"format":"日报口播","priority":"P0","section":"X","carrier":"X"});
        assert!(validate_enums(&x, Some(&legacy)).is_ok());
    }

    #[test]
    fn legacy_value_rejected_when_changed_to_invalid() {
        let x = fixture_item("P0", "乱写");
        let legacy = serde_json::json!({"format":"日报口播"});
        assert!(validate_enums(&x, Some(&legacy)).is_err());
    }

    #[test]
    fn legacy_value_correctable_to_valid() {
        let x = fixture_item("P0", "日报");
        let legacy = serde_json::json!({"format":"日报口播"});
        assert!(validate_enums(&x, Some(&legacy)).is_ok());
    }

    fn fixture_full(x: &mut Item) {
        x.materials = vec!["C-20261207-01".to_owned()];
        x.direction = "方向".to_owned();
        x.gate = Some("门禁".to_owned());
    }

    #[test]
    fn direction_boundary_2000_passes_2001_rejected() {
        let mut x = fixture_item("P0", "短帖");
        fixture_full(&mut x);
        x.direction = "方".repeat(2000);
        assert!(validate_enums(&x, None).is_ok());
        x.direction = "方".repeat(2001);
        assert!(validate_enums(&x, None).is_err());
    }

    #[test]
    fn materials_boundary_20_passes_21_rejected() {
        let mut x = fixture_item("P0", "短帖");
        x.materials = (1..=20).map(|i| format!("C-20261207-{:03}", i)).collect();
        assert!(validate_enums(&x, None).is_ok());
        x.materials = (1..=21).map(|i| format!("C-20261207-{:03}", i)).collect();
        assert!(validate_enums(&x, None).is_err());
    }

    #[test]
    fn materials_bad_card_shape_rejected() {
        let mut x = fixture_item("P0", "短帖");
        x.materials = vec!["X-20261207-001".to_owned()];
        assert!(validate_enums(&x, None).is_err());
        x.materials = vec!["C-2026127-001".to_owned()]; // 7 位日期
        assert!(validate_enums(&x, None).is_err());
        x.materials = vec!["P-20261205-01".to_owned()]; // 两位尾号合法
        assert!(validate_enums(&x, None).is_ok());
        x.materials = vec!["P-20261205-0123".to_owned()]; // 四位尾号非法
        assert!(validate_enums(&x, None).is_err());
        x.materials = vec!["资料员手输备注".to_owned()];
        assert!(validate_enums(&x, None).is_err());
    }

    #[test]
    fn legacy_unchanged_materials_exempt() {
        let mut x = fixture_item("P0", "短帖");
        x.materials = vec!["不符合形状的历史卡".to_owned()];
        let legacy = serde_json::json!({"materials":["不符合形状的历史卡"]});
        assert!(validate_enums(&x, Some(&legacy)).is_ok());
        // 数组改一项即失去豁免
        let legacy2 = serde_json::json!({"materials":["不符合形状的历史卡","C-20261207-001"]});
        assert!(validate_enums(&x, Some(&legacy2)).is_err());
    }

    #[test]
    fn gate_boundary_500_passes_501_rejected() {
        let mut x = fixture_item("P0", "短帖");
        fixture_full(&mut x);
        x.gate = Some("门".repeat(500));
        assert!(validate_enums(&x, None).is_ok());
        x.gate = Some("门".repeat(501));
        assert!(validate_enums(&x, None).is_err());
    }

    fn seed_web_derive_fixture(c: &rusqlite::Connection, fact: &str) {
        let day = "2026-12-20";
        c.execute("INSERT INTO drafts(day,fact,channel,owner,fact_snapshot) VALUES (?1,?2,'web','写手','{}')", params![day, fact]).unwrap();
        c.execute("INSERT INTO draft_versions(day,fact,channel,rev,title,body,saved_at) VALUES (?1,?2,'web',1,'官网稿','正文','2026-12-20T01:00:00Z')", params![day, fact]).unwrap();
        c.execute("INSERT INTO draft_reviews(day,fact,channel,rev,decision,note,reviewed_at) VALUES (?1,?2,'web',1,'approved','通过','2026-12-20T01:10:00Z')", params![day, fact]).unwrap();
        c.execute("INSERT INTO role_work(id,day,request_key,kind,title,brief,fact,dispatcher,assignee,recipient,state,created_at,artifact) VALUES (500,?1,'web-delivery','web','交付','交付',?2,'CEO','写手','CEO','received','2026-12-20T01:20:00Z','WH-WEB-1')", params![day, fact]).unwrap();
        c.execute("INSERT INTO role_work_packages(task_id,seq,day,fact,channel,rev,result,artifact,delivered_at,received_by,received_at) VALUES (500,1,?1,?2,'web',1,'正文','WH-WEB-1','2026-12-20T01:21:00Z','CEO','2026-12-20T01:22:00Z')", params![day, fact]).unwrap();
    }

    #[test]
    fn web_derive_uses_website_publication_permalink() {
        let c = crate::connection(std::path::Path::new(":memory:")).unwrap();
        let day = "2026-12-20";
        let fact = "P-WEB-DERIVE-1";
        seed_web_derive_fixture(&c, fact);
        c.execute("INSERT INTO role_work(id,day,request_key,kind,title,brief,fact,dispatcher,assignee,recipient,state,created_at) VALUES (900,?1,'web-publish','website_publish','官网发布','发布',?2,'CEO','写手','CEO','received','2026-12-20T01:30:00Z')", params![day, fact]).unwrap();
        c.execute(
            "INSERT INTO website_publications(source_kind,source_day,source_fact,source_channel,title,slug,zh_url,en_url,zh_published_at,en_published_at,verification_mode,role_work_id,status,created_at,updated_at)
             VALUES ('web_original',?1,?2,'web','官网稿','site-post','https://ymtuan.live/blog/site-post','https://ymtuan.live/en/blog/site-post','2026-12-20T02:00:00Z','2026-12-20T03:00:00Z','recorded',900,'published','2026-12-20T01:30:00Z','2026-12-20T03:00:00Z')",
            params![day, fact],
        ).unwrap();
        let out = derive(&c, day, "PLAN-WEB-1", false, &[fact.to_owned()]).unwrap();
        assert_eq!(out["derived_state"], "published");
        assert_eq!(out["permalink"], "https://ymtuan.live/blog/site-post");
        assert_eq!(out["website"]["en_url"], "https://ymtuan.live/en/blog/site-post");
    }

    #[test]
    fn x_article_derive_exposes_pending_website_sync_tag() {
        let c = crate::connection(std::path::Path::new(":memory:")).unwrap();
        let day = "2026-12-20";
        let fact = "P-X-DERIVE-1";
        c.execute("INSERT INTO drafts(day,fact,channel,owner,fact_snapshot) VALUES (?1,?2,'x_article','写手','{}')", params![day, fact]).unwrap();
        c.execute("INSERT INTO draft_versions(day,fact,channel,rev,title,body,saved_at) VALUES (?1,?2,'x_article',1,'长文','正文','2026-12-20T01:00:00Z')", params![day, fact]).unwrap();
        c.execute("INSERT INTO draft_reviews(day,fact,channel,rev,decision,note,reviewed_at) VALUES (?1,?2,'x_article',1,'approved','通过','2026-12-20T01:10:00Z')", params![day, fact]).unwrap();
        c.execute(
            "INSERT INTO website_publications(source_kind,source_day,source_fact,source_channel,title,x_post_url,role_work_id,status,created_at,updated_at)
             VALUES ('x_article_sync',?1,?2,'x_article','长文','https://x.com/ymtuanlive/status/1234567890123456789',NULL,'pending_sync','2026-12-20T02:00:00Z','2026-12-20T02:00:00Z')",
            params![day, fact],
        ).unwrap();
        let out = derive(&c, day, "PLAN-X-1", false, &[fact.to_owned()]).unwrap();
        assert_eq!(out["website_sync"]["status"], "pending_sync");
        assert_eq!(out["website_sync"]["label"], "待同步官网");
    }

    #[test]
    fn carrier_mapping_routes_social_card_without_stealing_existing_web_carriers() {
        assert!(carrier_matches("小红书图文", crate::social_cards::CHANNEL));
        assert!(carrier_matches("抖音图文", crate::social_cards::CHANNEL));
        assert!(carrier_matches("social_card", crate::social_cards::CHANNEL));
        assert!(!carrier_matches("小红书图文", "web"));
        assert!(carrier_matches("公众号图文", "web"));
        assert!(carrier_matches("网站长文", "web"));
        assert!(!carrier_matches("公众号图文", crate::social_cards::CHANNEL));
    }

    #[test]
    fn card_key_shape_exact() {
        assert!(card_key_shape("C-20261207-01"));
        assert!(card_key_shape("P-20261205-123"));
        assert!(!card_key_shape("C-20261207-1"));
        assert!(!card_key_shape("C-20261207-0123"));
        assert!(!card_key_shape(""));
        assert!(!card_key_shape("c-20261207-01"));
        assert!(!card_key_shape("C-2026120a-01"));
    }
}

