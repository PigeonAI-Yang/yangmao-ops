import sqlite3, json
db = sqlite3.connect(r"J:\PigeonYang\yangmao-ops\state\ops.sqlite3")
db.row_factory = sqlite3.Row
tables = [x[0] for x in db.execute("SELECT name FROM sqlite_master WHERE type='table'").fetchall()]
gt = [t for t in tables if any(s in t for s in ("growth","follow","sampling","sample"))]
print("growth-ish tables:", gt)
for t in gt:
    try:
        n = db.execute(f"SELECT COUNT(*) FROM [{t}]").fetchone()[0]
        print(t, n)
    except Exception as e: print(t, "err", e)
# growth task runs today
try:
    rows = db.execute("SELECT * FROM task_runs ORDER BY id DESC LIMIT 4").fetchall()
    for r in rows:
        d = dict(r)
        print("task_run:", {k: str(v)[:60] for k,v in d.items() if k in ("id","task_key","task","state","status","day","created_at","note","detail","summary")})
except Exception as e: print("task_runs err", e)
db.close()
