import json, urllib.request
def get(u):
    return json.load(urllib.request.urlopen(u, timeout=8))
q = get("http://127.0.0.1:8774/api/days/2026-11-30/x-list-intake")
for l in q["lists"]:
    j = l.get("job")
    if j and l["list_id"] == "2082177169078251627":
        print("state:", j["state"], "| attempt:", j.get("attempt"), "| finished:", j.get("finished_at"))
        vw = j.get("visibility_wait")
        if vw: print("visibility:", json.dumps(vw, ensure_ascii=False))
        r = j.get("receipt")
        if r: print("receipt:", json.dumps({k: r.get(k) for k in ("boundary_reached","stop","window_count","file")}, ensure_ascii=False))
m = get("http://127.0.0.1:8774/api/days/2026-11-30/morning-x-lists")
for l in m.get("lists", []):
    if l["list_id"] == "2082177169078251627":
        print("morning projection:", json.dumps({k: l.get(k) for k in ("state","window_count")}, ensure_ascii=False))
