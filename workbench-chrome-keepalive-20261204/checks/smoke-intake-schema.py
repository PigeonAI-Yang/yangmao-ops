import sqlite3, json
c = sqlite3.connect("state/scratch-verify.sqlite3")
exists = c.execute("select count(*) from sqlite_master where name='x_list_intake_jobs'").fetchone()[0]
print("table exists:", bool(exists))
if exists:
    print("cols:", [r[1] for r in c.execute("pragma table_info(x_list_intake_jobs)")])
    print("rows:", c.execute("select count(*) from x_list_intake_jobs").fetchone()[0])
