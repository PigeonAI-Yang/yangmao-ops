import sqlite3
copy = sqlite3.connect("target/article-line-3d2f0f28-candidate/verify/formal-copy.sqlite3")
live = sqlite3.connect("file:state/ops.sqlite3?mode=ro", uri=True)
for label, db in [("copy", copy), ("live", live)]:
    try:
        rows = db.execute("SELECT task,day,carrier,state,due,intent IS NOT NULL FROM x_local_dispatch WHERE carrier='article_workbench' OR channel='x_article'").fetchall()
        print(label, "x_local_dispatch article rows:", rows)
    except Exception as e:
        print(label, "ERR", e)
copy.close()
live.close()
