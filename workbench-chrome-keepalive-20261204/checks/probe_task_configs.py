import sqlite3
db = sqlite3.connect("target/article-line-3d2f0f28-candidate/verify/formal-copy.sqlite3")
cols = [x[0] for x in db.execute("SELECT name FROM pragma_table_info('task_configs')")]
print("task_configs cols:", cols)
for r in db.execute("SELECT * FROM task_configs"):
    print({c: v for c, v in zip(cols, r)})
db.close()
