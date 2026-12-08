import hashlib, os
def tree_hash(d):
    out = {}
    for f in sorted(os.listdir(d)):
        if f.endswith(".rs"):
            out[f] = hashlib.sha256(open(os.path.join(d,f),"rb").read()).hexdigest()[:12]
    return out
trees = {
    "media-on-067": "target/cto-article-media-on-067/source/src",
    "ordered-on-066": "target/cto-ordered-on-066/source/src",
    "ordered-on-067": "target/cto-ordered-on-067/source/src",
    "ordered-058": "target/ordered-media-058/backend-source/src",
    "port-multimedia": "target/port-multimedia-20261201/src",
    "coverage": "target/cto-x-coverage-20261201/source/src",
}
hashes = {n: tree_hash(d) for n, d in trees.items() if os.path.isdir(d)}
base = "media-on-067"
ref = hashes[base]
for name, h in hashes.items():
    if name == base: continue
    diff = [f for f in ref if ref.get(f) != h.get(f)] + [f for f in h if f not in ref]
    print(f"{base} vs {name}: diff files = {diff}")
