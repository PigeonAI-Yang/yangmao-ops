import os
hits = []
for root, dirs, files in os.walk("target/article-line-3d2f0f28-candidate/backend-source/src"):
    for f in files:
        if not f.endswith(".rs"): continue
        src = open(os.path.join(root, f), encoding="utf-8").read()
        for i, line in enumerate(src.splitlines(), 1):
            if "task-clock" in line or "task_clock" in line and "lock" in line:
                hits.append((f, i, line.strip()[:110]))
for h in hits[:12]:
    print(*h)
