"""Resume the original held review on copies of the COO's exact two databases."""
import json
import sqlite3
import time
from hashlib import sha256
from pathlib import Path
from tempfile import mkdtemp

from operations import port, request
from relationship_schedule import BIN, ROOT, server


def read(db, sql, args=()):
    with sqlite3.connect(db.resolve().as_uri()+"?mode=ro",uri=True) as c:
        return c.execute(sql,args).fetchall()


def main():
    source=ROOT/"state/coo-night-review-hold-c_lob5fr"
    folder=Path(mkdtemp(prefix="night-review-hold-fixed-",dir=ROOT/"state"))
    output={}
    for mode in ("control","hold"):
        original=source/(mode+".sqlite3")
        db=folder/original.name
        with sqlite3.connect(original.as_uri()+"?mode=ro",uri=True) as old, sqlite3.connect(db) as copy:
            old.backup(copy)
        get_run="SELECT id,started,status,reason,body FROM task_runs WHERE task='relationship_review'"
        get_stops="SELECT * FROM firefox_account_stops ORDER BY number"
        get_observations="SELECT * FROM relationship_observations ORDER BY seq"
        hold=read(db,get_stops)
        original_observations=read(db,get_observations)
        original_run,=read(db,get_run)
        assert original_run[2:4]==(("waiting","account_held") if mode=="hold" else ("success","assigned")),original_run
        number=port()
        call=request(number)
        day="2026-11-28"
        endpoint=f"/api/days/{day}/role-work"
        with server(db,number):
            until=time.monotonic()+8
            while True:
                after,=read(db,get_run)
                if after[2]=="success": break
                assert time.monotonic()<until,after
                time.sleep(.1)
            assert after[:2]==original_run[:2],after
            result=json.loads(after[4])
            assert result["counts"]=={"considered":1,"assigned":1,"platform_actions":0},result
            task_id,=result["task_ids"]
            task=call("GET",f"{endpoint}/{task_id}")["task"]
            assert task["state"]=="assigned" and task["assignee"]=="采集",task
            assert task["relationship"]["followback"]=="unknown" and "本单不授权取关" in task["brief"],task
            assert task["relationship"]["target"]=="kimi_moonshot",task
            round_,=call("GET",endpoint)["relationship_rounds"]
            assert round_["assigned"][0]["original_task"]==11,round_
            assert round_["platform_actions_by_scheduler"]==0
            admin=next(t for t in call("GET","/api/task-admin")["tasks"] if t["id"]=="relationship_review")
            if mode=="hold":
                assert admin["online_hold"]["id"]==1 and admin["online_hold"]["http_status"]==429,admin
                assert "本地到期派单照常" in admin["online_hold"]["affected"]
                call("POST",endpoint,{"action":"claim","actor":"采集","id":task_id})
                reserve=call("POST",f"{endpoint}/{task_id}/browser",
                    {"action":"reserve","actor":"采集","lane":"x-unfollow","object":"https://x.com/kimi_moonshot"},409)
                assert "访问停点" in reserve["error"],reserve
                unknown=call("POST",endpoint,{"action":"record_relationship","actor":"采集","id":task_id,
                    "observation":{"key":"counterexample-only","outcome":"unfollowed_manually",
                        "evidence":"仅隔离负例，未执行任何外部动作"}},409)
                assert "回关观察" in unknown["error"],unknown
                events=read(db,"SELECT body FROM task_run_events WHERE phase='resume' AND run=?",(after[0],))
                assert [json.loads(e[0])["trigger"] for e in events]==["online_hold_does_not_block_local_review"]
            else:
                assert "online_hold" not in admin,admin
                assert after==original_run
                events=[]
        with server(db,number):
            assert call("GET",f"{endpoint}/{task_id}")["task"]["id"]==task_id
            time.sleep(1.2)
        assert read(db,get_run)==[after]
        assert read(db,get_stops)==hold and read(db,get_observations)==original_observations
        assert read(db,"SELECT task FROM relationship_cases WHERE intent='unfollow_review' AND target='kimi_moonshot'")==[(task_id,)]
        assert not read(db,"SELECT * FROM firefox_slots WHERE task=?",(task_id,))
        output[mode]={"before":original_run[2:4],"after":after[2:4],"run_id":after[0],
            "task":task_id,"followback":task["relationship"]["followback"],"result":result,
            "resume_events":len(events),"online_hold":admin.get("online_hold"),"unchanged_after_restart":True}
    path=folder/"verification.json"
    path.write_text(json.dumps({"binary_sha256":sha256(BIN.read_bytes()).hexdigest(),
        "scope":"exact original fixture copies; localhost; no browser or external actions",**output},
        ensure_ascii=False,indent=2),encoding="utf-8")
    print(path)


if __name__=="__main__":
    main()
