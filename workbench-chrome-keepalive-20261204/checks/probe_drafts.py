import sqlite3
c = sqlite3.connect(r"J:/PigeonYang/yangmao-ops/state/ops.sqlite3")
print("--- snapshots days")
for r in c.execute("SELECT day FROM snapshots ORDER BY day DESC LIMIT 5").fetchall():
    print(r)
print("--- drafts table schema")
print(c.execute("SELECT sql FROM sqlite_master WHERE name='drafts'").fetchone()[0])
print("--- drafts x")
for r in c.execute("SELECT * FROM drafts WHERE channel='x'").fetchall():
    print(r)
print("--- draft_versions x bodies")
for r in c.execute("SELECT day,fact,rev,title,body,saved_at FROM draft_versions WHERE channel='x'").fetchall():
    print(r)
print("--- draft_reviews x")
for r in c.execute("SELECT day,fact,channel,rev,decision,note,reviewed_at FROM draft_reviews WHERE channel='x'").fetchall():
    print(r)
print("--- draft_layouts")
for r in c.execute("SELECT day,fact,channel,rev,body FROM draft_layouts").fetchall():
    print(r)
print("--- facts P-20261128-07 / P-20261128-02 in topics or cards?")
for t in ("topics", "fact_cards", "materials", "facts"):
    try:
        print(t, c.execute("SELECT sql FROM sqlite_master WHERE name=?", (t,)).fetchone())
    except Exception as e:
        print(t, "ERR", e)
