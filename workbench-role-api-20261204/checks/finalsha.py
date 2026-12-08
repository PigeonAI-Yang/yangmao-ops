import hashlib, os
def sha(p): return hashlib.sha256(open(p,'rb').read()).hexdigest().upper()
files=[
 (r'J:\PigeonYang\yangmao-ops\target\ordered-media-058\backend-source\src\extension_jobs.rs','extension_jobs.rs'),
 (r'J:\PigeonYang\yangmao-ops\target\ordered-media-058\backend-source\src\manual_x.rs','manual_x.rs'),
 (r'J:\PigeonYang\yangmao-ops\target\ordered-media-058\extension\background.js','background.js'),
 (r'J:\PigeonYang\yangmao-ops\target\ordered-media-058\extension\ordered-proof.js','ordered-proof.js'),
 (r'J:\PigeonYang\yangmao-ops\target\ordered-media-058\extension\articles.js','articles.js (aligned live)'),
 (r'J:\PigeonYang\yangmao-ops\target\ordered-media-058\extension\article-transport.js','article-transport.js (aligned live)'),
 (r'J:\PigeonYang\yangmao-ops\target\ordered-media-058\extension\manifest.json','manifest.json (aligned live)'),
 (r'J:\PigeonYang\yangmao-ops\target\ordered-media-058\backend-source\target\release\yangmao-ops.exe','yangmao-ops.exe'),
 (r'J:\PigeonYang\yangmao-ops\browser-extension-shortmedia\ORDERED-MEDIA.md','ORDERED-MEDIA.md'),
]
for p,n in files:
    if os.path.exists(p):
        print(n.ljust(36),sha(p))
    else:
        print(n.ljust(36),'MISSING')
