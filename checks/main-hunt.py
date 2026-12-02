import os, re, hashlib
bundle = open("state/runtime/workbench/assets/assets/index-BUiJUGzp.js", encoding="utf8", errors="replace").read()
# collect candidate main.tsx files and test distinctive strings
hits = []
for root, dirs, files in os.walk("target"):
    if "build" in root.split(os.sep) or "node_modules" in root or len(hits) > 400: continue
    if "main.tsx" in files:
        p = os.path.join(root, "main.tsx")
        try:
            text = open(p, encoding="utf8").read()
        except: continue
        hits.append((p, hashlib.sha256(open(p,"rb").read()).hexdigest()[:12], len(text), os.path.getmtime(p)))
# dedupe by hash, sort newest first
seen = {}
for p, h, n, mt in hits:
    if h not in seen or mt > seen[h][2]:
        seen[h] = (p, n, mt)
rows = sorted(seen.items(), key=lambda kv: -kv[1][2])
for h, (p, n, mt) in rows[:12]:
    import datetime
    print(h, n, datetime.datetime.fromtimestamp(mt).strftime("%m-%d %H:%M"), p[:90])
