import shutil, sqlite3, os
base = "target/article-transport-schema-45692e71-candidate/verify"
os.makedirs(base, exist_ok=True)
for ext in ["", "-shm", "-wal"]:
    src = "target/article-transport-schema-45692e71-candidate/formal-snapshot.sqlite3" + ext
    dst = os.path.join(base, "scratch.sqlite3" + ext)
    if os.path.exists(src):
        shutil.copyfile(src, dst)
        print("copied", dst, os.path.getsize(dst))
    elif os.path.exists(dst):
        os.remove(dst)
# 用同一 SQL 文本跑迁移(与 schema() 逐字一致的语句)
db = sqlite3.connect(os.path.join(base, "scratch.sqlite3"))
cols_before = [r[0] for r in db.execute("SELECT name FROM pragma_table_info('article_transport_runs')")]
print("before:", cols_before)
missing = db.execute("SELECT NOT EXISTS(SELECT 1 FROM pragma_table_info('article_transport_runs') WHERE name='task')").fetchone()[0]
print("missing flag:", missing)
if missing:
    db.execute("ALTER TABLE article_transport_runs ADD COLUMN task INTEGER")
    db.commit()
cols_after = [r[0] for r in db.execute("SELECT name FROM pragma_table_info('article_transport_runs')")]
print("after:", cols_after)
db.close()
