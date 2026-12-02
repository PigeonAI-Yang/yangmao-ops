import json, urllib.request, urllib.error

BASE = "http://127.0.0.1:8774"
payload = {"action": "grant", "purpose": "publish", "day": "2026-11-29", "task": 16, "confirmed": True}
data = json.dumps(payload).encode("utf-8")
req = urllib.request.Request(BASE + "/api/browser-extension/jobs", data=data, method="POST")
req.add_header("Content-Type", "application/json")
try:
    with urllib.request.urlopen(req) as r:
        body = json.loads(r.read())
        print("grant OK")
        for j in body.get("jobs", []):
            print("  job", j["id"], j["purpose"], j["state"], "due:", j.get("due_at"), "deadline:", j.get("deadline"))
except urllib.error.HTTPError as e:
    print("HTTP", e.code, e.read()[:400].decode("utf-8", "replace"))
