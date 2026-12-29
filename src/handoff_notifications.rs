use crate::{connection, connection_read, invalid, same_host, ApiResult, App};
use anyhow::{ensure, Context, Result};
use axum::{
    extract::State,
    http::{HeaderMap, StatusCode},
    Json,
};
use rusqlite::{params, TransactionBehavior};
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use std::{
    collections::BTreeMap,
    fs,
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
    thread,
    time::Duration,
};

const DEFAULT_ASSIGNED_TIMEOUT_MINUTES: i64 = 30;
const MIN_ASSIGNED_TIMEOUT_MINUTES: i64 = 1;
const MAX_ASSIGNED_TIMEOUT_MINUTES: i64 = 480;
const MAX_URL_CHARS: usize = 2048;
const MAX_ERROR_CHARS: usize = 500;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct StoredConfig {
    version: u32,
    enabled: bool,
    assigned_timeout_minutes: i64,
    #[serde(default)]
    webhooks: BTreeMap<String, String>,
    updated_at: String,
}

impl Default for StoredConfig {
    fn default() -> Self {
        Self {
            version: 1,
            enabled: false,
            assigned_timeout_minutes: DEFAULT_ASSIGNED_TIMEOUT_MINUTES,
            webhooks: BTreeMap::new(),
            updated_at: now(),
        }
    }
}

fn now() -> String {
    chrono::Utc::now().to_rfc3339()
}

pub(crate) fn config_path(db: &Path) -> PathBuf {
    let stem = db
        .file_stem()
        .and_then(|v| v.to_str())
        .filter(|v| !v.trim().is_empty())
        .unwrap_or("ops");
    // 配置放在 runtime/workbench/host 下：workbench 根目录有无损清理白名单，
    // host 是既有运行时控制/配置子树；安装版数据目录同样可创建该子树。
    db.parent()
        .unwrap_or_else(|| Path::new("."))
        .join("runtime/workbench/host")
        .join(format!("{stem}.writing-handoff-webhooks.json"))
}

fn file_lock() -> &'static Mutex<()> {
    static LOCK: std::sync::OnceLock<Mutex<()>> = std::sync::OnceLock::new();
    LOCK.get_or_init(|| Mutex::new(()))
}

#[derive(Debug, Clone, Copy)]
pub(crate) struct Endpoint<'a> {
    scheme: &'a str,
    host: &'a str,
    port: u16,
    uri: &'a str,
    secure: bool,
}

impl Endpoint<'_> {
    pub(crate) fn target(&self) -> String {
        let default_port = if self.secure { 443 } else { 80 };
        if self.port == default_port {
            format!("{}://{}", self.scheme, self.host)
        } else {
            format!("{}://{}:{}", self.scheme, self.host, self.port)
        }
    }
}

pub(crate) fn endpoint(url: &str) -> Result<Endpoint<'_>> {
    ensure!(
        !url.trim().is_empty() && url.chars().count() <= MAX_URL_CHARS,
        "Webhook 网址不能为空，且不能超过 {MAX_URL_CHARS} 字符"
    );
    ensure!(
        url.bytes().all(|b| (33..127).contains(&b)) && !url.contains(['#', '\\', '@']),
        "Webhook 网址含不允许的字符；不要在网址中写入用户名或片段"
    );
    let (scheme, rest) = url.split_once("://").context("Webhook 网址必须包含协议")?;
    ensure!(matches!(scheme, "http" | "https"), "Webhook 仅支持 http 或 https");
    ensure!(!rest.is_empty(), "Webhook 网址缺少主机");
    let slash = rest.find('/').unwrap_or(rest.len());
    let (authority, uri) = rest.split_at(slash);
    let uri = if uri.is_empty() { "/" } else { uri };
    let (host, port) = match authority.rsplit_once(':') {
        Some((host, port)) if !host.is_empty() && port.bytes().all(|b| b.is_ascii_digit()) => {
            (host, port.parse::<u16>().context("Webhook 端口无效")?)
        }
        _ if authority.contains(':') => anyhow::bail!("Webhook 主机或端口无效"),
        _ => (authority, if scheme == "https" { 443 } else { 80 }),
    };
    ensure!(!host.is_empty() && port != 0, "Webhook 主机或端口无效");
    ensure!(
        host.bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'-')),
        "Webhook 主机含不允许的字符"
    );
    let loopback = host == "127.0.0.1" || host.eq_ignore_ascii_case("localhost");
    if scheme == "http" {
        ensure!(loopback, "明文 http Webhook 仅允许本机回环地址");
    }
    Ok(Endpoint {
        scheme,
        host,
        port,
        uri,
        secure: scheme == "https",
    })
}

