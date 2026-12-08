import os
hits = []
for root, dirs, files in os.walk("target"):
    if "build" in root.split(os.sep) or "node_modules" in root: continue
    for f in files:
        if f == "role-work.tsx":
            p = os.path.join(root, f)
            try: text = open(p, encoding="utf8").read()
            except: continue
            hits.append((p, "全部展开" in text, "核对正文差异" in text, len(text)))
for p, a, b, n in hits:
    print(a, b, n, p)
