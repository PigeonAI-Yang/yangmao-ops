import os,hashlib
a=r"J:\PigeonYang\yangmao-ops\target\narrow-uifix-src"
b=r"J:\PigeonYang\yangmao-ops\target\narrow-uifix-rebook-20261201"
def h(fp): return hashlib.sha256(open(fp,"rb").read()).hexdigest()[:16]
def files(root):
    out={}
    for r,_,fs in os.walk(root):
        for f in fs:
            p=os.path.join(r,f); rel=os.path.relpath(p,root)
            if rel.startswith("dist"+os.sep): continue
            out[rel]=p
    return out
fa=files(a); fb=files(b)
diffs=[]
for rel in sorted(set(fa)|set(fb)):
    pa=fa.get(rel); pb=fb.get(rel)
    if pa and pb and h(pa)!=h(pb): diffs.append(rel)
print("src-tree diffs vs narrow baseline:",diffs)
