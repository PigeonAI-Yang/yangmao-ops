import sqlite3, json
con=sqlite3.connect(r'J:\PigeonYang\yangmao-ops\checks\copy-cover-resume.sqlite3')
rows=con.execute("SELECT id,day,task,rev,purpose,state,substr(package,1,600) FROM browser_extension_jobs WHERE task IN (20,30,31,32,33,34) ORDER BY id").fetchall()
for r in rows:
    print('job',r[0],'day',r[1],'task',r[2],'rev',r[3],'purpose',r[4],'state',r[5])
    print('  pkg:',r[6][:400])
con.close()
