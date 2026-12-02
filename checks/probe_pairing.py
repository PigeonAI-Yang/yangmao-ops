import sqlite3
db = sqlite3.connect("target/article-line-3d2f0f28-candidate/verify/formal-copy.sqlite3")
tables = [r[0] for r in db.execute("SELECT name FROM sqlite_master WHERE type='table' AND (name LIKE '%pair%' OR name LIKE '%extension%') ORDER BY name")]
print("pairing-ish tables:", tables)
for t in tables:
    cols = [r[0] for r in db.execute("SELECT name FROM pragma_table_info('%s')" % t)]
    n = db.execute("SELECT count(*) FROM " + t).fetchone()[0]
    print(t, cols, "rows:", n)
db.close()
