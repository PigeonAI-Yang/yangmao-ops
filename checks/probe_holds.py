import sqlite3
con=sqlite3.connect(r'J:\PigeonYang\yangmao-ops\checks\copy-cover-resume.sqlite3')
tables=[r[0] for r in con.execute("SELECT name FROM sqlite_master WHERE type='table'").fetchall()]
cand=[t for t in tables if 'hold' in t or 'stop' in t or 'access' in t]
print('hold-ish tables:',cand)
for t in cand:
    rows=con.execute(f"SELECT * FROM {t}").fetchall()
    cols=con.execute(f"PRAGMA table_info({t})").fetchall()
    print(t,[c[1] for c in cols],'rows',len(rows))
    for r in rows[:5]: print(' ',str(r)[:250])
con.close()
