import sqlite3
db = sqlite3.connect("file:J:/PigeonYang/yangmao-ops/state/ops.sqlite3?mode=ro", uri=True)
db.row_factory = sqlite3.Row
cols = [r["name"] for r in db.execute("PRAGMA table_info(role_work)").fetchall()]
print("role_work cols:", cols)
r = db.execute("SELECT * FROM role_work WHERE id=210").fetchone()
d = dict(r)
print({k: str(d[k])[:60] for k in ("id","title","assignee","dispatcher") if k in d})
r = db.execute("SELECT actor, role_task FROM short_schedule_authorizations WHERE rowid=26").fetchone()
print("auth 26:", dict(r) if r else None)
