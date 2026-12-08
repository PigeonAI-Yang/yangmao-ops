import sqlite3,json
con=sqlite3.connect('file:checks/copy-409-fresh.sqlite3?mode=ro',uri=True)
exp=json.loads(con.execute("SELECT expected FROM article_workbench_receipts WHERE task=8").fetchone()[0])
print('images len:',len(exp["material"].get("images",[])))
print('cover:',json.dumps(exp["material"].get("cover"),ensure_ascii=False)[:200])
con.close()
