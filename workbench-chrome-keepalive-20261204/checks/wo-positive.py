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

s, b = post({"action":"writeoff","id":26,"actor":"统筹","confirmation":"已在平台核实未发出",
    "note":"重载主页第一屏无此帖；早于它的 #25 与更早帖子都在（副本验证）"})
print("writeoff:", s, b)

db = sqlite3.connect("J:/PigeonYang/yangmao-ops/target/writeoff-20261202/state/ops.sqlite3")
db.row_factory = sqlite3.Row
r = db.execute("SELECT state, receipt, intent_at FROM browser_extension_jobs WHERE id=26").fetchone()
rec = json.loads(r["receipt"])
print("state:", r["state"], "| intent_at preserved:", r["intent_at"])
print("receipt:", json.dumps({k: (str(v)[:60] if not isinstance(v,(int,bool,type(None))) else v) for k,v in rec.items()}, ensure_ascii=False, indent=1))
au = db.execute("SELECT rowid, state, platform_evidence FROM short_schedule_authorizations WHERE rowid=26").fetchone()
print("auth rowid26:", dict(au))
ev = db.execute("SELECT kind, substr(body,1,200) body FROM browser_extension_preparation_events WHERE job=26 ORDER BY id DESC LIMIT 1").fetchone()
print("event:", dict(ev))
