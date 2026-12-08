import hashlib, os
a_dir = "target/cto-x-coverage-20261201/source/src"
b_dir = "target/cto-article-media-on-067/source/src"
same, diff, only_a, only_b = [], [], [], []
for f in sorted(os.listdir(a_dir)):
    if not f.endswith(".rs"): continue
    pa, pb = os.path.join(a_dir,f), os.path.join(b_dir,f)
    ha = hashlib.sha256(open(pa,"rb").read()).hexdigest()[:12]
    if not os.path.exists(pb):
        only_a.append(f); continue
    hb = hashlib.sha256(open(pb,"rb").read()).hexdigest()[:12]
    (same if ha==hb else diff).append(f)
print("same:", len(same), "diff:", diff, "only in deployed:", only_a)
b_only = [f for f in os.listdir(b_dir) if f.endswith(".rs") and not os.path.exists(os.path.join(a_dir,f))]
print("only in 067 tree:", b_only)
