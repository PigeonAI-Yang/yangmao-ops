import io
p=r'J:\PigeonYang\yangmao-ops\src\extension_jobs.rs'
lines=io.open(p,encoding='utf-8').read().splitlines()
for i,l in enumerate(lines):
    if 'positional_aspect' in l or 'single_position_swap' in l or 'stable_media_ids' in l or 'positional_node_continuity' in l:
        print(f'{i+1}: {l.strip()[:150]}')
