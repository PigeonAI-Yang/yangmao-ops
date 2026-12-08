import json, urllib.request, urllib.error

BASE = "http://127.0.0.1:8775"

def call(method, path, payload=None):
    data = json.dumps(payload).encode() if payload is not None else None
    req = urllib.request.Request(BASE+path, data=data, method=method,
        headers={"Content-Type":"application/json"})
    try:
        with urllib.request.urlopen(req, timeout=10) as r:
            return r.status, json.loads(r.read().decode())
    except urllib.error.HTTPError as e:
        try: body = json.loads(e.read().decode())
        except Exception: body = {"raw": "unreadable"}
        return e.code, body

# sp02/sp14 形态预演：同一来源 P-20261129-01（TypeFree）铸两篇独立稿
s,b1 = call("PUT","/api/days/2026-11-30/draft-slots",{"channel":"x","source_day":"2026-11-29","source_key":"P-20261129-01"})
print("mint sp02-like:", s, b1.get("key"), "slot", b1.get("slot_index"))
k1 = b1.get("key")
s,b2 = call("PUT","/api/days/2026-11-30/draft-slots",{"channel":"x","source_day":"2026-11-29","source_key":"P-20261129-01"})
print("mint sp14-like:", s, b2.get("key"), "slot", b2.get("slot_index"), "reused", b2.get("reused"))
k2 = b2.get("key")

# 两篇各自保存首版
s,r1 = call("PUT",f"/api/days/2026-11-30/drafts/{k1}/x",{"title":"TypeFree 单帖","body":"sp02 正文","expected_revision":0})
print("save sp02-like:", s, "rev", r1.get("revision"))
s,r2 = call("PUT",f"/api/days/2026-11-30/drafts/{k2}/x",{"title":"TypeFree 长文引流","body":"sp14 正文","expected_revision":0})
print("save sp14-like:", s, "rev", r2.get("revision"))

# 新槽不带图：两篇的 attachment_ids/layout 必须各自独立且为空
print("sp02 attachments:", r1.get("attachment_ids"), "sp14 attachments:", r2.get("attachment_ids"))

# 审稿指纹独立：读 workflow 看 digest/fingerprint 是否不同
s,w1 = call("GET",f"/api/days/2026-11-30/drafts/{k1}/x/workflow")
s2,w2 = call("GET",f"/api/days/2026-11-30/drafts/{k2}/x/workflow")
print("workflow read:", s, s2)
if s==200 and s2==200:
    def digest(w):
        return json.dumps({k:w.get(k) for k in ["approved_fingerprint","fingerprint","digest","revision","state"]}, ensure_ascii=False)[:200]
    print("w1:", digest(w1))
    print("w2:", digest(w2))
    print("keys present in workflow:", sorted(set(w1.keys())|set(w2.keys()))[:20])
