//! Window-relative visuals: Windows positions the chrome on the same frame as
//! the client bounds. WebView2 still owns accessible input and window commands.
use std::cell::RefCell;
use windows::{
    core::{Interface, Result},
    System::{DispatcherQueue, DispatcherQueueController},
    Win32::{
        Foundation::HWND,
        System::WinRT::{
            Composition::ICompositorDesktopInterop, CreateDispatcherQueueController,
            DispatcherQueueOptions, DQTAT_COM_STA, DQTYPE_THREAD_CURRENT,
        },
        UI::HiDpi::GetDpiForWindow,
    },
    UI::{
        Color,
        Composition::{
            CompositionColorBrush, Compositor, ContainerVisual, Desktop::DesktopWindowTarget,
            InsetClip, SpriteVisual,
        },
    },
};
use windows_numerics::{Vector2 as V2, Vector3 as V3};

fn color(rgb: u32) -> Color {
    Color {
        A: 255,
        R: (rgb >> 16) as u8,
        G: (rgb >> 8) as u8,
        B: rgb as u8,
    }
}
struct Chrome {
    compositor: Compositor,
    queue: Option<DispatcherQueueController>,
    targets: [DesktopWindowTarget; 2],
    canvas: CompositionColorBrush,
    bar: CompositionColorBrush,
    line: CompositionColorBrush,
    ink: CompositionColorBrush,
    close_ink: CompositionColorBrush,
    hot: CompositionColorBrush,
    feedback: SpriteVisual,
    restore: ContainerVisual,
    maximize: ContainerVisual,
    caps: ContainerVisual,
    backdrop: SpriteVisual,
    divider: SpriteVisual,
    inset: InsetClip,
    scale: f32,
    base: u32,
    dark: bool,
    hover: i32,
}
thread_local! { static CHROME:RefCell<Option<Chrome>>=const{RefCell::new(None)}; }

