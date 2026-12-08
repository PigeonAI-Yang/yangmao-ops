import hashlib, os
def tree_hash(d):
    out = {}
    for f in sorted(os.listdir(d)):
        fp = os.path.join(d, f)
        if os.path.isfile(fp):
            out[f] = hashlib.sha256(open(fp,"rb").read()).hexdigest()[:12]
    return out
a = tree_hash("target/batch3-social-src/ui")
b = tree_hash("target/narrow-uifix-src/ui")
c = tree_hash("ui")
print("batch3 vs narrow-uifix: same files:", sum(1 for f in a if a.get(f)==b.get(f)), "/", len(a), "| diff:", [f for f in a if a.get(f)!=b.get(f)])
print("batch3 vs worktree: same files:", sum(1 for f in a if a.get(f)==c.get(f)), "/", len(a), "| diff:", [f for f in a if a.get(f)!=c.get(f)])
