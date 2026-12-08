import sqlite3, os
os.makedirs("target/article-line-3d2f0f28-candidate/verify", exist_ok=True)
dst = "target/article-line-3d2f0f28-candidate/verify/formal-copy.sqlite3"
for suffix in ["", "-shm", "-wal"]:
    p = dst + suffix
    if os.path.exists(p):
        os.remove(p)
src = sqlite3.connect("file:state/ops.sqlite3?mode=ro", uri=True)
out = sqlite3.connect(dst)
src.backup(out)
out.close()
src.close()
print("backup done, size:", os.path.getsize(dst))
db = sqlite3.connect(dst)
print("journal_mode:", db.execute("PRAGMA journal_mode").fetchone())
print("--- #8 readback registrations ---")
for r in db.execute("SELECT operation,task,day,actor,asked_at,expires_at,result IS NOT NULL FROM article_legacy_readbacks WHERE task=8"):
    print(r)
print("--- transport runs ---")
print(db.execute("SELECT count(*) FROM article_transport_runs").fetchone())
print("--- transport cols ---")
print([x[0] for x in db.execute("SELECT name FROM pragma_table_info('article_transport_runs')")])
print("--- #8 workbench receipts ---")
print(db.execute("SELECT count(*) FROM article_workbench_receipts WHERE task=8").fetchone())
print("--- firefox_article_work #8 ---")
for r in db.execute("SELECT task,object,digest,attempted_at,release_at,public_url FROM firefox_article_work WHERE task=8"):
    print(r)
db.close()
