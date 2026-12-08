import hashlib
def sha(p): return hashlib.sha256(open(p,'rb').read()).hexdigest().upper()
for f in ('background.js','ordered-proof.js'):
    print(f, sha(r'J:\PigeonYang\yangmao-ops\target\ordered-media-058\extension\\'+f))
