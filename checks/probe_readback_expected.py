import sqlite3, json
db = sqlite3.connect("target/article-line-3d2f0f28-candidate/verify/formal-copy.sqlite3")
r = db.execute("SELECT expected FROM article_legacy_readbacks WHERE task=8").fetchone()
exp = json.loads(r[0])
print("expected keys:", list(exp.keys()))
print("revision:", exp.get("revision"))
print("fingerprint:", exp.get("fingerprint"))
print("layout_mode:", exp.get("layout_mode"))
m = exp.get("material", {})
print("material keys:", list(m.keys()) if isinstance(m, dict) else type(m))
if isinstance(m, dict):
    print("title:", str(m.get("title"))[:60])
    print("blocks:", len(m.get("blocks") or []), "cover:", bool(m.get("cover")), "images:", len(m.get("images") or []))
# draft_reviews 核准记录
print("--- draft_reviews x_article ---")
for row in db.execute("SELECT rev,decision,reviewed_at FROM draft_reviews WHERE day='2026-11-28' AND channel='x_article' ORDER BY rev"):
    print(row)
db.close()
