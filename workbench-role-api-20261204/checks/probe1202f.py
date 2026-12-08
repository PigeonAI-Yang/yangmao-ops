import sqlite3, json
db = sqlite3.connect('file:J:/PigeonYang/yangmao-ops/state/ops.sqlite3?mode=ro', uri=True)
db.row_factory = sqlite3.Row
print('=== x_list handoffs in flight ===')
try:
    rows = db.execute("SELECT * FROM x_list_handoffs WHERE state NOT IN ('done','failed','released','expired') LIMIT 5").fetchall()
    print(len(rows), [dict(r) for r in rows][:2])
except Exception as e: print(e)
print('=== growth/follow recent activity (any table like growth_observations) ===')
tables = [r[0] for r in db.execute("SELECT name FROM sqlite_master WHERE type='table'").fetchall()]
interesting = [t for t in tables if any(k in t for k in ('growth','follow','metric','list','night','relation'))]
print('tables:', interesting)
for t in interesting:
    try:
        rows = db.execute(f"SELECT COUNT(*) FROM {t}").fetchone()
        print(t, 'rows:', rows[0])
    except Exception as e: print(t, 'err')
db.close()
