import sqlite3, json
db = sqlite3.connect("file:J:/PigeonYang/yangmao-ops/state/ops.sqlite3?mode=ro", uri=True)
db.row_factory = sqlite3.Row
# access stops for x-short
try:
    tables = [r["name"] for r in db.execute("SELECT name FROM sqlite_master WHERE type='table' AND name LIKE '%stop%'").fetchall()]
    print("stop tables:", tables)
except Exception as e:
    print(e)
rows = db.execute("SELECT * FROM browser_access_stops ORDER BY rowid DESC LIMIT 6").fetchall()
for r in rows:
    print(dict(r))
