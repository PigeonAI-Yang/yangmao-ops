"""Inspect the test shell's own HWNDs. Only drag when the foreground title bar belongs to this test."""
import ctypes as C
import sys
from urllib.parse import urlsplit
from workbench_next_writer import isolated_api
import os, socket, subprocess, tempfile, time
from pathlib import Path
from urllib.request import urlopen
import win32api as api, win32con as con, win32gui as gui, win32process
from ctypes import wintypes
from PIL import ImageGrab,Image,ImageChops
from playwright.sync_api import sync_playwright,expect

ROOT=Path(__file__).resolve().parents[1]
def main(test_origin=None):
    C.windll.user32.SetProcessDpiAwarenessContext(C.c_void_p(-4))
    with socket.socket() as sock:
        sock.bind(("127.0.0.1",9224))
    with tempfile.TemporaryDirectory(prefix="ym-window-",ignore_cleanup_errors=True) as folder:
        env={**os.environ,"WEBVIEW2_USER_DATA_FOLDER":folder}
        if test_origin:env["YANGMAO_NEXT_DEV_PORT"]=str(urlsplit(test_origin).port)
        proc=subprocess.Popen([ROOT/"desktop/target-next/debug/yangmao-ops-shell.exe"],env=env,creationflags=subprocess.CREATE_NO_WINDOW)
        backdrop=None
        try:
            for _ in range(100):
                try:
                    with urlopen("http://127.0.0.1:9224/json/version",timeout=.4):break
                except OSError:time.sleep(.12)
            with sync_playwright() as pw:
                browser=pw.chromium.connect_over_cdp("http://127.0.0.1:9224")
                pages=browser.contexts[0].pages
                p=next(page for page in pages if "next.html" in page.url);p.set_default_timeout(10000)
                frame=p.frame_locator("#app")
                expect(frame.get_by_role("navigation",name="主导航")).to_be_visible()
                print("frame",p.url,p.locator("#app").get_attribute("src"),flush=True)
                if test_origin:
                    assert p.locator("#app").get_attribute("src")==test_origin+"/"
                    frame.get_by_label("业务日").select_option("2026-12-02")
                    frame.get_by_role("link",name="台账",exact=True).click()
                    expect(frame.locator("main table")).to_be_visible()
                    f=next(f for f in p.frames if f.url.startswith(test_origin))
                    assert f.locator(".logo img").evaluate("el=>el.complete&&el.naturalWidth>0")
                    assert f.evaluate('document.styleSheets.length>0 && document.documentElement.dataset.desktop==="true"')
                    print("static assets served by Rust in Tauri:",f.locator('script[type=module]').get_attribute("src"),f.locator('link[rel=stylesheet]').get_attribute("href"),flush=True)
                windows=[]
                gui.EnumWindows(lambda w,_:windows.append(w) if win32process.GetWindowThreadProcessId(w)[1]==proc.pid and gui.IsWindowVisible(w) else None,None)
                hwnd=next(w for w in windows if "运营工作台" in gui.GetWindowText(w))
                work=api.GetMonitorInfo(api.MonitorFromWindow(hwnd,con.MONITOR_DEFAULTTONEAREST))["Work"]
                dpi=C.windll.user32.GetDpiForWindow(hwnd)
                def bounds(w,h):
                    return min((w*dpi+48)//96,work[2]-work[0]),min((h*dpi+48)//96,work[3]-work[1])
                def size():
                    l,t,r,b=gui.GetWindowRect(hwnd)
                    assert l>=work[0] and t>=work[1] and r<=work[2] and b<=work[3],(work,(l,t,r,b))
                    return r-l,b-t
                assert size()==bounds(1130,842),(size(),dpi,work)
                for request,expected in [((80,90),(1024,600)),((9000,9000),(1440,900))]:
                    gui.SetWindowPos(hwnd,0,work[0]-10,work[1]-18,*request,con.SWP_NOACTIVATE|con.SWP_NOZORDER)
                    assert size()==bounds(*expected),(request,size(),bounds(*expected))
                print("native default/min/max",bounds(1130,842),bounds(1024,600),bounds(1440,900),"work area",work,flush=True)
                frame.locator(".rail").evaluate("rail=>window.__navigationRail=rail")
                for theme in ("dark","light"):
                    if frame.locator("html").get_attribute("data-theme")!=theme:
                        frame.get_by_role("button",name="切换主题").click()
                    if "--resize" in sys.argv:
                        from workbench_next_drag_frames import check_drag_frames
                        expect(p.locator("html")).to_have_attribute("data-theme",theme)
                        assert frame.locator("header.top").bounding_box()["height"]==39
                        check_drag_frames(hwnd,theme)
                    for label,view in [("社媒总览","social"),("写稿","write"),("设置","settings"),("今天","today")]:
                        frame.locator(".rail").get_by_role("link",name=label,exact=True).click()
                        expect(frame.locator("main .view")).to_have_attribute("data-view",view)
                        assert frame.locator(".rail").evaluate("rail=>window.__navigationRail===rail")
                        assert frame.locator("html").get_attribute("data-theme")==theme
                frame.locator("html").evaluate("()=>history.back()")
                expect(frame.locator("main .view")).to_have_attribute("data-view","settings")
                frame.locator("html").evaluate("()=>history.forward()")
                expect(frame.locator("main .view")).to_have_attribute("data-view","today")
                print("eight sidebar switches and back/forward kept the same document and rail",flush=True)
                x,y=gui.GetWindowRect(hwnd)[:2];x=max(40,x);y=max(40,y)
                gui.SetWindowPos(hwnd,0,x,y,820,600,con.SWP_NOZORDER|con.SWP_NOACTIVATE)
                time.sleep(.3)
                rect=wintypes.RECT()
                assert C.windll.dwmapi.DwmGetWindowAttribute(hwnd,9,C.byref(rect),C.sizeof(rect))==0
                l,t,r,b=rect.left,rect.top,rect.right,rect.bottom
                assert 0<l<r<=api.GetSystemMetrics(0) and 0<t<b<=api.GetSystemMetrics(1),(l,t,r,b)
                cname="YmCornerBacking"+str(proc.pid);color=[0x0077ff]
                def paint(w,msg,wp,lp):
                    if msg==con.WM_PAINT:
                        dc,ps=gui.BeginPaint(w);brush=gui.CreateSolidBrush(color[0]);gui.FillRect(dc,gui.GetClientRect(w),brush);gui.DeleteObject(brush);gui.EndPaint(w,ps);return 0
                    return gui.DefWindowProc(w,msg,wp,lp)
                wc=gui.WNDCLASS();wc.hInstance=api.GetModuleHandle(None);wc.lpszClassName=cname;wc.lpfnWndProc=paint;gui.RegisterClass(wc)
                backdrop=gui.CreateWindowEx(con.WS_EX_NOACTIVATE|con.WS_EX_TOOLWINDOW,cname,"",con.WS_POPUP,l-16,t-16,r-l+32,b-t+32,0,0,wc.hInstance,None)
                gui.SetWindowPos(backdrop,hwnd,l-16,t-16,r-l+32,b-t+32,con.SWP_NOACTIVATE|con.SWP_SHOWWINDOW)
                def corners(c,box):
                    l,t,r,b=box
                    color[0]=c;gui.InvalidateRect(backdrop,None,True);gui.UpdateWindow(backdrop);gui.PumpWaitingMessages();time.sleep(.15)
                    return [ImageGrab.grab(bbox=(u,v,u+14,v+14)).convert("RGB") for u,v in [(l,t),(r-14,t),(l,b-14),(r-14,b-14)]]
                a=corners(0x0077ff,(l,t,r,b));z=corners(0xff7700,(l,t,r,b))
                diff=[sum(max(rgb)>50 for rgb in ImageChops.difference(m,n).get_flattened_data()) for m,n in zip(a,z)]
                print("composited corner pixels revealing changed backing TL/TR/BL/BR",diff,flush=True)
                tile=Image.new("RGB",(56,14))
                for i,img in enumerate(a):tile.paste(img,(14*i,0))
                tile.resize((448,112),Image.Resampling.NEAREST).save(Path(tempfile.gettempdir())/"yangmao-next-hwnd-corners.png")
                # The transparent child handles the top; side/bottom hit tests belong to the main window.
                rect=gui.GetWindowRect(hwnd);a1,b1,a2,b2=rect;hits=[]
                for px,py in [(a1+1,(b1+b2)//2),(a2-2,(b1+b2)//2),((a1+a2)//2,b2-2),((a1+a2)//2,b1+2)]:
                    target=gui.WindowFromPoint((px,py));pid=win32process.GetWindowThreadProcessId(target)[1]
                    assert pid==proc.pid,("test edge is covered",px,py)
                    hits.append(gui.SendMessage(target,con.WM_NCHITTEST,0,api.MAKELONG(px,py)))
                print("edge hit tests left/right/bottom/top",hits,flush=True)
                # Address the shell's own native move/resize loop, never the foreground input device.
                def nudge(vk):
                    for key in [vk,vk,con.VK_RETURN]:
                        time.sleep(.09)
                        gui.PostMessage(hwnd,con.WM_KEYDOWN,key,1);gui.PostMessage(hwnd,con.WM_KEYUP,key,1)
                scale=dpi/96
                def title_gesture(delta=(0,0),clicks=1):
                    time.sleep(C.windll.user32.GetDoubleClickTime()/1000+.05)
                    drag=p.locator("#drag").bounding_box()
                    origin=gui.ClientToScreen(hwnd,(0,0))
                    pt=(origin[0]+round((drag["x"]+18)*scale),origin[1]+round((drag["y"]+18)*scale))
                    saved=api.GetCursorPos()
                    last=pt
                    try:
                        for _ in range(clicks):
                            assert gui.GetAncestor(gui.WindowFromPoint(pt),2)==hwnd,("test title bar covered",pt)
                            api.SetCursorPos(pt);api.mouse_event(con.MOUSEEVENTF_LEFTDOWN,0,0)
                            try:
                                time.sleep(.06)
                                if delta!=(0,0):
                                    for n in (1,2,3,4):
                                        last=(pt[0]+delta[0]*n//4,pt[1]+delta[1]*n//4)
                                        api.SetCursorPos(last);time.sleep(.05)
                            finally:
                                api.mouse_event(con.MOUSEEVENTF_LEFTUP,0,0)
                            time.sleep(.06)
                    finally:
                        if api.GetCursorPos()==last:api.SetCursorPos(saved)
                    time.sleep(.12)
                before=gui.GetWindowRect(hwnd)
                title_gesture((24,24))
                moved=gui.GetWindowRect(hwnd)
                print("title drag displacement",moved[0]-before[0],moved[1]-before[1],flush=True)
                gui.PostMessage(hwnd,con.WM_SYSCOMMAND,con.SC_SIZE+2,0);nudge(con.VK_RIGHT);time.sleep(.15)
                sized=gui.GetWindowRect(hwnd)
                print("right edge native resize width delta",(sized[2]-sized[0])-(moved[2]-moved[0]),flush=True)
                def check_content_geometry():
                    l,t,r,b=gui.GetWindowRect(hwnd)
                    x,y=gui.ClientToScreen(hwnd,(0,0))
                    _,_,cw,ch=gui.GetClientRect(hwnd)
                    assert l<=x<x+cw<=r and t<=y<y+ch<=b,("client outside window",(l,t,r,b),(x,y,cw,ch))
                    p.wait_for_function("([w,h])=>Math.abs(innerWidth*devicePixelRatio-w)<=1 && Math.abs(innerHeight*devicePixelRatio-h)<=1",arg=[cw,ch],timeout=3500)
                    viewport=frame.locator("html").evaluate("el=>[innerWidth*devicePixelRatio,innerHeight*devicePixelRatio]")
                    assert abs(viewport[0]-cw)<=1 and abs(viewport[1]-ch)<=1,(viewport,cw,ch)
                    for loc in (p.locator("#max"),frame.locator(".logo")):
                        bb=loc.bounding_box();px=x+round((bb["x"]+bb["width"]/2)*scale);py=y+round((bb["y"]+bb["height"]/2)*scale)
                        assert l<=px<r and t<=py<b and gui.GetAncestor(gui.WindowFromPoint((px,py)),2)==hwnd,("control clipped",px,py)
                    return cw,ch
                def check_shell_corners(state):
                    visible=wintypes.RECT()
                    assert C.windll.dwmapi.DwmGetWindowAttribute(hwnd,9,C.byref(visible),C.sizeof(visible))==0
                    box=l,t,r,b=(visible.left,visible.top,visible.right,visible.bottom)
                    gui.SetWindowPos(backdrop,hwnd,l-16,t-16,r-l+32,b-t+32,con.SWP_NOACTIVATE|con.SWP_SHOWWINDOW)
                    under=corners(0x0077ff,box)
                    over=corners(0xff7700,box)
                    counts=[sum(max(rgb)>50 for rgb in ImageChops.difference(a,b).get_flattened_data()) for a,b in zip(under,over)]
                    print(state,"corner pixels revealing backing TL/TR/BL/BR",counts,flush=True)
                    assert all(0<n<170 for n in counts),(state,counts)
                original=gui.GetWindowRect(hwnd)
                for cycle in range(3):
                    if cycle==1:title_gesture(clicks=2)
                    else:p.locator("#max").click()
                    expect(p.locator("#max")).to_have_attribute("aria-label","还原")
                    assert size()==bounds(1440,900)
                    maximized_client=check_content_geometry()
                    if cycle==0:
                        check_shell_corners("maximized")
                        expanded=gui.GetWindowRect(hwnd)
                        title_gesture()
                        assert C.windll.user32.IsZoomed(hwnd) and gui.GetWindowRect(hwnd)==expanded,("click restored",expanded,gui.GetWindowRect(hwnd))
                        dx=min(24,work[2]-expanded[2]) or -min(24,expanded[0]-work[0])
                        dy=min(24,work[3]-expanded[3]) or -min(24,expanded[1]-work[1])
                        title_gesture((dx,dy) if dx or dy else (24,24))
                        expected=tuple(v+(dx,dy)[i%2] for i,v in enumerate(expanded))
                        observed=gui.GetWindowRect(hwnd)
                        print("maximized physical drag",expanded,"->",observed,"zoomed",C.windll.user32.IsZoomed(hwnd),flush=True)
                        assert C.windll.user32.IsZoomed(hwnd) and observed==expected,(observed,expected)
                        check_content_geometry()
                        title_gesture(clicks=2)
                    else:
                        p.locator("#max").click()
                    expect(p.locator("#max")).to_have_attribute("aria-label","最大化")
                    assert gui.GetWindowRect(hwnd)==original
                    check_content_geometry()
                    if cycle==0:check_shell_corners("restored")
                print("maximize/restore x3: client and WebView agree",maximized_client,"; title bar and logo on screen",flush=True)
                p.locator("#min").click();time.sleep(.18);assert gui.IsIconic(hwnd);gui.ShowWindow(hwnd,con.SW_RESTORE)
                p.locator("#close").evaluate("(b)=>setTimeout(()=>b.click(),0)");assert proc.wait(timeout=8)==0,proc.returncode
                assert moved[:2]!=before[:2] and sized[2]-sized[0]!=moved[2]-moved[0],(before,moved,sized)
                assert all(0<n<170 for n in diff),diff
                assert hits==[con.HTLEFT,con.HTRIGHT,con.HTBOTTOM,con.HTTOP],hits
        finally:
            if backdrop:gui.DestroyWindow(backdrop)
            if proc.poll() is None:proc.terminate();proc.wait(timeout=6)
            time.sleep(1.5)
if __name__=="__main__":
    if "--static" in sys.argv:
        with isolated_api() as (origin,_):main(origin)
    else:main()

