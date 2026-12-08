import io,difflib
def rd(p): return io.open(p,encoding='utf-8').read().splitlines()
lc=rd(r'J:\PigeonYang\yangmao-ops\target\cto-browser-tab-lifecycle-20261130\background.js')
live=rd(r'J:\PigeonYang\yangmao-ops\browser-extension\background.js')
sm=difflib.SequenceMatcher(None,lc,live,autojunk=False)
ops=sm.get_opcodes()
print('opcodes:',len(ops))
same=sum(e-s for t,s,e,_,_ in ops if t=='equal')
print(f'equal lines: {same} of lc {len(lc)} live {len(live)}')
for tag,a,b,c,d in ops:
    if tag=='equal': continue
    print(f'--- {tag} lc[{a}:{b}] live[{c}:{d}] ({b-a} -> {d-c} lines)')
    for x in lc[a:min(b,a+6)]: print('  -lc:',x[:130])
    if b-a>6: print(f'  -lc: ... {b-a-6} more')
    for x in live[c:min(d,c+6)]: print('  +live:',x[:130])
    if d-c>6: print(f'  +live: ... {d-c-6} more')
