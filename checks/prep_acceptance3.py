import json, urllib.request, urllib.error

BASE = "http://127.0.0.1:8774"
FACT = "C-20261129-1014"
DAY = "2026-11-29"
BODY = "羊毛团工作台发布功能验收，稍后删除。"
TITLE = "工作台发布功能验收"
IMG_ID = "62dfef6b5f446d297ed85f6b2dea11797283a28e5a9f0d6da1e2dfd4474d4e94"
TID = 15

def call(path, payload=None, method="POST"):
    data = json.dumps(payload, ensure_ascii=False).encode("utf-8") if payload is not None else None
    req = urllib.request.Request(BASE + path, data=data, method=method if data is not None else "GET")
    if data is not None:
        req.add_header("Content-Type", "application/json")
    try:
        with urllib.request.urlopen(req) as r:
            return r.status, r.read().decode("utf-8", "replace")
    except urllib.error.HTTPError as e:
        return e.code, e.read().decode("utf-8", "replace")

def report(name, code, out):
    print(f"[{name}] {code}", "OK" if code < 300 else "FAIL: " + out[:300])
    return code < 300

# 4. save draft rev1 with attachment (PUT)
code, out = call(f"/api/days/{DAY}/drafts/{FACT}/x", {"title": TITLE, "body": BODY, "expected_revision": 0, "attachment_ids": [IMG_ID]}, method="PUT")
if not report("save-draft", code, out):
    raise SystemExit(1)

# 5. review approve rev1
code, out = call(f"/api/days/{DAY}/drafts/{FACT}/x/workflow", {"action": "approve", "revision": 1, "note": ""})
if not report("approve", code, out):
    raise SystemExit(1)

# 6. deliver from writer task with binding
code, out = call(f"/api/days/{DAY}/role-work", {"action": "deliver", "id": TID, "actor": "写手",
    "result": "验收短帖 rev1 已审定，单图。", "artifact": None,
    "binding": {"fact": FACT, "channel": "x", "revision": 1}})
if not report("deliver", code, out):
    raise SystemExit(1)

# 7. receive as 统筹 — package seq 1
code, out = call(f"/api/days/{DAY}/role-work", {"action": "receive", "id": TID, "actor": "统筹", "package": 1})
if not report("receive", code, out):
    raise SystemExit(1)

# 8. assign publish task
code, out = call(f"/api/days/{DAY}/role-work", {
    "action": "assign", "request_key": "acceptance:publish:v1", "kind": "publish",
    "title": "工作台发布功能验收｜发稿", "brief": "扩展通道验收，发后删除。",
    "actor": "统筹", "assignee": "统筹", "recipient": "采集", "fact": FACT})
if not report("assign-publish", code, out):
    raise SystemExit(1)

import sqlite3
con = sqlite3.connect(r"J:\PigeonYang\yangmao-ops\state\ops.sqlite3")
PID = con.execute("select id from role_work where day=? and request_key='acceptance:publish:v1'", (DAY,)).fetchone()[0]
print("publish task:", PID)

# 9. claim publish task as 统筹
code, out = call(f"/api/days/{DAY}/role-work", {"action": "claim", "id": PID, "actor": "统筹"})
if not report("claim-publish", code, out):
    raise SystemExit(1)

# 10. manual_x prepare
code, out = call(f"/api/days/{DAY}/drafts/{FACT}/x/x-handoff/1", {"action": "prepare"})
if not report("x-prepare", code, out):
    raise SystemExit(1)

print("PIPELINE STAGE 1 COMPLETE — authorization deferred until after restart")
