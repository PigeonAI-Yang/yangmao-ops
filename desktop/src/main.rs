#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod chrome_visuals;
mod host_mode;
mod installed;
mod resize_hittest;
mod tray;
mod window_bounds;

use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc,
};
use tauri::webview::NewWindowResponse;
use tauri::{
    Manager, PhysicalPosition, PhysicalSize, RunEvent, Url, WebviewBuilder, WebviewUrl,
    WindowBuilder, WindowEvent,
};

/// 顶栏高度（CSS 像素）。窗口正文 webview 的几何位置从这里排，
/// 顶栏永远不覆盖正文内容——不是靠页面里的占位补偿，而是两个 webview 分区。
const TITLEBAR_CSS_PX: u32 = 36;

/// 顶边缩放热区子窗句柄。窗口和 webview 事件都在主线程发生，
/// 静态原子只是为了让事件闭包与 setup 共享，不涉及跨线程数据竞争。
static RESIZE_EDGE_HWND: std::sync::atomic::AtomicIsize = std::sync::atomic::AtomicIsize::new(0);

/// 受管窗口内允许加载的页面：本机工作台和 Tauri 自带的壳页面。
fn is_internal(url: &Url) -> bool {
    match url.scheme() {
        "about" => true,
        "tauri" => true,
        "http" | "https" => match url.host_str() {
            Some("tauri.localhost") | Some("devtauri.localhost") => true,
            Some("127.0.0.1") | Some("[::1]") => {
                (1024..=65535).contains(&url.port_or_known_default().unwrap_or_default())
            }
            _ => false,
        },
        _ => false,
    }
}

/// 外链交给系统默认浏览器，不在受管窗口里打开。
fn open_in_system_browser(url: &Url) {
    let target = url.to_string();
    std::thread::spawn(move || {
        let _ = std::process::Command::new("rundll32")
            .args(["url.dll,FileProtocolHandler", &target])
            .spawn();
    });
}

/// 按当前窗口物理尺寸重排两个 webview：顶栏占顶部，正文占其余全部。
/// 窗口缩放（含最大化、拖到屏幕边缘贴靠）都会走这里，正文永远不会被顶栏压住。
pub(crate) fn layout_shell(window: &tauri::Window) {
    let size = match window.inner_size() {
        Ok(s) => s,
        Err(_) => return,
    };
    if size.width == 0 || size.height == 0 {
        return;
    }
    if let Some(frame) = window.get_webview("next-frame") {
        let _ = frame.set_size(size);
        if let Ok(parent) = window.hwnd() {
            resize_hittest::update_resize_edges(
                RESIZE_EDGE_HWND.load(Ordering::Relaxed),
                parent.0 as isize,
            );
        }
        return;
    }
    let scale = window.scale_factor().unwrap_or(1.0);
    let bar_h = ((TITLEBAR_CSS_PX as f64) * scale).round() as u32;
    if let Some(bar) = window.get_webview("titlebar") {
        let _ = bar.set_size(PhysicalSize::new(size.width, bar_h.min(size.height)));
        let _ = bar.set_position(PhysicalPosition::new(0i32, 0i32));
    }
    if let Some(content) = window.get_webview("content") {
        let rest = size.height.saturating_sub(bar_h);
        let _ = content.set_size(PhysicalSize::new(size.width, rest));
        let _ = content.set_position(PhysicalPosition::new(0i32, bar_h as i32));
    }

    // 顶边缩放热区子窗跟随窗口尺寸重排并重建镂空区域；
    // 最大化时它缩到零尺寸，不吞掉顶边的页面点击。
    if let Ok(parent) = window.hwnd() {
        let edge = RESIZE_EDGE_HWND.load(Ordering::Relaxed);
        resize_hittest::update_resize_edges(edge, parent.0 as isize);
    }
}

/// 同步顶栏的最大化 / 还原图标与服务在线状态。
pub(crate) fn sync_titlebar(window: &tauri::Window) {
    if let Some(bar) = window
        .get_webview("titlebar")
        .or_else(|| window.get_webview("next-frame"))
    {
        let maximized = window.is_maximized().unwrap_or(false);
        if bar.label() == "next-frame" {
            chrome_visuals::maximized(maximized);
        }
        let _ = bar.eval(format!(
            "window.__ymShellMax&&window.__ymShellMax({})",
            if maximized { "true" } else { "false" }
        ));
    }
}

