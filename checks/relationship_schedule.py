"""Exercise scheduled assignments with a real Beijing wall clock and an isolated store."""
from contextlib import contextmanager
from datetime import datetime, timedelta, timezone
from hashlib import sha256
from pathlib import Path
from tempfile import mkdtemp
import json
import os
import sqlite3
import subprocess
import time

from playwright.sync_api import expect, sync_playwright
from firefox_draft import listener, wait_for
from operations import ROOT, CN, isolated_browser, port, request

BIN=Path(os.environ.get("YANGMAO_OPS_TEST_BIN",ROOT/"target/relationship-roster/debug/yangmao-ops.exe"))
ASSETS=Path(os.environ.get("YANGMAO_OPS_TEST_ASSETS",ROOT/"target/relationship-roster-ui"))
ARCHIVE="2026-11-28"
SAMPLE_ID="P-20261128-02"


@contextmanager
def server(db, number, clock=()):
    reader=Path(db).parent/"reader"
    cmd=[BIN,"serve","--daily","--port",str(number),"--db",db,"--assets",ASSETS,
         "--reader",reader,*clock]
    with subprocess.Popen(cmd, cwd=ROOT,stdout=subprocess.DEVNULL,stderr=subprocess.PIPE,
                          creationflags=subprocess.CREATE_NO_WINDOW) as proc:
        try:
            wait_for(lambda: listener(number) or (proc.poll() is not None))
            assert proc.poll() is None,proc.stderr.read().decode("utf-8") if proc.poll() is not None else ""
            yield proc.pid
        finally:
            if proc.poll() is None:
                proc.terminate()
                proc.wait(timeout=8)


def read_live_backup(dest):
    source=ROOT.parent/"state/ops.sqlite3"
    with sqlite3.connect(source.as_uri()+"?mode=ro",uri=True) as live, sqlite3.connect(dest) as clone:
        live.backup(clone)
        assert clone.execute("PRAGMA quick_check").fetchone()==("ok",)


def fixture_assignment(call, day, target, intent="follow_candidate", observed=True):
    endpoint=f"/api/days/{day}/role-work"
    kind={"intent":intent,"target":"https://x.com/"+target,"source":"https://x.com/"+target,
          "rationale":"仅隔离测试的关系证据"}
    rows=call("POST",endpoint,{"action":"assign","actor":"统筹","assignee":"采集","recipient":"统筹",
        "kind":"interaction","title":target,"brief":"仅隔离测试","request_key":"fixture:"+target,"relationship":kind})["tasks"]
    task=next(r["id"] for r in rows if r["title"]==target)
    if observed:
        call("POST",endpoint,{"action":"claim","actor":"采集","id":task})
    return task


def observe(call, day, task, outcome, status=200):
    return call("POST",f"/api/days/{day}/role-work",{"action":"record_relationship","actor":"采集","id":task,
        "observation":{"key":outcome,"outcome":outcome,"evidence":"隔离回放；未执行任何平台动作"}},status)


