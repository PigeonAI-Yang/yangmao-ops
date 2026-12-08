"""Read the daily instance and verify ownership guards without touching valid tasks."""
import argparse
from hashlib import sha256
from http.client import HTTPConnection
from pathlib import Path
import json
import sqlite3

from playwright.sync_api import expect, sync_playwright


ROOT = Path(__file__).resolve().parents[1]
DAY = "2026-11-28"
FACT = "P-20261128-07"
API = f"/api/days/{DAY}"


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--port", type=int, default=8774)
    parser.add_argument("--db", type=Path, default=ROOT / "state/ops.sqlite3")
    parser.add_argument("--backup-proof", type=Path, required=True)
    opts = parser.parse_args()
    base = f"http://127.0.0.1:{opts.port}"

    def request(path, expect_status=200, body=None):
        con = HTTPConnection("127.0.0.1", opts.port, timeout=8)
        try:
            con.request("GET" if body is None else "POST", path,
                        None if body is None else json.dumps(body),
                        {"Content-Type": "application/json", "Origin": base})
            res = con.getresponse()
            raw = res.read()
            assert res.status == expect_status, (path, res.status)
            return json.loads(raw)
        finally:
            con.close()

    snapshot = request(API)
    assert snapshot["daily"] is True and snapshot["insights"]["search"]
    assert snapshot["schedule"]["status"] == "loaded" and snapshot["schedule"]["read_at"]
    planned = [item for item in snapshot["schedule"]["items"] if item["id"] in ("6", "7")]
    old = ROOT.parent / "pyaireader/.scratch/x_article_schedule.sqlite3"
    with sqlite3.connect(old.resolve().as_uri()+"?mode=ro",uri=True) as legacy:
        items = legacy.execute(
            "SELECT CAST(id AS TEXT),status,at,p_card_id FROM article_schedule WHERE id IN (6,7) ORDER BY id DESC"
        ).fetchall()
    assert len(items) == 2 and [(x["id"], x["status"], x["at"], x["topic"]) for x in planned] == items
    drafts = [d for d in snapshot["drafts"] if d["fact"] == FACT]
    assert [(d["channel"], d["revision"]) for d in drafts] == [("web", 1), ("x", 1)]
    reviews = [request(f"{API}/drafts/{FACT}/{d['channel']}/workflow") for d in drafts]
    assert all(r["versions"][0]["review"]["decision"] == "approved" for r in reviews)
    receipt = request(f"{API}/drafts/{FACT}/x/receipts/1")
    assert receipt["mode"] == "simulation" and receipt["state"] == "simulated_confirmed"
    assert request(f"/api/days/{DAY}/topics/{FACT}")["source"]["id"] == FACT
    assert request(f"{API}/role-work")["scope"] == "local_handoff_only"
    assert not request(f"{API}/calendar")["entries"]
    request(f"{API}/calendar", 403, {"action":"run_due","channel":"web","fact":"NONEXISTENT","revision":1})
    request(f"{API}/drafts/NONEXISTENT/web/workflow", 403, {"action":"simulate","revision":1})

    before = json.loads(opts.backup_proof.read_text(encoding="utf-8"))
    with sqlite3.connect(opts.db.resolve().as_uri()+"?mode=ro", uri=True) as db:
        for table, expected in before["baseline"].items():
            rows = db.execute(f"SELECT * FROM {table} ORDER BY rowid").fetchall()
            digest = sha256(json.dumps(rows,ensure_ascii=False,separators=(",",":")).encode()).hexdigest()
            assert {"rows":len(rows),"sha256":digest} == expected, table
        for tab in ("morning_jobs", "morning_triggers", "simulation_calendar"):
            assert db.execute(f"SELECT count(*) FROM {tab}").fetchone()[0] == 0, tab

    with sync_playwright() as pw:
        edge = "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe"
        with pw.chromium.launch(executable_path=edge,headless=True,args=["--disable-background-networking"]) as browser:
            ctx = browser.new_context()
            ctx.route("**/*",lambda r:r.continue_() if r.request.url.startswith(base+"/") else r.abort())
            page = ctx.new_page()
            page.goto(f"{base}/?date={DAY}")
            expect(page.get_by_text("自动发帖未接管",exact=False)).to_be_visible()
            page.get_by_role("button",name="新任务",exact=True).click()
            expect(page.get_by_role("heading",name="新任务交接",exact=True)).to_be_visible()
            page.get_by_role("button",name="派新任务",exact=True).click()
            expect(page.get_by_label("任务类型",exact=True)).to_have_count(1)
            expect(page.get_by_label("下一个接收角色",exact=True)).to_be_visible()
            page.get_by_role("button",name="排期",exact=True).click()
            expect(page.get_by_role("heading",name="旧系统 X 长文排期（只读）")).to_be_visible()
            for key in ("6","7"):
                expect(page.get_by_role("cell",name=key,exact=True)).to_be_visible()
            expect(page.get_by_role("button",name="排入模拟队列")).to_have_count(0)
            page.get_by_role("button",name="经营",exact=True).click()
            expect(page.get_by_role("heading",name="搜索",exact=True)).to_be_visible()
            page.goto(f"{base}/?date={DAY}&fact={FACT}&channel=x")
            expect(page.get_by_role("heading",name="X 草稿",exact=False)).to_contain_text("第 1 版")
            expect(page.get_by_role("heading",name="审核与回执",exact=False)).to_be_visible()
            expect(page.get_by_role("link",name="查看模拟回执",exact=False)).to_be_visible()
            expect(page.get_by_role("button",name="模拟发布（丢失回执）")).to_have_count(0)
            page.get_by_role("button",name="选题与反馈",exact=True).click()
            expect(page.get_by_role("heading",name="共享选题",exact=True)).to_be_visible()

    print(json.dumps({"url":f"{base}/?date={DAY}","drafts":[{"fact":d["fact"],"channel":d["channel"],"revision":d["revision"]} for d in drafts],
        "approved":len(reviews),"existing_simulated_receipt":receipt["receipt_id"],"legacy_schedule":planned,
        "legacy_read_at":snapshot["schedule"]["read_at"],"draft_review_receipt_hashes_match":True,
        "calendar_write_denied":True,"simulation_creation_denied":True,"new_handoff_ui":True,"browser":"Edge"},
        ensure_ascii=False,indent=2))


if __name__=="__main__":
    main()
