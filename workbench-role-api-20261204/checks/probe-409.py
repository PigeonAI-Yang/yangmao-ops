import sqlite3
db=sqlite3.connect('file:state/ops.sqlite3?mode=ro',uri=True)
op='67a5838b6ea9f428d72b6d97b04e3ed821b42d5b0e62cf6b'
print('--- runs rows ---')
for r in db.execute("SELECT action,attempt,offered_at,finished_at,substr(coalesce(result,''),1,90) FROM article_transport_runs WHERE operation=? ORDER BY offered_at",(op,)):
    print(r)
print('--- task 8 ---')
for r in db.execute("SELECT id,day,state,assignee,dispatcher,kind,fact FROM role_work WHERE id=8"):
    print(r)
print('--- access stops any ---')
for t in db.execute("SELECT name FROM sqlite_schema WHERE type='table' AND name LIKE '%stop%'").fetchall():
    print('table:',t)
    for r in db.execute(f"SELECT * FROM {t[0]} LIMIT 5").fetchall():
        print(r)
print('--- receipts ---')
for r in db.execute("SELECT layout IS NOT NULL, preview IS NOT NULL, substr(coalesce(layout,''),1,100) FROM article_workbench_receipts WHERE task=8"):
    print(r)
print('--- browser_routing ---')
try:
    for r in db.execute("SELECT name FROM sqlite_schema WHERE type='table' AND name LIKE '%routing%'").fetchall(): print('routing table:',r)
except Exception as e: print(e)
db.close()
