import json, sqlite3, urllib.request, urllib.error

BASE = "http://127.0.0.1:8774"
FACT = "C-20261129-1015"
DAY = "2026-11-29"
BODY = "羊毛团工作台发布功能验收，稍后删除。"
TITLE = "工作台发布功能验收"

def call(path, payload=None, method="POST", raw=None, ctype=None):
    data = raw if raw is not None else (json.dumps(payload, ensure_ascii=False).encode("utf-8") if payload is not None else None)
    req = urllib.request.Request(BASE + path, data=data, method=method if data is not None else "GET")
    if data is not None:
        req.add_header("Content-Type", ctype or "application/json")
    try:
        with urllib.request.urlopen(req) as r:
            return r.status, r.read().decode("utf-8", "replace")
    except urllib.error.HTTPError as e:
        return e.code, e.read().decode("utf-8", "replace")

def report(name, code, out):
    print(f"[{name}] {code}", "OK" if code < 300 else "FAIL: " + out[:300])
    return code < 300

con = sqlite3.connect(r"J:\PigeonYang\yangmao-ops\state\ops.sqlite3")

# 1. assign short writer task
code, out = call(f"/api/days/{DAY}/role-work", {
    "action": "assign", "request_key": "acceptance:short:v2", "kind": "short",
    "title": "工作台发布功能验收（带图重做）｜X 短帖", "brief": "验收帖:" + BODY,
    "actor": "统筹", "assignee": "写手", "recipient": "统筹", "fact": FACT})
if not report("assign-short", code, out):
    raise SystemExit(1)
TID = con.execute("select id from role_work where day=? and request_key='acceptance:short:v2'", (DAY,)).fetchone()[0]
print("short task:", TID)

# 2. claim
code, out = call(f"/api/days/{DAY}/role-work", {"action": "claim", "id": TID, "actor": "写手"})
if not report("claim-short", code, out):
    raise SystemExit(1)

# 3. upload image under new fact
row = con.execute("select mime, bytes from local_media where day='2026-11-28' and fact='P-20261128-02'").fetchone()
mime, blob = row
code, out = call(f"/api/days/{DAY}/media/{FACT}", raw=blob, ctype=mime)
if not report("upload-media", code, out):
    raise SystemExit(1)
IMG_ID = json.loads(out)["id"]
print("image id:", IMG_ID)

# 4. save rev1 WITH attachments + verify layout row immediately
code, out = call(f"/api/days/{DAY}/drafts/{FACT}/x", {"title": TITLE, "body": BODY, "expected_revision": 0, "attachment_ids": [IMG_ID]}, method="PUT")
if not report("save-draft", code, out):
    raise SystemExit(1)
row = con.execute("select body from draft_layouts where day=? and fact=? and channel='x' and rev=1", (DAY, FACT)).fetchone()
print("layout row rev1:", row[0] if row else None)
if not row:
    print("LAYOUT MISSING AGAIN — STOP")
    raise SystemExit(2)

# 5. approve
code, out = call(f"/api/days/{DAY}/drafts/{FACT}/x/workflow", {"action": "approve", "revision": 1, "note": ""})
if not report("approve", code, out):
    raise SystemExit(1)

# 6. deliver
code, out = call(f"/api/days/{DAY}/role-work", {"action": "deliver", "id": TID, "actor": "写手",
    "result": "验收短帖 rev1 带审定图，正文不变。", "artifact": None,
    "binding": {"fact": FACT, "channel": "x", "revision": 1}})
if not report("deliver", code, out):
    raise SystemExit(1)

# 7. receive
code, out = call(f"/api/days/{DAY}/role-work", {"action": "receive", "id": TID, "actor": "统筹", "package": 1})
if not report("receive", code, out):
    raise SystemExit(1)

# 8. publish task
code, out = call(f"/api/days/{DAY}/role-work", {
    "action": "assign", "request_key": "acceptance:publish:v2", "kind": "publish",
    "title": "工作台发布功能验收（带图重做）｜发稿", "brief": "扩展通道验收，发后删除。",
    "actor": "统筹", "assignee": "统筹", "recipient": "采集", "fact": FACT})
if not report("assign-publish", code, out):
    raise SystemExit(1)
PID = con.execute("select id from role_work where day=? and request_key='acceptance:publish:v2'", (DAY,)).fetchone()[0]
print("publish task:", PID)

# 9. claim publish
code, out = call(f"/api/days/{DAY}/role-work", {"action": "claim", "id": PID, "actor": "统筹"})
if not report("claim-publish", code, out):
    raise SystemExit(1)

# 10. prepare
code, out = call(f"/api/days/{DAY}/drafts/{FACT}/x/x-handoff/1", {"action": "prepare"})
if not report("x-prepare", code, out):
    raise SystemExit(1)

print("V2 PIPELINE COMPLETE, publish task", PID, "— ready for authorize + grant")
