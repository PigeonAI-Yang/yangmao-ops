import sqlite3, json
con=sqlite3.connect(r"J:\PigeonYang\yangmao-ops\target\legacy-diff-capture-20261201\copy.sqlite3")
rows=con.execute("SELECT operation,asked_at,result IS NULL FROM article_legacy_readbacks WHERE task=8 ORDER BY asked_at").fetchall()
for r in rows: print(r[0][:16],r[1],"pending" if r[2] else "done")
raw,=con.execute("SELECT expected FROM article_legacy_readbacks WHERE task=8 ORDER BY asked_at DESC LIMIT 1").fetchone()
exp=json.loads(raw)
print("expected.title:",repr(exp["material"]["title"])[:100])
print("blocks frozen:",len(exp["material"]["blocks"]),"cover:",type(exp["material"]["cover"]).__name__,"images:",len(exp["material"].get("images") or []))
con.close()
