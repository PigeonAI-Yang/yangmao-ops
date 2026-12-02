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

def get(path):
    try:
        with urllib.request.urlopen("http://127.0.0.1:9999" + path, timeout=8) as resp:
            return resp.status, json.loads(resp.read())
    except urllib.error.HTTPError as e:
        return e.code, {"raw": e.read().decode()[:300]}

FP = "0c260294ab86c7bc0a497400c3f9123197dfc7ed01d38ccc3f033d673657a267"
print("=== 8. GET /browser 视图核销(readback 完成后的投影) ===")
s, body = get("/api/days/2026-11-28/role-work/8/browser")
wb = body.get("article_workbench", {})
lr = wb.get("legacy_resume") or {}
print("phase:", wb.get("phase"))
print("legacy_resume.state:", lr.get("state"))
print("legacy_resume.bound_editor:", (lr.get("bound_editor") or "")[-12:])
print("readback.cover_only_available:", (lr.get("readback") or {}).get("cover_only_available"))
print("transport.runs:", json.dumps(wb.get("transport", {}).get("runs"), ensure_ascii=False)[:220])
print("editor:", (wb.get("editor") or "")[-12:])

print()
print("=== 9. 补封面链路:prepare_layout 应返回 legacy_cover_only 执行包 ===")
s, b = post("/api/days/2026-11-28/role-work/8/browser/draft", {
    "action": "article_workbench", "actor": "统筹",
    "command": {"step": "prepare_layout", "revision": 2, "fingerprint": FP}})
print("status:", s)
if s == 200:
    pkt = b.get("packet") or {}
    print("packet.execution:", pkt.get("execution"))
    print("packet has material:", bool(pkt.get("material")), "| cover in material:", bool((pkt.get("material") or {}).get("cover")))
    print("operation:", (pkt.get("operation") or "")[:16])
    # 记下 cover href 供媒体窄口验证
    cover = (pkt.get("material") or {}).get("cover") or {}
    print("cover href:", cover.get("href"))
    print("cover id:", (cover.get("id") or "")[:16])
else:
    print("err:", str(b)[:300])
