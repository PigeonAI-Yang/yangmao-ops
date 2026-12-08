import sqlite3
db = sqlite3.connect("file:J:/PigeonYang/yangmao-ops/state/ops.sqlite3?mode=ro", uri=True)
db.row_factory = sqlite3.Row
r = db.execute("SELECT id, kind, state, assignee FROM role_work WHERE id=210").fetchone()
print("task 210:", dict(r))
r = db.execute("SELECT id, kind, state, assignee FROM role_work WHERE id=206").fetchone()
print("task 206:", dict(r))
