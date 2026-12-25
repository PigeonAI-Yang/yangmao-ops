use crate::host_mode::{HostSupervisor, CREATE_NO_WINDOW};
use std::{
    io,
    os::windows::process::CommandExt,
    path::{Path, PathBuf},
    process::{Command, Stdio},
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc,
    },
    time::Duration,
};
use tauri::{
    menu::{CheckMenuItemBuilder, MenuBuilder, MenuItemBuilder},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    AppHandle, Manager,
};

const AUTOSTART_REG_KEY: &str = r"HKCU\Software\Microsoft\Windows\CurrentVersion\Run";
const AUTOSTART_VALUE_NAME: &str = "YangmaoWorkbench";

#[derive(Clone)]
pub(crate) enum AutostartTarget {
    Host { config_path: PathBuf },
    Installed,
    Client,
}

pub(crate) fn show_main_window(app: &AppHandle) {
    if let Some(window) = app.get_window("main") {
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
        crate::layout_shell(&window);
        crate::sync_titlebar(&window);
    }
}

pub(crate) fn reload_main_webview(app: &AppHandle) {
    if let Some(window) = app.get_window("main") {
        if let Some(frame) = window.get_webview("next-frame") {
            let _ = frame.eval("typeof connect==='function'?connect():location.reload()");
        } else if let Some(content) = window.get_webview("content") {
            let _ = content.eval("location.reload()");
        }
    }
}

pub(crate) fn build_autostart_command(exe: &Path, target: &AutostartTarget) -> String {
    let exe_str = exe.to_string_lossy();
    match target {
        AutostartTarget::Host { config_path } => {
            format!(
                "\"{exe_str}\" --next --tray --host-config \"{}\"",
                config_path.to_string_lossy()
            )
        }
        AutostartTarget::Installed => format!("\"{exe_str}\" --installed --tray"),
        AutostartTarget::Client => format!("\"{exe_str}\" --next --tray"),
    }
}

pub(crate) fn is_autostart_enabled() -> bool {
    Command::new("reg")
        .args(["query", AUTOSTART_REG_KEY, "/v", AUTOSTART_VALUE_NAME])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .creation_flags(CREATE_NO_WINDOW)
        .status()
        .is_ok_and(|s| s.success())
}

pub(crate) fn set_autostart(enabled: bool, command_line: &str) -> io::Result<()> {
    let status = if enabled {
        Command::new("reg")
            .args([
                "add",
                AUTOSTART_REG_KEY,
                "/v",
                AUTOSTART_VALUE_NAME,
                "/t",
                "REG_SZ",
                "/d",
                command_line,
                "/f",
            ])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .creation_flags(CREATE_NO_WINDOW)
            .status()?
    } else {
        let out = Command::new("reg")
            .args(["delete", AUTOSTART_REG_KEY, "/v", AUTOSTART_VALUE_NAME, "/f"])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .creation_flags(CREATE_NO_WINDOW)
            .status()?;
        if out.success() || !is_autostart_enabled() {
            return Ok(());
        }
        out
    };
    if status.success() {
        Ok(())
    } else {
        Err(io::Error::other("更新 Windows 开机自启注册表项失败"))
    }
}

