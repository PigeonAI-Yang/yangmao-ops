import json, urllib.request, urllib.error
# N8: reschedule while job is actively queued must refuse (active block)
def post(path, payload):
    req = urllib.request.Request("http://127.0.0.1:8899"+path,
        data=json.dumps(payload).encode(), headers={"Content-Type":"application/json"}, method="POST")
    try:
        with urllib.request.urlopen(req, timeout=10) as r:
            return r.status, json.loads(r.read())
    except urllib.error.HTTPError as e:
        try: return e.code, json.loads(e.read())
        except Exception: return e.code, {"raw": e.read()[:150].decode("utf8","replace")}
s, b = post("/api/days/2026-12-01/drafts/P-20261201-33/x/x-handoff/1", {
    "action":"authorize_schedule","at":"2026-12-02T07:00:00+08:00","actor":"统筹","evidence":"重复授权测试"
})
print("N8 double authorize while queued:", s, b.get("error","")[:70], "| PASS" if s==409 else "FAIL(check)")
