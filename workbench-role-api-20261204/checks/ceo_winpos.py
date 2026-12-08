import ctypes
from ctypes import wintypes
user32 = ctypes.windll.user32

targets = {36113814: "Chrome 采集窗", 69634: "Chrome 主窗", 1115914: "ChatGPT", 1773134: "工作台壳", 2625940: "工作台壳2"}
class RECT(ctypes.Structure):
    _fields_ = [("left", wintypes.LONG), ("top", wintypes.LONG), ("right", wintypes.LONG), ("bottom", wintypes.LONG)]

for hwnd, name in targets.items():
    r = RECT()
    ok = user32.GetWindowRect(hwnd, ctypes.byref(r))
    vis = user32.IsWindowVisible(hwnd)
    iconic = user32.IsIconic(hwnd)
    if ok:
        print(f"{name}: hwnd={hwnd} rect=({r.left},{r.top})-({r.right},{r.bottom}) w={r.right-r.left} h={r.bottom-r.top} visible={bool(vis)} minimized={bool(iconic)}")
    else:
        print(f"{name}: hwnd={hwnd} GetWindowRect failed (err {ctypes.GetLastError()})")