pub(crate) fn install_tray(
    app: &AppHandle,
    port: u16,
    host_supervisor: Option<HostSupervisor>,
    autostart_target: AutostartTarget,
    exiting: Arc<AtomicBool>,
) -> tauri::Result<()> {
    let open_item = MenuItemBuilder::with_id("open", "打开工作台界面").build(app)?;

    let (initial_server_text, initial_chrome_text) = match &host_supervisor {
        Some(sup) => {
            let (s, c) = sup.status_lines();
            (s, Some(c))
        }
        None => (format!("工作台端口：127.0.0.1:{port}"), None),
    };
    let status_server = MenuItemBuilder::with_id("status_server", &initial_server_text)
        .enabled(false)
        .build(app)?;
    let status_chrome = match &initial_chrome_text {
        Some(text) => Some(
            MenuItemBuilder::with_id("status_chrome", text)
                .enabled(false)
                .build(app)?,
        ),
        None => None,
    };

    let restart_label = if host_supervisor.is_some() {
        "重启后台服务"
    } else {
        "重新连接界面"
    };
    let restart_item = MenuItemBuilder::with_id("restart", restart_label).build(app)?;
    let autostart_item =
        CheckMenuItemBuilder::with_id("autostart", "开机自动启动（托盘常驻）")
            .checked(is_autostart_enabled())
            .build(app)?;
    let quit_item = MenuItemBuilder::with_id("quit", "退出工作台").build(app)?;

    let mut menu_builder = MenuBuilder::new(app)
        .item(&open_item)
        .separator()
        .item(&status_server);
    if let Some(ref chrome_item) = status_chrome {
        menu_builder = menu_builder.item(chrome_item);
    }
    let menu = menu_builder
        .separator()
        .item(&restart_item)
        .item(&autostart_item)
        .separator()
        .item(&quit_item)
        .build()?;

    let sup_for_menu = host_supervisor.clone();
    let autostart_item_for_menu = autostart_item.clone();
    let exiting_for_menu = Arc::clone(&exiting);

    let tray = TrayIconBuilder::with_id("yangmao-workbench-tray")
        .icon(tauri::include_image!("icons/icon-32.png"))
        .tooltip("羊毛团运营工作台")
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_tray_icon_event(|tray, event| match event {
            TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            }
            | TrayIconEvent::DoubleClick {
                button: MouseButton::Left,
                ..
            } => {
                show_main_window(tray.app_handle());
            }
            _ => {}
        })
        .on_menu_event(move |app, event| match event.id().as_ref() {
            "open" => show_main_window(app),
            "restart" => {
                if let Some(ref sup) = sup_for_menu {
                    sup.restart_server();
                    let app_reload = app.clone();
                    std::thread::spawn(move || {
                        std::thread::sleep(Duration::from_secs(2));
                        let app_main = app_reload.clone();
                        let _ = app_reload.run_on_main_thread(move || {
                            reload_main_webview(&app_main);
                        });
                    });
                } else {
                    reload_main_webview(app);
                }
            }
            "autostart" => {
                let desired = !is_autostart_enabled();
                if let Ok(exe) = std::env::current_exe() {
                    let cmd = build_autostart_command(&exe, &autostart_target);
                    if set_autostart(desired, &cmd).is_ok() {
                        let _ = autostart_item_for_menu.set_checked(desired);
                    } else {
                        let _ = autostart_item_for_menu.set_checked(is_autostart_enabled());
                    }
                }
            }
            "quit" => {
                exiting_for_menu.store(true, Ordering::SeqCst);
                if let Some(ref sup) = sup_for_menu {
                    sup.shutdown();
                }
                app.exit(0);
            }
            _ => {}
        })
        .build(app)?;

    if let Some(sup) = host_supervisor {
        let status_server_ref = status_server.clone();
        let status_chrome_ref = status_chrome.clone();
        let tray_ref = tray.clone();
        let exiting_ref = Arc::clone(&exiting);
        std::thread::Builder::new()
            .name("ym-tray-status".into())
            .spawn(move || {
                while !exiting_ref.load(Ordering::Relaxed) {
                    std::thread::sleep(Duration::from_secs(5));
                    if exiting_ref.load(Ordering::Relaxed) {
                        break;
                    }
                    let (server_text, chrome_text) = sup.status_lines();
                    let _ = status_server_ref.set_text(&server_text);
                    if let Some(ref item) = status_chrome_ref {
                        let _ = item.set_text(&chrome_text);
                    }
                    let tip = format!("羊毛团运营工作台\n{server_text}\n{chrome_text}");
                    let _ = tray_ref.set_tooltip(Some(tip));
                }
            })
            .ok();
    }

    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn builds_host_autostart_command_with_tray_flag() {
        let exe = PathBuf::from(
            r"J:\PigeonYang\yangmao-ops\state\runtime\workbench\desktop\yangmao-ops-shell.exe",
        );
        let cfg = PathBuf::from(r"J:\PigeonYang\yangmao-ops\state\runtime\workbench\host.config.json");
        let cmd = build_autostart_command(&exe, &AutostartTarget::Host { config_path: cfg });
        assert_eq!(
            cmd,
            r#""J:\PigeonYang\yangmao-ops\state\runtime\workbench\desktop\yangmao-ops-shell.exe" --next --tray --host-config "J:\PigeonYang\yangmao-ops\state\runtime\workbench\host.config.json""#
        );
    }

    #[test]
    fn builds_installed_autostart_command_with_tray_flag() {
        let exe = PathBuf::from(r"C:\Users\u\AppData\Local\Programs\Yangmao\yangmao-ops-shell.exe");
        let cmd = build_autostart_command(&exe, &AutostartTarget::Installed);
        assert_eq!(
            cmd,
            r#""C:\Users\u\AppData\Local\Programs\Yangmao\yangmao-ops-shell.exe" --installed --tray"#
        );
    }
}
