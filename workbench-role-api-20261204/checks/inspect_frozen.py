import sqlite3, json, sys, io

con = sqlite3.connect("file:state/ops.sqlite3?mode=ro", uri=True)
op = "3133d410b2f25d742e3f969547e2aa0f278f7445f13243ec"
raw, = con.execute("SELECT expected FROM article_legacy_readbacks WHERE operation=?", (op,)).fetchone()
con.close()
expected = json.loads(raw)
mat = expected["material"]
blocks = mat["blocks"]
print("=== frozen material blocks (server-side expected) ===")
for i, b in enumerate(blocks[:6]):
    print(i, json.dumps(b, ensure_ascii=False)[:200])
print("... keys union:", sorted({k for b in blocks for k in b.keys()}))
marks_count = sum(1 for b in blocks if "marks" in b)
print("blocks with marks key:", marks_count, "/", len(blocks))
kinds = {}
for b in blocks:
    kinds[b.get("kind","?")] = kinds.get(b.get("kind","?"),0)+1
print("kinds:", kinds)
io.open("checks/frozen_blocks_3133.json","w",encoding="utf-8").write(json.dumps(blocks,ensure_ascii=False,indent=1))
print("dumped checks/frozen_blocks_3133.json")
