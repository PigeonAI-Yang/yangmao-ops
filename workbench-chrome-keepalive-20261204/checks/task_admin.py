"""Use the actual workbench UI and Rust wall clock; no platform requests."""
from datetime import datetime, timedelta
from pathlib import Path
from tempfile import mkdtemp
import json
import sqlite3
import subprocess
import time

from playwright.sync_api import expect, sync_playwright
from operations import ASSETS, BIN, CN, ROOT, isolated_browser, port, request, server


def main():
    root = Path(mkdtemp(prefix="task-admin-", dir=ROOT/"state"))
    db = root/"verification.sqlite3"
    number = port()
    call = request(number)
    base_api = "/api/task-admin"
    review = "relationship_review"
    follow = "relationship_follow"

    def task(task_id):
        return next(t for t in call("GET", base_api)["tasks"] if t["id"] == task_id)

    def history(task_id):
        return call("GET", f"{base_api}/{task_id}/runs")

    def edit(task_id, **action):
        return call("POST", f"{base_api}/{task_id}", action)

    def wait_until(predicate, seconds=80):
        end = time.monotonic()+seconds
        while time.monotonic() < end:
            value = predicate()
            if value:
                return value
            time.sleep(.4)
        raise AssertionError("did not see expected scheduled operation")

    with server(db, number) as first:
        now = datetime.now(CN)
        due = (now + timedelta(seconds=20)).replace(second=0,microsecond=0) + timedelta(minutes=1)
        slot = due.strftime("%H:%M")
        assert task(review)["enabled"] is False and task(review)["version"] == 0
        assert task("morning")["controllable"] is False and task("morning")["enabled"] is None
        call("POST", f"{base_api}/morning", {"action":"set_enabled","enabled":True}, status=409)
        with sync_playwright() as pw:
            browser,page,base=isolated_browser(pw,number)
            try:
                page.goto(f"{base}?view=task-admin")
                expect(page.get_by_role("heading",name="到期关系复核",exact=True)).to_be_visible()
                card=lambda title: page.locator(".ta-card").filter(has=page.get_by_role("heading",name=title,exact=True))
                review_card=card("到期关系复核")
                follow_card=card("增长候选复核")
                for unit,tid in ((review_card,review),(follow_card,follow)):
                    unit.get_by_role("button",name="改定时").click()
                    unit.get_by_label("执行时刻").fill(slot)
                    unit.get_by_role("button",name="保存",exact=True).click()
                    expect(page.get_by_text(f"{'到期关系复核' if tid==review else '增长候选复核'}定时已保存",exact=False)).to_be_visible()
                    assert task(tid)["schedule"]["at"]==slot
                review_switch=review_card.get_by_role("switch")
                follow_switch=follow_card.get_by_role("switch")
                expect(review_switch).to_have_attribute("aria-checked","false")
                review_switch.click()
                expect(review_switch).to_have_attribute("aria-checked","true")
                follow_switch.click()
                expect(follow_switch).to_have_attribute("aria-checked","true")
                follow_switch.click()
                expect(follow_switch).to_have_attribute("aria-checked","false")
                page.reload()
                expect(review_switch).to_have_attribute("aria-checked","true")
                expect(follow_switch).to_have_attribute("aria-checked","false")
                assert datetime.fromisoformat(task(review)["schedule"]["next_at"]) == due
            finally:
                browser.close()
        call("POST", f"{base_api}/{review}", {"action":"set_enabled","enabled":False,"expected_version":0}, status=409)
    with server(db, number) as second:
        assert task(review)["enabled"] is True and task(follow)["enabled"] is False
        duplicate=subprocess.run([BIN,"serve","--db",db,"--port",str(port()),"--assets",ASSETS],
            cwd=ROOT,capture_output=True,timeout=8,creationflags=subprocess.CREATE_NO_WINDOW)
        assert duplicate.returncode and "已有任务时钟" in duplicate.stderr.decode("utf-8")
        review_run=wait_until(lambda: next((r for r in history(review) if r["status"]=="empty"),None))
        disabled=wait_until(lambda: next((r for r in history(follow) if r["status"]=="disabled"),None))
        assert datetime.fromisoformat(review_run["planned_at"])==due
        assert timedelta(0) <= datetime.fromisoformat(review_run["started_at"])-due < timedelta(seconds=8)
        assert datetime.fromisoformat(review_run["finished_at"]) >= datetime.fromisoformat(review_run["started_at"])
        assert disabled["started_at"] is None and disabled["reason"]=="disabled"
        assert review_run["result"]["counts"]=={"considered":0,"assigned":0,"platform_actions":0}
        date=review_run["date"]
        reviewed=call("GET", f"{base_api}/{review}/runs?date={date}&status=empty")
        assert reviewed==[review_run]
        detail=call("GET",f"{base_api}/runs/{review_run['run_id']}")
        assert [e["phase"] for e in detail["events"]]==["decision","empty"]
        assert detail["events"][0]["data"]["config"]["version"]==review_run["schedule_version"]
        assert detail["evidence_links"][0]["href"]==f"/api/days/{date}/role-work"
        history_rows=call("GET",f"{base_api}/{follow}/config-history")
        assert [r["change"]["current"]["enabled"] for r in history_rows]==[False,True,False]
        edit(review, action="set_schedule", at=(due+timedelta(minutes=1)).strftime("%H:%M"),
             weekday=None, expected_version=task(review)["version"])
        assert datetime.fromisoformat(task(review)["schedule"]["next_at"]).date() > due.date()
    with server(db, number) as third:
        time.sleep(2)
        assert third != second and second != first
        assert history(review)==[review_run] and history(follow)==[disabled]
        assert task(review)["last_actual_run"]==review_run and task(follow)["last_actual_run"] is None
        original=task("daily_review")["last_artifact"]
        original_file=ROOT.parent/"yangmao-web"/"docs/operations/runs"/original["date"]/"daily-review.md"
        assert not original["execution_verified"] and call("GET",original["href"])==original_file.read_bytes()
        assert task("x_article_delivery")["entry_url"]=="/?view=work"
        for slot_id in ("video_evening","video_late"):
            assert not task(slot_id)["controllable"]
            assert {p["id"] for p in task(slot_id)["platforms"]}=={"x","bilibili","youtube","wechat"}
            assert all(p["integration"]=="not_integrated" for p in task(slot_id)["platforms"])

    recovery_db=root/"recovery.sqlite3"
    with server(recovery_db, number):
        cfg=edit(follow,action="set_enabled",enabled=True,expected_version=0)
    # Controlled history fixtures: don't change the real system clock.
    previous=due-timedelta(days=1)
    enabled_since=(previous-timedelta(days=1)).replace(hour=0,minute=0).isoformat()
    prev_date=previous.date().isoformat()
    with sqlite3.connect(recovery_db) as conn:
        conn.execute("UPDATE task_configs SET effective_at=? WHERE task=?",(enabled_since,follow))
        conn.execute("UPDATE task_config_events SET at=?,body=json_set(body,'$.current.effective_at',?) WHERE task=?",
                     (enabled_since,enabled_since,follow))
        conn.execute("""INSERT INTO task_runs(task,slot_day,business_day,due,version,enabled,status,started,reason,body)
                     VALUES(?,?,?,?,1,1,'running',?,'','{}')""",
                     (follow,prev_date,prev_date,previous.isoformat(),previous.isoformat()))
    with server(recovery_db, number):
        recovery=history(follow)
        assert {r["status"] for r in recovery}>={"skipped","interrupted"}
        missed=next(r for r in recovery if r["reason"]=="no_run_record")
        interrupted=next(r for r in recovery if r["reason"]=="clock_restarted")
        assert missed["started_at"] is None and missed["trigger"]=="startup_reconciliation"
        assert interrupted["date"]==prev_date and interrupted["status"]=="interrupted"
        assert not call("GET",f"/api/days/{prev_date}/role-work")["tasks"]
    output={"scope":"isolated database; normal browser UI switches; real Beijing wall clock; no external requests",
        "pids":[first,second,third],"planned_at":due.isoformat(),"executed":detail,
        "disabled_before_due":disabled,"configuration_history":history_rows,"second_clock_rejected":True,
        "duplicate_after_time_change_and_restart":False,"daily_review_original":original,
        "recovery_fixture":{"missed":missed,"interrupted":interrupted}}
    proof=root/"verification.json"
    proof.write_text(json.dumps(output,ensure_ascii=False,indent=2),encoding="utf-8")
    print(proof)


if __name__=="__main__":
    main()
