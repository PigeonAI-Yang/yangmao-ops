import json, urllib.request, urllib.error

def post(path, body, token=None):
    req = urllib.request.Request("http://127.0.0.1:9999" + path, method="POST",
        data=json.dumps(body).encode(), headers={"Content-Type": "application/json",
        **({"X-YM-Extension-Pairing": token} if token else {})})
    try:
        with urllib.request.urlopen(req, timeout=8) as resp:
            return resp.status, json.loads(resp.read())
    except urllib.error.HTTPError as e:
        try:
            return e.code, json.loads(e.read())
        except Exception:
            return e.code, {"raw": e.read().decode()[:300]}

def get(path):
    with urllib.request.urlopen("http://127.0.0.1:9999" + path, timeout=8) as resp:
        return json.loads(resp.read())

print("=== 1. 无配对令牌访问传输通道(应拒) ===")
s, b = post("/api/article-transport", {"action":"next","engine":"chrome","version":"0.3.41","capability":"article-transport-v1","legacy_readback":True})
print("status:", s, "body:", str(b)[:160])

print()
print("=== 2. 配对令牌 + next(应返回 job:null 或派发;先探配对要求) ===")
import sqlite3
db = sqlite3.connect("target/article-line-3d2f0f28-candidate/verify/formal-copy.sqlite3")
tok = db.execute("SELECT token FROM browser_extension_pairing WHERE id=1").fetchone()
db.close()
token = tok[0] if tok else None
print("token exists:", bool(token))
s, b = post("/api/article-transport", {"action":"next","engine":"chrome","version":"0.3.41","capability":"article-transport-v1","legacy_readback":True}, token)
print("status:", s)
print("job:", json.dumps(b.get("job"), ensure_ascii=False)[:300])
print("channel_enabled:", b.get("channel_enabled"), "lane_hold:", b.get("lane_hold"))
