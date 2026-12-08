"""Run the real managed review slot with the COO's targets and local protection fixtures."""
from datetime import datetime, timedelta
from hashlib import sha256
import json
from pathlib import Path
import sqlite3
from tempfile import mkdtemp
import time

from operations import CN, port, request
from relationship_schedule import BIN, ROOT, fixture_assignment, observe, server


ADMIN="/api/task-admin/relationship_review"
PERMANENT="markbaii"
CONTROL="fixturecontrol"
GRACE="fixturegrace"
LATE_GRACE="fixturelategr"
LATE_EXCLUSION="fixturelatekeep"


def main():
    folder=Path(mkdtemp(prefix="night-review-protection-",dir=ROOT/"state"))
    reference=ROOT/"state/coo-night-protection-el454uak/verification.json"
    prior=json.loads(reference.read_text(encoding="utf-8-sig"))
    assert prior["expected_held"]==PERMANENT and {a["target"] for a in prior["assigned"]}=={PERMANENT,CONTROL}
    db=folder/"work.sqlite3"
    reader=folder/"reader"
    scratch=reader/".scratch"
    scratch.mkdir(parents=True)
    grace=scratch/"firefox_nightly_review.sqlite3"
    manifest=scratch/"unfollow_final.json"
    manifest.write_text('{"excluded_recent":[],"big_v_keep":[]}',encoding="utf-8")
    with sqlite3.connect(grace) as old:
        old.execute("CREATE TABLE review_grace(handle TEXT PRIMARY KEY COLLATE NOCASE,until_at TEXT NOT NULL,actor TEXT NOT NULL,reason TEXT NOT NULL)")
    def put_grace(who, until):
        with sqlite3.connect(grace) as old:
            old.execute("INSERT OR REPLACE INTO review_grace VALUES(?,?,?,?)",
                (who,until.isoformat(),"隔离统筹","隔离宽限样本"))
    today=datetime.now(CN).date()
    day=(today-timedelta(days=1)).isoformat()
    former=(today-timedelta(days=2)).isoformat()
    path=f"/api/days/{day}/role-work"
    number=port()
    call=request(number)
    targets=(PERMANENT,CONTROL,GRACE,LATE_GRACE,LATE_EXCLUSION)
    with server(db,number,["--reader",reader]) as pid:
        with sqlite3.connect(db) as current:
            current.executemany("INSERT INTO snapshots VALUES (?, '{}',1)",[(day,),(former,)])
        follow={}
        for target in targets:
            task=fixture_assignment(call,former,target)
            follow[target]=task
            earlier=f"/api/days/{former}/role-work"
            call("POST",earlier,{"action":"deliver","id":task,"actor":"采集","result":"隔离关注回执"})
            call("POST",earlier,{"action":"receive","id":task,"actor":"统筹"})
        now=datetime.now(CN)
        due=(now+timedelta(seconds=25)).replace(second=0,microsecond=0)
        if due<=now+timedelta(seconds=9):
            due+=timedelta(minutes=1)
        assert due.date()==today
        put_grace(CONTROL,due-timedelta(seconds=1))
        put_grace(GRACE,due+timedelta(hours=5))
        with sqlite3.connect(db) as current:
            current.execute("UPDATE relationship_observations SET at=? WHERE outcome='followed_manually'",
                ((due-timedelta(hours=26)).isoformat(),))
        settings=next(t for t in call("GET","/api/task-admin")["tasks"] if t["id"]=="relationship_review")
        config=call("POST",ADMIN,{"action":"set_schedule","at":due.strftime("%H:%M"),"weekday":None,
            "expected_version":settings["version"]})
        call("POST",ADMIN,{"action":"set_enabled","enabled":True,"expected_version":config["version"]})
        assert call("GET",path)["relationship_rounds"]==[]
        end=time.monotonic()+(due-datetime.now(CN)).total_seconds()+17
        while not (rows:=call("GET",path)["relationship_rounds"]):
            assert time.monotonic()<end
            time.sleep(.2)
        review,=rows
        assert review["kind"]=="unfollow_review" and datetime.fromisoformat(review["checked_at"])>=due
        assigned={row["target"]:row["task"] for row in review["assigned"]}
        skipped={row["target"]:row for row in review["skipped"]}
        assert set(assigned)=={CONTROL,LATE_GRACE,LATE_EXCLUSION} and set(skipped)=={PERMANENT,GRACE},review
        assert skipped[PERMANENT]["reason"]=="legacy_permanent_exclusion"
        assert skipped[GRACE]["reason"]=="legacy_review_grace" and skipped[GRACE]["protected_until"]
        assert review["platform_actions_by_scheduler"]==0
        # A previously created or hand-entered review cannot circumvent the live guard.
        old_task=fixture_assignment(call,day,PERMANENT,intent="unfollow_review",observed=False)
        for task in [*assigned.values(),old_task]:
            call("POST",path,{"action":"claim","id":task,"actor":"采集"})
            assert call("GET",f"{path}/{task}")["task"]["relationship"]["followback"]=="unknown"
        unknown=observe(call,day,assigned[CONTROL],"unfollowed_manually",409)
        assert "回关观察" in unknown["error"],unknown
        for task in [*assigned.values(),old_task]:
            observe(call,day,task,"no_followback_observed")
        put_grace(LATE_GRACE,datetime.now(CN)+timedelta(hours=6))
        manifest.write_text(json.dumps({"excluded_recent":[],"big_v_keep":["@FixtureLateKeep"]}),encoding="utf-8")
        rejects={}
        for target,task,code in [(PERMANENT,old_task,"legacy_permanent_exclusion"),
            (LATE_GRACE,assigned[LATE_GRACE],"legacy_review_grace"),
            (LATE_EXCLUSION,assigned[LATE_EXCLUSION],"legacy_keep_list")]:
            response=observe(call,day,task,"unfollowed_manually",409)
            assert code in response["error"],response
            rejects[target]=response
        observe(call,day,assigned[CONTROL],"unfollowed_manually")
        assert any(r["outcome"]=="unfollowed_manually" for r in
            call("GET",f"{path}/{assigned[CONTROL]}")["task"]["relationship"]["observations"])
        managed,=call("GET",ADMIN+f"/runs?date={day}")
        assert managed["result"]["counts"]=={"considered":5,"assigned":3,"platform_actions":0},managed
    with server(db,number,["--reader",reader]):
        assert call("GET",path)["relationship_rounds"]==[review]
        rec=observe(call,day,assigned[LATE_GRACE],"unfollowed_manually",409)
        assert rec==rejects[LATE_GRACE]
    with sqlite3.connect(db) as current, sqlite3.connect(grace.resolve().as_uri()+"?mode=ro",uri=True) as legacy:
        saved=current.execute("SELECT target FROM relationship_observations WHERE outcome='unfollowed_manually'").fetchall()
        assert saved==[(CONTROL,)],saved
        assert not current.execute("SELECT count(*) FROM firefox_slots").fetchone()[0]
        assert legacy.execute("SELECT count(*) FROM review_grace").fetchone()==(3,)
    proof=folder/"verification.json"
    proof.write_text(json.dumps({"binary_sha256":sha256(BIN.read_bytes()).hexdigest(),
        "scope":"isolated managed wall clock, local recorded outcomes only, no browser",
        "prior_counterexample":str(reference),"pid":pid,"due":due.isoformat(),"review":review,"managed":managed,
        "unknown_before_evidence":unknown,"manual_rejections":rejects,"unfollow_records":saved,
        "unchanged_on_restart":True},ensure_ascii=False,indent=2),encoding="utf-8")
    print(proof)


if __name__=="__main__":
    main()
