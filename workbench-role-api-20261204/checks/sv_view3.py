import io
p=r'J:\PigeonYang\yangmao-ops\src\extension_jobs.rs'
lines=io.open(p,encoding='utf-8').read().splitlines()
print('=== helpers 1-62 ===')
for i in range(0,62): print(f'{i+1}: {lines[i]}')
print()
print('=== next 能力门 455-500 ===')
for i in range(454,500): print(f'{i+1}: {lines[i]}')
