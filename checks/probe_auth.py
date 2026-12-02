import sqlite3, json
con=sqlite3.connect(r'J:\PigeonYang\yangmao-ops\checks\copy-cover-resume.sqlite3')
cols=con.execute("PRAGMA table_info(short_schedule_authorizations)").fetchall()
print('auth cols:',[c[1] for c in cols])
rows=con.execute("SELECT * FROM short_schedule_authorizations LIMIT 4").fetchall()
for r in rows: print(' ',str(r)[:300])
# real packages fingerprint/revision/fact for tasks 33,31,30
for tid in (33,31,30):
    pkg=con.execute("SELECT package FROM browser_extension_jobs WHERE task=? AND purpose='publish' ORDER BY id DESC LIMIT 1",(tid,)).fetchone()
    if pkg:
        p=json.loads(pkg[0])
        print('task',tid,'fact',p.get('fact'),'rev',p.get('revision'),'fp',str(p.get('fingerprint'))[:24],'media?',bool(p.get('media') and p['media'].get('id')))
con.close()
