import sqlite3, json
db = sqlite3.connect(r"J:\PigeonYang\yangmao-ops\state\ops.sqlite3")
db.row_factory = sqlite3.Row
rows = db.execute("SELECT id, task, purpose, day, fact, rev, state, due_at, intent_at, permalink, outcome, detail FROM browser_extension_jobs ORDER BY id").fetchall()
for r in rows:
    print(dict(r))
print("---auth---")
for r in db.execute("SELECT * FROM short_schedule_authorizations ORDER BY day, fact").fetchall():
    print(dict(r))
