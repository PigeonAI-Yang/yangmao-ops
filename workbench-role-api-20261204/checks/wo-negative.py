import json, urllib.request, urllib.error

def post(payload):
    req = urllib.request.Request("http://127.0.0.1:8899/api/browser-extension/jobs",
        data=json.dumps(payload).encode(), headers={"Content-Type":"application/json"})
    try:
        with urllib.request.urlopen(req, timeout=10) as r:
            return r.status, json.loads(r.read())
    except urllib.error.HTTPError as e:
        return e.code, json.loads(e.read())

results = []
# N1: wrong confirmation
s, b = post({"action":"writeoff","id":26,"actor":"统筹","confirmation":"差不多没发"})
results.append(("N1 wrong confirmation -> 4xx", s, b.get("error","")[:60]))
# N2: missing confirmation
s, b = post({"action":"writeoff","id":26,"actor":"统筹"})
results.append(("N2 no confirmation -> 4xx", s, b.get("error","")[:60]))
# N3: wrong actor
s, b = post({"action":"writeoff","id":26,"actor":"采集","confirmation":"已在平台核实未发出"})
results.append(("N3 wrong actor -> 4xx", s, b.get("error","")[:60]))
# N4: confirmed job 24 must refuse
s, b = post({"action":"writeoff","id":24,"actor":"统筹","confirmation":"已在平台核实未发出"})
results.append(("N4 confirmed job -> 4xx", s, b.get("error","")[:60]))
# N5: migration job 1 must refuse (purpose)
s, b = post({"action":"writeoff","id":1,"actor":"统筹","confirmation":"已在平台核实未发出"})
results.append(("N5 migration job -> 4xx", s, b.get("error","")[:60]))
# N6: nonexistent job
s, b = post({"action":"writeoff","id":9999,"actor":"统筹","confirmation":"已在平台核实未发出"})
results.append(("N6 missing job -> 4xx", s, b.get("error","")[:60]))
# N7: extension-tier attempt without host —— writeoff is workbench-only; token shouldn't matter but paired header absent means same_host check inside action decides
s, b = post({"action":"writeoff","id":26,"actor":"统筹","confirmation":"已在平台核实未发出","token":"bogus"})
results.append(("N7 bogus token irrelevant", s, b.get("error", str(b))[:60]))
for r in results: print(r)
# verify job unchanged
import sqlite3
db = sqlite3.connect("J:/PigeonYang/yangmao-ops/checks/writeoff-copy.sqlite3")
st = db.execute("SELECT state, receipt FROM browser_extension_jobs WHERE id=26").fetchone()
print("job26 after negatives:", st[0], "| receipt head:", (st[1] or "")[:60])
au = db.execute("SELECT state FROM short_schedule_authorizations WHERE rowid=26").fetchone()
print("auth rowid26 state:", au[0])
