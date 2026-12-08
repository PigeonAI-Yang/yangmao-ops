import os, re
p = r'J:\PigeonYang\yangmao-ops\state\x-retirement-20261128\scripts--x_firefox_relationships.py.retired'
print('exists:', os.path.exists(p))
if os.path.exists(p):
    print('size:', os.path.getsize(p))
    src = open(p, encoding='utf-8', errors='replace').read()
    keys = ['sleep', 'uniform', 'random', 'delay', 'pause', 'scroll', 'human']
    lines = src.split(chr(10))
    hits = {}
    for i, l in enumerate(lines, 1):
        for k in keys:
            if k in l.lower():
                hits.setdefault(k, []).append(i)
    for k, v in hits.items():
        print(k, len(v), 'hits, first lines:', v[:6])
