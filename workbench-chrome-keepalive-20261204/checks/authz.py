import json, urllib.request, urllib.error, datetime

BASE = "http://127.0.0.1:8774"
now = datetime.datetime.now(datetime.timezone(datetime.timedelta(hours=8)))
target = now + datetime.timedelta(minutes=4)
target = target.replace(second=0, microsecond=0)
at = target.strftime("%Y-%m-%dT%H:%M:00+08:00")
print("authorizing target:", at)

payload = {
    "action": "authorize_schedule",
    "at": at,
    "actor": "统筹",
    "evidence": "站主指令：今天之内实测第二轮端到端发帖，正文「羊毛团工作台发布功能验收，稍后删除。」。本版 rev1 已审定、已签收、已登记交接，由扩展通道按本目标时间自动办理。",
}
data = json.dumps(payload, ensure_ascii=False).encode("utf-8")
req = urllib.request.Request(BASE + "/api/days/2026-11-29/drafts/C-20261129-1014/x/x-handoff/1", data=data, method="POST")
req.add_header("Content-Type", "application/json")
try:
    with urllib.request.urlopen(req) as r:
        print("status:", r.status)
        body = json.loads(r.read())
        gate = (body.get("receipt") or {}).get("schedule_authorization")
        print("receipt state:", (body.get("receipt") or {}).get("state"))
        print("gate:", json.dumps(gate, ensure_ascii=False)[:300] if gate else None)
except urllib.error.HTTPError as e:
    print("HTTP", e.code, e.read()[:400].decode("utf-8", "replace"))
