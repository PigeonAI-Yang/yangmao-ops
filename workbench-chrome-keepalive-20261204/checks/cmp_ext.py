import hashlib, os
def sha(p):
    return hashlib.sha256(open(p,'rb').read()).hexdigest().upper()
cand=r'J:\PigeonYang\yangmao-ops\target\ordered-media-058\extension'
live=r'J:\PigeonYang\yangmao-ops\browser-extension'
print('file'.ljust(30),'candidate'.ljust(18),'live'.ljust(18),'same')
for f in sorted(os.listdir(cand)):
    if f.endswith('.bak-0.3.24.3') or '.bak-' in f or os.path.isdir(os.path.join(cand,f)): continue
    cp=os.path.join(cand,f); lp=os.path.join(live,f)
    if not os.path.isfile(cp): continue
    c=sha(cp)[:16]
    l=sha(lp)[:16] if os.path.exists(lp) else 'MISSING'
    print(f.ljust(30),c.ljust(18),l.ljust(18),'YES' if c==l else 'diff')
