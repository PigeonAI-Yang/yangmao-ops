import json
import sqlite3
from pathlib import Path

db = Path(r"J:\PigeonYang\yangmao-ops\state\ops.sqlite3")
con = sqlite3.connect(f"file:{db}?mode=ro", uri=True)
con.row_factory = sqlite3.Row


def rows(sql, params=(), limit=None):
    cur = con.execute(sql, params)
    out = [dict(r) for r in cur.fetchall()]
    if limit is not None:
        return out[:limit]
    return out


def show(title, value):
    print(f"\n## {title}")
    if isinstance(value, str):
        print(value)
    else:
        print(json.dumps(value, ensure_ascii=False, indent=2, default=str))


tables = [r["name"] for r in rows("select name from sqlite_master where type='table' order by name")]
show("tables", tables)

for table in tables:
    if any(k in table.lower() for k in ["browser_extension", "article", "thread", "publish", "handoff", "stop", "relationship", "x_list", "task_run"]):
        show(f"schema {table}", rows(f"pragma table_info({table})"))

for table in tables:
    if table == "browser_extension_jobs":
        show("browser_extension_jobs latest", rows(f"select * from {table} order by id desc limit 20"))
    elif table == "firefox_effective_stops":
        show("firefox_effective_stops", rows(f"select * from {table} order by id desc limit 20"))
    elif "article" in table.lower():
        try:
            show(f"{table} latest", rows(f"select * from {table} order by rowid desc limit 10"))
        except sqlite3.Error as e:
            show(f"{table} error", str(e))

con.close()
