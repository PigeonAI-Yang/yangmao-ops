import sqlite3, json
con=sqlite3.connect(r'J:\PigeonYang\yangmao-ops\checks\copy-cover-resume.sqlite3')
rows=con.execute("SELECT day,id,assignee,state,substr(title,1,40) FROM role_work WHERE kind='publish' AND state='claimed'").fetchall()
print('claimed publish rows:',len(rows))
for r in rows[:10]: print(' ',r)
cols=con.execute("PRAGMA table_info(task_admin)").fetchall()
print('task_admin cols:',[c[1] for c in cols])
try:
    allrows=con.execute("SELECT * FROM task_admin").fetchall()
    print('task_admin rows count:',len(allrows))
    names=[c[1] for c in cols]
    for r in allrows:
        d=dict(zip(names,r))
        if 'short' in str(d).lower() or d.get('task')=='x' or d.get('kind')=='x':
            print('  ',str(d)[:250])
except Exception as e: print(e)
con.close()
