"""Exercise the browser watchdog and its live controls against local fixtures."""
import argparse
from contextlib import ExitStack
from datetime import datetime, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import shutil
import socket
import sqlite3
import subprocess
from threading import Thread
import time

from playwright.sync_api import expect, sync_playwright

ROOT = Path(__file__).resolve().parents[1]
STAGE = ROOT / "target/item36-proof"
HOST = STAGE / "state/runtime/workbench/host"
LOG = HOST / "chrome-watchdog/events.jsonl"
LAUNCHER = r"""param([ValidateSet('Start','Status','Kill')][string]$Action,[int]$StartupTimeoutSeconds,[int]$StartupProbeMilliseconds,[int]$HealthTimeoutSeconds)
$ErrorActionPreference='Stop'
$modeFile = Join-Path $env:YM36_FIXTURE 'focus-mode'
if ((Test-Path -LiteralPath $modeFile) -and $Action -ne 'Kill') {
    $mode = (Get-Content -LiteralPath $modeFile -Raw).Trim()
    $flag = Join-Path $env:YM36_FIXTURE 'mock-recovered'
    if ($Action -eq 'Status') {
        if ($mode -eq 'ambiguous') { [pscustomobject]@{process_count=2;managed=$false;pid=12345}; return }
        if (Test-Path -LiteralPath $flag) { [pscustomobject]@{process_count=1;managed=$true;pid=23456}; return }
        [pscustomobject]@{process_count=0;managed=$false;pid=$null}
        return
    }
    Add-Content -LiteralPath (Join-Path $env:YM36_FIXTURE 'focus-attempts') -Value $mode
    if ($mode -ne 'recovery') { throw 'Focused fixture start failure' }
    New-Item -Path $flag -ItemType File | Out-Null
    [pscustomobject]@{process_count=1;managed=$true;pid=23456}
    return
}
$record = Join-Path $env:YM36_FIXTURE 'browser.pid'
$profile = Join-Path $env:YM36_FIXTURE 'Chrome Proof'
$browserPid = if (Test-Path -LiteralPath $record) { [int](Get-Content -LiteralPath $record -Raw) }
$proc = if ($browserPid) { Get-CimInstance Win32_Process -Filter "ProcessId=$browserPid" }
if ($proc -and ($proc.ExecutablePath -ine $env:YM36_BINARY -or !$proc.CommandLine.Contains($profile))) {
    throw 'Refusing to use a process that is not the fixture browser'
}
if ($Action -eq 'Kill') {
    if ($proc) { Stop-Process -Id $browserPid }
    return
}
if ($Action -eq 'Status' -or $proc) {
    [pscustomobject]@{managed=[bool]$proc;pid=if($proc){$browserPid}}
    return
}
[IO.File]::WriteAllText((Join-Path $env:YM36_FIXTURE 'launch-args.json'),(@{
    startup_timeout_seconds=$StartupTimeoutSeconds;startup_probe_milliseconds=$StartupProbeMilliseconds;
    health_timeout_seconds=$HealthTimeoutSeconds } | ConvertTo-Json))
$extension = Join-Path $env:YM36_FIXTURE 'extension'
$start = [Diagnostics.ProcessStartInfo]::new($env:YM36_BINARY)
foreach($arg in @("--user-data-dir=$profile","--disable-extensions-except=$extension","--load-extension=$extension",
        '--disable-background-networking','--no-first-run','--no-default-browser-check',
        '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1','about:blank')) { $start.ArgumentList.Add($arg) }
$p = [Diagnostics.Process]::Start($start)
[IO.File]::WriteAllText($record,$p.Id.ToString())
[pscustomobject]@{managed=$true;pid=$p.Id}
$p.Dispose()
"""

pulses = []
WATCH_URL = "/api/workbench-host/chrome-watchdog"


class Fixture(BaseHTTPRequestHandler):
    def log_message(self, *_):
        pass

    def do_POST(self):
        try:
            body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        except (TypeError, ValueError):
            body = {}
        if self.path == "/api/relationship-follow-dispatch" and body.get("action") == "next":
            pulses.append(datetime.now(timezone.utc).isoformat(timespec="milliseconds"))
        # Nothing is ever assigned. Every extension lane stays in the fixture.
        raw = b'{"job":null,"tasks":[],"terminal":[]}'
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.end_headers()
        self.wfile.write(raw)


def until(predicate, seconds, label):
    by = time.monotonic() + seconds
    while time.monotonic() < by:
        result = predicate()
        if result:
            return result
        time.sleep(.25)
    raise AssertionError(label)


