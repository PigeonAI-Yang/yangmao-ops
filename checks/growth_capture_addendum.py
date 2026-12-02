"""Resume an actual regression fixture; exercise two changes, restart and disable."""
from copy import deepcopy
from hashlib import sha256
import json
from pathlib import Path
import sqlite3
from tempfile import mkdtemp
import time

from growth_local_dispatch import ADMIN, TRACK, BIN, ROOT, server
from operations import port
from firefox_draft import wait_for


def backup(source, target):
    with sqlite3.connect(source.as_uri()+"?mode=ro",uri=True) as old, sqlite3.connect(target) as copy:
        old.backup(copy)


def main():
    source=ROOT/"state/coo-growth-late-_yxcoqoe"
    folder=Path(mkdtemp(prefix="growth-capture-addendum-",dir=ROOT/"state"))
    db=folder/"copy.sqlite3"
    reader=folder/"reader"
    scratch=reader/".scratch"
    scratch.mkdir(parents=True)
    backup(source/"copy.sqlite3",db)
    backup(source/"reader/.scratch/x_executor.sqlite3",scratch/"x_executor.sqlite3")
    proof=json.loads((source/"verification.json").read_text(encoding="utf-8-sig"))
    source_capture=(source/"reader/.scratch/workbench-growth-capture.json").read_bytes()
    original_sha=sha256(source_capture).hexdigest()
    assert original_sha==proof["new_file_sha256"]
    capture=scratch/"workbench-growth-capture.json"
    base=json.loads(source_capture)
    day=base["observed_at"][:10]
    run_id=proof["initial"]["run_id"]
    path=f"/api/days/{day}/role-work"
    run_url=f"{ADMIN}/runs/{run_id}"
    num=port()

    def replace(raw):
        new=scratch/"incoming.json"
        new.write_bytes(raw)
        new.replace(capture)
        return sha256(raw).hexdigest()

    def increment(proof, handle, uid, reply):
        new=deepcopy(proof)
        new["replies"].append({"url":f"https://x.com/{handle}/status/{reply}","text":"学到了","verified":True})
        profile=deepcopy(base["profiles"]["fixturegrow"])
        profile["uid"]=uid
        new["profiles"][handle]=profile
        return new, json.dumps(new,ensure_ascii=False).encode()

    def latest(call):
        return call("GET",run_url)

    def wait_sha(call, digest):
        def check():
            result=latest(call)
            return result if result["finished_at"] and result["result"]["growth_evidence"]["sha256"]==digest else None
        return wait_for(check)

    def count_changes(call):
        return len([v for v in latest(call)["events"] if v["phase"]=="addendum"])

    with server(db,reader,num) as call:
        initial=latest(call)
        assert initial["reason"]=="growth_source_missing" and initial["result"]["task_ids"]==[],initial
        assert initial["result"]["growth_evidence"]["sha256"] is None
        assert count_changes(call)==0
        assert replace(source_capture)==original_sha
        first=wait_sha(call,original_sha)
        task_a,=first["result"]["new_task_ids"]
        assert first["result"]["task_ids"]==[task_a]
        assert first["started_at"]==initial["started_at"] and count_changes(call)==1
        call("POST",path,{"action":"claim","actor":"采集","id":task_a})
        stop=call("POST",f"{path}/{task_a}/browser",{"action":"reserve","actor":"采集","lane":"x-follow",
            "object":"https://x.com/fixturegrow"},409)
        assert "访问停点" in stop["error"],stop
        call("POST",path,{"action":"deliver","actor":"采集","id":task_a,"result":"隔离验证：本轮不操作账号"})
        call("POST",path,{"action":"receive","actor":"统筹","id":task_a})
        roles_before=call("GET",f"{path}/{task_a}")["task"]
        assert roles_before["state"]=="received"
        rules=call("GET",ADMIN+"/relationship-growth-policy")
        rules["policy"]["exclude_handle_parts"].append("secondgrow")
        saved=call("POST",ADMIN+"/relationship-growth-policy",
            {"action":"save","expected_version":rules["version"],"policy":rules["policy"]})
        assert saved["version"]>first["result"]["strategy_version"]

    with server(db,reader,num) as call:
        assert count_changes(call)==1
        next_proof,next_raw=increment(base,"secondgrow","9873456",2126000000000000112)
        second_sha=replace(next_raw)
        second=wait_sha(call,second_sha)
        task_b,=second["result"]["new_task_ids"]
        assert task_b!=task_a and second["result"]["task_ids"]==[task_a,task_b]
        assert second["result"]["strategy_version"]==first["result"]["strategy_version"]
        assert roles_before==call("GET",f"{path}/{task_a}")["task"]
        assert call("GET",f"{path}/{task_b}")["task"]["relationship"]["target"]=="secondgrow"
        assert any(row["target"]=="fixturegrow" and row["reason"]=="growth_target_already_dispatched"
                   for row in second["result"]["skipped"])
        assert count_changes(call)==2
        replace(source_capture)
        time.sleep(2.1)
        assert count_changes(call)==2
        assert latest(call)["result"]["growth_evidence"]["sha256"]==second_sha
        card=next(r for r in call("GET",ADMIN)["tasks"] if r["id"]=="relationship_follow")
        assert card["online_hold"]["id"]==1 and card["online_hold"]["http_status"]==429
        call("POST",TRACK,{"action":"set_enabled","enabled":False,"expected_version":card["version"]})
        _,third=increment(next_proof,"closedgrow","987990",2126000000000000222)
        third_sha=replace(third)
        time.sleep(2.1)
        assert count_changes(call)==2
    with server(db,reader,num) as call:
        time.sleep(1.2)
        assert count_changes(call)==2
        assert not any(t["relationship"] and t["relationship"]["target"]=="closedgrow"
                       for t in call("GET",path)["tasks"])
        saved_run=latest(call)
        audit=[v for v in saved_run["events"] if v["phase"]=="partial"]
        assert [v["data"]["result"]["growth_evidence"]["sha256"] for v in audit]==[None,original_sha,second_sha],audit
    output=folder/"verification.json"
    output.write_text(json.dumps({"binary_sha256":sha256(BIN.read_bytes()).hexdigest(),
        "original_case":source.name,"started_at":initial["started_at"],"run_id":run_id,
        "assigned_counts":[0,1,2],"first_received_unchanged":True,"first_task":task_a,"second_task":task_b,
        "same_slot_policy_version":first["result"]["strategy_version"],"saved_next_policy_version":saved["version"],
        "capture_sha256s":[None,original_sha,second_sha],"disabled_capture_rejected":third_sha,
        "online_stop":stop,"audit":audit,"scope":"original regression database copy / offline mock evidence / no X"},
        ensure_ascii=False,indent=2),encoding="utf-8")
    print(output)


if __name__=="__main__":
    main()
