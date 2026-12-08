import sqlite3
db = sqlite3.connect(r"J:\PigeonYang\yangmao-ops\state\ops.sqlite3")
db.row_factory = sqlite3.Row
r = db.execute("SELECT receipt, lease, granted_at, deadline, engine, rev, actor FROM browser_extension_jobs WHERE id=4").fetchall()[0]
print("lease:", r["lease"], "deadline:", r["deadline"], "granted:", r["granted_at"], "rev:", r["rev"])
print()
# search any table rows mentioning permalink of invideo
target = "2127214887860613490"
for tname, col in [("browser_extension_preparation_events","detail")]:
    try:
        rows = db.execute(f"SELECT * FROM browser_extension_preparation_events WHERE job=4").fetchall()
        for x in rows:
            print("prep_evt", str(dict(x))[:300])
    except Exception as e:
        print("err", e)
# posts table? check schema names
tbls = [t[0] for t in db.execute("SELECT name FROM sqlite_master WHERE type='table'").fetchall()]
print()
print("tables with 'pub' or 'x_':", [t for t in tbls if "pub" in t or t.startswith("x_")])