def run():
    folder=Path(mkdtemp(prefix="relationship-roster-",dir=ROOT/"state"))
    date=datetime.now(CN).date()
    day=date.isoformat()
    older=(date-timedelta(days=2)).isoformat()
    path=f"/api/days/{day}/role-work"
    db=folder/"verification.sqlite3"
    reader=folder/"reader"
    scratch=reader/".scratch"
    scratch.mkdir(parents=True)
    with sqlite3.connect(scratch/"firefox_nightly_review.sqlite3") as con:
        con.execute("CREATE TABLE review_grace(handle TEXT NOT NULL, until_at TEXT NOT NULL)")
    read_live_backup(db)
    with sqlite3.connect(db) as con:
        # The shared source DB contains many historical relationship receipts.
        # Keep the one archive assertion used by this fixture and remove the
        # unrelated history so the review round has deterministic candidates.
        con.execute("DELETE FROM relationship_observations WHERE task<>11")
        raw,rev=con.execute("SELECT body,rev FROM snapshots WHERE day=?",(ARCHIVE,)).fetchone()
        snapshot=json.loads(raw)
        for fact in snapshot["facts"]:
            for link in fact.get("links",[]):
                if link.get("url","").startswith("https://x.com/zcode_ai/status/"):
                    link["url"]=link["url"].replace("/zcode_ai/", "/zcode_test/")
        source=next(item for item in snapshot["facts"] if item["id"]==SAMPLE_ID)
        source["links"].append({"label":"Kimi 官号","url":"https://x.com/Kimi_Moonshot/status/2126154696947871760"})
        con.execute("INSERT OR REPLACE INTO snapshots VALUES (?,?,?)",(day,json.dumps(snapshot,ensure_ascii=False),rev))
        con.execute("INSERT OR IGNORE INTO snapshots VALUES (?,?,1)",(older,"{}"))
        assert con.execute("SELECT outcome FROM relationship_observations WHERE task=11").fetchall()==[("no_action",)]
    numeric=port()
    call=request(numeric)
    with server(db,numeric):
        aged=fixture_assignment(call,older,"fixture_aged")
        young=fixture_assignment(call,older,"fixture_young")
        back=fixture_assignment(call,older,"fixture_back")
        unknown=fixture_assignment(call,older,"fixture_unclear")
        conflict=fixture_assignment(call,older,"capcutapp","unfollow_review",False)

    # A confirmed manual action is deliberately not creatable through the
    # public observation API: that endpoint rejects text pretending to be a
    # platform action. Seed only this historical state in the cloned test DB,
    # then use the formal API for all subsequent observations and scheduling.
    with sqlite3.connect(db) as con:
        for task in (aged,young,back,unknown):
            account,target=con.execute(
                "SELECT account,target FROM relationship_cases WHERE task=?",(task,)
            ).fetchone()
            con.execute(
                "INSERT INTO relationship_observations(task,account,target,key,actor,outcome,at,evidence) "
                "VALUES (?,?,?,?,?,?,?,?)",
                (task,account,target,f"fixture:followed:{task}","采集","followed_manually",
                 datetime.now(timezone.utc).isoformat(),"历史人工动作回执的隔离种子"),
            )
            if task==unknown:
                con.execute(
                    "INSERT INTO relationship_observations(task,account,target,key,actor,outcome,at,evidence) "
                    "VALUES (?,?,?,?,?,?,?,?)",
                    (task,account,target,f"fixture:unknown:{task}","采集","action_unknown",
                     datetime.now(timezone.utc).isoformat(),"历史未知结局的隔离种子"),
                )

    with server(db,numeric):
        observe(call,older,aged,"no_followback_observed")
        observe(call,older,back,"followback_confirmed")
        for task in (aged,young,back,unknown):
            call("POST",f"/api/days/{older}/role-work",{"action":"deliver","actor":"采集","id":task,
                "result":"隔离证据","artifact":None,"binding":None})
            call("POST",f"/api/days/{older}/role-work",{"action":"receive","actor":"统筹","id":task,"package":None})
    due=(datetime.now(CN)+timedelta(seconds=7)).replace(microsecond=0)
    assert due.date()==date
    with sqlite3.connect(db) as con:
        for task,hours in [(aged,25),(young,23),(back,30),(unknown,31)]:
            con.execute("UPDATE relationship_observations SET at=? WHERE task=? AND outcome='followed_manually'",
                        ((due-timedelta(hours=hours)).isoformat(),task))
    flags=["--relationship-from",day,"--relationship-test-at",due.isoformat()]
    with server(db,numeric,flags) as first_pid:
        assert datetime.now(CN)<due and not call("GET",path)["relationship_rounds"]
        records=wait_for(lambda: rows if len(rows:=call("GET",path)["relationship_rounds"])==2 else None)
        assert all(datetime.fromisoformat(row["checked_at"])>=due for row in records)
        follow=next(r for r in records if r["kind"]=="follow_candidate")
        review=next(r for r in records if r["kind"]=="unfollow_review")
        assert [r["target"] for r in follow["assigned"]]==["zcode_test"],follow
        assert {r["target"] for r in follow["skipped"]}=={"kimi_moonshot","capcutapp"},follow
        assert [r["target"] for r in review["assigned"]]==["fixture_aged"],review
        assert [r["target"] for r in review["skipped"]]==["fixture_unclear"],review
        assert review["assigned"][0]["original_task"]==aged
        rows=call("GET",path)["tasks"]
        new_ids=[follow["assigned"][0]["task"],review["assigned"][0]["task"]]
        created=[r for r in rows if r["id"] in new_ids]
        assert all(r["assignee"]=="采集" and r["recipient"]=="统筹" and r["state"]=="assigned" for r in created),created
        inbox=call("GET",f"/api/days/{day}")["relationship_inbox"]
        assert {r["id"] for r in inbox}==set(new_ids)
        target=review["assigned"][0]["task"]
        call("POST",path,{"action":"claim","actor":"采集","id":target})
        assert "文字不能替代执行" in observe(call,day,target,"unfollowed_manually",409)["error"]
        observe(call,day,target,"observation_unknown")
        observe(call,day,target,"unfollowed_manually",409)
        with sync_playwright() as pw:
            browser,page,base=isolated_browser(pw,numeric)
            try:
                page.goto(base+f"?date={day}&view=work")
                expect(page.get_by_role("heading",name="关系待办")).to_be_visible()
                expect(page.get_by_text("到期取关复核｜@fixture_aged",exact=False).first).to_be_visible()
                page.get_by_role("button",name="派单回执",exact=True).click()
                expect(page.get_by_role("heading",name="关系派单回执")).to_be_visible()
                expect(page.get_by_text("关注候选 · 已派给采集",exact=False)).to_be_visible()
                expect(page.get_by_text("零点到期复核 · 已派给采集",exact=False)).to_be_visible()
                page.screenshot(path=folder/"inbox.png")
                page.goto(base+f"?date={ARCHIVE}&view=timeline")
                expect(page.get_by_text("复核 @kimi_moonshot · 本轮不新增关注",exact=True)).to_be_visible(timeout=12000)
                expect(page.get_by_text("已关注 @kimi_moonshot",exact=True)).to_have_count(0)
                page.screenshot(path=folder/"timeline.png")
            finally:
                browser.close()
    with server(db,numeric,flags) as restarted_pid:
        assert restarted_pid!=first_pid
        time.sleep(10.5)
        assert call("GET",path)["relationship_rounds"]==records
        inbox=call("GET",f"/api/days/{day}")["relationship_inbox"]
        assert {r["id"] for r in inbox}==set(new_ids)
    with sqlite3.connect(db) as con:
        assert con.execute("SELECT count(*) FROM role_work WHERE day=? AND request_key LIKE 'relationship:%'",(day,)).fetchone()==(2,)
        assert con.execute("SELECT count(*) FROM relationship_observations WHERE outcome='unfollowed_manually'").fetchone()==(0,)
    empty=folder/"empty.sqlite3"
    empty_due=(datetime.now(CN)+timedelta(seconds=4)).replace(microsecond=0)
    with server(empty,numeric,["--relationship-from",day,"--relationship-test-at",empty_due.isoformat()]):
        missing=wait_for(lambda: rows if len(rows:=call("GET",path)["relationship_rounds"])==2 else None)
        assert {r["kind"]:r["state"] for r in missing}=={"follow_candidate":"awaiting_material","unfollow_review":"no_eligible"},missing
        with sqlite3.connect(empty) as con:
            con.execute("INSERT INTO snapshots VALUES (?,?,1)",(day,'{"counts":{"pools_complete":true},"candidates":[],"facts":[]}'))
        def empty_rounds():
            v=call("GET",path)
            terminal=[r for r in v["relationship_rounds"] if r["state"]=="no_eligible"]
            return terminal if len(terminal)==2 and not v["tasks"] else None
        empty_proof=wait_for(empty_rounds)
    midnight=folder/"no-snapshot.sqlite3"
    read_live_backup(midnight)
    with sqlite3.connect(midnight) as con:
        con.execute("DELETE FROM relationship_observations WHERE task<>11")
        con.execute("DELETE FROM relationship_cases WHERE task<>11")
        con.execute("DELETE FROM relationship_rounds WHERE day=?",(day,))
        con.execute("INSERT OR IGNORE INTO snapshots VALUES (?,?,1)",(older,"{}"))
        con.execute("DELETE FROM snapshots WHERE day=?",(day,))
    with server(midnight,numeric):
        prior=fixture_assignment(call,older,"no_snapshot")
        call("POST",f"/api/days/{older}/role-work",{"action":"deliver","actor":"采集","id":prior,"result":"隔离回执"})
        call("POST",f"/api/days/{older}/role-work",{"action":"receive","actor":"统筹","id":prior})
    midnight_due=(datetime.now(CN)+timedelta(seconds=4)).replace(microsecond=0)
    with sqlite3.connect(midnight) as con:
        account,target=con.execute("SELECT account,target FROM relationship_cases WHERE task=?",(prior,)).fetchone()
        con.execute(
            "INSERT INTO relationship_observations(task,account,target,key,actor,outcome,at,evidence) VALUES (?,?,?,?,?,?,?,?)",
            (prior,account,target,f"fixture:followed:{prior}","采集","followed_manually",
             datetime.now(timezone.utc).isoformat(),"历史人工动作回执的隔离种子"),
        )
        con.execute("UPDATE relationship_observations SET at=? WHERE task=?",
                    ((midnight_due-timedelta(hours=25)).isoformat(),prior))
    with server(midnight,numeric,["--relationship-from",day,"--relationship-test-at",midnight_due.isoformat()]):
        no_snapshot=wait_for(lambda: data if len((data:=call("GET",path))["relationship_rounds"])==2 else None)
        task=next(r for r in no_snapshot["tasks"] if r["relationship"]["target"]=="no_snapshot")
        assert task["state"]=="assigned"
        only_review=call("GET",f"/api/days/{day}")
        assert only_review["revision"]==0 and only_review["facts"]==[] and only_review["relationship_inbox"][0]["id"]==task["id"]
        assert day in call("GET","/api/days")
        call("POST",path,{"action":"claim","actor":"采集","id":task["id"]})
        observe(call,day,task["id"],"observation_unknown")
        call("POST",path,{"action":"deliver","actor":"采集","id":task["id"],"result":"仅关系台账"})
        call("POST",path,{"action":"receive","actor":"统筹","id":task["id"]})
        assert next(r for r in call("GET",path)["tasks"] if r["id"]==task["id"])["state"]=="received"
    proof={"scope":"formal read-only backup; all assignments and seeded relationship observations isolated",
           "binary_sha256":sha256(BIN.read_bytes()).hexdigest(),"fixture_day":day,"archive":ARCHIVE,
           "planned_wall_clock":due.isoformat(),"first_pid":first_pid,"restarted_pid":restarted_pid,
           "rounds":records,"same_tasks_after_restart":True,"old_unknown_not_unfollowed":True,
           "missing_material":missing,"empty_rounds":empty_proof,"midnight_without_snapshot":no_snapshot["relationship_rounds"],
           "midnight_no_snapshot_handoff":"received","timeline_existing_11_is_review":True,
           "platform_writes":0,"original_opposing_case":conflict}
    result=folder/"verification.json"
    result.write_text(json.dumps(proof,ensure_ascii=False,indent=2),encoding="utf-8")
    print(result)


if __name__=="__main__":
    run()
