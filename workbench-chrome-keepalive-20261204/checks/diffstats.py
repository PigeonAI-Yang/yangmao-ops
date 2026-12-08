import difflib
def lines(p): return open(p,encoding='utf-8').read().splitlines()
def stats(a,b,label):
    la,lb=lines(a),lines(b)
    d=list(difflib.unified_diff(la,lb,lineterm='',n=2))
    hunks=[l for l in d if l.startswith('@@')]
    plus=sum(1 for l in d if l.startswith('+') and not l.startswith('+++'))
    minus=sum(1 for l in d if l.startswith('-') and not l.startswith('---'))
    print(f'{label}: hunks={len(hunks)} plus={plus} minus={minus}')
    return d
base=r'target/browser-extension-x-list-20261130/background.js'  # F8100FA0
sm=r'browser-extension-shortmedia/background.js'
live=r'browser-extension/background.js'  # ECAF7CBA 0.3.60
d1=stats(base,sm,'base->shortmedia (ordered-media increment)')
open(r'checks/incr-ordered-media.diff','w',encoding='utf-8',newline='\n').write('\n'.join(d1))
d2=stats(base,live,'base->live058/60 (baseline drift)')
open(r'checks/drift-baseline.diff','w',encoding='utf-8',newline='\n').write('\n'.join(d2))
d3=stats(live,r'target/ordered-ext-candidate-20261201/browser-extension/background.js','live->ordered-ext-candidate')
