import json, urllib.request
# queue summary projection check — what the UI panel reads
req = urllib.request.Request("http://127.0.0.1:8899/api/browser-extension/jobs")
with urllib.request.urlopen(req, timeout=10) as r:
    data = json.loads(r.read())
jobs = data.get("jobs", []) if isinstance(data, dict) else []
print("summary keys:", sorted(data.keys())[:12])
for j in jobs:
    if j.get("id") in (24, 26):
        print("job", j.get("id"), "projected:", {k: j.get(k) for k in ("id","state","day","task","purpose","intent_at","due_at")})
