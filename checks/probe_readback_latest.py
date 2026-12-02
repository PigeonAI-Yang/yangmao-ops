import sqlite3, json

con = sqlite3.connect("file:state/ops.sqlite3?mode=ro", uri=True)
con.row_factory = sqlite3.Row
rows = con.execute("SELECT operation,asked_at,expires_at,LENGTH(expected) elen,LENGTH(result) rlen,substr(result,1,200) head FROM article_legacy_readbacks WHERE task=8 ORDER BY asked_at DESC LIMIT 4").fetchall()
for r in rows:
    print("op=%s asked=%s expires=%s result_len=%s" % (r["operation"][:16], r["asked_at"], r["expires_at"], r["rlen"]))
print()
latest = rows[0] if rows else None
if latest and latest["rlen"]:
    full, = con.execute("SELECT result FROM article_legacy_readbacks WHERE operation=?", (latest["operation"],)).fetchone()
    proof = json.loads(full)
    keep = {k: proof.get(k) for k in ("status","title_matches","body_matches","actual_blocks","expected_blocks","cover_status","observed_at","operation")}
    print("latest proof:", json.dumps(keep, ensure_ascii=False))
    print("has block_diff key:", "block_diff" in proof)
con.close()
