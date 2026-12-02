import sqlite3
con=sqlite3.connect(r'J:\PigeonYang\yangmao-ops\checks\copy-cover-resume.sqlite3')
rows=con.execute("SELECT * FROM task_configs").fetchall()
cols=con.execute("PRAGMA table_info(task_configs)").fetchall()
names=[c[1] for c in cols]
for r in rows:
    d=dict(zip(names,r))
    print(str(d)[:220])
con.close()
