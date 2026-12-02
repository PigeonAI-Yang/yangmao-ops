import sqlite3, os
dst=r'checks/copy-preview-verify.sqlite3'
src=sqlite3.connect('file:state/ops.sqlite3?mode=ro',uri=True)
out=sqlite3.connect(dst)
src.backup(out); out.close(); src.close()
db=sqlite3.connect('file:'+dst+'?mode=ro',uri=True)
print('--- x_local_dispatch task 8 ---')
try:
    rows=db.execute("SELECT task,day,state,due,carrier,intent IS NOT NULL FROM x_local_dispatch WHERE task=8").fetchall()
    print(rows if rows else 'NO ROWS')
except Exception as e: print('err',e)
print('--- all rows count ---')
try: print(db.execute("SELECT count(*) FROM x_local_dispatch").fetchone())
except Exception as e: print('err',e)
print('--- creation transport candidates (draft create journal pending) ---')
try:
    print(db.execute("SELECT count(*) FROM firefox_draft_create_journal").fetchone())
except Exception as e: print('err',e)
db.close()
