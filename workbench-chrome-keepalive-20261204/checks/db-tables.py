import sqlite3, json
con = sqlite3.connect('file:J:/PigeonYang/yangmao-ops/state/ops.sqlite3?mode=ro', uri=True)
print("browser_extension_jobs max id:", con.execute("SELECT max(id) FROM browser_extension_jobs").fetchone()[0])
# look for any table with ids in 106-108 range referencing extension or receipts
for t in con.execute("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").fetchall():
    name = t[0]
    try:
        mx = con.execute("SELECT count(*) FROM [%s]" % name).fetchone()[0]
        print(name, mx)
    except Exception as e:
        print(name, "err")
