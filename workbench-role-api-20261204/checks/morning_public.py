"""Exercise the morning start/status/adopt/resume entry, with only loopback sources."""
from pathlib import Path
import json
import os
import signal
import subprocess
import tempfile
import time

from playwright.sync_api import expect, sync_playwright
from operations import DAY, API, ROOT, port, request, isolated_browser, server as server_template
from public_read import origin, source
import operations

BIN = Path(os.environ.get("YANGMAO_OPS_TEST_BIN", ROOT / "target/morning-joined/debug/yangmao-ops.exe"))
operations.BIN = BIN
operations.ASSETS = Path(os.environ.get("YANGMAO_OPS_TEST_ASSETS", ROOT / "target/morning-ui"))


def until(fn, reason):
    deadline = time.monotonic() + 12
    while time.monotonic() < deadline:
        state = fn()
        if state:
            return state
        time.sleep(.12)
    raise AssertionError(reason)


def wait_state(call, state):
    def read():
        v = call("status")
        return v if v["state"] == state else None
    return until(read, f"task did not reach {state}")


def invoke(command):
    result = subprocess.run(command, cwd=ROOT, check=True, capture_output=True, timeout=12, encoding="utf-8", text=True)
    return json.loads(result.stdout)


def plan(out, name, sources):
    case = out / name
    case.mkdir()
    cfg=case/"plan.json"
    cfg.write_text(json.dumps({"date":DAY,"sources":sources}),encoding="utf-8")
    db=case/"morning.sqlite3"
    def command(action,*extra):
        return [BIN,"morning",action,"--date",DAY,"--db",db,"--public-plan",cfg,"--public-fixture",*extra]
    return db,command


def adoption(output):
    with origin() as (a, hits, entered, release), origin() as (b, later, _, _):
        db,command = plan(output,"adopt", [source(a,"terms"),source(a,"wait"),source(b,"new-material")])
        def call(action,*extra):
            return invoke(command(action,*extra))
        started=call("start","--public-limit","2")
        assert entered.wait(8), "second HTTP request was not started"
        def both_registered():
            v = call("status")
            return v if v["state"] == "running" and (v.get("executor") or {}).get("birth") else None
        original=until(both_registered,"worker identity not recorded")
        assert original["mode"]=="public_fixture" and started["pid"]==original["pid"]
        p=port()
        with server_template(db,p):
            get=request(p)
            assert get("GET","/api/days")==[DAY]
            received=get("GET",API)["native_material"]
            assert len(received)==1 and received[0]["source"]=="terms"
            assert received[0]["status"]=="原件待核" and received[0]["fixture"]
            assert b"stable marker" in get("GET",f"{API}/native-material/{received[0]['id']}")

            os.kill(original["pid"],signal.SIGTERM)
            orphan=wait_state(call,"monitor_missing")
            assert orphan["executor"]==original["executor"]
            assert call("start")["attempt"]==1
            with subprocess.Popen(command("adopt"),cwd=ROOT,stdout=subprocess.PIPE,stderr=subprocess.PIPE,
                                  encoding="utf-8",text=True,creationflags=subprocess.CREATE_NO_WINDOW) as monitor:
                try:
                    def adopted():
                        v=call("status")
                        return v if v["state"]=="running" and v["pid"]==monitor.pid else None
                    replacement=until(adopted,"new Rust monitor did not adopt the actual HTTP worker")
                    assert replacement["executor"]==original["executor"] and replacement["attempt"]==1
                    release.set()
                    stdout,stderr=monitor.communicate(timeout=10)
                    assert monitor.returncode==0,stderr
                    paused=json.loads(stdout)
                finally:
                    release.set()
                    if monitor.poll() is None:monitor.terminate()
            assert paused["state"]=="partial" and paused["public_receipt"]["slice"]["captured"]==2
            queued=call("resume")
            assert queued["attempt"]==2
            settled=wait_state(call,"partial")
            assert settled["attempt"]==2 and settled["public_receipt"]["slice"]["captured"]==3
            assert settled["public_receipt"]["complete"] is False and len(settled["public_receipt"]["unmigrated"])==4
            assert call("resume")==settled and call("start")==settled
            downstream=get("GET",API)["native_material"]
            assert downstream[0]==received[0] and len(downstream)==3
            assert hits==["/terms","/wait"] and later==["/new-material"]
            with sync_playwright() as pw:
                browser,page,base=isolated_browser(pw,p)
                try:
                    page.goto(base+"?date="+DAY)
                    expect(page.get_by_text("W1 静态来源 · 3/3 已存原件",exact=False)).to_be_visible()
                    expect(page.get_by_text("尚未迁移",exact=False)).to_be_visible()
                    page.get_by_role("button",name="收件箱").click()
                    expect(page.get_by_role("heading",name="采集原件").or_(
                           page.get_by_role("heading",name="原生静态来源"))).to_be_visible()
                    with page.expect_popup() as info:
                        page.get_by_role("link",name="查看静态原件").first.click()
                    assert "stable marker" in info.value.locator("body").inner_text()
                finally:browser.close()
        return {"original":original,"adopted":replacement,"first_material":received[0],"resumed":settled,
                "same_origin_hits":hits,"independent_origin_hits":later,"final_material":downstream,"browser":True}


