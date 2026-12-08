import json, urllib.request, urllib.error

BASE = "http://127.0.0.1:8775"

def call(method, path, payload=None):
    data = json.dumps(payload).encode() if payload is not None else None
    req = urllib.request.Request(BASE+path, data=data, method=method,
        headers={"Content-Type":"application/json"})
    try:
        with urllib.request.urlopen(req, timeout=10) as r:
            return r.status, json.loads(r.read().decode())
    except urllib.error.HTTPError as e:
        try: body = json.loads(e.read().decode())
        except Exception: body = {"raw": "unreadable"}
        return e.code, body

# A. cross-day archive fallback: 11/27 has NO snapshot, C-20261127-1001 lives in archive pool
s,b = call("PUT","/api/days/2026-11-30/draft-slots",{"channel":"x","source_day":"2026-11-27","source_key":"C-20261127-1001"})
print("A archive fallback:", s, {k:b.get(k) for k in ["key","slot_index","error"]}, "src_kind:", (b.get("source") or {}).get("source_kind"), "pool:", (b.get("source") or {}).get("pool"))

# B. cross-day archive fallback: 11/21 P-20261121-07 (no snapshot either)
s,b = call("PUT","/api/days/2026-11-30/draft-slots",{"channel":"x","source_day":"2026-11-21","source_key":"P-20261121-07"})
print("B archive P-20261121-07:", s, {k:b.get(k) for k in ["key","slot_index","error"]}, "kind:", (b.get("source") or {}).get("source_kind"))

# C. role-work dispatch with D- key (requires existing draft): use D-20261130-0001 which has rev
s,b = call("POST","/api/days/2026-11-30/role-work",{"action":"assign","request_key":"smoke-short-d1","kind":"short","title":"冒烟D键派单","brief":"验证D键闭环","actor":"统筹","assignee":"写手甲","recipient":"发布甲","fact":"D-20261130-0001"})
print("C assign D- key:", s, {k:b.get(k) for k in ["error"]} if s>=400 else "OK assigned")
if s == 200:
    # idempotent replay
    s2,b2 = call("POST","/api/days/2026-11-30/role-work",{"action":"assign","request_key":"smoke-short-d1","kind":"short","title":"冒烟D键派单","brief":"验证D键闭环","actor":"统筹","assignee":"写手甲","recipient":"发布甲","fact":"D-20261130-0001"})
    print("C2 assign replay idempotent:", s2, "same as original" if b2==b else "differs")

# D. bogus D- key (no such draft row) must be rejected
s,b = call("POST","/api/days/2026-11-30/role-work",{"action":"assign","request_key":"smoke-short-bogus","kind":"short","title":"冒烟假键","brief":"验证拒绝","actor":"统筹","assignee":"写手甲","recipient":"发布甲","fact":"D-20261130-9999"})
print("D bogus D- key rejected:", s, b.get("error"))

# E. same-day watch candidate C-20261130-05 dispatch (legacy behavior guard): should fail since not ready
s,b = call("POST","/api/days/2026-11-30/role-work",{"action":"assign","request_key":"smoke-short-watch","kind":"short","title":"冒烟watch","brief":"验证拒绝","actor":"统筹","assignee":"写手甲","recipient":"发布甲","fact":"C-20261130-05"})
print("E watch candidate assign:", s, b.get("error"))
