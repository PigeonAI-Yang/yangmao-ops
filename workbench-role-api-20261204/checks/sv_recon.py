import io
p=r'J:\PigeonYang\yangmao-ops\src\extension_jobs.rs'
t=io.open(p,encoding='utf-8').read()
lines=t.splitlines()
# find reconcile action handling
for i,l in enumerate(lines):
    if 'reconcile' in l and ('action' in l or 'purpose' in l or '==' in l):
        print(f'{i+1}: {l.strip()[:150]}')
