import sqlite3, json
con=sqlite3.connect(r'checks/copy-cover-resume.sqlite3')
try:
    rows=con.execute("SELECT name FROM sqlite_master WHERE type='table' AND name LIKE '%task%'").fetchall()
    print('task tables:',[r[0] for r in rows])
except Exception as e: print(e)
for t in ['task_admin','browser_work_holds','account_holds']:
    try:
        rows=con.execute(f"SELECT * FROM {t} LIMIT 10").fetchall()
        print(t, rows[:6])
    except Exception as e: print(t,'ERR',str(e)[:80])
con.close()
