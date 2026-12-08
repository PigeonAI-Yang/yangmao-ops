import sqlite3
con=sqlite3.connect(r'checks/copy-recheck-run.sqlite3')
try:
    rows=con.execute("SELECT sql FROM sqlite_master WHERE type='table' AND name LIKE '%workbench%'").fetchall()
    for r in rows: print(r[0][:400]); print('---')
    cols=[r[1] for r in con.execute("PRAGMA table_info(article_workbench_receipts)")]
    print('cols:',cols)
finally:
    con.close()
