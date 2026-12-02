import io
p=r'J:\PigeonYang\yangmao-ops\src\extension_jobs.rs'
lines=io.open(p,encoding='utf-8').read().splitlines()
for i,l in enumerate(lines):
    if 'ordered_media' in l or 'capabilit' in l.lower() or 'upgrade_required' in l:
        print(f'{i+1}: {l.strip()[:160]}')
