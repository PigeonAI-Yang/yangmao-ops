import json, urllib.request, urllib.error, sqlite3

def post(path, body, token=None, headers=None):
    h = {"Content-Type": "application/json", "Origin": "http://127.0.0.1:9999"}
    if token: h["X-YM-Extension-Pairing"] = token
    if headers: h.update(headers)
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

print("=== 11a. 副本里开启长文班次开关(业务接口) ===")
s, b = post("/api/task-admin/x_article_local_dispatch", {
    "action": "set_enabled", "enabled": True,
    "actor": "统筹", "reason": "副本闭环验证"})
print("status:", s, "| enabled:", b.get("enabled") if isinstance(b, dict) else str(b)[:150])

db = sqlite3.connect("target/article-line-3d2f0f28-candidate/verify/formal-copy.sqlite3")
token = db.execute("SELECT token FROM browser_extension_pairing WHERE id=1").fetchone()[0]
db.close()

print()
print("=== 11b. 开关后 next 应派发 layout ===")
s, b = post("/api/article-transport", {"action":"next","engine":"chrome","version":"0.3.41","capability":"article-transport-v1","legacy_readback":True}, token)
job = b.get("job")
if job:
    print("action:", job.get("action"), "| execution:", job["packet"].get("execution"), "| operation:", job["operation"][:12])
    operation = job["operation"]
    print()
    print("=== 12. 媒体窄口正确 scope ===")
    href = "/api/article-transport/media/2026-11-28/P-20261128-01/fd61f78358ee51d54dfdd0ea3ee3c80c1a8c1a63e7c52be8cba8055cd5f4eedf"
    req = urllib.request.Request("http://127.0.0.1:9999" + href + f"?task=8&operation={operation}",
        headers={"X-YM-Extension-Pairing": token})
    try:
        with urllib.request.urlopen(req, timeout=8) as resp:
            data = resp.read()
        print("media:", resp.status, resp.headers.get("Content-Type"), len(data), "bytes")
    except urllib.error.HTTPError as e:
        print("media err:", e.code, e.read().decode()[:150])
    print()
    print("=== 13. 负路径:错 task / 无令牌 / 错 operation ===")
    for label, q, tk in [("wrong task", "?task=999&operation="+operation, token),
                         ("no token", f"?task=8&operation={operation}", None),
                         ("wrong op", "?task=8&operation=beef"*12, token)]:
        req = urllib.request.Request("http://127.0.0.1:9999" + href + q,
            headers=({"X-YM-Extension-Pairing": tk} if tk else {}))
        try:
            with urllib.request.urlopen(req, timeout=8) as resp:
                print(label, "unexpected:", resp.status)
        except urllib.error.HTTPError as e:
            print(label, "->", e.code, e.read().decode()[:100])
else:
    print("JOB NULL:", str(b)[:250])
