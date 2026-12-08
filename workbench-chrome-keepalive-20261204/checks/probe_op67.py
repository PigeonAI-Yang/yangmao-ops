import sqlite3, json
src = sqlite3.connect("file:state/ops.sqlite3?mode=ro", uri=True)
dst = sqlite3.connect(":memory:")
src.backup(dst)
con = dst
print("== transport runs for task 8 recent ==")
try:
    rows = con.execute("SELECT operation,action,offered_at,finished_at,substr(result,1,200) FROM article_transport_runs WHERE task=8 ORDER BY offered_at DESC LIMIT 6").fetchall()
    for r in rows: print(r)
except Exception as e: print("err", e)
print()
print("== workbench receipts for task 8 ==")
try:
    rows = con.execute("SELECT operation,started_at,intent_at,layout IS NOT NULL,preview IS NOT NULL,reopened IS NOT NULL,public IS NOT NULL FROM article_workbench_receipts WHERE task=8 ORDER BY started_at DESC LIMIT 5").fetchall()
    for r in rows: print(r)
except Exception as e: print("err", e)
