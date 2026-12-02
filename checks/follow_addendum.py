"""Verify editorial material increments cannot create growth tasks without reply evidence."""
from datetime import datetime
from pathlib import Path
from tempfile import mkdtemp
import json
import sqlite3
import time

from operations import CN, ROOT, port, request, server


def main():
    sample=ROOT/"state/coo-follow-addendum-yw8ckqpk"
    root=Path(mkdtemp(dir=ROOT/"state",prefix="follow-addendum-"))
    db=root/"addendum.sqlite3"
    with sqlite3.connect((sample/"copy.sqlite3").as_uri()+"?mode=ro",uri=True) as source, sqlite3.connect(db) as copy:
        source.backup(copy)
        row=copy.execute("""SELECT id,business_day,status FROM task_runs
            WHERE task='relationship_follow' AND status='partial'""").fetchone()
        run,day,status=row
        assert day==datetime.now(CN).date().isoformat() and status=="partial"
        assert copy.execute("SELECT rev FROM snapshots WHERE day=?",(day,)).fetchone()==(2,)
    number=port()
    call=request(number)
    base="/api/task-admin"
    task=base+"/relationship_follow"
    detail=f"{base}/runs/{run}"

    def wait_revision(version):
        for _ in range(20):
            current=call("GET",detail)
            if current["result"].get("snapshot_revision")==version and current["finished_at"]:
                return current
            time.sleep(.25)
        raise AssertionError("Expected increment missing")

    def rows():
        result=call("GET",f"/api/days/{day}/role-work")
        assigned={t["id"] for t in result["tasks"] if t.get("relationship")}
        rounds=[r["snapshot_revision"] for r in result["relationship_rounds"] if r["kind"]=="follow_candidate"]
        return rounds,assigned

    with server(db, number) as first:
        second=wait_revision(2)
        assert [x["data"]["snapshot_revision"] for x in second["events"] if x["phase"]=="addendum"]==[2]
        assert second["status"]=="partial" and second["reason"]=="growth_source_missing"
        assert second["result"]["counts"]["assigned"]==0
        assert second["result"]["strategy_version"]==0
        rounds,assigned=rows()
        assert rounds==[1,2] and not assigned

    with sqlite3.connect(db) as copy:
        copy.execute("UPDATE snapshots SET rev=3 WHERE day=?",(day,))
    with server(db, number) as resumed:
        time.sleep(2.1)
        third=call("GET",detail)
        after_replay,unchanged=rows()
        assert after_replay==[1,2] and assigned==unchanged
        assert third["reason"]=="growth_source_missing" and third["events"]==second["events"]
        current=next(t for t in call("GET",base)["tasks"] if t["id"]=="relationship_follow")
        call("POST",task,{"action":"set_enabled","enabled":False,"expected_version":current["version"]})
        with sqlite3.connect(db) as copy:
            copy.execute("UPDATE snapshots SET rev=4 WHERE day=?",(day,))
        time.sleep(2.1)
        assert rows()==(after_replay,assigned)
        assert len(call("GET",task+"/runs"))==1
        assert call("GET",detail)["events"]==third["events"]

    result={"scope":"same real 9-card material replay in separate DB, no online access",
        "initial_snapshot":1,"pids":[first,resumed],"shared_run_id":run,"revision_2_gap":second["result"],
        "revision_3_editorial_not_reclassified":True,"revision_4_disabled":True,"events":third["events"]}
    out=root/"verification.json"
    out.write_text(json.dumps(result,ensure_ascii=False,indent=2),encoding="utf-8")
    print(out)


if __name__=="__main__":
    main()
