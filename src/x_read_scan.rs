//! 读页面扫描（站长 12-12 亲裁，item 275）：扩展直读 x.com 页面的服务端配套。
//! 下单、领取、执行、回收、留证全在本族表内;核验闸的 profile 深扫/搜索扫描
//! 与 mutation 单帖核验（tweet_rest_id 直读）都由扩展完成，CDP 通道零依赖。
//! 纯读取通道:扩展不点不写,服务端不代发任何东西。
use crate::{invalid, ApiResult, App};
use axum::{extract::State, http::{HeaderMap, StatusCode}, Json};
use rusqlite::{params, Connection, OptionalExtension};
use serde_json::{json, Value};
use std::sync::Arc;

fn no(m: &str) -> crate::ApiError { invalid(StatusCode::CONFLICT, m) }

pub(crate) fn schema(c: &Connection) -> anyhow::Result<()> {
    c.execute_batch(
        "CREATE TABLE IF NOT EXISTS x_read_scan_jobs(
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          ordered_at TEXT NOT NULL, due_at TEXT NOT NULL, deadline TEXT NOT NULL,
          packet TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'queued',
          claimed_at TEXT, lease TEXT, finished_at TEXT, receipt TEXT,
          ordered_by TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS x_read_scan_events(
          id INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL,
          job_id INTEGER, kind TEXT NOT NULL, data TEXT NOT NULL);",
    )?;
    Ok(())
}

fn event(tx: &Connection, job: Option<i64>, kind: &str, data: &Value) -> anyhow::Result<()> {
    let at = chrono::Utc::now().to_rfc3339();
    tx.execute("INSERT INTO x_read_scan_events(at,job_id,kind,data) VALUES(?1,?2,?3,?4)",
        params![at, job, kind, data.to_string()])?;
    Ok(())
}

// Distinguish never claimed from claimed without a receipt.
fn settle_expired(tx: &Connection, at: &str) -> anyhow::Result<()> {
    for (state, kind) in [("queued","queue_expired"), ("claimed","claim_expired")] {
        let mut st = tx.prepare("SELECT id FROM x_read_scan_jobs
            WHERE state=?1 AND julianday(deadline)<=julianday(?2)")?;
        let ids=st.query_map(params![state, at], |r| r.get::<_,i64>(0))?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        for id in ids {
            if tx.execute("UPDATE x_read_scan_jobs SET state='undelivered',finished_at=?2
                WHERE id=?1 AND state=?3", params![id, at, state])? == 1 {
                event(tx, Some(id), kind, &json!({"settled_at": at}))?;
            }
        }
    }
    Ok(())
}

fn needs_settle(c: &Connection, at: &str) -> anyhow::Result<bool> {
    Ok(c.query_row("SELECT EXISTS(SELECT 1 FROM x_read_scan_jobs
        WHERE state IN ('queued','claimed') AND julianday(deadline)<=julianday(?1))",
        [at], |r| r.get(0))?)
}

fn settle_if_due(app: &App, at: &str) -> anyhow::Result<()> {
    let needed = {
        let reader = crate::connection_read(&app.db)?;
        needs_settle(&reader, at)?
    };
    if !needed { return Ok(()); }
    let _settle_role = crate::pool::enter_http_write_role("POST /api/x-read-scan#settle");
    let mut c = crate::connection(&app.db)?;
    let tx = c.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
        .map_err(anyhow::Error::from)?;
    let meter = crate::tx_meter::TxMeter::enter("x_read_scan.settle");
    settle_expired(&tx, at)?;
    tx.commit().map_err(anyhow::Error::from)?;
    meter.committed();
    Ok(())
}

// 手工下单载荷校验: kind/status_verify 要求 x.com 单帖 URL;
// timeline_scan 要求 x.com 搜索或主页 URL, fingerprint 可选但用于核验时必填。
fn validate_packet(v: &Value) -> Result<Value, crate::ApiError> {
    let kind = v["kind"].as_str().unwrap_or("");
    let url = v["url"].as_str().unwrap_or("");
    if !matches!(kind, "status_verify" | "timeline_scan") {
        return Err(no("kind 只接受 status_verify 或 timeline_scan"));
    }
    if !url.starts_with("https://x.com/") {
        return Err(no("url 必须是 https://x.com/ 地址"));
    }
    if kind == "status_verify" &&
        !regex_lite_status_url(url) {
        return Err(no("status_verify 的 url 必须是 /handle/status/id 单帖地址"));
    }
    let mut packet = json!({"kind": kind, "url": url});
    if let Some(fp) = v["fingerprint"].as_str().filter(|s| !s.trim().is_empty()) {
        packet["fingerprint"] = json!(fp);
    }
    if let Some(vp) = v["max_viewports"].as_u64() {
        packet["max_viewports"] = json!(vp.min(6));
    }
    if let Some(target) = v["target"].as_object() {
        packet["target"] = json!(target.clone());
    }
    Ok(packet)
}

// /handle/status/<digits> 形状判断（不引 regex 依赖,逐段手验）。
fn regex_lite_status_url(url: &str) -> bool {
    let path = url.strip_prefix("https://x.com/").unwrap_or("");
    let path = path.split(['?', '#']).next().unwrap_or("");
    let mut parts = path.trim_end_matches('/').split('/');
    matches!(parts.next(), Some(h) if !h.is_empty() && h.len()<=20 &&
        h.chars().all(|c| c.is_ascii_alphanumeric() || c=='_'))
        && parts.next() == Some("status")
        && matches!(parts.next(), Some(id) if !id.is_empty() && id.len()<=20 && id.bytes().all(|b| b.is_ascii_digit()))
}

