import json, urllib.request, urllib.error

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

FP = "0c260294ab86c7bc0a497400c3f9123197dfc7ed01d38ccc3f033d673657a267"
print("=== 1. POST /draft plan_legacy_readback(原办理人,rev2 指纹) ===")
s, b = post("/api/days/2026-11-28/role-work/8/browser/draft", {
    "action": "article_workbench", "actor": "统筹",
    "command": {"step": "plan_legacy_readback", "revision": 2, "fingerprint": FP}})
print("status:", s)
if s == 200:
    wb = b.get("article_workbench", {})
    lr = wb.get("legacy_resume") or {}
    print("legacy_resume.state:", lr.get("state"))
    print("operation:", (lr.get("operation") or "")[:16], "expires_at:", lr.get("expires_at"))
    print("phase:", wb.get("phase"))
else:
    print("err:", str(b)[:300])
