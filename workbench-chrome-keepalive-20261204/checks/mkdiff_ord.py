import hashlib, io, difflib, os
def sha(p): return hashlib.sha256(open(p,'rb').read()).hexdigest().upper()
base=r'J:\PigeonYang\yangmao-ops\target\cto-article-resume-058\backend-source\src'
port=r'J:\PigeonYang\yangmao-ops\target\ordered-media-058\backend-source\src'
outdir=r'J:\PigeonYang\yangmao-ops\target\ordered-media-058'
os.makedirs(os.path.join(outdir,'diffs'),exist_ok=True)
for f in ('extension_jobs.rs','manual_x.rs'):
    a=io.open(os.path.join(base,f),encoding='utf-8').readlines()
    b=io.open(os.path.join(port,f),encoding='utf-8').readlines()
    same=(a==b)
    print(f,'baseline sha',sha(os.path.join(base,f))[:16],'ported sha',sha(os.path.join(port,f))[:16],'IDENTICAL' if same else 'diff')
    if not same:
        d=''.join(difflib.unified_diff(a,b,fromfile='a/'+f+' (058 baseline)',tofile='b/'+f+' (ordered-media)'))
        open(os.path.join(outdir,'diffs',f+'.diff'),'w',encoding='utf-8',newline='').write(d)
        plus=sum(1 for l in d.splitlines() if l.startswith('+') and not l.startswith('+++'))
        minus=sum(1 for l in d.splitlines() if l.startswith('-') and not l.startswith('---'))
        print('  diff +%d/-%d lines'%(plus,minus))
# extension diff vs live
live=r'J:\PigeonYang\yangmao-ops\browser-extension\background.js'
cand=r'J:\PigeonYang\yangmao-ops\target\ordered-media-058\extension\background.js'
a=io.open(live,encoding='utf-8').readlines()
b=io.open(cand,encoding='utf-8').readlines()
d=''.join(difflib.unified_diff(a,b,fromfile='a/background.js (live 0.3.60 ECAF7CBA)',tofile='b/background.js (ordered-media candidate)'))
open(os.path.join(outdir,'diffs','background.js.diff'),'w',encoding='utf-8',newline='').write(d)
plus=sum(1 for l in d.splitlines() if l.startswith('+') and not l.startswith('+++'))
minus=sum(1 for l in d.splitlines() if l.startswith('-') and not l.startswith('---'))
print('background.js diff +%d/-%d lines, live sha %s, cand sha %s'%(plus,minus,sha(live)[:16],sha(cand)[:16]))
