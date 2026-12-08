import sqlite3
db = sqlite3.connect("target/article-line-3d2f0f28-candidate/verify/formal-copy.sqlite3")
cols = [x[0] for x in db.execute("SELECT name FROM pragma_table_info('draft_versions')")]
print("draft_versions cols:", cols)
rows = db.execute("SELECT * FROM draft_versions WHERE day='2026-11-28' AND channel='x_article' ORDER BY rev").fetchall()
print("rows:", len(rows))
for r in rows:
    print({c: (str(v)[:40] if v is not None else None) for c, v in zip(cols, r)})
# review 表
for t in [r[0] for r in db.execute("SELECT name FROM sqlite_master WHERE type='table' AND name LIKE '%review%' OR name LIKE '%approv%'")]:
    print(t, [x[0] for x in db.execute("SELECT name FROM pragma_table_info('%s')" % t)])
db.close()
