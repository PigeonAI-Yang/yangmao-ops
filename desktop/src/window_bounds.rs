use std::cell::Cell;
use std::mem::size_of;
use windows::core::{Error, Result};
use windows::Win32::{
    Foundation::{HWND, LPARAM, LRESULT, POINT, RECT, WPARAM},
    Graphics::Gdi::{
        CreateRoundRectRgn, DeleteObject, GetMonitorInfoW, MonitorFromRect, SetWindowRgn,
        MONITORINFO, MONITOR_DEFAULTTONEAREST,
    },
    UI::{
        HiDpi::{GetDpiForMonitor, GetDpiForWindow, MDT_EFFECTIVE_DPI},
        Input::KeyboardAndMouse::{
            GetAsyncKeyState, GetCapture, ReleaseCapture, SetCapture, VK_LBUTTON,
        },
        Shell::{DefSubclassProc, RemoveWindowSubclass, SetWindowSubclass},
        WindowsAndMessaging::*,
    },
};

struct Bounds {
    work: RECT,
    monitor: RECT,
    min: (i32, i32),
    initial: (i32, i32),
    max: (i32, i32),
}

fn limits(dpi: u32, work: (i32, i32), logical: (i32, i32)) -> (i32, i32) {
    let px = |n: i32| (n * dpi as i32 + 48) / 96;
    (px(logical.0).min(work.0), px(logical.1).min(work.1))
}

unsafe fn bounds(hwnd: HWND, rect: &RECT) -> Option<Bounds> {
    let monitor = MonitorFromRect(rect, MONITOR_DEFAULTTONEAREST);
    let mut info = MONITORINFO {
        cbSize: size_of::<MONITORINFO>() as _,
        ..Default::default()
    };
    if !GetMonitorInfoW(monitor, &mut info).as_bool() {
        return None;
    }
    let work = info.rcWork;
    let room = (work.right - work.left, work.bottom - work.top);
    if room.0 <= 0 || room.1 <= 0 {
        return None;
    }
    let (mut dpi, mut dy) = (96, 96);
    if GetDpiForMonitor(monitor, MDT_EFFECTIVE_DPI, &mut dpi, &mut dy).is_err() {
        dpi = GetDpiForWindow(hwnd).max(96);
    }
    Some(Bounds {
        work,
        monitor: info.rcMonitor,
        min: limits(dpi, room, (1024, 600)),
        initial: limits(dpi, room, (1130, 842)),
        max: limits(dpi, room, (1440, 900)),
    })
}

unsafe fn current(hwnd: HWND) -> Option<RECT> {
    let mut rect = RECT::default();
    GetWindowRect(hwnd, &mut rect).ok().map(|_| rect)
}

// Only the capped, maximized window needs a custom move. Keep its normal
// placement in Windows so an explicit restore still returns to the same rect.
thread_local! {
    static DRAG_OFFSET: Cell<Option<(i32, i32)>> = const { Cell::new(None) };
}

pub fn start_maximized_drag(hwnd: HWND, offset: [i32; 2]) {
    unsafe {
        if !IsZoomed(hwnd).as_bool() || GetAsyncKeyState(VK_LBUTTON.0 as i32) >= 0 {
            return;
        }
        SetCapture(hwnd);
        if GetCapture() == hwnd {
            DRAG_OFFSET.set(Some((offset[0], offset[1])));
            move_maximized(hwnd, offset[0], offset[1]);
        }
    }
}

unsafe fn move_maximized(hwnd: HWND, dx: i32, dy: i32) {
    let mut cursor = POINT::default();
    if IsZoomed(hwnd).as_bool() && GetCursorPos(&mut cursor).is_ok() {
        let _ = SetWindowPos(
            hwnd,
            None,
            cursor.x - dx,
            cursor.y - dy,
            0,
            0,
            SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE,
        );
    }
}

unsafe fn maximized_drag(hwnd: HWND, msg: u32) -> bool {
    match msg {
        WM_MOUSEMOVE if GetCapture() == hwnd => {
            let Some((dx, dy)) = DRAG_OFFSET.get() else {
                return false;
            };
            move_maximized(hwnd, dx, dy);
            true
        }
        WM_LBUTTONUP | WM_CAPTURECHANGED | WM_CANCELMODE | WM_NCDESTROY
            if DRAG_OFFSET.take().is_some() =>
        {
            if GetCapture() == hwnd {
                let _ = ReleaseCapture();
            }
            false
        }
        _ => false,
    }
}