impl Chrome {
    fn create(hwnd: HWND) -> Result<Self> {
        let queue = if DispatcherQueue::GetForCurrentThread().is_ok() {
            None
        } else {
            Some(unsafe {
                CreateDispatcherQueueController(DispatcherQueueOptions {
                    dwSize: std::mem::size_of::<DispatcherQueueOptions>() as _,
                    threadType: DQTYPE_THREAD_CURRENT,
                    apartmentType: DQTAT_COM_STA,
                })?
            })
        };
        let c = Compositor::new()?;
        let interop: ICompositorDesktopInterop = c.cast()?;
        let behind = unsafe { interop.CreateDesktopWindowTarget(hwnd, false)? };
        let above = unsafe { interop.CreateDesktopWindowTarget(hwnd, true)? };
        let brush = |rgb| c.CreateColorBrushWithColor(color(rgb));
        let canvas = brush(0xf1f1f8)?;
        let bar = brush(0xf1f1f6)?;
        let line = brush(0xd9dbe7)?;
        let ink = brush(0x282930)?;
        let close_ink = brush(0x282930)?;
        let hot = brush(0xdedee3)?;
        let root = |t: &DesktopWindowTarget| -> Result<ContainerVisual> {
            let v = c.CreateContainerVisual()?;
            v.SetRelativeSizeAdjustment(V2::new(1., 1.))?;
            t.SetRoot(&v)?;
            Ok(v)
        };
        let bg = root(&behind)?;
        let fg = root(&above)?;
        let scale = 1.;
        let rect = |parent: &ContainerVisual,
                    brush: &CompositionColorBrush,
                    x: f32,
                    y: f32,
                    w: f32,
                    h: f32|
         -> Result<SpriteVisual> {
            let r = c.CreateSpriteVisual()?;
            r.SetBrush(brush)?;
            r.SetOffset(V3::new(x * scale, y * scale, 0.))?;
            r.SetSize(V2::new(w * scale, h * scale))?;
            parent.Children()?.InsertAtTop(&r)?;
            Ok(r)
        };
        rect(&bg, &canvas, 0., 0., 0., 0.)?.SetRelativeSizeAdjustment(V2::new(1., 1.))?;
        let backdrop = rect(&bg, &bar, 0., 0., 0., 39.)?;
        backdrop.SetRelativeSizeAdjustment(V2::new(1., 0.))?;
        // Clip only the left end: the business pane retains its curved junction
        // with the navigation rail. The other end follows the compositor width.
        let divider = rect(&fg, &line, 0., 38., 0., 1.)?;
        divider.SetRelativeSizeAdjustment(V2::new(1., 0.))?;
        let inset = c.CreateInsetClipWithInsets(181., 0., 0., 0.)?;
        divider.SetClip(&inset)?;
        let caps = c.CreateContainerVisual()?;
        caps.SetSize(V2::new(120. * scale, 39. * scale))?;
        caps.SetRelativeOffsetAdjustment(V3::new(1., 0., 0.))?;
        caps.SetOffset(V3::new(-120., 0., 0.))?;
        fg.Children()?.InsertAtTop(&caps)?;
        rect(&caps, &bar, 0., 0., 120., 38.)?;
        let feedback = rect(&caps, &hot, 0., 0., 40., 38.)?;
        feedback.SetOpacity(0.)?;
        rect(&caps, &ink, 15., 19., 10., 1.)?;
        let group = || -> Result<ContainerVisual> {
            let g = c.CreateContainerVisual()?;
            caps.Children()?.InsertAtTop(&g)?;
            Ok(g)
        };
        let outline = |g: &ContainerVisual, x: f32, y: f32, w: f32| -> Result<()> {
            for (dx, dy, width, height) in [
                (0., 0., w, 1.),
                (0., w - 1., w, 1.),
                (0., 1., 1., w - 2.),
                (w - 1., 1., 1., w - 2.),
            ] {
                rect(g, &ink, x + dx, y + dy, width, height)?;
            }
            Ok(())
        };
        let maximize = group()?;
        outline(&maximize, 55., 14., 10.)?;
        let restore = group()?;
        outline(&restore, 55., 16., 8.)?;
        rect(&restore, &ink, 57., 14., 8., 1.)?;
        rect(&restore, &ink, 64., 14., 1., 8.)?;
        restore.SetOpacity(0.)?;
        for angle in [-45., 45.] {
            let s = rect(&caps, &close_ink, 94., 19., 12., 1.)?;
            s.SetCenterPoint(V3::new(6. * scale, 0.5 * scale, 0.))?;
            s.SetRotationAngleInDegrees(angle)?;
        }
        let mut chrome = Self {
            compositor: c,
            queue,
            targets: [behind, above],
            canvas,
            bar,
            line,
            ink,
            close_ink,
            hot,
            feedback,
            restore,
            maximize,
            caps,
            backdrop,
            divider,
            inset,
            scale,
            base: 0xf1f1f8,
            dark: false,
            hover: -1,
        };
        chrome.dpi(unsafe { GetDpiForWindow(hwnd) })?;
        Ok(chrome)
    }
    fn dpi(&mut self, dpi: u32) -> Result<()> {
        let s = dpi as f32 / 96.;
        self.scale = s;
        self.caps.SetScale(V3::new(s, s, 1.))?;
        self.caps.SetOffset(V3::new(-120. * s, 0., 0.))?;
        self.backdrop.SetSize(V2::new(0., 39. * s))?;
        self.divider.SetSize(V2::new(0., s))?;
        self.divider.SetOffset(V3::new(0., 38. * s, 0.))?;
        self.inset.SetLeftInset(181. * s)
    }
    fn feedback(&self) -> Result<()> {
        self.feedback
            .SetOpacity(if self.hover >= 0 { 1. } else { 0. })?;
        self.feedback
            .SetOffset(V3::new(self.hover.max(0) as f32 * 40., 0., 0.))?;
        self.hot.SetColor(color(if self.hover == 2 {
            0xc42b38
        } else if self.dark {
            0x3a3a3a
        } else {
            0xdedee3
        }))?;
        self.close_ink.SetColor(color(if self.hover == 2 {
            0xffffff
        } else if self.dark {
            0xeeeeee
        } else {
            0x282930
        }))
    }
}
pub fn install(hwnd: HWND) -> Result<()> {
    let c = Chrome::create(hwnd)?;
    CHROME.with(|s| s.replace(Some(c)));
    Ok(())
}
pub fn theme(rgb: [u8; 3]) {
    CHROME.with_borrow_mut(|s| {
        if let Some(c) = s {
            c.base = u32::from_be_bytes([0, rgb[0], rgb[1], rgb[2]]);
            c.dark = rgb[0] < 128;
            let _ = c.canvas.SetColor(Color {
                A: 255,
                R: rgb[0],
                G: rgb[1],
                B: rgb[2],
            });
            let _ = c
                .bar
                .SetColor(color(if c.dark { 0x242424 } else { 0xf1f1f6 }));
            let _ = c
                .line
                .SetColor(color(if c.dark { 0x3d3d3d } else { 0xd9dbe7 }));
            let _ = c
                .ink
                .SetColor(color(if c.dark { 0xeeeeee } else { 0x282930 }));
            let _ = c.feedback();
        }
    });
}
pub fn dpi(value: u32) {
    CHROME.with_borrow_mut(|s| {
        if let Some(c) = s {
            let _ = c.dpi(value);
        }
    });
}
pub fn hover(index: i32) {
    CHROME.with_borrow_mut(|s| {
        if let Some(c) = s {
            c.hover = index;
            let _ = c.feedback();
        }
    });
}
pub fn maximized(max: bool) {
    CHROME.with_borrow(|s| {
        if let Some(c) = s {
            let _ = c.restore.SetOpacity(if max { 1. } else { 0. });
            let _ = c.maximize.SetOpacity(if max { 0. } else { 1. });
        }
    });
}

