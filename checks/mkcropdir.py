import shutil, os, hashlib
dst=r'target/article-crop-attribution-20261201/extension'
if os.path.exists(dst): shutil.rmtree(dst)
shutil.copytree(r'browser-extension', dst)
def sha(p): return hashlib.sha256(open(p,'rb').read()).hexdigest().upper()[:16]
print('base articles.js:', sha(os.path.join(dst,'articles.js')))
