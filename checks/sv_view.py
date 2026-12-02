import io
p=r'J:\PigeonYang\yangmao-ops\src\extension_jobs.rs'
lines=io.open(p,encoding='utf-8').read().splitlines()
print('=== 640-700 intent v2 evidence arm ===')
for i in range(639,700):
    print(f'{i+1}: {lines[i]}')
print()
print('=== 750-800 finish v2 arm ===')
for i in range(749,min(800,len(lines))):
    print(f'{i+1}: {lines[i]}')
