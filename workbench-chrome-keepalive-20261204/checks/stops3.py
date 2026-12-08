import sqlite3
db = sqlite3.connect("file:J:/PigeonYang/yangmao-ops/state/ops.sqlite3?mode=ro", uri=True)
db.row_factory = sqlite3.Row
# effective stops view: check uncleared stops for @ymtuanlive
try:
    rows = db.execute("SELECT number, scope, reason, at, cleared_at FROM firefox_effective_stops WHERE account='@ymtuanlive' AND cleared_at IS NULL").fetchall()
    print("uncleared effective stops:", [dict(r) for r in rows])
except Exception as e:
    print("view err:", e)
