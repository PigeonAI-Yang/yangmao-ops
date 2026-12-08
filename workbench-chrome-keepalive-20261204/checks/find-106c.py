import sqlite3, json
con = sqlite3.connect('file:J:/PigeonYang/yangmao-ops/state/ops.sqlite3?mode=ro', uri=True)
hits = []
for t in con.execute("SELECT name FROM sqlite_master WHERE type='table'").fetchall():
    name = t[0]
    cols = [c[1] for c in con.execute("PRAGMA table_info([%s])" % name)]
    idcol = 'id' if 'id' in cols else ('rowid' if True else None)
    try:
        if 'id' in cols:
            rows = con.execute("SELECT * FROM [%s] WHERE id IN (106,107,108) LIMIT 5" % name).fetchall()
        else:
            rows = con.execute("SELECT * FROM [%s] WHERE rowid IN (106,107,108) LIMIT 5" % name).fetchall()
        if rows:
            hits.append((name, len(rows), cols[:6]))
    except Exception:
        pass
for h in hits:
    print(h)
