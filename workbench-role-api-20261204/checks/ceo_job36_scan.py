import json
import sqlite3
from pathlib import Path

db = Path(r"J:\PigeonYang\yangmao-ops\state\ops.sqlite3")
con = sqlite3.connect(f"file:{db}?mode=ro", uri=True)
con.row_factory = sqlite3.Row


def q(sql, params=()):
    return [dict(r) for r in con.execute(sql, params).fetchall()]


def jprint(title, value):
    print(f"\n## {title}")
    print(json.dumps(value, ensure_ascii=False, indent=2, default=str))


for table in ["short_schedule_authorizations", "short_schedule_changes", "role_work", "role_work_events"]:
    try:
        rows = q(f"select rowid,* from {table} where rowid in (36,37,38) or task in (36,37,38) order by rowid")
    except sqlite3.Error as e:
        rows = {"error": str(e)}
    jprint(table, rows)

jprint(
    "job 11 full",
    q("select * from browser_extension_jobs where id=11"),
)
con.close()
