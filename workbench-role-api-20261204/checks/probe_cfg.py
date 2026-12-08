import sqlite3
db = sqlite3.connect(r"J:\PigeonYang\yangmao-ops\state\ops.sqlite3")
for r in db.execute("SELECT sql FROM sqlite_master WHERE name IN ('task_configs','browser_route_policy')").fetchall():
    print(r[0]); print('---')
print("task_configs rows:")
for r in db.execute("SELECT * FROM task_configs LIMIT 8").fetchall():
    print(str(r)[:200])