fn validate_role(role: &str) -> ApiResult<()> {
    if role.trim().is_empty()
        || role.chars().count() > 40
        || role.chars().any(|c| c.is_control() || matches!(c, '\r' | '\n'))
    {
        return Err(invalid(StatusCode::BAD_REQUEST, "Webhook 接收角色无效"));
    }
    Ok(())
}

fn validate(config: &StoredConfig) -> ApiResult<()> {
    if config.version != 1 {
        return Err(invalid(StatusCode::BAD_REQUEST, "交接通知配置版本不受支持"));
    }
    if !(MIN_ASSIGNED_TIMEOUT_MINUTES..=MAX_ASSIGNED_TIMEOUT_MINUTES)
        .contains(&config.assigned_timeout_minutes)
    {
        return Err(invalid(
            StatusCode::BAD_REQUEST,
            &format!(
                "未领取高亮阈值须在 {MIN_ASSIGNED_TIMEOUT_MINUTES}–{MAX_ASSIGNED_TIMEOUT_MINUTES} 分钟之间"
            ),
        ));
    }
    for (role, url) in &config.webhooks {
        validate_role(role)?;
        endpoint(url).map_err(|e| invalid(StatusCode::BAD_REQUEST, &format!("{role} 的 Webhook 网址无效：{e:#}")))?;
    }
    Ok(())
}

fn load(db: &Path) -> Result<StoredConfig> {
    let path = config_path(db);
    let raw = match fs::read_to_string(&path) {
        Ok(raw) => raw,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(StoredConfig::default()),
        Err(e) => return Err(e).with_context(|| format!("无法读取交接通知配置 {}", path.display())),
    };
    let config: StoredConfig = serde_json::from_str(&raw)
        .with_context(|| format!("交接通知配置不是有效 JSON：{}", path.display()))?;
    validate(&config).map_err(|e| anyhow::anyhow!("交接通知配置无效：{}", e.1))?;
    Ok(config)
}

fn save(db: &Path, config: &StoredConfig) -> Result<()> {
    validate(config).map_err(|e| anyhow::anyhow!(e.1.clone()))?;
    let path = config_path(db);
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
    }
    let body = serde_json::to_vec_pretty(config)?;
    let _guard = file_lock().lock().unwrap();
    let temp = path.with_file_name(format!(
        ".{}.tmp-{}",
        path.file_name().and_then(|v| v.to_str()).unwrap_or("writing-handoff-webhooks.json"),
        std::process::id()
    ));
    fs::write(&temp, body)?;
    fs::rename(&temp, &path).with_context(|| format!("无法写入交接通知配置 {}", path.display()))?;
    Ok(())
}

fn public_config(config: &StoredConfig) -> Value {
    let mut webhooks = Map::new();
    for (role, url) in &config.webhooks {
        let target = endpoint(url).map(|e| e.target()).unwrap_or_default();
        webhooks.insert(
            role.clone(),
            json!({
                "configured": true,
                "target": target,
            }),
        );
    }
    json!({
        "enabled": config.enabled,
        "assigned_timeout_minutes": config.assigned_timeout_minutes,
        "assigned_timeout_range": [MIN_ASSIGNED_TIMEOUT_MINUTES, MAX_ASSIGNED_TIMEOUT_MINUTES],
        "webhooks": webhooks,
        "updated_at": config.updated_at,
    })
}

