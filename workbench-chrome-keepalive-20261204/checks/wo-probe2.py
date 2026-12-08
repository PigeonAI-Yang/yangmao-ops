import json, urllib.request, urllib.error
def post(payload):
    req = urllib.request.Request("http://127.0.0.1:8899/api/browser-extension/jobs",
        data=json.dumps(payload).encode(), headers={"Content-Type":"application/json"})
    try:
        with urllib.request.urlopen(req, timeout=10) as r:
            return r.status, json.loads(r.read())
    except urllib.error.HTTPError as e:
        try: return e.code, json.loads(e.read())
        except Exception: return e.code, {}
s, b = post({"action":"writeoff","id":26,"actor":"统筹","confirmation":"错"})
print("probe:", s, b.get("error", b))
