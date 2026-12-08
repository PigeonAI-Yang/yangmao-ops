"""Opt-in real drag regression used by workbench_next_window.py --resize."""
import ctypes as C
import threading
import time
from pathlib import Path
from tempfile import gettempdir

import win32api as api
import win32con as con
import win32gui as gui


def check_drag_frames(hwnd, theme):
    import mss
    import numpy as np
    from PIL import Image

    work = api.GetMonitorInfo(api.MonitorFromWindow(hwnd, con.MONITOR_DEFAULTTONEAREST))["Work"]
    x, y = work[0] + 30, work[1] + 45
    scale = C.windll.user32.GetDpiForWindow(hwnd) / 96
    px = lambda value: round(value * scale)
    small, large = px(1030), min(px(1410), work[2] - x - 30)
    height = min(px(660), work[3] - y - 30)
    assert large - small > px(100), "display too narrow to exercise live resize"
    flags = con.SWP_NOACTIVATE | con.SWP_NOZORDER
    original = gui.GetWindowRect(hwnd)
    brush = gui.CreateSolidBrush(api.RGB(0, 255, 0))
    wc = gui.WNDCLASS()
    wc.hInstance = api.GetModuleHandle(None)
    wc.lpszClassName = "YmWorkbenchResizeMatte" + str(hwnd) + theme
    wc.hbrBackground = brush
    wc.lpfnWndProc = gui.DefWindowProc
    gui.RegisterClass(wc)
    matte = gui.CreateWindowEx(con.WS_EX_TOOLWINDOW | con.WS_EX_NOACTIVATE, wc.lpszClassName, "",
                               con.WS_POPUP, x-15, y-15, large+30, height+30, 0, 0, wc.hInstance, None)
    try:
        gui.SetWindowPos(hwnd, con.HWND_TOP, x, y, small, height, con.SWP_NOACTIVATE)
        gui.SetWindowPos(matte, hwnd, x-15, y-15, large+30, height+30, con.SWP_NOACTIVATE | con.SWP_SHOWWINDOW)
        gui.UpdateWindow(matte)
        with mss.mss() as screen:
            def grab():
                gui.PumpWaitingMessages()
                return np.asarray(screen.grab(dict(left=x-12, top=y-12, width=large+24, height=height+24)))[:, :, :3]

            def measure(image):
                # Locate the desktop/window boundary in this exact screen frame:
                # a later GetWindowRect sample can be a whole mouse move ahead.
                def occupied(p):
                    return p[:, 1].astype(int) - np.maximum(p[:, 0], p[:, 2]).astype(int) < 30
                xs = np.flatnonzero(occupied(image[height//2]))
                l, r = int(xs[0]), int(xs[-1])+1
                ys = np.flatnonzero(occupied(image[:, (l+r)//2]))
                t, b = int(ys[0]), int(ys[-1])+1
                patches = [image[t:t+16,l:l+16], image[t:t+16,r-16:r], image[b-16:b,l:l+16],
                           image[b-16:b,r-16:r], image[b-85:b-70,r-100:r-3]]
                glyphs = []
                for offset in (100, 60, 20):
                    cx, cy = r-px(offset), t+px(19)
                    roi = image[cy-px(11):cy+px(11)+1, cx-px(18):cx+px(18)]
                    ink = roi.min(axis=2)>154 if theme=="dark" else roi.max(axis=2)<125
                    cols = np.flatnonzero(ink.any(axis=0))
                    glyphs.append(None if not len(cols) else (int(cols[0])+int(cols[-1]))/2)
                return l,t,r,patches,glyphs

            for edge in ("left", "right"):
                gui.SetWindowPos(hwnd, 0, x if edge=="right" else x+large-small, y, small, height, flags)
                time.sleep(.3)
                still = grab()
                l,t,r,refs,marks = measure(still)
                assert abs(r-l-small)<px(22) and None not in marks, (l,r,small,marks)
                masks = []
                for i, ref in enumerate(refs):
                    pigment = ref[ref.shape[0]//2, ref.shape[1]//2].astype(int)
                    mask = np.abs(ref.astype(int)-pigment).max(axis=2)<3
                    if i<4:
                        mask[[0,-1],:] = False
                        mask[:,[0,-1]] = False
                    masks.append(mask)
                divider = np.array([61,61,61] if theme=="dark" else [231,219,217])
                band = still[t+px(36):t+px(41)+1,r-px(160):r-px(145)]
                dy = px(36)+int(np.abs(band.astype(int)-divider).mean(axis=(1,2)).argmin())
                line_ref = still[t+dy,r-px(155)].astype(int)
                assert np.abs(line_ref-divider).max()<=10, (dy,line_ref)
                left,top,right,bottom = gui.GetWindowRect(hwnd)
                start = (right-2 if edge=="right" else left+1, (top+bottom)//2)
                assert gui.GetAncestor(gui.WindowFromPoint(start), 2)==hwnd, "test edge covered"
                old = api.GetCursorPos()
                def drag():
                    api.SetCursorPos(start)
                    api.mouse_event(con.MOUSEEVENTF_LEFTDOWN,0,0)
                    try:
                        for _ in range(3):
                            for forward in (True,False):
                                for step in range(1,37):
                                    d = round((large-small)*(step if forward else 36-step)/36)
                                    api.SetCursorPos((start[0]+(d if edge=="right" else -d),start[1]))
                                    time.sleep(.012)
                    finally:
                        api.mouse_event(con.MOUSEEVENTF_LEFTUP,0,0)
                        time.sleep(.3)
                        if api.GetCursorPos()==start: api.SetCursorPos(old)
                worker = threading.Thread(target=drag)
                widths, frames, failures, max_drift = set(),0,0,0
                worker.start()
                try:
                    while worker.is_alive():
                        shot = grab()
                        l,t,r,tiles,points = measure(shot)
                        widths.add(r-l)
                        frames += 1
                        corner_bad = any(np.count_nonzero((np.abs(a.astype(int)-b.astype(int)).max(axis=2)>12)&m)>=4
                                         for a,b,m in zip(tiles,refs,masks))
                        diff = np.abs(shot[t+dy,l+px(185):r-2].astype(int)-line_ref).max(axis=1)
                        drift = float("inf") if None in points else max(abs(a-b) for a,b in zip(points,marks))
                        max_drift = max(drift,max_drift)
                        # A fourth native glyph can flash without moving the three expected glyphs.
                        strip = shot[t+px(8):t+px(31),r-px(120):r-2]
                        ink = strip.min(axis=2)>154 if theme=="dark" else strip.max(axis=2)<125
                        for center in (20,60,100):
                            ink[:,px(center-9):px(center+9)] = False
                        if corner_bad or ink.any() or (diff>10).sum()>2 or drift>1:
                            if failures==0:
                                Image.fromarray(shot[:,:,::-1]).save(Path(gettempdir())/f"ym-drag-{theme}-{edge}.png")
                            failures+=1
                finally:
                    worker.join()
                print(f"{theme} {edge}: {frames} frames, widths {min(widths)}..{max(widths)}, "
                      f"{failures} bad frames, max glyph drift {max_drift}px",flush=True)
                assert max(widths)-min(widths) >= .9*(large-small) and len(widths)>=12
                assert frames>=20 and not failures, (theme,edge,failures)
    finally:
        gui.DestroyWindow(matte)
        gui.UnregisterClass(wc.lpszClassName, wc.hInstance)
        l,t,r,b = original
        gui.SetWindowPos(hwnd,0,l,t,r-l,b-t,flags)
