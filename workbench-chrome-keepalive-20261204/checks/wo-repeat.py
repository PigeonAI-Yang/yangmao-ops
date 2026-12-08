import json, urllib.request, urllib.error, sqlite3
def post(payload):
    req = urllib.request.Request("http://127.0.0.1:8899/api/browser-extension/jobs",
        data=json.dumps(payload).encode(), headers={"Content-Type":"application/json"})
    try:
        with urllib.request.urlopen(req, timeout=10) as r:
            return r.status, json.loads(r.read())
    except urllib.error.HTTPError as e:
        try: return e.code, json.loads(e.read())
        except Exception: return e.code, {}
# repeat writeoff must refuse (no longer unknown)
s, b = post({"action":"writeoff","id":26,"actor":"统筹","confirmation":"已在平台核实未发出"})
print("repeat writeoff:", s, b.get("error","")[:60], "| PASS" if s==409 else "FAIL")
# reconcile on written-off job must refuse (not unknown anymore)
s, b = post({"action":"reconcile","id":26,"permalink":"https://x.com/ymtuanlive/status/2127821396273406400","engine":"chrome"})
print("reconcile after writeoff:", s, b.get("error","")[:60], "| PASS" if s==409 else "FAIL")
