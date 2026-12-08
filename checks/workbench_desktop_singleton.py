"""Check both desktop launch orders. Close the workbench before running this check."""
from pathlib import Path
import subprocess
import time

import win32con
import win32gui
import win32process

ROOT = Path(__file__).resolve().parents[1]
APP = "yangmao-ops-shell.exe"
RELEASE = ROOT / "state/runtime/workbench/desktop" / APP
DEV = ROOT / "desktop/target-next/debug" / APP
CLASS = "YangmaoOperationsWorkbench"


def windows():
    result = {}
    def collect(hwnd, _):
        if win32gui.GetClassName(hwnd) == CLASS:
            result[hwnd] = win32process.GetWindowThreadProcessId(hwnd)[1]
    win32gui.EnumWindows(collect, None)
    return result


def launch(binary):
    return subprocess.Popen([str(binary)], creationflags=subprocess.CREATE_NO_WINDOW)


def check(first, second):
    assert not windows(), "Close the current desktop window before testing"
    owner = launch(first)
    try:
        for _ in range(120):
            seen = windows()
            if len(seen) == 1 and owner.pid in seen.values():
                hwnd = next(iter(seen))
                if win32gui.IsWindowVisible(hwnd):
                    break
            assert owner.poll() is None, "First desktop process exited during startup"
            time.sleep(.1)
        else:
            raise AssertionError("The first process did not show a window")
        for candidate in (second, first):
            win32gui.ShowWindow(hwnd, win32con.SW_MINIMIZE)
            assert win32gui.IsIconic(hwnd)
            duplicate = launch(candidate)
            try:
                assert duplicate.wait(timeout=6) == 0
            finally:
                if duplicate.poll() is None:
                    duplicate.terminate()
                    duplicate.wait(timeout=5)
            assert windows() == {hwnd: owner.pid}, "Unexpected second desktop window"
            assert not win32gui.IsIconic(hwnd), "The existing window was not restored"
        print(f"{first.parent.name} PID {owner.pid}: cross-build and same-build launches restored the original window", flush=True)
    finally:
        for hwnd, pid in windows().items():
            if pid == owner.pid:
                win32gui.PostMessage(hwnd, win32con.WM_CLOSE, 0, 0)
        try:
            owner.wait(timeout=6)
        except subprocess.TimeoutExpired:
            owner.terminate()
            owner.wait(timeout=5)


if __name__ == "__main__":
    assert RELEASE.is_file() and DEV.is_file()
    check(RELEASE, DEV)
    check(DEV, RELEASE)