// DWM only rounds a normal window. Clip the actual HWND while maximized;
// clearing the region on restore gives the regular frame back to DWM.
thread_local! {
    static MAX_CLIP: Cell<Option<(i32, i32, i32)>> = const { Cell::new(None) };
}

unsafe fn update_corners(hwnd: HWND) {
    if IsIconic(hwnd).as_bool() {
        return;
    }
    if !IsZoomed(hwnd).as_bool() {
        if MAX_CLIP.take().is_some() {
            SetWindowRgn(hwnd, None, true);
        }
        return;
    }
    let Some(rect) = current(hwnd) else { return };
    let (w, h) = (rect.right - rect.left, rect.bottom - rect.top);
    let diameter = (24 * GetDpiForWindow(hwnd) as i32 + 48) / 96;
    let key = Some((w, h, diameter));
    if MAX_CLIP.get() == key || w <= 0 || h <= 0 {
        return;
    }
    // GDI excludes the bottom and right coordinates of its ellipse rectangle.
    let region = CreateRoundRectRgn(0, 0, w + 1, h + 1, diameter, diameter);
    if region.is_invalid() {
        return;
    }
    MAX_CLIP.set(key);
    if SetWindowRgn(hwnd, Some(region), true) == 0 {
        MAX_CLIP.set(None);
        let _ = DeleteObject(region.into());
    }
}