#[cfg(windows)]
fn post_json(address: Endpoint<'_>, body: &[u8]) -> Result<u32> {
    use crate::public_read::{ok, utf16, Handle};
    use std::ptr::{null, null_mut};
    use windows_sys::Win32::Networking::WinHttp::*;

    let user_agent = utf16("Yangmao-Ops writing handoff notifier");
    let host = utf16(address.host);
    let method = utf16("POST");
    let path = utf16(address.uri);
    let headers = utf16("Content-Type: application/json; charset=utf-8\r\n");
    unsafe {
        let mode = if address.host == "127.0.0.1" || address.host.eq_ignore_ascii_case("localhost") {
            WINHTTP_ACCESS_TYPE_NO_PROXY
        } else {
            WINHTTP_ACCESS_TYPE_AUTOMATIC_PROXY
        };
        let session = Handle::checked(WinHttpOpen(user_agent.as_ptr(), mode, null(), null(), 0))?;
        ok(WinHttpSetTimeouts(session.0, 2000, 3000, 3000, 4000))?;
        let connect = Handle::checked(WinHttpConnect(session.0, host.as_ptr(), address.port, 0))?;
        let request = Handle::checked(WinHttpOpenRequest(
            connect.0,
            method.as_ptr(),
            path.as_ptr(),
            null(),
            null(),
            null(),
            if address.secure { WINHTTP_FLAG_SECURE } else { 0 },
        ))?;
        let flags = WINHTTP_DISABLE_COOKIES | WINHTTP_DISABLE_AUTHENTICATION | WINHTTP_DISABLE_REDIRECTS;
        ok(WinHttpSetOption(
            request.0,
            WINHTTP_OPTION_DISABLE_FEATURE,
            (&flags as *const u32).cast(),
            4,
        ))?;
        ok(WinHttpSendRequest(
            request.0,
            headers.as_ptr(),
            u32::MAX,
            body.as_ptr().cast(),
            body.len() as u32,
            body.len() as u32,
            0,
        ))?;
        ok(WinHttpReceiveResponse(request.0, null_mut()))?;
        let mut status = 0u32;
        let mut length = 4;
        ok(WinHttpQueryHeaders(
            request.0,
            WINHTTP_QUERY_STATUS_CODE | WINHTTP_QUERY_FLAG_NUMBER,
            null(),
            (&mut status as *mut u32).cast(),
            &mut length,
            null_mut(),
        ))?;
        Ok(status)
    }
}

#[cfg(not(windows))]
fn post_json(_address: Endpoint<'_>, _body: &[u8]) -> Result<u32> {
    anyhow::bail!("当前构建平台不支持本机 Webhook 推送")
}

pub(crate) fn post_webhook_status(url: &str, payload: &Value) -> Result<u32> {
    let address = endpoint(url)?;
    let body = serde_json::to_vec(payload)?;
    post_json(address, &body)
}

pub(crate) fn post_webhook(url: &str, payload: &Value) -> Result<()> {
    let status = post_webhook_status(url, payload)?;
    ensure!(
        (200..300).contains(&status),
        "Webhook 返回 HTTP {status}，本次通知未被接收"
    );
    Ok(())
}

#[derive(Debug)]
struct PendingNotification {
    notification_id: String,
    handoff_id: String,
    action: String,
    recipient: String,
    request_key: String,
    target_task: Option<i64>,
    created_at: String,
    attempts: i64,
    day: String,
    fact: String,
    channel: String,
    review_revision: i64,
    task_title: Option<String>,
}

fn action_label(action: &str) -> &str {
    match action {
        "submit_for_review" => "送校校对",
        "record_proof" => "终审签发",
        "sign_off" => "CEO 登记",
        "ceo_register" => "正式交付",
        _ => action,
    }
}

fn payload(row: &PendingNotification) -> Value {
    let task = row
        .target_task
        .map(|id| format!("任务 #{id}"))
        .unwrap_or_else(|| "任务待绑定".to_owned());
    let title = row.task_title.as_deref().unwrap_or("写作交接");
    let text = format!(
        "写作交接提醒：{title}（{} · rev{}）等待 {} 处理「{}」，{task}。",
        row.fact,
        row.review_revision,
        row.recipient,
        action_label(&row.action)
    );
    json!({
        "type": "yangmao.writing_handoff_notification",
        "version": 1,
        "id": row.notification_id,
        "text": text,
        "action": row.action,
        "action_label": action_label(&row.action),
        "recipient": row.recipient,
        "created_at": row.created_at,
        "request_key": row.request_key,
        "handoff": {
            "id": row.handoff_id,
            "day": row.day,
            "fact": row.fact,
            "channel": row.channel,
            "review_revision": row.review_revision,
        },
        "task": {
            "id": row.target_task,
            "title": row.task_title,
        },
    })
}

