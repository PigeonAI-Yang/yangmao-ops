import json, urllib.request, urllib.error
# read the x-handoff state for the draft to find the authorize endpoint shape
req = urllib.request.Request("http://127.0.0.1:8899/api/days/2026-12-01/drafts/P-20261201-33/x/x-handoff/1", method="GET")
try:
    with urllib.request.urlopen(req, timeout=10) as r:
        data = json.loads(r.read())
    print("handoff keys:", sorted(data.keys())[:20])
    print("receipt state:", json.dumps(data.get("receipt",{}), ensure_ascii=False)[:400])
    print("dispatch_queue:", json.dumps(data.get("receipt",{}).get("dispatch_queue"), ensure_ascii=False)[:200])
    g = data.get("receipt",{}).get("schedule_authorization")
    print("schedule_authorization:", json.dumps(g, ensure_ascii=False)[:200])
except urllib.error.HTTPError as e:
    print("err", e.code, e.read()[:200])