// 待领取的最早到期单。串行纪律: 同一时间只有一份扫描在飞,
// claimed 单未交回前不授下一单（与影子车道同一族约束）。
fn next_queue_entry(tx: &Connection, at: &str) -> anyhow::Result<Option<i64>> {
    Ok(tx.query_row("SELECT id FROM x_read_scan_jobs WHERE state='queued'
        AND julianday(due_at)<=julianday(?1) AND julianday(deadline)>julianday(?1)
        ORDER BY due_at,id LIMIT 1", [at], |r| r.get(0)).optional()?)
}

pub(crate) async fn apply(State(app): State<Arc<App>>, h: HeaderMap, Json(v): Json<Value>) -> ApiResult<Json<Value>> {
    const EXTENSION_ACTIONS: [&str; 3] = ["next", "claim", "finish"];
    const HOST_ACTIONS: [&str; 2] = ["order", "list"];
    let action_field = v["action"].as_str().unwrap_or("");
    if EXTENSION_ACTIONS.contains(&action_field) {
        crate::extension_jobs::host_or_paired(&app, &h)?;
    } else if HOST_ACTIONS.contains(&action_field) {
        crate::same_host(&app, &h)?;
    } else {
        crate::same_host(&app, &h)?;
    }
    let at = chrono::Utc::now().to_rfc3339();
    let now = chrono::DateTime::parse_from_rfc3339(&at)
        .map_err(|e| crate::invalid(StatusCode::INTERNAL_SERVER_ERROR, &format!("本地时钟格式无效:{e}")))?
        .with_timezone(&chrono::Utc);
    settle_if_due(&app, &at).map_err(|e| crate::invalid(StatusCode::INTERNAL_SERVER_ERROR, &e.to_string()))?;
    let mut c = crate::connection(&app.db)?;
    let tx = c.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
        .map_err(|e| anyhow::Error::from(e))?;
    let meter = crate::tx_meter::TxMeter::enter("x_read_scan.apply");
    let action = v["action"].as_str().unwrap_or("");
    let response = match action {
        "order" => {
            let actor = v["actor"].as_str().unwrap_or("").trim().to_string();
            if actor.is_empty() { return Err(no("下单需要办理人")); }
            let packet = validate_packet(&v)?;
            let due_at = v["due_at"].as_str().map(str::to_owned).unwrap_or_else(|| at.clone());
            let deadline = v["deadline"].as_str().map(str::to_owned)
                .unwrap_or_else(|| (now + chrono::Duration::minutes(20)).to_rfc3339());
            // 去重: 同 kind+url 已有在途单则复用,不重复下单。
            let existing: Option<i64> = tx.query_row("SELECT id FROM x_read_scan_jobs
                WHERE state IN ('queued','claimed') AND packet=?1 LIMIT 1",
                [packet.to_string()], |r| r.get(0)).optional().map_err(|e| anyhow::Error::from(e))?;
            if let Some(id) = existing {
                tx.commit().map_err(|e| anyhow::Error::from(e))?;
                return Ok(Json(json!({"id": id, "reused": true})));
            }
            tx.execute("INSERT INTO x_read_scan_jobs(ordered_at,due_at,deadline,packet,state,ordered_by)
                VALUES(?1,?2,?3,?4,'queued',?5)",
                params![at, due_at, deadline, packet.to_string(), actor]).map_err(|e| anyhow::Error::from(e))?;
            let id = tx.last_insert_rowid();
            event(&tx, Some(id), "ordered", &json!({"actor": actor, "packet": packet}))?;
            json!({"id": id, "reused": false})
        },
        "next" => {
            let busy: bool = tx.query_row("SELECT EXISTS(SELECT 1 FROM x_read_scan_jobs
                WHERE state='claimed' AND julianday(deadline)>julianday(?1))",
                [at.as_str()], |r| r.get(0)).map_err(|e| anyhow::Error::from(e))?;
            let id = if busy { None } else { next_queue_entry(&tx, &at)? };
            match id {
                Some(id) => json!({"job": {"id": id}}),
                None => json!({"job": null}),
            }
        },
        "claim" => {
            crate::browser_routing::require_selected(&tx,"x-readback",&v["browser"]).map_err(|e|no(&e.to_string()))?;
            let id = v["id"].as_i64().ok_or_else(|| no("缺编号"))?;
            let busy: bool = tx.query_row("SELECT EXISTS(SELECT 1 FROM x_read_scan_jobs
                WHERE state='claimed' AND id<>?1 AND julianday(deadline)>julianday(?2))",
                params![id, at], |r| r.get(0)).map_err(|e| anyhow::Error::from(e))?;
            if busy { return Err(no("另一份扫描在执行，等它交回")); }
            if next_queue_entry(&tx, &at)? != Some(id) {
                return Err(no("这份扫描单尚未轮到"));
            }
            let lease: String = tx.query_row("SELECT lower(hex(randomblob(16)))", [], |r| r.get(0))
                .map_err(|e| anyhow::Error::from(e))?;
            let changed = tx.execute("UPDATE x_read_scan_jobs SET state='claimed',claimed_at=?2,lease=?3
                WHERE id=?1 AND state='queued' AND julianday(deadline)>julianday(?2)
                AND julianday(due_at)<=julianday(?2)",
                params![id, at, lease]).map_err(|e| anyhow::Error::from(e))?;
            if changed != 1 { return Err(no("这份扫描单不在可领取状态")); }
            let (packet, due_at, deadline): (String, String, String) = tx.query_row(
                "SELECT packet,due_at,deadline FROM x_read_scan_jobs WHERE id=?1",
                [id], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?))).map_err(|e| anyhow::Error::from(e))?;
            let packet: Value = serde_json::from_str(&packet).map_err(anyhow::Error::from)?;
            json!({"job": {"id": id, "lease": lease, "packet": packet, "due_at": due_at, "deadline": deadline}})
        },
        "finish" => {
            let id = v["id"].as_i64().ok_or_else(|| no("缺编号"))?;
            let lease = v["lease"].as_str().unwrap_or("");
            let row: Option<(String, String, Option<String>)> = tx.query_row(
                "SELECT state,packet,lease FROM x_read_scan_jobs WHERE id=?1",
                [id], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?))).optional().map_err(|e| anyhow::Error::from(e))?;
            let Some((state, package, stored_lease)) = row else { return Err(no("扫描单不存在")); };
            if stored_lease.as_deref() != Some(lease) || lease.len() != 32 { return Err(no("扫描单或租约不符")); }
            if state == "done" || state == "failed" {
                tx.commit().map_err(|e| anyhow::Error::from(e))?;
                meter.committed();
                return Ok(Json(json!({"ok": true, "idempotent": true})));
            }
            if state != "claimed" { return Err(no("这份扫描单不在交回状态")); }
            let outcome = v["outcome"].as_str().unwrap_or("");
            if !matches!(outcome, "read" | "stop" | "failed") {
                return Err(no("outcome 只接受 read/stop/failed"));
            }
            let scan = v["scan"].clone();
            let receipt = json!({
                "outcome": outcome,
                "reason": v["reason"].clone(),
                "detail": v["detail"].clone(),
                "scan": scan,
                "finished_at": at,
            });
            let final_state = if outcome == "read" { "done" } else { "failed" };
            tx.execute("UPDATE x_read_scan_jobs SET state=?2,finished_at=?3,receipt=?4
                WHERE id=?1", params![id, final_state, at, receipt.to_string()])
                .map_err(|e| anyhow::Error::from(e))?;
            event(&tx, Some(id), "finished", &json!({"outcome": outcome,
                "stop_reason": scan["stop_reason"].clone()}))?;
            // 核验闭环: packet.target.publish_job_id 是发布核验单的接线点。
            // 命中证据充足则回写原发布单 confirmed;证据不足如实记候选,绝不重发。
            if outcome == "read" {
                let packet: Value = serde_json::from_str(&package).unwrap_or(json!({}));
                if let Some(pub_id) = packet["target"]["publish_job_id"].as_i64() {
                    let settle = settle_publish_verify(&tx, pub_id, &scan, &packet, &at)?;
                    event(&tx, Some(id), "publish_verify_settled", &settle)?;
                }
            }
            json!({"ok": true, "id": id})
        },
        "list" => {
            let limit = v["limit"].as_i64().unwrap_or(20).min(100);
            let mut st = tx.prepare("SELECT id,ordered_at,state,packet,finished_at,receipt
                FROM x_read_scan_jobs ORDER BY id DESC LIMIT ?1").map_err(|e| anyhow::Error::from(e))?;
            let rows: Vec<Value> = st.query_map([limit], |r| {
                let receipt: Option<String> = r.get(5)?;
                Ok(json!({
                    "id": r.get::<_, i64>(0)?, "ordered_at": r.get::<_, String>(1)?,
                    "state": r.get::<_, String>(2)?,
                    "packet": serde_json::from_str::<Value>(&r.get::<_, String>(3)?).unwrap_or(json!(null)),
                    "finished_at": r.get::<_, Option<String>>(4)?,
                    "receipt": receipt.and_then(|s| serde_json::from_str::<Value>(&s).ok()),
                }))
            }).map_err(|e| anyhow::Error::from(e))?.flatten().collect();
            json!({"jobs": rows})
        },
        _ => return Err(no("未知动作")),
    };
    tx.commit().map_err(|e| anyhow::Error::from(e))?;
    meter.committed();
    Ok(Json(response))
}

