import difflib
def lines(p): return open(p,encoding='utf-8').read().splitlines()
la=lines(r'browser-extension/background.js')
lb=lines(r'target/ordered-ext-candidate-20261201/browser-extension/background.js')
d=list(difflib.unified_diff(la,lb,lineterm='',n=1))
# print hunks with only minus-lines (content in live but missing in candidate)
out=[]
cur=[]
for l in d:
    if l.startswith('@@'):
        if cur: out.append(cur); cur=[]
    cur.append(l)
if cur: out.append(cur)
interesting=[]
for h in out:
    minus=[l for l in h if l.startswith('-') and not l.startswith('---')]
    plus=[l for l in h if l.startswith('+') and not l.startswith('+++')]
    if minus and not plus:
        interesting.append((h,minus))
print('pure-minus hunks:',len(interesting))
for h,minus in interesting:
    print('=== hunk',h[0])
    for l in h[:14]: print(l[:150])
print('---mixed hunks with minus---')
for h in out:
    minus=[l for l in h if l.startswith('-') and not l.startswith('---')]
    plus=[l for l in h if l.startswith('+') and not l.startswith('+++')]
    if minus and plus:
        print('=== hunk',h[0],'minus',len(minus),'plus',len(plus))
        for l in minus[:8]: print(' ',l[:140])
