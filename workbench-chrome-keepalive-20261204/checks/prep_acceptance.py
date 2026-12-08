import json, urllib.request, urllib.error, sqlite3

BASE = "http://127.0.0.1:8774"

def call(path, payload=None, raw=None, ctype=None):
    data = raw if raw is not None else (json.dumps(payload, ensure_ascii=False).encode("utf-8") if payload is not None else None)
    req = urllib.request.Request(BASE + path, data=data, method="POST" if data is not None else "GET")
    if data is not None:
        req.add_header("Content-Type", ctype or "application/json")
    try:
        with urllib.request.urlopen(req) as r:
            return r.status, r.read()[:600].decode("utf-8", "replace")
    except urllib.error.HTTPError as e:
        return e.code, e.read()[:600].decode("utf-8", "replace")

FACT = "C-20261129-1014"
DAY = "2026-11-29"
BODY = "羊毛团工作台发布功能验收，稍后删除。"
TITLE = "工作台发布功能验收"

steps = []
def step(name, path, payload=None, raw=None, ctype=None):
    code, out = call(path, payload, raw, ctype)
    ok = code < 300
    steps.append((name, code, out[:300]))
    print(f"[{name}] {code} {'OK' if ok else 'FAIL'}")
    if not ok:
        print("  body:", out[:400])
    return ok

# 1. assign short writer task
ok = step("assign-short", f"/api/days/{DAY}/role-work", {
    "action": "assign", "request_key": "acceptance:short:v1", "kind": "short",
    "title": "工作台发布功能验收｜X 短帖", "brief": "验收帖:" + BODY,
    "actor": "统筹", "assignee": "写手", "recipient": "统筹", "fact": FACT})
if not ok:
    for s in steps: print(s)
    raise SystemExit(1)

# find new task id
code, out = call(f"/api/days/{DAY}/role-work")
tasks = json.loads(out) if isinstance(out, str) else []
# out was truncated; use sqlite instead
con = sqlite3.connect(r"J:\PigeonYang\yangmao-ops\state\ops.sqlite3")
tid = con.execute("select id from role_work where day=? and request_key='acceptance:short:v1'", (DAY,)).fetchone()
print("short task id:", tid)
if not tid:
    raise SystemExit(1)
TID = tid[0]
