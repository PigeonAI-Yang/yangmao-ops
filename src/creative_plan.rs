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
    let webish = c.contains("网站") || c.contains("公众号") || c.contains("小红书") || c.contains("web");
    if xish {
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
    if x.request_key.trim().is_empty()
        || x.request_key.len() > 120
        || !x.request_key
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
        || x.title.trim().is_empty()
        || x.title.chars().count() > 200
        || x.direction.chars().count() > 500
        || x.materials.len() > 30
        || x.materials.iter().any(|m| m.len() > 64)
        || x.format.chars().count() > 40
        || x.priority.chars().count() > 20
        || x.section.chars().count() > 40
        || x.carrier.chars().count() > 80
    {
        return Err(invalid(StatusCode::BAD_REQUEST, "清单行字段无效"));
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
pub(crate) fn bind_draft(
    tx: &Transaction<'_>,
    day: &str,
    fact: &str,
    channel: &str,
    rev: i64,
    plan_id: &str,
    plan_ver: i64,
) -> ApiResult<()> {
    let row: Option<(i64, bool, String)> = tx
        .query_row(
            "SELECT p.current_version,(SELECT v.event='withdraw' FROM plan_item_versions v
               WHERE v.plan_item_id=p.plan_item_id AND v.version=p.current_version),
               (SELECT json_extract(v.snapshot,'$.carrier') FROM plan_item_versions v
               WHERE v.plan_item_id=p.plan_item_id AND v.version=p.current_version)
             FROM plan_items p WHERE p.plan_item_id=?1 AND p.business_day=?2",
            params![plan_id, day],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )
        .optional()
        .map_err(anyhow::Error::from)?;
    let Some((current, withdrawn, carrier)) = row else {
        return Err(invalid(StatusCode::NOT_FOUND, "清单行不存在"));
    };
    if withdrawn {
        return Err(conflict("清单行已撤题，不能绑定"));
    }
    if plan_ver != current {
        return Err(conflict("清单行版本已更新，请重新读取清单后再保存"));
    }
    if !carrier_matches(&carrier, channel) {
        return Err(conflict("清单行的载体与稿件渠道不匹配，不能绑定"));
    }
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
    let draft_ref = json!({"fact":fact,"channel":channel,"revision":rev});
    let base = |state: &str, role: Value, ev: Vec<Value>| {
        json!({"derived_state":state,"next_role":role,"evidence":ev,
            "draft":draft_ref,"schedule":null,"effect":null,"unknown_reason":null})
    };
    if decision.as_deref() == Some("changes_requested") {
        return Ok(base("needs_changes", json!("写手"), evidence_list));
    }
    if decision.as_deref() != Some("approved") {
        return Ok(base("drafting", json!("校对"), evidence_list));
    }
    // 交接：交付包精确到 day/fact/channel/rev，最新一条决定进度。
    let handoff: Option<(String, Option<String>)> = c
        .query_row(
            "SELECT w.state,p.received_at FROM role_work_packages p
             JOIN role_work w ON w.id=p.task_id
             WHERE p.day=?1 AND p.fact=?2 AND p.channel=?3 AND p.rev=?4 AND w.kind IN ('short','article','thread','image')
             ORDER BY p.delivered_at DESC LIMIT 1",
            params![day, fact, channel, rev],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()?;
    let Some((wstate, received_at)) = handoff else {
        return Ok(base("approved", json!("CEO"), evidence_list));
    };
    evidence_list.push(evidence(
        "role_work_packages",
        json!({"state":wstate,"revision":rev,"received_at":received_at}),
    ));
    if received_at.is_none() {
        return Ok(base("in_delivery", json!("CEO"), evidence_list));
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
        return Ok(base("delivered", json!("CEO"), evidence_list));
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
