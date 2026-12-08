import json, urllib.request, urllib.error, datetime
def post(path, payload):
    req = urllib.request.Request("http://127.0.0.1:8899"+path,
        data=json.dumps(payload).encode(), headers={"Content-Type":"application/json"}, method="POST")
    try:
        with urllib.request.urlopen(req, timeout=10) as r:
            return r.status, json.loads(r.read())
    except urllib.error.HTTPError as e:
        try: return e.code, json.loads(e.read())
        except Exception: return e.code, {"raw": e.read()[:200].decode("utf8","replace")}

# reschedule: target a few minutes in the future (Beijing time with +08:00)
target = "2026-12-02T06:30:00+08:00"
s, b = post("/api/days/2026-12-01/drafts/P-20261201-33/x/x-handoff/1", {
    "action":"authorize_schedule","at":target,"actor":"统筹",
    "evidence":"销账后重排：CapCut 时效今日内有效，原冻结包不变（副本验证）"
})
print("authorize_schedule:", s)
if s == 200:
    rec = b.get("receipt", {})
    print("dispatch_queue:", json.dumps(rec.get("dispatch_queue"), ensure_ascii=False)[:250])
    print("schedule_authorization state:", json.dumps(rec.get("schedule_authorization"), ensure_ascii=False)[:200])
else:
    print(json.dumps(b, ensure_ascii=False)[:300])