def interruption(output):
    with origin() as (a, hits, entered, release), origin() as (b, later, _, _):
        db,command=plan(output,"interrupted",[source(a,"wait"),source(a,"held"),source(b,"independent")])
        def call(action,*extra):
            return invoke(command(action,*extra))
        call("start")
        assert entered.wait(8)
        current=wait_state(call,"running")
        previous=current["executor"]
        assert previous and previous["pid"]!=current["pid"]
        os.kill(previous["pid"],signal.SIGTERM)
        release.set()
        uncertain=wait_state(call,"reconcile")
        assert call("resume")==uncertain
        assert call("reconcile-public")["state"]=="partial"
        call("resume")
        result=wait_state(call,"partial")
        assert result["attempt"]==2 and result["public_receipt"]["slice"]["captured"]==1
        got=[(r["id"],r["state"]) for r in result["public_receipt"]["slice"]["records"]]
        assert got==[("wait","interrupted"),("held","protected_stop"),("independent","captured")]
        assert hits==["/wait"] and later==["/independent"]
        return {"failed_executor":previous,"unknown_before":uncertain,"resumed":result,"hits":[hits,later]}


def legacy_guard(output):
    db,c=plan(output,"legacy-owner",[source("https://example.invalid","offical")])
    command=[x for x in c("start") if x!="--public-fixture"]
    observed=invoke(command)
    assert observed["state"]=="legacy_observed" and observed["existing_evidence"]
    site=output/"owner-site"
    site.mkdir()
    fresh=subprocess.run(command+["--site",site],cwd=ROOT,capture_output=True,timeout=8,text=True,encoding="utf-8")
    assert fresh.returncode!=0 and not (db.parent/"morning").is_dir()
    return {"archive_mode":observed,"unapproved_mode_stopped":True,"no_capture_database":True}


def main():
    (ROOT/"state").mkdir(exist_ok=True)
    folder=Path(tempfile.mkdtemp(prefix="joined-morning-",dir=ROOT/"state"))
    receipt={"scope":"same morning workflow; Rust public reader; loopback fixtures only",
             "adoption":adoption(folder),"interruption":interruption(folder),"legacy_guard":legacy_guard(folder)}
    path=folder/"verification.json"
    path.write_text(json.dumps(receipt,ensure_ascii=False,indent=2),encoding="utf-8")
    print(path)
    print(json.dumps({"received":len(receipt["adoption"]["final_material"]),
        "monitor_before":receipt["adoption"]["original"]["pid"],"monitor_after":receipt["adoption"]["adopted"]["pid"],
        "executor":receipt["adoption"]["original"]["executor"]["pid"],
        "same_source_attempts": receipt["adoption"]["same_origin_hits"],
        "interrupted_source_attempts": receipt["interruption"]["hits"][0],"whole_morning_complete":False}))


if __name__=="__main__":
    main()
