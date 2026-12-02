import json, urllib.request
def get(u):
    return json.load(urllib.request.urlopen(u, timeout=8))
try:
    q = get("http://127.0.0.1:8774/api/days/2026-11-30/x-list-intake")
    print("== x-list-intake ==")
    print(json.dumps(q, ensure_ascii=False)[:1500])
except Exception as e:
    print("intake err", e)
print()
try:
    m = get("http://127.0.0.1:8774/api/days/2026-11-30/morning-x-lists")
    print("== morning-x-lists ==")
    for l in m.get("lists", []):
        print(json.dumps({k: l.get(k) for k in ("list_id","state","window_count","source","engine","note") if k in l}, ensure_ascii=False)[:300])
except Exception as e:
    print("morning err", e)
