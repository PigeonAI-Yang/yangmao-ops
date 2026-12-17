use crate::{browser_work, connection, firefox_observer, invalid, same_host, ApiResult, App};
use anyhow::{ensure, Context, Result};
use axum::{
    extract::State,
    http::{HeaderMap, StatusCode},
    Json,
};
use chrono::Utc;
use rusqlite::{params, Connection, OptionalExtension, TransactionBehavior};
use serde_json::{json, Value};
use std::{
    collections::BTreeMap,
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
          instance_id TEXT,profile_id TEXT,config_version INTEGER);
        CREATE TABLE IF NOT EXISTS desktop_browser_observations(
          task INTEGER NOT NULL,day TEXT NOT NULL,digest TEXT NOT NULL,reported_by TEXT NOT NULL,
          observer TEXT NOT NULL,observed_at TEXT NOT NULL,recorded_at TEXT NOT NULL,body TEXT NOT NULL,
          PRIMARY KEY(task,digest));",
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
    c.execute("INSERT INTO desktop_browser_open_requests(task,lane,engine,target,requested_at,state,instance_id,profile_id,config_version)
        VALUES(?1,?2,?3,?4,?5,'dispatching',?6,?7,?8)",params![task,lane,engine,url,at,
        snap["instance_id"].as_str().unwrap_or_default(),snap["profile_id"].as_str().unwrap_or_default(),
        snap["config_version"].as_i64().unwrap_or_default()]).map_err(anyhow::Error::from)?;
    let id=c.last_insert_rowid();
    let launched=launch_managed_tab(&snap,url);
    let state=if launched.is_ok(){"open_requested"}else{"launch_failed"};
    let lease_state = if launched.is_ok() { "opened" } else { "failed" };
    close_lease(c, lease, lease_state).map_err(anyhow::Error::from)?;
    c.execute("UPDATE desktop_browser_open_requests SET state=?2,finished_at=?3 WHERE id=?1",
        params![id,state,Utc::now().to_rfc3339()]).map_err(anyhow::Error::from)?;
    if let Err(e)=launched{return Err(invalid(StatusCode::CONFLICT,&format!("{engine} 未收到打开请求（回执 #{id}）：{e}")));}
    Ok(json!({"id":id,"state":state,"engine":engine,"browser":format!("regular_{engine}"),
        "lane":lane,"task":task,"requested_at":at,"page_verified":false,"account_verified":false,
        "lease":lease,"instance_id":snap["instance_id"],"profile_id":snap["profile_id"],"config_version":snap["config_version"]}))
}

fn manual_targets(lane:&str)->Vec<(&'static str,&'static str)>{
    if lane=="x-intake"{return crate::morning_round::manual_browser_sources(lane);}
    let target=metric(lane).or_else(||match lane{
        "x-readback"|"x-validation"=>Some("https://x.com/ymtuanlive"),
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
    metric(lane).is_some() || matches!(lane, "x-article" | "x-short") || relationship_reader(lane)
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
    metric(lane).is_some()||matches!(lane,"x-short"|"x-article"|"x-intake"|"x-follow"|"x-unfollow"|"x-readback"|"x-validation")
}

fn desktop_settings(c:&Connection)->Result<Value>{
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
        "recent_open_requests":opens}))
}

#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct DesktopPreference {scope:String,engine:Option<String>}

#[cfg(test)]
thread_local! {
    static LAUNCHES: std::cell::RefCell<Vec<Value>> = const { std::cell::RefCell::new(Vec::new()) };
}

#[cfg(not(test))]
fn launch_managed_tab(snap: &Value, url: &str) -> Result<()> {
    let engine = snap["engine"].as_str().context("浏览器快照缺引擎")?;
    let instance_id = snap["instance_id"].as_str().context("浏览器快照缺实例")?;
    let profile_id = snap["profile_id"].as_str().context("浏览器快照缺 profile")?;
    let executable = PathBuf::from(snap["executable"].as_str().context("浏览器快照缺路径")?);
    let managed_by = snap["managed_by"].as_str().unwrap_or_default();
    ensure!(managed_by == "yangmao-ops", "身份不明，不启动浏览器");
    ensure!(executable.is_file(), "受管实例可执行文件不可用，没有改用默认浏览器");
    ensure!(executable == find_engine(engine).context("未找到选定引擎")?, "实际可执行文件与配置身份不符");
    anyhow::bail!(
        "未找到已配对且活跃的受管实例 {instance_id}/{profile_id}；不能调用裸 exe 打开 {url}"
    )
}

#[cfg(test)]
fn launch_managed_tab(snap: &Value, url: &str) -> Result<()> {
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
        assert_eq!(lease_state(&c, lease), "opened");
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
        let instance_id=format!("managed-{scope}-{engine}");
        let profile_id=format!("{instance_id}-profile");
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
