import io, difflib
live=r'J:\PigeonYang\yangmao-ops\browser-extension\background.js'
cand=r'J:\PigeonYang\yangmao-ops\target\ordered-media-058\extension\background.js'
a=io.open(live,encoding='utf-8').readlines()
b=io.open(cand,encoding='utf-8').readlines()
d=''.join(difflib.unified_diff(a,b,fromfile='a/background.js (live ECAF7CBA)',tofile='b/background.js (ordered-media candidate rev3)'))
open(r'J:\PigeonYang\yangmao-ops\target\ordered-media-058\diffs\background.js.diff','w',encoding='utf-8',newline='').write(d)
plus=sum(1 for l in d.splitlines() if l.startswith('+') and not l.startswith('+++'))
minus=sum(1 for l in d.splitlines() if l.startswith('-') and not l.startswith('---'))
print('diff +%d/-%d'%(plus,minus))
