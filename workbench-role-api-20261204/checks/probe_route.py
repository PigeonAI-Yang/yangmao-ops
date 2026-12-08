import sqlite3
con=sqlite3.connect(r'J:\PigeonYang\yangmao-ops\checks\copy-cover-resume.sqlite3')
for t in ('browser_routing','browser_routes','browser_desktop_routes'):
    try:
        rows=con.execute(f"SELECT * FROM {t}").fetchall()
        cols=con.execute(f"PRAGMA table_info({t})").fetchall()
        print(t,[c[1] for c in cols])
        for r in rows: print(' ',str(r)[:200])
    except Exception as e: print(t,'ERR',e)
con.close()
