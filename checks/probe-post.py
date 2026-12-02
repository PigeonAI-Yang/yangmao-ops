import json, urllib.request, urllib.error
BASE = "http://127.0.0.1:8775"
def post(body):
    req = urllib.request.Request(BASE + "/api/x-list-intake",
        data=json.dumps(body).encode(), headers={"Content-Type": "application/json"}, method="POST")
    try:
        with urllib.request.urlopen(req, timeout=15) as r:
            return r.status, json.loads(r.read())
    except urllib.error.HTTPError as e:
        try: return e.code, json.loads(e.read())
        except Exception: return e.code, {"raw": e.read()[:200]}
for body in [
    {"action": "summary"},
    {"action": "next"},
    {"action": "grant", "day": "2026-11-30", "actor": "x", "lists": ["2083262800521224237"]},
]:
    st, r = post(body)
    print(body["action"], "->", st, str(r)[:160])
