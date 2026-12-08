import argparse
from contextlib import closing
from datetime import datetime, timedelta, timezone
import hashlib
from http.client import HTTPConnection
import json
from pathlib import Path
import re
import socket
import sqlite3
import subprocess
import tempfile
import time

from playwright.sync_api import expect, sync_playwright

ROOT = Path(__file__).resolve().parent
OPS = Path("J:/PigeonYang/yangmao-ops")
INBOX = OPS / "workbench-ui-release-20261204/state/release-inbox-removal-20261204"
TRIAL = OPS / "workbench-role-api-20261204/target/role-api-trials/today-20261204-d5lvr_8b/trial.sqlite3"
DAY = "2026-12-04"
FACT = "P-20261204-02"
NOTE = "隔离回归：标题所称停用范围仍需核对原话。"
OLD_INDEX = "144c6dd3b21551476cebe1a25092948c5800d05518d840f10f135b914549a47c"
EXE = ROOT / "backend/target/release/yangmao-ops.exe"


def sha(data):
    return hashlib.sha256(data).hexdigest()


def asset(root, entry, ext):
    name, = re.findall(rb'"/assets/([A-Za-z0-9_.-]+\.' + ext + rb')"', entry)
    return name.decode(), (root / "assets" / name.decode()).read_bytes()


def assemble():
    previous = INBOX / "candidate"
    previous_build = INBOX / "source/dist-next"
    build = ROOT / "frontend/dist-next"
    old_entry = (previous / "index.html").read_bytes()
    assert sha(old_entry) == OLD_INDEX
    old_js_name, old_js = asset(previous, old_entry, b"js")
    assert old_js == asset(previous_build, (previous_build / "index.html").read_bytes(), b"js")[1]
    raw = (build / "index.html").read_bytes()
    _, js = asset(build, raw, b"js")
    css = asset(previous, old_entry, b"css")
    svg = asset(previous, old_entry, b"svg")
    assert asset(build, raw, b"css")[1] == asset(previous_build, (previous_build / "index.html").read_bytes(), b"css")[1]
    assert asset(build, raw, b"svg") == svg
    dest = ROOT / "candidate"
    (dest / "assets").mkdir(parents=True, exist_ok=False)
    new_js_name = f"index-{sha(js)[:16]}.js"
    new_entry = old_entry.replace(old_js_name.encode(), new_js_name.encode())
    files = {"index.html": new_entry, **{f"assets/{k}": v for k, v in ((new_js_name, js), css, svg)}}
    manifest = {}
    for path, data in files.items():
        (dest / path).write_bytes(data)
        manifest[path] = sha(data)
    (dest / "manifest.json").write_text(json.dumps(manifest, indent=2) + "\n", encoding="utf-8")
    print(json.dumps(manifest, indent=2))


