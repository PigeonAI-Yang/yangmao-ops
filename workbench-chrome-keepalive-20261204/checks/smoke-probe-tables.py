import sqlite3, json
c = sqlite3.connect("state/scratch-verify.sqlite3")
for row in c.execute("select name from sqlite_master where type='table' and name like '%task%'"):
    print(row[0])
try:
    rows = c.execute("select * from task_admin_cards limit 3").fetchall()
    print("task_admin_cards rows:", rows[:2])
except Exception as e:
    print("task_admin_cards err:", e)
for t in [r[0] for r in c.execute("select name from sqlite_master where type='table'").fetchall() if 'admin' in r[0] or 'dispatch' in r[0]]:
    print(t, [r[1] for r in c.execute(f"pragma table_info({t})")])
