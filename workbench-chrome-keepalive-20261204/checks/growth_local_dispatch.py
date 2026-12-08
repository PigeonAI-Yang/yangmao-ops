"""Run the managed growth slot on a real-account-stop copy and offline fixtures."""
from contextlib import contextmanager
from datetime import datetime, timedelta
from hashlib import sha256
import json
from pathlib import Path
import sqlite3
import subprocess
from tempfile import mkdtemp
import time

from operations import ASSETS, BIN, CN, ROOT, port, request
from firefox_draft import listener, wait_for

READ_ONLY_OLD = ROOT.parent/"pyaireader"
ADMIN = "/api/task-admin"
TRACK = ADMIN+"/relationship_follow"


@contextmanager
def server(db, reader, number):
    with subprocess.Popen([BIN,"serve","--daily","--port",str(number),"--db",db,
                           "--reader",reader,"--assets",ASSETS],
                           cwd=ROOT,stdout=subprocess.DEVNULL,stderr=subprocess.PIPE,
                           creationflags=subprocess.CREATE_NO_WINDOW) as process:
        try:
            wait_for(lambda: listener(number) or process.poll() is not None)
            assert process.poll() is None,process.stderr.read().decode() if process.poll() is not None else ""
            yield request(number)
        finally:
            process.terminate()
            process.wait(timeout=8)


