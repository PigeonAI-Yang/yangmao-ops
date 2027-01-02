use crate::{browser_work, connection, firefox_observer, invalid, same_host, ApiResult, App};
use anyhow::{ensure, Context, Result};
use axum::{
    extract::Path as Route,
    extract::State,
    http::{header, HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    Json,
};
use base64::{engine::general_purpose::STANDARD as B64, Engine as _};
use chrono::{DateTime, Utc};
use rusqlite::{params, Connection, OptionalExtension, TransactionBehavior};
use sha2::{Digest, Sha256};
use serde_json::{json, Value};
use std::{
    collections::BTreeMap,
    fs,
    io::Write,
    path::{Path, PathBuf},
    sync::Arc,
};

const METRICS: [(&str, &str); 4] = [
    ("x-metrics", "https://x.com/ymtuanlive/media"),
    (
        "bilibili-metrics",
        "https://member.bilibili.com/platform/upload-manager/article",
    ),
    ("youtube-metrics", "https://studio.youtube.com/"),
    (
        "wechat-video-metrics",
        "https://channels.weixin.qq.com/platform/post/list",
    ),
];
const ENGINES: [(&str, &str, &str); 4] = [
    ("firefox", "firefox.exe", r"Mozilla Firefox\firefox.exe"),
    (
        "edge",
        "msedge.exe",
        r"Microsoft\Edge\Application\msedge.exe",
    ),
    (
        "chrome",
        "chrome.exe",
        r"Google\Chrome\Application\chrome.exe",
    ),
    (
        "brave",
        "brave.exe",
        r"BraveSoftware\Brave-Browser\Application\brave.exe",
    ),
];

fn registry_paths(exe: &str) -> Vec<PathBuf> {
    use std::ptr::{null, null_mut};
    use windows_sys::Win32::System::Registry::*;
    let key = crate::public_read::utf16(&format!(
        r"SOFTWARE\Microsoft\Windows\CurrentVersion\App Paths\{exe}"
    ));
    let mut paths = Vec::new();
    for root in [HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE] {
        for view in [0, RRF_SUBKEY_WOW6464KEY, RRF_SUBKEY_WOW6432KEY] {
            let mut buf = [0u16; 1024];
            let mut len = (buf.len() * 2) as u32;
            let status = unsafe {
                RegGetValueW(
                    root,
                    key.as_ptr(),
                    null(),
                    RRF_RT_REG_SZ | RRF_RT_REG_EXPAND_SZ | view,
                    null_mut(),
                    buf.as_mut_ptr().cast(),
                    &mut len,
                )
            };
            if status == 0 {
                let text = String::from_utf16_lossy(
                    &buf[..buf.iter().position(|&v| v == 0).unwrap_or(buf.len())],
                );
                paths.push(PathBuf::from(text.trim().trim_matches('"')));
            }
        }
    }
    paths
}

#[cfg(not(test))]
pub(crate) fn find_engine(engine: &str) -> Option<PathBuf> {
    let (_, exe, suffix) = ENGINES.into_iter().find(|(name, _, _)| *name == engine)?;
    registry_paths(exe)
        .into_iter()
        .chain(
            [
                "ProgramFiles",
                "ProgramW6432",
                "ProgramFiles(x86)",
                "LOCALAPPDATA",
            ]
            .into_iter()
            .filter_map(std::env::var_os)
            .flat_map(|root| {
                let path = PathBuf::from(root);
                [path.join(suffix), path.join("Programs").join(suffix)]
            }),
        )
        .filter(|path| {
            path.is_absolute()
                && path.is_file()
                && path
                    .file_name()
                    .is_some_and(|x| x.eq_ignore_ascii_case(exe))
        })
        .find_map(|path| path.canonicalize().ok())
}

#[cfg(test)]
pub(crate) fn find_engine(engine: &str) -> Option<PathBuf> {
    match engine {
        "chrome" | "edge" | "firefox" | "brave" => Some(PathBuf::from(format!("isolated://{engine}/managed-profile"))),
        _ => None,
    }
}
pub(crate) fn discover() -> Value {
    json!(ENGINES.map(|(engine, _, _)| {
        let path = find_engine(engine);
        json!({"engine":engine,"installed":path.is_some(),"executable":path,
            "managed_adapter":if engine=="firefox"{Some("webdriver_bidi")}else{None},
            "can_launch_managed":path.is_some()})
    }))
}

fn desktop_identity(c: &Connection, scope: &str) -> Result<Option<Value>> {
    Ok(c.query_row(
        "SELECT instance_id,profile_id,executable,managed_by FROM desktop_browser_identities WHERE scope=?1",
        [scope],
        |r| Ok(json!({"instance_id":r.get::<_,String>(0)?,"profile_id":r.get::<_,String>(1)?,
            "executable":r.get::<_,String>(2)?,"managed_by":r.get::<_,String>(3)?})),
    ).optional()?)
}

fn effective_identity(c: &Connection, lane: &str, engine: &str) -> Result<Value> {
    for scope in [lane, "global"] {
        if let Some(row) = desktop_identity(c, scope)? {
            ensure!(row["managed_by"] == "yangmao-ops", "选定实例不是受管浏览器；没有借用个人浏览器");
            return Ok(row);
        }
    }
    let _ = engine;
    anyhow::bail!("选定业务没有已登记的受管浏览器实例；不能按可执行文件推断身份")
}

fn config_version(c: &Connection, lane: &str, engine: &str) -> Result<i64> {
    let lane_at: Option<String> = c.query_row(
        "SELECT updated_at FROM desktop_browser_preferences WHERE scope=?1",
        [lane], |r| r.get(0)).optional()?;
    let global_at: Option<String> = c.query_row(
        "SELECT updated_at FROM desktop_browser_preferences WHERE scope='global'",
        [], |r| r.get(0)).optional()?;
    let at = lane_at.as_ref().or(global_at.as_ref()).cloned().unwrap_or_default();
    let scope = if lane_at.is_some() { lane } else { "global" };
    Ok(c.query_row(
        "SELECT COALESCE(MAX(version),0) FROM desktop_browser_config_versions WHERE scope=?1 AND engine=?2 AND updated_at=?3",
        params![scope, engine, at], |r| r.get(0))?)
}

pub(crate) fn browser_snapshot(c: &Connection, lane: &str) -> Result<Value> {
    let (engine, available) = effective_desktop(c, lane)?;
    let identity = effective_identity(c, lane, &engine)?;
    ensure!(available && identity["executable"] == find_engine(&engine).map(|p| p.to_string_lossy().into_owned()).unwrap_or_default(),
        "选定的受管浏览器实例不可用；没有改用其他浏览器");
    Ok(json!({
        "engine":engine,
        "instance_id":identity["instance_id"],
        "profile_id":identity["profile_id"],
        "executable":identity["executable"],
        "managed_by":identity["managed_by"],
        "config_version":config_version(c, lane, &engine)?
    }))
}

// 活跃实例判定窗口:扩展按 0.5 分钟 alarm 上报心跳,三倍窗口容忍单次
// 抖动;超出即视为休眠,不再作为派发对象。身份四元组(引擎/实例 UUID/
// profile 标记/新鲜心跳)全部来自扩展自报与配对表,不接受虚构值。
const ACTIVE_WINDOW_SECONDS: i64 = 180;

fn runtime_tables_ready(c: &Connection) -> bool {
    ["browser_extension_pairing", "browser_extension_runtime"].iter().all(|t| {
        c.query_row(
            "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name=?1)",
            [t], |r| r.get::<_, bool>(0)).unwrap_or(false)
    })
}

/// 当前活着的受管实例:已配对 + 引擎匹配 + 上报了实例身份 + 心跳新鲜。
/// 返回扩展自报的 instance_uuid/profile_tag,与 identities 表的
/// instance_id/profile_id 同值——set_desktop 登记时即从这里取。
pub(crate) fn live_instance(c: &Connection, engine: &str) -> Result<Option<Value>> {
    if !runtime_tables_ready(c) {
        return Ok(None);
    }
    let paired: bool = c.query_row(
        "SELECT EXISTS(SELECT 1 FROM browser_extension_pairing WHERE id=1)", [], |r| r.get(0))?;
    if !paired {
        return Ok(None);
    }
    let cutoff = (Utc::now() - chrono::Duration::seconds(ACTIVE_WINDOW_SECONDS)).to_rfc3339();
    Ok(c.query_row(
        "SELECT instance_uuid,profile_tag,build_id,booted_at,last_seen_at FROM browser_extension_runtime
         WHERE engine=?1 AND instance_uuid IS NOT NULL AND instance_uuid<>''
           AND profile_tag IS NOT NULL AND profile_tag<>'' AND last_seen_at>=?2
         ORDER BY last_seen_at DESC LIMIT 1",
        params![engine, cutoff],
        |r| Ok(json!({"instance_uuid":r.get::<_,String>(0)?,"profile_tag":r.get::<_,String>(1)?,
            "build_id":r.get::<_,String>(2)?,"booted_at":r.get::<_,String>(3)?,
            "last_seen_at":r.get::<_,String>(4)?}))).optional()?)
}

/// 调用方是否为活实例:引擎 + 实例 UUID + profile 标记与新鲜心跳行一致。
fn caller_live(c: &Connection, engine: &str, instance: &str, profile: &str) -> Result<bool> {
    Ok(live_instance(c, engine)?.is_some_and(|l| {
        l["instance_uuid"] == instance && l["profile_tag"] == profile
    }))
}

fn runtime_identity_text<'a>(rt: &'a Value, key: &str, max: usize) -> Option<&'a str> {
    rt[key].as_str().filter(|s| !s.is_empty() && s.len() <= max)
}

/// 配对扩展完成受管实例自报后，同步桌面路由登记身份。
///
/// 调用边界：`runtime_seen` 只在同源工作台或配对令牌已核验的入口内调用。
/// 实例 UUID/profile 标记仍以扩展自报为唯一来源；这里不写虚构身份，也不改
/// 用户选择的引擎。全局继承与已有 scoped 覆盖只要生效引擎相同，就一起轮换，
/// 否则会出现 global 已修复而 bilibili-metrics 等覆盖仍拿旧实例暗 409。
/// 重复心跳遇到同身份只读不写，避免把每次心跳都放大成配置版本漂移。
pub(crate) fn sync_runtime_identity(c: &Connection, rt: &Value) -> Result<bool> {
    let Some(engine) = runtime_identity_text(rt, "engine", 16).filter(|e| desktop_engine(e)) else {
        return Ok(false);
    };
    let Some(instance_id) = runtime_identity_text(rt, "instance_uuid", 96) else {
        return Ok(false);
    };
    let Some(profile_id) = runtime_identity_text(rt, "profile_tag", 96) else {
        return Ok(false);
    };
    if !runtime_tables_ready(c) || !["desktop_browser_preferences", "desktop_browser_identities", "desktop_browser_config_versions"]
        .iter().all(|table| c.query_row(
            "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name=?1)",
            [table], |r| r.get::<_, bool>(0)).unwrap_or(false)) {
        return Ok(false);
    }
    let paired: bool = c.query_row(
        "SELECT EXISTS(SELECT 1 FROM browser_extension_pairing WHERE id=1)", [], |r| r.get(0))?;
    if !paired {
        return Ok(false);
    }
    let Some(executable_path) = find_engine(engine) else {
        return Ok(false);
    };
    let executable = executable_path.to_string_lossy().into_owned();
    let global_engine = preference(c, "global")?.unwrap_or_else(|| "chrome".into());
    let prefs = {
        let mut q = c.prepare("SELECT scope,engine FROM desktop_browser_preferences")?;
        let rows = q.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))?
            .collect::<rusqlite::Result<BTreeMap<_, _>>>()?;
        rows
    };
    let identities = {
        let mut q = c.prepare("SELECT scope,instance_id,profile_id,executable,managed_by FROM desktop_browser_identities")?;
        let rows = q.query_map([], |r| Ok((
            r.get::<_, String>(0)?, r.get::<_, String>(1)?, r.get::<_, String>(2)?,
            r.get::<_, String>(3)?, r.get::<_, String>(4)?,
        )))?.collect::<rusqlite::Result<Vec<_>>>()?;
        rows
    };
    let mut identity_map = BTreeMap::new();
    for (scope, instance, profile, exe, managed) in identities {
        identity_map.insert(scope, (instance, profile, exe, managed));
    }
    let mut scopes: Vec<String> = prefs.keys().chain(identity_map.keys()).cloned().collect();
    if !scopes.iter().any(|scope| scope == "global") {
        scopes.push("global".into());
    }
    scopes.sort();
    scopes.dedup();

    let at = Utc::now().to_rfc3339();
    let mut changed = false;
    for scope in scopes {
        let own_preference = prefs.get(&scope);
        let effective_engine = own_preference.unwrap_or(&global_engine);
        if effective_engine != engine {
            continue;
        }
        let existing = identity_map.get(&scope);
        if existing.is_some_and(|(_, _, _, managed)| managed != "yangmao-ops") {
            continue;
        }
        if existing.is_some_and(|(instance, profile, exe, managed)|
            instance == instance_id && profile == profile_id && exe == &executable && managed == "yangmao-ops") {
            continue;
        }

        if own_preference.is_some() {
            c.execute("UPDATE desktop_browser_preferences SET engine=?2,updated_at=?3 WHERE scope=?1",
                params![scope, engine, at]).map_err(anyhow::Error::from)?;
        } else if scope == "global" {
            c.execute("INSERT INTO desktop_browser_preferences VALUES(?1,?2,?3)",
                params![scope, engine, at]).map_err(anyhow::Error::from)?;
        }
        c.execute("INSERT INTO desktop_browser_identities VALUES(?1,?2,?3,?4,?5,?6)
            ON CONFLICT(scope) DO UPDATE SET instance_id=excluded.instance_id,profile_id=excluded.profile_id,
                executable=excluded.executable,managed_by=excluded.managed_by,updated_at=excluded.updated_at",
            params![scope, instance_id, profile_id, executable, "yangmao-ops", at]).map_err(anyhow::Error::from)?;
        if own_preference.is_some() || scope == "global" {
            c.execute("INSERT INTO desktop_browser_config_versions(scope,engine,instance_id,profile_id,updated_at)
                VALUES(?1,?2,?3,?4,?5)", params![scope, engine, instance_id, profile_id, at])
                .map_err(anyhow::Error::from)?;
        }
        changed = true;
    }
    Ok(changed)
}

pub(crate) fn require_selected(c: &Connection, lane: &str, caller: &Value) -> Result<()> {
    let snap = browser_snapshot(c, lane)?;
    ensure!(["engine", "instance_id", "profile_id"].iter().all(|&key|
        caller[key].as_str().is_some_and(|s| !s.is_empty()) && caller[key] == snap[key])
        && caller_live(c, caller["engine"].as_str().unwrap_or_default(),
            caller["instance_id"].as_str().unwrap_or_default(), caller["profile_id"].as_str().unwrap_or_default())?,
        "Browser does not match the active managed instance");
    Ok(())
}

