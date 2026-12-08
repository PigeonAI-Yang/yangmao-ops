import sqlite3, json
db = sqlite3.connect(r"J:\PigeonYang\yangmao-ops\state\ops.sqlite3")
db.row_factory = sqlite3.Row
# find all events for job 4 after intent, including submitted/readback evidence tables
tbls = [t[0] for t in db.execute("SELECT name FROM sqlite_master WHERE type='table'").fetchall()]
print("all extension-ish tables:")
for t in tbls:
    if "extension" in t or "composer" in t or "identity" in t or "resump" in t:
        try:
            rows = db.execute(f"SELECT * FROM {t}").fetchall()
            hits = [dict(r) for r in rows if str(dict(r).get("job",""))=="4" or "job" not in dict(r)]
            print(t, "total", len(rows), "job4 rows", sum(1 for r in rows if str(dict(r).get("job",""))=="4"))
        except Exception as e:
            print(t, "err", e)
# submitted evidence might be inside a json column elsewhere; grep receipts/events for permalink fragment
frag = "2127214887860613490"
for t in tbls:
    cols = [c[1] for c in db.execute(f"PRAGMA table_info({t})").fetchall()]
    textcols = [c for c in cols if c in ("body","detail","receipt","pkg","payload","result","output")]
    for c in textcols:
        try:
            rows = db.execute(f"SELECT rowid FROM {t} WHERE {c} LIKE '%{frag}%'").fetchall()
            if rows: print("HIT", t, c, len(rows))
        except Exception:
            pass
