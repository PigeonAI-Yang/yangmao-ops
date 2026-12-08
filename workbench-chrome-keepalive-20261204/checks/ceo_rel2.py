import sqlite3, json
db = sqlite3.connect(r"J:\PigeonYang\yangmao-ops\state\ops.sqlite3")
db.row_factory = sqlite3.Row
for t in ("growth_browser_batches","growth_browser_observations","growth_browser_threads","growth_browser_artifacts","relationship_browser_reads","relationship_manual_actions","relationship_unfollow_approvals"):
    try:
        n = db.execute(f"SELECT COUNT(*) FROM {t}").fetchone()[0]
        print("==", t, n, "rows ==")
        rows = db.execute(f"SELECT * FROM {t} ORDER BY rowid DESC LIMIT 4").fetchall()
        for r in rows:
            print("  ", json.dumps(dict(r), ensure_ascii=False)[:500])
    except Exception as e:
        print(t, "err", e)
    print()
