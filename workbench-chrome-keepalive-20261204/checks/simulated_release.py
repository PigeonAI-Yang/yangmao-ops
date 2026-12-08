"""Exercise the browser and Rust API against an isolated, restartable database."""
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
import json
from pathlib import Path
import socket
import sqlite3
import subprocess
import tempfile
import time

from playwright.sync_api import expect, sync_playwright


ROOT = Path(__file__).resolve().parents[1]
BIN = ROOT / "target/workflow/debug/yangmao-ops.exe"
ASSETS = ROOT / "target/workflow-ui"
EDGE = "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe"
DAY = "2026-11-28"
FACT = "P-20261128-07"
DAY_API = f"/api/days/{DAY}"
WEB = f"{DAY_API}/drafts/{FACT}/web"
X = f"{DAY_API}/drafts/{FACT}/x"


@contextmanager
def serve(db, port):
    with subprocess.Popen([BIN, "serve", "--db", db, "--port", str(port), "--assets", ASSETS],
                          cwd=ROOT, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE,
                          creationflags=subprocess.CREATE_NO_WINDOW) as proc:
        try:
            for _ in range(60):
                with socket.socket() as probe:
                    if probe.connect_ex(("127.0.0.1", port)) == 0:
                        break
                if proc.poll() is not None:
                    raise AssertionError(proc.stderr.read().decode("utf-8"))
                time.sleep(0.1)
            else:
                raise AssertionError("Rust server did not listen on loopback")
            yield proc.pid
        finally:
            proc.terminate()
            proc.wait(timeout=8)


def main():
    (ROOT / "state").mkdir(exist_ok=True)
    output = Path(tempfile.mkdtemp(prefix="simulated-release-", dir=ROOT / "state"))
    db = output / "fixture.sqlite3"
    subprocess.run([BIN, "import", "--date", DAY, "--db", db], cwd=ROOT, check=True, capture_output=True)
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        port = sock.getsockname()[1]
    origin = f"http://127.0.0.1:{port}"
    url = f"{origin}/?date={DAY}&fact={FACT}&channel=web"

    def call(method, path, data=None, status=200):
        # Each calling thread uses its own standard-library HTTP connection.
        import http.client
        with_connection = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
        try:
            with_connection.request(method, path, json.dumps(data) if data is not None else None,
                                    {"Content-Type": "application/json", "Origin": origin})
            r = with_connection.getresponse()
            got = json.load(r)
            assert r.status == status, (method, path, r.status, got)
            return got
        finally:
            with_connection.close()

    def post(path, action, revision=1, status=200, note=""):
        return call("POST", f"{path}/workflow", {"action": action, "revision": revision, "note": note}, status)

    with sync_playwright() as pw:
        browser = pw.chromium.launch(executable_path=EDGE, headless=True, args=["--disable-background-networking"])
        try:
            ctx = browser.new_context(viewport={"width": 1280, "height": 1000})
            ctx.route("**/*", lambda r: r.continue_() if r.request.url.startswith(origin + "/") else r.abort())
            page = ctx.new_page()
            with serve(db, port) as first_pid:
                for path, title in [(WEB, "演练：Raycast 网站版"), (X, "演练：Raycast X 版")]:
                    call("PUT", path, {"title": title, "body": f"{title}，本地测试正文。", "expected_revision": 0})
                post(WEB, "simulate", status=409)
                post(WEB, "reconcile", status=409)
                page.goto(url)
                page.get_by_role("button", name="审核通过", exact=True).click()
                post(X, "simulate", status=409)
                expect(page.get_by_role("button", name="模拟发布（丢失回执）")).to_be_enabled()
                page.get_by_role("button", name="模拟发布（丢失回执）").click()
                expect(page.get_by_text("待对账", exact=True)).to_be_visible()
                pending = call("GET", f"{WEB}/workflow")["versions"][0]["simulation"]
                assert pending["state"] == "awaiting_reconciliation" and pending["receipt_id"] is None
                call("GET", f"{WEB}/receipts/1", status=404)
                page.screenshot(path=output / "awaiting.png")

            with serve(db, port) as next_pid:
                assert first_pid != next_pid
                page.reload()
                expect(page.get_by_text("待对账", exact=True)).to_be_visible()
                assert call("GET", f"{WEB}/workflow")["versions"][0]["simulation"] == pending
                with ThreadPoolExecutor(2) as pool:
                    for state in pool.map(lambda _: post(WEB, "simulate"), range(2)):
                        assert state["versions"][0]["simulation"] == pending
                post(X, "request_changes", note="演练：请补清楚适用对象")
                post(X, "simulate", status=409)
                call("PUT", WEB, {"title": "演练：Raycast 网站稿第 2 版", "body": "第 2 版尚未审核。", "expected_revision": 1})
                post(WEB, "approve", revision=1, status=409)
                post(WEB, "simulate", revision=2, status=409)
                page.reload()
                expect(page.get_by_text("待对账", exact=True)).to_be_visible()
                expect(page.get_by_text("待审核", exact=True)).to_be_visible()
                page.get_by_role("button", name="对账", exact=True).click()
                expect(page.get_by_text("模拟已确认", exact=True)).to_be_visible()
                with page.expect_popup() as opened:
                    page.get_by_role("link", name="查看模拟回执").click()
                popup = opened.value
                popup.wait_for_load_state()
                assert pending["job_id"] in popup.locator("body").inner_text()
                popup.close()
                final = call("GET", f"{WEB}/receipts/1")
                assert final["job_id"] == pending["job_id"] and final["revision"] == 1 and final["channel"] == "web"
                assert final["state"] == "simulated_confirmed" and final["mode"] == "simulation"
                assert post(WEB, "reconcile")["versions"][1]["simulation"]["receipt_id"] == final["receipt_id"]
                assert call("GET", f"{WEB}/receipts/1") == final
                page.screenshot(path=output / "confirmed.png")
        finally:
            browser.close()

    with sqlite3.connect(db.as_uri() + "?mode=ro", uri=True) as reader:
        recorded = reader.execute("SELECT job_id,receipt_id FROM simulated_receiver").fetchall()
        assert recorded == [(final["job_id"], final["receipt_id"])]
    receipt = {"database": str(db), "server_before": first_pid, "server_after": next_pid, "before": pending,
               "after": final, "receiver_deliveries": len(recorded),
               "checks": ["channel-specific review", "new revision requires new review", "pending after process replacement",
                          "duplicate delivery suppressed", "old revision reconciled from the same result", "browser receipt opened"]}
    (output / "verification.json").write_text(json.dumps(receipt, ensure_ascii=False, indent=2), encoding="utf-8")
    print(output / "verification.json")
    print(json.dumps(receipt))


if __name__ == "__main__":
    main()
