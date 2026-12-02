import sqlite3, json
db = sqlite3.connect('file:J:/PigeonYang/yangmao-ops/state/ops.sqlite3?mode=ro', uri=True)
db.row_factory = sqlite3.Row
print('=== pending schedule authorizations (state=authorized) ===')
rows = db.execute("SELECT * FROM short_schedule_authorizations WHERE state='authorized'").fetchall()
for r in rows:
    d = dict(r)
    for k in list(d.keys()):
        if isinstance(d[k], str) and len(d[k]) > 90: d[k] = d[k][:90]+'...'
    print(json.dumps(d, ensure_ascii=False))
print()
print('=== extension_dispatch state ===')
rows = db.execute("SELECT * FROM short_schedule_authorizations WHERE state='extension_dispatch'").fetchall()
print(f'{len(rows)} rows in extension_dispatch')
print()
print('=== x_dispatch queued ===')
try:
    rows = db.execute("SELECT * FROM x_local_dispatch WHERE state='queued'").fetchall()
    print('x_local_dispatch queued:', len(rows))
except Exception as e: print('xld:', e)
db.close()
