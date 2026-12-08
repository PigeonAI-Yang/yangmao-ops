import sqlite3, json
con=sqlite3.connect('file:J:/PigeonYang/yangmao-ops/state/ops.sqlite3?mode=ro',uri=True)
for t in ['x_thread_releases','x_thread_segments','role_work','role_work_packages','draft_versions','drafts']:
    try:
        cols=[r[1] for r in con.execute(f"PRAGMA table_info({t})")]
        cnt=con.execute(f"SELECT count(*) FROM {t}").fetchone()[0]
        print(t, cnt, 'rows |', ','.join(cols[:14]))
    except Exception as e:
        print(t,'ERR',e)
print('--- any thread channel rows?')
for q in ["SELECT count(*) FROM drafts WHERE channel='x_thread'","SELECT count(*) FROM draft_versions WHERE channel='x_thread'"]:
    print(q, con.execute(q).fetchone()[0])
print('--- role_work publish tasks sample:')
rows=con.execute("SELECT id,day,kind,assignee,state,fact FROM role_work WHERE kind='publish' AND fact IS NOT NULL LIMIT 3").fetchall()
for r in rows: print(r)
print('--- packages sample:')
rows=con.execute("SELECT task_id,seq,kind,substr(channel,1,20) FROM role_work_packages LIMIT 3").fetchall() if 'role_work_packages' else []
try:
    rows=con.execute("SELECT * FROM role_work_packages LIMIT 1").fetchall()
    cols=[d[0] for d in con.execute("SELECT * FROM role_work_packages LIMIT 1").description]
    print('pkg cols:',cols)
except Exception as e: print('pkg err',e)
con.close()
