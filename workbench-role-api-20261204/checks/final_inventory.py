import hashlib,os
a=r"J:\PigeonYang\yangmao-ops\target\cto-article-links-053\backend-source\src"
b=r"J:\PigeonYang\yangmao-ops\target\article-links-backend-053\src"
def h(p): return hashlib.sha256(open(p,"rb").read()).hexdigest()
diffs=[]
for f in sorted(os.listdir(b)):
    if not f.endswith(".rs"): continue
    pa=os.path.join(a,f); pb=os.path.join(b,f)
    if not os.path.isfile(pa): diffs.append((f,"added"))
    elif h(pa)!=h(pb): diffs.append((f,"changed"))
print("diff files:",[d[0] for d in diffs])
for f in ("article_workbench.rs","article_legacy_readback.rs"):
    print(f, h(os.path.join(b,f)).upper())
print("articles.js candidate:", hashlib.sha256(open(r"J:\PigeonYang\yangmao-ops\target\article-links-js-20261201\articles.js","rb").read()).hexdigest().upper())
print("articles.js live baseline:", hashlib.sha256(open(r"J:\PigeonYang\yangmao-ops\browser-extension\articles.js","rb").read()).hexdigest().upper())
# js diff stat: lines changed
import difflib
la=open(r"J:\PigeonYang\yangmao-ops\browser-extension\articles.js",encoding="utf-8").read().splitlines()
lb=open(r"J:\PigeonYang\yangmao-ops\target\article-links-js-20261201\articles.js",encoding="utf-8").read().splitlines()
d=list(difflib.unified_diff(la,lb,lineterm=""))
plus=[x for x in d if x.startswith("+") and not x.startswith("++")]
minus=[x for x in d if x.startswith("-") and not x.startswith("--")]
print("js diff: +%d -%d lines"%(len(plus),len(minus)))
