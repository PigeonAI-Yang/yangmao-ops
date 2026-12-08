import sqlite3, json, datetime
db = sqlite3.connect(r"J:\PigeonYang\yangmao-ops\state\ops.sqlite3")
db.row_factory = sqlite3.Row
for t in ("growth_browser_batches","growth_browser_observations","growth_browser_threads","growth_browser_artifacts","relationship_browser_reads","relationship_rounds","relationship_cases"):
    try:
        rows = db.execute(f"SELECT * FROM {t} ORDER BY rowid DESC LIMIT 5").fetchall()
        print("==", t, len(db.execute(f"SELECT COUNT(*) FROM {t}").fetchone()), "total ==")
        for r in rows:
            d = dict(r)
            print("  ", {k: str(v)[:120] for k,v in d.items()})
    except Exception as e:
        print(t, "err", e)
    print()
