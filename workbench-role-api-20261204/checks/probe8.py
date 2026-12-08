lines=open(r'target/ordered-media-058/extension/background.js',encoding='utf-8').read().splitlines()
import re
# find function boundaries: lines starting with optional async function inspect / other page functions
for i,l in enumerate(lines):
    s=l.strip()
    if re.match(r'^(async\s+)?function\s+(inspect|publicInspect|profileInspect|hintInspect|readOriginal|observerPage)\b',s) or s.startswith('const inspect') or re.match(r'^\s*(async\s+)?function inspect\(',l):
        print(i+1, l[:120])
# also find where mediaIdOf and collectOrderedTiles sit
for i,l in enumerate(lines):
    if 'const mediaIdOf=' in l or 'const collectOrderedTiles=' in l:
        print('DEF',i+1,l.strip()[:100])
