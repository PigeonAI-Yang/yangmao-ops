// X 串帖受管扩展传输通道（issue #256）：服务端仍是唯一业务时钟与授权方。
// 扩展心跳只问「现在给我哪一张」，授权、放行时窗、签收稿版、停点与分段
// 顺序全部由 x_thread 账本裁决；本通道只做三件事：
//   1. next —— 按放行记录发现当前该办的唯一一段（执行或对账），一次只给一张；
//   2. 命令代理 —— prepare_root/begin_root/inspect_root/begin_segment/reconcile_segment
//      原样转发进 x_thread::apply_core，actor 由服务端按原发布岗注入，
//      扩展永远拿不到 dispatcher 才能办的 release；
//   3. 配对校验 —— 只认 host_or_paired，与既有传输车道同一口径。
use crate::{connection, invalid, x_thread, ApiResult, App};
use axum::{extract::State, http::HeaderMap, http::StatusCode, Json};
use chrono::Utc;
use rusqlite::params;
use serde_json::{json, Value};
use std::sync::Arc;

fn no(m: &str) -> crate::ApiError {
    invalid(StatusCode::CONFLICT, m)
}

// 当前可办的一段：优先返回「已有意图但未入账」的对账段——它绝不能被重投，
// 扩展只能凭已登记 attempt 读本段原帖；全部已入账时才按下一段号给执行材料。
// 执行材料提前给出正文/配图/父帖，让扩展在 begin_segment 落意图之前就能
// 校验自身能力（begin_segment 一落意图便不可重办）。
fn next_job(c: &rusqlite::Connection) -> ApiResult<Value> {
    if !crate::task_admin::dispatch_enabled(c, "x").map_err(anyhow::Error::from)? {
        return Ok(json!({"job":null,"note":"dispatch_paused"}));
    }
    if crate::browser_work::held_for(c, x_thread::ACCOUNT, "x-short")?.is_some() {
        return Ok(json!({"job":null,"note":"account_access_held"}));
    }
    let now = Utc::now();
    let mut q = c
        .prepare(
            "SELECT r.day,r.task,r.id,r.rev,r.publisher,r.opened,r.closes,r.fact FROM x_thread_releases r
             JOIN role_work w ON w.day=r.day AND w.id=r.task
             WHERE w.kind='publish' AND w.state='claimed' AND w.assignee=r.publisher
               AND r.superseded_at IS NULL
             ORDER BY r.opened,r.id",
        )
        .map_err(anyhow::Error::from)?;
    let candidates = q
        .query_map([], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, i64>(1)?,
                r.get::<_, i64>(2)?,
                r.get::<_, i64>(3)?,
                r.get::<_, String>(4)?,
                r.get::<_, String>(5)?,
                r.get::<_, String>(6)?,
                r.get::<_, String>(7)?,
            ))
        })
        .map_err(anyhow::Error::from)?
        .collect::<rusqlite::Result<Vec<_>>>()
        .map_err(anyhow::Error::from)?;
    for (day, task, release_id, rev, publisher, opened, closes, fact) in candidates {
        // 时窗在 Rust 侧按 RFC3339 真实时刻裁决——sqlite 文本比较扛不住偏移格式差异。
        let opens_at = x_thread::time(&opened)?;
        let closes_at = x_thread::time(&closes)?;
        if now < opens_at || now >= closes_at {
            continue;
        }
        let rows: Vec<(i64, String, Option<String>, String, Option<String>)> = {
            let mut sq = c
                .prepare(
                    "SELECT segment,attempt,parent_url,intent_at,permalink FROM x_thread_segments
                     WHERE release_id=?1 ORDER BY segment",
                )
                .map_err(anyhow::Error::from)?;
            let collected = sq
                .query_map([release_id], |r| {
                    Ok((
                        r.get::<_, i64>(0)?,
                        r.get::<_, String>(1)?,
                        r.get::<_, Option<String>>(2)?,
                        r.get::<_, String>(3)?,
                        r.get::<_, Option<String>>(4)?,
                    ))
                })
                .map_err(anyhow::Error::from)?
                .collect::<rusqlite::Result<Vec<_>>>()
                .map_err(anyhow::Error::from)?;
            collected
        };
        let body: String = c
            .query_row(
                "SELECT body FROM draft_versions WHERE day=?1 AND fact=?2 AND channel=?3 AND rev=?4",
                params![day, fact, x_thread::CHANNEL, rev],
                |r| r.get(0),
            )
            .map_err(anyhow::Error::from)?;
        let segments = x_thread::draft_segments(&body)
            .map_err(anyhow::Error::from)?
            .as_array()
            .cloned()
            .unwrap_or_default();
        let total = segments.len() as i64;
        let material = |index: i64| -> ApiResult<(String, Vec<Value>)> {
            let seg = segments
                .get((index - 1) as usize)
                .cloned()
                .ok_or_else(|| no("段号不在本稿范围"))?;
            let ids: Vec<String> = seg["media_ids"]
                .as_array()
                .map(|a: &Vec<Value>| {
                    a.iter()
                        .filter_map(|x| x.as_str().map(str::to_owned))
                        .collect()
                })
                .unwrap_or_default();
            let media = x_thread::media(c, &day, &fact, &ids)?;
            Ok((seg["body"].as_str().unwrap_or("").to_owned(), media))
        };
        // 已有意图未入账的最早一段=只许对账；跳段与重投由账本主键挡死。
        if let Some((seg, attempt, parent, intent_at, _)) =
            rows.iter().find(|(_, _, _, _, permalink)| permalink.is_none())
        {
            let (body, media) = material(*seg)?;
            return Ok(json!({"job":{
                "day":day,"task":task,"release_id":release_id,"account":x_thread::ACCOUNT,
                "publisher":publisher,"index":seg,"total":total,"state":"reconcile",
                "attempt_id":attempt,"intent_at":intent_at,"parent_url":parent,
                "body":body,"media":media,
                "opens_at":opened,"expires_at":closes,
            }}));
        }
        let next_index = rows.len() as i64 + 1;
        if next_index > total {
            continue;
        }
        let (body, media) = material(next_index)?;
        let parent = rows.last().and_then(|(_, _, _, _, u)| u.clone());
        return Ok(json!({"job":{
            "day":day,"task":task,"release_id":release_id,"account":x_thread::ACCOUNT,
            "publisher":publisher,"index":next_index,"total":total,"state":"execute",
            "parent_url":parent,"body":body,"media":media,
            "opens_at":opened,"expires_at":closes,
        }}));
    }
    Ok(json!({"job":null}))
}

