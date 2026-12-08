import io, difflib, hashlib, os
def sha(p): return hashlib.sha256(open(p,'rb').read()).hexdigest().upper()
live=r'J:\PigeonYang\yangmao-ops\browser-extension\articles.js'
cand=r'J:\PigeonYang\yangmao-ops\target\article-title-preview-20261201\articles.js'
print('live sha (restored):',sha(live))
print('cand sha:',sha(cand))
a=io.open(live,encoding='utf-8').readlines()
b=io.open(cand,encoding='utf-8').readlines()
d=''.join(difflib.unified_diff(a,b,fromfile='a/articles.js (live 1443DC70)',tofile='b/articles.js (title fix candidate)'))
open(r'J:\PigeonYang\yangmao-ops\target\article-title-preview-20261201\articles.js.diff','w',encoding='utf-8',newline='').write(d)
plus=sum(1 for l in d.splitlines() if l.startswith('+') and not l.startswith('+++'))
minus=sum(1 for l in d.splitlines() if l.startswith('-') and not l.startswith('---'))
print('diff +%d/-%d lines'%(plus,minus))
print('diff line count:',len(d.splitlines()))
