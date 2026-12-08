import sqlite3
for db in [r'checks/copy-cover-resume.sqlite3', r'checks/copy-narrow-run.sqlite3']:
    con=sqlite3.connect(db)
    rows=con.execute("SELECT attempt, json_extract(result,'$.reason'), json_extract(result,'$.phase') FROM article_transport_runs WHERE operation LIKE '67a5%' AND action='layout' ORDER BY attempt").fetchall()
    print(db, rows)
    con.close()
