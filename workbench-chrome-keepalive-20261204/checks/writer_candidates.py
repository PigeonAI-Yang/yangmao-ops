"""Replay Topaz and Filmora through their own candidate topic and draft keys."""
from hashlib import sha256
from pathlib import Path
from tempfile import mkdtemp
import json
import sqlite3

from operations import ROOT, port, request
from role_versions import BIN, local_server


def main():
    repro=json.loads((ROOT/"state/coo-ui-handoff-20261129/writer-ready-current-day.json").read_text(encoding="utf-8"))
    today="2026-11-29"
    api=f"/api/days/{today}"
    folder=Path(mkdtemp(prefix="writer-candidate-check-",dir=ROOT/"state"))
    db=folder/"verification.sqlite3"
    with sqlite3.connect((ROOT/"state/ops.sqlite3").as_uri()+"?mode=ro",uri=True) as source,sqlite3.connect(db) as copy:
        source.backup(copy)
        before=copy.execute("SELECT * FROM draft_versions WHERE day<? ORDER BY day,fact,channel,rev",(today,)).fetchall()
    number=port()
    call=request(number)
    with local_server(db,number):
        day=call("GET",api)
        inbox=next(r for r in day["inbox"] if r["id"]=="candidate-ready")
        examined={}
        for row in repro["rows"]:
            key=row["candidate"]
            data=call("GET",f"{api}/topics/{key}")["source"]
            assert data["writable"] and data["id"]==key and data["candidate"]["id"]==key and key in inbox["candidate_ids"]
            assert data["title"]==row["title"] and data["historical_fact_ref"]["id"]==row["fact"]
            evidence=call("GET",data["evidence_url"]).decode("utf-8-sig")
            assert key in evidence and data["title"] in evidence
            examined[key]={"title":data["title"],"today_evidence":data["evidence_url"],
                "history":data["historical_fact_ref"],"source":data}
        topaz="C-20261129-01"
        filmora="C-20261129-05"
        a,b=(examined[k]["source"] for k in (topaz,filmora))
        assert a["historical_fact"]==b["historical_fact"] and a["historical_fact"]["id"]=="P-20261121-14"
        archived=call("GET",a["historical_fact"]["evidence_url"]).decode("utf-8-sig")
        assert "P-20261121-14" in archived and "Filmora" in archived and "Topaz" in archived
        assert "$199→$99" in a["body"] and "$79.99" in b["body"] and a["body"]!=b["body"]
        for key,source in ((topaz,a),(filmora,b)):
            url=f"{api}/drafts/{key}/web"
            payload={"title":source["title"],"body":"工作台隔离试稿：\n"+source["body"],"expected_revision":0}
            draft=call("PUT",url,payload)
            assert draft["fact"]==key and draft["revision"]==1 and draft["source"]["id"]==key
            assert call("PUT",url,payload)==draft
            call("POST",url+"/workflow",{"action":"approve","revision":1})
        drafts=call("GET",api)["drafts"]
        a,b=[next(d for d in drafts if d["fact"]==key and d["channel"]=="web") for key in (topaz,filmora)]
        assert a["revision"]==b["revision"]==1 and a["body"]!=b["body"]
        assert not any(d["fact"]=="P-20261121-14" for d in drafts)
        assert not any(f["id"]=="P-20261121-14" for f in call("GET",api)["facts"])
        call("GET",f"/api/days/2026-11-28/topics/{filmora}",status=404)
        call("PUT",f"{api}/drafts/{topaz}/web",{"title":"应被挡住","body":"旧版覆盖","expected_revision":0},409)
        call("GET",f"{api}/topics/P-20261129-01")
    with sqlite3.connect(db) as reader:
        assert before==reader.execute("SELECT * FROM draft_versions WHERE day<? ORDER BY day,fact,channel,rev",(today,)).fetchall()
        assert reader.execute("SELECT count(*) FROM snapshots WHERE day='2026-11-21'").fetchone()==(0,)
    proof={"binary_sha256":sha256(BIN.read_bytes()).hexdigest(),"original_repro":repro["origin"],
        "candidate_ids":inbox["candidate_ids"],"checked":examined,
        "drafts":{d["fact"]:{"revision":d["revision"],"title":d["title"],"channel":d["channel"],
            "body_sha256":sha256(d["body"].encode()).hexdigest()} for d in (a,b)},
        "historical_versions_unchanged":True,"historical_snapshot_clones":0,"stale_revision_refused":True}
    (folder/"verification.json").write_text(json.dumps(proof,ensure_ascii=False,indent=2),encoding="utf-8")
    print(folder/"verification.json")


if __name__=="__main__":
    main()
