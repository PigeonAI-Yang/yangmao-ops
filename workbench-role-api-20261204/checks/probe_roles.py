import sqlite3
db = sqlite3.connect(r"J:\PigeonYang\yangmao-ops\state\ops.sqlite3")
for r in db.execute("SELECT sql FROM sqlite_master WHERE name IN ('role_work','role_work_packages')").fetchall():
    print(r[0]); print('---')
print("publish tasks 11-29:")
for r in db.execute("SELECT id,day,fact,kind,assignee,state,substr(title,1,40) FROM role_work WHERE day='2026-11-29' ORDER BY id").fetchall():
    print(r)
