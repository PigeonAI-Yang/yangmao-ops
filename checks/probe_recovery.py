import sqlite3, json, io

con = sqlite3.connect("file:state/ops.sqlite3?mode=ro", uri=True)
rows = con.execute("SELECT task,stop,object,LENGTH(body) FROM article_legacy_editor_recovery").fetchall()
print("recovery rows:", rows)
row = con.execute("SELECT body FROM article_legacy_editor_recovery WHERE task=8 ORDER BY stop DESC LIMIT 1").fetchone()
con.close()
if row:
    body = json.loads(row[0])
    eb = body.get("editor_blocks")
    print("recovery evidence keys:", sorted(body.keys()))
    print("editor_blocks:", type(eb).__name__, len(eb) if isinstance(eb,list) else "-")
    if isinstance(eb, list):
        print(json.dumps(eb[:4], ensure_ascii=False)[:600])
        io.open("checks/editor_blocks_recovery.json","w",encoding="utf-8").write(json.dumps(eb,ensure_ascii=False,indent=1))
        print("dumped checks/editor_blocks_recovery.json, blocks:", len(eb))
