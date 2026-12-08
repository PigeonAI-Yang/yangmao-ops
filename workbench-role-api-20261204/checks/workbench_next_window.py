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
                p=browser.contexts[0].pages[0];p.set_default_timeout(10000)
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
                def corners(c):
                    color[0]=c;gui.InvalidateRect(backdrop,None,True);gui.UpdateWindow(backdrop);gui.PumpWaitingMessages();time.sleep(.15)
                    return [ImageGrab.grab(bbox=(u,v,u+14,v+14)).convert("RGB") for u,v in [(l,t),(r-14,t),(l,b-14),(r-14,b-14)]]
                a=corners(0x0077ff);z=corners(0xff7700)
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
                before=gui.GetWindowRect(hwnd);drag=p.locator("#drag").bounding_box()
                origin=gui.ClientToScreen(hwnd,(0,0));scale=C.windll.user32.GetDpiForWindow(hwnd)/96
                pt=(origin[0]+round((drag["x"]+18)*scale),origin[1]+round((drag["y"]+18)*scale))
                if gui.GetAncestor(gui.WindowFromPoint(pt),2)!=hwnd:
                    raise RuntimeError("Test title bar is covered; leave the pointer alone")
                saved=api.GetCursorPos()
                # Press only inside the shell, including when the test window is inactive.
                try:
                    api.SetCursorPos(pt);api.mouse_event(con.MOUSEEVENTF_LEFTDOWN,0,0);time.sleep(.12)
                    for delta in (4,10,16,24):
                        api.SetCursorPos((pt[0]+delta,pt[1]+delta));time.sleep(.035)
                finally:
                    api.mouse_event(con.MOUSEEVENTF_LEFTUP,0,0)
                    if api.GetCursorPos()==(pt[0]+24,pt[1]+24):api.SetCursorPos(saved)
                time.sleep(.12)
                moved=gui.GetWindowRect(hwnd)
                print("title drag displacement",moved[0]-before[0],moved[1]-before[1],flush=True)
                gui.PostMessage(hwnd,con.WM_SYSCOMMAND,con.SC_SIZE+2,0);nudge(con.VK_RIGHT);time.sleep(.15)
                sized=gui.GetWindowRect(hwnd)
                print("right edge native resize width delta",(sized[2]-sized[0])-(moved[2]-moved[0]),flush=True)
                expect(p.locator("#max")).to_be_visible();p.locator("#max").click();expect(p.locator("#max")).to_have_attribute("aria-label","还原")
                p.locator("#max").click();expect(p.locator("#max")).to_have_attribute("aria-label","最大化")
                p.locator("#min").click();time.sleep(.18);assert gui.IsIconic(hwnd);gui.ShowWindow(hwnd,con.SW_RESTORE)
                p.locator("#close").evaluate("(b)=>setTimeout(()=>b.click(),0)");proc.wait(timeout=8)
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

