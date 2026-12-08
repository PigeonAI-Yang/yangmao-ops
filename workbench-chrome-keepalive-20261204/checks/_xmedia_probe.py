import sqlite3, json
db = sqlite3.connect(r"J:\PigeonYang\pyaireader\data\x_publish_ledger.db")
db.row_factory = sqlite3.Row
rows = db.execute("SELECT * FROM publish_log WHERE media_count=2").fetchall()
for r in rows:
    print(dict(r))
    imgs = db.execute("SELECT position,sha256 FROM publication_image WHERE status_id=? ORDER BY position", (r["status_id"],)).fetchall()
    for i in imgs: print("  img:", dict(i))
print("---media_count distribution---")
for r in db.execute("SELECT media_count, COUNT(*) c FROM publish_log GROUP BY media_count"):
    print(r["media_count"], r["c"])
