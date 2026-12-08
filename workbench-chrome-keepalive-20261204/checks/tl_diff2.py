import io,difflib
def rd(p):
    try: return io.open(p,encoding='utf-8').read().splitlines()
    except Exception as e: return None
for name in ('x-list-transport.js','growth-chrome.js'):
    a=rd(r'J:\PigeonYang\yangmao-ops\target\cto-browser-tab-lifecycle-20261130\\'+name)
    b=rd(r'J:\PigeonYang\yangmao-ops\browser-extension\\'+name)
    print(f'--- {name}: lifecycle {len(a) if a else "MISSING"} lines, live {len(b) if b else "MISSING"} lines')
    if a and b:
        sm=difflib.SequenceMatcher(None,a,b,autojunk=False)
        ops=[x for x in sm.get_opcodes() if x[0]!='equal']
        print('  diff hunks:',len(ops))
        for tag,s,e,c,d in ops[:8]:
            print(f'  {tag} lc[{s}:{e}] live[{c}:{d}]')
            for x in a[s:min(e,s+3)]: print('    -lc:',x[:120])
            for x in b[c:min(d,c+3)]: print('    +live:',x[:120])
print()
for name in ('first-managed-short-20261130.json','growth-tab-readback.json','managed-occlusion-local-readback.json'):
    print('===',name)
    print(io.open(r'J:\PigeonYang\yangmao-ops\target\cto-browser-tab-lifecycle-20261130\\'+name,encoding='utf-8').read()[:800])
