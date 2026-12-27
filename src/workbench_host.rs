use crate::{same_host,ApiResult,App};
use anyhow::{ensure,Result};
use axum::{extract::State,http::HeaderMap,Json};
use serde_json::{json,Value};
use std::{fs::{self,File,OpenOptions},io::{Read,Seek,SeekFrom},path::{Path,PathBuf},sync::Arc};

pub(crate) fn control(raw:Option<&str>,db:&Path)->Result<Option<PathBuf>> {
    let Some(raw)=raw else{return Ok(None);};
    let path=Path::new(raw);
    ensure!(crate::daily_database(db)&&path.is_absolute()&&path.is_dir(),
        "工作台宿主控制目录仅用于现有日常库，须是已存在的绝对目录");
    let expected=db.parent().unwrap().join("runtime/workbench/host").canonicalize()?;
    ensure!(path.canonicalize()?==expected,"宿主控制目录须在固定工作台运行目录");
    Ok(Some(expected))
}

pub(crate) fn hold_daily(db:&Path)->Result<File> {
    let file=OpenOptions::new().read(true).write(true).create(true).truncate(false)
        .open(db.canonicalize()?.with_extension("workbench-serving.lock"))?;
    file.try_lock()?;
    Ok(file)
}

pub(crate) async fn stopping(path:Option<PathBuf>,mut clock_done:tokio::sync::oneshot::Receiver<()>) {
    let pause=path.map(|p|p.join("paused"));
    loop {
        if pause.as_ref().is_some_and(|p|p.is_file()){return;}
        tokio::select! {
            _ = &mut clock_done => return,
            _ = tokio::time::sleep(std::time::Duration::from_secs(1)) => {}
        }
    }
}

fn read_events(path:&Path)->Result<Vec<Value>> {
    let mut file= match File::open(path.join("events.jsonl")) {
        Ok(file)=>file,
        Err(e) if e.kind()==std::io::ErrorKind::NotFound=>return Ok(vec![]),
        Err(e)=>return Err(e.into()),
    };
    let len=file.metadata()?.len();
    let start=len.saturating_sub(32*1024);
    file.seek(SeekFrom::Start(start))?;
    let mut bytes=vec![];
    file.take(len-start).read_to_end(&mut bytes)?;
    let lines=String::from_utf8_lossy(&bytes);
    let lines=if start>0 {lines.split_once('\n').map_or("",|(_,whole)|whole)}else{lines.as_ref()};
    let mut events=lines.lines().rev().filter_map(|line|{
        let r:Value=serde_json::from_str(line.trim_start_matches('\u{feff}')).ok()?;
        let kind=r["event"].as_str()?;
        Some(json!({"event":kind,"at":r["at"],"pid":r["pid"],"exit_code":r["exit_code"],
            "retry_in_seconds":r["retry_in_seconds"]}))
    }).take(12).collect::<Vec<_>>();
    events.reverse();
    Ok(events)
}

pub(crate) async fn read(State(app):State<Arc<App>>,headers:HeaderMap)->ApiResult<Json<Value>> {
    same_host(&app,&headers)?;
    let Some(path)=app.host_control.as_ref() else {
        return Ok(Json(json!({"managed":false,"state":"manual_instance","service_pid":std::process::id()})));
    };
    let paused=path.join("paused").is_file();
    let events=read_events(path)?;
    let child=fs::read_to_string(path.join("child.json")).ok()
        .and_then(|raw|serde_json::from_str::<Value>(&raw).ok());
    let pid=std::process::id();
    Ok(Json(json!({"managed":true,"state":if paused{"draining_for_maintenance"}else{"serving"},
        "service_pid":pid,"started_at":child.as_ref().filter(|v|v["pid"]==pid).and_then(|v|v["started"].as_str()),
        "recent_events":events})))
}

fn watchdog_settings(dir: &Path) -> Result<Value> {
    match fs::read_to_string(dir.join("settings.json")) {
        Ok(raw) => Ok(serde_json::from_str(&raw)?),
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(serde_json::from_str(
            include_str!("../scripts/workbench-chrome-watchdog.json"),
        )?),
        Err(err) => Err(err.into()),
    }
}

