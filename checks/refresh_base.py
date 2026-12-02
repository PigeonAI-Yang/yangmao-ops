import shutil, os, hashlib
dst=r'target/ordered-media-058/extension'
if os.path.exists(dst): shutil.rmtree(dst)
shutil.copytree(r'browser-extension', dst)
shutil.copy2(r'browser-extension-shortmedia/ordered-proof.js', os.path.join(dst,'ordered-proof.js'))
def sha(p): return hashlib.sha256(open(p,'rb').read()).hexdigest().upper()[:16]
print('fresh base bg:', sha(os.path.join(dst,'background.js')))
print('ordered-proof:', sha(os.path.join(dst,'ordered-proof.js')))
print('files:', len(os.listdir(dst)))
