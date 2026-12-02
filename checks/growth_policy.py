"""Apply the original growth policy to the saved Firefox log without platform actions."""
from hashlib import sha256
from pathlib import Path
from tempfile import mkdtemp
import json

from operations import ROOT, BIN, port, server, request


def main():
    folder=Path(mkdtemp(prefix="growth-policy-",dir=ROOT/"state"))
    db=folder/"copy.sqlite3"
    n=port()
    get=request(n)
    api="/api/task-admin/relationship-growth-policy"
    original="/api/days/2026-11-28/relationship-parity"
    with server(db,n) as first:
        default=get("GET",api)
        report=get("GET",original)
        score=report["growth"]
        assert (score["scored_observations"],score["other_observations"],score["mismatches"])==(1066,330,0)
        assert score["log_sha256"]=="d4594278dec883b354807316e619f46c51c45ac4bd214828407e7cb55d2bdfe8"
        assert report["historical_night"]["run"]==8 and report["historical_night"]["total"]==44
        assert report["historical_night"]["manual_batches"][0]["run"]==9
        current=get("GET","/api/days/2026-11-29/relationship-parity")["current_night_preview"]
        assert current["uid_before_protections"]=={"missing_from_ledger":13,"resolved_from_same_second":5},current
        candidate={**default["policy"],"min_reply_percent":58}
        get("POST",api,{"action":"save","expected_version":0,"policy":{**candidate,"min_reply_percent":101}},status=400)
        edited=get("POST",api,{"action":"save","expected_version":0,"policy":candidate})
        assert edited["version"]==1
        get("POST",api,{"action":"restore_defaults","expected_version":0},status=409)
        change=get("GET",original)["growth"]
        assert change["policy_version"]==1 and change["count_changed_with_current_policy"]>0
        sample=next(v for v in change["profile_scores"] if v["handle"]=="jayintechinfo" and v["replies"]==7 and v["sampled"]==12)
        assert sample["recomputed"]=="low_visible_reply_share" and sample["current_policy_verdict"]=="high",sample
    with server(db,n) as restarted:
        assert get("GET",api)["version"]==1
        restored=get("POST",api,{"action":"restore_defaults","expected_version":1})
        assert restored["version"]==2 and restored["policy"]==default["policy"]
        assert get("GET",original)["growth"]["count_changed_with_current_policy"]==0
    out=folder/"verification.json"
    out.write_text(json.dumps({"binary":sha256(BIN.read_bytes()).hexdigest(),"verified_original_observations":score["scored_observations"],
        "other_states":score["other_states"],"mismatches":score["mismatches"],"version_after_change":1,"changed":change["count_changed_with_current_policy"],
        "sample":sample,"pids":[first,restarted],"restored_version":2,"legacy_batch":report["historical_night"],
        "cutoff_preview":current,"platform_actions":0},ensure_ascii=False,indent=2),encoding="utf-8")
    print(out)


if __name__=="__main__":
    main()
