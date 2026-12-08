import io,hashlib
live=io.open(r'J:\PigeonYang\yangmao-ops\browser-extension\background.js','rb').read()
mine=io.open(r'J:\PigeonYang\yangmao-ops\browser-extension-shortmedia\background.js','rb').read()
print('live len',len(live),'SHA256',hashlib.sha256(live).hexdigest().upper())
print('mine len',len(mine),'SHA256',hashlib.sha256(mine).hexdigest().upper())
# rough similarity: compare common prefix and count differing regions
la=live.decode('utf-8').splitlines(); ma=mine.decode('utf-8').splitlines()
print('live lines',len(la),'mine lines',len(ma))
same=sum(1 for a,b in zip(la,ma) if a==b)
print('zip-identical lines:',same,'of',min(len(la),len(ma)))
