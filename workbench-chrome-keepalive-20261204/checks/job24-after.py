import sqlite3, json
db = sqlite3.connect("file:J:/PigeonYang/yangmao-ops/state/ops.sqlite3?mode=ro", uri=True)
db.row_factory = sqlite3.Row
r = db.execute("SELECT id, state, receipt FROM browser_extension_jobs WHERE id=24").fetchone()
d = json.loads(r["receipt"]) if r["receipt"] else {}
print("state:", r["state"])
print("receipt keys:", sorted(d.keys()))
for k in ("permalink","published_at","author","reason","stage","media_count","media_verified","verified_at"):
    if k in d: print(k, "=", str(d[k])[:120])
# check platform evidence on schedule authorization
rows = db.execute("SELECT name FROM sqlite_master WHERE type='table' AND name LIKE '%schedule%'").fetchall()
print("schedule tables:", [x["name"] for x in rows])
