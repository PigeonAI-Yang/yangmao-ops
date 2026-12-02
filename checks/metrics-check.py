import sqlite3, json
db = sqlite3.connect("file:J:/PigeonYang/yangmao-ops/state/ops.sqlite3?mode=ro", uri=True)
db.row_factory = sqlite3.Row
tables = [r["name"] for r in db.execute("SELECT name FROM sqlite_master WHERE type='table' AND (name LIKE '%metric%' OR name LIKE '%post%')").fetchall()]
print("metric tables:", tables)
for t in tables:
    try:
        rows = db.execute(f"SELECT * FROM {t} ORDER BY rowid DESC LIMIT 3").fetchall()
        for r in rows:
            print(t, ":", {k: str(v)[:70] for k, v in dict(r).items()})
    except Exception as e:
        print(t, "err:", e)
