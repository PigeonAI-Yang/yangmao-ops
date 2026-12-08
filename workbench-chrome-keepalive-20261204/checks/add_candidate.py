import sqlite3, json, sys
con = sqlite3.connect(r"J:\PigeonYang\yangmao-ops\state\ops.sqlite3")
body = con.execute("select body from snapshots where day=?", ("2026-11-29",)).fetchone()[0]
doc = json.loads(body)
ids = [c["id"] for c in doc["candidates"]]
if "C-20261129-1014" in ids:
    print("already present"); sys.exit(0)
doc["candidates"].append({
    "evidence": None,
    "fact": None,
    "id": "C-20261129-1014",
    "links": [],
    "pool": "主池",
    "status": "ready",
    "summary": "工作台发布功能验收专用候选：用于验证浏览器扩展通用发布通道端到端办理（入队、到点、逐字输入、传图、提交、回读）。不构成内容选题，验收帖按约定发布后删除。",
    "title": "工作台发布功能验收"
})
try:
    doc["counts"]["candidates"] = doc["counts"].get("candidates", 0) + 1
except Exception as e:
    print("counts untouched:", e)
con.execute("update snapshots set body=? where day=?", (json.dumps(doc, ensure_ascii=False), "2026-11-29"))
con.commit()
print("inserted C-20261129-1014, total candidates:", len(doc["candidates"]))
