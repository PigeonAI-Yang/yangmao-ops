import sqlite3, shutil, os
src = sqlite3.connect("file:state/ops.sqlite3?mode=ro", uri=True)
dst_path = "target/legacy-diff-capture-20261201/copy.sqlite3"
if os.path.exists(dst_path): os.remove(dst_path)
dst = sqlite3.connect(dst_path)
src.backup(dst)
dst.close(); src.close()
print("copy made")
# quick sanity on copy
con = sqlite3.connect(dst_path)
n, = con.execute("SELECT COUNT(*) FROM article_legacy_readbacks WHERE task=8").fetchone()
print("readbacks on copy:", n)
row = con.execute("SELECT id,day,kind,state,assignee,fact FROM role_work WHERE id=8").fetchone()
print("task 8:", row)
con.close()
