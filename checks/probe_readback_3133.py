import sqlite3, json, sys

con = sqlite3.connect("file:state/ops.sqlite3?mode=ro", uri=True)
con.row_factory = sqlite3.Row
op = "3133d410b2f25d742e3f969547e2aa0f278f7445f13243ec"

row = con.execute("SELECT task,day,actor,object,asked_at,expires_at,expected,result FROM article_legacy_readbacks WHERE operation=?", (op,)).fetchone()
if not row:
    print("no readback row for", op); sys.exit(1)
print("task=%s day=%s actor=%s object=%s" % (row["task"], row["day"], row["actor"], row["object"]))
print("asked_at=%s expires_at=%s" % (row["asked_at"], row["expires_at"]))
expected = json.loads(row["expected"])
mat = expected["material"]
blocks = mat["blocks"]
print("frozen blocks: %d, title=%r" % (len(blocks), mat.get("title", "")[:60]))
result = json.loads(row["result"]) if row["result"] else None
if result:
    keep = {k: result[k] for k in ("status","title_matches","body_matches","actual_blocks","expected_blocks","cover_status","cover_only_available","actual_inline_count","expected_inline_count","inline_positions_match","inline_identity_matches") if k in result}
    print("proof:", json.dumps(keep, ensure_ascii=False))
    print("proof keys:", sorted(result.keys()))
# does anything else hold full observed blocks?
ev = con.execute("SELECT COUNT(*) AS n, MAX(LENGTH(body)) AS maxlen FROM firefox_article_work_events WHERE task=? AND kind LIKE '%legacy%'", (row["task"],)).fetchone()
print("legacy events count/len:", ev["n"], ev["maxlen"])
# check transport run carrier result
tr = con.execute("SELECT action,offered_at,finished_at,LENGTH(result) AS rlen,substr(result,1,300) AS head FROM article_transport_runs WHERE operation=?", (op,)).fetchall()
for r in tr:
    print("transport run:", dict(r))
con.close()
