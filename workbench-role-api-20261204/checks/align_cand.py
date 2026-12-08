import hashlib, shutil, os
cand=r'J:\PigeonYang\yangmao-ops\target\ordered-media-058\extension'
live=r'J:\PigeonYang\yangmao-ops\browser-extension'
def sha(p): return hashlib.sha256(open(p,'rb').read()).hexdigest().upper()
# align the two files that carry the already-delivered crop fix, so the ordered
# candidate equals the live worktree plus ONLY the ordered-media increments
for f in ('articles.js','article-transport.js','manifest.json'):
    shutil.copy2(os.path.join(live,f),os.path.join(cand,f))
    print(f,'-> aligned to live',sha(os.path.join(cand,f))[:16])
print('background.js candidate:',sha(os.path.join(cand,'background.js'))[:16])
print('ordered-proof.js candidate:',sha(os.path.join(cand,'ordered-proof.js'))[:16])
# confirm background.js diff vs live is exactly the ordered-media increment
import io
bl=io.open(os.path.join(live,'background.js'),encoding='utf-8').read()
bc=io.open(os.path.join(cand,'background.js'),encoding='utf-8').read()
print('live bg lines:',len(bl.splitlines()),'candidate bg lines:',len(bc.splitlines()))
