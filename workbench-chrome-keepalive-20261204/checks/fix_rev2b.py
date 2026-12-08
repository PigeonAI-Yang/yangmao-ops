import json, urllib.request, urllib.error

BASE = "http://127.0.0.1:8774"
FACT = "C-20261129-1014"
DAY = "2026-11-29"
TID = 15

def call(path, payload=None, method="POST"):
    data = json.dumps(payload, ensure_ascii=False).encode("utf-8") if payload is not None else None
    req = urllib.request.Request(BASE + path, data=data, method=method if data is not None else "GET")
    if data is not None:
        req.add_header("Content-Type", "application/json")
    try:
        with urllib.request.urlopen(req) as r:
            return r.status, r.read().decode("utf-8", "replace")
    except urllib.error.HTTPError as e:
        return e.code, e.read().decode("utf-8", "replace")

def report(name, code, out):
    print(f"[{name}] {code}", "OK" if code < 300 else "FAIL: " + out[:300])
    return code < 300

# 1. approve rev2
code, out = call(f"/api/days/{DAY}/drafts/{FACT}/x/workflow", {"action": "approve", "revision": 2, "note": ""})
if not report("approve-rev2", code, out):
    raise SystemExit(1)

# 2. deliver rev2 from writer task
code, out = call(f"/api/days/{DAY}/role-work", {"action": "deliver", "id": TID, "actor": "写手",
    "result": "rev2 补配审定图，正文不变。", "artifact": None,
    "binding": {"fact": FACT, "channel": "x", "revision": 2}})
if not report("deliver-rev2", code, out):
    raise SystemExit(1)

# 3. receive as 统筹 — package seq 2
code, out = call(f"/api/days/{DAY}/role-work", {"action": "receive", "id": TID, "actor": "统筹", "package": 2})
if not report("receive-rev2", code, out):
    raise SystemExit(1)

# 4. manual_x prepare rev2
code, out = call(f"/api/days/{DAY}/drafts/{FACT}/x/x-handoff/2", {"action": "prepare"})
if not report("x-prepare-rev2", code, out):
    raise SystemExit(1)
print("rev2 chain complete")
