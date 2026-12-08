"""Verify read-only cross-day queue and original-task detail on a live-store copy."""
import json
import sqlite3
from hashlib import sha256
from pathlib import Path
from tempfile import mkdtemp
from urllib.parse import parse_qs, urlsplit

from operations import BIN, ROOT, port, request, server

YESTERDAY = "2026-11-28"
TODAY = "2026-11-29"
CATALOG = "/api/role-work/open"


def work_tables(db):
    with sqlite3.connect(db) as c:
        return [c.execute(f"SELECT * FROM {table} ORDER BY rowid").fetchall()
                for table in ("role_work", "role_work_events", "role_work_packages")]


def main():
    folder = Path(mkdtemp(prefix="open-role-work-", dir=ROOT/"state"))
    db = folder/"localhost.sqlite3"
    with sqlite3.connect((ROOT/"state/ops.sqlite3").as_uri()+"?mode=ro",uri=True) as original:
        with sqlite3.connect(db) as copy:
            original.backup(copy)
    before = work_tables(db)
    num = port()
    get = request(num)
    with server(db,num):
        assert get("GET",f"/api/days/{TODAY}/role-work")["tasks"] == []
        real = get("GET",CATALOG)
        by_id = {row["id"]:row for row in real["tasks"]}
        for task in (8,12):
            row = by_id[task]
            assert row["day"] == YESTERDAY and row["state"] == "claimed",row
            assert row["next_role"] == row["assignee"] == "统筹" and row["next_action"] == "deliver",row
            links=parse_qs(urlsplit(row["href"]).query)
            assert links=={"date":[YESTERDAY],"view":["work"],"task":[str(task)]}
            exact=get("GET",row["detail_url"])
            original_rows=get("GET",f"/api/days/{YESTERDAY}/role-work")["tasks"]
            assert exact["date"]==YESTERDAY and exact["task"]==next(t for t in original_rows if t["id"]==task)
            get("GET",f"/api/days/{TODAY}/role-work/{task}",status=404)
        assert get("GET",CATALOG)==real
    assert work_tables(db)==before

    # Only the isolated copy receives these test rows. The read path must work
    # when a task exists on a day with no material snapshot.
    empty_day = "2026-12-01"
    with sqlite3.connect(db) as c:
        assert c.execute("SELECT 1 FROM snapshots WHERE day=?",(empty_day,)).fetchone() is None
        ids={}
        for state in ("assigned","delivered","received"):
            ids[state]=c.execute("""INSERT INTO role_work
                (day,request_key,kind,title,brief,dispatcher,assignee,recipient,state,created_at)
                VALUES (?,?,'interaction',?,'本机对照','统筹','采集','统筹',?,'2026-12-01T00:01:00+08:00')
                """,(empty_day,state,state,state)).lastrowid
    before = work_tables(db)
    with server(db, num):
        observations={t["state"]:t for t in get("GET",CATALOG)["tasks"] if t["day"]==empty_day}
        assert set(observations)=={"assigned","delivered"},observations
        assert (observations["assigned"]["next_action"],observations["assigned"]["next_role"])==("claim","采集")
        delivered=observations["delivered"]
        assert (delivered["next_action"],delivered["next_role"])==("receive","统筹")
        assert get("GET",delivered["detail_url"])["task"]["id"]==ids["delivered"]
        assert get("GET",f"/api/days/{empty_day}/role-work/{ids['received']}")["task"]["state"]=="received"
    assert work_tables(db)==before
    output=folder/"verification.json"
    output.write_text(json.dumps({"binary_sha256":sha256(BIN.read_bytes()).hexdigest(),
        "today_tasks":[],"existing_open":real["tasks"],"no_snapshot_fixture":observations,
        "completed_directly_readable":True,"source_and_copy_tasks_untouched_by_get":True,
        "scope":"localhost; desktop task focus is a front-end contract"},ensure_ascii=False,indent=2),encoding="utf-8")
    print(output)


if __name__=="__main__":
    main()
