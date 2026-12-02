import sqlite3, json
db = sqlite3.connect(r"J:\PigeonYang\yangmao-ops\state\ops.sqlite3")
db.row_factory = sqlite3.Row
for t in ("browser_extension_reconcile_retries","browser_extension_regrants","browser_extension_input_resumptions"):
    try:
        rows = db.execute(f"SELECT * FROM {t}").fetchall()
        print(t, len(rows))
        for r in rows[-5:]:
            print("  ", str(dict(r))[:500])
    except Exception as e:
        print(t, "err", e)
