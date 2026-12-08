"""Replay the recorded 11/29 access stops through the real native archive CLI."""
from hashlib import sha256
from pathlib import Path
from tempfile import mkdtemp
import json
import os
import sqlite3
import subprocess
import time

ROOT=Path(__file__).resolve().parents[1]
SITE=ROOT.parent/"yangmao-web"
BIN=Path(os.environ.get("YANGMAO_OPS_TEST_BIN",ROOT/"target/relationship-parity/debug/yangmao-ops.exe"))
DAY="2026-11-29"


def replay(db,plan,site,*options):
    command=[str(BIN),"morning","start","--date",DAY,"--db",str(db),"--site",str(site),"--round-plan",str(plan),*options]
    started=subprocess.run(command,cwd=ROOT,capture_output=True,encoding="utf-8",timeout=30)
    assert started.returncode==0,started.stderr
    launch=json.loads(started.stdout)
    deadline=time.monotonic()+45
    while time.monotonic()<deadline:
        status=subprocess.run([BIN,"morning","status","--date",DAY,"--db",db],
            cwd=ROOT,capture_output=True,encoding="utf-8",timeout=10,check=True)
        final=json.loads(status.stdout)
        if final["state"]=="partial":
            break
        assert final["state"]!="reconcile",final
        time.sleep(.25)
    else:
        raise AssertionError("归档工作进程未返回")
    actual=Path(final["evidence"])
    result=json.loads(actual.read_text(encoding="utf-8"))
    return command,launch,actual,result


def main():
    old=ROOT/"state/coo-archive-held-morning-ipgaripl"
    previous=json.loads((old/"morning"/DAY/"1-round.json").read_text(encoding="utf-8"))
    folder=Path(mkdtemp(prefix="morning-archive-hold-",dir=ROOT/"state"))
    db=folder/"archive.sqlite3"
    plan=folder/"round.json"
    plan.write_bytes((old/"round.json").read_bytes())
    run=SITE/"docs/operations/runs"/DAY/"first-pass/morning"
    sources={name:run/name for name in ("receipt.json","w2-checks.json")}
    original_hashes={name:sha256(p.read_bytes()).hexdigest() for name,p in sources.items()}
    summary,checks=(json.loads(p.read_text(encoding="utf-8-sig")) for p in sources.values())
    command,launch,actual,result=replay(db,plan,SITE)
    assert result["mode"]=="archive" and result["settled"]==result["required"]==18
    assert result["result"]=="partial" and not result["selection_allowed"] and not result["native_production_complete"]
    old_rows={row["source"]:row for row in previous["stages"]}
    x={row["id"]:row for row in summary["stages"] if row["kind"]=="x"}
    expected={**x,"routine-search":checks["routine-search"]}
    seen=[]
    unchanged=[]
    with sqlite3.connect(db) as c:
        for stage in result["stages"]:
            source=stage["source"]
            before=old_rows[source]
            if source not in expected:
                assert stage["state"]==before["state"] and stage.get("raw")==before.get("raw"),(stage,before)
                unchanged.append({"source":source,"state":stage["state"],"original_count":len(stage.get("raw",[]))})
                continue
            assert before["state"]=="partial" and stage["state"]=="archive_access_hold",(stage,before)
            hold=stage["access_hold"]
            assert hold["id"]==1 and hold["account"]=="@ymtuanlive" and hold["reason"]=="rate_limit"
            assert hold["source_task"]==8 and hold["not_before"] is None and stage["fixture"] is False
            assert not stage["original_request_sent"] and not stage["new_request"] and not stage["new_coverage_claim"]
            assert "window_count" not in stage and "window_ids" not in stage
            [raw_id]=stage["raw"]
            raw,mode=c.execute("SELECT body,mode FROM native_round_materials WHERE day=? AND id=?",
                (DAY,raw_id)).fetchone()
            witness=json.loads(raw)
            assert mode=="archive" and witness["date"]==DAY and witness["source"]==source
            assert witness["original_record"]==expected[source] and witness["access_hold"]==hold
            assert witness["original_request_sent"] is False
            seen.append({"source":source,"before":before["reason"],"after":stage["state"],"evidence":raw_id,"hold":hold})
    assert len(seen)==7 and len(unchanged)==11
    assert original_hashes=={name:sha256(p.read_bytes()).hexdigest() for name,p in sources.items()}
    missing_site=folder/"missing-site"
    missing_run=missing_site/"docs/operations/runs"/DAY/"first-pass/morning"
    missing_run.mkdir(parents=True)
    first=summary["stages"][0]
    missing_first={name:first[name] for name in ("id","kind","source")}
    missing_first["status"]="partial"
    (missing_run/"receipt.json").write_text(json.dumps({**summary,"stages":[missing_first]}),encoding="utf-8")
    _,_,missing_receipt,missing=replay(missing_site/"missing.sqlite3",plan,missing_site,"--round-limit","1")
    [missing_stage]=[row for row in missing["stages"] if row["state"]!="not_run"]
    assert missing_stage["state"]=="partial" and missing_stage["reason"]=="缺名单原件"
    assert "access_hold" not in missing_stage and "raw" not in missing_stage
    evidence={"binary_sha256":sha256(BIN.read_bytes()).hexdigest(),"day":DAY,"command":command,
        "launch":launch,"round":str(actual),"source_sha256":original_hashes,"held":seen,
        "unchanged":unchanged,"missing_control":{"receipt":str(missing_receipt),"stage":missing_stage},
        "new_online_requests":0,"selection_allowed":False}
    target=folder/"verification.json"
    target.write_text(json.dumps(evidence,indent=2,ensure_ascii=False),encoding="utf-8")
    print(target)


if __name__=="__main__":
    main()
