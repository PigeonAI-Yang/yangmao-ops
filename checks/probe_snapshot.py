import sqlite3
c = sqlite3.connect("file:target/article-transport-schema-45692e71-candidate/formal-snapshot.sqlite3?mode=ro", uri=True)
for t in ["article_transport_runs", "article_legacy_readbacks", "article_workbench_receipts", "firefox_article_work"]:
    try:
        rows = c.execute(f"SELECT name, type FROM pragma_table_info('{t}')").fetchall()
        print(t, "->", [r[0] for r in rows])
    except Exception as e:
        print(t, "ERR", e)
print("--- readbacks rows ---")
try:
    for r in c.execute("SELECT operation, task, day, actor, asked_at, expires_at, recovery_stop, result IS NOT NULL FROM article_legacy_readbacks"):
        print(r)
except Exception as e:
    print("ERR", e)
