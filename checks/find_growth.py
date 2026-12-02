import os, hashlib
hits = {}
for root, dirs, files in os.walk("target"):
    if "growth_chrome.rs" in files and "backend-source" in root.replace("\\","/") + "/" or root.endswith("source\\src") or "backend-source\\src" in root:
        p = os.path.join(root, "growth_chrome.rs")
        h = hashlib.sha256(open(p, "rb").read()).hexdigest()[:12]
        hits.setdefault(h, []).append(p)
for h, ps in sorted(hits.items()):
    print(h, len(ps), "copies")
    for p in ps[:6]:
        print("   ", p)
