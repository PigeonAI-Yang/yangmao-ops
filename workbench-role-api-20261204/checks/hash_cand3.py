import io,hashlib
def h(p): return hashlib.sha256(io.open(p,"rb").read()).hexdigest().upper()
print('candidate exe SHA256',h(r'J:\PigeonYang\yangmao-ops\state\candidates\yangmao-ops-candidate-20261130-shortmedia.exe'))
print('len',len(io.open(r'J:\PigeonYang\yangmao-ops\state\candidates\yangmao-ops-candidate-20261130-shortmedia.exe','rb').read()))
print('src/extension_jobs.rs SHA256',h(r'J:\PigeonYang\yangmao-ops\src\extension_jobs.rs'))
print('shortmedia background.js SHA256',h(r'J:\PigeonYang\yangmao-ops\browser-extension-shortmedia\background.js'))
print('shortmedia ordered-proof.js SHA256',h(r'J:\PigeonYang\yangmao-ops\browser-extension-shortmedia\ordered-proof.js'))
