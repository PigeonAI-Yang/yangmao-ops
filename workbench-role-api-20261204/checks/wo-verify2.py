import json, urllib.request, urllib.error, sqlite3
def post(path, payload):
    req = urllib.request.Request("http://127.0.0.1:8899"+path,
        data=json.dumps(payload).encode(), headers={"Content-Type":"application/json"}, method="POST")
    try:
        with urllib.request.urlopen(req, timeout=10) as r:
            return r.status, json.loads(r.read())
    except urllib.error.HTTPError as e:
        try: return e.code, json.loads(e.read())
        except Exception: return e.code, {}

# writeoff then reschedule on fresh copy with fixed binary
s, b = post("/api/browser-extension/jobs", {"action":"writeoff","id":26,"actor":"统筹","confirmation":"已在平台核实未发出","note":"副本复验（修复后二进制）"})
print("writeoff:", s, b)
s, b = post("/api/days/2026-12-01/drafts/P-20261201-33/x/x-handoff/1", {
    "action":"authorize_schedule","at":"2026-12-02T06:30:00+08:00","actor":"统筹","evidence":"销账后重排复验"
})
print("reschedule:", s, b.get("error","")[:80] if s!=200 else "OK")

db = sqlite3.connect("J:/PigeonYang/yangmao-ops/target/writeoff-20261202/state/ops.sqlite3")
db.row_factory = sqlite3.Row
r = db.execute("SELECT state, intent_at, claimed_at, receipt FROM browser_extension_jobs WHERE id=26").fetchone()
print("job26 final:", dict(r))
r2 = db.execute("SELECT state, target_at FROM short_schedule_authorizations WHERE rowid=26").fetchone()
print("auth:", dict(r2))
evs = db.execute("SELECT kind FROM browser_extension_preparation_events WHERE job=26 ORDER BY id").fetchall()
print("events:", [e["kind"] for e in evs])
