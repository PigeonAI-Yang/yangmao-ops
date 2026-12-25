use crate::{connection, connection_read, invalid, same_host, valid_day, ApiResult, App};
use anyhow::{ensure, Result};
use axum::{
    extract::{Path, State},
    http::{HeaderMap, StatusCode},
    Json,
};
use rusqlite::{params, Connection, OptionalExtension, TransactionBehavior};
use serde_json::{json, Value};
use std::sync::Arc;

const PLATFORMS: [&str; 4] = ["X", "B站", "视频号", "YouTube"];
const DESIGN: &str = "平面设计师";
const EDIT: &str = "剪辑师";
const OUTPUTS: [&str; 6] = ["封面", "配音对齐", "画面", "简体标准", "X版", "繁体YouTube"];
pub fn schema(c: &Connection) -> Result<()> {
    c.execute_batch("CREATE TABLE IF NOT EXISTS daily_production_events(
      day TEXT NOT NULL, seq INTEGER NOT NULL, request_key TEXT NOT NULL,
      at TEXT NOT NULL, request TEXT NOT NULL, snapshot TEXT NOT NULL,
      PRIMARY KEY(day,seq),UNIQUE(day,request_key));
      CREATE TABLE IF NOT EXISTS daily_production_tasks(
      task INTEGER PRIMARY KEY REFERENCES role_work(id),day TEXT NOT NULL, active INTEGER NOT NULL);")?;
    Ok(())
}
fn current(c: &Connection, day: &str) -> Result<Value> {
    let raw: Option<String> = c
        .query_row(
            "SELECT snapshot FROM daily_production_events WHERE day=?1 ORDER BY seq DESC LIMIT 1",
            [day],
            |r| r.get(0),
        )
        .optional()?;
    Ok(match raw {
        Some(s) => serde_json::from_str(&s)?,
        None => json!({"day":day,"seq":0,"status":"未开工","tasks":{},"outputs":{},"platforms":{}}),
    })
}
fn text<'a>(v: &'a Value, key: &str) -> Result<&'a str> {
    v[key]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty() && s.len() <= 4096)
        .ok_or_else(|| anyhow::anyhow!("缺少或过长：{key}"))
}
fn file(v: &Value) -> Result<()> {
    let hash = text(v, "sha256")?;
    ensure!(
        hash.len() == 64 && hash.bytes().all(|x| x.is_ascii_hexdigit()),
        "文件摘要无效"
    );
    text(v, "path")?;
    ensure!(
        hash != "0".repeat(64) && hash != "a".repeat(64),
        "拒绝占位摘要，请登记真实文件 SHA-256"
    );
    Ok(())
}
fn evidence<'a>(v: &'a Value, key: &str) -> Result<&'a str> {
    let value = text(v, key)?;
    ensure!(
        value != "review"
            && value != "self-check"
            && value != "CEO acceptance"
            && value != "实际产物回执"
            && value != "设计/剪辑自查回执",
        "验收或交付证据不足，请填写实际依据"
    );
    Ok(value)
}
fn platform_evidence(platform: &str, evidence: &str) -> Result<()> {
    ensure!(
        evidence.starts_with("http://") || evidence.starts_with("https://"),
        "平台确认必须附有效发布链接或平台凭据"
    );
    let (scheme, rest) = evidence.split_once("://").ok_or_else(|| anyhow::anyhow!("发布链接格式无效"))?;
    ensure!(scheme == "http" || scheme == "https", "发布链接协议无效");
    let authority = rest.split(['/', '?', '#']).next().unwrap_or("").to_ascii_lowercase();
    let host = authority.rsplit('@').next().unwrap_or("");
    let host = host.rsplit_once(':').map(|(h, _)| h).unwrap_or(host);
    let path = rest.find('/').map(|i| &rest[i..]).unwrap_or("");
    ensure!(
        !matches!(host, "example.com" | "localhost" | "127.0.0.1" | "fox.com"),
        "占位链接不能确认平台已发"
    );
    let host_ok = |allowed: &[&str]| allowed.iter().any(|v| host == *v || host.strip_suffix(v).is_some_and(|p| p.ends_with('.')));
    let ok = match platform {
        "X" => host_ok(&["x.com", "twitter.com"])
            && (path.starts_with("/i/web/status/") || path.split('/').nth(2).is_some_and(|seg| seg == "status" && path.split('/').nth(3).is_some_and(|id| id.chars().all(|c| c.is_ascii_digit())))),
        "B站" => host_ok(&["bilibili.com"]) && path.starts_with("/video/"),
        "视频号" => host_ok(&["weixin.qq.com", "wechat.com"]) && path.contains("sph"),
        "YouTube" => (host_ok(&["youtube.com"]) && path.starts_with("/watch"))
            || (host_ok(&["youtu.be"]) && path.len() > 1),
        _ => false,
    };
    ensure!(ok, "平台链接域名、路径或帖子编号与本平台不符，不能确认已发");
    Ok(())
}
fn owner(part: &str) -> &'static str {
    if part == "封面" {
        DESIGN
    } else {
        EDIT
    }
}
fn deps(part: &str) -> &'static [&'static str] {
    match part {
        "简体标准" => &["配音对齐", "画面"],
        "X版" => &["简体标准", "封面"],
        "繁体YouTube" => &["配音对齐", "画面"],
        _ => &[],
    }
}
fn validate_package(day: &str, p: &Value) -> Result<Vec<String>> {
    ensure!(p["day"] == day, "签发业务日不符");
    evidence(p, "approval")?;
    let version = text(p, "revision")?;
    ensure!(
        version
            .strip_prefix("daily-v")
            .and_then(|v| v.parse::<u32>().ok())
            .is_some_and(|n| n > 0),
        "请指定 daily-vN 版本"
    );
    for name in [
        "口播",
        "繁体口播",
        "屏显",
        "繁体屏显",
        "封面文字",
        "繁体封面",
        "简介",
        "素材清单",
    ] {
        file(&p["files"][name])?;
    }
    let rows = p["shots"]
        .as_array()
        .filter(|a| !a.is_empty() && a.len() <= 150)
        .ok_or_else(|| anyhow::anyhow!("缺画面素材清单"))?;
    let mut missing = vec![];
    let mut counts = [0; 3];
    let mut prev = 0;
    for row in rows {
        let segment = text(row, "section")?;
        let i = ["主线", "工具", "社区"]
            .iter()
            .position(|s| *s == segment)
            .ok_or_else(|| anyhow::anyhow!("未知段落"))?;
        ensure!(i >= prev, "顺序应为主线、工具、社区");
        prev = i;
        counts[i] += 1;
        let label = format!("{segment}第{}项", counts[i]);
        if file(&row["image"]).is_err() {
            missing.push(format!("{label} 缺原图 · CEO 协调资料员"))
        }
        if text(row, "line").is_err() {
            missing.push(format!("{label} 缺签发文案 · 写手"))
        }
    }
    if counts[0] == 0 {
        missing.push("主线缺失 · 写手".to_owned())
    }
    if day >= "2026-12-15" {
        for (i, name) in [(1, "工具"), (2, "社区")] {
            if counts[i] < 5 {
                missing.push(format!("{name}第{}至5项缺失 · 写手", counts[i] + 1))
            }
        }
    }
    Ok(missing)
}
fn invalidated(old: &Value, new: &Value) -> Vec<&'static str> {
    let changed = |name: &str| old["files"][name]["sha256"] != new["files"][name]["sha256"];
    let voice = changed("口播");
    let visuals = changed("素材清单") || old["shots"] != new["shots"];
    let cover =
        changed("封面文字") || changed("繁体封面") || old["cover_source"] != new["cover_source"];
    let cn = voice || visuals || changed("屏显");
    let hant = voice || visuals || changed("繁体口播") || changed("繁体屏显");
    OUTPUTS
        .into_iter()
        .zip([cover, voice, visuals, cn, cn || cover, hant])
        .filter_map(|(p, b)| b.then_some(p))
        .collect()
}
fn has_role_event(c: &Connection, task_id: i64, action: &str) -> Result<bool> {
    Ok(c.query_row(
        "SELECT EXISTS(SELECT 1 FROM role_work_events WHERE task_id=?1 AND action=?2)",
        params![task_id, action],
        |r| r.get::<_, i64>(0),
    )? == 1)
}