// 发布核验落账（保守成形）:
// status_verify 路径——帖子存在且作者正确、文本含指纹/正文锚、permalink 独占,落 confirmed;
// timeline_scan 路径——指纹命中的候选帖满足同一组硬条件时同法落账。
// 媒体形状严格的 ordered_media 单不做自动确认(弱核验授权语义不归扫描链裁),
// 候选证据照留——人工或原有 reconcile 通道裁定。
fn settle_publish_verify(tx: &Connection, pub_id: i64, scan: &Value, packet: &Value, at: &str) -> anyhow::Result<Value> {
    let row: Option<(String, String, String, Option<String>, String, String)> = tx.query_row(
        "SELECT state,package,day,intent_at,COALESCE(receipt,''),deadline FROM browser_extension_jobs WHERE id=?1",
        [pub_id], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?, r.get(5)?)) ).optional()?;
    let Some((state, package, day, intent, prior, job_deadline)) = row else {
        return Ok(json!({"publish_job_id": pub_id, "settled": false, "reason": "publish_job_missing"}));
    };
    if state != "unknown" {
        return Ok(json!({"publish_job_id": pub_id, "settled": false,
            "reason": format!("publish_job_state_{state}")}));
    }
    let p: Value = serde_json::from_str(&package)?;
    // 指纹归一化(item 274,job352 真实样本):X 渲染把裸域名改写成可见的
    // scheme 前缀,同时插入空格(「comma.ai」→「 http:// comma.ai」)。
    // 身份锚只比文字:剥掉 http(s):// 与全部空白,两侧同规则处理。
    let squash = |s: &str| {
        let mut out = String::with_capacity(s.len());
        let mut i = 0usize;
        while i < s.len() {
            if s[i..].starts_with("http://") { i += 7; continue; }
            if s[i..].starts_with("https://") { i += 8; continue; }
            let ch = s[i..].chars().next().unwrap();
            if !ch.is_whitespace() { out.push(ch); }
            i += ch.len_utf8();
        }
        out
    };
    let body = p["body"].as_str().unwrap_or("");
    let body_norm = squash(body);
    // 指纹锚: packet 显式带的 fingerprint 优先,否则正文前 40 字符。
    let fingerprint = packet["fingerprint"].as_str().map(str::to_owned)
        .unwrap_or_else(|| body_norm.chars().take(40).collect());
    if squash(&fingerprint).chars().count() < 8 {
        return Ok(json!({"publish_job_id": pub_id, "settled": false, "reason": "fingerprint_too_short"}));
    }
    // 媒体形状与 extension_jobs::media_shape 同源:有序多图不做自动确认;
    // 单图与纯文按候选实读逐位核对数量与加载态。
    let media_shape = if p["schema"].as_str() == Some(crate::article_delivery::SHORT_MEDIA_SCHEMA)
        && p["images"].is_array() { "ordered_v2" }
        else if p["media"]["id"].is_string() { "single_v1" } else { "pure_text" };
    let media_heavy = media_shape == "ordered_v2";

    // 候选提取: status_verify 用 status_result.found;timeline_scan 在 posts 里找指纹命中。
    let mut candidate: Option<Value> = None;
    let mut absence_proven = false;
    if packet["kind"].as_str() == Some("status_verify") {
        if let Some(found) = scan["status_result"]["found"].as_object() {
            candidate = Some(Value::Object(found.clone()));
        }
        if scan["status_result"]["absent"] == true { absence_proven = true; }
    } else {
        let fp = squash(&fingerprint);
        candidate = scan["posts"].as_array().and_then(|posts| {
            posts.iter().find(|post| {
                squash(post["text"].as_str().unwrap_or("")).contains(&fp)
            }).cloned()
        });
    }
    let mut out = json!({"publish_job_id": pub_id, "kind": packet["kind"].clone(),
        "absence_proven": absence_proven, "media_deferred": media_heavy});
    let Some(cand) = candidate else {
        out["settled"] = json!(false);
        out["reason"] = json!(if absence_proven { "post_absent" } else { "no_candidate" });
        return Ok(out);
    };
    // 硬条件(item 274 裁①):作者、原帖 URL、全库占用、正文锚、意图窗、
    // 媒体形状全部成立才确认。任一项不确定都保留待核,绝不自动重发。
    let author = cand["author"].as_str().unwrap_or("");
    let url = cand["url"].as_str().unwrap_or("");
    if let Some(expected_id) = packet["target"]["tweet_rest_id"].as_str() {
        let actual_id = url.strip_prefix("https://x.com/")
            .and_then(|rest| rest.split('/').nth(2))
            .unwrap_or("");
        if actual_id != expected_id {
            let mut out = out.clone();
            out["settled"] = json!(false);
            out["reason"] = json!("mutation_id_mismatch");
            out["candidate"] = cand.clone();
            return Ok(out);
        }
    }
    let text_norm = squash(cand["text"].as_str().unwrap_or(""));
    let fp_norm = squash(&fingerprint);
    let taken: bool = tx.query_row("SELECT EXISTS(SELECT 1 FROM browser_extension_jobs
        WHERE id<>?1 AND state='confirmed' AND json_extract(receipt,'$.permalink')=?2)",
        params![pub_id, url], |r| r.get(0))?;
    let window_ok = (|| {
        let (Some(intent_at), Some(posted)) = (intent.as_deref(), cand["posted_at"].as_str()) else { return false };
        let (Ok(intent_t), Ok(posted_t), Ok(deadline_t)) = (
            chrono::DateTime::parse_from_rfc3339(intent_at),
            chrono::DateTime::parse_from_rfc3339(posted),
            chrono::DateTime::parse_from_rfc3339(&job_deadline),
        ) else { return false };
        posted_t >= intent_t - chrono::Duration::seconds(5)
            && posted_t <= deadline_t + chrono::Duration::seconds(5)
    })();
    let cand_count = cand["image_count"].as_i64().unwrap_or(-1);
    let media_ok = match media_shape {
        "pure_text" => cand_count == 0,
        "single_v1" => cand_count == 1 && cand["image_loaded"] == true,
        _ => false,
    };
    let checks = json!({
        "author_ok": author.eq_ignore_ascii_case("ymtuanlive"),
        "url_shape_ok": regex_lite_status_url(url),
        "permalink_unique": !taken,
        "fingerprint_in_text": text_norm.contains(&fp_norm),
        "published_in_window": window_ok,
        "media_match": media_ok,
        "intent_recorded": intent.is_some(),
    });
    let all_ok = checks.as_object().is_some_and(|m| m.values().all(|v| v == &json!(true)));
    out["candidate"] = cand.clone();
    out["checks"] = checks.clone();
    if !all_ok {
        out["settled"] = json!(false);
        out["reason"] = json!("candidate_checks_failed");
        return Ok(out);
    }
    if media_heavy {
        // 有图稿的自动确认不做——候选已留,人工或 reconcile 通道裁决。
        out["settled"] = json!(false);
        out["reason"] = json!("media_shape_deferred_to_manual");
        return Ok(out);
    }
    // 落账: confirmed + 授权闭环与 finish confirmed 同构。
    let permalink = url;
    let published_at = cand["posted_at"].as_str().unwrap_or(at);
    // 证据湮灭止血（P0-1，CTO 12-13 评审裁）：结算改判 confirmed 不得覆盖
    // 原始失败回执——首版 finish 回执原样并入 first_finish,失败原因、trace、
    // mutation 取证从此可回读。重复结算不嵌套不覆盖:首版里已有 first_finish
    // 说明这不是本单的第一次终局改写,保持原样。解析失败保留原文,绝不让
    // 诊断增强自己成为证据破坏者。
    let first_finish = match serde_json::from_str::<Value>(&prior) {
        Ok(v) if v.is_object() => {
            if v.get("first_finish").is_some() { v.get("first_finish").cloned() }
            else { Some(v.clone()) }
        }
        _ if !prior.is_empty() => Some(json!({"unparsed_prior": prior.clone()})),
        _ => None,
    };
    let mut receipt = json!({
        "state": "confirmed",
        "permalink": permalink,
        "published_at": published_at,
        "body": p["body"].clone(),
        "account": "@ymtuanlive",
        "image_count": cand["image_count"].as_i64().unwrap_or(0),
        "image_loaded": cand["image_count"].as_i64().unwrap_or(0) == 0 || cand["image_loaded"] == true,
        "settled_by": "read_scan_verify",
        "scan_evidence": {"text_head": cand["text"].as_str().unwrap_or("").chars().take(200).collect::<String>(),
            "fingerprint": fingerprint},
        "settled_at": at,
    });
    if let Some(ff) = first_finish {
        receipt["first_finish"] = ff;
    }
    tx.execute("UPDATE browser_extension_jobs SET state='confirmed',receipt=?2 WHERE id=?1 AND state='unknown'",
        params![pub_id, receipt.to_string()])?;
    tx.execute("UPDATE short_schedule_authorizations SET state='confirmed',platform_evidence=?4
        WHERE day=?1 AND fact=?2 AND rev=?3 AND state='extension_dispatch' AND role_task=?5",
        params![day, p["fact"].as_str().unwrap_or(""), p["revision"].as_i64(),
            permalink, p["source_task"].as_i64()])?;
    out["settled"] = json!(true);
    out["permalink"] = json!(permalink);
    Ok(out)
}

