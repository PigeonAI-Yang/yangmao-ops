import json, urllib.request, urllib.error, sqlite3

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

def get_raw(path, token=None):
    req = urllib.request.Request("http://127.0.0.1:9999" + path,
        headers=({"X-YM-Extension-Pairing": token} if token else {}))
    try:
        with urllib.request.urlopen(req, timeout=8) as resp:
            return resp.status, resp.headers.get("Content-Type"), len(resp.read())
    except urllib.error.HTTPError as e:
        return e.code, None, e.read().decode()[:200]

db = sqlite3.connect("target/article-line-3d2f0f28-candidate/verify/formal-copy.sqlite3")
token = db.execute("SELECT token FROM browser_extension_pairing WHERE id=1").fetchone()[0]
op = db.execute("SELECT operation FROM article_workbench_receipts WHERE task=8").fetchone()
print("receipts operation:", op[0][:16] if op else None)
db.close()

print()
print("=== 10. next 应派发 layout(legacy_cover_only 执行包) ===")
s, b = post("/api/article-transport", {"action":"next","engine":"chrome","version":"0.3.41","capability":"article-transport-v1","legacy_readback":True}, token)
job = b.get("job")
if job:
    print("action:", job.get("action"), "| packet.execution:", job["packet"].get("execution"))
    print("channel_enabled:", b.get("channel_enabled"))
else:
    print("job null:", str(b)[:200])

print()
print("=== 11. 媒体窄口:配对令牌+正确 scope 应取到原图 ===")
if job:
    operation = job["packet"]["operation"]
    href = "/api/days/2026-11-28/media/P-20261128-01/fd61f78358ee51d54dfdd0ea3ee3c80c1a8c1a63e7c52be8cba8055cd5f4eedf"
    media_path = "/api/article-transport" + href + f"?task=8&operation={operation}"
    s, ct, size = get_raw(media_path, token)
    print("media fetch:", s, ct, "bytes:", size)
    print()
    print("=== 12. 负路径:错误 task 的 scope 应拒 ===")
    s2, _, body = get_raw("/api/article-transport" + href + f"?task=999&operation={operation}", token)
    print("wrong task:", s2, str(body)[:120])
    print()
    print("=== 13. 负路径:无配对令牌应拒 ===")
    s3, _, body = get_raw(media_path)
    print("no token:", s3, str(body)[:120])
