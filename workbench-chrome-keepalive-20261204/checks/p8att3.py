import sqlite3, json
db = sqlite3.connect('file:J:/PigeonYang/yangmao-ops/state/ops.sqlite3?mode=ro', uri=True)
db.row_factory = sqlite3.Row
r = db.execute("SELECT result FROM article_transport_runs WHERE operation=? AND action='private_preview' AND attempt=3", ('67a5838b6ea9f428d72b6d97b04e3ed821b42d5b0e62cf6b',)).fetchone()
print('=== attempt3 full result ===')
print(r['result'])
print()
r = db.execute("SELECT * FROM article_transport_driver ORDER BY rowid DESC LIMIT 3").fetchall()
for row in r:
    d = dict(row)
    for k in list(d.keys()):
        if isinstance(d[k], str) and len(d[k]) > 200: d[k] = d[k][:200]+'...'
    print(json.dumps(d, ensure_ascii=False))
db.close()
