import json, glob
for p in glob.glob(r"J:\PigeonYang\yangmao-web\docs\operations\sources\x\raw\2026-11-30-list-2082167563086151821-morning-0154*.json"):
    with open(p, encoding="utf-8") as f:
        v = json.load(f)
    print(p)
    print("  posts:", len(v.get("posts", [])), "stop:", v.get("boundary", {}).get("stop_reason"), "complete:", v.get("boundary", {}).get("complete"))
