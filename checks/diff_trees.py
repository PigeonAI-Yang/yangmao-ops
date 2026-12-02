import hashlib, os
def tree_hashes(root):
    out = {}
    for f in os.listdir(root):
        p = os.path.join(root, f)
        if os.path.isfile(p):
            out[f] = hashlib.sha256(open(p, "rb").read()).hexdigest()[:16]
    return out
cur = tree_hashes("src")
sch = tree_hashes(os.path.join("target", "article-transport-schema-45692e71-candidate", "backend-source", "src"))
keys = sorted(set(cur) | set(sch))
for k in keys:
    a, b = cur.get(k), sch.get(k)
    if a != b:
        print(f"{k}: current={a} schema={b}")
print("---identical count:", sum(1 for k in keys if cur.get(k) and cur.get(k)==sch.get(k)))
