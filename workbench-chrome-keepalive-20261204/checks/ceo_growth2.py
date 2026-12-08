import sqlite3, json
db = sqlite3.connect(r"J:\PigeonYang\yangmao-ops\state\ops.sqlite3")
db.row_factory = sqlite3.Row
for t in ("growth_chrome_samples","growth_browser_threads","growth_policy_versions"):
    rows = db.execute(f"SELECT * FROM [{t}] ORDER BY rowid DESC LIMIT 3").fetchall()
    print(f"== {t} ==")
    for r in rows:
        d = {k: (str(v)[:150] if v is not None else None) for k,v in dict(r).items()}
        print(json.dumps(d, ensure_ascii=False, indent=1)[:1200])
    print()
db.close()
