import sqlite3
db = sqlite3.connect("file:J:/PigeonYang/yangmao-ops/state/ops.sqlite3?mode=ro", uri=True)
db.row_factory = sqlite3.Row
rows = db.execute("SELECT id, actor, task FROM browser_extension_jobs ORDER BY id DESC LIMIT 4").fetchall()
for r in rows: print("job actor:", dict(r))
r = db.execute("SELECT assignee, dispatcher, role, title FROM role_work WHERE id=210").fetchone()
print("task 210:", dict(r) if r else None)
r = db.execute("SELECT actor FROM short_schedule_authorizations WHERE rowid=26").fetchone()
print("auth 26 actor:", dict(r) if r else None)