unsafe extern "system" fn constrain(
    hwnd: HWND,
    msg: u32,
    wp: WPARAM,
    lp: LPARAM,
    id: usize,
    _: usize,
) -> LRESULT {
    if msg == WM_ERASEBKGND
        && super::chrome_visuals::paint(hwnd, windows::Win32::Graphics::Gdi::HDC(wp.0 as _))
    {
        return LRESULT(1);
    }
    if msg == WM_DPICHANGED {
        super::chrome_visuals::dpi((wp.0 & 0xffff) as u32);
    }
    if msg == WM_DESTROY {
        super::chrome_visuals::shutdown();
    }
    if maximized_drag(hwnd, msg) {
        return LRESULT(0);
    }
    if msg == WM_NCDESTROY {
        let _ = RemoveWindowSubclass(hwnd, Some(constrain), id);
    }
    // tao expands a maximized borderless client to rcWork. Keep its taskbar
    // insets, but never let the client extend outside our proposed window.
    if msg == WM_NCCALCSIZE && wp.0 != 0 && IsZoomed(hwnd).as_bool() {
        let params = lp.0 as *mut NCCALCSIZE_PARAMS;
        let outer = (*params).rgrc[0];
        let result = DefSubclassProc(hwnd, msg, wp, lp);
        let client = &mut (*params).rgrc[0];
        client.left = client.left.max(outer.left);
        client.top = client.top.max(outer.top);
        client.right = client.right.min(outer.right);
        client.bottom = client.bottom.min(outer.bottom);
        if client.right <= client.left || client.bottom <= client.top {
            *client = outer;
        }
        return result;
    }
    // Let tao and Windows fill the native placement structure before applying the workbench limits.
    let result = DefSubclassProc(hwnd, msg, wp, lp);
    if matches!(msg, WM_SIZE | WM_DPICHANGED) {
        update_corners(hwnd);
    }
    if !matches!(
        msg,
        WM_GETMINMAXINFO | WM_WINDOWPOSCHANGING | WM_DISPLAYCHANGE | WM_SETTINGCHANGE
    ) {
        return result;
    }
    let Some(rect) = current(hwnd) else {
        return result;
    };
    match msg {
        WM_GETMINMAXINFO => {
            if let Some(b) = bounds(hwnd, &rect) {
                let m = &mut *(lp.0 as *mut MINMAXINFO);
                m.ptMinTrackSize = POINT {
                    x: b.min.0,
                    y: b.min.1,
                };
                m.ptMaxTrackSize = POINT {
                    x: b.max.0,
                    y: b.max.1,
                };
                m.ptMaxSize = m.ptMaxTrackSize;
                m.ptMaxPosition = POINT {
                    x: b.work.left - b.monitor.left + (b.work.right - b.work.left - b.max.0) / 2,
                    y: b.work.top - b.monitor.top + (b.work.bottom - b.work.top - b.max.1) / 2,
                };
            }
        }
        WM_WINDOWPOSCHANGING => {
            let p = &mut *(lp.0 as *mut WINDOWPOS);
            if p.flags.contains(SWP_NOSIZE | SWP_NOMOVE) || IsIconic(hwnd).as_bool() {
                return result;
            }
            let (x, y) = if p.flags.contains(SWP_NOMOVE) {
                (rect.left, rect.top)
            } else {
                (p.x, p.y)
            };
            // Minimized windows have a reserved placement; never clamp it back onto the desktop.
            if x == -32000 && y == -32000 {
                return result;
            }
            let (w, h) = if p.flags.contains(SWP_NOSIZE) {
                (rect.right - rect.left, rect.bottom - rect.top)
            } else {
                (p.cx, p.cy)
            };
            if let Some(b) = bounds(
                hwnd,
                &RECT {
                    left: x,
                    top: y,
                    right: x + w,
                    bottom: y + h,
                },
            ) {
                let (cw, ch) = (w.clamp(b.min.0, b.max.0), h.clamp(b.min.1, b.max.1));
                let (cx, cy) = (
                    x.clamp(b.work.left, b.work.right - cw),
                    y.clamp(b.work.top, b.work.bottom - ch),
                );
                if (cw, ch) != (w, h) {
                    p.flags &= !SWP_NOSIZE;
                    p.cx = cw;
                    p.cy = ch;
                }
                if (cx, cy) != (x, y) {
                    p.flags &= !SWP_NOMOVE;
                    p.x = cx;
                    p.y = cy;
                }
            }
        }
        WM_DISPLAYCHANGE | WM_SETTINGCHANGE if !IsIconic(hwnd).as_bool() => {
            if let Some(b) = bounds(hwnd, &rect) {
                let w = (rect.right - rect.left).clamp(b.min.0, b.max.0);
                let h = (rect.bottom - rect.top).clamp(b.min.1, b.max.1);
                let (x, y) = (
                    rect.left.clamp(b.work.left, b.work.right - w),
                    rect.top.clamp(b.work.top, b.work.bottom - h),
                );
                if (x, y, x + w, y + h) != (rect.left, rect.top, rect.right, rect.bottom) {
                    let _ = SetWindowPos(hwnd, None, x, y, w, h, SWP_NOACTIVATE | SWP_NOZORDER);
                }
            }
        }
        _ => {}
    }
    result
}

pub fn install(hwnd: HWND) -> Result<()> {
    unsafe {
        let rect = current(hwnd).ok_or_else(Error::from_win32)?;
        let b = bounds(hwnd, &rect).ok_or_else(Error::from_win32)?;
        SetWindowSubclass(hwnd, Some(constrain), 1, 0).ok()?;
        let style = WINDOW_STYLE(GetWindowLongW(hwnd, GWL_STYLE) as u32);
        let style = (style & !(WS_CAPTION | WS_SYSMENU)) | WS_CLIPCHILDREN;
        SetWindowLongW(hwnd, GWL_STYLE, style.0 as i32);
        let (w, h) = b.initial;
        SetWindowPos(
            hwnd,
            None,
            b.work.left + (b.work.right - b.work.left - w) / 2,
            b.work.top + (b.work.bottom - b.work.top - h) / 2,
            w,
            h,
            SWP_NOACTIVATE | SWP_NOZORDER | SWP_FRAMECHANGED,
        )
    }
}

#[cfg(test)]
mod tests {
    use super::limits;

    #[test]
    fn smaller_work_area_takes_precedence_at_current_dpi() {
        assert_eq!(limits(144, (1280, 800), (1024, 600)), (1280, 800));
        assert_eq!(limits(144, (1920, 1000), (1130, 842)), (1695, 1000));
        assert_eq!(limits(120, (2560, 1392), (1440, 900)), (1800, 1125));
    }
}
