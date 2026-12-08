import hashlib, os
def tree_hashes(root):
    out = {}
    for f in os.listdir(root):
        p = os.path.join(root, f)
        if os.path.isfile(p):
            out[f] = hashlib.sha256(open(p, "rb").read()).hexdigest()[:16]
    return out
fol = tree_hashes(os.path.join("target", "follow-home-recovery-45692e71-candidate", "backend-source", "src"))
sch = tree_hashes(os.path.join("target", "article-transport-schema-45692e71-candidate", "backend-source", "src"))
keys = sorted(set(fol) | set(sch))
diff = 0
for k in keys:
    a, b = fol.get(k), sch.get(k)
    if a != b:
        diff += 1
        print(f"{k}: follow={a} schema={b}")
print("total diff files:", diff, "of", len(keys))
