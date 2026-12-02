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

C = "已在平台核实未发出"
results = []
s, b = post({"action":"writeoff","id":26,"actor":"统筹","confirmation":"差不多没发"})
results.append(("N1 wrong confirmation", s == 409 and "必须明确录入" in b.get("error",""), b.get("error","")[:50]))
s, b = post({"action":"writeoff","id":26,"actor":"统筹"})
results.append(("N2 no confirmation", s == 409, b.get("error","")[:50]))
s, b = post({"action":"writeoff","id":26,"actor":"采集","confirmation":C})
results.append(("N3 wrong actor", s == 409 and "原办理人" in b.get("error",""), b.get("error","")[:50]))
s, b = post({"action":"writeoff","id":24,"actor":"统筹","confirmation":C})
results.append(("N4 confirmed job refused", s == 409 and "结果未决" in b.get("error",""), b.get("error","")[:50]))
s, b = post({"action":"writeoff","id":1,"actor":"统筹","confirmation":C})
results.append(("N5 migration refused", s == 409 and "正常发布单" in b.get("error",""), b.get("error","")[:50]))
s, b = post({"action":"writeoff","id":9999,"actor":"统筹","confirmation":C})
results.append(("N6 missing job", s == 409 and "没有这张办理单" in b.get("error",""), b.get("error","")[:50]))
# N7: note too long
s, b = post({"action":"writeoff","id":26,"actor":"统筹","confirmation":C,"note":"x"*250})
results.append(("N7 long note", s == 409 and "过长" in b.get("error",""), b.get("error","")[:50]))
for label, ok, detail in results:
    print(("PASS" if ok else "FAIL"), label, "|", detail)

db = sqlite3.connect("J:/PigeonYang/yangmao-ops/target/writeoff-20261202/state/ops.sqlite3")
st = db.execute("SELECT state FROM browser_extension_jobs WHERE id=26").fetchone()
print("job26 unchanged after negatives:", st[0] == "unknown", st[0])