// ===== unknown 发布单的自动核验下单（item 275 闭环另一半）=====
// 发布单落 unknown 时由 finish 同事务调用:
// - mutation_evidence 已捕到 tweet_rest_id → status_verify 直读单帖（快、准、一锤定音）;
// - 没有 mutation id → timeline_scan 扫账号主页找指纹帖（profile 深扫的实现形态）。
// 去重: 同一 publish_job 已有在途核验单则不重复下单。
pub(crate) fn auto_order_for_unknown(tx: &Connection, pub_id: i64, package: &Value, receipt: &Value, at: &str) -> anyhow::Result<Option<i64>> {
    settle_expired(tx, at)?;
    // 已有在途核验单则复用,不再下单。
    let existing: Option<i64> = tx.query_row(
        "SELECT id FROM x_read_scan_jobs WHERE state IN ('queued','claimed')
         AND json_extract(packet,'$.target.publish_job_id')=?1 LIMIT 1",
        [pub_id], |r| r.get(0)).optional()?;
    if existing.is_some() { return Ok(existing); }
    let norm = |s: &str| s.split_whitespace().collect::<Vec<_>>().join(" ");
    let body_norm = norm(package["body"].as_str().unwrap_or(""));
    let mut fingerprint: String = body_norm.chars().take(30).collect();
    // item 274:创建响应只能贡献「唯一且可证成功」的直读目标。多个不同
    // ID、成功 ID 与错误码同现、只有 ID 没有 200 成功响应,都按冲突保留
    // 待核;此时不起后台扫描,更不能靠主页候选猜一个 ID 出来。
    let mut rest_ids = std::collections::BTreeSet::new();
    let mut has_id_without_success = false;
    let mut has_error_alongside_id = false;
    if let Some(ms) = receipt["mutation_evidence"]["mutations"].as_array() {
        for m in ms {
            let id = m["derived"]["tweet_rest_id"].as_str();
            let valid = id.is_some_and(|s| (15..=20).contains(&s.len()) && s.bytes().all(|b| b.is_ascii_digit()));
            let ok = m["response_status"].as_u64() == Some(200);
            let err = m["derived"]["error_codes"].as_array().is_some_and(|a| !a.is_empty())
                || m["response_status"].as_u64().is_some_and(|s| s != 200);
            if valid {
                rest_ids.insert(id.unwrap().to_owned());
                if !ok { has_id_without_success = true; }
                if err { has_error_alongside_id = true; }
            }
        }
    }
    let conflicting = rest_ids.len() > 1 || has_id_without_success || has_error_alongside_id;
    let rest_id = if conflicting { None } else { rest_ids.iter().next().cloned() };
    let deadline = (chrono::Utc::now() + chrono::Duration::minutes(30)).to_rfc3339();
    let (kind, url) = if conflicting {
        event(tx, None, "auto_order_conflict", &json!({"publish_job_id": pub_id,
            "ids": rest_ids.iter().cloned().collect::<Vec<_>>()}))?;
        return Ok(None);
    } else if let Some(id) = rest_id.as_ref() {
        ("status_verify", format!("https://x.com/ymtuanlive/status/{id}"))
    } else {
        ("timeline_scan", "https://x.com/ymtuanlive".to_string())
    };
    // 指纹太短不起过滤作用,宁可不自动下单。
    if fingerprint.chars().count() < 8 { return Ok(None); }
    // mutation 捕获的 request_post_head 是帖子的实际上传前缀,用它做指纹更准。
    if kind == "timeline_scan" {
        if let Some(head) = receipt["mutation_evidence"]["mutations"].as_array()
            .and_then(|ms| ms.iter().filter_map(|m| m["request_post_head"].as_str()).next()) {
            let h = norm(head);
            if h.chars().count() >= 12 { fingerprint = h.chars().take(30).collect(); }
        }
    }
    let mut packet = json!({
        "kind": kind, "url": url, "fingerprint": fingerprint,
        "max_viewports": 3,
        "target": {"publish_job_id": pub_id, "kind": "publish_verify"},
    });
    if let Some(id) = rest_id {
        packet["target"]["tweet_rest_id"] = json!(id);
    }
    tx.execute("INSERT INTO x_read_scan_jobs(ordered_at,due_at,deadline,packet,state,ordered_by)
        VALUES(?1,?1,?2,?3,'queued','auto_unknown_verify')",
        params![at, deadline, packet.to_string()])?;
    let id = tx.last_insert_rowid();
    event(tx, Some(id), "ordered", &json!({"actor": "auto_unknown_verify",
        "publish_job_id": pub_id, "packet": packet}))?;
    Ok(Some(id))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn queued_deadlines_release_only_expired_scans() {
        let c=Connection::open_in_memory().unwrap();
        schema(&c).unwrap();
        for state in ["queued","claimed","done","queued"] {
            c.execute("INSERT INTO x_read_scan_jobs(ordered_at,due_at,deadline,packet,state,ordered_by)
                VALUES('','','2026-12-17T16:36:03Z','{}',?1,'test')",[state]).unwrap();
        }
        c.execute("UPDATE x_read_scan_jobs SET deadline='2026-12-17T16:36:04Z' WHERE id=4",[]).unwrap();
        for _ in 0..2 { settle_expired(&c,"2026-12-17T16:36:03Z").unwrap(); }
        let rows=|sql| c.query_row(sql,[],|r|r.get::<_,String>(0)).unwrap();
        assert_eq!(rows("SELECT group_concat(state) FROM (SELECT state FROM x_read_scan_jobs ORDER BY id)"),
            "undelivered,undelivered,done,queued");
        assert_eq!(rows("SELECT group_concat(kind) FROM (SELECT kind FROM x_read_scan_events ORDER BY job_id)"),
            "queue_expired,claim_expired");
    }

    #[test]
    fn settle_need_probe_distinguishes_idle_and_due_queues() {
        let c=Connection::open_in_memory().unwrap();
        schema(&c).unwrap();
        c.execute("INSERT INTO x_read_scan_jobs(ordered_at,due_at,deadline,packet,state,ordered_by)
            VALUES('','','2026-12-17T16:36:04Z','{}','queued','test')",[]).unwrap();
        assert!(!needs_settle(&c,"2026-12-17T16:36:03Z").unwrap(),
            "无到期单时预判必须为 false,调用方才跳得过 settle 写事务");
        c.execute("INSERT INTO x_read_scan_jobs(ordered_at,due_at,deadline,packet,state,ordered_by)
            VALUES('','','2026-12-17T16:36:03Z','{}','claimed','test')",[]).unwrap();
        assert!(needs_settle(&c,"2026-12-17T16:36:03Z").unwrap());
    }

    fn memdb() -> Connection {
        let c = Connection::open_in_memory().unwrap();
        c.execute_batch("CREATE TABLE browser_extension_jobs(
            id INTEGER PRIMARY KEY, state TEXT, package TEXT, day TEXT,
            intent_at TEXT, receipt TEXT, granted_at TEXT, due_at TEXT, deadline TEXT
        )").unwrap();
        c.execute_batch("CREATE TABLE short_schedule_authorizations(
            day TEXT, fact TEXT, rev INTEGER, state TEXT, platform_evidence TEXT, role_task INTEGER
        )").unwrap();
        c
    }

    fn insert_unknown(c: &Connection, id: i64, prior: &str) {
        c.execute("INSERT INTO browser_extension_jobs(id,state,package,day,intent_at,receipt,deadline)
            VALUES(?1,'unknown',?2,'2026-12-13','2026-12-13T13:00:00Z',?3,'2026-12-13T14:00:00Z')",
            params![id, json!({"body":"测试正文锚定指纹abcdefghijklmnopqrstuvwxyz","fact":"F1","revision":1,"source_task":7}).to_string(), prior]).unwrap();
    }

    fn settle_scan(c: &Connection, id: i64) -> Value {
        let scan = json!({"posts":[{"author":"ymtuanlive",
            "url":"https://x.com/ymtuanlive/status/1999999999999999999",
            "text":"测试正文锚定指纹abcdefghijklmnopqrstuvwxyz 后续内容","posted_at":"2026-12-13T13:00:05Z","image_count":0}]});
        let packet = json!({"kind":"timeline_scan"});
        settle_publish_verify(c, id, &scan, &packet, "2026-12-13T13:02:00Z").unwrap()
    }

    #[test]
    fn settle_preserves_first_finish_receipt() {
        let c = memdb();
        let prior = json!({"gen":"postverify-r1","reason":"profile_post_not_verified","stage":"published_profile",
            "trace":[{"step":"execute_enter"},{"step":"hint_early_exit"}],
            "mutation_evidence":{"mutations":[]},"scan":{"marks":[{"via":"time"}]}}).to_string();
        insert_unknown(&c, 42, &prior);
        let out = settle_scan(&c, 42);
        assert_eq!(out["settled"], json!(true), "{out}");
        let receipt: String = c.query_row("SELECT receipt FROM browser_extension_jobs WHERE id=42", [], |r| r.get(0)).unwrap();
        let v: Value = serde_json::from_str(&receipt).unwrap();
        assert_eq!(v["state"], json!("confirmed"));
        assert_eq!(v["settled_by"], json!("read_scan_verify"));
        assert_eq!(v["first_finish"]["reason"], json!("profile_post_not_verified"));
        assert_eq!(v["first_finish"]["trace"][1]["step"], json!("hint_early_exit"));
        assert!(v["first_finish"]["mutation_evidence"].is_object());
        assert!(v["first_finish"]["first_finish"].is_null(), "不得嵌套 first_finish");
    }

    #[test]
    fn settle_does_not_nest_first_finish_on_repeat() {
        let c = memdb();
        let first = json!({"reason":"permalink_unconfirmed","trace":[]}).to_string();
        let prior = json!({"state":"confirmed","settled_by":"read_scan_verify","first_finish":serde_json::from_str::<Value>(&first).unwrap()}).to_string();
        insert_unknown(&c, 43, &prior);
        let out = settle_scan(&c, 43);
        assert_eq!(out["settled"], json!(true), "{out}");
        let receipt: String = c.query_row("SELECT receipt FROM browser_extension_jobs WHERE id=43", [], |r| r.get(0)).unwrap();
        let v: Value = serde_json::from_str(&receipt).unwrap();
        assert_eq!(v["first_finish"]["reason"], json!("permalink_unconfirmed"));
        assert!(v["first_finish"]["first_finish"].is_null());
    }

    #[test]
    fn settle_unparsed_prior_kept_as_raw_string() {
        let c = memdb();
        insert_unknown(&c, 44, "{broken json");
        let out = settle_scan(&c, 44);
        assert_eq!(out["settled"], json!(true), "{out}");
        let receipt: String = c.query_row("SELECT receipt FROM browser_extension_jobs WHERE id=44", [], |r| r.get(0)).unwrap();
        let v: Value = serde_json::from_str(&receipt).unwrap();
        assert_eq!(v["first_finish"]["unparsed_prior"], json!("{broken json"));
    }

    #[test]
    fn settle_confirmed_state_not_overwritten() {
        let c = memdb();
        c.execute("INSERT INTO browser_extension_jobs(id,state,package,day,intent_at,receipt,deadline)
            VALUES(45,'confirmed','{}','2026-12-13','2026-12-13T13:00:00Z','{\"state\":\"confirmed\"}','2026-12-13T14:00:00Z')", []).unwrap();
        let out = settle_scan(&c, 45);
        assert_eq!(out["settled"], json!(false));
        let receipt: String = c.query_row("SELECT receipt FROM browser_extension_jobs WHERE id=45", [], |r| r.get(0)).unwrap();
        assert!(!receipt.contains("first_finish"));
    }

    #[test]
    fn settle_352_rendered_scheme_and_whitespace_single_image_confirms() {
        let c = memdb();
        c.execute("INSERT INTO browser_extension_jobs(id,state,package,day,intent_at,receipt,deadline)
            VALUES(352,'unknown',?1,'2026-12-16','2026-12-16T08:35:24Z',?2,'2026-12-16T09:35:00Z')",
            params![json!({"body":"开源硬件圈的金字招牌终于熬出 1.0 正式版了：comma.ai 旗下的开源驾驶辅助系统 openpilot",
                "fact":"F1","revision":1,"source_task":7,
                "media":{"id":"5c8434ad1cf2238425bcdc73fd0e50875926bf2fc8f91679eca3e6d789a2cfa8","mime":"image/png"}}).to_string(),
                json!({"gen":"postverify-r1","reason":"profile_post_not_verified"}).to_string()]).unwrap();
        let scan = json!({"status_result":{"found":{
            "author":"ymtuanlive","url":"https://x.com/ymtuanlive/status/2133118811200979417",
            "text":"开源硬件圈的金字招牌终于熬出 1.0 正式版了： http:// comma.ai 旗下的开源驾驶辅助系统 openpilot",
            "posted_at":"2026-12-16T08:35:30.000Z","image_count":1,"image_loaded":true}}});
        let packet = json!({"kind":"status_verify","target":{"tweet_rest_id":"2133118811200979417"},
            "fingerprint":"开源硬件圈的金字招牌终于熬出 1.0 正式版了：comma."});
        let out = settle_publish_verify(&c, 352, &scan, &packet, "2026-12-16T08:37:15Z").unwrap();
        assert_eq!(out["settled"], json!(true), "{out}");
        let receipt: String = c.query_row("SELECT receipt FROM browser_extension_jobs WHERE id=352", [], |r| r.get(0)).unwrap();
        let v: Value = serde_json::from_str(&receipt).unwrap();
        assert_eq!(v["published_at"], json!("2026-12-16T08:35:30.000Z"));
        assert_eq!(v["first_finish"]["reason"], json!("profile_post_not_verified"));
    }

    #[test]
    fn settle_365_positives_and_hard_mismatches() {
        let cases: Vec<(i64, Value, &str, i64, bool, bool)> = vec![
            (365, json!({}), "2026-12-13T13:00:05Z", 0, false, true),
            (366, json!({"media":{"id":"abc","mime":"image/png"}}),
                "2026-12-13T13:00:05Z", 0, false, false),
            (367, json!({}), "2026-12-13T12:00:00Z", 0, false, false),
            (368, json!({}), "2026-12-13T13:00:05Z", 0, false, false),
        ];
        for (id, extra, posted, count, loaded, expect) in cases {
            let c = memdb();
            let mut pkg = json!({"body":"正文锚定指纹abcdefghijklmnopqrstuvwxyz",
                "fact":"F1","revision":1,"source_task":7});
            for (k, v) in extra.as_object().unwrap() { pkg[k.clone()] = v.clone(); }
            c.execute("INSERT INTO browser_extension_jobs(id,state,package,day,intent_at,receipt,deadline)
                VALUES(?1,'unknown',?2,'2026-12-13','2026-12-13T13:00:00Z','{}','2026-12-13T14:00:00Z')",
                params![id, pkg.to_string()]).unwrap();
            let mut found = json!({"author":"ymtuanlive",
                "url":format!("https://x.com/ymtuanlive/status/2{id}000000000000000"),
                "text":"正文锚定指纹abcdefghijklmnopqrstuvwxyz","posted_at":posted,
                "image_count":count,"image_loaded":loaded});
            if id == 368 { found["author"] = json!("someone_else"); }
            let scan = json!({"status_result":{"found":found}});
            let packet = if id == 368 {
                json!({"kind":"status_verify","target":{"tweet_rest_id":"2999999999999999999"}})
            } else { json!({"kind":"status_verify"}) };
            let out = settle_publish_verify(&c, id, &scan, &packet, "2026-12-13T13:02:00Z").unwrap();
            assert_eq!(out["settled"], json!(expect), "id={id} out={out}");
        }
    }

    // finish→落库→status_verify 链的裁剪安全性(CTO 12-13 二次评审裁):
    // 超帽回执若唯一 tweet_rest_id 长在末条 mutation 上,裁剪不得把它
    // 弄丢——否则 auto_order 退化到 timeline_scan 甚至指纹不足不下单,
    // 快速核验通道被裁剪亲手掐死。这里走真实 finish 链同源函数组合:
    // cap_receipt_diagnostics 裁剪后交 auto_order_for_unknown 下单。
    #[test]
    fn capped_receipt_keeps_last_mutation_rest_id_for_status_verify() {
        let c = memdb();
        schema(&c).unwrap();
        // 构造最坏载荷:5 条 mutation 每条带超长诊断文本,rest_id 只长
        // 在末条(第 5 条)上;扫描 posts 与 trace 同步顶格,总字节超帽。
        let mutations: Vec<Value> = (0..5).map(|i| {
            let mut m = json!({
                "endpoint":"CreateNoteTweet","query_id":"seOZkIS8AysCGfPo6yYPVA",
                "body":"x".repeat(3000),"request_post_head":"h".repeat(1400),
                "response_body":"r".repeat(3000)
            });
            if i == 4 { m["derived"] = json!({"tweet_rest_id":"2130000000000000123"}); }
            m["response_status"] = json!(200);
            m
        }).collect();
        let receipt = json!({
            "state":"unknown","reason":"profile_post_not_verified","stage":"published_profile",
            "body":"测试正文锚定指纹abcdefghijklmnopqrstuvwxyz",
            "trace":(0..300).map(|i|json!({"step":"profile_rescan_round","round":i,"at":1i64})).collect::<Vec<_>>(),
            "scan":{"marks":[],"posts":(0..20).map(|i|json!({"text":"y".repeat(800),"idx":i})).collect::<Vec<_>>()},
            "mutation_evidence":{"mutations":mutations}
        });
        assert!(receipt.to_string().len() > 48000, "len={}", receipt.to_string().len());
        // finish 链同源裁剪
        let mut capped = receipt.clone();
        crate::extension_jobs::cap_receipt_diagnostics(&mut capped);
        // 极端结构超载时硬错兜底仍在——此时必须裁得进帽。
        assert!(capped.to_string().len() <= 48000, "len={}", capped.to_string().len());
        // 落库往返:finish 处理器把裁剪后回执 r.to_string() 写库,
        // 下游消费端从库里读回再 parse——序列化往返不许丢任何内容。
        c.execute("INSERT INTO browser_extension_jobs(id,state,package,day,intent_at,receipt,deadline)
            VALUES(42,'unknown','{}','2026-12-13','2026-12-13T13:00:00Z',?1,'2026-12-13T14:00:00Z')",
            params![capped.to_string()]).unwrap();
        let stored: String = c.query_row("SELECT receipt FROM browser_extension_jobs WHERE id=42", [], |r| r.get(0)).unwrap();
        let capped: Value = serde_json::from_str(&stored).unwrap();
        // 条目全保:5 条 mutation 一条不少,rest_id 在末条活着。
        let ms = capped["mutation_evidence"]["mutations"].as_array().unwrap();
        assert_eq!(ms.len(), 5, "mutation 条目不得被裁剪丢弃");
        assert_eq!(ms[4]["derived"]["tweet_rest_id"], json!("2130000000000000123"));
        assert_eq!(ms[0]["endpoint"], json!("CreateNoteTweet"), "结构化判定字段不动");
        // 落库→status_verify:auto_order 从裁剪后回执提出 rest_id,下 status_verify 单。
        let package = json!({"body":"测试正文锚定指纹abcdefghijklmnopqrstuvwxyz","fact":"F1","revision":1,"source_task":7});
        let scan_id = auto_order_for_unknown(&c, 42, &package, &capped, "2026-12-13T13:01:00Z").unwrap();
        assert!(scan_id.is_some(), "必须能下单");
        let packet: String = c.query_row(
            "SELECT packet FROM x_read_scan_jobs WHERE id=?1", [scan_id.unwrap()], |r| r.get(0)).unwrap();
        let pv: Value = serde_json::from_str(&packet).unwrap();
        assert_eq!(pv["kind"], json!("status_verify"), "快速通道不许退化成 timeline_scan");
        assert_eq!(pv["url"], json!("https://x.com/ymtuanlive/status/2130000000000000123"));
    }

    #[test]
    fn auto_order_conflict_and_no_id_paths() {
        let c = memdb();
        schema(&c).unwrap();
        let package = json!({"body":"测试正文锚定指纹abcdefghijklmnopqrstuvwxyz"});
        let conflict = json!({"mutation_evidence":{"mutations":[
            {"response_status":200,"derived":{"tweet_rest_id":"2130000000000000111"}},
            {"response_status":200,"derived":{"tweet_rest_id":"2130000000000000222"}}
        ]}});
        assert!(auto_order_for_unknown(&c, 501, &package, &conflict, "2026-12-13T13:01:00Z").unwrap().is_none());
        let cap: i64 = c.query_row("SELECT COUNT(*) FROM x_read_scan_jobs", [], |r| r.get(0)).unwrap();
        assert_eq!(cap, 0, "冲突不得起备用扫描");
        let no_id = json!({"mutation_evidence":{"seen":false,"mutations":[]}});
        let id = auto_order_for_unknown(&c, 502, &package, &no_id, "2026-12-13T13:01:00Z").unwrap().unwrap();
        let packet: String = c.query_row("SELECT packet FROM x_read_scan_jobs WHERE id=?1", [id], |r| r.get(0)).unwrap();
        assert_eq!(serde_json::from_str::<Value>(&packet).unwrap()["kind"], json!("timeline_scan"));
    }
}

