src=open(r'target/ordered-media-058/extension/background.js',encoding='utf-8').read()
lines=src.splitlines()
for i,l in enumerate(lines):
    if 'executeScript' in l or 'composerPage' in l or 'pageComposer' in l or ('composer' in l and 'function' in l and 'stable' not in l):
        print(i+1, l.strip()[:150])
