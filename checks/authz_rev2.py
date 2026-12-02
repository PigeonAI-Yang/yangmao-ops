import json, urllib.request, urllib.error, datetime

BASE = "http://127.0.0.1:8774"
tz = datetime.timezone(datetime.timedelta(hours=8))
now = datetime.datetime.now(tz)
target = now + datetime.timedelta(minutes=6)
target = target.replace(second=0, microsecond=0)
at = target.strftime("%Y-%m-%dT%H:%M:00+08:00")
print("now:", now.strftime("%H:%M:%S"), "new target:", at)

payload = {
    "action": "change_unused_schedule",
    "previous_at": "2026-11-30T05:18:00+08:00",
    "at": at,
    "actor": "统筹",
    "evidence": "rev1 漏配审定图（装版为空）已发现，rev2 补齐同图、正文不变并重新审定签收；沿本授权改期到 rev2 时刻实发。",
    "confirmed_not_submitted": True,
}
data = json.dumps(payload, ensure_ascii=False).encode("utf-8")
req = urllib.request.Request(BASE + "/api/days/2026-11-29/drafts/C-20261129-1014/x/x-handoff/2", data=data, method="POST")
req.add_header("Content-Type", "application/json")
try:
    with urllib.request.urlopen(req) as r:
        body = json.loads(r.read())
        gate = (body.get("receipt") or {}).get("schedule_authorization") or {}
        print("status:", r.status, "| state:", gate.get("state"), "| target:", gate.get("target_at"))
        print("receipt rev state:", (body.get("receipt") or {}).get("state"))
except urllib.error.HTTPError as e:
    print("HTTP", e.code, e.read()[:400].decode("utf-8", "replace"))
