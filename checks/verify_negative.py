import json, urllib.request, urllib.error, sqlite3

def post(path, body, token=None):
    h = {"Content-Type": "application/json"}
    if token: h["X-YM-Extension-Pairing"] = token
    req = urllib.request.Request("http://127.0.0.1:9999" + path, method="POST",
        data=json.dumps(body, ensure_ascii=False).encode(), headers=h)
    try:
        with urllib.request.urlopen(req, timeout=8) as resp:
            return resp.status, json.loads(resp.read())
    except urllib.error.HTTPError as e:
        try:
            return e.code, json.loads(e.read())
        except Exception:
            return e.code, {"raw": e.read().decode()[:400]}

db = sqlite3.connect("target/article-line-3d2f0f28-candidate/verify/formal-copy.sqlite3")
op = db.execute("SELECT operation FROM article_workbench_receipts WHERE task=8").fetchone()[0]
db.close()

print("=== 14. request_public_readback 负路径(无意图应拒) ===")
s, b = post("/api/days/2026-11-28/role-work/8/browser/draft", {
    "action": "article_workbench", "actor": "统筹",
    "command": {"step": "request_public_readback", "operation": op,
        "url": "https://x.com/ymtuanlive/status/2126728992799731712"}})
print("status:", s, "| error:", str(b.get("error", b))[:120])

print()
print("=== 15. 非原办理人应拒 ===")
s, b = post("/api/days/2026-11-28/role-work/8/browser/draft", {
    "action": "article_workbench", "actor": "冒名者",
    "command": {"step": "request_public_readback", "operation": op,
        "url": "https://x.com/ymtuanlive/status/2126728992799731712"}})
print("status:", s, "| error:", str(b.get("error", b))[:120])

print()
print("=== 16. 窄代理白名单:配对扩展代办授权步骤应拒(plan_create 不在白名单) ===")
db = sqlite3.connect("target/article-line-3d2f0f28-candidate/verify/formal-copy.sqlite3")
token = db.execute("SELECT token FROM browser_extension_pairing WHERE id=1").fetchone()[0]
db.close()
s, b = post("/api/article-transport", {"action":"command","run_action":"layout",
    "day":"2026-11-28","task":8,"actor":"统筹",
    "command":{"step":"schedule","operation":op,"confirmed":True,
        "window":{"due_at":"2026-11-30T23:59:00+08:00"}}}, token)
print("配对代办 schedule:", s, "| error:", str(b.get("error", b))[:130])
s, b = post("/api/article-transport", {"action":"command","run_action":"layout",
    "day":"2026-11-28","task":8,"actor":"统筹",
    "command":{"step":"prepare_layout","revision":2,"fingerprint":"0c260294ab86c7bc0a497400c3f9123197dfc7ed01d38ccc3f033d673657a267"}}, token)
print("配对代办 prepare_layout:", s, "| error:", str(b.get("error", b))[:130])

print()
print("=== 17. 重复派发防护:next 不应再次发同一相位 ===")
s, b = post("/api/article-transport", {"action":"next","engine":"chrome","version":"0.3.41","capability":"article-transport-v1","legacy_readback":True}, token)
job = b.get("job")
print("next again:", job.get("action") if job else None)
