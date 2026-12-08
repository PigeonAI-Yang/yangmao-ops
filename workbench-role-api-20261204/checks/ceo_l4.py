import json, urllib.request, os
def get(u):
    return json.load(urllib.request.urlopen(u, timeout=8))
q = get("http://127.0.0.1:8774/api/days/2026-11-30/x-list-intake")
for l in q["lists"]:
    j = l.get("job")
    if j and l["list_id"] == "2082177169078251627":
        print(json.dumps(j, ensure_ascii=False, indent=1)[:4000])
