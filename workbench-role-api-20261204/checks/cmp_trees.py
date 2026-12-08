import hashlib,os
trees=[
 r"J:\PigeonYang\yangmao-ops\target\follow-home-opening-final\backend-source\src",
 r"J:\PigeonYang\yangmao-ops\target\cto-follow-article-044\backend-source\src",
 r"J:\PigeonYang\yangmao-ops\target\legacy-diff-capture-20261201\src",
 r"J:\PigeonYang\yangmao-ops\target\article-transport-schema-45692e71-candidate\backend-source\src",
 r"J:\PigeonYang\yangmao-ops\target\article-legacy-d1b9b260-039-candidate",
]
def h(p):
    return hashlib.sha256(open(p,"rb").read()).hexdigest()[:16] if os.path.isfile(p) else "-"
for t in trees:
    if not os.path.isdir(t): print(t,"MISSING"); continue
    print(os.path.basename(os.path.dirname(t))+"/"+os.path.basename(t))
    for f in ("article_workbench.rs","article_legacy_readback.rs"):
        print("  ",f,h(os.path.join(t,f)))
