import hashlib,os
a=r"J:\PigeonYang\yangmao-ops\target\cto-article-links-053\backend-source\src"
b=r"J:\PigeonYang\yangmao-ops\target\legacy-diff-capture-20261201\src"
def h(p): return hashlib.sha256(open(p,"rb").read()).hexdigest()[:16]
names=set(os.listdir(a))|set(os.listdir(b))
for f in sorted(names):
    if not f.endswith(".rs"): continue
    pa=os.path.join(a,f); pb=os.path.join(b,f)
    ea=os.path.isfile(pa); eb=os.path.isfile(pb)
    if ea and eb:
        print(f,"same" if h(pa)==h(pb) else "DIFFER %s/%s"%(h(pa),h(pb)))
    else:
        print(f,"only-in-"+("053" if ea else "mine"))
