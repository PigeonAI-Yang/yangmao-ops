import sqlite3, json
db = sqlite3.connect("file:J:/PigeonYang/yangmao-ops/state/ops.sqlite3?mode=ro", uri=True)
db.row_factory = sqlite3.Row
rows = db.execute("SELECT * FROM firefox_account_stops ORDER BY rowid DESC LIMIT 4").fetchall()
for r in rows: print("stop:", dict(r))
rows = db.execute("SELECT * FROM firefox_account_stop_scopes ORDER BY rowid DESC LIMIT 6").fetchall()
for r in rows: print("scope:", dict(r))