fn due_notifications(c: &rusqlite::Connection, limit: i64) -> Result<Vec<PendingNotification>> {
    let at = now();
    let mut q = c.prepare(
        "SELECT n.notification_id,n.handoff_id,n.action,n.recipient,n.request_key,n.target_task,n.created_at,
                n.push_attempts,h.day,h.fact,h.channel,h.review_revision,w.title
         FROM writing_handoff_notifications n
         JOIN writing_handoffs h ON h.handoff_id=n.handoff_id
         LEFT JOIN role_work w ON w.id=n.target_task
         WHERE n.push_status='pending'
           AND (n.push_next_attempt_at IS NULL OR julianday(n.push_next_attempt_at)<=julianday(?1))
         ORDER BY n.created_at,n.notification_id LIMIT ?2",
    )?;
    let rows = q.query_map(params![at, limit], |r| {
        Ok(PendingNotification {
            notification_id: r.get(0)?,
            handoff_id: r.get(1)?,
            action: r.get(2)?,
            recipient: r.get(3)?,
            request_key: r.get(4)?,
            target_task: r.get(5)?,
            created_at: r.get(6)?,
            attempts: r.get(7)?,
            day: r.get(8)?,
            fact: r.get(9)?,
            channel: r.get(10)?,
            review_revision: r.get(11)?,
            task_title: r.get(12)?,
        })
    })?;
    rows.collect::<rusqlite::Result<Vec<_>>>().map_err(Into::into)
}

fn bounded_error(error: &anyhow::Error) -> String {
    let text = format!("{error:#}");
    text.chars().take(MAX_ERROR_CHARS).collect()
}

fn retry_at(attempts: i64) -> String {
    let seconds = match attempts {
        0 | 1 => 5,
        2 => 15,
        3 => 60,
        _ => 300,
    };
    (chrono::Utc::now() + chrono::Duration::seconds(seconds)).to_rfc3339()
}

enum Delivery {
    Delivered,
    Disabled,
    Unconfigured,
    Retry(String),
}

fn record_delivery(c: &rusqlite::Connection, row: &PendingNotification, delivery: Delivery) -> Result<()> {
    let at = now();
    match delivery {
        Delivery::Delivered => {
            c.execute(
                "UPDATE writing_handoff_notifications
                 SET push_status='delivered',push_attempts=push_attempts+1,push_attempted_at=?2,
                     push_next_attempt_at=NULL,push_error=NULL
                 WHERE notification_id=?1",
                params![row.notification_id, at],
            )?;
        }
        Delivery::Disabled => {
            c.execute(
                "UPDATE writing_handoff_notifications
                 SET push_status='disabled',push_attempted_at=?2,push_next_attempt_at=NULL,push_error=NULL
                 WHERE notification_id=?1",
                params![row.notification_id, at],
            )?;
        }
        Delivery::Unconfigured => {
            c.execute(
                "UPDATE writing_handoff_notifications
                 SET push_status='unconfigured',push_attempted_at=?2,push_next_attempt_at=NULL,push_error=NULL
                 WHERE notification_id=?1",
                params![row.notification_id, at],
            )?;
        }
        Delivery::Retry(error) => {
            let attempts = row.attempts + 1;
            c.execute(
                "UPDATE writing_handoff_notifications
                 SET push_attempts=?2,push_attempted_at=?3,push_next_attempt_at=?4,push_error=?5
                 WHERE notification_id=?1",
                params![row.notification_id, attempts, at, retry_at(attempts), error],
            )?;
        }
    }
    Ok(())
}

pub(crate) fn drain_once(db: &Path, limit: i64) -> Result<usize> {
    let config = load(db)?;
    // 只用读连接取待推列表并立即释放；网络等待期间绝不可占用 max=1 的写连接。
    let rows = {
        let c = connection_read(db)?;
        due_notifications(&c, limit)?
    };
    let mut delivered = 0;
    for row in rows {
        let delivery = if !config.enabled {
            Delivery::Disabled
        } else if let Some(url) = config.webhooks.get(&row.recipient) {
            let body = payload(&row);
            match post_webhook(url, &body) {
                Ok(()) => {
                    delivered += 1;
                    Delivery::Delivered
                }
                Err(error) => Delivery::Retry(bounded_error(&error)),
            }
        } else {
            Delivery::Unconfigured
        };
        // 网络结束后再短暂借写连接记录结果；推送失败只影响通知行，不回滚业务交接。
        let c = connection(db)?;
        record_delivery(&c, &row, delivery)?;
    }
    Ok(delivered)
}