pub(crate) async fn apply(
    State(app): State<Arc<App>>,
    h: HeaderMap,
    Json(v): Json<Value>,
) -> ApiResult<Json<Value>> {
    crate::extension_jobs::host_or_paired(&app, &h)?;
    if !app.daily {
        return Err(invalid(StatusCode::FORBIDDEN, "串帖办理只写入日常工作台"));
    }
    let action = v["action"].as_str().unwrap_or("");
    let mut c = connection(&app.db)?;
    if action == "next" {
        return Ok(Json(next_job(&c)?));
    }
    // 命令代理：动作白名单不含 release（那是派单人的闸，不是执行面的）。
    // actor 由服务端按原发布岗注入，扩展交来的任何 actor 字段一律丢弃。
    if !matches!(
        action,
        "prepare_root" | "begin_root" | "inspect_root" | "begin_segment" | "reconcile_segment"
    ) {
        return Err(invalid(StatusCode::BAD_REQUEST, "未知串帖传输动作"));
    }
    let day = v["day"]
        .as_str()
        .filter(|s| s.len() == 10)
        .ok_or_else(|| invalid(StatusCode::BAD_REQUEST, "缺少业务日"))?;
    let task = v["task"]
        .as_i64()
        .filter(|t| *t > 0)
        .ok_or_else(|| invalid(StatusCode::BAD_REQUEST, "缺少原发布单"))?;
    crate::valid_day(day)?;
    let role = x_thread::role(&c, day, task)?;
    let mut command = v.clone();
    if let Some(obj) = command.as_object_mut() {
        obj.remove("day");
        obj.remove("task");
    }
    command["actor"] = json!(role.publisher);
    let parsed: x_thread::Action =
        serde_json::from_value(command).map_err(|_| invalid(StatusCode::BAD_REQUEST, "串帖命令形状不符"))?;
    x_thread::apply_core(&mut c, day, task, parsed, app.task_clock)
}

#[cfg(test)]
mod tests {
    use super::*;
    use rusqlite::Connection;