pub(crate) fn frozen_lease(c: &Connection, task: Option<i64>, lane: &str, target: &str) -> Result<(i64, Value)> {
    let snap = browser_snapshot(c, lane)?;
    let at = Utc::now().to_rfc3339();
    let engine = snap["engine"].as_str().context("浏览器快照缺引擎")?.to_owned();
    let instance_id = snap["instance_id"].as_str().context("浏览器快照缺实例")?.to_owned();
    let profile_id = snap["profile_id"].as_str().context("浏览器快照缺 profile")?.to_owned();
    let version = snap["config_version"].as_i64().context("浏览器快照缺配置版本")?;
    c.execute(
        "INSERT INTO desktop_browser_leases(task,lane,scope,engine,instance_id,profile_id,target,state,config_version,requested_at)
         VALUES(?1,?2,?3,?4,?5,?6,?7,'frozen',?8,?9)",
        params![task, lane, lane, engine, instance_id, profile_id, target, version, at]).map_err(anyhow::Error::from)?;
    Ok((c.last_insert_rowid(), snap))
}

pub(crate) fn resume_lease(c: &Connection, lease: i64, lane: &str, target: &str) -> Result<Value> {
    let chosen: Option<(String, String, String, String, String, i64, String)> = c.query_row(
        "SELECT engine,instance_id,profile_id,target,state,config_version,scope FROM desktop_browser_leases WHERE id=?1",
        [lease], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?, r.get(5)?, r.get(6)?))).optional()?;
    let Some((engine, instance_id, profile_id, saved_target, state, version, scope)) = chosen else {
        anyhow::bail!("浏览器租约不存在");
    };
    ensure!(saved_target == target && state == "frozen" && scope == lane, "浏览器租约与本次动作不匹配");
    let snap = browser_snapshot(c, lane)?;
    ensure!(snap["engine"] == engine && snap["instance_id"] == instance_id
        && snap["profile_id"] == profile_id && snap["config_version"] == version,
        "浏览器配置或实例已变化；原租约停止，未重复提交");
    Ok(json!({"engine":engine,"instance_id":instance_id,"profile_id":profile_id,"config_version":version}))
}

pub(crate) fn close_lease(c: &Connection, lease: i64, state: &str) -> Result<()> {
    c.execute("UPDATE desktop_browser_leases SET state=?2,finished_at=?3 WHERE id=?1 AND state='frozen'",
        params![lease, state, Utc::now().to_rfc3339()]).map_err(anyhow::Error::from)?;
    Ok(())
}

pub(crate) fn schema(c: &Connection) -> Result<()> {
    c.execute_batch(
        "CREATE TABLE IF NOT EXISTS browser_route_policy(
        lane TEXT PRIMARY KEY,engine TEXT NOT NULL,strategy TEXT NOT NULL,group_key TEXT,
        profile_lane TEXT NOT NULL,updated_at TEXT NOT NULL,
        FOREIGN KEY(profile_lane) REFERENCES firefox_profiles(lane));
        CREATE TABLE IF NOT EXISTS normal_firefox_preferences(
          lane TEXT PRIMARY KEY, selected_at TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS desktop_browser_preferences(
          scope TEXT PRIMARY KEY, engine TEXT NOT NULL, updated_at TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS desktop_browser_identities(
          scope TEXT PRIMARY KEY, instance_id TEXT NOT NULL, profile_id TEXT NOT NULL,
          executable TEXT NOT NULL, managed_by TEXT NOT NULL, updated_at TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS desktop_browser_config_versions(
          version INTEGER PRIMARY KEY AUTOINCREMENT, scope TEXT NOT NULL, engine TEXT NOT NULL,
          instance_id TEXT NOT NULL, profile_id TEXT NOT NULL, updated_at TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS desktop_browser_leases(
          id INTEGER PRIMARY KEY, task INTEGER, lane TEXT NOT NULL, scope TEXT NOT NULL,
          engine TEXT NOT NULL, instance_id TEXT NOT NULL, profile_id TEXT NOT NULL,
          target TEXT NOT NULL, state TEXT NOT NULL, config_version INTEGER NOT NULL,
          requested_at TEXT NOT NULL, finished_at TEXT);
        CREATE TABLE IF NOT EXISTS desktop_browser_open_requests(
          id INTEGER PRIMARY KEY,task INTEGER,lane TEXT NOT NULL,engine TEXT NOT NULL,
          target TEXT NOT NULL,requested_at TEXT NOT NULL,state TEXT NOT NULL,finished_at TEXT,
          instance_id TEXT,profile_id TEXT,config_version INTEGER,
          claimed_at TEXT,lease_id INTEGER,tab_id INTEGER,error TEXT);
        CREATE TABLE IF NOT EXISTS desktop_browser_observations(
          task INTEGER NOT NULL,day TEXT NOT NULL,digest TEXT NOT NULL,reported_by TEXT NOT NULL,
          observer TEXT NOT NULL,observed_at TEXT NOT NULL,recorded_at TEXT NOT NULL,body TEXT NOT NULL,
          PRIMARY KEY(task,digest));
        CREATE TABLE IF NOT EXISTS desktop_browser_shot_requests(
          id INTEGER PRIMARY KEY,day TEXT NOT NULL,lane TEXT NOT NULL,engine TEXT NOT NULL,
          requested_url TEXT,actor TEXT,
          requested_at TEXT NOT NULL,state TEXT NOT NULL,finished_at TEXT,
          instance_id TEXT,profile_id TEXT,config_version INTEGER,
          claimed_at TEXT,lease_id INTEGER,
          tab_id INTEGER,source_url TEXT,captured_at TEXT,
          mime TEXT,width INTEGER,height INTEGER,sha256 TEXT,path TEXT,bytes INTEGER,error TEXT);",
    )?;
    migrate_desktop_tables(c)?;
    Ok(())
}

fn migrate_desktop_tables(c: &Connection) -> Result<()> {
    fn columns(c: &Connection, table: &str) -> Result<Vec<String>> {
        let sql = format!("PRAGMA table_info({table})");
        let mut stmt = c.prepare(&sql)?;
        let rows = stmt.query_map([], |r| r.get::<_, String>(1))?;
        rows.collect::<rusqlite::Result<Vec<_>>>().map_err(Into::into)
    }
    let exists = |table: &str| -> Result<bool> {
        Ok(c.query_row(
            "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name=?1)",
            [table], |r| r.get::<_, bool>(0))?)
    };
    if !exists("browser_extension_jobs")? && !exists("desktop_browser_open_requests")? {
        return Ok(());
    }
    if exists("browser_extension_jobs")? {
        let jobs = columns(c, "browser_extension_jobs")?;
        for (name, ddl) in [
            ("instance_id", "ALTER TABLE browser_extension_jobs ADD COLUMN instance_id TEXT"),
            ("profile_id", "ALTER TABLE browser_extension_jobs ADD COLUMN profile_id TEXT"),
            ("config_version", "ALTER TABLE browser_extension_jobs ADD COLUMN config_version INTEGER"),
        ] {
            if !jobs.iter().any(|v| v == name) { c.execute_batch(ddl)?; }
        }
    }
    if exists("desktop_browser_open_requests")? {
        let opens = columns(c, "desktop_browser_open_requests")?;
        for (name, ddl) in [
            ("instance_id", "ALTER TABLE desktop_browser_open_requests ADD COLUMN instance_id TEXT"),
            ("profile_id", "ALTER TABLE desktop_browser_open_requests ADD COLUMN profile_id TEXT"),
            ("config_version", "ALTER TABLE desktop_browser_open_requests ADD COLUMN config_version INTEGER"),
            ("claimed_at", "ALTER TABLE desktop_browser_open_requests ADD COLUMN claimed_at TEXT"),
            ("lease_id", "ALTER TABLE desktop_browser_open_requests ADD COLUMN lease_id INTEGER"),
            ("tab_id", "ALTER TABLE desktop_browser_open_requests ADD COLUMN tab_id INTEGER"),
            ("error", "ALTER TABLE desktop_browser_open_requests ADD COLUMN error TEXT"),
        ] {
            if !opens.iter().any(|v| v == name) { c.execute_batch(ddl)?; }
        }
    }
    Ok(())
}

pub(crate) fn normal_x(app:&App,lane:&str)->bool{
    matches!(lane,"x-short"|"x-article") && normal_mode(app)
}

pub(crate) fn normal_mode(app:&App)->bool{
    app.firefox_observer.as_ref().and_then(|cfg|cfg.fixture_origin()).is_none()
}
fn desktop_engine(v:&str)->bool{matches!(v,"chrome"|"edge"|"firefox")}

pub(crate) fn open_normal_x(c:&Connection,task:i64,lane:&str,url:&str,engine:Option<&str>)->ApiResult<Value>{
    let article_draft=url.strip_prefix("https://x.com/compose/articles/edit/")
        .is_some_and(|id|(15..=20).contains(&id.len())&&id.bytes().all(|b|b.is_ascii_digit()));
    if !((lane=="x-short"&&url=="https://x.com/compose/post")||
        (lane=="x-article"&&(url=="https://x.com/compose/articles"||article_draft))){
        return Err(invalid(StatusCode::CONFLICT,"不属于本单的 X 编辑地址"));
    }
    request_desktop_tab(c,Some(task),lane,url,engine)
}

fn preference(c:&Connection,scope:&str)->Result<Option<String>>{
    Ok(c.query_row("SELECT engine FROM desktop_browser_preferences WHERE scope=?1",[scope],|r|r.get(0)).optional()?)
}
pub(crate) fn effective_desktop(c:&Connection,lane:&str)->Result<(String,bool)>{
    let engine=match preference(c,lane)?{Some(v)=>v,None=>preference(c,"global")?.unwrap_or_else(||"chrome".into())};
    let available=desktop_engine(&engine)&&find_engine(&engine).is_some();
    Ok((engine,available))
}
pub(crate) fn request_desktop_tab(c:&Connection,task:Option<i64>,lane:&str,url:&str,chosen:Option<&str>)->ApiResult<Value>{
    if let Some(chosen)=chosen{
        let configured=effective_desktop(c,lane)?.0;
        if chosen!=configured{return Err(invalid(StatusCode::CONFLICT,"本次浏览器覆盖已停用；请使用设置中的选定浏览器"));}
    }
    let snap=browser_snapshot(c,lane).map_err(|e|invalid(StatusCode::CONFLICT,&e.to_string()))?;
    let engine=snap["engine"].as_str().unwrap_or_default().to_owned();
    if !desktop_engine(&engine){return Err(invalid(StatusCode::BAD_REQUEST,"请选择 Chrome、Edge 或 Firefox"));}
    let at=Utc::now().to_rfc3339();
    let (lease,_)=frozen_lease(c,task,lane,url).map_err(|e|invalid(StatusCode::CONFLICT,&e.to_string()))?;
    c.execute("INSERT INTO desktop_browser_open_requests(task,lane,engine,target,requested_at,state,instance_id,profile_id,config_version,lease_id)
        VALUES(?1,?2,?3,?4,?5,'dispatching',?6,?7,?8,?9)",params![task,lane,engine,url,at,
        snap["instance_id"].as_str().unwrap_or_default(),snap["profile_id"].as_str().unwrap_or_default(),
        snap["config_version"].as_i64().unwrap_or_default(),lease]).map_err(anyhow::Error::from)?;
    let id=c.last_insert_rowid();
    // 派发不再同步起浏览器:验证活实例存在后把请求留在扩展领取队列,
    // 由配对扩展 next/claim/finish 推进;租约保持 frozen 直到收尾。
    if let Err(e)=launch_managed_tab(c,&snap,url){
        c.execute("UPDATE desktop_browser_open_requests SET state='launch_failed',finished_at=?2 WHERE id=?1",
            params![id,Utc::now().to_rfc3339()]).map_err(anyhow::Error::from)?;
        close_lease(c, lease, "failed").map_err(anyhow::Error::from)?;
        return Err(invalid(StatusCode::CONFLICT,&format!("{engine} 未收到打开请求（回执 #{id}）：{e}")));
    }
    c.execute("UPDATE desktop_browser_open_requests SET state='open_requested' WHERE id=?1 AND state='dispatching'",
        params![id]).map_err(anyhow::Error::from)?;
    Ok(json!({"id":id,"state":"open_requested","engine":engine,"browser":format!("regular_{engine}"),
        "lane":lane,"task":task,"requested_at":at,"page_verified":false,"account_verified":false,
        "lease":lease,"instance_id":snap["instance_id"],"profile_id":snap["profile_id"],"config_version":snap["config_version"]}))
}

fn manual_targets(lane:&str)->Vec<(&'static str,&'static str)>{
    if lane=="x-intake"{return crate::morning_round::manual_browser_sources(lane);}
    let target=metric(lane).or_else(||match lane{
        "x-readback"|"x-validation"=>Some("https://x.com/ymtuanlive"),
        "wechat-mp"=>Some("https://mp.weixin.qq.com/"),
        _=>None,
    });
    target.map_or_else(Vec::new,|url|vec![("home",url)])
}

fn read_for_app(c:&Connection,app:&App)->Result<Value>{
    let mut value=read(c)?;
    if !normal_mode(app){return Ok(value);}
    value["desktop"]=desktop_settings(c)?;
    for row in value["routes"].as_array_mut().into_iter().flatten(){
        let lane=row["lane"].as_str().unwrap_or_default();
        if !desktop_lane(lane){continue;}
        let targets=manual_targets(lane);
        let (engine,available)=effective_desktop(c,lane)?;
        row["desktop_open"]=json!({"engine":engine,"available":available});
        row["manual_targets"]=json!(targets.iter().map(|(id,url)|json!({"id":id,"label":url})).collect::<Vec<_>>());
    }
    Ok(value)
}

fn metric(lane: &str) -> Option<&'static str> {
    METRICS
        .iter()
        .find(|(key, _)| *key == lane)
        .map(|(_, url)| *url)
}

fn shareable(lane: &str) -> bool {
    metric(lane).is_some() || matches!(lane, "x-article" | "x-short" | "wechat-mp") || relationship_reader(lane)
}

pub(crate) fn relationship_reader(lane: &str) -> bool {
    matches!(lane, "x-follow" | "x-unfollow")
}

fn active(c: &Connection, lane: &str) -> Result<bool> {
    Ok(c.query_row(
        "SELECT EXISTS(SELECT 1 FROM firefox_slots WHERE lane=?1
        AND state IN ('reserved','attached','human','reconcile'))",
        [lane],
        |r| r.get(0),
    )?)
}

fn active_group_profile(c: &Connection, lane: &str) -> Result<bool> {
    let path: Option<String> = c
        .query_row(
            "SELECT profile FROM firefox_profiles WHERE lane=?1",
            [lane],
            |r| r.get(0),
        )
        .optional()?;
    let Some(path) = path else { return Ok(false) };
    let lock = Path::new(&path).join("yangmao-shared-window.lock");
    let file = match std::fs::OpenOptions::new()
        .read(true)
        .write(true)
        .open(lock)
    {
        Ok(file) => file,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(false),
        Err(e) => return Err(e.into()),
    };
    Ok(file.try_lock().is_err())
}

