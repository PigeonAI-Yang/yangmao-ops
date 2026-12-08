import sqlite3
db = sqlite3.connect("file:J:/PigeonYang/yangmao-ops/state/ops.sqlite3?mode=ro", uri=True)
db.row_factory = sqlite3.Row
cols = [r["name"] for r in db.execute("PRAGMA table_info(browser_extension_preparation_events)").fetchall()]
print("events cols:", cols)
cols2 = [r["name"] for r in db.execute("PRAGMA table_info(browser_extension_regrants)").fetchall()]
print("regrants cols:", cols2)
# verify sqlite version / json_extract availability
print("sqlite version:", sqlite3.sqlite_version)
r = db.execute("SELECT json_extract('{\"a\":1}','$.a') v").fetchone()
print("json_extract ok:", r["v"])
