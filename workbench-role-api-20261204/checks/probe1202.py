import sqlite3, json
db = sqlite3.connect('file:J:/PigeonYang/yangmao-ops/state/ops.sqlite3?mode=ro', uri=True)
db.row_factory = sqlite3.Row
print('=== recent browser_extension_jobs (id 14+) ===')
rows = db.execute("SELECT id, day, task, purpose, due_at, deadline, claimed_at, intent_at, state, receipt FROM browser_extension_jobs WHERE id>=14 ORDER BY id").fetchall()
for row in rows:
    d = dict(row)
    rec = d.pop('receipt')
    if rec:
        try:
            j = json.loads(rec)
            d['receipt'] = {k: j.get(k) for k in ('state','reason','permalink','stop','stage') if j.get(k) is not None}
        except Exception:
            d['receipt'] = str(rec)[:100]
    print(json.dumps(d, ensure_ascii=False))
print()
print('=== driver/versions ===')
for row in db.execute("SELECT * FROM article_transport_driver"):
    print('article driver:', dict(row))
db.close()
