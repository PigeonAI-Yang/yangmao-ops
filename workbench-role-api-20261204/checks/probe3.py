bg=open(r'target/ordered-media-058/extension/background.js',encoding='utf-8').read()
lines=bg.splitlines()
for i,l in enumerate(lines):
    if 'orderedObserve' in l or 'canSubmitOrdered' in l or 'ordered_proven_ids' in l:
        print(i+1, l.strip()[:130])
print('---')
print('bytesOf defined:', 'function bytesOf' in bg or 'const bytesOf' in bg)
print('createImageBitmap used:', 'createImageBitmap' in bg)
print('---other next call sites---')
for i,l in enumerate(lines):
    if 'action:"next"' in l:
        print(i+1, l.strip()[:120])
