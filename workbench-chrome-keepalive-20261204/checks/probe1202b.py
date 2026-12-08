import sqlite3, json
db = sqlite3.connect('file:J:/PigeonYang/yangmao-ops/state/ops.sqlite3?mode=ro', uri=True)
db.row_factory = sqlite3.Row
print('=== jobs queued/inflight right now ===')
rows = db.execute("SELECT id, day, task, due_at, deadline, state FROM browser_extension_jobs WHERE state IN ('queued','preparing','claimed') OR (state NOT IN ('confirmed','not_submitted','unknown') AND id>20)").fetchall()
for r in rows: print(dict(r))
print()
print('=== any jobs for 2026-12-02 ===')
rows = db.execute("SELECT id, day, task, due_at, state FROM browser_extension_jobs WHERE day='2026-12-02'").fetchall()
print(rows if rows else 'none')
print()
print('=== thread releases pending ===')
try:
    rows = db.execute("SELECT * FROM x_thread_releases LIMIT 5").fetchall()
    print('x_thread_releases rows:', len(rows))
except Exception as e:
    print('x_thread_releases:', e)
print()
print('=== article transport inflight ===')
rows = db.execute("SELECT operation, action, attempt, offered_at FROM article_transport_runs WHERE finished_at IS NULL").fetchall()
print(rows if rows else 'none')
db.close()