def main():
    global STAGE, HOST, LOG
    parser = argparse.ArgumentParser()
    parser.add_argument("--stage", type=Path, default=STAGE)
    parser.add_argument("--assets", type=Path, default=ROOT / "dist-next")
    parser.add_argument("--focused", action="store_true")
    opts = parser.parse_args()
    stage = opts.stage.resolve(strict=True)
    assets = opts.assets.resolve(strict=True)
    if not assets.is_relative_to(ROOT):
        raise ValueError("Use static assets from this isolated worktree")
    if stage.parent != (ROOT / "target").resolve(strict=True) or not stage.name.startswith("item36-"):
        raise ValueError("Use a dedicated item36 directory under this worktree's target")
    STAGE = stage
    HOST = STAGE / "state/runtime/workbench/host"
    LOG = HOST / "chrome-watchdog/events.jsonl"
    with ExitStack() as stack:
        fixture = stack.enter_context(ThreadingHTTPServer(("127.0.0.1", 0), Fixture))
        Thread(target=fixture.serve_forever, daemon=True).start()
        stack.callback(fixture.shutdown)
        fake_origin = f"http://127.0.0.1:{fixture.server_port}"
        with socket.socket() as probe:
            probe.bind(("127.0.0.1", 0))
            port = probe.getsockname()[1]
        assert port not in (8774, fixture.server_port)
        origin = f"http://127.0.0.1:{port}"
        print(f"ISOLATED host={origin} extension fixture={fake_origin} stage={STAGE}", flush=True)

        extension = STAGE / "extension"
        shutil.copytree(ROOT / "browser-extension", extension)
        for file in extension.glob("*.js"):
            src = file.read_text(encoding="utf-8").replace("http://127.0.0.1:8774",fake_origin)
            file.write_text(src,encoding="utf-8")
        # Seed only this extension directory; no real token or profile is used.
        worker = extension / "background.js"
        worker.write_text(
            'void chrome.storage.local.set({ym_pairing:"item36-loopback-fixture"});\n'
            + worker.read_text(encoding="utf-8"), encoding="utf-8"
        )
        launch = STAGE / "scripts/workbench-chrome.ps1"
        launch.write_text(LAUNCHER, encoding="utf-8")
        HOST.mkdir(parents=True)
        (STAGE / "docs/operations").mkdir(parents=True)
        db = STAGE / "state/ops.sqlite3"
        with sqlite3.connect(db) as dest:
            dest.execute("CREATE TABLE snapshots(day TEXT PRIMARY KEY,body TEXT NOT NULL,rev INTEGER NOT NULL)")
        args = [str(STAGE/"target/debug/yangmao-ops.exe"), "serve", "--daily", "--port",str(port), "--app-root",str(STAGE),
                "--db",str(db),"--site",str(STAGE),"--reader",str(STAGE),"--assets",str(assets),
                "--host-control",str(HOST)]
        env = dict(os.environ, YM36_FIXTURE=str(STAGE))
        api_log = stack.enter_context((STAGE/"workbench.log").open("wb"))
        server = subprocess.Popen(args,cwd=STAGE,stdout=api_log,stderr=subprocess.STDOUT,creationflags=subprocess.CREATE_NO_WINDOW)
        def stop(p):
            if p.poll() is None:
                p.terminate()
                p.wait(timeout=8)
        stack.callback(stop,server)

        def listening():
            if server.poll() is not None:
                raise RuntimeError((STAGE/"workbench.log").read_text(encoding="utf-8"))
            try:
                with socket.create_connection(("127.0.0.1",port),timeout=.2):
                    return True
            except OSError:
                return False
        until(listening,20,"fixture 8774-equivalent did not start")
        play = stack.enter_context(sync_playwright())
        env["YM36_BINARY"] = play.chromium.executable_path
        assert Path(env["YM36_BINARY"]).is_file(), env["YM36_BINARY"]
        shell = [shutil.which("pwsh"),"-NoProfile","-File"]
        def kill():
            subprocess.run([*shell,str(launch),"-Action","Kill"],env=env,check=True,capture_output=True)
        stack.callback(kill)
        if opts.focused:
            check_freshness(play, origin)
            (STAGE/"focus-mode").write_text("ambiguous", encoding="utf-8")
        watch_log = stack.enter_context((STAGE/"watchdog-process.log").open("wb"))
        watchdog = subprocess.Popen(
            [*shell,str(STAGE/"scripts/workbench-chrome-watchdog.ps1"),"-Action","Run"],env=env,
            stdout=watch_log,stderr=subprocess.STDOUT,creationflags=subprocess.CREATE_NO_WINDOW)
        stack.callback(stop,watchdog)

        browser = play.chromium.launch(channel="msedge")
        context = browser.new_context(service_workers="block")
        context.route("**/*",lambda route: route.continue_() if route.request.url.startswith(origin+"/") else route.abort())
        page = context.new_page()
        page.set_default_timeout(12000)
        assert page.goto(origin+"/?view=settings").status == 200
        page.get_by_role("link", name="受管 Chrome 保活设置 ›").click()
        toggle = page.get_by_role("switch",name="启用受管 Chrome 保活")
        expect(toggle).not_to_be_checked()
        expect(page.get_by_text("保活已关闭。",exact=True)).to_be_visible()
        if opts.focused:
            check_transitions(page, toggle, context, origin)
            browser.close()
            return
        page.get_by_label("检查间隔（秒）").fill("1")
        page.get_by_label("首次拉起延迟（秒）").fill("0")
        page.get_by_label("启动超时（秒）").fill("12")
        page.get_by_role("button",name="保存保活参数").click()
        expect(page.get_by_text("保活参数已保存。",exact=True)).to_be_visible()
        report = context.request.get(origin+WATCH_URL).json()
        assert [report["settings"][key] for key in ("poll_seconds","restart_delay_seconds","startup_timeout_seconds")] == [1,0,12]
        assert context.request.put(origin+WATCH_URL,data={"poll_seconds":0}).status == 400
        print("UI: default off, parameter save/readback, invalid interval rejected",flush=True)
        toggle.check()
        first = until(lambda: current_pid(context,origin),20,"first fixture process not started")
        assert json.loads((STAGE/"launch-args.json").read_text(encoding="utf-8"))["startup_timeout_seconds"] == 12
        until(lambda: len(pulses) >= 1,60,"initial extension follow poll missing")
        before = len(pulses)
        killed_at = datetime.now(timezone.utc).isoformat(timespec="milliseconds")
        kill()
        second = until(lambda: pid_changed(context,origin,first),20,"watchdog did not replace killed Chrome")
        until(lambda: len(pulses) >= before+2,100,"follow polling did not resume for two cycles")
        print(f"Killed fixture PID {first} at {killed_at}; restarted PID {second}; follow POST /next {pulses[before:before+2]}",flush=True)
        page.reload()
        expect(toggle).to_be_checked()
        toggle.uncheck()
        until(lambda: current_state(context,origin) == "disabled",15,"off did not persist")
        kill()
        time.sleep(5)
        rows = [json.loads(line) for line in LOG.read_text(encoding="utf-8").splitlines()]
        assert [r["detail"]["pid"] for r in rows if r["event"] == "browser_restarted"] == [first,second], rows
        print(f"UI off persists across reload and prevents another launch. Events: {LOG}",flush=True)
        browser.close()


