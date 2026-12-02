import io
p=r'J:\PigeonYang\yangmao-ops\src\extension_jobs.rs'
lines=io.open(p,encoding='utf-8').read().splitlines()
for a,b in ((48,66),(736,760)):
    print(f'=== lines {a}-{b} ===')
    for i in range(a-1,b):
        print(f'{i+1}: {lines[i]}')
