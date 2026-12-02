import hashlib, shutil, os
def sha(p): return hashlib.sha256(open(p,'rb').read()).hexdigest().upper()
live=r'J:\PigeonYang\yangmao-ops\browser-extension\articles.js'
aligned=r'J:\PigeonYang\yangmao-ops\target\ordered-media-058\extension\articles.js'
EXPECTED_LIVE='1443DC7005AD487F691F6DFC4536F93489CCE5CDB997CBEF107DC9E363B6CB67'
print('aligned copy sha:',sha(aligned)[:16],'matches live original:',sha(aligned)==EXPECTED_LIVE)
# move the modified file into a candidate dir, restore live byte-identical
canddir=r'J:\PigeonYang\yangmao-ops\target\article-title-preview-20261201'
os.makedirs(canddir,exist_ok=True)
shutil.copy2(live,os.path.join(canddir,'articles.js'))
print('candidate sha:',sha(os.path.join(canddir,'articles.js'))[:16])
shutil.copy2(aligned,live)
print('live restored sha:',sha(live)[:16],'== original:',sha(live)==EXPECTED_LIVE)
