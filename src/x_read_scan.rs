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
    // 串行队列的生产 choke point 是「老 unknown 的 timeline 补扫排在前面,
    // 一张一张 18 分钟深扫,后面的 status_verify 直读永远轮不到」。陈旧
    // publish_verify timeline 单按 12h 决策窗已经不可证,直接跳过到 deadline
    // 过期;publish_verify 的 status_verify 直读快且一锤定音,在同批到期单里
    // 优先于 timeline 深扫。普通人工/读侧扫描仍按 due_at 先进先出。
    Ok(tx.query_row("SELECT x.id FROM x_read_scan_jobs x WHERE x.state='queued'
        AND julianday(x.due_at)<=julianday(?1) AND julianday(x.deadline)>julianday(?1)
        AND NOT EXISTS(
          SELECT 1 FROM browser_extension_jobs b
          WHERE b.id=json_extract(x.packet,'$.target.publish_job_id')
            AND json_extract(x.packet,'$.kind')='timeline_scan'
            AND json_extract(x.packet,'$.target.kind')='publish_verify'
            AND b.intent_at IS NOT NULL
            AND julianday(?1)-julianday(b.intent_at)>0.5)
        ORDER BY CASE WHEN json_extract(x.packet,'$.kind')='status_verify'
            AND json_extract(x.packet,'$.target.kind')='publish_verify' THEN 0 ELSE 1 END,
          x.due_at,x.id LIMIT 1", [at], |r| r.get(0)).optional()?)
}

pub(crate) async fn apply(State(app): State<Arc<App>>, h: HeaderMap, Json(v): Json<Value>) -> ApiResult<Json<Value>> {
    const EXTENSION_ACTIONS: [&str; 3] = ["next", "claim", "finish"];
    let action_field = v["action"].as_str().unwrap_or("");
    if EXTENSION_ACTIONS.contains(&action_field) {
        crate::extension_jobs::host_or_paired(&app, &h)?;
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
                    if settle["settled"] != true && settle["reason"] == "no_candidate" {
                        if let Err(e) = order_followup_for_unknown(&tx, pub_id, &at, true) {
                            event(&tx, Some(id), "auto_retry_error", &json!({
                                "publish_job_id": pub_id, "error": e.to_string()}))?;
                        }
                    }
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

fn parse_rfc3339(s: &str) -> Option<chrono::DateTime<chrono::FixedOffset>> {
    chrono::DateTime::parse_from_rfc3339(s).ok()
}

// 首版 finish 回执的保全规则与 confirmed 结案同构：不嵌套、不覆盖，
// 解析失败也保留原文。absence 结案同样属于终局改写，不能湮灭 unknown 证据。
fn preserved_first_finish(prior: &str) -> Option<Value> {
    match serde_json::from_str::<Value>(prior) {
        Ok(v) if v.is_object() => {
            if v.get("first_finish").is_some() { v.get("first_finish").cloned() }
            else { Some(v.clone()) }
        }
        _ if !prior.is_empty() => Some(json!({"unparsed_prior": prior})),
        _ => None,
    }
}

// timeline 缺席证明只认「扫到了账号主页顶部，且所有可读帖的完整时间戳都
// 早于提交意图」。主页扫描每次在新标签从顶部进入；viewport_cap 只限制向
// 更旧历史滚动，不影响顶部这一阴性证据。任何帖子缺 posted_at、扫描被窗口
// 截止/可见性中断、或扫描本身早于 intent，都不能证明未发布。
fn timeline_absence_evidence(scan: &Value, intent_at: Option<&str>, at: &str) -> Option<Value> {
    let stop = scan["stop_reason"].as_str()?;
    if !matches!(stop, "viewport_cap" | "no_new_posts" | "read_complete") { return None; }
    let intent_raw = intent_at?;
    let intent_t = parse_rfc3339(intent_raw)?;
    let scanned_t = parse_rfc3339(at)?;
    if scanned_t < intent_t { return None; }
    let posts = scan["posts"].as_array().filter(|posts| !posts.is_empty())?;
    let mut latest: Option<chrono::DateTime<chrono::FixedOffset>> = None;
    let mut latest_raw = "";
    for post in posts {
        let raw = post["posted_at"].as_str()?;
        let posted = parse_rfc3339(raw)?;
        if latest.is_none_or(|current| posted > current) {
            latest = Some(posted);
            latest_raw = raw;
        }
    }
    let latest = latest?;
    if latest >= intent_t { return None; }
    Some(json!({
        "kind": "timeline_top_before_intent",
        "intent_at": intent_raw,
        "scanned_at": at,
        "latest_posted_at": latest_raw,
        "post_count": posts.len(),
        "viewport_count": scan["viewports"].as_array().map_or(0, |v| v.len()),
        "stop_reason": stop,
    }))
}

// 发布核验落账（保守成形）:
// status_verify 路径——帖子存在且作者正确、文本含指纹/正文锚、permalink 独占,落 confirmed;
// timeline_scan 路径——指纹命中的候选帖满足同一组硬条件时同法落账。
// 媒体形状严格的 ordered_media 单不做自动确认(弱核验授权语义不归扫描链裁),
// 候选证据照留——人工或原有 reconcile 通道裁定。
fn settle_publish_verify(tx: &Connection, pub_id: i64, scan: &Value, packet: &Value, at: &str) -> anyhow::Result<Value> {
    let row: Option<(String, String, String, Option<String>, String, String, i64, String)> = tx.query_row(
        "SELECT state,package,day,intent_at,COALESCE(receipt,''),deadline,task,purpose FROM browser_extension_jobs WHERE id=?1",
        [pub_id], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?, r.get(5)?, r.get(6)?, r.get(7)?)) ).optional()?;
    let Some((state, package, day, intent, prior, job_deadline, task, purpose)) = row else {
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
    let mut status_absent = false;
    let mut timeline_absence: Option<Value> = None;
    if packet["kind"].as_str() == Some("status_verify") {
        if let Some(found) = scan["status_result"]["found"].as_object() {
            candidate = Some(Value::Object(found.clone()));
        }
        if scan["status_result"]["absent"] == true { status_absent = true; }
    } else {
        let fp = squash(&fingerprint);
        candidate = scan["posts"].as_array().and_then(|posts| {
            posts.iter().find(|post| {
                squash(post["text"].as_str().unwrap_or("")).contains(&fp)
            }).cloned()
        });
        if candidate.is_none() {
            timeline_absence = timeline_absence_evidence(scan, intent.as_deref(), at);
        }
    }
    let absence_proven = status_absent || timeline_absence.is_some();
    let mut out = json!({"publish_job_id": pub_id, "kind": packet["kind"].clone(),
        "absence_proven": absence_proven, "media_deferred": media_heavy});
    let Some(cand) = candidate else {
        if let Some(evidence) = timeline_absence {
            // timeline 顶部已经覆盖 intent 时刻且没有任何新帖：继续保留 unknown
            // 只会静默损失槽位。这里的 not_submitted 不是「从未点击」的泛化语义，
            // 而是「已点击但公开时间线证成未落地」的安全重排终态；原 unknown
            // 回执完整并入 first_finish，授权退回 authorized 前必须有此硬证据。
            let mut receipt = json!({
                "state": "not_submitted",
                "reason": "publish_absence_proven",
                "absence_proven": true,
                "intent_recorded": true,
                "safe_to_retry": true,
                "body": p["body"].clone(),
                "account": "@ymtuanlive",
                "settled_by": "read_scan_absence",
                "scan_evidence": evidence,
                "settled_at": at,
            });
            if let Some(ff) = preserved_first_finish(&prior) {
                receipt["first_finish"] = ff;
            }
            let changed = tx.execute("UPDATE browser_extension_jobs SET state='not_submitted',receipt=?2
                WHERE id=?1 AND state='unknown'", params![pub_id, receipt.to_string()])?;
            if changed == 1 {
                tx.execute("UPDATE short_schedule_authorizations SET state='authorized'
                    WHERE day=?1 AND fact=?2 AND rev=?3 AND state='extension_dispatch' AND role_task=?4",
                    params![day, p["fact"].as_str().unwrap_or(""), p["revision"].as_i64(),
                        p["source_task"].as_i64()])?;
            }
            out["settled"] = json!(changed == 1);
            out["reason"] = json!("post_absent");
            out["absence_evidence"] = receipt["scan_evidence"].clone();
            return Ok(out);
        }
        out["settled"] = json!(false);
        out["reason"] = json!(if status_absent { "post_absent" } else { "no_candidate" });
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
    let non_media_ok = checks.as_object().is_some_and(|m| m.iter()
        .all(|(k, v)| k == "media_match" || v == &json!(true)));
    out["candidate"] = cand.clone();
    out["checks"] = checks.clone();
    if !all_ok {
        out["settled"] = json!(false);
        // 媒体形状失配必须与「候选证据一般性不符」分开:正文/作者/时间窗/
        // 链接全部吻合而媒体缺失或未加载时,帖子极有可能已发但缺图。
        // 这绝不能靠 timeline 再扫消解,也不是可安全重发的 no_candidate;
        // 终局事件沿用同一 reason,给 canonical 人工对账一个可机器分拣出口。
        if matches!(media_shape,"single_v1"|"pure_text") && !media_ok && non_media_ok {
            out["reason"] = json!("published_media_mismatch");
            out["media_evidence"] = json!({
                "expected_shape": media_shape,
                "observed_image_count": cand["image_count"].clone(),
                "observed_image_loaded": cand["image_loaded"].clone(),
                "candidate_url": url,
                "verify_kind": packet["kind"].clone(),
                "canonical_disposition": "manual_reconcile_required_do_not_repost"
            });
        } else {
            out["reason"] = json!("candidate_checks_failed");
        }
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
    let first_finish = preserved_first_finish(&prior);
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
    let changed = tx.execute("UPDATE browser_extension_jobs SET state='confirmed',receipt=?2 WHERE id=?1 AND state='unknown'",
        params![pub_id, receipt.to_string()])?;
    tx.execute("UPDATE short_schedule_authorizations SET state='confirmed',platform_evidence=?4
        WHERE day=?1 AND fact=?2 AND rev=?3 AND state='extension_dispatch' AND role_task=?5",
        params![day, p["fact"].as_str().unwrap_or(""), p["revision"].as_i64(),
            permalink, p["source_task"].as_i64()])?;
    if changed == 1 && purpose == "publish" {
        crate::publish_closeout::close_confirmed_short_job(tx, task, &receipt, at)?;
    }
    out["settled"] = json!(true);
    out["permalink"] = json!(permalink);
    Ok(out)
}

// ===== unknown 发布单的自动核验下单（item 275 闭环另一半）=====
// 发布单落 unknown 时由 finish 同事务调用:
// - mutation_evidence 已捕到 tweet_rest_id → status_verify 直读单帖（快、准、一锤定音）;
// - 没有 mutation id → timeline_scan 扫账号主页找指纹帖（profile 深扫的实现形态）。
// 去重: 同一 publish_job 已有在途核验单则不重复下单。
const VERIFY_SCAN_MAX_ATTEMPTS: i64 = 6;
const VERIFY_SCAN_RETRY_DELAY_SECONDS: i64 = 20;

fn scan_in_flight(tx: &Connection, pub_id: i64) -> anyhow::Result<Option<i64>> {
    Ok(tx.query_row(
        "SELECT id FROM x_read_scan_jobs WHERE state IN ('queued','claimed')
         AND json_extract(packet,'$.target.publish_job_id')=?1 LIMIT 1",
        [pub_id], |r| r.get(0)).optional()?)
}

// 已有精确 status_verify 在飞时，普通在途去重必须复用它；反之只有
// 无 ID timeline_scan 在飞时，不得挡住 finish/mutation 刚拿到的直读目标。
fn direct_scan_in_flight(tx: &Connection, pub_id: i64) -> anyhow::Result<Option<i64>> {
    Ok(tx.query_row(
        "SELECT id FROM x_read_scan_jobs WHERE state IN ('queued','claimed')
         AND json_extract(packet,'$.target.publish_job_id')=?1
         AND json_extract(packet,'$.target.tweet_rest_id') IS NOT NULL LIMIT 1",
        [pub_id], |r| r.get(0)).optional()?)
}

fn status_id_from_url(url: &str) -> Option<String> {
    let tail = url.split("/status/").nth(1)?;
    let id: String = tail.chars().take_while(|c| c.is_ascii_digit()).collect();
    ((15..=20).contains(&id.len())).then_some(id)
}

fn unknown_package_receipt(tx: &Connection, pub_id: i64) -> anyhow::Result<Option<(Value, Value)>> {
    let row: Option<(String, String)> = tx.query_row(
        "SELECT package,COALESCE(receipt,'') FROM browser_extension_jobs
         WHERE id=?1 AND purpose='publish' AND state='unknown' AND intent_at IS NOT NULL",
        [pub_id], |r| Ok((r.get(0)?, r.get(1)?))).optional()?;
    let Some((package, receipt)) = row else { return Ok(None) };
    let package: Value = serde_json::from_str(&package)?;
    let receipt: Value = serde_json::from_str(&receipt).unwrap_or_else(|_| json!({"unparsed_prior": receipt}));
    Ok(Some((package, receipt)))
}

fn terminal_reconcile_event_exists(tx: &Connection, pub_id: i64) -> anyhow::Result<bool> {
    Ok(tx.query_row("SELECT EXISTS(SELECT 1 FROM x_read_scan_events
        WHERE kind='publish_verify_terminal' AND json_extract(data,'$.publish_job_id')=?1)",
        [pub_id], |r| r.get(0))?)
}

fn verify_scan_attempts(tx: &Connection, pub_id: i64) -> anyhow::Result<i64> {
    Ok(tx.query_row("SELECT COUNT(*) FROM x_read_scan_jobs
        WHERE json_extract(packet,'$.target.publish_job_id')=?1",
        [pub_id], |r| r.get(0))?)
}

type VerifyScanRow = (i64, String, String, Option<String>, String, Option<String>);

fn latest_verify_scan(tx: &Connection, pub_id: i64) -> anyhow::Result<Option<VerifyScanRow>> {
    Ok(tx.query_row("SELECT id,state,ordered_at,finished_at,packet,receipt
        FROM x_read_scan_jobs WHERE json_extract(packet,'$.target.publish_job_id')=?1
        ORDER BY id DESC LIMIT 1", [pub_id], |r| Ok((
            r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?, r.get(5)?))).optional()?)
}

fn verify_retry_waited(row: &VerifyScanRow, at: &str, force: bool) -> bool {
    if force { return true; }
    let Some(now) = parse_rfc3339(at) else { return true };
    let reference = row.3.as_deref().unwrap_or(&row.2);
    let Some(reference) = parse_rfc3339(reference) else { return true };
    reference + chrono::Duration::seconds(VERIFY_SCAN_RETRY_DELAY_SECONDS) <= now
}

fn terminal_verify_event(tx: &Connection, pub_id: i64, reason: &str, detail: Value) -> anyhow::Result<()> {
    if terminal_reconcile_event_exists(tx, pub_id)? { return Ok(()); }
    event(tx, None, "publish_verify_terminal", &json!({
        "publish_job_id": pub_id,
        "reason": reason,
        "detail": detail,
        "terminal_meaning": "automatic evidence is exhausted or contradictory; do not blind-retry or blind-release"
    }))
}

// timeline_scan 补扫的决策窗:扫描最多读 6 个 viewport(几十帖)。intent
// 早到沉出这个窗口后,新扫既证不成缺席(顶帖必然晚于 intent)也够不到
// 候选——补扫纯属浪费,还给平台制造异常滚动行为。mutation 直读
// (status_verify)与帖龄无关,不受此限。
const TIMELINE_VERIFY_HORIZON_SECONDS: i64 = 12 * 3600;

// mutation 取证的直读目标判读(item 274 规则,单一实现供下单与陈旧闸
// 共用):(是否冲突, 直读目标, 全部有效 ID)。冲突=多个不同 ID、成功 ID
// 与错误码同现、或只有 ID 没有 200 成功响应。
fn mutation_rest_id_verdict(receipt: &Value) -> (bool, Option<String>, Vec<String>) {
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
    (conflicting, rest_id, rest_ids.into_iter().collect())
}

#[allow(clippy::too_many_arguments)]
fn order_scan_for_unknown(tx: &Connection, pub_id: i64, package: &Value, receipt: &Value, at: &str,
    max_viewports: u64, retry_of: Option<i64>, due_delay_seconds: i64, ordered_by: &str,
    direct_id_override: Option<&str>) -> anyhow::Result<Option<i64>> {
    settle_expired(tx, at)?;
    let norm = |s: &str| s.split_whitespace().collect::<Vec<_>>().join(" ");
    let body_norm = norm(package["body"].as_str().unwrap_or(""));
    let mut fingerprint: String = body_norm.chars().take(30).collect();
    // item 274:创建响应只能贡献「唯一且可证成功」的直读目标。多个不同
    // ID、成功 ID 与错误码同现、只有 ID 没有 200 成功响应,都按冲突保留
    // 待核;此时不起后台扫描,更不能靠主页候选猜一个 ID 出来。
    let (mut conflicting, mut rest_id, rest_ids) = mutation_rest_id_verdict(receipt);
    if let Some(id) = direct_id_override {
        conflicting = false;
        rest_id = Some(id.to_owned());
    }
    if let Some(existing) = scan_in_flight(tx, pub_id)? {
        // 无直读目标的 timeline 对在途单一律复用；有直读目标时，旧的无 ID
        // timeline 不得挡住精准 status_verify（#350 缺陷 A 的收口）。
        if rest_id.is_none() { return Ok(Some(existing)); }
        if let Some(direct) = direct_scan_in_flight(tx, pub_id)? { return Ok(Some(direct)); }
    }
    let base = parse_rfc3339(at).map(|t| t.with_timezone(&chrono::Utc)).unwrap_or_else(chrono::Utc::now);
    let due_at = (base + chrono::Duration::seconds(due_delay_seconds)).to_rfc3339();
    let deadline = (base + chrono::Duration::minutes(30)).to_rfc3339();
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
    let mut expects_media = package["media"]["id"].is_string()
        || package["images"].as_array().is_some_and(|images| !images.is_empty());
    if direct_id_override.is_some() { expects_media = true; }
    let mut packet = json!({
        "kind": kind, "url": url, "fingerprint": fingerprint,
        "max_viewports": max_viewports.min(6),
        "target": {"publish_job_id": pub_id, "kind": "publish_verify", "expects_media": expects_media},
    });
    if let Some(id) = rest_id {
        packet["target"]["tweet_rest_id"] = json!(id);
    }
    if direct_id_override.is_some() {
        packet["target"]["upgrade_from_timeline_media_pending"] = json!(true);
    }
    if let Some(prior) = retry_of {
        packet["target"]["retry_of"] = json!(prior);
        packet["target"]["verify_attempt"] = json!(verify_scan_attempts(tx, pub_id)? + 1);
    }
    tx.execute("INSERT INTO x_read_scan_jobs(ordered_at,due_at,deadline,packet,state,ordered_by)
        VALUES(?1,?2,?3,?4,'queued',?5)",
        params![at, due_at, deadline, packet.to_string(), ordered_by])?;
    let id = tx.last_insert_rowid();
    event(tx, Some(id), "ordered", &json!({"actor": ordered_by,
        "publish_job_id": pub_id, "packet": packet, "retry_of": retry_of}))?;
    Ok(Some(id))
}

pub(crate) fn auto_order_for_unknown(tx: &Connection, pub_id: i64, package: &Value, receipt: &Value, at: &str) -> anyhow::Result<Option<i64>> {
    order_scan_for_unknown(tx, pub_id, package, receipt, at, 3, None, 0, "auto_unknown_verify", None)
}

// viewport_cap/读取失败后的跟进下单。第一轮仍按 3 个 viewport 控制成本；
// 重试直接扩到协议上限 6。重试单 due_at 后移 20 秒，避免在 X 时间线刚
// 扫描完时贴着打满只读车道；force 只绕过「距离上一单至少 20 秒」的等候，
// 不绕过在途单去重、次数帽或 mutation 冲突闸。
fn order_followup_for_unknown(tx: &Connection, pub_id: i64, at: &str, force: bool) -> anyhow::Result<Option<i64>> {
    // 在途去重留在 order_scan_for_unknown 内按「是否有精准直读目标」分流：
    // 无 ID timeline 可压住无目标补扫，但不得压住 mutation 已给出的 status_verify。
    if terminal_reconcile_event_exists(tx, pub_id)? { return Ok(None); }
    let latest = latest_verify_scan(tx, pub_id)?;
    if let Some(row) = latest.as_ref() {
        if !verify_retry_waited(row, at, force) { return Ok(None); }
    }
    let attempts = verify_scan_attempts(tx, pub_id)?;
    if attempts >= VERIFY_SCAN_MAX_ATTEMPTS {
        terminal_verify_event(tx, pub_id, "verify_scan_attempts_exhausted", json!({"attempts": attempts}))?;
        return Ok(None);
    }
    let intent_at: Option<String> = tx.query_row(
        "SELECT intent_at FROM browser_extension_jobs
         WHERE id=?1 AND purpose='publish' AND state='unknown' AND intent_at IS NOT NULL",
        [pub_id], |r| r.get(0)).optional()?;
    let Some(intent_at) = intent_at else { return Ok(None) };
    let Some((package, receipt)) = unknown_package_receipt(tx, pub_id)? else { return Ok(None) };
    // 陈旧闸门:intent 沉出 timeline_scan 决策窗后,无直读目标的补扫
    // 永远证不成缺席也够不到候选,直接终局挂起等人工,不制造扫描风暴。
    let stale = match (parse_rfc3339(&intent_at), parse_rfc3339(at)) {
        (Some(intent_t), Some(now)) => now - intent_t > chrono::Duration::seconds(TIMELINE_VERIFY_HORIZON_SECONDS),
        _ => false,
    };
    if stale {
        let (_conflict, direct_id, _ids) = mutation_rest_id_verdict(&receipt);
        if direct_id.is_none() {
            terminal_verify_event(tx, pub_id, "verify_evidence_expired", json!({
                "intent_at": intent_at,
                "horizon_seconds": TIMELINE_VERIFY_HORIZON_SECONDS,
                "meaning": "intent 已沉出 timeline_scan 可读窗口,缺席与候选都不可证,且无 status_verify 直读目标"
            }))?;
            return Ok(None);
        }
    }
    let retry_of = latest.as_ref().map(|row| row.0);
    let ordered = order_scan_for_unknown(tx, pub_id, &package, &receipt, at, 6, retry_of,
        VERIFY_SCAN_RETRY_DELAY_SECONDS, "auto_unknown_verify_retry", None)?;
    if ordered.is_none() {
        terminal_verify_event(tx, pub_id, "verify_scan_not_orderable",
            json!({"attempts": attempts, "retry_of": retry_of}))?;
    }
    Ok(ordered)
}

// 单未知发布单的对账推进：先复用最新完成扫描的证据结案（部署后兼容
// 修复前已经跑完的扫描），证据不足才按节律补扫。返回 true 表示本次事务
// 要么改变了发布单/授权，要么补了一张新的核验单。
fn reconcile_unknown_publish_job(tx: &Connection, pub_id: i64, at: &str) -> anyhow::Result<bool> {
    if terminal_reconcile_event_exists(tx, pub_id)? { return Ok(false); }
    let state_receipt: Option<(String, String)> = tx.query_row("SELECT state,COALESCE(receipt,'') FROM browser_extension_jobs
        WHERE id=?1 AND purpose='publish' AND intent_at IS NOT NULL", [pub_id], |r| Ok((r.get(0)?, r.get(1)?))).optional()?;
    let Some((state, receipt_raw)) = state_receipt else { return Ok(false) };
    if state != "unknown" { return Ok(false); }
    let mut direct_upgrade_overrides_inflight = false;
    if scan_in_flight(tx, pub_id)?.is_some() {
        // #350 缺陷 A 的兼容收口：若 finish 已给出唯一直读 ID，而在飞的是
        // 抢跑的无 ID timeline_scan，允许继续补发 status_verify；否则沿用
        // 在途去重，绝不让多张核验单并发打只读车道。
        let receipt: Value = serde_json::from_str(&receipt_raw).unwrap_or_else(|_| json!({}));
        let (conflicting, direct_id, _ids) = mutation_rest_id_verdict(&receipt);
        if conflicting || direct_id.is_none() || direct_scan_in_flight(tx, pub_id)?.is_some() { return Ok(false); }
        direct_upgrade_overrides_inflight = true;
    }
    let latest = latest_verify_scan(tx, pub_id)?;
    if let Some(row) = latest.as_ref() {
        if row.1 == "done" {
            if let Some(receipt_raw) = row.5.as_deref() {
                let receipt: Value = serde_json::from_str(receipt_raw).unwrap_or_else(|_| json!({}));
                if receipt["outcome"] == "read" {
                    let packet: Value = serde_json::from_str(&row.4).unwrap_or_else(|_| json!({}));
                    let scan = receipt["scan"].clone();
                    let settle = settle_publish_verify(tx, pub_id, &scan, &packet, at)?;
                    if settle["settled"] == true {
                        let mut evidence = settle;
                        evidence["scan_job_id"] = json!(row.0);
                        evidence["reconciled_by"] = json!("unknown_publish_sweep");
                        event(tx, Some(row.0), "publish_verify_reconciled", &evidence)?;
                        return Ok(true);
                    }
                    // 明确候选/媒体/冲突类证据不是「再扫一遍」能消解的，保留人工
                    // 对账事件；只有 no_candidate 才进入补扫。
                    if settle["reason"] == "published_media_mismatch" && packet["kind"] == "timeline_scan" {
                        // timeline 的 image_count=0/image_loaded=false 经常是懒加载
                        // 未就绪快照。候选已按正文指纹命中，先把该候选升级为单帖
                        // status_verify；只有完整直读仍缺图才允许 terminal。
                        if let Some((package, receipt)) = unknown_package_receipt(tx, pub_id)? {
                            let (_conflict, mutation_id, _ids) = mutation_rest_id_verdict(&receipt);
                            let candidate_id = settle["candidate"]["url"].as_str().and_then(status_id_from_url);
                            if let Some(direct_id) = mutation_id.or(candidate_id) {
                                if let Some(scan_id) = order_scan_for_unknown(tx, pub_id, &package, &receipt, at, 6,
                                    Some(row.0), VERIFY_SCAN_RETRY_DELAY_SECONDS, "auto_media_pending_status_verify",
                                    Some(&direct_id))? {
                                    event(tx, Some(scan_id), "publish_verify_status_upgrade", &json!({
                                        "publish_job_id": pub_id,
                                        "timeline_scan_job_id": row.0,
                                        "tweet_rest_id": direct_id,
                                        "why": "timeline candidate media observation is pending, not proof of absence"
                                    }))?;
                                    return Ok(true);
                                }
                            }
                        }
                    }
                    if settle["reason"] != "no_candidate" {
                        let terminal_reason = if settle["reason"] == "published_media_mismatch" {
                            "published_media_mismatch"
                        } else {
                            "verify_requires_manual_review"
                        };
                        terminal_verify_event(tx, pub_id, terminal_reason, settle)?;
                        return Ok(false);
                    }
                }
            }
        }
        if !verify_retry_waited(row, at, direct_upgrade_overrides_inflight) { return Ok(false); }
    }
    Ok(order_followup_for_unknown(tx, pub_id, at, direct_upgrade_overrides_inflight)?.is_some())
}

// 业务时钟入口：所有仍处 unknown 的发布单都不能静默挂账。已过 deadline
// 的旧单也走同一入口——deadline 停止的是执行窗，不是对账责任。
pub(crate) fn reconcile_unknown_publish_jobs(tx: &Connection, at: &str) -> anyhow::Result<usize> {
    let ids = {
        let mut st = tx.prepare("SELECT id FROM browser_extension_jobs
            WHERE purpose='publish' AND state='unknown' AND intent_at IS NOT NULL
              AND (receipt IS NOT NULL OR julianday(deadline)<=julianday(?1)
                   OR (julianday(?1)-julianday(intent_at))*86400.0>90.0)
            ORDER BY id")?;
        { let v = st.query_map([at], |r| r.get::<_, i64>(0))?.collect::<rusqlite::Result<Vec<_>>>()?; v }
    };
    let mut changed = 0usize;
    for id in ids {
        if reconcile_unknown_publish_job(tx, id, at)? { changed += 1; }
    }
    Ok(changed)
}

// 写 tick 前的廉价只读预判：存在没有核验单在飞、也没有终局对账标记的
// unknown 发布单，才允许进入写事务。否则健康期不为对账链制造空写。
pub(crate) fn unknown_reconcile_needed(c: &Connection, at: &str) -> anyhow::Result<bool> {
    let ids = {
        let mut st = c.prepare("SELECT id FROM browser_extension_jobs
            WHERE purpose='publish' AND state='unknown' AND intent_at IS NOT NULL
              AND (receipt IS NOT NULL OR julianday(deadline)<=julianday(?1)
                   OR (julianday(?1)-julianday(intent_at))*86400.0>90.0)
            ORDER BY id")?;
        { let v = st.query_map([at], |r| r.get::<_, i64>(0))?.collect::<rusqlite::Result<Vec<_>>>()?; v }
    };
    for id in ids {
        if terminal_reconcile_event_exists(c, id)? { continue; }
        if scan_in_flight(c, id)?.is_some() {
            let receipt_raw: String = c.query_row("SELECT COALESCE(receipt,'') FROM browser_extension_jobs WHERE id=?1",
                [id], |r| r.get(0)).unwrap_or_default();
            let receipt: Value = serde_json::from_str(&receipt_raw).unwrap_or_else(|_| json!({}));
            let (conflicting, direct_id, _ids) = mutation_rest_id_verdict(&receipt);
            if !conflicting && direct_id.is_some() && direct_scan_in_flight(c, id)?.is_none() { return Ok(true); }
            continue;
        }
        let latest = latest_verify_scan(c, id)?;
        let Some(row) = latest else { return Ok(true) };
        if row.1 == "done" || verify_retry_waited(&row, at, false) { return Ok(true); }
    }
    Ok(false)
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
            intent_at TEXT, receipt TEXT, granted_at TEXT, due_at TEXT, deadline TEXT,
            task INTEGER DEFAULT 7, purpose TEXT DEFAULT 'publish'
        )").unwrap();
        c.execute_batch("CREATE TABLE short_schedule_authorizations(
            day TEXT, fact TEXT, rev INTEGER, state TEXT, platform_evidence TEXT, role_task INTEGER
        );
        CREATE TABLE role_work(
            id INTEGER PRIMARY KEY,kind TEXT,state TEXT,result TEXT,artifact TEXT
        );
        CREATE TABLE role_work_events(
            task_id INTEGER NOT NULL,action TEXT NOT NULL,actor TEXT NOT NULL,at TEXT NOT NULL,
            PRIMARY KEY(task_id,action)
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
    fn read_scan_confirmed_closes_publish_role_work_once() {
        let c = memdb();
        insert_unknown(&c, 46, "{}");
        c.execute("INSERT INTO role_work(id,kind,state) VALUES(7,'publish','claimed')", []).unwrap();
        let out = settle_scan(&c, 46);
        assert_eq!(out["settled"], json!(true), "{out}");
        let (state, result, artifact): (String, String, String) = c.query_row(
            "SELECT state,result,artifact FROM role_work WHERE id=7",
            [],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        ).unwrap();
        assert_eq!(state, "received");
        assert_eq!(result, "已发布");
        assert_eq!(artifact, "https://x.com/ymtuanlive/status/1999999999999999999");
        let receives: i64 = c.query_row(
            "SELECT COUNT(*) FROM role_work_events WHERE task_id=7 AND action='receive' AND actor='workbench'",
            [],
            |r| r.get(0),
        ).unwrap();
        assert_eq!(receives, 1);

        let repeat = settle_scan(&c, 46);
        assert_eq!(repeat["settled"], json!(false));
        let receives_after: i64 = c.query_row(
            "SELECT COUNT(*) FROM role_work_events WHERE task_id=7 AND action='receive' AND actor='workbench'",
            [],
            |r| r.get(0),
        ).unwrap();
        assert_eq!(receives_after, 1);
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
        let package = json!({"body":"测试正文锚定指纹abcdefghijklmnopqrstuvwxyz","fact":"F1","revision":1,"source_task":7,
            "media":{"id":"single-sha","mime":"image/png","href":"m"}});
        let scan_id = auto_order_for_unknown(&c, 42, &package, &capped, "2026-12-13T13:01:00Z").unwrap();
        assert!(scan_id.is_some(), "必须能下单");
        let packet: String = c.query_row(
            "SELECT packet FROM x_read_scan_jobs WHERE id=?1", [scan_id.unwrap()], |r| r.get(0)).unwrap();
        let pv: Value = serde_json::from_str(&packet).unwrap();
        assert_eq!(pv["kind"], json!("status_verify"), "快速通道不许退化成 timeline_scan");
        assert_eq!(pv["url"], json!("https://x.com/ymtuanlive/status/2130000000000000123"));
        assert_eq!(pv["target"]["expects_media"], json!(true), "有图发布核验必须驱动扫描端等待媒体");
    }

    #[test]
    fn timeline_top_older_than_intent_proves_absence_and_releases_slot() {
        let c = memdb();
        let prior = json!({"gen":"postverify-r1","reason":"no_progress","stage":"published_profile",
            "mutation_evidence":{"seen":false,"mutations":[]}}).to_string();
        insert_unknown(&c, 720, &prior);
        c.execute("INSERT INTO short_schedule_authorizations(day,fact,rev,state,platform_evidence,role_task)
            VALUES('2026-12-13','F1',1,'extension_dispatch',NULL,7)", []).unwrap();
        let scan = json!({
            "stop_reason":"viewport_cap",
            "viewports":[{"round":0,"post_count":2,"scroll_y":0}],
            "posts":[
                {"author":"ymtuanlive","url":"https://x.com/ymtuanlive/status/1999999999999999998",
                 "text":"别的帖","posted_at":"2026-12-13T12:59:00Z","image_count":0},
                {"author":"ymtuanlive","url":"https://x.com/ymtuanlive/status/1999999999999999997",
                 "text":"更早的帖","posted_at":"2026-12-13T12:49:00Z","image_count":0}
            ]
        });
        let packet = json!({"kind":"timeline_scan","target":{"publish_job_id":720}});
        let out = settle_publish_verify(&c, 720, &scan, &packet, "2026-12-13T13:02:00Z").unwrap();
        assert_eq!(out["settled"], json!(true), "{out}");
        assert_eq!(out["reason"], json!("post_absent"), "{out}");
        let (state, receipt): (String, String) = c.query_row(
            "SELECT state,receipt FROM browser_extension_jobs WHERE id=720", [], |r| Ok((r.get(0)?, r.get(1)?))).unwrap();
        assert_eq!(state, "not_submitted");
        let receipt: Value = serde_json::from_str(&receipt).unwrap();
        assert_eq!(receipt["settled_by"], json!("read_scan_absence"));
        assert_eq!(receipt["absence_proven"], json!(true));
        assert_eq!(receipt["intent_recorded"], json!(true));
        assert_eq!(receipt["safe_to_retry"], json!(true));
        assert_eq!(receipt["scan_evidence"]["latest_posted_at"], json!("2026-12-13T12:59:00Z"));
        assert_eq!(receipt["first_finish"]["reason"], json!("no_progress"));
        let auth: String = c.query_row("SELECT state FROM short_schedule_authorizations WHERE role_task=7", [], |r| r.get(0)).unwrap();
        assert_eq!(auth, "authorized");
    }

    #[test]
    fn viewport_cap_retry_is_ordered_when_top_evidence_cannot_prove_absence() {
        let c = memdb();
        schema(&c).unwrap();
        let prior = json!({"gen":"postverify-r1","reason":"no_progress",
            "mutation_evidence":{"seen":false,"mutations":[]}}).to_string();
        insert_unknown(&c, 720, &prior);
        let scan = json!({
            "stop_reason":"viewport_cap",
            "viewports":[{"round":0,"post_count":1,"scroll_y":0}],
            "posts":[{"author":"ymtuanlive","url":"https://x.com/ymtuanlive/status/1999999999999999998",
                "text":" intent 之后但不含指纹的另一条帖","posted_at":"2026-12-13T13:00:10Z","image_count":0}]
        });
        let packet = json!({"kind":"timeline_scan","max_viewports":3,
            "target":{"publish_job_id":720,"kind":"publish_verify"}});
        c.execute("INSERT INTO x_read_scan_jobs(id,ordered_at,due_at,deadline,packet,state,finished_at,receipt,ordered_by)
            VALUES(189,'2026-12-13T13:00:20Z','2026-12-13T13:00:20Z','2026-12-13T13:30:00Z',?1,'done','2026-12-13T13:01:00Z',?2,'auto_unknown_verify')",
            params![packet.to_string(),json!({"outcome":"read","scan":scan}).to_string()]).unwrap();
        let changed = reconcile_unknown_publish_jobs(&c, "2026-12-13T13:01:25Z").unwrap();
        assert_eq!(changed, 1);
        let (packet, ordered_by): (String, String) = c.query_row(
            "SELECT packet,ordered_by FROM x_read_scan_jobs WHERE state='queued' AND id<>189", [], |r| Ok((r.get(0)?, r.get(1)?))).unwrap();
        let packet: Value = serde_json::from_str(&packet).unwrap();
        assert_eq!(packet["kind"], json!("timeline_scan"));
        assert_eq!(packet["max_viewports"], json!(6), "{packet}");
        assert_eq!(packet["target"]["publish_job_id"], json!(720));
        assert_eq!(packet["target"]["retry_of"], json!(189));
        assert_eq!(ordered_by, "auto_unknown_verify_retry");
    }

    #[test]
    fn deadline_sweep_settles_existing_timeline_absence_without_reordering() {
        let c = memdb();
        schema(&c).unwrap();
        let prior = json!({"gen":"postverify-r1","reason":"no_progress",
            "mutation_evidence":{"seen":false,"mutations":[]}}).to_string();
        insert_unknown(&c, 720, &prior);
        c.execute("INSERT INTO short_schedule_authorizations(day,fact,rev,state,platform_evidence,role_task)
            VALUES('2026-12-13','F1',1,'extension_dispatch',NULL,7)", []).unwrap();
        let scan = json!({
            "stop_reason":"viewport_cap",
            "viewports":[{"round":0,"post_count":1,"scroll_y":0}],
            "posts":[{"author":"ymtuanlive","url":"https://x.com/ymtuanlive/status/1999999999999999998",
                "text":"intent 前最后一帖","posted_at":"2026-12-13T12:59:30Z","image_count":0}]
        });
        let packet = json!({"kind":"timeline_scan","max_viewports":3,
            "target":{"publish_job_id":720,"kind":"publish_verify"}});
        c.execute("INSERT INTO x_read_scan_jobs(id,ordered_at,due_at,deadline,packet,state,finished_at,receipt,ordered_by)
            VALUES(189,'2026-12-13T13:00:20Z','2026-12-13T13:00:20Z','2026-12-13T13:30:00Z',?1,'done','2026-12-13T13:01:00Z',?2,'auto_unknown_verify')",
            params![packet.to_string(),json!({"outcome":"read","scan":scan}).to_string()]).unwrap();
        let changed = reconcile_unknown_publish_jobs(&c, "2026-12-13T14:00:01Z").unwrap();
        assert_eq!(changed, 1);
        let state: String = c.query_row("SELECT state FROM browser_extension_jobs WHERE id=720", [], |r| r.get(0)).unwrap();
        assert_eq!(state, "not_submitted");
        let queued: i64 = c.query_row("SELECT COUNT(*) FROM x_read_scan_jobs WHERE state='queued'", [], |r| r.get(0)).unwrap();
        assert_eq!(queued, 0, "既有证据已能结案时不得再扫");
        let auth: String = c.query_row("SELECT state FROM short_schedule_authorizations WHERE role_task=7", [], |r| r.get(0)).unwrap();
        assert_eq!(auth, "authorized");
    }

    #[test]
    fn stale_intent_timeline_scan_is_not_ordered_and_goes_terminal() {
        // 部署后 sweep 会遇见积压在 unknown 的历史单：intent 早已沉到时间线
        // 深处,新扫既证不成缺席(顶帖必然比 intent 新)也够不到候选——补扫是
        // 纯浪费且给平台制造异常滚动。必须直接终局挂起,一单都不得下。
        let c = memdb();
        schema(&c).unwrap();
        let prior = json!({"gen":"postverify-r1","reason":"no_progress",
            "mutation_evidence":{"seen":false,"mutations":[]}}).to_string();
        insert_unknown(&c, 517, &prior);
        let changed = reconcile_unknown_publish_jobs(&c, "2026-12-14T15:30:00Z").unwrap();
        assert_eq!(changed, 0, "陈旧 intent 不得补扫");
        let scans: i64 = c.query_row("SELECT COUNT(*) FROM x_read_scan_jobs", [], |r| r.get(0)).unwrap();
        assert_eq!(scans, 0, "陈旧 intent 一张 scan 都不许下");
        let terminal: Option<String> = c.query_row(
            "SELECT json_extract(data,'$.reason') FROM x_read_scan_events WHERE kind='publish_verify_terminal'",
            [], |r| r.get(0)).optional().unwrap();
        assert_eq!(terminal.as_deref(), Some("verify_evidence_expired"), "必须留下终局挂起证据");
        let state: String = c.query_row("SELECT state FROM browser_extension_jobs WHERE id=517", [], |r| r.get(0)).unwrap();
        assert_eq!(state, "unknown", "终局挂起不是结案:状态保持 unknown 等人工");
        // 幂等:第二轮 sweep 不重复写事件、不下单。
        let changed2 = reconcile_unknown_publish_jobs(&c, "2026-12-14T15:31:00Z").unwrap();
        assert_eq!(changed2, 0);
        let events: i64 = c.query_row("SELECT COUNT(*) FROM x_read_scan_events WHERE kind='publish_verify_terminal'", [], |r| r.get(0)).unwrap();
        assert_eq!(events, 1);
    }

    #[test]
    fn stale_intent_with_direct_mutation_id_still_orders_status_verify() {
        // 陈旧只对 timeline_scan 成立:mutation 取证给出唯一成功 ID 时,
        // status_verify 直读单帖与帖龄无关,任何时刻都是决定性证据。
        let c = memdb();
        schema(&c).unwrap();
        let prior = json!({"gen":"postverify-r1","reason":"no_progress",
            "mutation_evidence":{"seen":true,"mutations":[
                {"response_status":200,"derived":{"tweet_rest_id":"2130000000000000123"}}
            ]}}).to_string();
        insert_unknown(&c, 518, &prior);
        let changed = reconcile_unknown_publish_jobs(&c, "2026-12-14T15:30:00Z").unwrap();
        assert_eq!(changed, 1, "直读目标不受陈旧闸限制");
        let packet: String = c.query_row("SELECT packet FROM x_read_scan_jobs WHERE state='queued'", [], |r| r.get(0)).unwrap();
        let packet: Value = serde_json::from_str(&packet).unwrap();
        assert_eq!(packet["kind"], json!("status_verify"));
        assert_eq!(packet["url"], json!("https://x.com/ymtuanlive/status/2130000000000000123"));
    }

    #[test]
    fn fresh_intent_without_prior_scan_still_orders_timeline_scan() {
        // 新鲜 intent(12h  horizons 内)没有既有扫描时仍按节律补扫——
        // 顶部缺席证明与候选发现在这个窗口内都还可能成立。
        let c = memdb();
        schema(&c).unwrap();
        let prior = json!({"gen":"postverify-r1","reason":"no_progress",
            "mutation_evidence":{"seen":false,"mutations":[]}}).to_string();
        insert_unknown(&c, 519, &prior);
        let changed = reconcile_unknown_publish_jobs(&c, "2026-12-13T15:30:00Z").unwrap();
        assert_eq!(changed, 1);
        let packet: String = c.query_row("SELECT packet FROM x_read_scan_jobs WHERE state='queued'", [], |r| r.get(0)).unwrap();
        assert_eq!(serde_json::from_str::<Value>(&packet).unwrap()["kind"], json!("timeline_scan"));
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

    fn insert_single_unknown(c: &Connection, id: i64) {
        c.execute("INSERT INTO browser_extension_jobs(id,state,package,day,intent_at,receipt,deadline)
            VALUES(?1,'unknown',?2,'2026-12-13','2026-12-13T13:00:00Z','{}','2026-12-13T14:00:00Z')",
            params![id, json!({"body":"单图正文锚定指纹abcdefghijklmnopqrstuvwxyz","fact":"F1","revision":1,"source_task":7,
                "media":{"id":"single-sha","mime":"image/png","href":"m"}}).to_string()]).unwrap();
    }

    fn single_media_mismatch_scan() -> Value {
        json!({"status_result":{"found":{"author":"ymtuanlive",
            "url":"https://x.com/ymtuanlive/status/2130000000000000123",
            "text":"单图正文锚定指纹abcdefghijklmnopqrstuvwxyz 后续内容",
            "posted_at":"2026-12-13T13:00:05Z","image_count":0,"image_loaded":false}}})
    }

    #[test]
    fn single_media_mismatch_is_distinguishable_not_generic_candidate_failure() {
        let c = memdb();
        insert_single_unknown(&c, 730);
        let packet = json!({"kind":"status_verify","target":{"publish_job_id":730,"tweet_rest_id":"2130000000000000123"}});
        let out = settle_publish_verify(&c, 730, &single_media_mismatch_scan(), &packet, "2026-12-13T13:02:00Z").unwrap();
        assert_eq!(out["settled"], json!(false));
        assert_eq!(out["reason"], json!("published_media_mismatch"), "{out}");
        assert_eq!(out["checks"]["media_match"], json!(false));
        assert_eq!(out["media_evidence"]["expected_shape"], json!("single_v1"));
    }

    #[test]
    fn media_mismatch_reconcile_terminal_keeps_distinguishable_reason() {
        let c = memdb();
        schema(&c).unwrap();
        insert_single_unknown(&c, 741);
        let packet = json!({"kind":"status_verify","target":{"publish_job_id":741,"tweet_rest_id":"2130000000000000123"}});
        c.execute("INSERT INTO x_read_scan_jobs(id,ordered_at,due_at,deadline,packet,state,finished_at,receipt,ordered_by)
            VALUES(191,'2026-12-13T13:00:20Z','2026-12-13T13:00:20Z','2026-12-13T13:30:00Z',?1,'done','2026-12-13T13:01:00Z',?2,'auto_unknown_verify')",
            params![packet.to_string(),json!({"outcome":"read","scan":single_media_mismatch_scan()}).to_string()]).unwrap();
        let changed = reconcile_unknown_publish_jobs(&c, "2026-12-13T14:00:01Z").unwrap();
        assert_eq!(changed, 0, "媒体失配不得靠补扫或状态改写消化");
        let terminal: Option<String> = c.query_row(
            "SELECT json_extract(data,'$.reason') FROM x_read_scan_events WHERE kind='publish_verify_terminal'",
            [], |r| r.get(0)).optional().unwrap();
        assert_eq!(terminal.as_deref(), Some("published_media_mismatch"));
        let detail_reason: Option<String> = c.query_row(
            "SELECT json_extract(data,'$.detail.reason') FROM x_read_scan_events WHERE kind='publish_verify_terminal'",
            [], |r| r.get(0)).optional().unwrap();
        assert_eq!(detail_reason.as_deref(), Some("published_media_mismatch"));
    }

    #[test]
    fn sweep_does_not_race_finish_before_receipt_exists() {
        let c = memdb();
        schema(&c).unwrap();
        c.execute("INSERT INTO browser_extension_jobs(id,state,package,day,intent_at,receipt,deadline)
            VALUES(810,'unknown',?1,'2026-12-13','2026-12-13T13:00:00Z',NULL,'2026-12-13T14:00:00Z')",
            [json!({"body":"测试正文锚定指纹abcdefghijklmnopqrstuvwxyz","fact":"F1","revision":1,"source_task":7}).to_string()]).unwrap();
        let changed = reconcile_unknown_publish_jobs(&c, "2026-12-13T13:00:01Z").unwrap();
        assert_eq!(changed, 0, "finish 尚未落库时 sweep 不得抢跑退化 timeline_scan");
        let scans: i64 = c.query_row("SELECT COUNT(*) FROM x_read_scan_jobs", [], |r| r.get(0)).unwrap();
        assert_eq!(scans, 0);
        let changed = reconcile_unknown_publish_jobs(&c, "2026-12-13T13:01:31Z").unwrap();
        assert_eq!(changed, 1, "finish 宽限期过后才允许 sweep 接管");
    }

    #[test]
    fn mutation_direct_id_overrides_inflight_blind_timeline_scan() {
        let c = memdb();
        schema(&c).unwrap();
        let receipt = json!({"gen":"postverify-r1","reason":"original_media_unconfirmed",
            "mutation_evidence":{"seen":true,"mutations":[
                {"response_status":200,"derived":{"tweet_rest_id":"2130000000000000456"}}
            ]}}).to_string();
        c.execute("INSERT INTO browser_extension_jobs(id,state,package,day,intent_at,receipt,deadline)
            VALUES(812,'unknown',?1,'2026-12-13','2026-12-13T13:00:00Z',?2,'2026-12-13T14:00:00Z')",
            params![json!({"body":"直读优先正文锚定指纹abcdefghijklmnopqrstuvwxyz","fact":"F1","revision":1,"source_task":7,
                "media":{"id":"single-sha","mime":"image/png","href":"m"}}).to_string(),receipt]).unwrap();
        let blind = json!({"kind":"timeline_scan","url":"https://x.com/ymtuanlive","fingerprint":"直读优先正文锚定指纹",
            "target":{"publish_job_id":812,"kind":"publish_verify"}});
        c.execute("INSERT INTO x_read_scan_jobs(ordered_at,due_at,deadline,packet,state,ordered_by)
            VALUES('2026-12-13T13:00:00Z','2026-12-13T13:00:00Z','2026-12-13T13:30:00Z',?1,'claimed','auto_unknown_verify')",
            [blind.to_string()]).unwrap();
        assert!(unknown_reconcile_needed(&c, "2026-12-13T13:00:01Z").unwrap(),
            "写事务前预判不得被无 ID timeline 在途单蒙蔽");
        let changed = reconcile_unknown_publish_jobs(&c, "2026-12-13T13:00:01Z").unwrap();
        assert_eq!(changed, 1, "拿到唯一 mutation rest_id 后不得被无 ID timeline 在途单压住");
        let packet: String = c.query_row("SELECT packet FROM x_read_scan_jobs WHERE state='queued'", [], |r| r.get(0)).unwrap();
        let packet: Value = serde_json::from_str(&packet).unwrap();
        assert_eq!(packet["kind"], json!("status_verify"));
        assert_eq!(packet["target"]["tweet_rest_id"], json!("2130000000000000456"));
    }

    #[test]
    fn timeline_media_pending_upgrades_to_status_verify_instead_of_terminal() {
        let c = memdb();
        schema(&c).unwrap();
        let prior = json!({"gen":"postverify-r1","reason":"original_media_unconfirmed"}).to_string();
        c.execute("INSERT INTO browser_extension_jobs(id,state,package,day,intent_at,receipt,deadline)
            VALUES(811,'unknown',?1,'2026-12-13','2026-12-13T13:00:00Z',?2,'2026-12-13T14:00:00Z')",
            params![json!({"body":"单图正文锚定指纹abcdefghijklmnopqrstuvwxyz","fact":"F1","revision":1,"source_task":7,
                "media":{"id":"single-sha","mime":"image/png","href":"m"}}).to_string(),prior]).unwrap();
        let scan = json!({"posts":[{"author":"ymtuanlive",
            "url":"https://x.com/ymtuanlive/status/2130000000000000123",
            "text":"单图正文锚定指纹abcdefghijklmnopqrstuvwxyz 后续内容",
            "posted_at":"2026-12-13T13:00:05Z","image_count":0,"image_loaded":false}]});
        let packet = json!({"kind":"timeline_scan","target":{"publish_job_id":811,"kind":"publish_verify"}});
        c.execute("INSERT INTO x_read_scan_jobs(id,ordered_at,due_at,deadline,packet,state,finished_at,receipt,ordered_by)
            VALUES(192,'2026-12-13T13:00:20Z','2026-12-13T13:00:20Z','2026-12-13T13:30:00Z',?1,'done','2026-12-13T13:01:00Z',?2,'auto_unknown_verify')",
            params![packet.to_string(),json!({"outcome":"read","scan":scan}).to_string()]).unwrap();
        let changed = reconcile_unknown_publish_jobs(&c, "2026-12-13T13:01:25Z").unwrap();
        assert_eq!(changed, 1, "timeline 瞬态缺图必须升级直读而不是终局");
        let terminal: i64 = c.query_row("SELECT COUNT(*) FROM x_read_scan_events WHERE kind='publish_verify_terminal'", [], |r| r.get(0)).unwrap();
        assert_eq!(terminal, 0);
        let packet: String = c.query_row("SELECT packet FROM x_read_scan_jobs WHERE state='queued' AND id<>192", [], |r| r.get(0)).unwrap();
        let packet: Value = serde_json::from_str(&packet).unwrap();
        assert_eq!(packet["kind"], json!("status_verify"), "{packet}");
        assert_eq!(packet["target"]["tweet_rest_id"], json!("2130000000000000123"));
        assert_eq!(packet["target"]["expects_media"], json!(true),
            "媒体 pending 升级单必须让扫描端等待懒加载配图");
    }

    #[test]
    fn stale_timeline_verify_scan_never_heads_reconcile_queue() {
        let c = memdb();
        schema(&c).unwrap();
        insert_unknown(&c, 800, "{}");
        let stale_packet = json!({"kind":"timeline_scan","target":{"publish_job_id":800,"kind":"publish_verify"}});
        let fresh_packet = json!({"kind":"timeline_scan","url":"https://x.com/ymtuanlive","target":{"kind":"manual"}});
        c.execute("INSERT INTO x_read_scan_jobs(id,ordered_at,due_at,deadline,packet,state,ordered_by)
            VALUES(201,'2026-12-14T00:00:00Z','2026-12-14T01:00:00Z','2026-12-14T02:30:00Z',?1,'queued','auto_unknown_verify_retry')",
            [stale_packet.to_string()]).unwrap();
        c.execute("INSERT INTO x_read_scan_jobs(id,ordered_at,due_at,deadline,packet,state,ordered_by)
            VALUES(202,'2026-12-14T00:10:00Z','2026-12-14T01:10:00Z','2026-12-14T02:30:00Z',?1,'queued','manual')",
            [fresh_packet.to_string()]).unwrap();
        assert_eq!(next_queue_entry(&c, "2026-12-14T01:20:00Z").unwrap(), Some(202),
            "陈旧 publish_verify timeline 补扫不得压住整条串行对账队列");
    }
}

