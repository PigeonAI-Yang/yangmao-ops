import sqlite3, os
dst=r'checks/copy-preview-resume.sqlite3'
for suffix in ['','-shm','-wal']:
    p=dst+suffix
    if os.path.exists(p): os.remove(p)
src=sqlite3.connect('file:state/ops.sqlite3?mode=ro',uri=True)
out=sqlite3.connect(dst)
src.backup(out)
out.close(); src.close()
print('backup size:',os.path.getsize(dst))
db=sqlite3.connect(dst)
op='67a5838b6ea9f428d72b6d97b04e3ed821b42d5b0e62cf6b'
print('--- #8 transport runs ---')
for r in db.execute("SELECT action,attempt,task,offered_at,finished_at,substr(coalesce(result,''),1,140) FROM article_transport_runs WHERE operation=? ORDER BY action,attempt",(op,)):
    print(r)
print('--- #8 receipts cols ---')
for r in db.execute("SELECT task,layout IS NOT NULL,preview IS NOT NULL,reopened IS NOT NULL,intent_at IS NOT NULL,public IS NOT NULL,expected IS NULL FROM article_workbench_receipts WHERE task=8"):
    print(r)
print('--- #8 dispatch ---')
for r in db.execute("SELECT task,state,intent IS NOT NULL,due,carrier FROM x_local_dispatch WHERE task=8"):
    print(r)
print('--- driver ---')
print(db.execute("SELECT version,last_seen_at FROM article_transport_driver WHERE id=1").fetchall())
print('--- x_article dispatch enabled ---')
print(db.execute("SELECT name,enabled,controllable FROM task_admin WHERE name LIKE '%article%'").fetchall())
db.close()
