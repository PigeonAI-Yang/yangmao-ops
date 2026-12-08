import json, urllib.request, urllib.error, datetime

BASE = "http://127.0.0.1:8774"
now = datetime.datetime.now(datetime.timezone(datetime.timedelta(hours=8)))
target = now + datetime.timedelta(minutes=6)
target = target.replace(second=0, microsecond=0)
at = target.strftime("%Y-%m-%dT%H:%M:00+08:00")
print("authorizing target:", at)

payload = {
    "action": "authorize_schedule",
    "at": at,
    "actor": "统筹",
    "evidence": "CTO 指令：依 CEO 原授权只办理一篇已审带图验收稿，#18 原单 rev1。#3 未提交无意图、授权已退回 authorized；本授权行为同一条授权行的退回重排，就地更新目标时刻并原子入队，同单重排轨迹留台账。正文「羊毛团工作台发布功能验收，稍后删除。」不改。",
}
data = json.dumps(payload, ensure_ascii=False).encode("utf-8")
req = urllib.request.Request(BASE + "/api/days/2026-11-29/drafts/C-20261129-1015/x/x-handoff/1", data=data, method="POST")
req.add_header("Content-Type", "application/json")
try:
    with urllib.request.urlopen(req) as r:
        print("status:", r.status)
        body = json.loads(r.read())
        rec = body.get("receipt") or {}
        print("receipt state:", rec.get("state"))
        print("gate state:", (rec.get("schedule_authorization") or {}).get("state"), "target:", (rec.get("schedule_authorization") or {}).get("target_at"))
        print("dispatch_queue:", json.dumps(rec.get("dispatch_queue"), ensure_ascii=False))
except urllib.error.HTTPError as e:
    print("HTTP", e.code, e.read()[:600].decode("utf-8", "replace"))
