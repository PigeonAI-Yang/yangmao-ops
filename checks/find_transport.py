import os, hashlib
hits=[]
for root, dirs, files in os.walk("target"):
    if "article_transport.rs" in files:
        p=os.path.join(root,"article_transport.rs")
        h=hashlib.sha256(open(p,"rb").read()).hexdigest()[:12]
        hits.append((h,os.path.getsize(p),p))
for h,s,p in sorted(hits):
    print(h,s,p)
