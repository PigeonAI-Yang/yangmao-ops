import sqlite3, json
db = sqlite3.connect('file:J:/PigeonYang/yangmao-ops/state/ops.sqlite3?mode=ro', uri=True)
r = db.execute("SELECT preview IS NOT NULL, reopened IS NOT NULL, intent_at, [public] IS NOT NULL FROM article_workbench_receipts WHERE operation=?", ('67a5838b6ea9f428d72b6d97b04e3ed821b42d5b0e62cf6b',)).fetchone()
print('preview_filled:', r[0], 'reopened_filled:', r[1], 'intent_at:', r[2], 'public:', r[3])
rows = db.execute("SELECT operation, action, attempt FROM article_transport_runs WHERE finished_at IS NULL").fetchall()
print('inflight:', rows if rows else 'none')
db.close()