    fn db() -> Connection {
        let c = Connection::open_in_memory().unwrap();
        x_thread::schema(&c).unwrap();
        c.execute_batch("CREATE TABLE IF NOT EXISTS local_media(day TEXT,fact TEXT,id TEXT,mime TEXT,bytes BLOB,PRIMARY KEY(day,fact,id));
            CREATE TABLE IF NOT EXISTS role_work(id INTEGER PRIMARY KEY,day TEXT,kind TEXT,fact TEXT,state TEXT,assignee TEXT,dispatcher TEXT);
            CREATE TABLE IF NOT EXISTS draft_versions(day TEXT,fact TEXT,channel TEXT,rev INTEGER,title TEXT,body TEXT,PRIMARY KEY(day,fact,channel,rev));
            CREATE TABLE IF NOT EXISTS role_work_packages(task_id INTEGER,seq INTEGER,PRIMARY KEY(task_id,seq));
            INSERT INTO role_work_packages(task_id,seq) VALUES(899,1);
            CREATE TABLE IF NOT EXISTS task_configs(task TEXT PRIMARY KEY,enabled INTEGER,at TEXT,weekday INTEGER,version INTEGER,effective_at TEXT);
            CREATE TABLE IF NOT EXISTS firefox_effective_stops(number INTEGER,account TEXT,reason TEXT,at TEXT,not_before TEXT,evidence TEXT,task INTEGER,scope TEXT,cleared_at TEXT);
            INSERT INTO task_configs(task,enabled,at,weekday,version,effective_at) VALUES('x_short_local_dispatch',1,'08:00',0,1,'');").unwrap();
        c
    }

    fn seed_release(c: &Connection, opens: &str, closes: &str) {
        let day = "2026-12-28";
        let fact = "D-TEST-01";
        let body = json!({"segments":[
            {"body":"首段正文","media_ids":[]},
            {"body":"第二段正文","media_ids":[]},
            {"body":"第三段正文","media_ids":[]}
        ]})
        .to_string();
        c.execute(
            "INSERT INTO draft_versions(day,fact,channel,rev,title,body) VALUES(?1,?2,'x_thread',2,'串帖标题',?3)",
            params![day, fact, body],
        )
        .unwrap();
        c.execute(
            "INSERT INTO role_work(id,day,kind,fact,state,assignee,dispatcher) VALUES(900,?1,'publish',?2,'claimed','CEO','哈基米')",
            params![day, fact],
        )
        .unwrap();
        c.execute(
            "INSERT INTO x_thread_releases(id,day,fact,channel,rev,task,source_task,source_seq,publisher,released_by,approved_sha,note,opened,closes,released_at)
             VALUES(1,?1,?2,'x_thread',2,900,899,1,'CEO','哈基米','sha','放行',?3,?4,'2026-12-28T00:00:00Z')",
            params![day, fact, opens, closes],
        )
        .unwrap();
    }

    #[test]
    fn next_gives_first_segment_execute_material_within_window() {
        let c = db();
        let now = Utc::now();
        let opens = (now - chrono::Duration::minutes(5)).to_rfc3339();
        let closes = (now + chrono::Duration::hours(2)).to_rfc3339();
        seed_release(&c, &opens, &closes);
        let out = next_job(&c).unwrap();
        let job = &out["job"];
        assert_eq!(job["state"], "execute");
        assert_eq!(job["index"], 1);
        assert_eq!(job["total"], 3);
        assert_eq!(job["body"], "首段正文");
        assert!(job["parent_url"].is_null());
        assert_eq!(job["task"], 900);
    }

    #[test]
    fn next_outside_window_gives_null() {
        let c = db();
        let now = Utc::now();
        let opens = (now + chrono::Duration::hours(1)).to_rfc3339();
        let closes = (now + chrono::Duration::hours(2)).to_rfc3339();
        seed_release(&c, &opens, &closes);
        assert!(next_job(&c).unwrap()["job"].is_null());
    }

    #[test]
    fn inflight_segment_is_reconcile_only_never_reexecute() {
        let c = db();
        let now = Utc::now();
        let opens = (now - chrono::Duration::minutes(5)).to_rfc3339();
        let closes = (now + chrono::Duration::hours(2)).to_rfc3339();
        seed_release(&c, &opens, &closes);
        c.execute(
            "INSERT INTO x_thread_segments(release_id,segment,attempt,body_sha,parent_url,media,intent_at)
             VALUES(1,1,'tick','deadbeef',NULL,'[]',?1)",
            [now.to_rfc3339()],
        )
        .unwrap();
        let out = next_job(&c).unwrap();
        let job = &out["job"];
        assert_eq!(job["state"], "reconcile");
        assert_eq!(job["index"], 1);
        assert_eq!(job["attempt_id"], "tick");
        assert!(job["parent_url"].is_null());
    }

    #[test]
    fn extend_window_reopens_expired_release_to_next_job() {
        let mut c = db();
        let now = Utc::now();
        seed_release(
            &c,
            &(now - chrono::Duration::hours(4)).to_rfc3339(),
            &(now - chrono::Duration::hours(1)).to_rfc3339(),
        );
        assert!(next_job(&c).unwrap()["job"].is_null());
        let closes = now + chrono::Duration::hours(2);
        let _ = x_thread::apply_core(
            &mut c,
            "2026-12-28",
            900,
            x_thread::Action::ExtendWindow {
                actor: "哈基米".into(),
                release_id: 1,
                opens_at: (now - chrono::Duration::minutes(5)).to_rfc3339(),
                expires_at: closes.to_rfc3339(),
                note: "修完 lane 后延期".into(),
            },
            true,
        )
        .unwrap();
        let out = next_job(&c).unwrap();
        let job = &out["job"];
        assert_eq!(job["state"], "execute");
        assert_eq!(job["index"], 1);
        assert_eq!(job["total"], 3);
        assert_eq!(job["release_id"], 1);
        assert_eq!(job["task"], 900);
        assert_eq!(job["body"], "首段正文");
        assert_eq!(
            x_thread::time(job["expires_at"].as_str().unwrap()).unwrap(),
            x_thread::time(&closes.to_rfc3339()).unwrap()
        );
    }

    #[test]
    fn confirmed_first_segment_advances_to_second_with_parent_binding() {
        let c = db();
        let now = Utc::now();
        let opens = (now - chrono::Duration::minutes(5)).to_rfc3339();
        let closes = (now + chrono::Duration::hours(2)).to_rfc3339();
        seed_release(&c, &opens, &closes);
        c.execute(
            "INSERT INTO x_thread_segments(release_id,segment,attempt,body_sha,parent_url,media,intent_at,permalink)
             VALUES(1,1,'tick','deadbeef',NULL,'[]',?1,'https://x.com/ymtuanlive/status/123456789012345678')",
            [now.to_rfc3339()],
        )
        .unwrap();
        let out = next_job(&c).unwrap();
        let job = &out["job"];
        assert_eq!(job["state"], "execute");
        assert_eq!(job["index"], 2);
        assert_eq!(job["parent_url"], "https://x.com/ymtuanlive/status/123456789012345678");
        assert_eq!(job["body"], "第二段正文");
    }

    #[test]
    fn voided_segment_returns_to_execute_with_fresh_parent_binding() {
        let mut c = db();
        let now = Utc::now();
        let opens = (now - chrono::Duration::minutes(5)).to_rfc3339();
        let closes = (now + chrono::Duration::hours(2)).to_rfc3339();
        seed_release(&c, &opens, &closes);
        c.execute(
            "INSERT INTO x_thread_segments(release_id,segment,attempt,body_sha,parent_url,media,intent_at,permalink)
             VALUES(1,1,'tick1','deadbeef',NULL,'[]',?1,'https://x.com/ymtuanlive/status/123456789012345678')",
            [(now - chrono::Duration::hours(2)).to_rfc3339()],
        )
        .unwrap();
        c.execute(
            "INSERT INTO x_thread_segments(release_id,segment,attempt,body_sha,parent_url,media,intent_at)
             VALUES(1,2,'tick2','deadbeef','https://x.com/ymtuanlive/status/123456789012345678','[]',?1)",
            [(now - chrono::Duration::hours(1)).to_rfc3339()],
        )
        .unwrap();
        // 作废前：段 2 只能对账，绝不重办
        let before = next_job(&c).unwrap();
        assert_eq!(before["job"]["state"], "reconcile");
        assert_eq!(before["job"]["attempt_id"], "tick2");
        // 作废后：同 release 段 2 重新可办，父帖绑定段 1 原帖，不带旧 attempt
        let _ = x_thread::apply_core(
            &mut c,
            "2026-12-28",
            900,
            x_thread::Action::VoidSegmentIntent {
                actor: "哈基米".into(),
                release_id: 1,
                index: 2,
                note: "阴性证据齐备，从未发布".into(),
                evidence: json!({"summary":"线程页多轮扫描无作者回复，独立镜像回复数一致"}),
            },
            true,
        )
        .unwrap();
        let out = next_job(&c).unwrap();
        let job = &out["job"];
        assert_eq!(job["state"], "execute");
        assert_eq!(job["index"], 2);
        assert_eq!(job["parent_url"], "https://x.com/ymtuanlive/status/123456789012345678");
        assert_eq!(job["body"], "第二段正文");
        assert!(job["attempt_id"].is_null());
    }

    #[test]
    fn transport_proxy_never_proxies_void() {
        // 命令代理白名单是编译期 matches! 字面量集合；这里是防回归的文本级证据：
        // 作废是派单人/发布岗的人控恢复闸，扩展通道永远拿不到。
        let src = include_str!("x_thread_transport.rs");
        let proxy = src
            .split("// 命令代理：动作白名单不含 release")
            .nth(1)
            .and_then(|tail| tail.split("#[cfg(test)]").next())
            .unwrap_or("");
        assert!(proxy.contains("\"reconcile_segment\""));
        assert!(!proxy.contains("\"void_segment_intent\""));
    }
}
