import sqlite3, json
db = sqlite3.connect("file:J:/PigeonYang/yangmao-ops/state/ops.sqlite3?mode=ro", uri=True)
db.row_factory = sqlite3.Row
cols = [r["name"] for r in db.execute("PRAGMA table_info(short_schedule_authorizations)").fetchall()]
print("cols:", cols)
rows = db.execute("SELECT rowid, role_task, state, substr(platform_evidence,1,80) ev, target_at FROM short_schedule_authorizations ORDER BY rowid DESC LIMIT 4").fetchall()
for x in rows: print("auth:", dict(x))
