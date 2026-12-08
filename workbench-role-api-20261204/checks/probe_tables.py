import sqlite3
db = sqlite3.connect(r"J:\PigeonYang\yangmao-ops\state\ops.sqlite3")
for r in db.execute("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").fetchall():
    print(r[0])