pub(crate) fn spawn(db: PathBuf, stop: Arc<std::sync::atomic::AtomicBool>) {
    let result = thread::Builder::new()
        .name("writing-handoff-webhook".to_owned())
        .spawn(move || {
            crate::pool::enter_write_role();
            while !stop.load(std::sync::atomic::Ordering::Acquire) {
                if let Err(error) = drain_once(&db, 8) {
                    eprintln!("[writing-handoff-webhook] {error:#}");
                }
                thread::sleep(Duration::from_millis(750));
            }
        });
    if let Err(error) = result {
        eprintln!("写作交接 Webhook 推送线程启动失败：{error:#}");
    }
}

fn stats(db: &Path) -> Result<Value> {
    let c = connection_read(db)?;
    let mut counts = Map::new();
    let mut q = c.prepare(
        "SELECT push_status,COUNT(*) FROM writing_handoff_notifications GROUP BY push_status",
    )?;
    let rows = q.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?)))?;
    for row in rows {
        let (status, count) = row?;
        counts.insert(status, json!(count));
    }
    drop(q);
    let mut q = c.prepare(
        "SELECT notification_id,recipient,push_attempts,push_attempted_at,push_error
         FROM writing_handoff_notifications
         WHERE push_status='pending' AND push_error IS NOT NULL
         ORDER BY push_attempted_at DESC LIMIT 5",
    )?;
    let errors = q.query_map([], |r| {
        Ok(json!({
            "notification_id": r.get::<_, String>(0)?,
            "recipient": r.get::<_, String>(1)?,
            "attempts": r.get::<_, i64>(2)?,
            "attempted_at": r.get::<_, Option<String>>(3)?,
            "error": r.get::<_, Option<String>>(4)?,
        }))
    })?;
    let errors = errors.collect::<rusqlite::Result<Vec<_>>>()?;
    Ok(json!({
        "statuses": counts,
        "recent_errors": errors,
    }))
}