pub(crate) fn exclusive_executable(c: &Connection, lane: &str) -> Result<Option<PathBuf>> {
    let stored: Option<(String, String)> = c
        .query_row(
            "SELECT engine,strategy FROM browser_route_policy WHERE lane=?1",
            [lane],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()?;
    let Some((engine, strategy)) = stored else {
        return Ok(None);
    };
    ensure!(
        strategy == "exclusive",
        "本业务已配置共享窗口，请使用原共享入口；不自动改用独占配置"
    );
    ensure!(
        matches!(engine.as_str(), "auto" | "firefox"),
        "此浏览器没有已适配的受管启动器"
    );
    Ok(Some(
        find_engine("firefox").context("没有可匹配已存策略的 Firefox")?,
    ))
}

pub(crate) fn shared_profile(
    c: &Connection,
    lane: &str,
) -> Result<Option<(String, PathBuf, PathBuf)>> {
    let row: Option<(String, String, String)> = c
        .query_row(
            "SELECT p.group_key,p.profile_lane,f.profile FROM browser_route_policy p
        JOIN firefox_profiles f ON f.lane=p.profile_lane WHERE p.lane=?1 AND p.strategy='shared'",
            [lane],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )
        .optional()?;
    let Some((group, owner, profile)) = row else {
        return Ok(None);
    };
    let owner_elsewhere: bool = c.query_row(
        "SELECT EXISTS(SELECT 1 FROM firefox_slots f
        LEFT JOIN browser_route_policy p ON p.lane=f.lane WHERE f.lane=?1
        AND f.state IN ('reserved','attached','human','reconcile') AND
        (p.strategy IS NULL OR p.strategy<>'shared' OR p.group_key<>?2))",
        params![owner, group],
        |r| r.get(0),
    )?;
    ensure!(
        shareable(lane)
            && shareable(&owner)
            && !owner_elsewhere
            && (metric(lane).is_none() || !active(c, lane)?),
        "原 profile 或标签仍有独占业务"
    );
    Ok(Some((
        group,
        PathBuf::from(profile),
        find_engine("firefox").context("没有可用受管 Firefox")?,
    )))
}

pub(crate) fn read(c: &Connection) -> Result<Value> {
    let mut out = Vec::new();
    for &(lane, label) in browser_work::lanes() {
        let stored=c.query_row("SELECT engine,strategy,group_key,profile_lane,updated_at FROM browser_route_policy WHERE lane=?1",
            [lane],|r|Ok((r.get::<_,String>(0)?,r.get::<_,String>(1)?,r.get::<_,Option<String>>(2)?,
                r.get::<_,String>(3)?,r.get::<_,String>(4)?))).optional()?;
        let own: Option<String> = c
            .query_row(
                "SELECT account FROM firefox_profiles WHERE lane=?1",
                [lane],
                |r| r.get(0),
            )
            .optional()?;
        let metrics = metric(lane).is_some();
        let configured=stored.as_ref().map(|(engine,strategy,group,profile,at)|
            json!({"engine":engine,"strategy":strategy,"group":group,"profile_lane":profile,"updated_at":at}));
        let status = stored.as_ref().map(|(_, strategy, _, _, _)| {
            if strategy == "shared" {
                if relationship_reader(lane) {
                    "shared_relationship_read_only"
                } else if matches!(lane, "x-article" | "x-short" | "bilibili-metrics") {
                    "shared_workbench_candidate"
                } else {
                    "shared_local_verification_only"
                }
            } else {
                "exclusive_policy"
            }
        });
        let window_in_use = stored
            .as_ref()
            .map(|(_, _, _, owner, _)| active_group_profile(c, owner))
            .transpose()?
            .unwrap_or(false);
        out.push(json!({"lane":lane,"label":label,"platform_tab":metric(lane).map(|url|json!({"key":lane,"entry":url})),
            "recommended":{"engine":"auto","strategy":if shareable(lane){"shared"}else{"exclusive"},
                "lock_scope":if matches!(lane,"x-article"|"x-short"){"draft_tab"}else if metrics||relationship_reader(lane){"platform_tab"}else{"window"},
                "group":shareable(lane).then_some("yangmao-work")},
            "configured":configured,"operational_status":status,"existing_profile_registered":own.is_some(),"active_original_slot":active(c,lane)?||window_in_use,
            "relationship_actions":relationship_reader(lane).then_some("manual_receipts_only"),
            "effective":if configured.is_some(){"configured"}
                else if own.is_some(){"existing_exclusive_profile"} else {"not_configured"}}));
    }
    Ok(json!({"discovered":discover(),"routes":out,
        "scope":"registered_workbench_profiles_only","existing_profile_migration":false}))
}

pub(crate) fn set(c: &mut Connection, args: &[String]) -> Result<Value> {
    let get = |flag| crate::opt(args, flag);
    let lane = get("--lane").context("缺业务名称")?;
    let engine = get("--engine").unwrap_or("auto");
    let strategy = get("--strategy").context("须选择 shared 或 exclusive")?;
    let profile = get("--profile-lane").unwrap_or(lane);
    let group = get("--group");
    save(c, lane, engine, strategy, profile, group)
}

fn save(
    c: &mut Connection,
    lane: &str,
    engine: &str,
    strategy: &str,
    profile: &str,
    group: Option<&str>,
) -> Result<Value> {
    ensure!(
        browser_work::lanes().iter().any(|(id, _)| *id == lane),
        "未知业务"
    );
    ensure!(
        matches!(engine, "auto" | "firefox"),
        "当前只适配工作台管理的 Firefox；其他浏览器仅可发现"
    );
    match strategy {
        "shared" => {
            ensure!(
                shareable(lane) && shareable(profile),
                "共享仅允许已登记的发布、统计和只读关系业务"
            );
            ensure!(
                group.is_some_and(|key| (1..=48).contains(&key.len())
                    && key.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')),
                "共享窗口需要安全的组名"
            );
        }
        "exclusive" => ensure!(
            profile == lane && group.is_none(),
            "独占业务只使用本业务原配置，不能指定共享组"
        ),
        _ => anyhow::bail!("未知窗口策略"),
    }
    let tx = c.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let current_profile: Option<String> = tx
        .query_row(
            "SELECT profile_lane FROM browser_route_policy WHERE lane=?1",
            [lane],
            |r| r.get(0),
        )
        .optional()?;
    // Joining an unchanged group adds an idle read-only lane. Replacing a
    // running lane, its owner, its profile or its group still requires release.
    let additive_relationship = relationship_reader(lane)
        && strategy=="shared"
        && current_profile.as_deref().is_none_or(|owner| owner==lane)
        && tx.query_row("SELECT EXISTS(SELECT 1 FROM browser_route_policy
            WHERE lane<>?1 AND strategy='shared' AND group_key=?2 AND profile_lane=?3 AND engine=?4)",
            params![lane,group,profile,engine],|r|r.get::<_,bool>(0))?
        && !tx.query_row("SELECT EXISTS(SELECT 1 FROM firefox_slots f
            LEFT JOIN browser_route_policy p ON p.lane=f.lane WHERE f.lane=?1
            AND f.state IN ('reserved','attached','human','reconcile')
            AND (p.strategy IS NULL OR p.strategy<>'shared' OR p.group_key<>?2))",
            params![profile,group],|r|r.get::<_,bool>(0))?;
    ensure!(
        !active(&tx, lane)?
            && (additive_relationship
                || (!active(&tx, profile)? && !active_group_profile(&tx, profile)?))
            && !active_group_profile(&tx, current_profile.as_deref().unwrap_or(lane))?,
        "已有业务保留原占用，不能改在办窗口路由"
    );
    if relationship_reader(lane) {
        let registered: bool = tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM firefox_profiles WHERE lane=?1 AND account=?2)",
            params![lane, crate::relationship::ACCOUNT],
            |r| r.get(0),
        )?;
        ensure!(registered, "关系业务须先登记该账号的受管 profile");
    }
    let registered: bool = tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM firefox_profiles WHERE lane=?1)",
        [profile],
        |r| r.get(0),
    )?;
    ensure!(registered, "目标窗口须先由原入口登记受控 Firefox profile");
    let invalid: bool = tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM browser_route_policy WHERE lane<>?1 AND
        ((group_key=?2 AND (profile_lane<>?3 OR engine<>?4)) OR
        (profile_lane=?3 AND (group_key IS NULL OR ?2 IS NULL OR group_key<>?2))))",
        params![lane, group, profile, engine],
        |r| r.get(0),
    )?;
    ensure!(
        !invalid,
        "同组必须同浏览器和 profile，同一 profile 不能划给另一组或独占业务"
    );
    tx.execute("INSERT INTO browser_route_policy VALUES(?1,?2,?3,?4,?5,?6)
        ON CONFLICT(lane) DO UPDATE SET engine=excluded.engine,strategy=excluded.strategy,group_key=excluded.group_key,
            profile_lane=excluded.profile_lane,updated_at=excluded.updated_at",
        params![lane,engine,strategy,group,profile,Utc::now().to_rfc3339()])?;
    tx.commit()?;
    read(c)
}

pub(crate) fn plan_fixture(c: &Connection, db: &Path, args: &[String]) -> Result<Value> {
    let group = crate::opt(args, "--group").context("需显式选择试验组")?;
    let origin = crate::opt(args, "--firefox-fixture-origin").context("仅支持隔离验证")?;
    let mut rows=c.prepare("SELECT p.lane,p.profile_lane,f.profile FROM browser_route_policy p
        JOIN firefox_profiles f ON f.lane=p.profile_lane WHERE p.group_key=?1 AND strategy='shared'")?;
    let configs = rows
        .query_map([group], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, String>(2)?,
            ))
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    let first = configs.first().context("尚未配置该共享组")?;
    let mut tabs = BTreeMap::new();
    for (lane, owner, _) in &configs {
        ensure!(
            owner == &first.1 && !active(c, lane)? && !active(c, owner)?,
            "路由或原业务占用已变化"
        );
        ensure!(metric(lane).is_some(), "配置包含不允许的共享平台");
        tabs.insert(lane.clone(), format!("{origin}/metrics/{lane}"));
    }
    ensure!(tabs.len() >= 2, "至少选两个统计平台做复用验证");
    let exe = find_engine("firefox").context("未发现可用 Firefox")?;
    let cfg = firefox_observer::Config::new(
        exe.to_str().context("Firefox 路径无效")?,
        Some(origin),
        crate::daily_database(db),
    )?;
    let mismatch = crate::opt(args, "--wrong-page").map(str::to_owned);
    cfg.verify_metric_group(db, Path::new(&first.2), tabs, mismatch)
}

pub(crate) async fn view(State(app): State<Arc<App>>, h: HeaderMap) -> ApiResult<Json<Value>> {
    same_host(&app, &h)?;
    Ok(Json(read_for_app(&*(connection(&app.db)?),&app)?))
}

#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct PolicyUpdate {
    lane: String,
    engine: String,
    strategy: String,
    profile_lane: Option<String>,
    group: Option<String>,
}

pub(crate) async fn update(
    State(app): State<Arc<App>>,
    h: HeaderMap,
    Json(input): Json<PolicyUpdate>,
) -> ApiResult<Json<Value>> {
    same_host(&app, &h)?;
    let mut c = connection(&app.db)?;
    let guard = app
        .observed_firefox
        .try_lock()
        .map_err(|_| invalid(StatusCode::CONFLICT, "有原浏览器操作正在处理，请稍后保存"))?;
    save(
        &mut c,
        &input.lane,
        &input.engine,
        &input.strategy,
        input.profile_lane.as_deref().unwrap_or(&input.lane),
        input.group.as_deref(),
    )
    .map_err(|error| invalid(StatusCode::CONFLICT, &error.to_string()))?;
    drop(guard);
    Ok(Json(read_for_app(&c,&app)?))
}

#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct PageOpen {lane:String,target:String}

pub(crate) async fn open_business(State(app):State<Arc<App>>,h:HeaderMap,Json(input):Json<PageOpen>)->ApiResult<Json<Value>>{
    same_host(&app,&h)?;
    if !normal_mode(&app)||!crate::daily_database(&app.db){
        return Err(invalid(StatusCode::FORBIDDEN,"仅正式工作台可以打开业务网站"));
    }
    let (_,url)=manual_targets(&input.lane).into_iter().find(|(id,_)|*id==input.target)
        .ok_or_else(||invalid(StatusCode::NOT_FOUND,"请选择已登记的业务页面"))?;
    let c=connection(&app.db)?;
    let account:Option<String>=if input.lane.starts_with("x-"){
        Some(crate::relationship::ACCOUNT.into())
    }else if input.lane=="bilibili-metrics"{
        Some(crate::video_metrics::BILI_ACCOUNT.into())
    }else{c.query_row("SELECT account FROM firefox_profiles WHERE lane=?1",[&input.lane],|r|r.get(0))
        .optional().map_err(anyhow::Error::from)?};
    if let Some(account)=account{
        if browser_work::held_for(&c,&account,&input.lane)?.is_some(){
            return Err(invalid(StatusCode::CONFLICT,"本业务有访问停点，请先按原记录核实恢复"));
        }
    }
    Ok(Json(request_desktop_tab(&c,None,&input.lane,url,None)?))
}

fn desktop_lane(lane:&str)->bool{
    metric(lane).is_some()||matches!(lane,"x-short"|"x-article"|"x-intake"|"x-follow"|"x-unfollow"|"x-readback"|"x-validation"|"wechat-mp")
}

/// 站点核对用的受管实例清单:仅收录偏好所指 lane 的活实例,且活实例的
/// 引擎/实例 UUID/profile 标记与登记身份逐字段相符;休眠、未配对、
/// 身份不符或引擎不可用的 lane 一律缺席,绝不返回凭据或历史。
fn managed_instances(c: &Connection) -> Result<Value> {
    let mut scopes = vec!["global".to_owned()];
    for &(lane, _) in browser_work::lanes() {
        if desktop_lane(lane) && !scopes.iter().any(|s| s == lane) {
            scopes.push(lane.to_owned());
        }
    }
    let mut out = serde_json::Map::new();
    for scope in scopes {
        let Ok(snap) = browser_snapshot(c, &scope) else { continue };
        let engine = snap["engine"].as_str().unwrap_or_default();
        if !desktop_engine(engine) { continue; }
        let Ok(Some(live)) = live_instance(c, engine) else { continue };
        if live["instance_uuid"] == snap["instance_id"] && live["profile_tag"] == snap["profile_id"] {
            out.insert(scope, json!({"engine":engine,"instance_id":snap["instance_id"],
                "profile_id":snap["profile_id"],"config_version":snap["config_version"]}));
        }
    }
    Ok(Value::Object(out))
}

