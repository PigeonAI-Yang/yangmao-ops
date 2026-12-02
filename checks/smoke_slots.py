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

results = []
def record(name, status, body, extra=None):
    results.append({"name":name,"status":status,"keys":sorted(body.keys())[:12] if isinstance(body,dict) else None,
        "detail":{k:body.get(k) for k in ["key","revision","slot_index","reused","error","writable","draft_key","slot","source_kind"] if isinstance(body,dict) and k in body} })
    if extra: results[-1]["extra"]=extra

# 1. same-day live snapshot, ready candidate
s,b = call("PUT","/api/days/2026-11-30/draft-slots",{"channel":"x","source_day":"2026-11-30","source_key":"C-20261130-01"})
record("mint same-day ready C",s,b)
key1 = b.get("key")

# 2. idempotent reuse of empty slot
s,b = call("PUT","/api/days/2026-11-30/draft-slots",{"channel":"x","source_day":"2026-11-30","source_key":"C-20261130-01"})
record("mint reuse empty slot",s,b)

# 3. write first version into slot
if key1:
    s,b = call("PUT",f"/api/days/2026-11-30/drafts/{key1}/x",{"title":"冒烟第一篇","body":"第一段正文","expected_revision":0})
    record("save first version rev0",s,b)
    # 4. mint again -> should create SECOND slot now
    s,b = call("PUT","/api/days/2026-11-30/draft-slots",{"channel":"x","source_day":"2026-11-30","source_key":"C-20261130-01"})
    record("mint second slot after first write",s,b)
    key2 = b.get("key")
    # 5. write second slot, independent revision
    if key2:
        s,b = call("PUT",f"/api/days/2026-11-30/drafts/{key2}/x",{"title":"冒烟第二篇","body":"第二段正文","expected_revision":0})
        record("save second slot rev0",s,b)
        # revise first again, should be rev2 and not touch second
        s,b = call("PUT",f"/api/days/2026-11-30/drafts/{key1}/x",{"title":"冒烟第一篇v2","body":"第一段正文改","expected_revision":1})
        record("revise first slot rev1->2",s,b)

# 6. watch candidate must be rejected (same-day)
s,b = call("PUT","/api/days/2026-11-30/draft-slots",{"channel":"x","source_day":"2026-11-30","source_key":"C-20261130-05"})
record("mint watch candidate rejected",s,b)

# 7. cross-day snapshot-first: P-20261129-01 (has live snapshot)
s,b = call("PUT","/api/days/2026-11-30/draft-slots",{"channel":"x","source_day":"2026-11-29","source_key":"P-20261129-01"})
record("mint cross-day snapshot P",s,b)

# 8. cross-day snapshot-first: C-20261128-10 (Google sample, ready in snapshot)
s,b = call("PUT","/api/days/2026-11-30/draft-slots",{"channel":"x","source_day":"2026-11-28","source_key":"C-20261128-10"})
record("mint cross-day snapshot C-20261128-10",s,b)

# 9. missing key rejected
s,b = call("PUT","/api/days/2026-11-30/draft-slots",{"channel":"x","source_day":"2026-11-29","source_key":"P-20261129-99"})
record("mint missing key rejected",s,b)

# 10. day view: drafts include zero-version slots with slot fields
s,b = call("GET","/api/days/2026-11-30")
drafts = b.get("view",{}).get("drafts") or b.get("drafts") or []
slots = [d for d in drafts if str(d.get("fact","")).startswith("D-")]
record("day view D- slots",s,{"count":len(slots)},
    [{"fact":d["fact"],"rev":d["revision"],"slot_index":d.get("slot_index"),"src":d.get("slot_source"),"title":d.get("title")[:20]} for d in slots])

for r in results:
    print(json.dumps(r,ensure_ascii=False))
