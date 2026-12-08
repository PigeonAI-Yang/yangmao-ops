import io,hashlib
def h(p): return hashlib.sha256(io.open(p,"rb").read()).hexdigest().upper()
exe=r'J:\PigeonYang\yangmao-ops\target\release\yangmao-ops.exe'
bg=r'J:\PigeonYang\yangmao-ops\browser-extension-shortmedia\background.js'
op=r'J:\PigeonYang\yangmao-ops\browser-extension-shortmedia\ordered-proof.js'
print('exe len',len(io.open(exe,'rb').read()),'SHA256',h(exe))
print('background.js SHA256',h(bg))
print('ordered-proof.js SHA256',h(op))