/// 打开请求收尾:派发后超过窗口仍未被领取/完成的请求落 expired 并
/// 释放对应冻结租约;claimed 超时同样收尾,扩展中途死亡不留死租约。
const OPEN_WINDOW_MINUTES: i64 = 10;
fn settle_open_requests(c: &Connection, at: &str) -> Result<()> {
    let rows = c.prepare(
        "SELECT id,lease_id FROM desktop_browser_open_requests
         WHERE state IN ('dispatching','open_requested','claimed')
           AND julianday(requested_at)<=julianday(?1,?2)")?
        .query_map(params![at, format!("-{OPEN_WINDOW_MINUTES} minutes")],
            |r| Ok((r.get::<_, i64>(0)?, r.get::<_, Option<i64>>(1)?)))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    for (id, lease) in rows {
        c.execute(
            "UPDATE desktop_browser_open_requests SET state='expired',finished_at=?2
             WHERE id=?1 AND state IN ('dispatching','open_requested','claimed')",
            params![id, at]).map_err(anyhow::Error::from)?;
        if let Some(l) = lease { close_lease(c, l, "failed")?; }
    }
    Ok(())
}

fn desktop_settings(c:&Connection)->Result<Value>{
    settle_open_requests(c,&Utc::now().to_rfc3339())?;
    let mut q=c.prepare("SELECT scope,engine FROM desktop_browser_preferences WHERE scope<>'global' ORDER BY scope")?;
    let overrides=q.query_map([],|r|Ok((r.get::<_,String>(0)?,r.get::<_,String>(1)?)))?
        .collect::<rusqlite::Result<BTreeMap<_,_>>>()?;
    let mut q=c.prepare("SELECT id,task,lane,engine,requested_at,state,instance_id,profile_id,config_version FROM desktop_browser_open_requests
        ORDER BY id DESC LIMIT 20")?;
    let opens=q.query_map([],|r|Ok(json!({"id":r.get::<_,i64>(0)?,"task":r.get::<_,Option<i64>>(1)?,
        "lane":r.get::<_,String>(2)?,"engine":r.get::<_,String>(3)?,"requested_at":r.get::<_,String>(4)?,
        "state":r.get::<_,String>(5)?,"page_verified":false,"account_verified":false,
        "instance_id":r.get::<_,Option<String>>(6)?,"profile_id":r.get::<_,Option<String>>(7)?,
        "config_version":r.get::<_,Option<i64>>(8)?})))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    Ok(json!({"default":preference(c,"global")?.unwrap_or_else(||"chrome".into()),
        "overrides":overrides,"available":(["chrome","edge","firefox"].map(|engine|
            json!({"engine":engine,"installed":find_engine(engine).is_some()}))),
        "managed_identity":desktop_identity(c,"global")?.unwrap_or_default(),
        "managed_instances":managed_instances(c)?,
        "recent_open_requests":opens}))
}

#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct DesktopPreference {scope:String,engine:Option<String>}

#[cfg(test)]
thread_local! {
    static LAUNCHES: std::cell::RefCell<Vec<Value>> = const { std::cell::RefCell::new(Vec::new()) };
}

/// 派发前核验:扩展已配对、存在新鲜心跳的活实例,且其自报身份与冻结快照一致。
/// 打开请求与截图请求共用;不通过即由调用方把请求落失败态并释放租约。
fn ensure_live_managed(c: &Connection, snap: &Value) -> Result<()> {
    let engine = snap["engine"].as_str().context("浏览器快照缺引擎")?;
    let instance_id = snap["instance_id"].as_str().context("浏览器快照缺实例")?;
    let profile_id = snap["profile_id"].as_str().context("浏览器快照缺 profile")?;
    let paired: bool = c.query_row(
        "SELECT EXISTS(SELECT 1 FROM browser_extension_pairing WHERE id=1)", [], |r| r.get(0))
        .unwrap_or(false);
    ensure!(paired, "扩展未配对，受管请求无法派发");
    let live = live_instance(c, engine)?.context("没有已配对且活跃的受管实例")?;
    ensure!(live["instance_uuid"] == instance_id && live["profile_tag"] == profile_id,
        "活跃实例与冻结身份不符，未派发");
    Ok(())
}

// 生产路径:不再起裸 exe。派发的实质动作是把打开请求留在扩展领取队列,
// 这里核验「活实例存在且与冻结身份一致」;真正的开页由配对扩展
// next→claim→tabs.create→finish 推进,完成后由 finish 关闭租约。
#[cfg(not(test))]
fn launch_managed_tab(c:&Connection,snap:&Value,_url:&str)->Result<()> {
    ensure_live_managed(c, snap)
}

#[cfg(test)]
fn launch_managed_tab(_c:&Connection,snap:&Value,url:&str)->Result<()> {
    LAUNCHES.with(|v| v.borrow_mut().push(json!({
        "engine":snap["engine"],"instance_id":snap["instance_id"],"profile_id":snap["profile_id"],
        "config_version":snap["config_version"],"target":url
    })));
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;


    fn launch_log() -> Vec<Value> {
        LAUNCHES.with(|v| v.borrow().clone())
    }

    fn reset_launches() { LAUNCHES.with(|v| v.borrow_mut().clear()); }
    fn lease_state(c: &Connection, id: i64) -> String {
        c.query_row("SELECT state FROM desktop_browser_leases WHERE id=?1", [id], |r| r.get::<_,String>(0)).unwrap()
    }

    #[test]
    fn launch_probe_records_exact_instance_and_call_count() {
        reset_launches();
        let c = db();
        set(&c, "global", "chrome");
        request_desktop_tab(&c, None, "x-short", "https://x.com/compose/post", None).unwrap();
        request_desktop_tab(&c, None, "x-short", "https://x-draft-2", None).unwrap();
        let log = launch_log();
        assert_eq!(log.len(), 2);
        assert!(log.iter().all(|v| v["engine"] == "chrome"
            && v["instance_id"] == "managed-global-chrome"
            && v["profile_id"] == "managed-global-chrome-profile"));
        assert_eq!(log[0]["target"], "https://x.com/compose/post");
        assert_eq!(log[1]["target"], "https://x-draft-2");
        assert_eq!(log[0]["config_version"], super::config_version(&c, "x-short", "chrome").unwrap());
    }
    fn db() -> Connection {
        let c = Connection::open_in_memory().unwrap();
        schema(&c).unwrap();
        c
    }

    fn set_instance(c: &Connection, scope: &str, engine: &str, managed: &str, executable: String) {
        let at = Utc::now().to_rfc3339();
        c.execute("INSERT INTO desktop_browser_preferences VALUES(?1,?2,?3) ON CONFLICT(scope) DO UPDATE SET engine=excluded.engine,updated_at=excluded.updated_at", params![scope, engine, at]).unwrap();
        let instance = format!("{scope}-{engine}-{managed}");
        let profile = format!("{instance}-profile");
        c.execute("INSERT INTO desktop_browser_identities VALUES(?1,?2,?3,?4,?5,?6) ON CONFLICT(scope) DO UPDATE SET instance_id=excluded.instance_id,profile_id=excluded.profile_id,executable=excluded.executable,managed_by=excluded.managed_by,updated_at=excluded.updated_at", params![scope, instance, profile, executable, managed, at]).unwrap();
        c.execute("INSERT INTO desktop_browser_config_versions(scope,engine,instance_id,profile_id,updated_at) VALUES(?1,?2,?3,?4,?5)", params![scope, engine, instance, profile, at]).unwrap();
    }
    fn set(c: &Connection, scope: &str, engine: &str) {
        let at = Utc::now().to_rfc3339();
        c.execute("INSERT INTO desktop_browser_preferences VALUES(?1,?2,?3) ON CONFLICT(scope) DO UPDATE SET engine=excluded.engine,updated_at=excluded.updated_at", params![scope, engine, at]).unwrap();
        let instance = format!("managed-{scope}-{engine}");
        let profile = format!("{instance}-profile");
        let executable = format!("isolated://{engine}/managed-profile");
        c.execute("INSERT INTO desktop_browser_identities VALUES(?1,?2,?3,?4,?5,?6) ON CONFLICT(scope) DO UPDATE SET instance_id=excluded.instance_id,profile_id=excluded.profile_id,executable=excluded.executable,managed_by=excluded.managed_by,updated_at=excluded.updated_at", params![scope, instance, profile, executable, "yangmao-ops", at]).unwrap();
        c.execute("INSERT INTO desktop_browser_config_versions(scope,engine,instance_id,profile_id,updated_at) VALUES(?1,?2,?3,?4,?5)", params![scope, engine, instance, profile, at]).unwrap();
    }

    #[test]
    fn lease_survives_config_change_and_rejects_wrong_instance() {
        let c = db();
        set(&c, "global", "chrome");
        let (lease, snap) = frozen_lease(&c, Some(1), "x-short", "https://x.com/compose/post").unwrap();
        assert_eq!(snap["engine"], "chrome");
        assert_eq!(snap["instance_id"], "managed-global-chrome");
        resume_lease(&c, lease, "x-short", "https://x.com/compose/post").unwrap();
        set(&c, "global", "edge");
        assert!(resume_lease(&c, lease, "x-short", "https://x.com/compose/post").is_err());
        c.execute("UPDATE desktop_browser_identities SET managed_by='personal-edge' WHERE scope='global'", []).unwrap();
        assert!(browser_snapshot(&c, "x-short").is_err());
    }

    #[test]
    fn scoped_override_wins_until_cleared() {
        let c = db();
        set(&c, "global", "chrome");
        set(&c, "x-short", "chrome");
        let snap = browser_snapshot(&c, "x-short").unwrap();
        assert_eq!(snap["instance_id"], "managed-x-short-chrome");
        c.execute("DELETE FROM desktop_browser_preferences WHERE scope='x-short'", []).unwrap();
        c.execute("DELETE FROM desktop_browser_identities WHERE scope='x-short'", []).unwrap();
        let snap = browser_snapshot(&c, "x-short").unwrap();
        assert_eq!(snap["instance_id"], "managed-global-chrome");
    }

    #[test]
    fn five_single_condition_scenarios_record_actual_launch_or_block() {
        let chrome = "isolated://chrome/managed-profile".to_owned();
        let edge = "isolated://edge/managed-profile".to_owned();

        reset_launches();
        let c = db();
        set_instance(&c, "global", "chrome", "yangmao-ops", chrome.clone());
        request_desktop_tab(&c, None, "x-short", "https://x.com/compose/post", None).unwrap();
        assert_eq!(launch_log().len(), 1);
        assert_eq!(launch_log()[0]["instance_id"], "global-chrome-yangmao-ops");

        reset_launches();
        let c = db();
        set_instance(&c, "global", "edge", "personal", edge.clone());
        assert!(request_desktop_tab(&c, None, "x-short", "https://x.com/compose/post", None).is_err());
        assert_eq!(launch_log().len(), 0);

        reset_launches();
        let c = db();
        set_instance(&c, "global", "chrome", "wrong", chrome.clone());
        assert!(request_desktop_tab(&c, None, "x-short", "https://x.com/compose/post", None).is_err());
        assert_eq!(launch_log().len(), 0);

        reset_launches();
        let c = db();
        set_instance(&c, "global", "chrome", "yangmao-ops", chrome.clone());
        let (lease, _) = frozen_lease(&c, Some(7), "x-short", "x-draft").unwrap();
        set_instance(&c, "global", "edge", "yangmao-ops", edge.clone());
        assert!(resume_lease(&c, lease, "x-short", "x-draft").is_err());
        assert_eq!(lease_state(&c, lease), "frozen");
        assert_eq!(launch_log().len(), 0);

        reset_launches();
        let c = db();
        set_instance(&c, "global", "chrome", "yangmao-ops", chrome.clone());
        let opened = request_desktop_tab(&c, None, "x-short", "x-draft-2", None).unwrap();
        let lease = opened["lease"].as_i64().unwrap();
        // item 377 异步派发:请求进入扩展领取队列后租约保持 frozen,
        // 由配对扩展 finish 或超时 settle 收尾,不再在派发点即关闭。
        assert_eq!(lease_state(&c, lease), "frozen");
        assert_eq!(opened["state"], "open_requested");
        set_instance(&c, "global", "edge", "yangmao-ops", edge);
        assert!(resume_lease(&c, lease, "x-short", "x-draft-2").is_err());
        assert_eq!(launch_log().len(), 1);
        assert_eq!(launch_log()[0]["instance_id"], "global-chrome-yangmao-ops");
    }
    #[test]
    fn legacy_tables_migrate_without_inventing_identity() {
        let c = Connection::open_in_memory().unwrap();
        c.execute_batch(
            "CREATE TABLE browser_extension_jobs(id INTEGER PRIMARY KEY,day TEXT,task INTEGER,actor TEXT,rev INTEGER,purpose TEXT,engine TEXT,package TEXT,state TEXT,granted_at TEXT,deadline TEXT,claimed_at TEXT,intent_at TEXT,lease TEXT,receipt TEXT,due_at TEXT);
             CREATE TABLE desktop_browser_open_requests(id INTEGER PRIMARY KEY,task INTEGER,lane TEXT,engine TEXT,target TEXT,requested_at TEXT,state TEXT,finished_at TEXT);",
        ).unwrap();
        c.execute("INSERT INTO browser_extension_jobs(id,day,task,actor,rev,purpose,engine,package,state,granted_at,deadline) VALUES(1,'2026-12-16',1,'writer',1,'publish','chrome','{}','queued','now','later')", []).unwrap();
        schema(&c).unwrap();
        let row: (Option<String>, Option<String>, Option<i64>) = c.query_row(
            "SELECT instance_id,profile_id,config_version FROM browser_extension_jobs WHERE id=1", [],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?))).unwrap();
        assert_eq!(row, (None, None, None));
    }

    // item 377 打开请求全周期:派发冻结身份 -> next 交付 -> claim 核领 ->
    // finish 收尾关租约;配置漂移的请求就地失败,超时由 settle 兜底。
    #[test]
    fn open_request_claim_finish_and_expiry_follow_frozen_identity() {
        let c = Connection::open_in_memory().unwrap();
        schema(&c).unwrap();
        crate::extension_jobs::schema(&c).unwrap();
        let at = Utc::now().to_rfc3339();
        c.execute("INSERT INTO desktop_browser_preferences VALUES('global','chrome',?1)", [&at]).unwrap();
        c.execute("INSERT INTO desktop_browser_identities VALUES('global','inst-live-1','prof-live-1','isolated://chrome/managed-profile','yangmao-ops',?1)", [&at]).unwrap();
        c.execute("INSERT INTO desktop_browser_config_versions(scope,engine,instance_id,profile_id,updated_at) VALUES('global','chrome','inst-live-1','prof-live-1',?1)", [&at]).unwrap();
        c.execute("INSERT INTO browser_extension_pairing(id,token,paired_at) VALUES(1,'tok',?1)", [&at]).unwrap();
        c.execute("INSERT INTO browser_extension_runtime(build_id,booted_at,manifest_version,extension_url,instance_uuid,engine,profile_tag,first_seen_at,last_seen_at,seen_count)
            VALUES('b','bt','1','u','inst-live-1','chrome','prof-live-1',?1,?1,1)", [&at]).unwrap();

        reset_launches();
        let mut caller = json!({"engine":"chrome","instance_id":"wrong","profile_id":"prof-live-1"});
        assert!(require_selected(&c,"x-article",&caller).is_err());
        caller["instance_id"] = json!("inst-live-1");
        assert!(require_selected(&c,"x-article",&caller).is_ok());
        caller["profile_id"] = json!("wrong");
        assert!(require_selected(&c,"x-article",&caller).is_err());
        let opened = request_desktop_tab(&c, None, "x-short", "https://x.com/compose/post", None).unwrap();
        let id = opened["id"].as_i64().unwrap();
        let lease = opened["lease"].as_i64().unwrap();
        assert_eq!(opened["state"], "open_requested");
        assert_eq!(lease_state(&c, lease), "frozen");

        // 换装激活闸与领取在同一 SQLite 写事务边界内生效:pending 时 next
        // 不交付、claim 硬拒绝;闸过期/删除后原请求仍可继续，不被激活吞掉。
        let gate_now = Utc::now();
        c.execute("INSERT INTO browser_extension_activation(id,request_id,state,requested_at,expires_at,actor,prior_worker,prior_jobs,target,updated_at)
            VALUES(1,'gate-test','pending',?1,?2,'test','{}','{}','{}',?1)",
            params![gate_now.to_rfc3339(),(gate_now+chrono::Duration::seconds(120)).to_rfc3339()]).unwrap();
        let gated_next = next_open_request(&c, "chrome", "inst-live-1", "prof-live-1", &Utc::now().to_rfc3339()).unwrap();
        assert!(gated_next["request"].is_null());
        assert_eq!(gated_next["activation_pending"], true);
        assert!(claim_open_request(&c, id, "chrome", "inst-live-1", "prof-live-1", &Utc::now().to_rfc3339()).is_err());
        c.execute("DELETE FROM browser_extension_activation WHERE id=1", []).unwrap();

        // next:身份四元组匹配才交付;错误实例拿不到请求。
        let next = next_open_request(&c, "chrome", "inst-live-1", "prof-live-1", &Utc::now().to_rfc3339()).unwrap();
        assert_eq!(next["request"]["id"].as_i64(), Some(id));
        assert_eq!(next["request"]["target"], "https://x.com/compose/post");
        let miss = next_open_request(&c, "chrome", "other-inst", "prof-live-1", &Utc::now().to_rfc3339()).unwrap();
        assert!(miss["request"].is_null());

        // claim:原子领取,重复领取被拒;错误身份不能领。
        assert!(claim_open_request(&c, id, "chrome", "other-inst", "prof-live-1", &Utc::now().to_rfc3339()).is_err());
        let claimed = claim_open_request(&c, id, "chrome", "inst-live-1", "prof-live-1", &Utc::now().to_rfc3339()).unwrap();
        assert_eq!(claimed["request"]["id"].as_i64(), Some(id));
        assert!(claim_open_request(&c, id, "chrome", "inst-live-1", "prof-live-1", &Utc::now().to_rfc3339()).is_err());

        // finish:成功落 opened 并关闭租约;迟到 finish 如实回执不改状态。
        let done = finish_open_request(&c, id, "chrome", "inst-live-1", "prof-live-1", true, Some(42), "", &Utc::now().to_rfc3339()).unwrap();
        assert_eq!(done["state"], "opened");
        assert_eq!(lease_state(&c, lease), "opened");
        let late = finish_open_request(&c, id, "chrome", "inst-live-1", "prof-live-1", true, Some(43), "", &Utc::now().to_rfc3339()).unwrap();
        assert_eq!(late["late"], true);

        // 失败路径:第二张单 claim 后 finish ok=false -> open_failed + 租约 failed。
        let opened2 = request_desktop_tab(&c, None, "x-short", "https://x.com/compose/post", None).unwrap();
        let id2 = opened2["id"].as_i64().unwrap();
        let lease2 = opened2["lease"].as_i64().unwrap();
        claim_open_request(&c, id2, "chrome", "inst-live-1", "prof-live-1", &Utc::now().to_rfc3339()).unwrap();
        let failed = finish_open_request(&c, id2, "chrome", "inst-live-1", "prof-live-1", false, None, "tabs.create denied", &Utc::now().to_rfc3339()).unwrap();
        assert_eq!(failed["state"], "open_failed");
        assert_eq!(lease_state(&c, lease2), "failed");

        // 超时兜底:requested_at 超窗的在途请求落 expired 并释放租约。
        let opened3 = request_desktop_tab(&c, None, "x-short", "https://x.com/compose/post", None).unwrap();
        let id3 = opened3["id"].as_i64().unwrap();
        let lease3 = opened3["lease"].as_i64().unwrap();
        let old = (Utc::now() - chrono::Duration::minutes(30)).to_rfc3339();
        c.execute("UPDATE desktop_browser_open_requests SET requested_at=?2 WHERE id=?1", rusqlite::params![id3, old]).unwrap();
        settle_open_requests(&c, &Utc::now().to_rfc3339()).unwrap();
        let state3: String = c.query_row("SELECT state FROM desktop_browser_open_requests WHERE id=?1", [id3], |r| r.get(0)).unwrap();
        assert_eq!(state3, "expired");
        assert_eq!(lease_state(&c, lease3), "failed");
    }

    // ===== 资料页截图通道 =====

    fn shot_db_engine(engine: &str) -> Connection {
        let c = Connection::open_in_memory().unwrap();
        schema(&c).unwrap();
        crate::extension_jobs::schema(&c).unwrap();
        let at = Utc::now().to_rfc3339();
        let exe = format!("isolated://{engine}/managed-profile");
        c.execute("INSERT INTO desktop_browser_preferences VALUES('global',?1,?2)", params![engine, at]).unwrap();
        c.execute("INSERT INTO desktop_browser_identities VALUES('global','inst-shot-1','prof-shot-1',?1,'yangmao-ops',?2)",
            params![exe, at]).unwrap();
        c.execute("INSERT INTO desktop_browser_config_versions(scope,engine,instance_id,profile_id,updated_at) VALUES('global',?1,'inst-shot-1','prof-shot-1',?2)",
            params![engine, at]).unwrap();
        c.execute("INSERT INTO browser_extension_pairing(id,token,paired_at) VALUES(1,'tok',?1)", [&at]).unwrap();
        c.execute("INSERT INTO browser_extension_runtime(build_id,booted_at,manifest_version,extension_url,instance_uuid,engine,profile_tag,first_seen_at,last_seen_at,seen_count)
            VALUES('b','bt','1','u','inst-shot-1',?1,'prof-shot-1',?2,?2,1)", params![engine, at]).unwrap();
        c
    }

    fn shot_db() -> Connection { shot_db_engine("chrome") }

    // 测试薄封装：按生产 finish 同款顺序走「事务外预核对+落盘 → 事务内 finalize」，
    // 签名保持拆分前的形态，逐个用例不必改写。
    fn finish_shot_request(c: &Connection, docs: &Path, id: i64, engine: &str, instance: &str,
        profile: &str, ok: bool, data: Option<&[u8]>, v: &Value, at: &str) -> Result<Value> {
        let prepared = if ok {
            let row_state = shot_request_row(c, id)?.map(|r| (r.day, r.state));
            match row_state {
                Some((day, state)) if state == "claimed" =>
                    prepare_shot_finish(docs, id, &day, ok, data.map(|b| b.to_vec()), v)?,
                Some(_) | None => None,
            }
        } else { None };
        finalize_shot_request(c, id, engine, instance, profile, ok, prepared, v, at)
    }

    fn temp_docs(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("ym-shot-{}-{}", std::process::id(), tag));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn png_bytes(w: u32, h: u32) -> Vec<u8> {
        let mut b = vec![0x89, b'P', b'N', b'G', 0x0d, 0x0a, 0x1a, 0x0a];
        b.extend_from_slice(&[0, 0, 0, 13]);
        b.extend_from_slice(b"IHDR");
        b.extend_from_slice(&w.to_be_bytes());
        b.extend_from_slice(&h.to_be_bytes());
        b.extend_from_slice(&[8, 2, 0, 0, 0]);
        b.extend_from_slice(&[0u8; 32]);
        b
    }

    #[test]
    fn browser_http_url_accepts_any_browser_http_page() {
        for ok in [
            "https://example.com/a?b=1", "http://news.site.org:8080/x", "https://8.8.8.8/dns",
            "http://localhost/x", "http://127.0.0.1/x", "http://10.0.0.5/", "http://192.168.1.1/",
            "http://nas.internal/", "http://router.lan/", "https://user:pw@example.com/private",
        ] {
            assert!(browser_http_url(ok).is_ok(), "{ok}");
        }
        for bad in ["", "ftp://example.com", "example.com", "javascript:alert(1)"] {
            assert!(browser_http_url(bad).is_err(), "{bad}");
        }
    }

    #[test]
    fn png_size_reads_ihdr_and_rejects_bad() {
        let png = png_bytes(800, 600);
        assert_eq!(png_size(&png), Some((800, 600)));
        assert_eq!(png_size(b"not a png"), None);
        assert_eq!(png_size(&png_bytes(0, 10)), None);
        assert_eq!(png_size(&png_bytes(40000, 10)), None);
    }

    #[test]
    fn shot_flow_claim_finish_writes_png_and_metadata() {
        let c = shot_db();
        let docs = temp_docs("flow");
        let at = Utc::now().to_rfc3339();
        let created = request_shot(&c, "2026-12-19", Some("https://example.com/report"), "workbench").unwrap();
        let id = created["id"].as_i64().unwrap();
        let lease = created["lease"].as_i64().unwrap();
        assert_eq!(created["state"], "shot_requested");
        assert_eq!(lease_state(&c, lease), "frozen");

        let gate_now = Utc::now();
        c.execute("INSERT INTO browser_extension_activation(id,request_id,state,requested_at,expires_at,actor,prior_worker,prior_jobs,target,updated_at)
            VALUES(1,'shot-gate-test','pending',?1,?2,'test','{}','{}','{}',?1)",
            params![gate_now.to_rfc3339(),(gate_now+chrono::Duration::seconds(120)).to_rfc3339()]).unwrap();
        let gated_next = next_shot_request(&c, "chrome", "inst-shot-1", "prof-shot-1", &at).unwrap();
        assert!(gated_next["request"].is_null());
        assert_eq!(gated_next["activation_pending"], true);
        assert!(claim_shot_request(&c, id, "chrome", "inst-shot-1", "prof-shot-1", &at).is_err());
        c.execute("DELETE FROM browser_extension_activation WHERE id=1", []).unwrap();

        let next = next_shot_request(&c, "chrome", "inst-shot-1", "prof-shot-1", &at).unwrap();
        assert_eq!(next["request"]["id"].as_i64(), Some(id));
        assert_eq!(next["request"]["requested_url"], "https://example.com/report");
        assert!(next_shot_request(&c, "chrome", "other-inst", "prof-shot-1", &at).unwrap()["request"].is_null());

        assert!(claim_shot_request(&c, id, "chrome", "other-inst", "prof-shot-1", &at).is_err());
        let claimed = claim_shot_request(&c, id, "chrome", "inst-shot-1", "prof-shot-1", &at).unwrap();
        assert_eq!(claimed["request"]["id"].as_i64(), Some(id));
        assert!(claim_shot_request(&c, id, "chrome", "inst-shot-1", "prof-shot-1", &at).is_err());

        let png = png_bytes(1280, 720);
        let v = json!({"source_url":"https://example.com/report","captured_at":"2026-12-19T05:00:00Z","tab_id":42,"mime":"image/png"});
        let done = finish_shot_request(&c, &docs, id, "chrome", "inst-shot-1", "prof-shot-1",
            true, Some(&png), &v, &at).unwrap();
        assert_eq!(done["state"], "shot_done");
        assert_eq!(done["width"], 1280);
        assert_eq!(done["height"], 720);
        let rel = done["path"].as_str().unwrap().to_owned();
        assert!(rel.starts_with("runs/2026-12-19/tool-shots/shot-"));
        assert!(rel.ends_with(".png"));

        let file = docs.join(&rel);
        let bytes = fs::read(&file).unwrap();
        assert_eq!(bytes, png);
        let sha = format!("{:x}", Sha256::digest(&bytes));
        assert_eq!(done["sha256"], sha);

        let row = shot_get(&c, id).unwrap();
        assert_eq!(row["state"], "shot_done");
        assert_eq!(row["source_url"], "https://example.com/report");
        assert_eq!(row["captured_at"], "2026-12-19T05:00:00Z");
        assert_eq!(row["tab_id"], 42);
        assert_eq!(row["mime"], "image/png");
        assert_eq!(row["sha256"], sha);
        assert_eq!(row["bytes"], png.len() as i64);
        assert_eq!(row["path"], rel);
        assert_eq!(lease_state(&c, lease), "opened");

        let late = finish_shot_request(&c, &docs, id, "chrome", "inst-shot-1", "prof-shot-1",
            true, Some(&png), &v, &at).unwrap();
        assert_eq!(late["late"], true);
        let _ = fs::remove_dir_all(&docs);
    }

    #[test]
    fn shot_finish_rejects_bad_png_but_accepts_any_browser_url() {
        let c = shot_db();
        let docs = temp_docs("reject");
        let at = Utc::now().to_rfc3339();

        // 本机/内网来源网址也属于浏览器可打开页面,只要是 http/https 就正常落图。
        let local_url = request_shot(&c, "2026-12-19", None, "workbench").unwrap();
        let id1 = local_url["id"].as_i64().unwrap();
        claim_shot_request(&c, id1, "chrome", "inst-shot-1", "prof-shot-1", &at).unwrap();
        let v1 = json!({"source_url":"http://192.168.1.1/admin","captured_at":"2026-12-19T05:00:00Z"});
        let r1 = finish_shot_request(&c, &docs, id1, "chrome", "inst-shot-1", "prof-shot-1",
            true, Some(&png_bytes(10, 10)), &v1, &at).unwrap();
        assert_eq!(r1["state"], "shot_done");
        assert!(shot_get(&c, id1).unwrap()["path"].as_str().is_some());

        // 非 PNG 字节:同样落 shot_failed。
        let bad_png = request_shot(&c, "2026-12-19", None, "workbench").unwrap();
        let id2 = bad_png["id"].as_i64().unwrap();
        claim_shot_request(&c, id2, "chrome", "inst-shot-1", "prof-shot-1", &at).unwrap();
        let v2 = json!({"source_url":"https://example.com/","captured_at":"2026-12-19T05:00:00Z"});
        let r2 = finish_shot_request(&c, &docs, id2, "chrome", "inst-shot-1", "prof-shot-1",
            true, Some(b"garbage"), &v2, &at).unwrap();
        assert_eq!(r2["state"], "shot_failed");

        // ok=false:扩展如实失败,落 shot_failed 并释放租约。
        let failed = request_shot(&c, "2026-12-19", None, "workbench").unwrap();
        let id3 = failed["id"].as_i64().unwrap();
        let lease3 = failed["lease"].as_i64().unwrap();
        claim_shot_request(&c, id3, "chrome", "inst-shot-1", "prof-shot-1", &at).unwrap();
        let v3 = json!({"error":"debugger attach denied"});
        let r3 = finish_shot_request(&c, &docs, id3, "chrome", "inst-shot-1", "prof-shot-1",
            false, None, &v3, &at).unwrap();
        assert_eq!(r3["state"], "shot_failed");
        assert_eq!(shot_get(&c, id3).unwrap()["error"], "debugger attach denied");
        assert_eq!(lease_state(&c, lease3), "failed");

        // 身份不符的 finish 直接报错且不改状态。
        let wrong = request_shot(&c, "2026-12-19", None, "workbench").unwrap();
        let id4 = wrong["id"].as_i64().unwrap();
        claim_shot_request(&c, id4, "chrome", "inst-shot-1", "prof-shot-1", &at).unwrap();
        assert!(finish_shot_request(&c, &docs, id4, "chrome", "inst-shot-1", "wrong-prof", true,
            Some(&png_bytes(5, 5)), &v2, &at).is_err());
        assert_eq!(shot_get(&c, id4).unwrap()["state"], "claimed");
        let _ = fs::remove_dir_all(&docs);
    }

    #[test]
    fn shot_request_rejects_non_chrome_and_dead_instance() {
        // Edge/Firefox 受管实例一律拒绝:截图链只走受管 Chrome。
        for engine in ["edge", "firefox"] {
            let c = shot_db_engine(engine);
            assert!(request_shot(&c, "2026-12-19", None, "workbench").is_err(), "{engine}");
        }
        // Chrome 已选但扩展未配对/无心跳:请求落 shot_failed 并释放租约。
        let c = Connection::open_in_memory().unwrap();
        schema(&c).unwrap();
        crate::extension_jobs::schema(&c).unwrap();
        let at = Utc::now().to_rfc3339();
        c.execute("INSERT INTO desktop_browser_preferences VALUES('global','chrome',?1)", [&at]).unwrap();
        c.execute("INSERT INTO desktop_browser_identities VALUES('global','inst-shot-1','prof-shot-1','isolated://chrome/managed-profile','yangmao-ops',?1)", [&at]).unwrap();
        c.execute("INSERT INTO desktop_browser_config_versions(scope,engine,instance_id,profile_id,updated_at) VALUES('global','chrome','inst-shot-1','prof-shot-1',?1)", [&at]).unwrap();
        assert!(request_shot(&c, "2026-12-19", None, "workbench").is_err());
        let state: String = c.query_row("SELECT state FROM desktop_browser_shot_requests ORDER BY id DESC LIMIT 1", [], |r| r.get(0)).unwrap();
        assert_eq!(state, "shot_failed");
        let lease_state: String = c.query_row("SELECT state FROM desktop_browser_leases ORDER BY id DESC LIMIT 1", [], |r| r.get(0)).unwrap();
        assert_eq!(lease_state, "failed");
    }

    #[test]
    fn shot_request_rejects_non_http_url_but_accepts_local_and_private_pages() {
        for url in [
            "http://192.168.1.1/x", "http://localhost:8774/", "https://nas.internal/report",
            "https://user:pw@example.com/private", "https://example.com/ok",
        ] {
            let c = shot_db();
            assert!(request_shot(&c, "2026-12-19", Some(url), "workbench").is_ok(), "{url}");
        }
        let c = shot_db();
        assert!(request_shot(&c, "2026-12-19", Some("ftp://example.com"), "workbench").is_err());
    }

    #[test]
    fn shot_settle_expires_stale_requests() {
        let c = shot_db();
        let at = Utc::now().to_rfc3339();
        let created = request_shot(&c, "2026-12-19", None, "workbench").unwrap();
        let id = created["id"].as_i64().unwrap();
        let lease = created["lease"].as_i64().unwrap();
        let old = (Utc::now() - chrono::Duration::minutes(30)).to_rfc3339();
        c.execute("UPDATE desktop_browser_shot_requests SET requested_at=?2 WHERE id=?1", rusqlite::params![id, old]).unwrap();
        settle_shot_requests(&c, &Utc::now().to_rfc3339()).unwrap();
        let state: String = c.query_row("SELECT state FROM desktop_browser_shot_requests WHERE id=?1", [id], |r| r.get(0)).unwrap();
        assert_eq!(state, "shot_expired");
        assert_eq!(lease_state(&c, lease), "failed");
        // 已终态请求不被 settle 触碰。
        settle_shot_requests(&c, &at).unwrap();
        let again: String = c.query_row("SELECT state FROM desktop_browser_shot_requests WHERE id=?1", [id], |r| r.get(0)).unwrap();
        assert_eq!(again, "shot_expired");
    }
}

pub(crate) async fn desktop(State(app):State<Arc<App>>,h:HeaderMap)->ApiResult<Json<Value>>{
    same_host(&app,&h)?;
    Ok(Json(desktop_settings(&*(connection(&app.db)?))?))
}
pub(crate) async fn set_desktop(State(app):State<Arc<App>>,h:HeaderMap,Json(input):Json<DesktopPreference>)->ApiResult<Json<Value>>{
    same_host(&app,&h)?;
    let mut c=connection(&app.db)?;
    if input.scope!="global"&&!desktop_lane(&input.scope){
        return Err(invalid(StatusCode::NOT_FOUND,"未知业务"));
    }
    let _guard=app.observed_firefox.try_lock()
        .map_err(|_|invalid(StatusCode::CONFLICT,"有浏览器动作正在处理，请稍后再切换"))?;
    let in_flight_ext:bool=c.query_row("SELECT EXISTS(SELECT 1 FROM desktop_browser_leases WHERE state='frozen')",[],|r|r.get(0))
        .map_err(anyhow::Error::from)?;
    if in_flight_ext{return Err(invalid(StatusCode::CONFLICT,"有浏览器任务在途，请先收尾再切换"));}
    let tx=c.transaction_with_behavior(TransactionBehavior::Immediate).map_err(anyhow::Error::from)?;
    if let Some(engine)=input.engine{
        if !desktop_engine(&engine){return Err(invalid(StatusCode::BAD_REQUEST,"请选择 Chrome、Edge 或 Firefox"));}
        if find_engine(&engine).is_none(){return Err(invalid(StatusCode::CONFLICT,"指定浏览器未安装，未修改原选择"));}
        let scope=if input.scope=="global"{"global"}else{input.scope.as_str()};
        let at=Utc::now().to_rfc3339();
        // 身份必须来自活着的配对实例:扩展在受管浏览器里自报的稳定实例
        // UUID 与 profile 标记加新鲜心跳。Firefox 没有扩展实例,如实拒绝,
        // 绝不写一行永远无法兑现的虚构身份。
        let live=live_instance(&tx,&engine)?.ok_or_else(||invalid(StatusCode::CONFLICT,
            "该引擎没有已配对且活跃的受管实例；请先在受管浏览器完成扩展配对"))?;
        let instance_id=live["instance_uuid"].as_str().unwrap_or_default().to_owned();
        let profile_id=live["profile_tag"].as_str().unwrap_or_default().to_owned();
        let executable=find_engine(&engine).and_then(|p|p.to_str().map(str::to_owned)).unwrap_or_default();
        tx.execute("INSERT INTO desktop_browser_preferences VALUES(?1,?2,?3) ON CONFLICT(scope)
            DO UPDATE SET engine=excluded.engine,updated_at=excluded.updated_at",
            params![input.scope,engine,at]).map_err(anyhow::Error::from)?;
        tx.execute("INSERT INTO desktop_browser_identities VALUES(?1,?2,?3,?4,?5,?6) ON CONFLICT(scope)
            DO UPDATE SET instance_id=excluded.instance_id,profile_id=excluded.profile_id,
                executable=excluded.executable,managed_by=excluded.managed_by,updated_at=excluded.updated_at",
            params![scope,instance_id,profile_id,executable,"yangmao-ops",at]).map_err(anyhow::Error::from)?;
        tx.execute("INSERT INTO desktop_browser_config_versions(scope,engine,instance_id,profile_id,updated_at)
            VALUES(?1,?2,?3,?4,?5)",params![scope,engine,instance_id,profile_id,at])
            .map_err(anyhow::Error::from)?;
    } else {
        tx.execute("DELETE FROM desktop_browser_preferences WHERE scope=?1",[&input.scope]).map_err(anyhow::Error::from)?;
        tx.execute("DELETE FROM desktop_browser_identities WHERE scope=?1",[&input.scope]).map_err(anyhow::Error::from)?;
    }
    tx.commit().map_err(anyhow::Error::from)?;
    Ok(Json(desktop_settings(&c)?))
}

// ===== item 377 受管打开请求的扩展领取通道 =====
// 工作台 request_desktop_tab 把打开请求连同冻结身份写进
// desktop_browser_open_requests;配对扩展按心跳周期轮询
// next→claim→tabs.create→finish。每一步都按引擎/实例 UUID/profile
// 标记/配置版本核对,配置漂移的请求就地收尾并释放租约,超时由
// settle_open_requests 兜底,不留死租约。

struct OpenRow {
    id: i64,
    state: String,
    lane: String,
    target: String,
    engine: String,
    instance_id: Option<String>,
    profile_id: Option<String>,
    config_version: Option<i64>,
    lease_id: Option<i64>,
}

fn open_request_row(c: &Connection, id: i64) -> Result<Option<OpenRow>> {
    Ok(c.query_row(
        "SELECT id,state,lane,target,engine,instance_id,profile_id,config_version,lease_id
         FROM desktop_browser_open_requests WHERE id=?1",
        [id], |r| Ok(OpenRow {
            id: r.get(0)?, state: r.get(1)?, lane: r.get(2)?, target: r.get(3)?,
            engine: r.get(4)?, instance_id: r.get(5)?, profile_id: r.get(6)?,
            config_version: r.get(7)?, lease_id: r.get(8)?,
        })).optional()?)
}

fn request_json(r: &OpenRow) -> Value {
    json!({"id":r.id,"lane":r.lane,"target":r.target,"engine":r.engine,
        "instance_id":r.instance_id,"profile_id":r.profile_id,"config_version":r.config_version})
}

fn fail_open_request(c: &Connection, id: i64, lease: Option<i64>, at: &str) -> Result<()> {
    c.execute(
        "UPDATE desktop_browser_open_requests SET state='open_failed',finished_at=?2
         WHERE id=?1 AND state IN ('dispatching','open_requested','claimed')",
        params![id, at]).map_err(anyhow::Error::from)?;
    if let Some(l) = lease { close_lease(c, l, "failed")?; }
    Ok(())
}

/// 冻结身份与当前生效配置仍一致才可交付;漂移的请求就地收尾。
fn request_still_current(c: &Connection, r: &OpenRow, at: &str) -> Result<bool> {
    let current = browser_snapshot(c, &r.lane);
    let ok = current.as_ref().is_ok_and(|s| {
        s["engine"] == r.engine
            && s["instance_id"].as_str() == r.instance_id.as_deref()
            && s["profile_id"].as_str() == r.profile_id.as_deref()
            && s["config_version"].as_i64() == r.config_version
    });
    if !ok { fail_open_request(c, r.id, r.lease_id, at)?; }
    Ok(ok)
}

fn next_open_request(c: &Connection, engine: &str, instance: &str, profile: &str, at: &str) -> Result<Value> {
    if crate::extension_jobs::activation_pending(c, at)?.is_some() {
        return Ok(json!({"request":null,"activation_pending":true}));
    }
    // 最多看 8 条候选:配置漂移的就地收尾后继续找下一条,不无限扫。
    let mut q = c.prepare(
        "SELECT id,state,lane,target,engine,instance_id,profile_id,config_version,lease_id
         FROM desktop_browser_open_requests
         WHERE state='open_requested' AND engine=?1 AND instance_id=?2 AND profile_id=?3
         ORDER BY id LIMIT 8")?;
    let rows = q.query_map(params![engine, instance, profile], |r| Ok(OpenRow {
        id: r.get(0)?, state: r.get(1)?, lane: r.get(2)?, target: r.get(3)?,
        engine: r.get(4)?, instance_id: r.get(5)?, profile_id: r.get(6)?,
        config_version: r.get(7)?, lease_id: r.get(8)?,
    }))?.collect::<rusqlite::Result<Vec<_>>>()?;
    drop(q);
    for r in rows {
        if request_still_current(c, &r, at)? {
            return Ok(json!({"request":request_json(&r)}));
        }
    }
    Ok(json!({"request":null}))
}

fn claim_open_request(c: &Connection, id: i64, engine: &str, instance: &str, profile: &str, at: &str) -> Result<Value> {
    if crate::extension_jobs::activation_pending(c, at)?.is_some() {
        return Err(invalid(StatusCode::CONFLICT, "扩展运行时装载中，暂停领取新的打开请求").into());
    }
    let r = open_request_row(c, id)?.ok_or_else(|| invalid(StatusCode::NOT_FOUND, "打开请求不存在"))?;
    ensure!(r.state == "open_requested", "该打开请求不在待领取状态");
    ensure!(r.engine == engine && r.instance_id.as_deref() == Some(instance)
        && r.profile_id.as_deref() == Some(profile), "打开请求与调用实例不符");
    ensure!(request_still_current(c, &r, at)?, "浏览器配置已变化，打开请求已收尾");
    let changed = c.execute(
        "UPDATE desktop_browser_open_requests SET state='claimed',claimed_at=?2
         WHERE id=?1 AND state='open_requested'",
        params![id, at]).map_err(anyhow::Error::from)?;
    ensure!(changed == 1, "打开请求已被领取");
    Ok(json!({"request":request_json(&r)}))
}

fn finish_open_request(c: &Connection, id: i64, engine: &str, instance: &str, profile: &str,
    ok: bool, tab_id: Option<i64>, error: &str, at: &str) -> Result<Value> {
    let r = open_request_row(c, id)?.ok_or_else(|| invalid(StatusCode::NOT_FOUND, "打开请求不存在"))?;
    ensure!(r.engine == engine && r.instance_id.as_deref() == Some(instance)
        && r.profile_id.as_deref() == Some(profile), "打开请求与调用实例不符");
    if r.state != "claimed" {
        return Ok(json!({"ok":false,"late":true,"state":r.state}));
    }
    let state = if ok { "opened" } else { "open_failed" };
    c.execute(
        "UPDATE desktop_browser_open_requests SET state=?2,finished_at=?3,tab_id=?4,error=?5
         WHERE id=?1 AND state='claimed'",
        params![id, state, at, tab_id, error]).map_err(anyhow::Error::from)?;
    if let Some(l) = r.lease_id {
        close_lease(c, l, if ok { "opened" } else { "failed" })?;
    }
    Ok(json!({"ok":true,"state":state,"id":id}))
}

pub(crate) async fn desktop_jobs(State(app):State<Arc<App>>,h:HeaderMap,Json(v):Json<Value>)->ApiResult<Json<Value>>{
    let action=v["action"].as_str().unwrap_or("");
    // next 允许同源页面或配对令牌(排查用),claim/finish 只认配对令牌——
    // 开页动作必须由持令牌的扩展实例本人完成。
    if action=="next"{crate::extension_jobs::host_or_paired(&app,&h)?;}
    else{crate::extension_jobs::require_paired(&app,&h)?;}
    if !crate::daily_database(&app.db){
        return Err(invalid(StatusCode::FORBIDDEN,"正式桌面派发只能从原日常工作台办理"));
    }
    let mut c=connection(&app.db)?;
    let tx=c.transaction_with_behavior(TransactionBehavior::Immediate).map_err(anyhow::Error::from)?;
    let at=Utc::now().to_rfc3339();
    settle_open_requests(&tx,&at)?;
    crate::extension_jobs::runtime_seen(&tx,&v["runtime"])?;
    let engine=v["engine"].as_str().unwrap_or("");
    let instance=v["instance_id"].as_str().unwrap_or("");
    let profile=v["profile_id"].as_str().unwrap_or("");
    let live_ok=caller_live(&tx,engine,instance,profile)?;
    let response=match action{
        "next"=>{
            if !live_ok{json!({"request":null,"reason":"instance_not_live"})}
            else{next_open_request(&tx,engine,instance,profile,&at)?}
        },
        "claim"=>{
            if !live_ok{return Err(invalid(StatusCode::FORBIDDEN,"调用实例不是活跃受管实例"));}
            let id=v["id"].as_i64().ok_or_else(||invalid(StatusCode::BAD_REQUEST,"缺打开请求编号"))?;
            claim_open_request(&tx,id,engine,instance,profile,&at)?
        },
        "finish"=>{
            if !live_ok{return Err(invalid(StatusCode::FORBIDDEN,"调用实例不是活跃受管实例"));}
            let id=v["id"].as_i64().ok_or_else(||invalid(StatusCode::BAD_REQUEST,"缺打开请求编号"))?;
            finish_open_request(&tx,id,engine,instance,profile,v["ok"]==true,
                v["tab_id"].as_i64(),v["error"].as_str().unwrap_or(""),&at)?
        },
        _=>return Err(invalid(StatusCode::BAD_REQUEST,"未知动作")),
    };
    tx.commit().map_err(anyhow::Error::from)?;
    Ok(Json(response))
}

// ===== 资料员网页截图通道 =====
// 工作台 shot_create 冻结受管身份后把请求写进 desktop_browser_shot_requests;
// 配对扩展按心跳轮询 shot-jobs next→claim→chrome.debugger 截图→finish。
// 成功字节由服务端校验(非空、≤16MB、PNG IHDR、来源网址为浏览器可打开的 http/https)
// 后落到 docs/operations/runs/<day>/tool-shots/,元数据与文件摘要同事务
// 落库;失败如实记 shot_failed 并释放租约,超时由 settle 兜底。

const SHOT_WINDOW_MINUTES: i64 = 10;
const SHOT_FILE_MAX_BYTES: usize = 16 * 1024 * 1024;
const SHOT_B64_MAX: usize = 23 * 1024 * 1024;
const SHOT_PNG_MAX_DIM: u32 = 32768;
const SHOT_RECENT: i64 = 30;

/// 截图允许受管 Chrome 能打开的任意 http/https 页面，包括本机、内网和测试地址。
/// 浏览器本身负责访问控制，截图链只检查可解析的 http/https 地址，避免把资料源
/// 错误限制为固定的“公开网站”名单。
fn browser_http_url(raw: &str) -> std::result::Result<(), String> {
    let raw = raw.trim();
    if raw.is_empty() || raw.len() > 2048 {
        return Err("截图网址为空或超过长度上限".into());
    }
    let Some((scheme, rest)) = raw.split_once("://") else {
        return Err("截图网址缺少协议".into());
    };
    if !scheme.eq_ignore_ascii_case("http") && !scheme.eq_ignore_ascii_case("https") {
        return Err("截图只允许浏览器可打开的 http/https 网址".into());
    }
    let authority = rest.split(['/', '?', '#']).next().unwrap_or("");
    if authority.is_empty() {
        return Err("截图网址缺少主机".into());
    }
    let host = if let Some(inner) = authority.strip_prefix('[') {
        inner.split(']').next().unwrap_or("")
    } else {
        authority.split(':').next().unwrap_or("")
    };
    if host.is_empty() {
        return Err("截图网址缺少主机名".into());
    }
    Ok(())
}

/// PNG 魔数 + IHDR 尺寸;宽高为 0 或超上限视为无效。
fn png_size(data: &[u8]) -> Option<(u32, u32)> {
    if data.len() < 24 || &data[0..8] != b"\x89PNG\r\n\x1a\n" || &data[12..16] != b"IHDR" {
        return None;
    }
    let w = u32::from_be_bytes(data[16..20].try_into().ok()?);
    let h = u32::from_be_bytes(data[20..24].try_into().ok()?);
    if w == 0 || h == 0 || w > SHOT_PNG_MAX_DIM || h > SHOT_PNG_MAX_DIM {
        return None;
    }
    Some((w, h))
}

/// 截图字节落 docs/operations/runs/<day>/tool-shots/,文件名带请求号与
/// 内容摘要;路径一律相对 docs 根返回,读取侧再 canonicalize 校验。
fn write_shot_file(docs: &Path, day: &str, id: i64, data: &[u8]) -> Result<(String, String)> {
    let digest = format!("{:x}", Sha256::digest(data));
    let name = format!("shot-{id}-{}.png", &digest[..12]);
    let rel_dir = Path::new("runs").join(day).join("tool-shots");
    let dir = docs.join(&rel_dir);
    fs::create_dir_all(&dir).context("创建截图目录失败")?;
    let root = docs.canonicalize().context("素材根目录不可用")?;
    let canon_dir = dir.canonicalize().context("截图目录不可用")?;
    ensure!(canon_dir.starts_with(&root), "截图目录越出素材根");
    let target = canon_dir.join(&name);
    ensure!(target.starts_with(&canon_dir), "截图文件名越界");
    let mut f = fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&target)
        .context("截图文件已存在或不可写")?;
    f.write_all(data).context("截图写入失败")?;
    f.sync_all().ok();
    let rel = rel_dir.join(&name).to_string_lossy().replace('\\', "/");
    Ok((rel, name))
}

struct ShotRow {
    id: i64,
    state: String,
    day: String,
    lane: String,
    engine: String,
    requested_url: Option<String>,
    instance_id: Option<String>,
    profile_id: Option<String>,
    config_version: Option<i64>,
    lease_id: Option<i64>,
}

fn shot_request_row(c: &Connection, id: i64) -> Result<Option<ShotRow>> {
    Ok(c.query_row(
        "SELECT id,state,day,lane,engine,requested_url,instance_id,profile_id,config_version,lease_id
         FROM desktop_browser_shot_requests WHERE id=?1",
        [id], |r| Ok(ShotRow {
            id: r.get(0)?, state: r.get(1)?, day: r.get(2)?, lane: r.get(3)?,
            engine: r.get(4)?, requested_url: r.get(5)?, instance_id: r.get(6)?,
            profile_id: r.get(7)?, config_version: r.get(8)?, lease_id: r.get(9)?,
        })).optional()?)
}

fn shot_json(r: &ShotRow) -> Value {
    json!({"id":r.id,"day":r.day,"lane":r.lane,"engine":r.engine,
        "requested_url":r.requested_url,"instance_id":r.instance_id,
        "profile_id":r.profile_id,"config_version":r.config_version})
}

fn shot_record(row: &rusqlite::Row<'_>) -> rusqlite::Result<Value> {
    Ok(json!({
        "id": row.get::<_, i64>(0)?,
        "day": row.get::<_, String>(1)?,
        "lane": row.get::<_, String>(2)?,
        "engine": row.get::<_, String>(3)?,
        "requested_url": row.get::<_, Option<String>>(4)?,
        "actor": row.get::<_, Option<String>>(5)?,
        "requested_at": row.get::<_, String>(6)?,
        "state": row.get::<_, String>(7)?,
        "finished_at": row.get::<_, Option<String>>(8)?,
        "instance_id": row.get::<_, Option<String>>(9)?,
        "profile_id": row.get::<_, Option<String>>(10)?,
        "config_version": row.get::<_, Option<i64>>(11)?,
        "claimed_at": row.get::<_, Option<String>>(12)?,
        "lease_id": row.get::<_, Option<i64>>(13)?,
        "tab_id": row.get::<_, Option<i64>>(14)?,
        "source_url": row.get::<_, Option<String>>(15)?,
        "captured_at": row.get::<_, Option<String>>(16)?,
        "mime": row.get::<_, Option<String>>(17)?,
        "width": row.get::<_, Option<i64>>(18)?,
        "height": row.get::<_, Option<i64>>(19)?,
        "sha256": row.get::<_, Option<String>>(20)?,
        "path": row.get::<_, Option<String>>(21)?,
        "bytes": row.get::<_, Option<i64>>(22)?,
        "error": row.get::<_, Option<String>>(23)?,
    }))
}

fn shot_get(c: &Connection, id: i64) -> Result<Value> {
    c.query_row("SELECT * FROM desktop_browser_shot_requests WHERE id=?1", [id], shot_record)
        .optional()?
        .ok_or_else(|| anyhow::anyhow!("截图请求不存在"))
}

/// 在途请求超时收尾;与打开请求同一窗口,配置漂移的由 still_current 就地收尾。
fn settle_shot_requests(c: &Connection, at: &str) -> Result<()> {
    let rows = c.prepare(
        "SELECT id,lease_id FROM desktop_browser_shot_requests
         WHERE state IN ('shot_requested','claimed')
           AND julianday(requested_at)<=julianday(?1,?2)")?
        .query_map(params![at, format!("-{SHOT_WINDOW_MINUTES} minutes")],
            |r| Ok((r.get::<_, i64>(0)?, r.get::<_, Option<i64>>(1)?)))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    for (id, lease) in rows {
        c.execute(
            "UPDATE desktop_browser_shot_requests SET state='shot_expired',finished_at=?2,error='截图请求超时未完成'
             WHERE id=?1 AND state IN ('shot_requested','claimed')",
            params![id, at]).map_err(anyhow::Error::from)?;
        if let Some(l) = lease { close_lease(c, l, "failed")?; }
    }
    Ok(())
}

fn fail_shot_request(c: &Connection, id: i64, lease: Option<i64>, at: &str) -> Result<()> {
    c.execute(
        "UPDATE desktop_browser_shot_requests SET state='shot_failed',finished_at=?2,error='浏览器配置已变化，截图请求已收尾'
         WHERE id=?1 AND state IN ('shot_requested','claimed')",
        params![id, at]).map_err(anyhow::Error::from)?;
    if let Some(l) = lease { close_lease(c, l, "failed")?; }
    Ok(())
}

/// 冻结身份与当前生效配置仍一致才可交付;漂移的请求就地收尾。
fn shot_still_current(c: &Connection, r: &ShotRow, at: &str) -> Result<bool> {
    let current = browser_snapshot(c, "global");
    let ok = current.as_ref().is_ok_and(|s| {
        s["engine"] == r.engine
            && s["instance_id"].as_str() == r.instance_id.as_deref()
            && s["profile_id"].as_str() == r.profile_id.as_deref()
            && s["config_version"].as_i64() == r.config_version
    });
    if !ok { fail_shot_request(c, r.id, r.lease_id, at)?; }
    Ok(ok)
}

fn request_shot(c: &Connection, day: &str, url: Option<&str>, actor: &str) -> ApiResult<Value> {
    let lane = "global";
    if let Some(u) = url {
        browser_http_url(u).map_err(|m| invalid(StatusCode::BAD_REQUEST, &m))?;
    }
    let target = url.map(str::to_owned).unwrap_or_else(|| "当前活动标签页".into());
    let snap = browser_snapshot(c, lane).map_err(|e| invalid(StatusCode::CONFLICT, &e.to_string()))?;
    let engine = snap["engine"].as_str().unwrap_or_default().to_owned();
    // 资料页截图只走受管 Chrome:生产纪律指定 Chrome 为唯一自动化浏览器,
    // Edge/Firefox 即使已选也不进入截图链,避免误用个人浏览器实例。
    if engine != "chrome" {
        return Err(invalid(StatusCode::BAD_REQUEST, "资料页截图只支持受管 Chrome 实例"));
    }
    let at = Utc::now().to_rfc3339();
    let (lease, _) = frozen_lease(c, None, lane, &target).map_err(|e| invalid(StatusCode::CONFLICT, &e.to_string()))?;
    c.execute("INSERT INTO desktop_browser_shot_requests(day,lane,engine,requested_url,actor,requested_at,state,instance_id,profile_id,config_version,lease_id)
        VALUES(?1,'global',?2,?3,?4,?5,'shot_requested',?6,?7,?8,?9)", params![day, engine, url, actor, at,
        snap["instance_id"].as_str().unwrap_or_default(), snap["profile_id"].as_str().unwrap_or_default(),
        snap["config_version"].as_i64().unwrap_or_default(), lease]).map_err(anyhow::Error::from)?;
    let id = c.last_insert_rowid();
    // 与打开请求同一派发核验:活实例存在且与冻结身份一致;不一致如实失败并释放租约。
    if let Err(e) = ensure_live_managed(c, &snap) {
        c.execute("UPDATE desktop_browser_shot_requests SET state='shot_failed',finished_at=?2,error=?3 WHERE id=?1",
            params![id, Utc::now().to_rfc3339(), "受管实例未配对或心跳过期"]).map_err(anyhow::Error::from)?;
        close_lease(c, lease, "failed").map_err(anyhow::Error::from)?;
        return Err(invalid(StatusCode::CONFLICT, &format!("{engine} 没有活跃受管实例，截图请求未派发（回执 #{id}）：{e}")));
    }
    Ok(json!({"id":id,"state":"shot_requested","engine":engine,"day":day,
        "requested_url":url,"actor":actor,"requested_at":at,"lease":lease,
        "instance_id":snap["instance_id"],"profile_id":snap["profile_id"],"config_version":snap["config_version"]}))
}

fn next_shot_request(c: &Connection, engine: &str, instance: &str, profile: &str, at: &str) -> Result<Value> {
    if crate::extension_jobs::activation_pending(c, at)?.is_some() {
        return Ok(json!({"request":null,"activation_pending":true}));
    }
    let mut q = c.prepare(
        "SELECT id,state,day,lane,engine,requested_url,instance_id,profile_id,config_version,lease_id
         FROM desktop_browser_shot_requests
         WHERE state='shot_requested' AND engine=?1 AND instance_id=?2 AND profile_id=?3
         ORDER BY id LIMIT 8")?;
    let rows = q.query_map(params![engine, instance, profile], |r| Ok(ShotRow {
        id: r.get(0)?, state: r.get(1)?, day: r.get(2)?, lane: r.get(3)?,
        engine: r.get(4)?, requested_url: r.get(5)?, instance_id: r.get(6)?,
        profile_id: r.get(7)?, config_version: r.get(8)?, lease_id: r.get(9)?,
    }))?.collect::<rusqlite::Result<Vec<_>>>()?;
    drop(q);
    for r in rows {
        if shot_still_current(c, &r, at)? {
            return Ok(json!({"request":shot_json(&r)}));
        }
    }
    Ok(json!({"request":null}))
}

fn claim_shot_request(c: &Connection, id: i64, engine: &str, instance: &str, profile: &str, at: &str) -> Result<Value> {
    if crate::extension_jobs::activation_pending(c, at)?.is_some() {
        return Err(invalid(StatusCode::CONFLICT, "扩展运行时装载中，暂停领取新的截图请求").into());
    }
    let r = shot_request_row(c, id)?.ok_or_else(|| invalid(StatusCode::NOT_FOUND, "截图请求不存在"))?;
    ensure!(r.state == "shot_requested", "该截图请求不在待领取状态");
    ensure!(r.engine == engine && r.instance_id.as_deref() == Some(instance)
        && r.profile_id.as_deref() == Some(profile), "截图请求与调用实例不符");
    ensure!(shot_still_current(c, &r, at)?, "浏览器配置已变化，截图请求已收尾");
    let changed = c.execute(
        "UPDATE desktop_browser_shot_requests SET state='claimed',claimed_at=?2
         WHERE id=?1 AND state='shot_requested'",
        params![id, at]).map_err(anyhow::Error::from)?;
    ensure!(changed == 1, "截图请求已被领取");
    Ok(json!({"request":shot_json(&r)}))
}

fn mark_shot_failed(c: &Connection, id: i64, lease: Option<i64>, msg: &str, at: &str) -> Result<()> {
    c.execute(
        "UPDATE desktop_browser_shot_requests SET state='shot_failed',finished_at=?2,error=?3
         WHERE id=?1 AND state='claimed'",
        params![id, at, msg]).map_err(anyhow::Error::from)?;
    if let Some(l) = lease { close_lease(c, l, "failed")?; }
    Ok(())
}

fn shot_reject(c: &Connection, id: i64, lease: Option<i64>, msg: &str, at: &str) -> Result<Value> {
    mark_shot_failed(c, id, lease, msg, at)?;
    Ok(json!({"ok":true,"state":"shot_failed","id":id,"error":msg}))
}

struct ShotPayload {
    bytes: Vec<u8>,
    width: u32,
    height: u32,
    rel: String,
    sha256: String,
}

enum ShotFinishPreparation {
    Reject(String),
    Ready(ShotPayload),
}

// 截图完成的成功载荷预核对：尺寸/格式、来源与时间校验以及文件落盘全部在
// 写事务外做。Reject 携带明确业务拒收原因，事务内补记 shot_failed；
// Err 表示文件 IO 故障，语义与原先同事务落盘失败相同——整体回滚，
// 由超时 settle 兜底。
fn prepare_shot_payload(docs: &Path, id: i64, day: &str,
    bytes: &[u8], v: &Value) -> Result<ShotFinishPreparation> {
    if bytes.is_empty() {
        return Ok(ShotFinishPreparation::Reject("截图数据为空".into()));
    }
    if bytes.len() > SHOT_FILE_MAX_BYTES {
        return Ok(ShotFinishPreparation::Reject("截图超过大小上限".into()));
    }
    let Some((width, height)) = png_size(bytes) else {
        return Ok(ShotFinishPreparation::Reject("截图不是有效的 PNG 图像".into()));
    };
    let source_url = v["source_url"].as_str().unwrap_or("");
    if let Err(m) = browser_http_url(source_url) {
        return Ok(ShotFinishPreparation::Reject(format!("来源网址不可截图:{m}")));
    }
    if DateTime::parse_from_rfc3339(v["captured_at"].as_str().unwrap_or("")).is_err() {
        return Ok(ShotFinishPreparation::Reject("截图时间格式无效".into()));
    }
    let (rel, _name) = write_shot_file(docs, day, id, bytes).context("截图落盘失败")?;
    let sha256 = format!("{:x}", Sha256::digest(bytes));
    Ok(ShotFinishPreparation::Ready(ShotPayload { bytes: bytes.to_vec(), width, height, rel, sha256 }))
}

// 截图完成的大payload预核对：base64 已在调用方解码，这里把尺寸/格式、
// 来源与时间校验以及文件落盘全部放在写事务外。调用实例身份未核验前不
// 读库判 day、不落盘：ok=false 返回 None(None)；原单不存在时仅在有可
// 核验载荷时落盘，事务内仍会如实报 404。
fn prepare_shot_finish(docs: &Path, id: i64, day: &str, ok: bool,
    data: Option<Vec<u8>>, v: &Value) -> Result<Option<ShotFinishPreparation>> {
    if !ok { return Ok(None); }
    let Some(bytes) = data.filter(|b| !b.is_empty()) else {
        return Ok(Some(ShotFinishPreparation::Reject("截图数据为空".into())));
    };
    Ok(Some(prepare_shot_payload(docs, id, day, &bytes, v)?))
}

// 事务内 finalize 假定文件已经存在，只负责身份/状态核验、元数据入账与租约关闭。
// 文件先落盘、数据库后标记：若写库失败会留下孤儿文件，但不会留下指向不存在文件的行。
fn finalize_shot_request(c: &Connection, id: i64, engine: &str, instance: &str,
    profile: &str, ok: bool, prepared: Option<ShotFinishPreparation>, v: &Value, at: &str) -> Result<Value> {
    let r = shot_request_row(c, id)?.ok_or_else(|| invalid(StatusCode::NOT_FOUND, "截图请求不存在"))?;
    ensure!(r.engine == engine && r.instance_id.as_deref() == Some(instance)
        && r.profile_id.as_deref() == Some(profile), "截图请求与调用实例不符");
    if r.state != "claimed" {
        return Ok(json!({"ok":false,"late":true,"state":r.state}));
    }
    if !ok {
        let error: String = v["error"].as_str().unwrap_or("截图失败").chars().take(500).collect();
        mark_shot_failed(c, id, r.lease_id, &error, at)?;
        return Ok(json!({"ok":true,"state":"shot_failed","id":id}));
    }
    let payload = match prepared {
        Some(ShotFinishPreparation::Reject(msg)) => {
            return shot_reject(c, id, r.lease_id, &msg, at);
        },
        Some(ShotFinishPreparation::Ready(payload)) => payload,
        None => {
            return shot_reject(c, id, r.lease_id, "截图载荷未通过预核对", at);
        },
    };
    c.execute(
        "UPDATE desktop_browser_shot_requests SET state='shot_done',finished_at=?2,tab_id=?3,
         source_url=?4,captured_at=?5,mime='image/png',width=?6,height=?7,sha256=?8,path=?9,bytes=?10,error=NULL
         WHERE id=?1 AND state='claimed'",
        params![id, at, v["tab_id"].as_i64(), v["source_url"].as_str().unwrap_or(""), v["captured_at"].as_str().unwrap_or(""),
            payload.width as i64, payload.height as i64, payload.sha256, payload.rel, payload.bytes.len() as i64]).map_err(anyhow::Error::from)?;
    if let Some(l) = r.lease_id { close_lease(c, l, "opened")?; }
    Ok(json!({"ok":true,"state":"shot_done","id":id,"path":payload.rel,"sha256":payload.sha256,
        "width":payload.width,"height":payload.height,"bytes":payload.bytes.len()}))
}

pub(crate) async fn shot_create(State(app): State<Arc<App>>, h: HeaderMap, Json(v): Json<Value>) -> ApiResult<Json<Value>> {
    same_host(&app, &h)?;
    if !crate::daily_database(&app.db) {
        return Err(invalid(StatusCode::FORBIDDEN, "正式截图通道只能从原日常工作台办理"));
    }
    let day = v["day"].as_str().map(str::to_owned)
        .unwrap_or_else(|| crate::writer_intake_gate::beijing_today(Utc::now()));
    crate::valid_day(&day)?;
    let url = v["url"].as_str().map(str::trim).filter(|u| !u.is_empty()).map(str::to_owned);
    if let Some(u) = url.as_deref() {
        browser_http_url(u).map_err(|m| invalid(StatusCode::BAD_REQUEST, &m))?;
    }
    let actor = v["actor"].as_str().unwrap_or("workbench").trim();
    let actor = if actor.is_empty() { "workbench" } else { actor };
    if actor.len() > 100 {
        return Err(invalid(StatusCode::BAD_REQUEST, "操作者标识过长"));
    }
    let mut c = connection(&app.db)?;
    let tx = c.transaction_with_behavior(TransactionBehavior::Immediate).map_err(anyhow::Error::from)?;
    settle_shot_requests(&tx, &Utc::now().to_rfc3339())?;
    let out = request_shot(&tx, &day, url.as_deref(), actor)?;
    tx.commit().map_err(anyhow::Error::from)?;
    Ok(Json(out))
}

pub(crate) async fn shot_jobs(State(app): State<Arc<App>>, h: HeaderMap, Json(v): Json<Value>) -> ApiResult<Json<Value>> {
    let action = v["action"].as_str().unwrap_or("");
    // 与打开请求同一边界:next 允许同源页面或配对令牌,claim/finish 只认配对令牌。
    if action == "next" { crate::extension_jobs::host_or_paired(&app, &h)?; }
    else { crate::extension_jobs::require_paired(&app, &h)?; }
    if !crate::daily_database(&app.db) {
        return Err(invalid(StatusCode::FORBIDDEN, "正式截图派发只能从原日常工作台办理"));
    }
    let prepared_finish = if action == "finish" {
        let ok = v["ok"] == true;
        let data = if ok {
            let b64 = v["data_base64"].as_str().unwrap_or("");
            if b64.len() > SHOT_B64_MAX {
                return Err(invalid(StatusCode::PAYLOAD_TOO_LARGE, "截图数据超过大小上限"));
            }
            Some(B64.decode(b64).map_err(|_| invalid(StatusCode::BAD_REQUEST, "截图数据不是有效 base64"))?)
        } else { None };
        // 原单归档日决定落盘目录，读池一次取出;原单不存在时事务内会如实 404,
        // 不为不存在或失败的原单先落一个孤儿文件。
        let prepared = if ok && data.is_some() {
            let id = v["id"].as_i64().ok_or_else(|| invalid(StatusCode::BAD_REQUEST, "缺截图请求编号"))?;
            // 行状态一并取出:非 claimed(重复交回/已结算)的行不再重复落盘,
            // 交给事务内 finalize 走 late 幂等返回。
            let row_state = {
                let reader = crate::connection_read(&app.db)?;
                shot_request_row(&reader, id)?.map(|r| (r.day, r.state))
            };
            match row_state {
                Some((day, state)) if state == "claimed" =>
                    prepare_shot_finish(&app.docs, id, &day, ok, data, &v)?,
                Some(_) | None => None,
            }
        } else { None };
        Some((ok, prepared))
    } else { None };
    let mut c = connection(&app.db)?;
    let tx = c.transaction_with_behavior(TransactionBehavior::Immediate).map_err(anyhow::Error::from)?;
    let at = Utc::now().to_rfc3339();
    settle_shot_requests(&tx, &at)?;
    crate::extension_jobs::runtime_seen(&tx, &v["runtime"])?;
    let engine = v["engine"].as_str().unwrap_or("");
    let instance = v["instance_id"].as_str().unwrap_or("");
    let profile = v["profile_id"].as_str().unwrap_or("");
    let live_ok = caller_live(&tx, engine, instance, profile)?;
    let response = match action {
        "next" => {
            if !live_ok { json!({"request":null,"reason":"instance_not_live"}) }
            else { next_shot_request(&tx, engine, instance, profile, &at)? }
        },
        "claim" => {
            if !live_ok { return Err(invalid(StatusCode::FORBIDDEN, "调用实例不是活跃受管实例")); }
            let id = v["id"].as_i64().ok_or_else(|| invalid(StatusCode::BAD_REQUEST, "缺截图请求编号"))?;
            claim_shot_request(&tx, id, engine, instance, profile, &at)?
        },
        "finish" => {
            if !live_ok { return Err(invalid(StatusCode::FORBIDDEN, "调用实例不是活跃受管实例")); }
            let id = v["id"].as_i64().ok_or_else(|| invalid(StatusCode::BAD_REQUEST, "缺截图请求编号"))?;
            let Some((ok, prepared)) = prepared_finish else {
                return Err(invalid(StatusCode::BAD_REQUEST, "截图完成载荷未预备"));
            };
            finalize_shot_request(&tx, id, engine, instance, profile, ok, prepared, &v, &at)?
        },
        _ => return Err(invalid(StatusCode::BAD_REQUEST, "未知动作")),
    };
    tx.commit().map_err(anyhow::Error::from)?;
    Ok(Json(response))
}

pub(crate) async fn shots(State(app): State<Arc<App>>, h: HeaderMap) -> ApiResult<Json<Value>> {
    same_host(&app, &h)?;
    let c = connection(&app.db)?;
    settle_shot_requests(&c, &Utc::now().to_rfc3339())?;
    let mut q = c.prepare("SELECT * FROM desktop_browser_shot_requests ORDER BY id DESC LIMIT ?1")?;
    let rows = q.query_map([SHOT_RECENT], shot_record)?.collect::<rusqlite::Result<Vec<_>>>()?;
    Ok(Json(json!({"shots": rows})))
}

pub(crate) async fn shot_detail(State(app): State<Arc<App>>, h: HeaderMap, Route(id): Route<i64>) -> ApiResult<Json<Value>> {
    same_host(&app, &h)?;
    let c = connection(&app.db)?;
    settle_shot_requests(&c, &Utc::now().to_rfc3339())?;
    Ok(Json(shot_get(&c, id)?))
}

pub(crate) async fn shot_file(State(app): State<Arc<App>>, h: HeaderMap, Route(id): Route<i64>) -> ApiResult<Response> {
    same_host(&app, &h)?;
    let c = connection(&app.db)?;
    settle_shot_requests(&c, &Utc::now().to_rfc3339())?;
    let missing = || invalid(StatusCode::NOT_FOUND, "截图不存在或未完成");
    let row = c.query_row(
        "SELECT path,sha256 FROM desktop_browser_shot_requests WHERE id=?1 AND state='shot_done'",
        [id], |r| Ok((r.get::<_, Option<String>>(0)?, r.get::<_, Option<String>>(1)?)))
        .optional()?.ok_or_else(missing)?;
    let (Some(rel), Some(sha)) = row else { return Err(missing()); };
    let rel_path = Path::new(&rel);
    if rel_path.extension().and_then(|x| x.to_str()) != Some("png") {
        return Err(missing());
    }
    let canon = app.docs.join(rel_path).canonicalize().map_err(|_| missing())?;
    let root = app.docs.canonicalize().map_err(|_| missing())?;
    if !canon.starts_with(&root) {
        return Err(missing());
    }
    let bytes = fs::read(&canon).map_err(|_| missing())?;
    if bytes.len() > SHOT_FILE_MAX_BYTES || format!("{:x}", Sha256::digest(&bytes)) != sha {
        return Err(invalid(StatusCode::CONFLICT, "截图文件摘要不匹配"));
    }
    Ok(([
        (header::CONTENT_TYPE, "image/png"),
        (header::X_CONTENT_TYPE_OPTIONS, "nosniff"),
        (header::CONTENT_SECURITY_POLICY, "default-src 'none'; sandbox"),
    ], bytes).into_response())
}