def verify():
    assets = ROOT / "candidate"
    trial = Path(tempfile.mkdtemp(prefix="proof-", dir=ROOT))
    assert TRIAL.resolve(strict=True).is_relative_to(OPS / "workbench-role-api-20261204/target/role-api-trials")
    db = trial / "proof.sqlite3"
    with closing(sqlite3.connect(TRIAL.as_uri() + "?mode=ro", uri=True)) as source, closing(sqlite3.connect(db)) as copy:
        source.backup(copy)
    with socket.socket() as probe:
        probe.bind(("127.0.0.1", 0))
        port = probe.getsockname()[1]
    assert port not in (8774, 64878)
    origin = f"http://127.0.0.1:{port}"
    day_route = f"/api/days/{DAY}"
    draft_route = f"{day_route}/drafts/{FACT}/x"
    route = draft_route + "/workflow"
    clock = datetime.now(timezone(timedelta(hours=8))) + timedelta(hours=1)
    args = [str(EXE), "serve", "--daily", "--port", str(port), "--db", str(db),
            "--site", str(trial), "--reader", str(trial), "--assets", str(assets),
            "--relationship-from", clock.date().isoformat(), "--relationship-test-at", clock.isoformat(timespec="seconds")]
    print(f"ISOLATED {origin} {db}; 生产 exe 候选 {sha(EXE.read_bytes())}", flush=True)

    def api(method, path, payload=None, expected=200):
        with closing(HTTPConnection("127.0.0.1", port, timeout=12)) as conn:
            data = json.dumps(payload, ensure_ascii=False).encode("utf-8") if payload is not None else None
            conn.request(method, path, body=data, headers={"Content-Type":"application/json"} if data is not None else {})
            resp = conn.getresponse()
            result = json.loads(resp.read())
            assert resp.status == expected, (method,path,resp.status,result)
            return result

    def show(expected, historical=False):
        denied = []
        with sync_playwright() as pw:
            browser = pw.chromium.launch(channel="msedge")
            context = browser.new_context(service_workers="block")
            def only_get(route):
                req = route.request
                if req.method == "GET" and req.url.startswith(origin + "/"):
                    route.continue_()
                else:
                    denied.append(req.method)
                    route.abort()
            context.route("**/*", only_get)
            page = context.new_page()
            assert page.goto(f"{origin}/?date={DAY}&view=write&channel=x&fact={FACT}").status == 200
            page.get_by_role("button", name="稿件审核", exact=True).click()
            modal = page.get_by_role("dialog", name="稿件审核")
            note_area = modal.locator(".previous-review").filter(has_text=f"第 {expected} 版 · 已退回") if historical else modal
            expect(note_area.get_by_text(f"事实校对意见（校对）：{NOTE}", exact=True)).to_be_visible()
            if not historical:
                expect(modal.get_by_text("待审核", exact=True)).to_be_visible()
            page.screenshot(path=trial / ("historical.png" if historical else "brand-before-decision.png"))
            assert not denied, denied
            browser.close()

    with (trial / "server.log").open("wb") as log:
        proc = subprocess.Popen(args, cwd=trial, stdin=subprocess.DEVNULL, stdout=log, stderr=subprocess.STDOUT,
                                creationflags=subprocess.CREATE_NO_WINDOW)
        try:
            for _ in range(100):
                if proc.poll() is not None:
                    raise RuntimeError((trial / "server.log").read_text(encoding="utf-8"))
                try:
                    with socket.create_connection(("127.0.0.1", port), timeout=.2):
                        break
                except OSError:
                    time.sleep(.1)
            else:
                raise RuntimeError("candidate did not start")
            before = api("GET", route)["versions"]
            first = before[0]["revision"] if before else 0
            rev = api("PUT", draft_route, {"title":"校对意见隔离自验","body":"仅用于回归，不安排发布。","expected_revision":first})["revision"]
            payload = {"action":"record_fact_check","revision":rev,"note":NOTE,"actor":"校对"}
            bad_actor = {**payload, "actor":"  "}
            api("POST",route,bad_actor,400)
            api("POST",route.replace(FACT,"P-20990101-99"),payload,404)
            assert "fact_check" not in api("GET",route)["versions"][0]
            api("POST",route,payload)
            found = api("GET",route)["versions"][0]
            assert found["revision"] == rev and found["review"] is None
            opinion = found["fact_check"]
            assert opinion["actor"] == "校对" and opinion["note"] == NOTE and opinion["at"]
            assert api("POST",route,payload)["versions"][0]["fact_check"] == opinion
            api("POST",route,{**payload,"note":"不能覆盖原意见"},409)
            show(rev)
            api("POST",route,{"action":"request_changes","revision":rev,"note":"终审退回隔离测试"})
            after = api("GET",route)["versions"][0]
            assert after["review"]["decision"] == "changes_requested" and after["fact_check"] == opinion
            new = api("PUT", draft_route, {"title":"校对意见隔离自验","body":"新版本，仅用于回归。","expected_revision":rev})["revision"]
            api("POST",route,payload,409)
            editions = api("GET",route)["versions"]
            assert editions[0]["revision"] == new and "fact_check" not in editions[0]
            assert editions[1]["fact_check"] == opinion and editions[1]["revision"] == rev
            show(rev, historical=True)
            api("POST",route,{**payload,"revision":new,"actor":"值班事实复核"})
            assert api("GET",route)["versions"][0]["fact_check"]["actor"] == "值班事实复核"
            print(f"{FACT} r{rev}: 无凭据登记并独立回读；同意重试不增，改写/旧版 409，错误对象 404，缺姓名 400。", flush=True)
            print(f"Edge 终审看到意见；退回后历史版保留；r{new} 可使用其他自报角色名。证据 {trial}", flush=True)
        finally:
            if proc.poll() is None:
                proc.terminate()
                proc.wait(timeout=8)


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("step", choices=("assemble", "verify"))
    args = parser.parse_args()
    {"assemble": assemble, "verify": verify}[args.step]()
