import io
p=r'J:\PigeonYang\yangmao-ops\src\extension_jobs.rs'
lines=io.open(p,encoding='utf-8').read().splitlines()
for i,l in enumerate(lines):
    if '宽高比' in l or 'positional' in l.lower() or 'aspect' in l.lower():
        print(f'{i+1}: {l.strip()[:130]}')
