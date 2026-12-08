import io, hashlib, shutil
p=r'J:\PigeonYang\yangmao-ops\browser-extension-shortmedia\ORDERED-MEDIA.md'
s=io.open(p,encoding='utf-8').read()
s=s.replace('15/15 通过','20/20 通过')
io.open(p,'w',encoding='utf-8').write(s)
shutil.copy2(p,r'J:\PigeonYang\yangmao-ops\target\ordered-media-058\ORDERED-MEDIA.md')
print('ORDERED-MEDIA.md',hashlib.sha256(open(p,'rb').read()).hexdigest().upper())
