import sqlite3, json
db = sqlite3.connect("file:J:/PigeonYang/yangmao-ops/state/ops.sqlite3?mode=ro", uri=True)
db.row_factory = sqlite3.Row
rows = db.execute("SELECT id, task, state, due_at, deadline, intent_at FROM browser_extension_jobs WHERE day='2026-12-01' AND state NOT IN ('confirmed','not_submitted') ORDER BY id").fetchall()
print("open 12-01 jobs:")
for r in rows: print(" ", dict(r))
rows = db.execute("SELECT id, task, state, due_at FROM browser_extension_jobs WHERE state='queued' ORDER BY due_at LIMIT 8").fetchall()
print("queued jobs:", [dict(r) for r in rows])
# today's authorizations
rows = db.execute("SELECT rowid, role_task, state, target_at FROM short_schedule_authorizations WHERE day='2026-12-01' ORDER BY rowid DESC LIMIT 6").fetchall()
print("auths 12-01:", [dict(r) for r in rows])
