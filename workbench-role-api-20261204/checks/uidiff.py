import os,hashlib
a=r"J:\PigeonYang\yangmao-ops\target\cto-follow-article-044\frontend-source"
b=r"J:\PigeonYang\yangmao-ops\target\legacy-diff-ui-20261201"
def h(fp): return hashlib.sha256(open(fp,"rb").read()).hexdigest()[:16]
diffs=[];only_a=[];only_b=[]
for root,_,files in os.walk(a):
    for f in files:
        pa=os.path.join(root,f); rel=os.path.relpath(pa,a); pb=os.path.join(b,rel)
        if not os.path.exists(pb): only_a.append(rel)
        elif h(pa)!=h(pb): diffs.append(rel)
for root,_,files in os.walk(b):
    for f in files:
        pb=os.path.join(root,f); rel=os.path.relpath(pb,b)
        if rel.startswith("dist"+os.sep): continue
        pa=os.path.join(a,rel)
        if not os.path.exists(pa): only_b.append(rel)
print("differ:",diffs)
print("only in baseline:",only_a)
print("only in candidate:",only_b)
