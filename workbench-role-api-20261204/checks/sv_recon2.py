import io
p=r'J:\PigeonYang\yangmao-ops\src\extension_jobs.rs'
lines=io.open(p,encoding='utf-8').read().splitlines()
print('=== claim/reconcile region 520-640 ===')
for i in range(519,640):
    print(f'{i+1}: {lines[i]}')