pub(crate) async fn read_config(State(app): State<Arc<App>>, h: HeaderMap) -> ApiResult<Json<Value>> {
    same_host(&app, &h)?;
    let config = load(&app.db)?;
    let mut body = public_config(&config);
    body["stats"] = stats(&app.db)?;
    Ok(Json(body))
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct ConfigPatch {
    enabled: Option<bool>,
    assigned_timeout_minutes: Option<i64>,
    webhooks: Option<BTreeMap<String, Option<String>>>,
}

fn requeue_after_config_change(db: &Path, config: &StoredConfig) -> Result<usize> {
    if !config.enabled || config.webhooks.is_empty() {
        return Ok(0);
    }
    let mut c = connection(db)?;
    let tx = c.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let changed = tx.execute(
        "UPDATE writing_handoff_notifications
         SET push_status='pending',push_next_attempt_at=NULL,push_error=NULL
         WHERE push_status IN ('disabled','unconfigured')",
        [],
    )?;
    tx.commit()?;
    Ok(changed)
}

pub(crate) async fn save_config(
    State(app): State<Arc<App>>,
    h: HeaderMap,
    Json(patch): Json<ConfigPatch>,
) -> ApiResult<Json<Value>> {
    same_host(&app, &h)?;
    let mut config = load(&app.db)?;
    if let Some(enabled) = patch.enabled {
        config.enabled = enabled;
    }
    if let Some(minutes) = patch.assigned_timeout_minutes {
        config.assigned_timeout_minutes = minutes;
    }
    if let Some(webhooks) = patch.webhooks {
        for (role, value) in webhooks {
            validate_role(&role)?;
            match value {
                Some(url) => {
                    let url = url.trim().to_owned();
                    endpoint(&url).map_err(|e| {
                        invalid(StatusCode::BAD_REQUEST, &format!("{role} 的 Webhook 网址无效：{e:#}"))
                    })?;
                    config.webhooks.insert(role, url);
                }
                None => {
                    config.webhooks.remove(&role);
                }
            }
        }
    }
    validate(&config)?;
    config.updated_at = now();
    save(&app.db, &config)?;
    crate::workbench_webhooks::sync_legacy_config(&app.db)?;
    let requeued = requeue_after_config_change(&app.db, &config)?;
    let mut body = public_config(&config);
    body["stats"] = stats(&app.db)?;
    body["requeued"] = json!(requeued);
    Ok(Json(body))
}

#[cfg(test)]
mod tests {
    use super::*;
    use rusqlite::Connection;
    use std::io::{Read, Write};
    use std::net::TcpListener;

    fn temp_db(name: &str) -> (PathBuf, PathBuf) {
        let dir = std::env::temp_dir().join(format!(
            "ym-handoff-{name}-{}-{}",
            std::process::id(),
            chrono::Utc::now().timestamp_nanos_opt().unwrap_or_default()
        ));
        fs::create_dir_all(&dir).unwrap();
        let db = dir.join("ops.sqlite3");
        (dir, db)
    }

    fn insert_notice(db: &Path, handoff_id: &str, recipient: &str) {
        let c = crate::connection(db).unwrap();
        c.execute(
            "INSERT INTO writing_handoffs(handoff_id,day,kind,source_task,request_key,fact,channel,review_revision,state,created_at,updated_at)
             VALUES(?1,'2026-12-27','writing',1,'rk','P-T','x',2,'review','2026-12-27T00:00:00+00:00','2026-12-27T00:00:00+00:00')",
            [handoff_id],
        )
        .unwrap();
        c.execute(
            "INSERT INTO writing_handoff_notifications(notification_id,handoff_id,action,recipient,request_key,target_task,created_at)
             VALUES(?1,?2,'submit_for_review',?3,'rk',NULL,'2026-12-27T00:00:01+00:00')",
            params![format!("{handoff_id}:submit_for_review"), handoff_id, recipient],
        )
        .unwrap();
    }

    fn notice_state(db: &Path, notification_id: &str) -> (String, i64, Option<String>, Option<String>) {
        let c = Connection::open(db).unwrap();
        c.query_row(
            "SELECT push_status,push_attempts,push_next_attempt_at,push_error
             FROM writing_handoff_notifications WHERE notification_id=?1",
            [notification_id],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
        )
        .unwrap()
    }

    #[test]
    fn disabled_missing_and_failed_push_do_not_corrupt_notice() {
        let (dir, db) = temp_db("states");
        insert_notice(&db, "WH-STATE", "校对");
        let id = "WH-STATE:submit_for_review";

        assert_eq!(drain_once(&db, 2).unwrap(), 0);
        assert_eq!(notice_state(&db, id).0, "disabled");

        let mut config = load(&db).unwrap();
        config.enabled = true;
        config
            .webhooks
            .insert("哈基米".to_owned(), "http://127.0.0.1:1/hooks/unused".to_owned());
        save(&db, &config).unwrap();
        assert_eq!(requeue_after_config_change(&db, &config).unwrap(), 1);
        assert_eq!(drain_once(&db, 2).unwrap(), 0);
        assert_eq!(notice_state(&db, id).0, "unconfigured");

        let closed = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = closed.local_addr().unwrap().port();
        drop(closed);
        config
            .webhooks
            .insert("校对".to_owned(), format!("http://127.0.0.1:{port}/hooks/test"));
        save(&db, &config).unwrap();
        assert_eq!(requeue_after_config_change(&db, &config).unwrap(), 1);
        assert_eq!(drain_once(&db, 2).unwrap(), 0);
        let (status, attempts, next, error) = notice_state(&db, id);
        assert_eq!(status, "pending");
        assert_eq!(attempts, 1);
        assert!(next.is_some(), "失败通知必须安排退避重试");
        assert!(error.as_deref().is_some_and(|v| !v.is_empty()), "失败原因必须落库可查");
        let c = Connection::open(&db).unwrap();
        let handoffs: i64 = c
            .query_row("SELECT COUNT(*) FROM writing_handoffs WHERE handoff_id='WH-STATE'", [], |r| r.get(0))
            .unwrap();
        assert_eq!(handoffs, 1, "Webhook 失败不得破坏已提交的业务交接");
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn webhook_url_validation_protects_credentials_and_plain_http() {
        assert!(endpoint("https://hooks.example.test/orca/abc").is_ok());
        assert!(endpoint("http://127.0.0.1:18777/hooks/abc").is_ok());
        assert!(endpoint("http://localhost:18777/hooks/abc").is_ok());
        assert!(endpoint("http://192.168.1.10:18777/hooks/abc").is_err());
        assert!(endpoint("https://user:pass@hooks.example.test/x").is_err());
        assert!(endpoint("https://hooks.example.test/x#frag").is_err());
        assert!(endpoint("ftp://hooks.example.test/x").is_err());
    }

    #[test]
    fn config_patch_roundtrip_never_exposes_secret_path() {
        let dir = std::env::temp_dir().join(format!(
            "ym-handoff-config-test-{}-{}",
            std::process::id(),
            chrono::Utc::now().timestamp_nanos_opt().unwrap_or_default()
        ));
        fs::create_dir_all(&dir).unwrap();
        let db = dir.join("ops.sqlite3");
        let mut config = StoredConfig::default();
        config.enabled = true;
        config.assigned_timeout_minutes = 45;
        config
            .webhooks
            .insert("校对".to_owned(), "http://127.0.0.1:18001/hooks/secret-key".to_owned());
        save(&db, &config).unwrap();
        let loaded = load(&db).unwrap();
        assert_eq!(loaded.assigned_timeout_minutes, 45);
        assert_eq!(
            loaded.webhooks.get("校对").map(String::as_str),
            Some("http://127.0.0.1:18001/hooks/secret-key")
        );
        let public = public_config(&loaded).to_string();
        assert!(public.contains("http://127.0.0.1:18001"));
        assert!(!public.contains("secret-key"));
        let _ = fs::remove_dir_all(dir);
    }

    #[cfg(windows)]
    #[test]
    fn drain_once_posts_inserted_notification_and_marks_it_delivered() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let server = thread::spawn(move || {
            let (mut socket, _) = listener.accept().unwrap();
            let mut request = Vec::new();
            let mut buf = [0u8; 4096];
            loop {
                let n = socket.read(&mut buf).unwrap();
                if n == 0 {
                    break;
                }
                request.extend_from_slice(&buf[..n]);
                if request.windows(4).any(|w| w == b"\r\n\r\n") {
                    let text = String::from_utf8_lossy(&request);
                    if let Some(len) = text
                        .lines()
                        .find_map(|line| line.strip_prefix("Content-Length:"))
                        .and_then(|v| v.trim().parse::<usize>().ok())
                    {
                        let head = text.find("\r\n\r\n").unwrap() + 4;
                        if request.len() >= head + len {
                            break;
                        }
                    }
                }
            }
            socket
                .write_all(b"HTTP/1.1 204 No Content\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
                .unwrap();
            String::from_utf8(request).unwrap()
        });

        let dir = std::env::temp_dir().join(format!(
            "ym-handoff-drain-test-{}-{}",
            std::process::id(),
            chrono::Utc::now().timestamp_nanos_opt().unwrap_or_default()
        ));
        fs::create_dir_all(&dir).unwrap();
        let db = dir.join("ops.sqlite3");
        {
            let c = crate::connection(&db).unwrap();
            c.execute_batch(
                "INSERT INTO writing_handoffs(handoff_id,day,kind,source_task,request_key,fact,channel,review_revision,state,created_at,updated_at)
                 VALUES('WH-T','2026-12-27','writing',1,'rk','P-T','x',2,'review','2026-12-27T00:00:00+00:00','2026-12-27T00:00:00+00:00');
                 INSERT INTO role_work(day,request_key,kind,title,brief,dispatcher,assignee,recipient,fact,state,created_at)
                 VALUES('2026-12-27','writing:WH-T:proof','short','P-T · 送校校对','校对','写手','校对','哈基米','P-T','assigned','2026-12-27T00:00:00+00:00');
                 INSERT INTO writing_handoff_notifications(notification_id,handoff_id,action,recipient,request_key,target_task,created_at)
                 VALUES('WH-T:submit_for_review','WH-T','submit_for_review','校对','rk',1,'2026-12-27T00:00:01+00:00');",
            )
            .unwrap();
        }
        let mut config = StoredConfig::default();
        config.enabled = true;
        config.webhooks.insert(
            "校对".to_owned(),
            format!("http://127.0.0.1:{port}/hooks/test-secret"),
        );
        save(&db, &config).unwrap();

        assert_eq!(drain_once(&db, 4).unwrap(), 1);
        let request = server.join().unwrap();
        assert!(request.starts_with("POST /hooks/test-secret HTTP/1.1"));
        assert!(request.contains("Content-Type: application/json; charset=utf-8"));
        assert!(request.contains("WH-T:submit_for_review"));
        assert!(request.contains("写作交接提醒"));
        let c = Connection::open(&db).unwrap();
        let (status, attempts): (String, i64) = c
            .query_row(
                "SELECT push_status,push_attempts FROM writing_handoff_notifications WHERE notification_id='WH-T:submit_for_review'",
                [],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .unwrap();
        assert_eq!((status.as_str(), attempts), ("delivered", 1));
        let _ = fs::remove_dir_all(dir);
    }
}
