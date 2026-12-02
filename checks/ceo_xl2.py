import json, urllib.request, os, glob
def get(u):
    return json.load(urllib.request.urlopen(u, timeout=8))
q = get("http://127.0.0.1:8774/api/days/2026-11-30/x-list-intake")
print("== full intake queue ==")
for l in q["lists"]:
    j = l.get("job")
    if j:
        print(l["list_id"], "job", j["id"], j["state"], "claimed", str(j.get("claimed_at"))[11:19], "finished", str(j.get("finished_at") or "-")[11:19])
        r = j.get("receipt")
        if r: print("   receipt:", json.dumps({k:r.get(k) for k in ("boundary_reached","stop","window_count","file")}, ensure_ascii=False))
    else:
        print(l["list_id"], "no job | proven_until", l.get("proven_until"), "| receipt_file", l.get("receipt_file"))
print()
# check raw receipt files for lists today
raw = r"J:\PigeonYang\yangmao-web\docs\operations\sources\x\raw"
files = sorted(glob.glob(os.path.join(raw, "2026-11-30-list-*.json")))
print("today raw files:", len(files))
for f in files:
    base = os.path.basename(f)
    try:
        d = json.load(open(f, encoding="utf-8"))
        keys = list(d.keys())[:8]
        posts = d.get("posts") or d.get("items") or []
        print(" ", base, os.path.getsize(f)//1024, "KB | posts:", len(posts) if isinstance(posts, list) else "?", "| keys:", keys[:5])
    except Exception as e:
        print(" ", base, "unreadable", e)
