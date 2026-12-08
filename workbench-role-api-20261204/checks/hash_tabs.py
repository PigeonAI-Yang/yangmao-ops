import io,hashlib
def h(p): return hashlib.sha256(io.open(p,"rb").read()).hexdigest().upper()
base=r'J:\PigeonYang\yangmao-ops\browser-extension-tabs'
for f in ('background.js','x-list-transport.js','tab-ledger.js','manifest.json'):
    print(f,h(base+'\\\\'+f))
print('live-baseline background.js (0.3.29):',h(r'J:\PigeonYang\yangmao-ops\browser-extension\background.js'))