def current_status(ctx, origin):
    return ctx.request.get(origin + WATCH_URL).json()


def current_state(ctx, origin):
    return current_status(ctx, origin)["state"]


def current_pid(ctx, origin):
    result = current_status(ctx, origin)
    return result["browser_pid"] if result["state"] == "running" else None


def pid_changed(ctx, origin, before):
    pid = current_pid(ctx, origin)
    return pid if pid != before else None


def check_freshness(play, origin):
    req = play.request.new_context()
    assert req.put(origin+WATCH_URL, data={"enabled":True,"poll_seconds":60}).ok
    actual = req.get(origin+WATCH_URL).json()
    status = HOST/"chrome-watchdog/status.json"
    receipt = {"state":"running","browser_pid":12345,"activation":actual["settings"]["activation"],
               "next_check_seconds":60}
    for age, expected in ((55, "running"), (110, "waiting")):
        status.write_text(json.dumps({**receipt, "at":int(time.time())-age}), encoding="utf-8")
        reading = req.get(origin+WATCH_URL).json()
        assert (reading["state"], reading["browser_pid"]) == (expected, 12345 if expected == "running" else None)
    print("60 s check / 45 s grace: at 55 s still running; at 110 s without a new check, waiting with no PID", flush=True)
    assert req.put(origin+WATCH_URL, data={"enabled":False,"poll_seconds":3}).ok
    req.dispose()


def check_transitions(page, toggle, context, origin):
    mode = STAGE/"focus-mode"
    calls = STAGE/"focus-attempts"
    runtime_status = HOST/"chrome-watchdog/status.json"
    toggle.check()
    def blocked_message():
        return current_status(context,origin).get("detail") or ""
    until(lambda: "无法确认是受管实例" in blocked_message(),12,"ambiguous Chrome was not blocked")
    assert current_pid(context,origin) is None and not calls.exists()
    print("Status process_count=2 managed=false pid=12345: blocked, no start", flush=True)
    mode.write_text("failure", encoding="utf-8")
    assert context.request.put(origin+WATCH_URL, data={"poll_seconds":5,"restart_delay_seconds":0,
                                "retry_limit":2,"retry_delay_seconds":1,"ui_refresh_seconds":1}).ok
    until(lambda: "已达拉起次数上限" in blocked_message(),30,"retry limit not reached")
    assert calls.read_text(encoding="utf-8").splitlines() == ["failure","failure"]
    old = current_status(context,origin)["settings"]["activation"]
    repeat = context.request.put(origin+WATCH_URL, data={"enabled":True}).json()
    assert repeat["settings"]["activation"] == old and repeat["state"] == "blocked"
    mode.write_text("recovery", encoding="utf-8")
    toggle.uncheck()
    expect(page.get_by_text("保活已关闭。", exact=True)).to_be_visible()
    assert json.loads(runtime_status.read_text(encoding="utf-8"))["state"] == "blocked", "watchdog already consumed off"
    toggle.check()
    assert current_status(context,origin)["settings"]["activation"] == old + 1
    assert json.loads(runtime_status.read_text(encoding="utf-8"))["activation"] == old, "UI did not toggle between checks"
    until(lambda: current_pid(context,origin) == 23456,20,"watchdog remained latched after quick off/on")
    assert calls.read_text(encoding="utf-8").splitlines() == ["failure","failure","recovery"]
    print("UI off/on before watchdog read off: new activation reset the retry block; one new start", flush=True)


if __name__ == "__main__":
    main()