// Both desktop builds use the same session-local name, before WebView2 opens its profile.
const WINDOW_CLASS: &str = "YangmaoOperationsWorkbench";

fn main() {
    let start_in_tray = std::env::args().any(|arg| arg == "--tray" || arg == "--minimized");
    let host_config = host_mode::detect_host_config();
    let wants_installed = host_config.is_none()
        && (!cfg!(debug_assertions) || std::env::args().any(|arg| arg == "--installed"));

    // For installed end-user updates, redirect before acquiring the single-instance lock.
    if wants_installed {
        match installed::redirect() {
            Ok(true) => return,
            Ok(false) => (),
            Err(e) => installed::message(&e),
        }
    }

    use windows::{
        core::{w, Owned},
        Win32::{
            Foundation::{GetLastError, ERROR_ALREADY_EXISTS},
            System::Threading::CreateMutexW,
            UI::WindowsAndMessaging::{
                FindWindowW, IsIconic, SetForegroundWindow, ShowWindow, SW_RESTORE, SW_SHOW,
            },
        },
    };
    let _instance = unsafe {
        let handle = CreateMutexW(None, false, w!("Local\\YangmaoOperationsWorkbench.Desktop"))
            .expect("cannot acquire the desktop instance lock");
        let existing = GetLastError() == ERROR_ALREADY_EXISTS;
        let guard = Owned::new(handle);
        if existing {
            // If launched silently with --tray (e.g. duplicate logon trigger), stay quiet.
            if !start_in_tray {
                let class = windows::core::HSTRING::from(WINDOW_CLASS);
                for _ in 0..30 {
                    if let Ok(hwnd) = FindWindowW(&class, None) {
                        let cmd = if IsIconic(hwnd).as_bool() {
                            SW_RESTORE
                        } else {
                            SW_SHOW
                        };
                        let _ = ShowWindow(hwnd, cmd);
                        let _ = SetForegroundWindow(hwnd);
                        break;
                    }
                    std::thread::sleep(std::time::Duration::from_millis(50));
                }
            }
            return;
        }
        guard
    };

    let host_supervisor = if let Some(cfg_path) = host_config.clone() {
        match host_mode::HostSupervisor::start(cfg_path) {
            Ok(sup) => Some(sup),
            Err(e) => {
                let err = std::io::Error::other(e);
                installed::message(&err);
                return;
            }
        }
    } else {
        None
    };

    let mut installed = if host_supervisor.is_none() && wants_installed {
        match installed::Host::start() {
            Ok(host) => Some(host),
            Err(e) => {
                installed::message(e.as_ref());
                return;
            }
        }
    } else {
        None
    };

    let next = ((!cfg!(debug_assertions) || cfg!(feature = "workbench-next"))
        && !std::env::args().any(|arg| arg == "--legacy"))
        || std::env::args().any(|arg| arg == "--next");
    let dev_next = cfg!(debug_assertions)
        && (std::env::args().any(|arg| arg == "--next-dev")
            || (cfg!(feature = "workbench-next")
                && !std::env::args().any(|arg| arg == "--next" || arg == "--legacy")));
    let next = next || dev_next;
    let port = if host_supervisor.is_some() {
        host_mode::HOST_PORT
    } else if let Some(host) = &installed {
        host.port
    } else if dev_next {
        std::env::var("YANGMAO_NEXT_DEV_PORT")
            .ok()
            .and_then(|s| s.parse::<u16>().ok())
            .filter(|p| *p >= 1024)
            .unwrap_or(5184)
    } else {
        host_mode::HOST_PORT
    };

    // 仅开发构建开启 WebView2 远程调试，用来排查顶栏/正文页面的真实报错。
    // 9223 是本机环回端口，release 构建不包含这个行为。
    #[cfg(debug_assertions)]
    if installed.is_none() && host_supervisor.is_none() {
        std::env::set_var(
            "WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS",
            if next {
                "--remote-debugging-port=9224"
            } else {
                "--remote-debugging-port=9223"
            },
        );
    }

    let autostart_target = if let Some(ref sup) = host_supervisor {
        tray::AutostartTarget::Host {
            config_path: sup.config_path().to_path_buf(),
        }
    } else if installed.is_some() {
        tray::AutostartTarget::Installed
    } else {
        tray::AutostartTarget::Client
    };

    let updates = installed.as_mut().and_then(|host| host.updates.take());
    let exiting = Arc::new(AtomicBool::new(false));
    let exiting_setup = Arc::clone(&exiting);
    let sup_setup = host_supervisor.clone();

    let app = tauri::Builder::default()
        .setup(move |app| {
            // 裸窗口：无原生标题栏。顶栏是独立的本地 webview，
            // 拖拽、最小化、最大化、关闭全部在受信任的本地页面里发内核窗口命令。
            let window = WindowBuilder::new(app, "main")
                .window_classname(WINDOW_CLASS)
                .title("羊毛团 · 运营工作台")
                .decorations(false)
                // 阴影模式不只是好看：tao 用它在 WM_NCCALCSIZE 里补偿无边框
                // 窗口最大化时的屏幕外溢，最大化后内容正好贴住工作区。
                // 四边缩放由我们自己的镂空热区子窗提供，不依赖 tao 的顶边命中。
                .shadow(true)
                .transparent(false)
                .visible(false)
                .inner_size(
                    if next { 1130.0 } else { 1440.0 },
                    if next { 842.0 } else { 900.0 },
                )
                .center()
                .build()?;

            if next {
                window_bounds::install(windows::Win32::Foundation::HWND(window.hwnd()?.0))?;
            }
            let initial = window.inner_size()?;
            if next {
                use windows::Win32::Graphics::Dwm::{
                    DwmSetWindowAttribute, DWMWCP_ROUND, DWMWA_WINDOW_CORNER_PREFERENCE,
                };
                let hwnd = window.hwnd()?;
                let preference = DWMWCP_ROUND;
                unsafe {
                    DwmSetWindowAttribute(
                        windows::Win32::Foundation::HWND(hwnd.0),
                        DWMWA_WINDOW_CORNER_PREFERENCE,
                        &preference as *const _ as *const std::ffi::c_void,
                        std::mem::size_of_val(&preference) as u32,
                    )
                }?;
                let frame = window.add_child(
                    WebviewBuilder::new(
                        "next-frame",
                        WebviewUrl::App(format!("next.html?port={port}").into()),
                    )
                    .on_navigation(move |url| {
                        matches!(url.scheme(), "tauri" | "about")
                            || matches!(
                                url.host_str(),
                                Some("tauri.localhost" | "devtauri.localhost")
                            )
                            || (url.scheme() == "http"
                                && url.host_str() == Some("127.0.0.1")
                                && url.port() == Some(port))
                    })
                    .on_new_window(|url, _| {
                        if matches!(url.scheme(), "https" | "http") {
                            open_in_system_browser(&url);
                        }
                        NewWindowResponse::Deny
                    }),
                    PhysicalPosition::new(0i32, 0i32),
                    initial,
                )?;
                let root_hwnd = window.hwnd()?.0 as isize;
                chrome_visuals::install(windows::Win32::Foundation::HWND(root_hwnd as _))?;
                let hover_window = window.clone();
                use tauri::Listener;
                frame.listen("ym-caption-hover", move |event| {
                    if let Ok(index @ -1..=2) = serde_json::from_str::<i32>(event.payload()) {
                        let _ =
                            hover_window.run_on_main_thread(move || chrome_visuals::hover(index));
                    }
                });
                let canvas_window = window.clone();
                let canvas_view = frame.clone();
                frame.listen("ym-frame-canvas", move |event| {
                    let Ok([r, g, b]) = serde_json::from_str::<[u8; 3]>(event.payload()) else {
                        return;
                    };
                    let color = tauri::window::Color(r, g, b, 255);
                    let _ = canvas_window.set_background_color(Some(color));
                    let _ = canvas_view.set_background_color(Some(color));
                    let _ =
                        canvas_window.run_on_main_thread(move || chrome_visuals::theme([r, g, b]));
                });
                let drag_window = window.clone();
                frame.listen("ym-maximized-drag", move |event| {
                    let Ok(offset) = serde_json::from_str::<[i32; 2]>(event.payload()) else {
                        return;
                    };
                    let w = drag_window.clone();
                    let _ = drag_window.run_on_main_thread(move || {
                        if let Ok(hwnd) = w.hwnd() {
                            window_bounds::start_maximized_drag(hwnd, offset);
                        }
                    });
                });
            } else {
                let scale = window.scale_factor().unwrap_or(1.0);
                let bar_h = ((TITLEBAR_CSS_PX as f64) * scale).round().max(1.0) as u32;

                // 正文 webview：先加载本地启动页，探活成功后自行跳 127.0.0.1:8774。
                // 导航白名单与外链处理保持原样。
                let handle = app.handle().clone();
                let content = window.add_child(
                    WebviewBuilder::new("content", WebviewUrl::App("index.html".into()))
                        .on_navigation(|url| {
                            if is_internal(url) {
                                return true;
                            }
                            if matches!(url.scheme(), "http" | "https") {
                                open_in_system_browser(url);
                            }
                            false
                        })
                        .on_new_window(move |url, _features| {
                            if is_internal(&url) {
                                if let Some(main) = handle.get_window("main") {
                                    if let Some(content) = main.get_webview("content") {
                                        let _ = content.navigate(url);
                                    }
                                }
                            } else if matches!(url.scheme(), "http" | "https") {
                                open_in_system_browser(&url);
                            }
                            NewWindowResponse::Deny
                        }),
                    PhysicalPosition::new(0i32, bar_h as i32),
                    PhysicalSize::new(initial.width, initial.height.saturating_sub(bar_h)),
                )?;
                let _ = content;

                // 顶栏 webview：纯本地页面，拖region/按钮命令不受远程 ACL 影响。
                let _titlebar = window.add_child(
                    WebviewBuilder::new("titlebar", WebviewUrl::App("titlebar.html".into())),
                    PhysicalPosition::new(0i32, 0i32),
                    PhysicalSize::new(initial.width, bar_h),
                )?;
            }

            // 顶边缩放热区：盖住整个窗口的镂空子窗，只留下顶边一条环带。
            // 左/右/底三边和四个角由阴影垫层的系统边框原生提供缩放；
            // 最大化时环带缩到零尺寸。必须在两个 webview 之后创建，
            // 天然处于最顶层；镂空区域点击穿透到下方 webview。
            if let Ok(parent) = window.hwnd() {
                let edge = resize_hittest::attach_resize_edges(parent.0 as isize);
                RESIZE_EDGE_HWND.store(edge, Ordering::Relaxed);
            }

            layout_shell(&window);
            sync_titlebar(&window);

            // 窗口缩放、贴靠、最大化、DPI 变化都会重排两个 webview 并同步图标；
            // 关闭窗口时默认最小化隐藏进系统托盘，只有托盘菜单「退出工作台」才真正退出。
            let win_evt = window.clone();
            let exiting_win = Arc::clone(&exiting_setup);
            window.on_window_event(move |event| match event {
                WindowEvent::Resized(_) | WindowEvent::ScaleFactorChanged { .. } => {
                    layout_shell(&win_evt);
                    sync_titlebar(&win_evt);
                }
                WindowEvent::CloseRequested { api, .. } => {
                    if !exiting_win.load(Ordering::Relaxed) {
                        api.prevent_close();
                        let _ = win_evt.hide();
                    }
                }
                _ => {}
            });

            tray::install_tray(
                app.handle(),
                port,
                sup_setup,
                autostart_target,
                Arc::clone(&exiting_setup),
            )?;

            if !start_in_tray {
                window.show()?;
                window.set_focus()?;
            }
            if let Some(updates) = updates {
                installed::watch_updates(updates, app.handle().clone());
            }
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("error while building yangmao ops shell");

    app.run(move |_app_handle, event| match event {
        RunEvent::ExitRequested { api, code, .. } => {
            // Keep running in system tray unless an explicit exit was requested.
            if code.is_none() && !exiting.load(Ordering::Relaxed) {
                api.prevent_exit();
            }
        }
        RunEvent::Exit => {
            exiting.store(true, Ordering::SeqCst);
            if let Some(ref sup) = host_supervisor {
                sup.shutdown();
            }
            let _ = installed.take();
        }
        _ => {}
    });
}
