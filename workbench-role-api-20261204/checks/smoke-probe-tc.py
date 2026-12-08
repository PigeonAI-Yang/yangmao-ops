import sqlite3, json
c = sqlite3.connect("state/scratch-verify.sqlite3")
cols = [r[1] for r in c.execute("pragma table_info(task_configs)")]
print("task_configs cols:", cols)
rows = c.execute("select * from task_configs").fetchall()
for r in rows:
    print(dict(zip(cols, r)))