fn synthetic_claim_info(c: &Connection, task_id: i64, role: &str) -> Result<(String, String)> {
    let claim: (String, String) = c
        .query_row(
            "SELECT actor,at FROM role_work_events WHERE task_id=?1 AND action='claim'",
            [task_id],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()?
        .ok_or_else(|| anyhow::anyhow!("缺少待核实的自动领取事件"))?;
    ensure!(claim.0 == role, "自动领取事件 actor 不符");
    Ok(claim)
}

fn ensure_recoverable_synthetic_claim(
    c: &Connection,
    day: &str,
    s: &Value,
    role: &str,
    task_id: i64,
    claim_at: &str,
) -> Result<()> {
    ensure!(
        s["tasks"][role]["id"].as_i64() == Some(task_id),
        "任务已换版，不能恢复旧单"
    );
    ensure!(
        s["tasks"][role]["state"] == "claimed" && s["tasks"][role]["session"].is_null(),
        "只有无会话的处理中任务可恢复领取"
    );
    let active: i64 = c.query_row(
        "SELECT active FROM daily_production_tasks WHERE task=?1 AND day=?2",
        params![task_id, day],
        |r| r.get(0),
    )?;
    ensure!(active == 1, "任务不再有效，不能恢复领取");
    let work_state: String = c.query_row(
        "SELECT state FROM role_work WHERE id=?1 AND kind='daily_video'",
        [task_id],
        |r| r.get(0),
    )?;
    ensure!(
        work_state == "claimed",
        "岗位单状态已变化，请回读"
    );
    ensure!(
        !has_role_event(c, task_id, "claim_recovered")?,
        "该任务已恢复领取"
    );
    for action in ["checkpoint", "deliver", "receive"] {
        ensure!(!has_role_event(c, task_id, action)?, "该岗已有后续动作，不能恢复领取");
    }
    for part in OUTPUTS {
        if owner(part) == role {
            ensure!(s["outputs"][part].is_null(), "该岗已有产物，不能恢复领取");
        }
    }
    ensure!(
        s["tasks"][role]["preview"].is_null() && s["tasks"][role]["review"].is_null(),
        "该岗已有交付或验收记录，不能恢复领取"
    );
    let revise: Option<(i64, String)> = c
        .query_row(
            "SELECT seq,request FROM daily_production_events WHERE day=?1 AND at=?2",
            params![day, claim_at],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()?;
    let (revise_seq, request) =
        revise.ok_or_else(|| anyhow::anyhow!("自动领取事件不对应任何正式请求"))?;
    let req: Value = serde_json::from_str(&request)?;
    ensure!(req["action"] == "revise", "自动领取不发生在重签时刻");
    let prior: Option<String> = c
        .query_row(
            "SELECT snapshot FROM daily_production_events WHERE day=?1 AND seq=?2",
            params![day, revise_seq - 1],
            |r| r.get(0),
        )
        .optional()?;
    let prior: Value =
        serde_json::from_str(&prior.ok_or_else(|| anyhow::anyhow!("重签前快照缺失"))?)?;
    ensure!(
        prior["tasks"][role]["id"] == task_id
            && prior["tasks"][role]["state"] == "assigned"
            && prior["tasks"][role]["session"].is_null(),
        "重签前并非无会话的待领取任务"
    );
    Ok(())
}

fn assign(c: &Connection, s: &mut Value, role: &str, at: &str) -> Result<()> {
    let day = text(s, "day")?.to_owned();
    let revision = text(&s["package"], "revision")?;
    let key = format!("daily:{day}:{}:{role}", s["seq"]);
    if let Some(id) = s["tasks"][role]["id"].as_i64() {
        c.execute(
            "UPDATE daily_production_tasks SET active=0 WHERE task=?1",
            [id],
        )?;
    }
    c.execute("INSERT INTO role_work(day,request_key,kind,title,brief,dispatcher,assignee,recipient,state,created_at)
      VALUES(?1,?2,'daily_video',?3,?4,'CEO',?5,'CEO','assigned',?6)",
      params![day,key,format!("日报 {revision} · {role}"),format!("按 /api/days/{day}/daily-production 当前签发包及缺项继续；在日报协作入口办理，不发布"),role,at])?;
    let id = c.last_insert_rowid();
    c.execute(
        "INSERT INTO role_work_events VALUES(?1,'assign','CEO',?2)",
        params![id, at],
    )?;
    c.execute(
        "INSERT INTO daily_production_tasks VALUES(?1,?2,1)",
        params![id, day],
    )?;
    s["tasks"][role] = json!({"id":id,"state":"assigned"});
    Ok(())
}
fn advance(
    c: &Connection,
    s: &mut Value,
    role: &str,
    action: &str,
    actor: &str,
    at: &str,
) -> Result<()> {
    let t = &mut s["tasks"][role];
    let (before, after) = match action {
        "claim" => ("assigned", "claimed"),
        "deliver" => ("claimed", "delivered"),
        "receive" => ("delivered", "received"),
        _ => anyhow::bail!("未知动作"),
    };
    let id = t["id"]
        .as_i64()
        .ok_or_else(|| anyhow::anyhow!("未知岗位单"))?;
    ensure!(c.execute("UPDATE role_work SET state=?2, result=COALESCE(?4,result) WHERE id=?1 AND state=?3 AND kind='daily_video'",
        params![id,after,before,if action=="deliver"{Some("见本期日报协作交付记录")}else{None}])?==1,"岗位状态已变，请回读");
    c.execute(
        "INSERT INTO role_work_events VALUES(?1,?2,?3,?4)",
        params![id, action, actor, at],
    )?;
    t["state"] = json!(after);
    Ok(())
}
fn register_output(s: &mut Value, part: &str, value: &Value, at: &str, v: &Value, key: &str) -> Result<()> {
    file(value)?;
    let recorded = &s["outputs"][part];
    if !recorded.is_null() {
        ensure!(
            text(&recorded["file"], "sha256")?.eq_ignore_ascii_case(text(value, "sha256")?),
            "{part} 已登记其他文件，请由原领取会话更正产物"
        );
        return Ok(());
    }
    if part == "画面" {
        ensure!(s["missing"].as_array().is_some_and(Vec::is_empty), "先补齐画面缺项");
    }
    for d in deps(part) {
        ensure!(!s["outputs"][*d].is_null(), "缺少依赖：{d}");
    }
    s["outputs"][part] = json!({
        "file":value,"revision":s["package"]["revision"],"at":at,"evidence":evidence(v,key)?
    });
    Ok(())
}
fn transact(c: &mut Connection, day: &str, v: Value) -> Result<Value> {
    let tx = c.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let request = text(&v, "request_key")?;
    let action = text(&v, "action")?;
    let actor = text(&v, "actor")?;
    let mut s = current(&tx, day)?;
    let prior: Option<String> = tx
        .query_row(
            "SELECT request FROM daily_production_events WHERE day=?1 AND request_key=?2",
            params![day, request],
            |r| r.get(0),
        )
        .optional()?;
    if let Some(raw) = prior {
        ensure!(
            serde_json::from_str::<Value>(&raw)? == v,
            "同一请求编号不可用于不同内容"
        );
        return Ok(s);
    }
    ensure!(
        v["expected_seq"] == s["seq"],
        "进度已变化，请先回读当前版本"
    );
    ensure!(s["status"] != "视频已取消", "视频已取消，不能恢复旧任务");
    let seq = s["seq"].as_i64().unwrap() + 1;
    s["seq"] = json!(seq);
    let at = chrono::Utc::now().to_rfc3339();
    match action {
        "start" | "revise" => {
            ensure!(
                actor == "CEO" && ((action == "start") == (seq == 1)),
                "仅 CEO 可按现有进度开单或修订"
            );
            let p = &v["package"];
            let missing = validate_package(day, p)?;
            if action == "start" {
                ensure!(day >= "2026-12-16", "旧期只回放，不能重派");
                ensure!(v["new_production"] == true, "请确认未走其他派单路径");
                for platform in PLATFORMS {
                    s["platforms"][platform] =
                        json!({"state":"待交付","owner":"站长","archived":false});
                }
            } else {
                ensure!(p != &s["package"], "签发包未变化");
                evidence(p, "approval")?;
                evidence(p, "signoff")?;
                ensure!(
                    p["approval"] != s["package"]["approval"],
                    "改版必须附新的哈基米签发依据"
                );
                ensure!(
                    text(p, "signoff")? != text(&s["package"], "signoff").unwrap_or(""),
                    "拒绝只自增版号的伪造重签"
                );
                ensure!(
                    s["platforms"]
                        .as_object()
                        .unwrap()
                        .values()
                        .all(|p| p["state"] == "待交付"),
                    "有平台已交付，先核对平台，不自动重做"
                );
                let rev = |p: &Value| -> Result<u32> {
                    Ok(text(p, "revision")?.strip_prefix("daily-v")
                        .ok_or_else(|| anyhow::anyhow!("缺少日报签发版本"))?.parse()?)
                };
                ensure!(rev(p)? > rev(&s["package"])?, "修订必须使用更高签发版本");
            }
            let affected = invalidated(&s["package"], p);
            s["package"] = p.clone();
            s["missing"] = json!(missing);
            s["invalidated"] = json!(affected);
            for part in &affected {
                s["outputs"].as_object_mut().unwrap().remove(*part);
            }
            for role in [DESIGN, EDIT] {
                if seq == 1 || affected.iter().any(|p| owner(p) == role) {
                    assign(&tx, &mut s, role, &at)?
                } else if let Some(t) = s["tasks"][role].as_object() {
                    let id = t["id"].as_i64().unwrap_or_default();
                    let active: i64 = tx.query_row(
                        "SELECT active FROM daily_production_tasks WHERE task=?1 AND day=?2",
                        params![id, day],
                        |r| r.get(0),
                    ).unwrap_or(0);
                    ensure!(active == 1, "原岗位单不再有效，不能安全保留");
                }
            }
            s["status"] = json!("制作中");
        }
        "cancel" => {
            ensure!(actor == "CEO", "仅 CEO 记录取消");
            text(&v, "evidence")?;
            s["status"] = json!("视频已取消");
            s["cancel_evidence"] = v["evidence"].clone();
            tx.execute(
                "UPDATE daily_production_tasks SET active=0 WHERE day=?1",
                [day],
            )?;
        }
        _ => {
            ensure!(seq > 1, "尚未建立日报协作");
            if action == "correct_output" {
                let role = text(&v, "role")?;
                let part = text(&v, "part")?;
                ensure!([EDIT, DESIGN].contains(&role) && OUTPUTS.contains(&part) && owner(part) == role,
                    "更正岗位或产物不符");
                ensure!(v["task_id"] == s["tasks"][role]["id"], "任务已换版");
                ensure!(actor == role, "仅原产物岗位可更正");
                let session = text(&v, "session")?;
                ensure!(s["tasks"][role]["session"] == session, "请由原领取会话继续");
                ensure!(!s["outputs"][part].is_null(), "原产物尚未登记");
                file(&v["file"])?;
                let ev = evidence(&v, "evidence")?;
                s["outputs"][part] = json!({"file":v["file"].clone(),"revision":s["package"]["revision"],"at":at,"evidence":ev,"corrected":true});
            } else if action == "platform" {
                let platform = text(&v, "platform")?;
                ensure!(PLATFORMS.contains(&platform), "平台不符");
                let state = text(&v, "state")?;
                ensure!(
                    matches!(state, "已交付" | "已排" | "已确认" | "待核"),
                    "状态不符"
                );
                ensure!(
                    s["tasks"][EDIT]["state"] == "received"
                        && s["tasks"][DESIGN]["state"] == "received",
                    "两岗尚未验收"
                );
                let ev=evidence(&v,"evidence")?;
                let owner=text(&v,"owner")?;
                let editor_task_id=s["tasks"][EDIT]["id"].as_i64().unwrap_or_default();
                let editor_session=s["tasks"][EDIT]["session"].as_str().unwrap_or("").to_owned();
                let row = &mut s["platforms"][platform];
                if state == "已交付" {
                    ensure!(actor == EDIT && owner == EDIT, "剪辑师本人登记归档");
                    let role = text(&v, "role")?;
                    ensure!(role == EDIT, "归档岗位不符");
                    let task_id = v["task_id"].as_i64().unwrap_or_default();
                    ensure!(
                        task_id == editor_task_id,
                        "归档任务已换版"
                    );
                    let session = text(&v, "session")?;
                    ensure!(
                        editor_session == session,
                        "归档会话与当前领取人不一致"
                    );
                    // 剪辑师本人归档与平台结果分开：登记成片归档不需要平台发布回执。
                    row["archived"] = json!(true);
                    row["archive_ref"] = json!(ev);
                    row["archive_at"] = json!(at);
                    row["archive_owner"] = json!(owner);
                    if row["state"] == "待交付" {
                        row["state"] = json!("已交付");
                        row["owner"] = json!(owner);
                    }
                } else if row["state"] == "已确认" {
                    // 已确认平台只能补归档证据，不能降级成待核。
                    ensure!(state == "已确认", "平台已确认，不能改回待核");
                    platform_evidence(platform, ev)?;
                } else {
                    ensure!(actor == "CEO", "仅 CEO 核对平台回执");
                    ensure!(matches!(state, "已排" | "已确认" | "待核"), "状态不符");
                    if state == "已确认" {
                        platform_evidence(platform, ev)?;
                    }
                    if state == "已确认" {
                        row["confirmed_at"] = json!(at);
                    }
                    row["state"] = json!(state);
                    row["owner"] = json!(owner);
                    row["evidence"] = json!(ev);
                }
            } else {
                let role = text(&v, "role")?;
                ensure!(
                    [EDIT, DESIGN].contains(&role) && v["task_id"] == s["tasks"][role]["id"],
                    "任务已换版"
                );
                ensure!(
                    actor == if action == "receive" { "CEO" } else { role },
                    "经办角色不符"
                );
                if action == "correct_session" {
                    let previous = text(&v, "previous_session")?;
                    let session = text(&v, "session")?;
                    let ev = evidence(&v, "evidence")?;
                    let task = &s["tasks"][role];
                    ensure!(task["state"] == "claimed" && task["session"] == previous
                        && session != previous, "请核对原领取记录");
                    ensure!(OUTPUTS.iter().all(|part| owner(part) != role || s["outputs"][*part].is_null()),
                        "已有制作成果，请由原领取会话继续");
                    s["tasks"][role]["session"] = json!(session);
                    s["tasks"][role]["session_correction"] =
                        json!({"actor":role,"at":at,"previous_session":previous,"evidence":ev});
                } else if action == "claim_recover" {
                    let session = text(&v, "session")?;
                    let ev = evidence(&v, "evidence")?;
                    let task_id = s["tasks"][role]["id"].as_i64().unwrap_or_default();
                    let (_, claim_at) = synthetic_claim_info(&tx, task_id, role)?;
                    ensure_recoverable_synthetic_claim(&tx, day, &s, role, task_id, &claim_at)?;
                    tx.execute(
                        "DELETE FROM role_work_events WHERE task_id=?1 AND action='claim'",
                        [task_id],
                    )?;
                    tx.execute(
                        "INSERT INTO role_work_events(task_id,action,actor,at) VALUES(?1,'claim_recovered',?2,?3)",
                        params![task_id, role, claim_at],
                    )?;
                    s["tasks"][role]["session"] = json!(session);
                    s["tasks"][role]["claim_recovery"] = json!({"actor":role,"at":at,"evidence":ev});
                } else if action == "receive" {
                    let checks = &v["checks"];
                    let required: &[&str] = if role == EDIT {
                        &[
                            "开场","工具转社区","结尾","简繁","字幕下划线","口播同步","手机可读","三版成片","原图与文案"
                        ]
                    } else {
                        &["文字", "形象", "比例"]
                    };
                    for name in required {
                        ensure!(checks[*name] == true, "尚未核实：{name}")
                    }
                    s["tasks"][role]["review"] = json!(evidence(&v, "evidence")?);
                    advance(&tx, &mut s, role, action, actor, &at)?;
                } else if action == "claim" {
                    let session = text(&v, "session")?;
                    advance(&tx, &mut s, role, action, actor, &at)?;
                    s["tasks"][role]["session"] = json!(session);
                } else {
                    let session = text(&v, "session")?;
                    ensure!(
                        s["tasks"][role]["state"] == "claimed"
                            && s["tasks"][role]["session"] == session,
                        "请由原领取会话继续"
                    );
                    if action == "checkpoint" {
                        let part = text(&v, "part")?;
                        ensure!(
                            OUTPUTS.contains(&part) && owner(part) == role,
                            "产物岗位不符"
                        );
                        let value = v["checkpoint_files"].get(part).unwrap_or(&v["file"]);
                        register_output(&mut s, part, value, &at, &v, "evidence")?;
                    } else {
                        ensure!(action == "deliver", "未知操作");
                        for part in OUTPUTS {
                            if owner(part) == role {
                                // OUTPUTS orders the dependencies before their consumers.
                                if let Some(value) = v["checkpoint_files"].get(part) {
                                    register_output(&mut s, part, value, &at, &v, "checkpoint_evidence")?;
                                }
                                ensure!(!s["outputs"][part].is_null(), "缺少产物：{part}")
                            }
                        }
                        s["tasks"][role]["preview"] = json!(text(&v, "preview")?);
                        evidence(&v, "evidence")?;
                        advance(&tx, &mut s, role, action, actor, &at)?;
                    }
                }
            }
        }
    }
    if s["status"] != "视频已取消"
        && s["tasks"][EDIT]["state"] == "received"
        && s["tasks"][DESIGN]["state"] == "received"
    {
        s["status"] = json!("制作已验收")
    }
    s["updated_at"] = json!(at);
    tx.execute(
        "INSERT INTO daily_production_events VALUES(?1,?2,?3,?4,?5,?6)",
        params![day, seq, request, at, v.to_string(), s.to_string()],
    )?;
    tx.commit()?;
    Ok(s)
}
pub async fn read(
    State(app): State<Arc<App>>,
    Path(day): Path<String>,
    h: HeaderMap,
) -> ApiResult<Json<Value>> {
    same_host(&app, &h)?;
    valid_day(&day)?;
    let c = connection_read(&app.db)?;
    Ok(Json(current(&c, &day)?))
}
pub async fn apply(
    State(app): State<Arc<App>>,
    Path(day): Path<String>,
    h: HeaderMap,
    Json(v): Json<Value>,
) -> ApiResult<Json<Value>> {
    same_host(&app, &h)?;
    valid_day(&day)?;
    if !app.daily || app.observation().replay {
        return Err(invalid(StatusCode::FORBIDDEN, "只读工作台"));
    }
    let mut c = connection(&app.db)?;
    transact(&mut c, &day, v)
        .map(Json)
        .map_err(|e| invalid(StatusCode::CONFLICT, &e.to_string()))
}
pub async fn preview(
    State(app): State<Arc<App>>,
    h: HeaderMap,
    Json(p): Json<Value>,
) -> ApiResult<Json<Value>> {
    same_host(&app, &h)?;
    let placeholders = ["口播", "繁体口播", "屏显", "繁体屏显", "封面文字", "繁体封面", "简介", "素材清单"]
        .into_iter()
        .filter(|n| {
            let hash = p["files"][*n]["sha256"].as_str().unwrap_or("");
            hash == "0".repeat(64) || hash == "a".repeat(64)
        })
        .collect::<Vec<_>>();
    if !placeholders.is_empty() {
        return Err(invalid(StatusCode::CONFLICT, "拒绝全零或模拟占位摘要"));
    }
    let day = text(&p, "day")?.to_owned();
    let missing = validate_package(&day, &p)?;
    Ok(Json(json!({"day":day,"missing":missing,"placeholders":placeholders})))
}
#[cfg(test)]
mod tests {
    use super::*;
    const DAY: &str = "2026-12-16";
    fn fixture() -> (Connection, Value) {
        let mut db = Connection::open_in_memory().unwrap();
        crate::work_handoffs::schema(&db).unwrap();
        let f = json!({"path":"fixture","sha256":"1".repeat(64)});
        let mut p = json!({"day":DAY,"revision":"daily-v1","approval":"signed message","signoff":"signed message v1","shots":[]});
        for k in [
            "口播",
            "繁体口播",
            "屏显",
            "繁体屏显",
            "封面文字",
            "繁体封面",
            "简介",
            "素材清单",
        ] {
            p["files"][k] = f.clone();
        }
        for section in ["主线", "工具", "社区"] {
            for i in 1..=5 {
                p["shots"]
                    .as_array_mut()
                    .unwrap()
                    .push(json!({"section":section,"image":f,"line":format!("{section}{i}")}));
            }
        }
        let req = json!({"action":"start","actor":"CEO","expected_seq":0,"request_key":"start","new_production":true,"package":p});
        let s = transact(&mut db, DAY, req.clone()).unwrap();
        assert_eq!(s, transact(&mut db, DAY, req).unwrap());
        assert_eq!(
            db.query_row("SELECT COUNT(*) FROM role_work", [], |r| r.get::<_, i64>(0))
                .unwrap(),
            2
        );
        (db, s)
    }
    fn step(db: &mut Connection, s: &Value, action: &str, role: &str, part: &str) -> Value {
        let mut v = json!({"action":action,"role":role,"task_id":s["tasks"][role]["id"],"session":"A","part":part,"actor":if action=="receive"{"CEO"}else{role},"expected_seq":s["seq"],"request_key":format!("k{}",s["seq"]),"evidence":"fixture evidence","preview":"fixture preview","file":{"path":part,"sha256":"c".repeat(64)}});
        for k in [
            "文字",
            "形象",
            "比例",
            "开场",
            "工具转社区",
            "结尾",
            "简繁",
            "字幕下划线",
            "口播同步",
            "手机可读",
            "三版成片",
            "原图与文案",
        ] {
            v["checks"][k] = json!(true)
        }
        transact(db, DAY, v).unwrap()
    }
    #[test]
    fn concurrent_work_resume_cancel() {
        let (mut db, mut s) = fixture();
        s = step(&mut db, &s, "claim", EDIT, "");
        s = step(&mut db, &s, "checkpoint", EDIT, "配音对齐");
        assert_eq!(current(&db, DAY).unwrap(), s);
        let mut p = s["package"].clone();
        p["revision"] = json!("daily-v2");
        p["approval"] = json!("revised signed message");
        p["signoff"] = json!("revised signed message v2");
        p["shots"][0]["image"] = Value::Null;
        s=transact(&mut db,DAY,json!({"actor":"CEO","action":"revise","request_key":"r","expected_seq":s["seq"],"package":p})).unwrap();
        assert!(s["outputs"]["配音对齐"].is_object());
        assert_eq!(s["missing"].as_array().unwrap().len(), 1);
        let closed=transact(&mut db,DAY,json!({"actor":"CEO","action":"cancel","request_key":"c","expected_seq":s["seq"],"evidence":"owner"})).unwrap();
        assert!(transact(&mut db,DAY,json!({"actor":"CEO","action":"revise","request_key":"later","expected_seq":closed["seq"],"package":p})).is_err());
        assert_eq!(
            db.query_row(
                "SELECT COUNT(*) FROM daily_production_tasks WHERE active=1",
                [],
                |r| r.get::<_, i64>(0)
            )
            .unwrap(),
            0
        );
    }
    #[test]
    fn daily_checkpoint_and_delivery_accept_only_the_registered_bytes() {
        let (mut db, mut s) = fixture();
        s = step(&mut db, &s, "claim", EDIT, "");
        s = step(&mut db, &s, "checkpoint", EDIT, "配音对齐");
        let alternate = json!({"path":"other","sha256":"d".repeat(64)});
        let mut req = json!({"action":"checkpoint","role":EDIT,"actor":EDIT,
            "task_id":s["tasks"][EDIT]["id"],"expected_seq":s["seq"],"request_key":"another",
            "session":"A","part":"配音对齐","file":alternate,"evidence":"fixture evidence"});
        assert!(transact(&mut db,DAY,req.clone()).unwrap_err().to_string().contains("其他文件"));
        req["action"] = json!("deliver");
        req["preview"] = json!("review.mp4");
        req["checkpoint_evidence"] = json!("checked");
        for part in OUTPUTS.into_iter().filter(|part| owner(part)==EDIT) {
            req["checkpoint_files"][part] = alternate.clone();
        }
        assert!(transact(&mut db,DAY,req.clone()).unwrap_err().to_string().contains("其他文件"));
        req["checkpoint_files"]["配音对齐"] = s["outputs"]["配音对齐"]["file"].clone();
        assert!(transact(&mut db,DAY,req.clone()).unwrap_err().to_string().contains("封面"));
        assert_eq!(current(&db, DAY).unwrap(), s);
        s = step(&mut db, &s, "claim", DESIGN, "");
        s = step(&mut db, &s, "checkpoint", DESIGN, "封面");
        assert!(transact(&mut db,DAY,req.clone()).unwrap_err().to_string().contains("进度已变化"));
        req["expected_seq"] = s["seq"].clone();
        let done = transact(&mut db, DAY, req.clone()).unwrap();
        assert_eq!(done["tasks"][EDIT]["state"],"delivered");
        assert_eq!(done["outputs"]["配音对齐"],s["outputs"]["配音对齐"]);
        assert_eq!(done["outputs"]["画面"]["file"],alternate);
        assert_eq!(transact(&mut db, DAY, req).unwrap(), done);
    }
    #[test]
    fn correct_mistyped_session_before_work() {
        let (mut db, s) = fixture();
        let s = step(&mut db, &s, "claim", EDIT, "");
        let mut req = json!({"action":"correct_session","actor":EDIT,"role":EDIT,
            "task_id":s["tasks"][EDIT]["id"],"expected_seq":s["seq"],"request_key":"fix",
            "previous_session":"wrong","session":"B","evidence":"mistyped session"});
        assert!(transact(&mut db,DAY,req.clone()).is_err());
        req["previous_session"] = json!("A");
        let fixed = transact(&mut db,DAY,req.clone()).unwrap();
        assert_eq!(fixed["tasks"][EDIT]["session"], "B");
        let mut cp = json!({"action":"checkpoint","role":EDIT,"actor":EDIT,"task_id":s["tasks"][EDIT]["id"],
            "expected_seq":fixed["seq"],"request_key":"output","session":"A","part":"配音对齐",
            "file":{"path":"voice","sha256":"c".repeat(64)},"evidence":"fixture evidence"});
        assert!(transact(&mut db,DAY,cp.clone()).is_err());
        cp["session"] = json!("B");
        let done = transact(&mut db,DAY,cp).unwrap();
        req["request_key"] = json!("again");
        req["expected_seq"] = done["seq"].clone();
        req["previous_session"] = json!("B");
        req["session"] = json!("C");
        assert!(transact(&mut db,DAY,req).is_err());
    }
    #[test]
    fn selective_rework() {
        let (_, s) = fixture();
        for (k, expected) in [
            ("口播", vec!["配音对齐", "简体标准", "X版", "繁体YouTube"]),
            ("封面文字", vec!["封面", "X版"]),
            ("素材清单", vec!["画面", "简体标准", "X版", "繁体YouTube"]),
        ] {
            let mut p = s["package"].clone();
            p["files"][k]["sha256"] = json!("2".repeat(64));
            assert_eq!(invalidated(&s["package"], &p), expected);
        }
    }
    #[test]
    fn independent_results_and_archive() {
        let (mut db, mut s) = fixture();
        for role in [DESIGN, EDIT] {
            s = step(&mut db, &s, "claim", role, "");
            for part in OUTPUTS {
                if owner(part) == role {
                    s = step(&mut db, &s, "checkpoint", role, part);
                }
            }
            s = step(&mut db, &s, "deliver", role, "");
            s = step(&mut db, &s, "receive", role, "");
        }
        let archive=json!({"actor":EDIT,"action":"platform","platform":"X","state":"已交付","owner":EDIT,"role":EDIT,"task_id":s["tasks"][EDIT]["id"],"session":"A","evidence":"archive evidence","request_key":"p1","expected_seq":s["seq"]});
        s=transact(&mut db,DAY,archive).unwrap();
        s=transact(&mut db,DAY,json!({"actor":"CEO","action":"platform","platform":"B站","state":"待核","owner":"站长","evidence":"platform result unknown","request_key":"p2","expected_seq":s["seq"]})).unwrap();
        s=transact(&mut db,DAY,json!({"actor":"CEO","action":"platform","platform":"X","state":"已确认","owner":"站长","evidence":"https://x.com/ymtuanlive/status/123456789","request_key":"p3","expected_seq":s["seq"]})).unwrap();
        assert_eq!(s["platforms"]["X"]["archived"], true);
        assert_eq!(s["platforms"]["B站"]["state"], "待核");
        assert_eq!(s["platforms"]["X"]["state"], "已确认");
        assert_eq!(s["platforms"]["YouTube"]["state"], "待交付");
    }
    #[test]
    fn archive_before_confirmation() {
        let (mut db, mut s) = fixture();
        for role in [DESIGN, EDIT] {
            s = step(&mut db, &s, "claim", role, "");
            for part in OUTPUTS {
                if owner(part) == role {
                    s = step(&mut db, &s, "checkpoint", role, part);
                }
            }
            s = step(&mut db, &s, "deliver", role, "");
            s = step(&mut db, &s, "receive", role, "");
        }
        for (role,part) in [(DESIGN,"封面"),(EDIT,"X版")] {
            let old_seq = s["seq"].clone();
            let corrected = json!({"actor":role,"action":"correct_output","role":role,"part":part,
                "task_id":s["tasks"][role]["id"],"session":"A","expected_seq":old_seq,
                "request_key":format!("redo-{part}"),"evidence":"replaced after review",
                "file":{"path":"new-file","sha256":"d".repeat(64)}});
            s = transact(&mut db,DAY,corrected).unwrap();
            assert_eq!(s["outputs"][part]["file"]["sha256"],"d".repeat(64));
            assert_eq!(s["tasks"][role]["state"],"received");
            let prior: String = db.query_row("SELECT snapshot FROM daily_production_events WHERE day=?1 AND seq=?2",
                params![DAY,old_seq.as_i64().unwrap()],|r|r.get(0)).unwrap();
            assert_eq!(serde_json::from_str::<Value>(&prior).unwrap()["outputs"][part]["file"]["sha256"],"c".repeat(64));
        }
        let archive=json!({"actor":EDIT,"action":"platform","platform":"X","state":"已交付","owner":EDIT,"role":EDIT,"task_id":s["tasks"][EDIT]["id"],"session":"A","evidence":"G:/Yangmao-Media/video/2026-12-16-daily/daily-v2/delivery","request_key":"archive","expected_seq":s["seq"]});
        s=transact(&mut db,DAY,archive).unwrap();
        assert_eq!(s["platforms"]["X"]["archived"],true);
        assert_eq!(s["platforms"]["X"]["state"],"已交付");
        let ceo_archive=json!({"actor":"CEO","action":"platform","platform":"B站","state":"已交付","owner":EDIT,"role":EDIT,"task_id":s["tasks"][EDIT]["id"],"session":"A","evidence":"CEO attempted archive","request_key":"ceo-archive","expected_seq":s["seq"]});
        assert!(transact(&mut db,DAY,ceo_archive).is_err());
        let stale_session=json!({"actor":EDIT,"action":"platform","platform":"B站","state":"已交付","owner":EDIT,"role":EDIT,"task_id":s["tasks"][EDIT]["id"],"session":"STALE","evidence":"stale session archive","request_key":"stale-session","expected_seq":s["seq"]});
        assert!(transact(&mut db,DAY,stale_session).is_err());
        let stale_task=json!({"actor":EDIT,"action":"platform","platform":"B站","state":"已交付","owner":EDIT,"role":EDIT,"task_id":s["tasks"][EDIT]["id"].as_i64().unwrap()+999,"session":"A","evidence":"stale task archive","request_key":"stale-task","expected_seq":s["seq"]});
        assert!(transact(&mut db,DAY,stale_task).is_err());
        let unknown=json!({"actor":"CEO","action":"platform","platform":"X","state":"待核","owner":"站长","evidence":"platform result unknown","request_key":"unknown","expected_seq":s["seq"]});
        s=transact(&mut db,DAY,unknown).unwrap();
        assert_eq!(s["platforms"]["X"]["state"],"待核");
        assert_eq!(s["platforms"]["X"]["archived"],true);
        let confirmed=json!({"actor":"CEO","action":"platform","platform":"X","state":"已确认","owner":"站长","evidence":"https://x.com/ymtuanlive/status/123456789","request_key":"confirm","expected_seq":s["seq"]});
        s=transact(&mut db,DAY,confirmed).unwrap();
        assert_eq!(s["platforms"]["X"]["state"],"已确认");
        assert!(transact(&mut db,DAY,json!({"actor":"CEO","action":"platform","platform":"B站","state":"已确认","owner":"站长","evidence":"https://x.com/ymtuanlive/status/123456789","request_key":"wrong-platform","expected_seq":s["seq"]})).is_err());
        assert!(platform_evidence("X","https://fox.com/ymtuanlive/status/123").is_err());
        assert!(platform_evidence("X","https://x.com.evil.test/ymtuanlive/status/123").is_err());
        assert!(platform_evidence("X","https://x.com/ymtuanlive").is_err());
        assert!(platform_evidence("X","https://x.com/ymtuanlive/status/not-a-number").is_err());
        assert!(platform_evidence("YouTube","https://youtube.com/watch?v=abc").is_ok());
        assert!(transact(&mut db,DAY,json!({"actor":"CEO","action":"platform","platform":"X","state":"待核","owner":"站长","evidence":"late","request_key":"late","expected_seq":s["seq"]})).is_err());
    }
}
