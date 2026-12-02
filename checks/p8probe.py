import sqlite3, json
db = sqlite3.connect('file:J:/PigeonYang/yangmao-ops/state/ops.sqlite3?mode=ro', uri=True)
db.row_factory = sqlite3.Row
print('=== role_work #8 ===')
r = db.execute("SELECT * FROM role_work WHERE id=8").fetchone()
print(json.dumps(dict(r), ensure_ascii=False) if r else 'NOT FOUND')
print('=== article_workbench_receipts for operation ===')
rows = db.execute("SELECT * FROM article_workbench_receipts WHERE operation=?", ('67a5838b6ea9f428d72b6d97b04e3ed821b42d5b0e62cf6b',)).fetchall()
for row in rows:
    d = dict(row)
    for k in list(d.keys()):
        v = d[k]
        if isinstance(v, str) and len(v) > 200 and (k in ('layout','preview','reopened')):
            try:
                j = json.loads(v)
                d[k] = {'keys': list(j.keys())[:20], 'result': j.get('result'), 'attempt': j.get('attempt'), 'reason': j.get('reason')}
            except Exception:
                d[k] = v[:120]
    print(json.dumps(d, ensure_ascii=False))
print('=== article_readonly_rechecks ===')
rows = db.execute("SELECT * FROM article_readonly_rechecks").fetchall()
for row in rows:
    print(json.dumps(dict(row), ensure_ascii=False))
print('=== article_transport_runs for operation ===')
rows = db.execute("SELECT * FROM article_transport_runs WHERE operation=? ORDER BY rowid DESC LIMIT 6", ('67a5838b6ea9f428d72b6d97b04e3ed821b42d5b0e62cf6b',)).fetchall()
for row in rows:
    d = dict(row)
    for k in list(d.keys()):
        if isinstance(d[k], str) and len(d[k]) > 150:
            d[k] = d[k][:150] + '...'
    print(json.dumps(d, ensure_ascii=False))
db.close()
