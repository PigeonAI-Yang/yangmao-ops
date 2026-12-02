"""Read the three real handoffs through the workbench using a copy of its database."""
from hashlib import sha256
import json
from pathlib import Path
import shutil
import sqlite3
import subprocess
from tempfile import mkdtemp

from operations import BIN, ROOT, SITE, port, request, server

TODAY = "2026-11-29"
PRIOR = "2026-11-28"
POST = "https://x.com/ymtuanlive/status/2126322833676792270"
ROLE_TASK = f"/api/days/{PRIOR}/role-work/6"
PROOF = ROOT/"state/coo-ui-handoff-20261129"
SCR = Path(f"docs/operations/runs/{TODAY}/script.md")
EPISODE = Path(f"video/episodes/{TODAY}/revisions")


def digest(path):
    return sha256(path.read_bytes()).hexdigest()


def load(path):
    return json.loads(path.read_text(encoding="utf-8-sig"))


def rows(db):
    with sqlite3.connect(db.resolve().as_uri()+"?mode=ro",uri=True) as con:
        return {table:con.execute(f"SELECT * FROM {table} ORDER BY rowid").fetchall()
                for table in ("role_work","role_work_events","topic_feedback","draft_versions","relationship_rounds","task_runs")}


def main():
    root=Path(mkdtemp(prefix="readonly-handoff-",dir=ROOT/"state"))
    db=root/"workbench.sqlite3"
    with sqlite3.connect((ROOT/"state/ops.sqlite3").as_uri()+"?mode=ro",uri=True) as c, sqlite3.connect(db) as copy:
        c.backup(copy)
    initial=rows(db)
    observed=load(PROOF/"weekly-topic-task6-readback.json")
    duties=load(PROOF/"follow-duty-handoff-0930.json")
    evidence={}
    sources=[SITE/SCR,SITE/f"docs/operations/runs/{PRIOR}/close.md"]
    for version in ("daily-v1","daily-v2"):
        sources.extend(SITE/EPISODE/version/k for k in ("script.txt","script-zh-hant.txt","审看说明.txt"))
    original_sha={path.relative_to(SITE).as_posix():digest(path) for path in sources}
    number=port()
    with server(db,number):
        call=request(number)
        day=call("GET",f"/api/days/{TODAY}")
        item=next(r for r in day["inbox"] if r.get("kind")=="daily_script")
        summary=item["daily_script"]
        assert item["role"]=="日报写手" and not item["fact_ids"]
        assert summary["scope"]=="original_read_only" and summary["current_revision"]=="daily-v2"
        assert not summary["production_allowed"] and "/publish" not in summary["receipt"]["href"]
        assert call("GET",item["source_href"])==(SITE/SCR).read_bytes()
        assert original_sha[SCR.as_posix()]==summary["receipt"]["sha256"]
        first,rewritten,current=summary["versions"]
        assert first["state"]=="withdrawn_initial" and first["revision"]=="daily-v1"
        assert first["availability"]=="decision_only_previous_bytes_unavailable" and first["files"]==[]
        assert "统筹退回" in first["decision_status"] and "未交制作" in first["decision_status"]
        assert rewritten["state"]=="returned" and rewritten["revision"]=="daily-v1"
        assert current["state"]=="awaiting_review" and current["revision"]=="daily-v2"
        assert "待站主共审" in current["decision_status"] and "未交制作" in current["decision_status"]
        for version in (rewritten,current):
            assert not version["production_allowed"]
            assert {file["id"] for file in version["files"]}=={"zh-cn","zh-hant","review"}
            for file in version["files"]:
                path=SITE/EPISODE/version["revision"]/file["name"]
                assert call("GET",file["href"])==path.read_bytes()
                assert file["sha256"]==digest(path)
                if version is current:
                    assert file["recorded_hash_matches"] is True
                else:
                    assert file["recorded_hash_matches"] is None
        stale=current["files"][0]["href"].rsplit("/",1)[0]+"/"+"0"*64
        call("GET",stale,status=404)
        xcopy=digest(SITE/EPISODE/"daily-v2/english-x-copy.txt")
        call("GET",f"/api/days/{TODAY}/daily-script/daily-v2/english-x-copy/{xcopy}",status=404)
        cli=subprocess.run([BIN,"inbox","--date",TODAY,"--port",str(number)],cwd=ROOT,
                           capture_output=True,check=True,timeout=15).stdout
        assert item in json.loads(cli)
        evidence["daily_script"]=item

        historical=call("GET",f"/api/days/{PRIOR}")["insights"]["current_week"]
        finished=day["insights"]["last_completed_week"]
        assert (historical["start"],historical["end"])==("2026-11-22","2026-11-28")
        assert historical==finished and historical["week_complete"]
        assert not historical["observed_decisions"],historical
        reviewed,=historical["editorial_followups"]
        assert reviewed["fact"] is None and not reviewed["reader_reply_verified"]
        assert reviewed["kind"]=="editorial_followup" and reviewed["publication"]==POST
        assert reviewed["original_task"]["href"]==f"/?date={PRIOR}&view=work&task=6"
        assert reviewed["original_task"]["api_href"]==ROLE_TASK
        original=call("GET",reviewed["original_task"]["api_href"])["task"]
        assert original["state"]=="received" and original["result"]==observed["original_work"]["result"]
        assert reviewed["decision"]==original["result"].split("给写手的下一步：",1)[1]
        assert reviewed["observation"]["source"]==original["artifact"]
        assert reviewed["observation"]["label"]=="帖子查看" and reviewed["observation"]["value"]==569
        assert reviewed["observed_at"]=="2026-11-28T19:13:59+08:00"
        assert not day["insights"]["current_week"]["editorial_followups"]
        assert not any(POST==r.get("publication") for r in call("GET",f"/api/days/{PRIOR}")["followups"])
        call("GET","/api/days/2026-11-27/topics/P-20261127-08",status=404)
        evidence["weekly"]={"window":[historical["start"],historical["end"]],
                            "editorial_followups":historical["editorial_followups"],
                            "reader_feedback_decisions":historical["observed_decisions"]}

        tasks=call("GET","/api/task-admin")
        growth=next(t for t in tasks["tasks"] if t["id"]=="relationship_follow")
        roles=growth["responsibilities"]
        assert roles["execution"]["owner"]=="采集"
        assert roles["oversight"]["owner"]==roles["recovery"]["owner"]=="统筹"
        outcome=growth["growth_handoff"]
        assert outcome["source_status"]=="source_not_connected" and outcome["eligible"] is None
        assert outcome["assigned"]==outcome["platform_actions"]==0
        assert outcome["started_at"]==duties["started"] and outcome["diagnostic_href"]=="/api/task-admin/runs/2"
        raw_run=call("GET",outcome["diagnostic_href"])
        assert raw_run["run_id"]==duties["run"] and raw_run["reason"]==duties["outcome"]
        assert raw_run["responsibilities"]==roles and raw_run["growth_handoff"]==outcome
        assert growth["online_hold"]==duties["online_hold"]
        evidence["growth"]={"responsibilities":roles,"outcome":outcome,"run":raw_run,"hold":growth["online_hold"]}
    assert rows(db)==initial,"Business records changed during the read-only checks"

    # A changed copy cannot use the original reviewed hash or stale link.
    fixture=root/"altered-site"
    rel=EPISODE/"daily-v2/script.txt"
    for source in (SCR,rel):
        target=fixture/source
        target.parent.mkdir(parents=True,exist_ok=True)
        shutil.copyfile(SITE/source,target)
    with (fixture/rel).open("ab") as f:
        f.write(b"\nUnreviewed fixture change\n")
    number=port()
    with server(db,number,fixture):
        call=request(number)
        changed=next(r["daily_script"] for r in call("GET",f"/api/days/{TODAY}")["inbox"] if r.get("kind")=="daily_script")
        current=next(r for r in changed["versions"] if r["current"])
        altered=next(f for f in current["files"] if f["id"]=="zh-cn")
        assert altered["href"] is None and altered["recorded_hash_matches"] is False
        assert current["availability"]=="incomplete" and not current["production_allowed"]
        original=next(f for f in summary["versions"][-1]["files"] if f["id"]=="zh-cn")
        call("GET",original["href"],status=404)
    assert rows(db)==initial
    assert all(digest(SITE/path)==sha for path,sha in original_sha.items())
    report=root/"verification.json"
    report.write_text(json.dumps({"binary_sha256":digest(BIN),"scope":"loopback plus read-only original files and SQLite backup",
        "artifact_sha256":original_sha,"handoff":evidence,"hash_drift_probe":altered,
        "original_and_business_records_unchanged":True},ensure_ascii=False,indent=2),encoding="utf-8")
    print(report)


if __name__=="__main__":
    main()