pub(crate) fn watchdog_status(path: Option<&Path>) -> Result<Value> {
    let Some(path) = path else { return Ok(json!({"available":false,"enabled":false,"state":"unavailable"})); };
    let dir = path.join("chrome-watchdog");
    let settings = watchdog_settings(&dir)?;
    let enabled = settings["enabled"].as_bool().unwrap_or(false);
    let status: Option<Value> = match fs::read_to_string(dir.join("status.json")) {
        Ok(raw) => Some(serde_json::from_str(&raw)?),
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => None,
        Err(err) => return Err(err.into()),
    };
    let poll = settings["poll_seconds"].as_i64().unwrap_or(0);
    let grace = settings["status_max_age_seconds"].as_i64().unwrap_or(0);
    let activation = |value: &Value| value["activation"].as_i64().unwrap_or(0);
    let now = chrono::Utc::now().timestamp();
    let fresh = status.as_ref().filter(|v| {
        let max_age = poll.max(v["next_check_seconds"].as_i64().unwrap_or(0)).saturating_add(grace);
        enabled && activation(v) == activation(&settings)
            && v["at"].as_i64().and_then(|at| now.checked_sub(at)).is_some_and(|age| (0..=max_age).contains(&age))
    });
    Ok(json!({
        "available":true,
        "enabled":enabled,
        "settings":settings,
        "state":if enabled {
            fresh.and_then(|v| v["state"].as_str()).filter(|s| *s != "disabled").unwrap_or("waiting")
        } else { "disabled" },
        "browser_pid":fresh.and_then(|v| v["browser_pid"].as_u64()),
        "checked_at":fresh.and_then(|v| v["at"].as_i64()),
        "detail":fresh.and_then(|v| v["detail"].as_str()),
    }))
}

pub(crate) async fn browser_watchdog(State(app):State<Arc<App>>,headers:HeaderMap)->ApiResult<Json<Value>> {
    same_host(&app,&headers)?;
    Ok(Json(watchdog_status(app.host_control.as_deref())?))
}

pub(crate) async fn set_browser_watchdog(
    State(app):State<Arc<App>>,headers:HeaderMap,Json(patch):Json<serde_json::Map<String,Value>>,
)->ApiResult<Json<Value>> {
    same_host(&app,&headers)?;
    let path = app.host_control.as_deref().ok_or_else(|| crate::invalid(
        axum::http::StatusCode::CONFLICT, "此工作台实例未接入受管宿主",
    ))?;
    let dir = path.join("chrome-watchdog");
    static SETTINGS_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());
    let _guard = SETTINGS_LOCK.lock().map_err(|_| anyhow::anyhow!("Chrome watchdog settings lock poisoned"))?;
    let mut settings = watchdog_settings(&dir)?;
    let was_enabled = settings["enabled"].as_bool() == Some(true);
    let restart_requested = patch.get("restart").and_then(Value::as_bool).unwrap_or(false);
    for (key,value) in patch {
        let valid = match key.as_str() {
            "enabled" | "restart" => value.is_boolean(),
            "poll_seconds" | "ui_refresh_seconds" => value.as_u64().is_some_and(|v| (1..=60).contains(&v)),
            "restart_delay_seconds" => value.as_u64().is_some_and(|v| v <= 120),
            "retry_limit" => value.as_u64().is_some_and(|v| (1..=20).contains(&v)),
            "retry_delay_seconds" => value.as_u64().is_some_and(|v| (1..=600).contains(&v)),
            "startup_timeout_seconds" | "health_timeout_seconds" => value.as_u64().is_some_and(|v| (1..=120).contains(&v)),
            "status_max_age_seconds" => value.as_u64().is_some_and(|v| (5..=600).contains(&v)),
            "startup_probe_milliseconds" => value.as_u64().is_some_and(|v| (100..=5000).contains(&v)),
            "scheduler_retry_limit" => value.as_u64().is_some_and(|v| (1..=999).contains(&v)),
            "scheduler_retry_minutes" => value.as_u64().is_some_and(|v| (1..=60).contains(&v)),
            _ => false,
        };
        if !valid { return Err(crate::invalid(axum::http::StatusCode::BAD_REQUEST,"保活参数无效或超出范围")); }
        if key != "restart" { settings[key] = value; }
    }
    let enabled_now = settings["enabled"].as_bool() == Some(true);
    if enabled_now && (!was_enabled || restart_requested) {
        settings["activation"] = json!(settings["activation"].as_i64().unwrap_or(0).wrapping_add(1));
    }
    fs::create_dir_all(&dir).map_err(anyhow::Error::from)?;
    let temp = dir.join("settings.pending");
    let body = serde_json::to_vec_pretty(&settings).map_err(anyhow::Error::from)?;
    fs::write(&temp,body).map_err(anyhow::Error::from)?;
    fs::rename(temp,dir.join("settings.json")).map_err(anyhow::Error::from)?;
    Ok(Json(watchdog_status(Some(path))?))
}
