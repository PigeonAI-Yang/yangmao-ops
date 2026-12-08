import sqlite3
c = sqlite3.connect("state/scratch-verify.sqlite3")
c.execute("INSERT OR REPLACE INTO task_configs VALUES('x_list_intake',1,'',NULL,1,'2026-11-30T00:00:00+08:00')")
c.execute("DELETE FROM x_list_intake_jobs")
c.commit()
print("fixed:", c.execute("SELECT * FROM task_configs WHERE task='x_list_intake'").fetchall())
