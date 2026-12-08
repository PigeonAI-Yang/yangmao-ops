import io,hashlib
def h(p): return hashlib.sha256(io.open(p,"rb").read()).hexdigest().upper()
print('candidate exe SHA256',h(r'J:\PigeonYang\yangmao-ops\state\candidates\yangmao-ops-candidate-20261130-shortmedia.exe'))
# also hash server sources for reference
print('src/extension_jobs.rs SHA256',h(r'J:\PigeonYang\yangmao-ops\src\extension_jobs.rs'))
print('src/manual_x.rs SHA256',h(r'J:\PigeonYang\yangmao-ops\src\manual_x.rs'))
