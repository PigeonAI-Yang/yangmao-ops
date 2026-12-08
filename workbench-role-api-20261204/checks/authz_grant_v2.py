import json, urllib.request, urllib.error, datetime

BASE = "http://127.0.0.1:8774"
tz = datetime.timezone(datetime.timedelta(hours=8))
now = datetime.datetime.now(tz)
target = now + datetime.timedelta(minutes=7)
target = target.replace(second=0, microsecond=0)
at = target.strftime("%Y-%m-%dT%H:%M:00+08:00")
print("now:", now.strftime("%H:%M:%S"), "target:", at)

payload = {
    "action": "authorize_schedule",
    "at": at,
    "actor": "统筹",
    "evidence": "站主授权实测端到端发帖；rev1 已审定带图、已签收、已登记交接（#14 作废重做后本卡为重做件）。由扩展通道按本目标时间自动办理，正文「羊毛团工作台发布功能验收，稍后删除。」",
}
data = json.dumps(payload, ensure_ascii=False).encode("utf-8")
req = urllib.request.Request(BASE + "/api/days/2026-11-29/drafts/C-20261129-1015/x/x-handoff/1", data=data, method="POST")
req.add_header("Content-Type", "application/json")
try:
    with urllib.request.urlopen(req) as r:
        body = json.loads(r.read())
        gate = (body.get("receipt") or {}).get("schedule_authorization") or {}
        print("authorize:", r.status, gate.get("state"), gate.get("target_at"))
except urllib.error.HTTPError as e:
    print("authz HTTP", e.code, e.read()[:300].decode("utf-8", "replace"))
    raise SystemExit(1)

payload2 = {"action": "grant", "purpose": "publish", "day": "2026-11-29", "task": 18, "confirmed": True}
data2 = json.dumps(payload2).encode("utf-8")
req2 = urllib.request.Request(BASE + "/api/browser-extension/jobs", data=data2, method="POST")
req2.add_header("Content-Type", "application/json")
try:
    with urllib.request.urlopen(req2) as r:
        body = json.loads(r.read())
        print("grant OK")
        for j in body.get("jobs", []):
            print("  job", j["id"], j["purpose"], j["state"], "due:", j.get("due_at"), "deadline:", j.get("deadline"))
except urllib.error.HTTPError as e:
    print("grant HTTP", e.code, e.read()[:400].decode("utf-8", "replace"))
    raise SystemExit(1)
