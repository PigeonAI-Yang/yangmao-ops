import re
d=open(r'checks/incr-ordered-media.diff',encoding='utf-8').read().splitlines()
i=0
hunks=[]
cur=None
for l in d:
    if l.startswith('@@'):
        if cur: hunks.append(cur)
        cur={'header':l,'lines':[]}
    elif cur is not None and not l.startswith('---') and not l.startswith('+++'):
        cur['lines'].append(l)
if cur: hunks.append(cur)
for idx,h in enumerate(hunks):
    ctx=[l for l in h['lines'] if l.startswith(' ')][:3]
    firstplus=next((l for l in h['lines'] if l.startswith('+')), '')
    print(f"--- hunk {idx+1} {h['header']}")
    for c in ctx[:2]: print('  ctx:',c[1:100])
    print('  first+:',firstplus[1:110])
print('total hunks:',len(hunks))
