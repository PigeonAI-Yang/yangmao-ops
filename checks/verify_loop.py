import json, urllib.request, urllib.error, sqlite3
from datetime import datetime, timezone

def post(path, body, token=None):
    req = urllib.request.Request("http://127.0.0.1:9999" + path, method="POST",
        data=json.dumps(body, ensure_ascii=False).encode(), headers={"Content-Type": "application/json",
        **({"X-YM-Extension-Pairing": token} if token else {})})
    try:
        with urllib.request.urlopen(req, timeout=8) as resp:
            return resp.status, json.loads(resp.read())
    except urllib.error.HTTPError as e:
        try:
            return e.code, json.loads(e.read())
        except Exception:
            return e.code, {"raw": e.read().decode()[:400]}

db = sqlite3.connect("target/article-line-3d2f0f28-candidate/verify/formal-copy.sqlite3")
token = db.execute("SELECT token FROM browser_extension_pairing WHERE id=1").fetchone()[0]
op = db.execute("SELECT operation, expected, object FROM article_legacy_readbacks WHERE task=8 ORDER BY asked_at DESC LIMIT 1").fetchone()
db.close()
operation, expected_raw, editor = op
exp = json.loads(expected_raw)
material = exp["material"]
print("operation:", operation[:16], "editor tail:", editor[-8:])

print()
print("=== 2. 配对 next(应派发 read_legacy_draft;显式六列 INSERT 生效) ===")
s, b = post("/api/article-transport", {"action":"next","engine":"chrome","version":"0.3.41","capability":"article-transport-v1","legacy_readback":True}, token)
print("status:", s)
job = b.get("job")
if job:
    print("job.action:", job.get("action"), "| task:", job.get("task"), "| day:", job.get("day"), "| actor:", job.get("actor"))
    print("packet.execution:", job["packet"].get("execution"), "| draft_id:", job["packet"].get("draft_id"))
    print("packet.expires_at:", job["packet"].get("expires_at"))
else:
    print("JOB NULL — 派发失败!", json.dumps(b, ensure_ascii=False)[:300])
    raise SystemExit(1)

print()
print("=== 3. 派发表记账核验(显式列名六列) ===")
db = sqlite3.connect("target/article-line-3d2f0f28-candidate/verify/formal-copy.sqlite3")
row = db.execute("SELECT operation,action,task,offered_at,finished_at FROM article_transport_runs WHERE operation=?", (operation,)).fetchone()
print("run row:", row)
assert row and row[2] == 8, "INSERT 未带 task!"
print("task=8 已入账,六列显式 INSERT 通过")

print()
print("=== 4. 窄代理 check_legacy_readback(执行端协议) ===")
s, b = post("/api/article-transport", {"action":"command","run_action":"read_legacy_draft",
    "day":job["day"],"task":8,"actor":job["actor"],
    "command":{"step":"check_legacy_readback","operation":operation}}, token)
print("status:", s, "| packet.execution:", (b.get("packet") or {}).get("execution"))

print()
print("=== 5. 窄代理 finish_legacy_readback(注入真实形状观察:44 块正文逐字,封面缺位) ===")
now = datetime.now(timezone.utc).isoformat()
observed = {"url": editor, "draft_id": editor.split("/")[-1], "account": "@ymtuanlive",
    "observed_at": now, "title": material["title"], "blocks": material["blocks"],
    "cover": None, "images": []}
s, b = post("/api/article-transport", {"action":"command","run_action":"read_legacy_draft",
    "day":job["day"],"task":8,"actor":job["actor"],
    "command":{"step":"finish_legacy_readback","operation":operation,"observed":observed,"cover_known":True}}, token)
print("status:", s)
if s != 200:
    print("err:", str(b)[:400])
else:
    print("finish accepted")

print()
print("=== 6. 服务端核验结果(article_legacy_readbacks.result) ===")
row = db.execute("SELECT result FROM article_legacy_readbacks WHERE operation=?", (operation,)).fetchone()
proof = json.loads(row[0]) if row and row[0] else None
if proof:
    print("status:", proof.get("status"))
    print("title_matches:", proof.get("title_matches"), "| body_matches:", proof.get("body_matches"))
    print("cover_status:", proof.get("cover_status"))
    print("cover_only_available:", proof.get("cover_only_available"))
    print("inline_positions_match:", proof.get("inline_positions_match"), "| inline_identity:", proof.get("inline_identity_matches"))
else:
    print("NO RESULT — finish 未落账!")

print()
print("=== 7. 传输回执 report(驱动者闭环最后一环) ===")
s, b = post("/api/article-transport", {"action":"report","operation":operation,"run_action":"read_legacy_draft",
    "task":8,"result":{"status":"legacy_read_only_finished","finish":"bound_needs_review"}}, token)
print("status:", s, str(b)[:120])
row = db.execute("SELECT finished_at IS NOT NULL, result FROM article_transport_runs WHERE operation=?", (operation,)).fetchone()
print("run finished:", row[0], "| result head:", (row[1] or "")[:80])
db.close()
