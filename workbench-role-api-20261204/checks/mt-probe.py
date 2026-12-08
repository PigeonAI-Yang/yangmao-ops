import hashlib
h = hashlib.sha256(open("ui/main.tsx","rb").read()).hexdigest()[:12]
print("worktree main.tsx hash:", h, "len:", len(open("ui/main.tsx","rb").read()))
# check social-overview newest candidates too
import os
cands = []
for root, dirs, files in os.walk("target"):
    if "build" in root.split(os.sep) or "node_modules" in root: continue
    for f in ("social-overview.tsx","task-admin.tsx"):
        if f in files:
            p = os.path.join(root, f)
            cands.append((p, os.path.getsize(p), os.path.getmtime(p)))
import datetime
for p, n, mt in sorted(cands, key=lambda x: -x[2])[:6]:
    print(n, datetime.datetime.fromtimestamp(mt).strftime("%m-%d %H:%M"), p[:95])
