import sqlite3, json, sys
sys.stdout.reconfigure(encoding='utf-8')
db = sqlite3.connect(r'J:\PigeonYang\yangmao-ops\state\ops.sqlite3')
db.row_factory = sqlite3.Row
# queue job 6 -> task 31 (发布单). Find how the job binds the revision.
r = db.execute("select * from browser_extension_jobs where id=6").fetchone()
print('job6 keys:', [k for k in r.keys()])
for k in r.keys():
    v = str(r[k])[:200]
    if k in ('receipt',): continue
    print(k, '=', v)
