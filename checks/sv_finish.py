import io
p=r'J:\PigeonYang\yangmao-ops\src\extension_jobs.rs'
lines=io.open(p,encoding='utf-8').read().splitlines()
# finish match arms — find the finish section
i0=None
for i,l in enumerate(lines):
    if 'else if action=="finish"' in l: i0=i; break
print('finish at line',i0+1 if i0 else None)
for i in range(i0,min(i0+150,len(lines))):
    print(f'{i+1}: {lines[i]}')
