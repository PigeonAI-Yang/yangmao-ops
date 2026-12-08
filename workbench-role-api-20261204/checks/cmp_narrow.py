import os,hashlib
a=r"J:\PigeonYang\yangmao-ops\target\cto-follow-article-044\frontend-source\ui"
b=r"J:\PigeonYang\yangmao-ops\target\narrow-uifix-src\ui"
def h(fp): return hashlib.sha256(open(fp,"rb").read()).hexdigest()[:16]
def files(root):
    out={}
    for r,_,fs in os.walk(root):
        for f in fs:
            p=os.path.join(r,f); out[os.path.relpath(p,root)]=p
    return out
fa=files(a); fb=files(b)
for rel in sorted(set(fa)|set(fb)):
    pa=fa.get(rel); pb=fb.get(rel)
    if pa and pb:
        print(rel, "same" if h(pa)==h(pb) else "DIFFER %d/%d"%(os.path.getsize(pa),os.path.getsize(pb)))
    else:
        print(rel, "only-in-"+("narrow" if pb else "D0"))
