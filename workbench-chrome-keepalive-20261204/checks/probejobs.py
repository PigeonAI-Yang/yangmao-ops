import sqlite3
con=sqlite3.connect(r'checks/copy-cover-resume.sqlite3')
cols=con.execute("PRAGMA table_info(browser_extension_jobs)").fetchall()
print('cols:',[c[1] for c in cols])
row=con.execute("SELECT * FROM browser_extension_jobs WHERE purpose='publish' ORDER BY id DESC LIMIT 1").fetchone()
if row:
    print('sample row len:',len(row))
    names=[c[1] for c in cols]
    for n,v in zip(names,row):
        print(n,'=',str(v)[:120])
con.close()
