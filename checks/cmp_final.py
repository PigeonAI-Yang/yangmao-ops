import os,hashlib
a=r"J:\PigeonYang\yangmao-ops\target\narrow-uifix-src"
b=r"J:\PigeonYang\yangmao-ops\target\narrow-uifix-rolework-20261201"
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
diffs=[];oa=[];ob=[]
for rel in sorted(set(fa)|set(fb)):
    pa=fa.get(rel); pb=fb.get(rel)
    if pa and pb:
        if h(pa)!=h(pb): diffs.append(rel)
    elif pb: ob.append(rel)
    else: oa.append(rel)
print("differ:",diffs); print("only-in-cand:",ob); print("missing-in-cand:",oa)