// Detach the visuals while the HWND and its UI thread are still alive.
pub fn shutdown() {
    if let Some(mut c) = CHROME.with(|state| state.take()) {
        let queue = c.queue.take();
        for t in &c.targets {
            let _ = t.SetRoot(None);
            let _ = t.Close();
        }
        let _ = c.compositor.Close();
        drop(c);
        if let Some(q) = queue {
            let _ = q.ShutdownQueueAsync();
        }
    }
}

// Windows can expose the HWND backing bitmap before either composition target
// is visible in the newly acquired strip. Paint that bitmap with the same chrome.
pub unsafe fn paint(hwnd: HWND, dc: windows::Win32::Graphics::Gdi::HDC) -> bool {
    use windows::Win32::{
        Foundation::{COLORREF, RECT},
        Graphics::Gdi::{CreateSolidBrush, DeleteObject, FillRect, SetPixelV},
        UI::WindowsAndMessaging::{GetClientRect, IsZoomed},
    };
    CHROME.with_borrow(|state| {
        let Some(c) = state else { return false };
        let mut r = RECT::default();
        if GetClientRect(hwnd, &mut r).is_err() {
            return false;
        }
        let convert = |rgb: u32| COLORREF(((rgb & 255) << 16) | (rgb & 0xff00) | (rgb >> 16));
        let (bar, line, ink) = if c.dark {
            (0x242424, 0x3d3d3d, 0xeeeeee)
        } else {
            (0xf1f1f6, 0xd9dbe7, 0x282930)
        };
        let px = |d: f32| (d * c.scale).round() as i32;
        let fill = |l, t, right, bottom, rgb| {
            let b = CreateSolidBrush(convert(rgb));
            FillRect(
                dc,
                &RECT {
                    left: l,
                    top: t,
                    right,
                    bottom,
                },
                b,
            );
            let _ = DeleteObject(b.into());
        };
        fill(0, 0, r.right, r.bottom, c.base);
        fill(0, 0, r.right, px(39.), bar);
        fill(px(181.), px(38.), r.right, px(39.), line);
        let bx = r.right - px(120.);
        let cap = |x: f32, y: f32, w: f32, h: f32| {
            fill(bx + px(x), px(y), bx + px(x + w), px(y + h), ink)
        };
        cap(15., 19., 10., 1.);
        let outline = |x: f32, y: f32, w: f32| {
            cap(x, y, w, 1.);
            cap(x, y + w - 1., w, 1.);
            cap(x, y + 1., 1., w - 2.);
            cap(x + w - 1., y + 1., 1., w - 2.);
        };
        if IsZoomed(hwnd).as_bool() {
            outline(55., 16., 8.);
            cap(57., 14., 8., 1.);
            cap(64., 14., 1., 8.);
        } else {
            outline(55., 14., 10.);
        }
        for j in 0..px(9.) {
            for thickness in 0..px(1.).max(1) {
                let _ = SetPixelV(dc, bx + px(96.) + j, px(15.) + j + thickness, convert(ink));
                let _ = SetPixelV(dc, bx + px(96.) + j, px(23.) - j + thickness, convert(ink));
            }
        }
        true
    })
}
