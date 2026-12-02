import sqlite3, json
db = sqlite3.connect("file:J:/PigeonYang/yangmao-ops/state/ops.sqlite3?mode=ro", uri=True)
db.row_factory = sqlite3.Row
cols = [r["name"] for r in db.execute("PRAGMA table_info(relationship_follow_queue)").fetchall()]
print("fq cols:", cols)
# sample unknown rows with timestamps
tc = "updated_at" if "updated_at" in cols else cols[-1]
rows = db.execute(f"SELECT * FROM relationship_follow_queue WHERE state='unknown' ORDER BY rowid DESC LIMIT 4").fetchall()
for r in rows:
    d = dict(r)
    print({k: d[k] for k in list(d)[:8]})