def main():
    folder=Path(mkdtemp(prefix="growth-local-dispatch-",dir=ROOT/"state"))
    good,existing,stale=[folder/(n+".sqlite3") for n in ("good","existing","stale")]
    for db in (good,existing,stale):
        with sqlite3.connect((ROOT/"state/ops.sqlite3").as_uri()+"?mode=ro",uri=True) as official:
            with sqlite3.connect(db) as copy:
                official.backup(copy)
    now=datetime.now(CN)
    due=(now+timedelta(seconds=35)).replace(second=0,microsecond=0)
    if due<=now+timedelta(seconds=15):
        due+=timedelta(minutes=1)
    assert due.date()==now.date()
    day=due.date().isoformat()
    day_api=f"/api/days/{day}/role-work"
    sequence=["fixturegrow","fixturerename","fixtureexcluded","fixturemissing"]
    capture_fixture=folder/"capture-reader"
    stale_fixture=folder/"stale-reader"
    def sample(reader, when):
        scratch=reader/".scratch"
        scratch.mkdir(parents=True)
        with sqlite3.connect(scratch/"x_executor.sqlite3") as c:
            c.executescript("CREATE TABLE follow_action(handle TEXT, pressed_at REAL); CREATE TABLE meta(key TEXT,value TEXT);")
            c.execute("INSERT INTO follow_action VALUES (?,?)",("fixtureexcluded",when.timestamp()-20))
        def seen(uid):
            return {"state":"verified_follow_control","already_followed":False,"uid":uid,"rows":[
                {"id":str(1000+i),"reply":True,"peer":f"peer{i%3}","timestamp":(when-timedelta(minutes=i+1)).isoformat()}
                for i in range(6)]}
        proof={"schema":"yangmao.growth.visible.v1","account":"@ymtuanlive","observed_at":when.isoformat(),
            "coverage":"complete_visible_batch",
            "thread":{"url":"https://x.com/fixture/status/2126000000000000000","text":"AI 本地测试","sort":"latest_confirmed"},
            "replies":[{"url":f"https://x.com/{user}/status/{2126000000000000001+i}","text":"学到了","verified":True}
                       for i,user in enumerate(sequence)],
            "profiles":{"fixturegrow":seen("987001"),"fixturerename":seen("987001"),"fixtureexcluded":seen("987002")}}
        raw=json.dumps(proof,ensure_ascii=False).encode()
        (scratch/"workbench-growth-capture.json").write_bytes(raw)
        return sha256(raw).hexdigest()
    capture_sha=sample(capture_fixture,now)
    sample(stale_fixture,now-timedelta(days=1))
    assert (READ_ONLY_OLD/".scratch/falcon_firefox_worker.log").is_file()
    assert not (READ_ONLY_OLD/".scratch/workbench-growth-capture.json").exists(), "已有新实物，请按本次原件另验"
    numbers=[port(),port(),port()]
    with (
        server(good,capture_fixture,numbers[0]) as active,
        server(existing,READ_ONLY_OLD,numbers[1]) as blocked,
        server(stale,stale_fixture,numbers[2]) as outdated,
    ):
        for call in (active,blocked,outdated):
            card=next(t for t in call("GET",ADMIN)["tasks"] if t["id"]=="relationship_follow")
            assert card["online_hold"]["id"]==1 and card["online_hold"]["http_status"]==429,card
            card=call("POST",TRACK,{"action":"set_schedule","at":due.strftime("%H:%M"),"weekday":None,
                "expected_version":card["version"]})
            call("POST",TRACK,{"action":"set_enabled","enabled":True,"expected_version":card["version"]})
        v=active("GET",ADMIN+"/relationship-growth-policy")
        policy=v["policy"]
        policy["min_reply_percent"]=policy["min_reply_percent"]+1
        v=active("POST",ADMIN+"/relationship-growth-policy",
            {"action":"save","expected_version":v["version"],"policy":policy})
        def last(call):
            records=call("GET",TRACK+f"/runs?date={day}")
            return records[0] if records and records[0]["finished_at"] else None
        until=time.monotonic()+(due-datetime.now(CN)).total_seconds()+15
        while not all(runs:=[last(c) for c in (active,blocked,outdated)]):
            assert time.monotonic()<until,runs
            time.sleep(.35)
        dispatch,missing,history=runs
        assert dispatch["status"]=="partial" and dispatch["reason"]=="growth_assigned_partial",dispatch
        result=dispatch["result"]
        assert result["strategy_version"]==v["version"] and result["growth_evidence"]["sha256"]==capture_sha,result
        assert result["counts"]=={"considered":2,"assigned":1,"platform_actions":0},result
        assert {r["reason"] for r in result["skipped"]}=={"growth_target_already_dispatched",
            "legacy_batch_exclusion","profile_or_relationship_unconfirmed"},result
        assert missing["result"]["growth_evidence"]["reason"]=="capture_missing" and not missing["result"]["task_ids"],missing
        assert history["result"]["growth_evidence"]["reason"]=="capture_outside_business_day" and not history["result"]["task_ids"],history
        task,=result["task_ids"]
        exact=active("GET",day_api+f"/{task}")["task"]
        assert exact["fact"] is None and exact["relationship"]["target"]=="fixturegrow",exact
        assert exact["relationship"]["followback"]=="unknown" and "不授权关注" in exact["brief"]
        active("POST",day_api,{"action":"claim","id":task,"actor":"采集"})
        error=active("POST",day_api+f"/{task}/browser",{"action":"reserve","actor":"采集","lane":"x-follow",
            "object":"https://x.com/fixturegrow"},409)
        assert "访问停点" in error["error"],error
    with server(good,capture_fixture,numbers[0]) as resumed:
        time.sleep(1.3)
        assert last(resumed)==dispatch
        assert [t["id"] for t in resumed("GET",day_api)["tasks"] if t["relationship"] and t["relationship"]["target"]=="fixturegrow"]==[task]
    output=folder/"verification.json"
    output.write_text(json.dumps({"binary_sha256":sha256(BIN.read_bytes()).hexdigest(),
        "due":due.isoformat(),"positive_fixture":dispatch,"existing_source":missing,"stale_fixture":history,
        "hold":error,"restart_no_duplicate":True,
        "scope":"existing #1 429 and real source absence; fixture supplies positive DOM fields; no browser or X requests"},
        ensure_ascii=False,indent=2),encoding="utf-8")
    print(output)


if __name__=="__main__":
    main()
