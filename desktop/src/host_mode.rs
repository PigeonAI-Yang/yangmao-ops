use serde_json::{json, Value};
use std::{
    ffi::OsString,
    fs::{self, OpenOptions},
    io::Write,
    net::{SocketAddr, TcpStream},
    os::windows::{io::AsRawHandle, process::CommandExt},
    path::{Path, PathBuf},
    process::{Child, Command, Stdio},
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex,
    },
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};
use windows::{
    core::PCWSTR,
    Win32::{
        Foundation::{CloseHandle, HANDLE},
        System::JobObjects::{
            AssignProcessToJobObject, CreateJobObjectW, JobObjectExtendedLimitInformation,
            SetInformationJobObject, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
            JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
        },
    },
};

pub(crate) const CREATE_NO_WINDOW: u32 = 0x0800_0000;
pub(crate) const HOST_PORT: u16 = 8774;

struct Job(HANDLE);
// SAFETY: A Windows Job Object HANDLE is safe to send/share across threads for AssignProcessToJobObject and CloseHandle.
unsafe impl Send for Job {}
unsafe impl Sync for Job {}

impl Drop for Job {
    fn drop(&mut self) {
        unsafe {
            let _ = CloseHandle(self.0);
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct HostConfig {
    pub(crate) app_root: PathBuf,
    pub(crate) database: PathBuf,
    pub(crate) site: PathBuf,
    pub(crate) reader: PathBuf,
    pub(crate) assets: PathBuf,
    pub(crate) firefox: PathBuf,
    pub(crate) relationship_from: String,
    pub(crate) relationship_legacy_baseline: bool,
    pub(crate) w1_native: bool,
    pub(crate) forum_w2_native: bool,
    pub(crate) video_live_clock: bool,
    pub(crate) video_bili_chrome: bool,
    pub(crate) video_creator_live: bool,
}

impl HostConfig {
    pub(crate) fn load(path: &Path) -> Result<Self, String> {
        let raw = fs::read_to_string(path)
            .map_err(|e| format!("无法读取宿主配置 {}: {e}", path.display()))?;
        Self::parse(&raw)
    }

    pub(crate) fn parse(raw: &str) -> Result<Self, String> {
        let value: Value =
            serde_json::from_str(raw.trim_start_matches('\u{feff}')).map_err(|e| {
                format!("宿主配置 JSON 无效: {e}")
            })?;
        let obj = value.as_object().ok_or("宿主配置根节点必须是 JSON 对象")?;

        let read_abs = |key: &str| -> Result<PathBuf, String> {
            let s = obj
                .get(key)
                .and_then(Value::as_str)
                .ok_or_else(|| format!("宿主配置缺少路径字段: {key}"))?;
            if s.contains('"') || s.chars().any(|c| (c as u32) < 0x20) {
                return Err(format!("宿主配置路径含非法字符: {key}"));
            }
            let p = PathBuf::from(s);
            if !p.is_absolute() {
                return Err(format!("宿主配置路径必须为绝对路径: {key}"));
            }
            Ok(p)
        };

        let relationship_from = obj
            .get("relationship_from")
            .and_then(Value::as_str)
            .ok_or("宿主配置缺少 relationship_from 日期")?
            .to_owned();
        if !is_iso_date(&relationship_from) {
            return Err("relationship_from 必须为 YYYY-MM-DD 格式".into());
        }

        let read_bool = |key: &str| -> Result<bool, String> {
            match obj.get(key) {
                None | Some(Value::Null) => Ok(false),
                Some(Value::Bool(b)) => Ok(*b),
                Some(_) => Err(format!("宿主配置字段 {key} 必须为布尔值")),
            }
        };

        if read_bool("video_x_live")? {
            return Err("当前环境禁止开启在线 X 指标采集 (video_x_live=true)".into());
        }

        Ok(Self {
            app_root: read_abs("app_root")?,
            database: read_abs("database")?,
            site: read_abs("site")?,
            reader: read_abs("reader")?,
            assets: read_abs("assets")?,
            firefox: read_abs("firefox")?,
            relationship_from,
            relationship_legacy_baseline: read_bool("relationship_legacy_baseline")?,
            w1_native: read_bool("w1_native")?,
            forum_w2_native: read_bool("forum_w2_native")?,
            video_live_clock: read_bool("video_live_clock")?,
            video_bili_chrome: read_bool("video_bili_chrome")?,
            video_creator_live: read_bool("video_creator_live")?,
        })
    }

    pub(crate) fn runtime_dir(&self) -> PathBuf {
        self.app_root.join("state").join("runtime").join("workbench")
    }

    pub(crate) fn host_dir(&self) -> PathBuf {
        self.runtime_dir().join("host")
    }

    pub(crate) fn server_exe(&self) -> PathBuf {
        self.runtime_dir().join("yangmao-ops.exe")
    }

    pub(crate) fn validate_inputs(&self) -> Result<(), String> {
        let exe = self.server_exe();
        for (label, file) in [
            ("工作台服务端程序", exe),
            ("工作台数据库", self.database.clone()),
            ("Firefox 程序", self.firefox.clone()),
            ("前端静态入口", self.assets.join("index.html")),
        ] {
            if !file.is_file() {
                return Err(format!("缺少必要文件（{label}）: {}", file.display()));
            }
        }
        let db_len = fs::metadata(&self.database)
            .map_err(|e| format!("无法检查数据库文件: {e}"))?
            .len();
        if db_len < 100 {
            return Err("拒绝使用空数据库启动工作台".into());
        }
        for (label, dir) in [
            ("Reader 目录", self.reader.clone()),
            ("站点运维文档目录", self.site.join("docs").join("operations")),
        ] {
            if !dir.is_dir() {
                return Err(format!("缺少必要目录（{label}）: {}", dir.display()));
            }
        }
        Ok(())
    }

    pub(crate) fn build_server_args(&self) -> Vec<OsString> {
        let mut args: Vec<OsString> = vec![
            "serve".into(),
            "--daily".into(),
            "--port".into(),
            HOST_PORT.to_string().into(),
            "--app-root".into(),
            self.app_root.clone().into_os_string(),
            "--db".into(),
            self.database.clone().into_os_string(),
            "--site".into(),
            self.site.clone().into_os_string(),
            "--reader".into(),
            self.reader.clone().into_os_string(),
            "--assets".into(),
            self.assets.clone().into_os_string(),
            "--firefox-observer".into(),
            self.firefox.clone().into_os_string(),
            "--relationship-from".into(),
            self.relationship_from.clone().into(),
            "--host-control".into(),
            self.host_dir().into_os_string(),
        ];
        if self.relationship_legacy_baseline {
            args.push("--relationship-legacy-baseline".into());
        }
        if self.w1_native {
            args.push("--w1-native".into());
        }
        if self.forum_w2_native {
            args.push("--forum-w2-native".into());
        }
        if self.video_live_clock {
            args.push("--video-live-clock".into());
        }
        if self.video_bili_chrome {
            args.push("--video-bili-chrome".into());
        }
        if self.video_creator_live {
            args.push("--video-creator-live".into());
        }
        args
    }
}

fn is_iso_date(s: &str) -> bool {
    let bytes = s.as_bytes();
    bytes.len() == 10
        && bytes[4] == b'-'
        && bytes[7] == b'-'
        && bytes
            .iter()
            .enumerate()
            .all(|(i, b)| i == 4 || i == 7 || b.is_ascii_digit())
}

/// Detect whether the desktop shell should launch in Production Host Mode.
/// Priority:
/// 1. Explicit `--host-config <path>` / `--host-config=<path>`
/// 2. Auto-detect `../host.config.json` when NOT `--installed` and no bundled `workbench/yangmao-ops.exe` exists.
pub(crate) fn detect_host_config() -> Option<PathBuf> {
    let args: Vec<String> = std::env::args().collect();
    if let Some(explicit) = parse_host_config_arg(&args) {
        return Some(explicit);
    }
    if args.iter().any(|a| a == "--installed") {
        return None;
    }
    let exe = std::env::current_exe().ok()?;
    let exe_dir = exe.parent()?;
    if exe_dir.join("workbench").join("yangmao-ops.exe").is_file() {
        return None;
    }
    let candidate = exe_dir.parent()?.join("host.config.json");
    if candidate.is_file() {
        return Some(candidate);
    }
    None
}

fn parse_host_config_arg(args: &[String]) -> Option<PathBuf> {
    let mut iter = args.iter().skip(1);
    while let Some(arg) = iter.next() {
        if arg == "--host-config" {
            if let Some(val) = iter.next() {
                if !val.trim().is_empty() {
                    return Some(PathBuf::from(val));
                }
            }
        } else if let Some(val) = arg.strip_prefix("--host-config=") {
            if !val.trim().is_empty() {
                return Some(PathBuf::from(val));
            }
        }
    }
    None
}

#[derive(Debug, Clone)]
enum ServerState {
    Starting,
    Running(u32),
    Paused,
    WaitingPort,
    Error(String),
    Stopped,
}

struct SupervisorInner {
    config_path: PathBuf,
    host_dir: PathBuf,
    app_root: PathBuf,
    stop: AtomicBool,
    restart_requested: AtomicBool,
    server_child: Mutex<Option<Child>>,
    watchdog_child: Mutex<Option<Child>>,
    server_state: Mutex<ServerState>,
    job: Job,
}

#[derive(Clone)]
pub(crate) struct HostSupervisor {
    inner: Arc<SupervisorInner>,
}

impl HostSupervisor {
    pub(crate) fn start(config_path: PathBuf) -> Result<Self, String> {
        let config = HostConfig::load(&config_path)?;
        let host_dir = config.host_dir();
        fs::create_dir_all(&host_dir)
            .map_err(|e| format!("无法创建宿主控制目录 {}: {e}", host_dir.display()))?;

        let job = create_kill_on_close_job()
            .map_err(|e| format!("无法创建 Windows 进程作业对象: {e}"))?;

        let inner = Arc::new(SupervisorInner {
            config_path,
            host_dir,
            app_root: config.app_root.clone(),
            stop: AtomicBool::new(false),
            restart_requested: AtomicBool::new(false),
            server_child: Mutex::new(None),
            watchdog_child: Mutex::new(None),
            server_state: Mutex::new(ServerState::Starting),
            job,
        });

        let server_inner = Arc::clone(&inner);
        std::thread::Builder::new()
            .name("ym-host-server".into())
            .spawn(move || server_supervisor_loop(server_inner))
            .map_err(|e| format!("无法启动工作台服务托管线程: {e}"))?;

        let watchdog_inner = Arc::clone(&inner);
        std::thread::Builder::new()
            .name("ym-chrome-watchdog".into())
            .spawn(move || chrome_watchdog_loop(watchdog_inner))
            .map_err(|e| format!("无法启动 Chrome 守护托管线程: {e}"))?;

        let supervisor = Self { inner };
        supervisor.wait_initial_ready(Duration::from_secs(12));
        Ok(supervisor)
    }

    pub(crate) fn config_path(&self) -> &Path {
        &self.inner.config_path
    }

    fn wait_initial_ready(&self, timeout: Duration) {
        let deadline = Instant::now() + timeout;
        while Instant::now() < deadline {
            if self.inner.stop.load(Ordering::Relaxed) {
                return;
            }
            if is_port_listening(HOST_PORT) {
                return;
            }
            let done = self
                .inner
                .server_state
                .lock()
                .ok()
                .is_some_and(|s| matches!(*s, ServerState::Paused | ServerState::Error(_)));
            if done {
                return;
            }
            std::thread::sleep(Duration::from_millis(150));
        }
    }

    pub(crate) fn restart_server(&self) {
        self.inner.restart_requested.store(true, Ordering::SeqCst);
        kill_locked_child(&self.inner.server_child);
    }

    pub(crate) fn status_lines(&self) -> (String, String) {
        let server_line = match self
            .inner
            .server_state
            .lock()
            .map(|s| s.clone())
            .unwrap_or(ServerState::Stopped)
        {
            ServerState::Starting => format!("后台服务：启动中 (127.0.0.1:{HOST_PORT})"),
            ServerState::Running(pid) => {
                if is_port_listening(HOST_PORT) {
                    format!("后台服务：运行中 (:{HOST_PORT} · PID {pid})")
                } else {
                    format!("后台服务：初始化中 (PID {pid})")
                }
            }
            ServerState::Paused => "后台服务：维护暂停中".into(),
            ServerState::WaitingPort => format!("后台服务：端口 :{HOST_PORT} 被其他进程占用"),
            ServerState::Error(msg) => format!("后台服务：异常 ({})", truncate_chars(&msg, 28)),
            ServerState::Stopped => "后台服务：已停止".into(),
        };
        let chrome_line = read_chrome_watchdog_summary(&self.inner.host_dir);
        (server_line, chrome_line)
    }

    pub(crate) fn shutdown(&self) {
        if self.inner.stop.swap(true, Ordering::SeqCst) {
            return;
        }
        append_host_event(&self.inner.host_dir, "desktop_tray_shutdown", json!({}));
        kill_locked_child(&self.inner.server_child);
        kill_locked_child(&self.inner.watchdog_child);
        if let Ok(mut state) = self.inner.server_state.lock() {
            *state = ServerState::Stopped;
        }
    }
}

fn create_kill_on_close_job() -> windows::core::Result<Job> {
    let job = Job(unsafe { CreateJobObjectW(None, PCWSTR::null())? });
    let mut limits = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
    limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
    unsafe {
        SetInformationJobObject(
            job.0,
            JobObjectExtendedLimitInformation,
            std::ptr::addr_of!(limits).cast(),
            std::mem::size_of_val(&limits) as u32,
        )?;
    }
    Ok(job)
}

fn kill_locked_child(slot: &Mutex<Option<Child>>) {
    if let Ok(mut guard) = slot.lock() {
        if let Some(child) = guard.as_mut() {
            let _ = child.kill();
            let _ = child.wait();
        }
        *guard = None;
    }
}

fn sleep_interruptible(stop: &AtomicBool, restart: Option<&AtomicBool>, duration: Duration) {
    let deadline = Instant::now() + duration;
    while Instant::now() < deadline {
        if stop.load(Ordering::Relaxed) {
            return;
        }
        if let Some(flag) = restart {
            if flag.load(Ordering::Relaxed) {
                return;
            }
        }
        std::thread::sleep(Duration::from_millis(200));
    }
}

fn is_port_listening(port: u16) -> bool {
    let addr = SocketAddr::from(([127, 0, 0, 1], port));
    TcpStream::connect_timeout(&addr, Duration::from_millis(180)).is_ok()
}

fn server_supervisor_loop(inner: Arc<SupervisorInner>) {
    let _lock_file = OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .open(inner.host_dir.join("host.lock"))
        .ok();

    append_host_event(
        &inner.host_dir,
        "supervisor_started",
        json!({ "mode": "desktop_tray" }),
    );

    let pause_marker = inner.host_dir.join("paused");
    let mut delay_secs: u64 = 5;
    let mut logged_waiting = false;
    let mut logged_paused = false;

    while !inner.stop.load(Ordering::Relaxed) {
        if pause_marker.is_file() {
            set_server_state(&inner, ServerState::Paused);
            if !logged_paused {
                append_host_event(&inner.host_dir, "maintenance", json!({}));
                logged_paused = true;
            }
            sleep_interruptible(&inner.stop, None, Duration::from_secs(1));
            continue;
        }
        logged_paused = false;

        if is_port_listening(HOST_PORT) {
            set_server_state(&inner, ServerState::WaitingPort);
            if !logged_waiting {
                append_host_event(&inner.host_dir, "waiting_for_existing_listener", json!({}));
                logged_waiting = true;
            }
            sleep_interruptible(&inner.stop, None, Duration::from_secs(3));
            continue;
        }
        logged_waiting = false;

        let config = match HostConfig::load(&inner.config_path) {
            Ok(cfg) => cfg,
            Err(reason) => {
                set_server_state(&inner, ServerState::Error(reason.clone()));
                append_host_event(&inner.host_dir, "startup_refused", json!({ "reason": reason }));
                sleep_interruptible(&inner.stop, Some(&inner.restart_requested), Duration::from_secs(5));
                continue;
            }
        };

        if let Err(reason) = config.validate_inputs() {
            set_server_state(&inner, ServerState::Error(reason.clone()));
            append_host_event(&inner.host_dir, "startup_refused", json!({ "reason": reason }));
            sleep_interruptible(&inner.stop, Some(&inner.restart_requested), Duration::from_secs(5));
            continue;
        }

        let stamp = utc_log_stamp(SystemTime::now());
        let stdout_name = format!("{stamp}.out.log");
        let stderr_name = format!("{stamp}.err.log");
        let stdout_file = match OpenOptions::new()
            .create(true)
            .append(true)
            .open(inner.host_dir.join(&stdout_name))
        {
            Ok(f) => f,
            Err(e) => {
                set_server_state(&inner, ServerState::Error(e.to_string()));
                sleep_interruptible(&inner.stop, None, Duration::from_secs(5));
                continue;
            }
        };
        let stderr_file = match OpenOptions::new()
            .create(true)
            .append(true)
            .open(inner.host_dir.join(&stderr_name))
        {
            Ok(f) => f,
            Err(e) => {
                set_server_state(&inner, ServerState::Error(e.to_string()));
                sleep_interruptible(&inner.stop, None, Duration::from_secs(5));
                continue;
            }
        };

        if pause_marker.is_file() {
            set_server_state(&inner, ServerState::Paused);
            if !logged_paused {
                append_host_event(&inner.host_dir, "maintenance", json!({}));
                logged_paused = true;
            }
            sleep_interruptible(&inner.stop, None, Duration::from_secs(1));
            continue;
        }

        let started_instant = Instant::now();
        let started_sys = SystemTime::now();
        let mut child = match Command::new(config.server_exe())
            .args(config.build_server_args())
            .current_dir(&config.app_root)
            .stdin(Stdio::null())
            .stdout(Stdio::from(stdout_file))
            .stderr(Stdio::from(stderr_file))
            .creation_flags(CREATE_NO_WINDOW)
            .spawn()
        {
            Ok(c) => c,
            Err(e) => {
                let reason = format!("启动 yangmao-ops.exe 失败: {e}");
                set_server_state(&inner, ServerState::Error(reason.clone()));
                append_host_event(&inner.host_dir, "startup_refused", json!({ "reason": reason }));
                sleep_interruptible(&inner.stop, Some(&inner.restart_requested), Duration::from_secs(delay_secs));
                delay_secs = (delay_secs * 2).min(60);
                continue;
            }
        };

        let child_pid = child.id();
        if let Err(e) = unsafe {
            AssignProcessToJobObject(inner.job.0, HANDLE(child.as_raw_handle()))
        } {
            let _ = child.kill();
            let _ = child.wait();
            let reason = format!("绑定服务端作业对象失败: {e}");
            set_server_state(&inner, ServerState::Error(reason.clone()));
            append_host_event(&inner.host_dir, "startup_refused", json!({ "reason": reason }));
            sleep_interruptible(&inner.stop, None, Duration::from_secs(5));
            continue;
        }

        write_child_receipt(&inner.host_dir, child_pid, started_sys);
        append_host_event(
            &inner.host_dir,
            "child_started",
            json!({
                "pid": child_pid,
                "stdout": stdout_name,
                "stderr": stderr_name,
            }),
        );
        set_server_state(&inner, ServerState::Running(child_pid));

        if let Ok(mut guard) = inner.server_child.lock() {
            *guard = Some(child);
        }

        let mut exit_code: Option<i32> = None;
        loop {
            if inner.stop.load(Ordering::Relaxed) {
                kill_locked_child(&inner.server_child);
                return;
            }
            let exited = if let Ok(mut guard) = inner.server_child.lock() {
                if let Some(c) = guard.as_mut() {
                    match c.try_wait() {
                        Ok(Some(status)) => {
                            exit_code = status.code();
                            *guard = None;
                            true
                        }
                        Ok(None) => false,
                        Err(_) => {
                            *guard = None;
                            true
                        }
                    }
                } else {
                    true
                }
            } else {
                true
            };
            if exited {
                break;
            }
            std::thread::sleep(Duration::from_millis(250));
        }

        if inner.stop.load(Ordering::Relaxed) {
            return;
        }
        if pause_marker.is_file() {
            inner.restart_requested.store(false, Ordering::SeqCst);
            append_host_event(
                &inner.host_dir,
                "maintenance_stopped",
                json!({ "pid": child_pid, "exit_code": exit_code }),
            );
            set_server_state(&inner, ServerState::Paused);
            logged_paused = true;
            continue;
        }
        if inner.restart_requested.swap(false, Ordering::SeqCst) {
            append_host_event(
                &inner.host_dir,
                "restart_requested",
                json!({ "pid": child_pid, "exit_code": exit_code }),
            );
            delay_secs = 5;
            set_server_state(&inner, ServerState::Starting);
            continue;
        }

        append_host_event(
            &inner.host_dir,
            "unexpected_exit",
            json!({
                "pid": child_pid,
                "exit_code": exit_code,
                "retry_in_seconds": delay_secs,
            }),
        );
        set_server_state(&inner, ServerState::Starting);
        sleep_interruptible(&inner.stop, Some(&inner.restart_requested), Duration::from_secs(delay_secs));
        if started_instant.elapsed() >= Duration::from_secs(120) {
            delay_secs = 5;
        } else {
            delay_secs = (delay_secs * 2).min(60);
        }
    }
}

fn chrome_watchdog_loop(inner: Arc<SupervisorInner>) {
    let Some(script) = find_chrome_watchdog_script(&inner.host_dir, &inner.app_root) else {
        return;
    };
    let Some(pwsh) = find_pwsh_exe() else {
        return;
    };
    let script_dir = script
        .parent()
        .map(Path::to_path_buf)
        .unwrap_or_else(|| inner.app_root.clone());
    let runtime_root = inner
        .host_dir
        .parent()
        .map(Path::to_path_buf)
        .unwrap_or_else(|| inner.app_root.join("state").join("runtime").join("workbench"));
    let log_dir = inner.host_dir.join("chrome-watchdog");
    let _ = fs::create_dir_all(&log_dir);
    let parent_pid = std::process::id().to_string();

    let mut delay_secs: u64 = 5;
    while !inner.stop.load(Ordering::Relaxed) {
        let log_file = OpenOptions::new()
            .create(true)
            .append(true)
            .open(log_dir.join("supervisor.log"));
        let (stdout_cfg, stderr_cfg) = match log_file {
            Ok(f) => match f.try_clone() {
                Ok(f2) => (Stdio::from(f), Stdio::from(f2)),
                Err(_) => (Stdio::from(f), Stdio::null()),
            },
            Err(_) => (Stdio::null(), Stdio::null()),
        };

        let started = Instant::now();
        // NOTE: Intentionally NOT assigned to the KILL_ON_JOB_CLOSE JobObject so
        // Chrome launched by workbench-chrome.ps1 is never forcefully killed when
        // the workbench tray app restarts or exits. Clean teardown is enforced both
        // by explicit kill in HostSupervisor::shutdown() and by -ParentPid in the script.
        let child = match Command::new(&pwsh)
            .args([
                OsString::from("-NoProfile"),
                "-NonInteractive".into(),
                "-File".into(),
                script.clone().into_os_string(),
                "-Action".into(),
                "Run".into(),
                "-ParentPid".into(),
                parent_pid.clone().into(),
                "-RuntimeRoot".into(),
                runtime_root.clone().into_os_string(),
            ])
            .current_dir(&script_dir)
            .stdin(Stdio::null())
            .stdout(stdout_cfg)
            .stderr(stderr_cfg)
            .creation_flags(CREATE_NO_WINDOW)
            .spawn()
        {
            Ok(c) => c,
            Err(_) => {
                sleep_interruptible(&inner.stop, None, Duration::from_secs(delay_secs));
                delay_secs = (delay_secs * 2).min(30);
                continue;
            }
        };

        if let Ok(mut guard) = inner.watchdog_child.lock() {
            *guard = Some(child);
        }

        loop {
            if inner.stop.load(Ordering::Relaxed) {
                kill_locked_child(&inner.watchdog_child);
                return;
            }
            let exited = if let Ok(mut guard) = inner.watchdog_child.lock() {
                if let Some(c) = guard.as_mut() {
                    match c.try_wait() {
                        Ok(Some(_)) => {
                            *guard = None;
                            true
                        }
                        Ok(None) => false,
                        Err(_) => {
                            *guard = None;
                            true
                        }
                    }
                } else {
                    true
                }
            } else {
                true
            };
            if exited {
                break;
            }
            std::thread::sleep(Duration::from_millis(400));
        }

        if inner.stop.load(Ordering::Relaxed) {
            return;
        }
        sleep_interruptible(&inner.stop, None, Duration::from_secs(delay_secs));
        if started.elapsed() >= Duration::from_secs(60) {
            delay_secs = 5;
        } else {
            delay_secs = (delay_secs * 2).min(30);
        }
    }
}

fn find_chrome_watchdog_script(host_dir: &Path, app_root: &Path) -> Option<PathBuf> {
    // Prefer decoupled runtime watchdog outside the git working tree:
    // 1. <runtime_workbench>/watchdog/workbench-chrome-watchdog.ps1
    // 2. <runtime_root>/watchdog/workbench-chrome-watchdog.ps1 (sibling to workbench/)
    if let Some(wb_dir) = host_dir.parent() {
        let in_wb = wb_dir.join("watchdog").join("workbench-chrome-watchdog.ps1");
        if in_wb.is_file() {
            return Some(in_wb);
        }
        if let Some(rt_root) = wb_dir.parent() {
            let in_rt = rt_root.join("watchdog").join("workbench-chrome-watchdog.ps1");
            if in_rt.is_file() {
                return Some(in_rt);
            }
        }
    }
    let runtime_copy = app_root
        .join("workbench-watchdog-runtime")
        .join("workbench-chrome-watchdog.ps1");
    if runtime_copy.is_file() {
        return Some(runtime_copy);
    }
    let scripts_copy = app_root
        .join("scripts")
        .join("workbench-chrome-watchdog.ps1");
    if scripts_copy.is_file() {
        return Some(scripts_copy);
    }
    None
}

fn find_pwsh_exe() -> Option<PathBuf> {
    let fixed = PathBuf::from(r"C:\Program Files\PowerShell\7\pwsh.exe");
    if fixed.is_file() {
        return Some(fixed);
    }
    Some(PathBuf::from("pwsh.exe"))
}

fn set_server_state(inner: &SupervisorInner, state: ServerState) {
    if let Ok(mut guard) = inner.server_state.lock() {
        *guard = state;
    }
}

fn append_host_event(host_dir: &Path, event: &str, extra: Value) {
    let mut map = serde_json::Map::new();
    map.insert("at".into(), Value::String(utc_iso_now(SystemTime::now())));
    map.insert("event".into(), Value::String(event.to_owned()));
    map.insert("host_pid".into(), json!(std::process::id()));
    if let Value::Object(obj) = extra {
        for (k, v) in obj {
            map.insert(k, v);
        }
    }
    let line = Value::Object(map).to_string();
    if let Ok(mut file) = OpenOptions::new()
        .create(true)
        .append(true)
        .open(host_dir.join("events.jsonl"))
    {
        let _ = writeln!(file, "{line}");
    }
}

fn write_child_receipt(host_dir: &Path, pid: u32, started: SystemTime) {
    let unix_dur = started.duration_since(UNIX_EPOCH).unwrap_or_default();
    let ticks = (unix_dur.as_secs() + 11_644_473_600) * 10_000_000
        + u64::from(unix_dur.subsec_nanos() / 100);
    let body = json!({
        "pid": pid,
        "born_ticks": ticks.to_string(),
        "started": utc_iso_now(started),
    })
    .to_string();
    let receipt = host_dir.join("child.json");
    let tmp = host_dir.join(format!("child.json.{}.tmp", std::process::id()));
    if fs::write(&tmp, body).is_ok() {
        let _ = fs::rename(&tmp, &receipt);
    }
}

pub(crate) fn read_chrome_watchdog_summary(host_dir: &Path) -> String {
    let dir = host_dir.join("chrome-watchdog");
    let settings = fs::read_to_string(dir.join("settings.json"))
        .ok()
        .and_then(|s| serde_json::from_str::<Value>(&s).ok());
    let enabled = settings
        .as_ref()
        .and_then(|v| v["enabled"].as_bool())
        .unwrap_or(false);
    if !enabled {
        return "Chrome 守护：未启用".into();
    }
    let Some(status) = fs::read_to_string(dir.join("status.json"))
        .ok()
        .and_then(|s| serde_json::from_str::<Value>(&s).ok())
    else {
        return "Chrome 守护：等待状态".into();
    };
    let state = status["state"].as_str().unwrap_or("unknown");
    let pid = status["browser_pid"].as_u64();
    let detail = status["detail"].as_str().unwrap_or("");
    match state {
        "running" => match pid {
            Some(p) => format!("Chrome 守护：运行中 (PID {p})"),
            None => "Chrome 守护：运行中".into(),
        },
        "starting" => "Chrome 守护：正在拉起受管 Chrome".into(),
        "blocked" => {
            if detail.is_empty() {
                "Chrome 守护：已阻塞".into()
            } else {
                format!("Chrome 守护：阻塞 ({})", truncate_chars(detail, 24))
            }
        }
        "disabled" => "Chrome 守护：已关闭".into(),
        _ => format!("Chrome 守护：{state}"),
    }
}

fn truncate_chars(s: &str, max: usize) -> String {
    let mut out = String::new();
    for (idx, ch) in s.chars().enumerate() {
        if idx >= max {
            out.push('…');
            break;
        }
        out.push(ch);
    }
    out
}

fn civil_from_days(days_since_epoch: i64) -> (i64, u32, u32) {
    let z = days_since_epoch + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146_096) / 365;
    let y = yoe as i64 + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = if m <= 2 { y + 1 } else { y };
    (year, m as u32, d as u32)
}

fn utc_parts(time: SystemTime) -> (i64, u32, u32, u32, u32, u32, u32) {
    let dur = time.duration_since(UNIX_EPOCH).unwrap_or_default();
    let total_secs = dur.as_secs();
    let days = (total_secs / 86_400) as i64;
    let rem = total_secs % 86_400;
    let (y, m, d) = civil_from_days(days);
    let hh = (rem / 3600) as u32;
    let mm = ((rem % 3600) / 60) as u32;
    let ss = (rem % 60) as u32;
    let ms = dur.subsec_millis();
    (y, m, d, hh, mm, ss, ms)
}

fn utc_iso_now(time: SystemTime) -> String {
    let (y, m, d, hh, mm, ss, _) = utc_parts(time);
    format!("{y:04}-{m:02}-{d:02}T{hh:02}:{mm:02}:{ss:02}Z")
}

fn utc_log_stamp(time: SystemTime) -> String {
    let (y, m, d, hh, mm, ss, ms) = utc_parts(time);
    format!("{y:04}{m:02}{d:02}-{hh:02}{mm:02}{ss:02}{ms:03}")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_host_config_and_builds_expected_flags() {
        let raw = r#"{
            "user": "YANGDA\\yangda01",
            "app_root": "J:/PigeonYang/yangmao-ops",
            "database": "J:/PigeonYang/yangmao-ops/state/ops.sqlite3",
            "site": "J:/PigeonYang/yangmao-web",
            "reader": "J:/PigeonYang/pyaireader",
            "assets": "J:/PigeonYang/yangmao-ops/state/runtime/workbench/assets",
            "firefox": "C:/Program Files/Mozilla Firefox/firefox.exe",
            "relationship_from": "2026-11-29",
            "relationship_legacy_baseline": false,
            "w1_native": true,
            "video_live_clock": false,
            "video_creator_live": false,
            "video_x_live": false,
            "video_bili_chrome": true
        }"#;
        let cfg = HostConfig::parse(raw).expect("config should parse");
        assert!(cfg.w1_native);
        assert!(cfg.video_bili_chrome);
        assert!(!cfg.video_live_clock);
        let args: Vec<String> = cfg
            .build_server_args()
            .into_iter()
            .map(|a| a.to_string_lossy().into_owned())
            .collect();
        assert!(args.contains(&"serve".to_string()));
        assert!(args.contains(&"--daily".to_string()));
        assert!(args.contains(&"--w1-native".to_string()));
        assert!(args.contains(&"--video-bili-chrome".to_string()));
        assert!(!args.contains(&"--video-live-clock".to_string()));
    }

    #[test]
    fn rejects_video_x_live_true() {
        let raw = r#"{
            "app_root": "J:/PigeonYang/yangmao-ops",
            "database": "J:/PigeonYang/yangmao-ops/state/ops.sqlite3",
            "site": "J:/PigeonYang/yangmao-web",
            "reader": "J:/PigeonYang/pyaireader",
            "assets": "J:/PigeonYang/yangmao-ops/state/runtime/workbench/assets",
            "firefox": "C:/Program Files/Mozilla Firefox/firefox.exe",
            "relationship_from": "2026-11-29",
            "video_x_live": true
        }"#;
        assert!(HostConfig::parse(raw).is_err());
    }

    #[test]
    fn parses_cli_host_config_arg() {
        let a = vec![
            "shell.exe".into(),
            "--next".into(),
            "--host-config".into(),
            "J:\\PigeonYang\\yangmao-ops\\state\\runtime\\workbench\\host.config.json".into(),
        ];
        assert_eq!(
            parse_host_config_arg(&a),
            Some(PathBuf::from(
                "J:\\PigeonYang\\yangmao-ops\\state\\runtime\\workbench\\host.config.json"
            ))
        );
        let b = vec![
            "shell.exe".into(),
            "--host-config=C:\\cfg\\host.config.json".into(),
        ];
        assert_eq!(
            parse_host_config_arg(&b),
            Some(PathBuf::from("C:\\cfg\\host.config.json"))
        );
    }

    #[test]
    fn formats_utc_epoch_and_known_date() {
        assert_eq!(utc_iso_now(UNIX_EPOCH), "1970-01-01T00:00:00Z");
        let sample = UNIX_EPOCH + Duration::from_secs(1_798_236_998);
        assert_eq!(utc_iso_now(sample), "2026-12-25T22:16:38Z");
    }
}
