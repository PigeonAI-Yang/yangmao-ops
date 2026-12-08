import sqlite3
db = sqlite3.connect(r"J:\PigeonYang\yangmao-ops\state\ops.sqlite3")
for name in ["browser_extension_jobs","short_schedule_authorizations"]:
    print("== schema:", name)
    for r in db.execute("SELECT sql FROM sqlite_master WHERE name=?", (name,)).fetchall():
        print(r[0])
