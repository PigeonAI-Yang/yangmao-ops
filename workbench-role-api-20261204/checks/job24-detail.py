import sqlite3, json
db = sqlite3.connect("file:J:/PigeonYang/yangmao-ops/state/ops.sqlite3?mode=ro", uri=True)
db.row_factory = sqlite3.Row
r = db.execute("SELECT id, task, day, state, purpose, rev FROM browser_extension_jobs WHERE id=24").fetchone()
print("job24:", dict(r))
rec = db.execute("SELECT receipt FROM browser_extension_jobs WHERE id=24").fetchone()["receipt"]
d = json.loads(rec) if rec else {}
print("receipt keys:", list(d.keys()))
print("permalink:", d.get("permalink"), "| published_at:", d.get("published_at"), "| narrow_stops:", len(d.get("narrow_stops", [])))
